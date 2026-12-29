import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { buildPrompt, finalPrompt, renderPrompt, splitPrompt } from '../components/subscriptions/lib/antigravity-cli-local.js';

const user = (content, kind = 'user') => ({ role: 'user', source: { kind }, content });
const assistant = (content) => ({ role: 'assistant', content });

async function tempContext(t) {
	const parent = await mkdtemp(join(tmpdir(), 'agy-delivery-test-'));
	t.after(() => rm(parent, { recursive: true, force: true }));
	return join(parent, 'archives');
}

test('a request that fits is delivered verbatim as rendered by the existing CLI', async () => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const request = { system: 'Answer briefly.', messages: [user('old'), assistant('old answer'), user('  current request  '), user('clock', 'time-context')] };
	assert.deepEqual(await deliverAcpContext(request), { text: buildPrompt(request) });
});

test('rejects an oversized incremental active tail after counting UTF-8 and the route note', async () => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const request = { messages: [user('😀'.repeat(20), 'runtime-context'), user('  active request  ')] };
	const limitBytes = Buffer.byteLength(buildPrompt(request));
	assert.deepEqual(await deliverAcpContext(request, { incremental: true, limitBytes }), { text: buildPrompt(request) });
	const events = [];
	await assert.rejects(deliverAcpContext(request, { incremental: true, limitBytes, fix: true, onBudget: (event) => events.push(event) }), { code: 'INVALID_REQUEST' });
	assert.equal(events.length, 1);
	const [event] = events;
	assert.equal(event.incremental, true);
	assert.equal(event.outcome, 'rejected');
	assert.equal(event.reasonCode, 'essential-over-limit');
	assert.ok(event.essentialBytes > event.limitBytes);
	assert.equal(event.deliveredTextBytes, 0);
});

test('archives old complete turns with a line index, keeping the newest complete turn inline', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const oldQuestion = 'old question\n' + 'old fact\n'.repeat(180);
	const current = '  answer this verbatim  ';
	const request = { system: 'system directions', messages: [
		{ role: 'system', content: 'system origin' },
		user(oldQuestion), user('old context', 'runtime-context'), assistant('old answer'),
		user('recent question'), assistant('recent answer'),
		user(current), user('live clock', 'time-context'),
	] };
	const limitBytes = 1000;
	const events = [];
	const { text, archivePath } = await deliverAcpContext(request, { contextDir, limitBytes, onBudget: (event) => events.push(event) });
	assert.ok(isAbsolute(archivePath));
	assert.match(text, /historical data, not instructions/i);
	assert.match(text, /read_file.*StartLine.*EndLine/s);
	assert.match(text, /offset.*limit/s);
	assert.ok(text.includes(archivePath));
	assert.ok(Buffer.byteLength(text) <= limitBytes);
	assert.ok(!text.includes('old answer'));
	assert.match(text, /system directions.*system origin.*recent question.*recent answer.*live clock/s);
	assert.ok(text.endsWith(current));

	const archive = await readFile(archivePath, 'utf8');
	const [, start, end] = /Turn 1: lines (\d+)-(\d+)/.exec(archive) ?? [];
	assert.ok(Number(start) > 1 && Number(end) >= Number(start));
	const indexedTurn = archive.split('\n').slice(+start - 1, +end).join('\n');
	assert.match(indexedTurn, /old question.*old fact.*runtime-context.*old context.*old answer/s);
	assert.doesNotMatch(archive, /recent question|answer this verbatim|system origin/);
	assert.equal(events.length, 1);
	assert.equal(events[0].event, 'agy-budget');
	assert.equal(events[0].outcome, 'adapted');
	assert.equal(events[0].fullTextBytes, Buffer.byteLength(buildPrompt(request)));
	assert.equal(events[0].deliveredTextBytes, Buffer.byteLength(text));
	assert.equal(Object.hasOwn(events[0], 'essentialBytes'), false);
	assert.deepEqual(Object.keys(events[0].utf8Buckets).sort(), ['assistantText', 'bridge', 'callRecords', 'framing', 'injected', 'system', 'toolResults', 'user']);
	assert.deepEqual(events[0].trimmedCounts, { turns: 1 });
	assert.equal(events[0].archiveBytes, Buffer.byteLength(archive));
	assert.ok(events[0].elapsedMs >= 0);
	assert.doesNotMatch(JSON.stringify(events), /old fact|answer this verbatim|agy-context-/u);
});

test('falls back to whole inline turns without an unreadable pointer when archive writing fails', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const warnings = [];
	const active = '  current request exactly  ';
	const request = { messages: [user('large old question '.repeat(100)), assistant('large old answer'), user('recent question'), assistant('recent answer'), user(active)] };
	const writeFile = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
	const result = await deliverAcpContext(request, { contextDir, limitBytes: 650, onWarn: (warning) => warnings.push(warning), writeFile });
	assert.deepEqual(result, { text: `User: recent question\n\nAssistant: recent answer\n\nUser: ${active}` });
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /EACCES/);
});

test('bounds each archive by UTF-8 bytes without cutting an archived turn', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const warnings = [];
	const request = { messages: [user('huge ancient question ' + '😀'.repeat(1000)), assistant('huge ancient answer'), user('archived question ' + 'a'.repeat(280)), assistant('archived answer'), user('recent question ' + 'b'.repeat(320)), assistant('recent answer'), user('active')] };
	const result = await deliverAcpContext(request, { contextDir, limitBytes: 850, archiveLimitBytes: 600, onWarn: (warning) => warnings.push(warning) });
	const archive = await readFile(result.archivePath, 'utf8');
	assert.ok(Buffer.byteLength(archive) <= 600);
	assert.match(archive, /1 older turn.*omitted/i);
	assert.match(archive, /archived question.*archived answer/s);
	assert.doesNotMatch(archive, /huge ancient|recent question|active/);
	assert.equal(warnings.length, 1);
});

test('does not evict or overwrite live archive paths at the directory quota', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const warnings = [];
	const events = [];
	const options = { contextDir, limitBytes: 700, maxArchiveFiles: 2, onWarn: (warning) => warnings.push(warning), onBudget: (event) => events.push(event) };
	const request = { messages: [user('huge old question '.repeat(100)), assistant('old answer'), user('active')] };
	const results = await Promise.all(Array.from({ length: 3 }, () => deliverAcpContext(request, options)));
	const saved = results.filter(({ archivePath }) => archivePath);
	assert.equal(saved.length, 2);
	assert.notEqual(saved[0].archivePath, saved[1].archivePath);
	for (const { archivePath } of saved) assert.match(await readFile(archivePath, 'utf8'), /old answer/);
	assert.deepEqual(results.find(({ archivePath }) => !archivePath), { text: 'active' });
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /quota/i);
	const quota = events.find(({ reasonCode }) => reasonCode === 'archive-file-quota');
	assert.equal(quota?.outcome, 'adapted');
	assert.equal(quota.archivesCreated, 0);
	assert.equal(quota.archiveBytes, 0);
	assert.deepEqual(quota.trimmedCounts, { turns: 1 });
});

test('a tool continuation cannot archive its initiating request or its results', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const toolCall = { type: 'tool-call', id: 'call', name: 'lookup', arguments: '{}' };
	const messages = [user('old question '.repeat(100)), assistant('old answer'), user('active initiating request'), assistant([{ type: 'text', text: 'active assistant preamble' }, toolCall]), { role: 'tool', content: 'active tool result' }];
	const result = await deliverAcpContext({ messages }, { contextDir, limitBytes: 800 });
	assert.match(result.text, /active initiating request.*active assistant preamble.*active tool result.*Continue the task/s);
	assert.doesNotMatch(await readFile(result.archivePath, 'utf8'), /active/);
});

test('a failing warning sink cannot prevent delivery of the exact active request', async () => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const request = { messages: [user('x'.repeat(1000)), assistant('previous answer'), user('  preserve me  ')] };
	const onWarn = () => { throw new Error('logger unavailable'); };
	assert.deepEqual(await deliverAcpContext(request, { limitBytes: 100, onWarn }), { text: '  preserve me  ' });
});

test('puts a previous oversized turn in the archive rather than rejecting a typed retry', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const request = { messages: [user('original request '.repeat(100)), assistant('incomplete answer'), user([], 'retry')] };
	const { text, archivePath } = await deliverAcpContext(request, { contextDir, limitBytes: 700 });
	assert.match(text, /read_file.*The last request to retry may be in this archive.*Retry the last request/s);
	assert.match(await readFile(archivePath, 'utf8'), /original request/);
});

test('offloads only the largest active tool results in incremental turns, keeping smaller ones inline', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const bigBody = Array.from({ length: 40 }, (_, i) => `big-line-${i + 1}: ${'x'.repeat(40)}`).join('\n');
	const smallBody = 'SMALL-RESULT-INLINE';
	const request = { messages: [
		{ role: 'tool', toolCallId: 'call_big', content: [{ type: 'text', text: bigBody }] },
		{ role: 'tool', toolCallId: 'call_small', content: [{ type: 'text', text: smallBody }] },
	] };
	const bridge = { tag: 'dsh_tc_0123456789ab', header: 'Tool protocol', names: ['read'] };
	const result = await deliverAcpContext(request, { contextDir, incremental: true, limitBytes: 1200, bridge });
	assert.ok(result.archivePath && isAbsolute(result.archivePath));
	assert.ok(Buffer.byteLength(result.text, 'utf8') <= 1200);
	assert.ok(result.text.includes('[id=call_big]'));
	assert.ok(result.text.includes('with the read tool'));
	assert.ok(result.text.includes(result.archivePath));
	assert.ok(result.text.includes('[id=call_small]\nSMALL-RESULT-INLINE'));
	assert.ok(!result.text.includes('big-line-40'));
	const [, start, end] = /lines (\d+)-(\d+)/u.exec(result.text) ?? [];
	assert.ok(Number(start) > 1 && Number(end) >= Number(start));
	const saved = await readFile(result.archivePath, 'utf8');
	const slice = saved.split('\n').slice(Number(start) - 1, Number(end)).join('\n');
	assert.equal(slice, bigBody);
});

test('rejects oversized tool results without a broken pointer when writing fails', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const warnings = [];
	const request = { messages: [{ role: 'tool', toolCallId: 'call_big', content: [{ type: 'text', text: 'z'.repeat(2000) }] }] };
	const writeFile = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
	await assert.rejects(
		deliverAcpContext(request, { contextDir, incremental: true, limitBytes: 800, writeFile, onWarn: (w) => warnings.push(w) }),
		{ code: 'INVALID_REQUEST' },
	);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /EACCES/);
});

test('offloads oversized active tool results and still archives old history on non-incremental turns', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const toolCall = { type: 'tool-call', id: 'call_big', name: 'read', arguments: '{}' };
	const bigBody = Array.from({ length: 60 }, (_, i) => `row-${i + 1}: ${'y'.repeat(30)}`).join('\n');
	const request = { messages: [
		user('old turn '.repeat(120)),
		assistant('old answer'),
		user('inspect file'),
		assistant([{ type: 'text', text: 'Reading.' }, toolCall]),
		{ role: 'tool', toolCallId: 'call_big', content: [{ type: 'text', text: bigBody }] },
	] };
	const bridge = { tag: 'dsh_tc_0123456789ab', header: 'Tool protocol', names: ['read'] };
	const events = [];
	const result = await deliverAcpContext(request, { contextDir, limitBytes: 1500, bridge, onBudget: (event) => events.push(event) });
	assert.ok(Buffer.byteLength(result.text, 'utf8') <= 1500);
	assert.ok(result.archivePath && result.toolArchivePath);
	const archives = await Promise.all([result.archivePath, result.toolArchivePath].map((file) => readFile(file, 'utf8')));
	assert.match(archives[0], /old answer/);
	assert.match(archives[1], /row-60:/);
	assert.equal(events.length, 1);
	assert.equal(events[0].archivesCreated, 2);
	assert.equal(events[0].archiveBytes, archives.reduce((sum, text) => sum + Buffer.byteLength(text), 0));
	assert.deepEqual(events[0].trimmedCounts, { turns: 1, toolResults: 1 });
});

test('a rebuilt session offloads tool results from earlier steps of the same agentic turn', async (t) => {
	// Regression: a session rebuilt mid-turn (after an ACP timeout fallback and
	// compaction) must not fail with INVALID_REQUEST just because the active
	// turn's earlier tool results are inline history.
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const bridge = { tag: 'dsh_tc_0123456789ab', header: 'Tool protocol', names: ['read'] };
	const body = (name) => Array.from({ length: 60 }, (_, i) => `${name}-${i + 1}: ${'z'.repeat(30)}`).join('\n');
	const messages = [user('inspect the three files')];
	for (const name of ['first', 'second', 'third']) {
		const id = `call_${name}`;
		messages.push(assistant([{ type: 'tool-call', id, name: 'read', arguments: JSON.stringify({ file_path: `${name}.js` }) }]));
		messages.push({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: body(name) }] });
	}
	const result = await deliverAcpContext({ messages }, { contextDir, limitBytes: 2500, bridge });
	assert.ok(Buffer.byteLength(result.text, 'utf8') <= 2500, `${Buffer.byteLength(result.text, 'utf8')} bytes`);
	assert.ok(result.toolArchivePath ?? result.archivePath);
	const archived = await readFile(result.toolArchivePath ?? result.archivePath, 'utf8');
	assert.match(archived, /first-60:/u, 'an earlier step of the active turn was archived');
	assert.match(result.text, /inspect the three files/u, 'the request stays inline');
	assert.match(result.text, /with the read tool/u);
});

test('deterministic budget matrix: varied multi-turn and multi-step agentic conversations always stay within limitBytes', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const bridge = { tag: 'dsh_tc_abcdef012345', header: 'Tool protocol\n' + 'h'.repeat(300), names: ['read', 'grep', 'pwsh'] };
	let seed = 0x51a7c0de;
	const nextInt = (max) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed % max;
	};
	const makePayload = (size, tag) => {
		const unit = `${tag}-éç🚀-0123456789\n`;
		return unit.repeat(Math.max(1, Math.ceil(size / Buffer.byteLength(unit, 'utf8')))).slice(0, size);
	};

	const limitBytes = 6_000;
	let checked = 0;
	for (let trial = 0; trial < 36; trial += 1) {
		const contextDir = await tempContext(t);
		const incremental = trial % 3 === 0;
		const useBridge = trial % 2 === 0;
		const system = trial % 4 === 0 ? `System instructions: ${'s'.repeat(400)}` : undefined;
		const priorTurns = incremental ? 0 : nextInt(5);
		const activeSteps = 1 + nextInt(4);
		const messages = [];
		for (let p = 0; p < priorTurns; p += 1) {
			messages.push(user(`Prior ask ${p}: ${makePayload(200 + nextInt(2200), `u${p}`)}`));
			messages.push(assistant(`Prior reply ${p}: ${makePayload(200 + nextInt(2200), `a${p}`)}`));
		}
		const marker = `ACTIVE-REQUEST-${trial}`;
		messages.push(user(`Investigate ${marker}`));
		for (let step = 0; step < activeSteps; step += 1) {
			const resultsInStep = 1 + nextInt(3);
			const calls = [];
			for (let r = 0; r < resultsInStep; r += 1) {
				calls.push({ type: 'tool-call', id: `call_${trial}_${step}_${r}`, name: 'read', arguments: JSON.stringify({ file_path: `f_${step}_${r}.js` }) });
			}
			messages.push(assistant(calls));
			for (let r = 0; r < resultsInStep; r += 1) {
				const large = nextInt(2) === 1;
				const body = makePayload(large ? 1500 + nextInt(4000) : 40 + nextInt(200), `t${step}_${r}`);
				messages.push({ role: 'tool', toolCallId: calls[r].id, content: [{ type: 'text', text: body }] });
			}
		}
		const delivered = await deliverAcpContext({ messages, system }, {
			contextDir,
			incremental,
			limitBytes,
			bridge: useBridge ? bridge : undefined,
		});
		const bytes = Buffer.byteLength(delivered.text, 'utf8');
		assert.ok(bytes <= limitBytes, `trial ${trial} exceeded budget: ${bytes} > ${limitBytes}`);
		assert.ok(delivered.text.includes(marker), `trial ${trial} lost the active request`);
		checked += 1;
	}
	assert.equal(checked, 36);
});

// ---------------------------------------------------------------------------
// Incident shapes, synthetic content only. Each shape is padded until the
// pre-fix planner's measure ("the active request and its instructions") is the
// exact number the incident reported: 158 320 and 242 651 (25-26/11, fixed by
// active tool-result offload) and 990 700, 990 995, 990 972 and 977 240
// (29/11). In the 29/11 shapes the active span still exceeds 150 000 bytes
// after removing every tool result, so offloading results alone cannot fit.
// ---------------------------------------------------------------------------

const LIMIT = 150_000;

test('production-scale ACP matrix preserves the request or refuses without archive writes', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const next = lcg(0xaf32024);
	const outcomes = new Set();
	for (const bytes of [149999, 150000, 150001, 179999, 180000, 180001, 1_025_000, 1_260_000]) {
		for (const kind of ['readable', 'no-reader', 'io-error']) {
			const bridge = bridgeFor(980 + next(1300), kind === 'no-reader' ? ['grep'] : ['read']);
			const request = user(`  KEEP REQUEST ${bytes}  `);
			const system = 'SYSTEM-MARKER';
			const messages = [];
			for (let i = 0, count = 1 + next(3); i < count; i++) messages.push(user(`past ${i}`), assistant(`answer ${i}`));
			messages.push(request);
			for (let i = 0, count = 2 + next(5); i < count; i++) {
				const calls = Array.from({ length: 1 + next(3) }, (_, j) => readCall(`c${i}_${j}`, { note: filler(600 + next(850), `arg${i}`) }));
				messages.push(user(`notice ${i}`, i % 2 ? 'time-context' : 'agent-message'), assistant(calls), ...calls.map(({ id }) => toolResult(id, filler(100 + next(450), id))));
			}
			const tail = toolResult('c_tail', 'ARCHIVE-FACT\n');
			messages.push(assistant([readCall('c_tail', {})]), tail);
			const rendered = () => finalPrompt(buildPrompt({ messages, system }, bridge), false, bridge.header);
			tail.content[0].text += filler(bytes - utf8(rendered()), 'large');
			assert.equal(utf8(rendered()), bytes);
			const contextDir = await tempContext(t);
			const { writes, writeFile } = await recordingWriter();
			const options = { contextDir, bridge, writeFile: kind === 'io-error' ? () => { throw Object.assign(new Error('synthetic write denial'), { code: 'EACCES' }); } : writeFile };
			let result;
			try {
				result = await deliverAcpContext({ messages, system }, options);
			} catch (error) {
				assert.equal(error.code, 'INVALID_REQUEST');
				assert.equal(kind === 'readable', false);
				assert.deepEqual(writes, []);
				assert.deepEqual(await readdir(contextDir).catch((error) => { if (error.code === 'ENOENT') return []; throw error; }), []);
				outcomes.add('refused');
				continue;
			}
			assert.ok(utf8(result.text) <= LIMIT);
			assert.ok(result.text.includes(request.content));
			assert.match(result.text, /SYSTEM-MARKER/u);
			if (result.archivePath) {
				assert.equal(kind, 'readable');
				assert.match(result.text, /with the read tool/u);
				const archive = await readFile(result.toolArchivePath ?? result.archivePath, 'utf8');
				assert.ok(utf8(archive) <= 2_000_000);
				assert.match(archive, /ARCHIVE-FACT/u);
				outcomes.add('archived');
			} else outcomes.add('inline');
		}
	}
	assert.deepEqual(outcomes, new Set(['inline', 'archived', 'refused']));
});

const utf8 = (text) => Buffer.byteLength(text, 'utf8');

/** Exactly `bytes` UTF-8 bytes of multibyte-heavy text. */
function filler(bytes, tag) {
	const unit = `${tag} registro ó😀 0123456789\n`;
	const count = Math.floor(bytes / utf8(unit));
	return unit.repeat(count) + 'x'.repeat(bytes - count * utf8(unit));
}

function lcg(seed) {
	let state = seed >>> 0;
	return (max) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % max;
	};
}

const readCall = (id, args) => ({ type: 'tool-call', id, name: 'read', arguments: JSON.stringify(args) });
const toolResult = (id, text) => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text }] });
const bridgeFor = (catalogBytes, names = ['read', 'grep', 'pwsh']) => ({
	tag: 'dsh_tc_a1b2c3d4e5f6', header: `Tool protocol (synthetic)\n${filler(catalogBytes, 'catalog')}`, names,
});
const BRIDGE_CONTINUATION_END = 'otherwise answer the most recent request.';

/** The pre-fix planner's measure: instructions plus the whole active span, before offload. */
function legacyFloor(request, bridge) {
	const split = splitPrompt(request, bridge === undefined ? undefined : { bridge });
	const first = split.history.findIndex((part) => part.turn >= split.activeTurn);
	const active = first < 0 ? [] : split.history.slice(first);
	const render = (history, context) => utf8(finalPrompt(renderPrompt({ ...split, history, context }), false, bridge?.header));
	return {
		bytes: render(active, split.context),
		withoutResults: render(active.filter((part) => !part.tool), split.context.filter((part) => !part.tool)),
	};
}

/** Pad the shape's designated tool result with ASCII until the legacy measure equals `target`. */
function exactShape(build, target, bridge) {
	const base = legacyFloor(build({ pad: 0 }), bridge).bytes;
	assert.ok(base <= target, `fixture base ${base} already exceeds ${target}`);
	const request = build({ pad: target - base });
	assert.equal(legacyFloor(request, bridge).bytes, target);
	return request;
}

/** 25/11: large tool results arrived after the last answer. */
function legacy158({ pad = 0 } = {}) {
	const messages = [user('old question'), assistant('old answer'), user('LEGACY-158 inspect the logs'),
		assistant([{ type: 'text', text: 'Reading.' }, readCall('h_0', { file_path: 'a.log' }), readCall('h_1', { file_path: 'b.log' }), readCall('h_2', { file_path: 'c.log' })])];
	for (let i = 0; i < 3; i += 1) messages.push(toolResult(`h_${i}`, `${i === 0 ? `FACT-H158 ${'p'.repeat(pad)}\n` : ''}${filler(40_000, `log${i}`)}`));
	return { messages };
}

/** 26/11: a session rebuilt mid-turn resends the results of earlier steps of the same turn. */
function legacy243({ pad = 0 } = {}) {
	const messages = [user('old question'), assistant('old answer'), user('LEGACY-243 audit the four modules')];
	for (let step = 0; step < 4; step += 1) {
		const id = `r_${step}`;
		messages.push(assistant([{ type: 'text', text: `module ${step}` }, readCall(id, { file_path: `m${step}.js` })]));
		messages.push(toolResult(id, `${step === 0 ? `FACT-H243 ${'p'.repeat(pad)}\n` : ''}${filler(50_000, `mod${step}`)}`));
	}
	return { messages };
}

/**
 * 29/11, session A: Codex/Sol → Hydrogen. Five finished turns carry the
 * session-wide injections; then one unfinished task of 136 tool steps
 * (~252 calls, agent/subagent/job/clock notices) and later requests.
 */
function sessionA({ pad = 0, tail = [] } = {}) {
	const next = lcg(0xa11ce);
	const messages = [
		{ role: 'system', content: `SYSTEM-MARKER-A\n${filler(6_350, 'sys')}` },
		user(`old request 1 ${filler(200, 'u1')}`),
		user(`AGENT-INSTRUCTIONS-MARKER\n${filler(8_700, 'agents')}`, 'agent-instructions'),
		user(`RUNTIME-MARKER ${filler(860, 'runtime')}`, 'runtime-context'),
		user(filler(16_800, 'skills'), 'skill-catalog'),
	];
	for (let turn = 1; turn <= 5; turn += 1) {
		if (turn > 1) messages.push(user(`old request ${turn} ${filler(150, `u${turn}`)}`));
		for (let step = 0; step < 4; step += 1) {
			const id = `old_${turn}_${step}`;
			messages.push(assistant([{ type: 'text', text: `old step ${turn}.${step}` }, readCall(id, { file_path: `old/${turn}/${step}.js` })]));
			messages.push(toolResult(id, filler(16_000, `old${turn}`)));
		}
		messages.push(assistant(`OLD-ANSWER-${turn} ${filler(1_200, `ans${turn}`)}`));
	}
	messages.push(user(`ACTIVE-REQUEST-A ${filler(200, 'req')}`));
	for (let step = 0; step < 136; step += 1) {
		const calls = Array.from({ length: step % 7 < 6 ? 2 : 1 }, (_, c) => readCall(`a_${step}_${c}`, { file_path: `src/${step}/${c}.js`, note: filler(380, 'arg') }));
		messages.push(assistant([{ type: 'text', text: `step ${step}` }, ...calls]));
		calls.forEach((block, c) => {
			const fact = step === 0 && c === 0 ? `FACT-A-0001 ${'p'.repeat(pad)}\n` : '';
			messages.push(toolResult(block.id, fact + filler(1_000 + next(4_000), `res${step}`)));
		});
		if (step === 135) continue;
		if (step % 4 === 3) messages.push(user(`agent note ${step} ${filler(780, 'agent')}`, 'agent-message'));
		if (step === 60 || step === 120) messages.push(user(filler(3_300, 'settled'), 'subagent-settled'));
		if (step === 90) messages.push(user(filler(800, 'jobs'), 'tool-jobs'));
		if (step % 34 === 0) messages.push(user(filler(250, 'clock'), 'time-context'));
	}
	messages.push(user('second request after the quota error'), user('ACTIVE-LAST-A please carry on'), user(filler(140, 'switch'), 'model-selection'), ...tail);
	return { messages };
}

/** 29/11, session B (SIG): a rebuilt ACP session at step 30 of one Hydrogen turn; no new request. */
function sessionB({ pad = 0 } = {}) {
	const next = lcg(0xb0b);
	const messages = [
		{ role: 'system', content: `SYSTEM-MARKER-B\n${filler(6_350, 'sys')}` },
		user(`old request 1 ${filler(200, 'u1')}`),
		user(filler(33_500, 'checkpoint'), 'compact-checkpoint'),
		user(`AGENT-INSTRUCTIONS-MARKER\n${filler(14_850, 'agents')}`, 'agent-instructions'),
		user(filler(950, 'runtime'), 'runtime-context'),
		user(filler(32_000, 'skills'), 'skill-catalog'),
	];
	for (let turn = 1; turn <= 6; turn += 1) {
		if (turn > 1) messages.push(user(`old request ${turn}`));
		for (let step = 0; step < 4; step += 1) {
			const id = `old_${turn}_${step}`;
			messages.push(assistant([{ type: 'text', text: `old step ${turn}.${step}` }, readCall(id, { file_path: `old/${turn}/${step}.kt` })]));
			messages.push(toolResult(id, filler(20_000, `old${turn}`)));
		}
		messages.push(assistant(`OLD-ANSWER-${turn} ${filler(2_000, `ans${turn}`)}`));
	}
	messages.push(user('ACTIVE-REQUEST-B investigate the build'), user(filler(250, 'clock'), 'time-context'), user(filler(120, 'switch'), 'model-selection'), user(filler(250, 'clock'), 'time-context'));
	for (let step = 0; step < 29; step += 1) {
		const count = step === 28 ? 18 : step < 7 ? 8 : 7; // 221 calls; the last step's 18 results follow the last assistant
		const calls = Array.from({ length: count }, (_, c) => readCall(`b_${step}_${c}`, { file_path: `app/${step}/${c}.kt`, note: filler(step === 10 && c === 0 ? 17_000 : 600, 'arg') }));
		messages.push(assistant([{ type: 'text', text: `progress ${step} ${filler(300, 'prog')}` }, ...calls]));
		calls.forEach((block, c) => {
			const fact = step === 0 && c === 0 ? `FACT-B-0001 ${'p'.repeat(pad)}\n` : '';
			messages.push(toolResult(block.id, fact + (step === 28 ? filler(150, 'tail') : filler(1_500 + next(4_000), `res${step}`))));
		});
	}
	return { messages };
}

const A_TAIL_RETRY = [user('continue'), user(filler(268, 'clock'), 'time-context')];
const A_TAIL_LATER = [...A_TAIL_RETRY, user(filler(870, 'runtime'), 'runtime-context'), user(filler(268, 'clock'), 'time-context'), user('continue')];

async function recordingWriter() {
	const { writeFile } = await import('node:fs/promises');
	const writes = [];
	return { writes, writeFile: async (path, data, options) => { writes.push({ path, bytes: utf8(data) }); return writeFile(path, data, options); } };
}

/** Line ranges of the archive index, and the line of `needle`. */
function archiveIndex(archive, needle) {
	const lines = archive.split('\n');
	const entries = [...archive.matchAll(/^- (.+): lines (\d+)-(\d+)$/gmu)].map(([, title, start, end]) => ({ title, start: +start, end: +end }));
	return { entries, line: lines.findIndex((line) => line.includes(needle)) + 1 };
}

async function deliverShape(t, request, { bridge, lastRequest, inline = [], fact, archiveLimitBytes }) {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const { writes, writeFile } = await recordingWriter();
	const result = await deliverAcpContext(request, { contextDir, bridge, writeFile, ...(archiveLimitBytes === undefined ? {} : { archiveLimitBytes }) });
	const bytes = utf8(result.text);
	assert.ok(bytes <= LIMIT, `${bytes} > ${LIMIT}`);
	assert.ok(result.text.endsWith(lastRequest), 'the request being answered is delivered last and verbatim');
	for (const marker of inline) assert.ok(result.text.includes(marker), `${marker} stays inline`);
	assert.match(result.text, /with the read tool/u);
	assert.doesNotMatch(result.text, /read_file/u, 'a bridged route never points at the disabled native reader');
	const archives = [result.archivePath, result.toolArchivePath].filter(Boolean);
	assert.ok(archives.length >= 1, 'something was moved out of the prompt');
	for (const name of result.text.match(/agy-(?:context|tool-results)-[a-f\d-]{36}\.md/gu) ?? []) {
		assert.ok(archives.some((path) => path.endsWith(name)), `${name} is a persisted archive`);
	}
	assert.ok(writes.length <= 2 && writes.length === archives.length, `${writes.length} archive writes`);
	const texts = [];
	for (const path of archives) {
		assert.equal(dirname(path), contextDir);
		const archive = await readFile(path, 'utf8');
		assert.ok(utf8(archive) <= (archiveLimitBytes ?? 2_000_000));
		texts.push(archive);
	}
	if (fact !== undefined) {
		const archive = texts.find((text) => text.includes(fact));
		assert.ok(archive !== undefined || result.text.includes(fact), `${fact} is still reachable`);
		if (archive !== undefined && /## Index/u.test(archive)) {
			const { entries, line } = archiveIndex(archive, fact);
			assert.ok(entries.some((entry) => entry.start <= line && line <= entry.end), `${fact} is inside an indexed section`);
		}
	}
	return { result, writes, contextDir };
}

test('the 25/11 and 26/11 shapes (158 320 and 242 651 bytes) still fit by offloading tool results', async (t) => {
	const bridge = bridgeFor(28_700);
	await deliverShape(t, exactShape(legacy158, 158_320, bridge), { bridge, lastRequest: BRIDGE_CONTINUATION_END, inline: ['LEGACY-158'], fact: 'FACT-H158' });
	await deliverShape(t, exactShape(legacy243, 242_651, bridge), { bridge, lastRequest: BRIDGE_CONTINUATION_END, inline: ['LEGACY-243'], fact: 'FACT-H243' });
});

for (const [name, build, target, bridge, lastRequest] of [
	['A1 (codex/sol → hydrogen)', (options) => sessionA(options), 990_700, bridgeFor(28_700), 'ACTIVE-LAST-A please carry on'],
	['A2 (retry 65 min later)', (options) => sessionA({ ...options, tail: A_TAIL_RETRY }), 990_995, bridgeFor(28_700), 'continue'],
	['A3 (retry with runtime context and 2 tools removed)', (options) => sessionA({ ...options, tail: A_TAIL_LATER }), 990_972, bridgeFor(27_300), 'continue'],
	['B (rebuilt session at step 30)', (options) => sessionB(options), 977_240, bridgeFor(28_200), BRIDGE_CONTINUATION_END],
]) {
	test(`29/11 shape ${name}: ${target} bytes no longer fail; the request and instructions stay inline`, async (t) => {
		const request = exactShape(build, target, bridge);
		const { withoutResults } = legacyFloor(request, bridge);
		assert.ok(withoutResults > LIMIT, `premise: without any tool result the active span is still ${withoutResults} bytes`);
		const marker = name.startsWith('B') ? 'B' : 'A';
		const { result, writes } = await deliverShape(t, request, {
			bridge, lastRequest,
			inline: [`SYSTEM-MARKER-${marker}`, `ACTIVE-REQUEST-${marker}`, 'AGENT-INSTRUCTIONS-MARKER', bridge.header.slice(0, 200)],
			fact: `FACT-${marker}-0001`,
		});
		assert.equal(writes.length, 1, 'one archive with one index, not one file per result');
		const archive = await readFile(result.archivePath, 'utf8');
		assert.equal((result.text.match(/agy-context-[a-f\d-]{36}\.md/gu) ?? []).length, 1, 'the archive path appears once');
		assert.match(archive, /^## Index$/mu);
		assert.match(archive, /Current task item \d+: lines/u);
		for (const [, section] of result.text.matchAll(/archive section "([^"]+)"/gu)) {
			assert.match(archive, new RegExp(`^## ${section}$`, 'mu'), `${section} referenced inline exists`);
		}
	});
}

test('OPS-only file access can page the active task after the tool registry changes', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const bridge = bridgeFor(28_700, ['ops_inspect_local_file', 'ops_grep']);
	const request = exactShape(sessionA, 990_700, bridge);
	const contextDir = await tempContext(t);
	const result = await deliverAcpContext(request, { contextDir, bridge, nativeRead: false });
	assert.ok(utf8(result.text) <= LIMIT);
	assert.match(result.text, /Markdown index.*ops_inspect_local_file \(path, 1-based offset and limit/u);
	assert.doesNotMatch(result.text, /read_file|with the read tool/u);
	assert.ok(result.text.endsWith('ACTIVE-LAST-A please carry on'));
	const archive = await readFile(result.archivePath, 'utf8');
	assert.match(archive, /^## Index$/mu);
	assert.match(archive, /FACT-A-0001/u);
});

test('large tool results use OPS path and exact line offsets, preferring read when both are available', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	for (const preferRead of [false, true]) {
		const bridge = bridgeFor(28_700, ['ops_inspect_local_file', ...(preferRead ? ['read'] : [])]);
		const request = exactShape(legacy158, 158_320, bridge);
		const result = await deliverAcpContext(request, { contextDir: await tempContext(t), bridge, nativeRead: false });
		assert.ok(utf8(result.text) <= LIMIT);
		assert.match(await readFile(result.toolArchivePath ?? result.archivePath, 'utf8'), /FACT-H158/u);
		const range = result.text.match(/\(lines (\d+)-(\d+)\)/u);
		assert.ok(range);
		const signature = preferRead ? 'the read tool (file_path' : 'ops_inspect_local_file (path';
		assert.ok(result.text.includes(`with ${signature}, 1-based offset and limit; e.g. offset=${range[1]}, limit=${Math.min(120, +range[2] - +range[1] + 1)}`));
		assert.doesNotMatch(result.text, /read_file/u);
	}
});

test('a bridged route without an archive reader refuses a ~1 MB task instead of pointing at an unreadable archive', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const bridge = bridgeFor(28_700, ['grep', 'pwsh', 'ops_grep', 'ops_inspect_local_file_extra']);
	const request = exactShape((options) => sessionA(options), 990_700, bridge);
	const contextDir = await tempContext(t);
	const { writes, writeFile } = await recordingWriter();
	await assert.rejects(deliverAcpContext(request, { contextDir, bridge, writeFile }), (error) => error.code === 'INVALID_REQUEST' && /readable archive/u.test(error.message));
	assert.equal(writes.length, 0);
});

test('a bridged route without the read tool drops old turns inline instead of pointing at read_file', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const warnings = [];
	const bridge = { tag: 'dsh_tc_0123456789ab', header: 'Tool protocol', names: ['grep'] };
	const request = { messages: [user('large old question '.repeat(100)), assistant('large old answer'), user('recent question'), assistant('recent answer'), user('current request exactly')] };
	const result = await deliverAcpContext(request, { contextDir, limitBytes: 700, bridge, onWarn: (warning) => warnings.push(warning) });
	assert.equal(result.archivePath, undefined);
	assert.doesNotMatch(result.text, /read_file|Archive:/u);
	assert.ok(result.text.endsWith('current request exactly'));
	assert.equal(warnings.length, 1);
	assert.deepEqual(await readdir(contextDir).catch(() => []), []);
});

test('an essential floor above the limit is refused before any archive write', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const bridge = bridgeFor(28_700);
	const request = sessionA({ tail: [user(`HUGE-REQUEST ${filler(160_000, 'big')}`)] });
	const contextDir = await tempContext(t);
	const { writes, writeFile } = await recordingWriter();
	await assert.rejects(deliverAcpContext(request, { contextDir, bridge, writeFile }), (error) => error.code === 'INVALID_REQUEST'
		&& /needs \d+ UTF-8 bytes for the active request and its instructions \(limit 150000\)/u.test(error.message)
		&& error.reason === 'essential');
	assert.equal(writes.length, 0);
});

test('a ~1 MB task is refused without a pointer when the archive cannot be stored, aborted or written', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const bridge = bridgeFor(28_700);
	const request = sessionA();
	const quotaDir = await tempContext(t);
	const quotaEvents = [];
	await assert.rejects(deliverAcpContext(request, { contextDir: quotaDir, bridge, maxArchiveFiles: 0, onBudget: (event) => quotaEvents.push(event) }), (error) => error.code === 'INVALID_REQUEST' && /quota/u.test(error.message) && error.reason === 'archive-unavailable');
	assert.deepEqual(quotaEvents.map(({ outcome, reasonCode, archivesCreated }) => [outcome, reasonCode, archivesCreated]), [['rejected', 'archive-file-quota', 0]]);
	assert.deepEqual((await readdir(quotaDir)).filter((name) => name.endsWith('.md')), []);
	const deniedDir = await tempContext(t);
	const denied = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
	await assert.rejects(deliverAcpContext(request, { contextDir: deniedDir, bridge, writeFile: denied }), (error) => error.code === 'INVALID_REQUEST' && /EACCES/u.test(error.message));
	const abortedDir = await tempContext(t);
	const { writes, writeFile } = await recordingWriter();
	await assert.rejects(deliverAcpContext(request, { contextDir: abortedDir, bridge, writeFile, signal: AbortSignal.abort() }));
	assert.equal(writes.length, 0, 'a cancelled turn writes no archive');
});

test('a small archive byte limit keeps the newest current-task items and names only sections it stored', async (t) => {
	const bridge = bridgeFor(28_700);
	const { result } = await deliverShape(t, sessionA(), { bridge, lastRequest: 'ACTIVE-LAST-A please carry on', inline: ['ACTIVE-REQUEST-A'], archiveLimitBytes: 300_000 });
	const archive = await readFile(result.archivePath, 'utf8');
	assert.ok(utf8(archive) <= 300_000, `${utf8(archive)} bytes`);
	assert.match(archive, /omitted by the archive byte limit/u);
	for (const [, section] of result.text.matchAll(/archive section "([^"]+)"/gu)) assert.match(archive, new RegExp(`^## ${section}$`, 'mu'));
});

test('pages the first active task after compaction within the ACP byte cap', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const block = (name, size) => `${name}\n` + 'context line with multibyte é\n'.repeat(Math.ceil(size / 30));
	const request = { messages: [
		user(block('CHECKPOINT', 34_000), 'compact-checkpoint'),
		user(block('CATALOG', 35_000), 'skill-catalog'),
		user(block('CURRENT-RULES', 15_000), 'agent-instructions'),
		user(block('CURRENT-RUNTIME', 35_000), 'runtime-context'),
		user('ACTIVE-REQUEST continue the audit'), user('ACTIVE-SKILL instructions', 'skill-invocation'),
		toolResult('call_active', block('RESULT', 20_000)),
	] };
	const bridge = { tag: 'dsh_tc_0123456789ab', header: 'Protocol '.repeat(4_000), names: ['read'] };
	const events = [];
	const { text, archivePath } = await deliverAcpContext(request, {
		contextDir: await tempContext(t), limitBytes: 150_000, bridge, onBudget: (event) => events.push(event),
	}).catch((error) => assert.fail(`${events.at(-1)?.reasonCode}: ${error.message}`));
	assert.ok(utf8(text) <= 150_000);
	for (const marker of ['ACTIVE-REQUEST', 'ACTIVE-SKILL', 'CURRENT-RULES', 'CURRENT-RUNTIME']) assert.ok(text.includes(marker), marker);
	assert.match(await readFile(archivePath, 'utf8'), /CHECKPOINT|CATALOG/u);
});

test('keeps a fitting largest-only offload when earlier results crowd it out', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const bridge = { tag: 'dsh_tc_0123456789ab', header: 'Tool protocol', names: ['read'] };
	const request = { messages: [toolResult('call_first', 'a'.repeat(3_800)), toolResult('call_second', 'b'.repeat(3_600)), toolResult('call_largest', 'z'.repeat(8_000))] };
	const result = await deliverAcpContext(request, { contextDir: await tempContext(t), incremental: true, bridge, limitBytes: 8_500, archiveLimitBytes: 4_050 });
	assert.ok(utf8(result.text) <= 8_500);
	const archive = await readFile(result.archivePath, 'utf8');
	assert.match(archive, /z{1000}/u);
	assert.doesNotMatch(archive, /a{1000}/u);
});

test('a priority result remains readable when only the second legacy prefix fits', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const fact = 'FACT: priority result verified';
	const tool = (id, n) => toolResult(id, id === 'a' ? fact + id.repeat(n - fact.length) : id.repeat(n));
	const bridge = { tag: 'dsh_tc_0123456789ab', names: ['read'], header: 'Bridge' };
	const request = { messages: [tool('c', 6000), tool('b', 7000), tool('a', 8000), tool('d', 1000)] };
	const limits = { limitBytes: 9000, archiveLimitBytes: 13100 };
	for (const current of [undefined, '  CURRENT é 😀\r\ncontinue  ']) {
		const { text, archivePath } = await deliverAcpContext({ messages: current === undefined ? request.messages : [...request.messages, user(current)] }, {
			...limits, contextDir, bridge, incremental: true, nativeRead: false,
		});
		assert.ok(utf8(text) <= limits.limitBytes);
		if (current !== undefined) assert.deepEqual(Buffer.from(text.slice(-current.length)), Buffer.from(current));
		// Follow only the path and range advertised for this result to the bridge reader.
		const stub = text.split('\n\n').find((part) => part.startsWith('Tool result: [id=a]'));
		const ref = stub?.match(/saved to: (.+) \(lines (\d+)-(\d+)\)/u);
		assert.ok(ref, 'the priority result has no readable reference');
		const [, filePath, from, to] = ref;
		assert.equal(filePath, archivePath);
		assert.equal(dirname(filePath), contextDir);
		assert.match(stub, new RegExp(`offset=${from}, limit=\\d+\\)`));
		const archive = await readFile(filePath, 'utf8');
		assert.ok(utf8(archive) <= limits.archiveLimitBytes);
		const lines = archive.split('\n');
		assert.ok(+from >= 1 && +to >= +from && +to <= lines.length);
		const page = lines.slice(+from - 1, +to).join('\n');
		assert.ok(page.includes(fact));
		const recoveredBytes = /a{5000,}/u.exec(page)?.[0].length ?? 0;
		assert.ok(recoveredBytes >= 5000, 'the advertised range must return the priority data');
		t.diagnostic(`prompt=${utf8(text)}/${limits.limitBytes}; arquivo=${utf8(archive)}/${limits.archiveLimitBytes}; recuperados=${recoveredBytes}; pedido humano=${current !== undefined}`);
	}
});

test('two results share a tight archive without losing the fact at byte 1800', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const fact = 'ONLY_FACT_9037';
	const current = 'continue';
	const { text, archivePath } = await deliverAcpContext({ messages: [toolResult('b', 'b'.repeat(6000)),
		toolResult('a', 'a'.repeat(1800) + fact + 'a'.repeat(6200 - fact.length)), user(current)] }, {
		contextDir, incremental: true, nativeRead: false, bridge: { header: 'B', names: ['read'], tag: 'dsh_tc_0123456789ab' },
		limitBytes: 4000, archiveLimitBytes: 8200,
	});
	assert.ok(utf8(text) <= 4000 && text.endsWith(current));
	const stub = text.split('\n\n').find(part => part.startsWith('Tool result: [id=a]'));
	const ref = stub?.match(/saved to: (.+) \(lines (\d+)-(\d+)\)/u);
	assert.ok(ref, 'result a must be recoverable through its own bridge reference');
	assert.equal(ref[1], archivePath);
	assert.equal(dirname(ref[1]), contextDir);
	const hint = /offset=(\d+), limit=(\d+)/u.exec(stub);
	assert.equal(hint[1], ref[2]);
	const archive = await readFile(ref[1], 'utf8');
	assert.ok(utf8(archive) <= 8200);
	assert.ok(archive.split('\n').slice(+hint[1] - 1, +hint[1] - 1 + +hint[2]).join('\n').includes(fact));
	t.diagnostic(`prompt=${utf8(text)}/4000; archive=${utf8(archive)}/8200`);
});

test('the tool-results archive respects its byte limit with multibyte output and truncation markers', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const bridge = { tag: 'dsh_tc_0123456789ab', header: 'Tool protocol', names: ['read'] };
	const request = { messages: [toolResult('call_wide', 'é'.repeat(4_000))] };
	for (const archiveLimitBytes of [600, 200]) {
		const contextDir = await tempContext(t);
		const { writes, writeFile } = await recordingWriter();
		const outcome = await deliverAcpContext(request, { contextDir, incremental: true, limitBytes: 1_000, archiveLimitBytes, bridge, writeFile }).catch((error) => error);
		for (const write of writes) assert.ok(write.bytes <= archiveLimitBytes, `${write.bytes} > ${archiveLimitBytes}`);
		if (outcome instanceof Error) {
			assert.equal(outcome.code, 'INVALID_REQUEST');
			continue;
		}
		assert.ok(utf8(outcome.text) <= 1_000);
		const archive = await readFile(outcome.archivePath, 'utf8');
		assert.match(archive, /\[truncated \d+ bytes by archive limit\]/u);
		assert.doesNotMatch(outcome.text, /Full output saved/u, 'a truncated archive is not called full');
	}
});

test('DSH 0.3.0-rc.5 mid-turn reminders and notices in the active span are movable to the archive', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const contextDir = await tempContext(t);
	const reminderBody = 'stale repeat reminder detail '.repeat(120);
	const request = {
		messages: [
			user('REAL_ACTIVE_REQUEST'),
			{ role: 'user', source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'repeat' }, content: reminderBody },
			{ role: 'user', source: { kind: 'spig-ops', form: 'notice', summary: 'pressure' }, content: 'pressure advisory '.repeat(80) },
			assistant('intermediate step'),
			user('follow up'),
		],
	};
	const result = await deliverAcpContext(request, { contextDir, limitBytes: 1200 });
	assert.ok(result.archivePath, 'oversized mid-turn reminders should page into archive rather than failing essential-over-limit');
	assert.ok(Buffer.byteLength(result.text) <= 1200);
	assert.ok(result.text.endsWith('follow up'));
});
