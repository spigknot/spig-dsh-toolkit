import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';

const diagnostic = fileURLToPath(new URL('../scripts/diagnose-antigravity.mjs', import.meta.url));

test('diagnostic reads rotation in order and reports budget outcomes without printing stored content', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'spig-diag-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const dir = join(home, 'plugins', 'subscriptions');
	await mkdir(dir, { recursive: true });
	const path = join(dir, 'subscriptions-lifecycle.log');
	const event = (stage, outcome, reasonCode, other) => ({ event: 'agy-budget', transport: 'acp', stage, outcome, reasonCode,
		prompt: 'PRIVATE_PROMPT', token: 'PRIVATE_TOKEN', arguments: { path: 'PRIVATE_ARGUMENT' },
		toolCallId: 'PRIVATE_CALL_ID', sessionId: 'PRIVATE_SESSION', stack: 'PRIVATE_STACK', requestCorrelation: 'SESSION_MARKER', ...other });
	await writeFile(`${path}.1`, `${JSON.stringify(event('session/prompt', 'retry', 'acp-transport', { retryAttempt: 1 }))}\n`);
	await writeFile(path, [event('session/prompt', 'rejected', 'fallback-over-limit', { fullTextBytes: 990972, limitBytes: 180000 }),
		event('context-delivery', 'adapted', 'archive-created', { fullTextBytes: 990972, deliveredTextBytes: 145021, limitBytes: 150000 }),
		event('initialize', 'fallback', 'acp-transport', {}), event('cli-prompt', 'rejected', 'compaction-quota', { transport: 'stream-json' }),
		event('SESSION_MARKER', 'rejected', 'acp-transport', {}),
		event('cli-prompt', 'normal', 'fits', { transport: 'stream-json', retryAttempt: 1, requestCorrelation: 'feedbeefcafe' }),
		{ event: 'antigravity-register:failed', error: 'PRIVATE_PROMPT', stack: 'PRIVATE_PROMPT' }].map((row) => JSON.stringify(row)).join('\n'));
	await writeFile(join(dir, 'agy-debug.log'), `${JSON.stringify({ failure: { code: 'INVALID_REQUEST', message: 'PRIVATE_PROMPT' } })}\n`);
	const child = spawnSync(process.execPath, [diagnostic], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
	assert.equal(child.status, 0, child.stderr);
	assert.doesNotMatch(child.stdout + child.stderr, /PRIVATE_|SESSION_MARKER/u);
	assert.match(child.stdout, /retryAcp=true/u);
	assert.match(child.stdout, /fallback=false/u);
	assert.match(child.stdout, /fallback=true/u);
	assert.match(child.stdout, /delivered=145021/u);
	assert.match(child.stdout, /cli-prompt normal fits .*retry=1 .*correlation=feedbeefcafe/u);
	assert.match(child.stdout, /compaction-quota/u);
});

test('an unmatched query never falls back to another ACP directory', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'spig-diag-unmatched-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const context = join(home, 'plugins', 'subscriptions', 'agy-acp', 'a'.repeat(64), 'context');
	await mkdir(context, { recursive: true });
	await writeFile(join(context, 'agy-context-PRIVATE_PATH.md'), 'PRIVATE_ARCHIVE');
	await writeFile(join(home, 'plugins', 'subscriptions', 'agy-acp', 'agy-acp-sessions.json'), JSON.stringify({ entries: { ['a'.repeat(64)]: {} } }));
	const run = (...args) => spawnSync(process.execPath, [diagnostic, ...args], {
		env: { ...process.env, DSH_HOME: home, DSH_SUBSCRIPTIONS_LIFECYCLE_LOG: '' }, encoding: 'utf8',
	});
	const global = run();
	assert.equal(global.status, 0, global.stderr);
	assert.match(global.stdout, /archives: 1\/32/u);
	const scoped = run('PRIVATE_QUERY');
	assert.equal(scoped.status, 0, scoped.stderr);
	assert.doesNotMatch(scoped.stdout, /archives:|latest server log:/u);
	assert.match(scoped.stdout, /no matching ACP storage/iu);
	assert.match(scoped.stdout, /global stored bindings: 1/u);
	assert.match(scoped.stdout, /Lifecycle Journal[^\n]*global/iu);
	assert.match(scoped.stdout, /Antigravity budget[^\n]*global/iu);
	assert.match(global.stdout, /ACP storage[^\n]*latest[^\n]*global/iu);
	assert.doesNotMatch(global.stdout + scoped.stdout + scoped.stderr, /PRIVATE_/u);
});

test('ambiguous substrings do not select a session and exact IDs win over substrings', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'spig-diag-ambiguous-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	for (const id of ['PRIVATE_TARGET-more', 'PRIVATE_TARGET']) {
		const dir = join(home, 'sessions', id);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(JSON.stringify({ type: id.endsWith('-more') ? 'session' : 'compaction/start' })));
	}
	const run = (query) => spawnSync(process.execPath, [diagnostic, query], {
		env: { ...process.env, DSH_HOME: home, DSH_SUBSCRIPTIONS_LIFECYCLE_LOG: '' }, encoding: 'utf8',
	});
	const ambiguous = run('PRIVATE_T');
	assert.equal(ambiguous.status, 0, ambiguous.stderr);
	assert.match(ambiguous.stdout, /ambiguous/iu);
	assert.doesNotMatch(ambiguous.stdout, /Session Summary|PRIVATE_/u);
	const exact = run('PRIVATE_TARGET');
	assert.equal(exact.status, 0, exact.stderr);
	assert.match(exact.stdout, /compactions: 1/u);
	assert.doesNotMatch(exact.stdout, /PRIVATE_/u);
});

test('budget events carry numeric buckets and a 12-hex correlation without raw session ids', async () => {
	const { emitAgyBudget, createRequestCorrelation } = await import('../components/subscriptions/lib/antigravity-budget-metrics.js');
	const { safeBudgetEvent } = await import('../components/subscriptions/lib/antigravity-budget-event.js');
	const correlation = createRequestCorrelation('session-PRIVATE-ID');
	assert.match(correlation, /^[a-f\d]{12}$/u);
	assert.notEqual(correlation, createRequestCorrelation('session-OTHER-ID'));
	const seen = [];
	await emitAgyBudget((event) => { seen.push(event); }, { transport: 'acp', stage: 'context-delivery', outcome: 'adapted',
		reasonCode: 'archive-created', limitBytes: 150000, fullTextBytes: 990972, deliveredTextBytes: 145021, essentialBytes: 12000,
		utf8Buckets: { system: 6390, bridge: 28747, user: 204, assistantText: 111605, callRecords: 111011, toolResults: 801056, injected: 36746, framing: 5952 },
		requestCorrelation: correlation, startedAt: Date.now() });
	assert.equal(seen.length, 1);
	const safe = safeBudgetEvent({ ...seen[0], prompt: 'PRIVATE_PROMPT', sessionId: 'session-PRIVATE-ID' });
	assert.ok(safe);
	assert.deepEqual(Object.keys(safe.utf8Buckets).sort(), ['assistantText', 'bridge', 'callRecords', 'framing', 'injected', 'system', 'toolResults', 'user']);
	assert.equal(safe.requestCorrelation, correlation);
	assert.doesNotMatch(JSON.stringify(safe), /PRIVATE/u);
});

test('acp delivery reports numeric buckets and essential bytes without prompts', async (t) => {
	const { deliverAcpContext } = await import('../components/subscriptions/lib/antigravity-context-delivery.js');
	const user = (content, kind = 'user') => ({ role: 'user', source: { kind }, content });
	const events = [];
	const request = { system: 'Follow the rules.', messages: [user('old question'), user('CURRENT REQUEST'), user('clock', 'time-context')] };
	const { text } = await deliverAcpContext(request, { limitBytes: 150_000, sessionId: 'session-PRIVATE-ID', onBudget: (event) => events.push(event) });
	assert.ok(text.includes('CURRENT REQUEST'));
	assert.equal(events.length, 1);
	assert.deepEqual(Object.keys(events[0].utf8Buckets).sort(), ['assistantText', 'bridge', 'callRecords', 'framing', 'injected', 'system', 'toolResults', 'user']);
	assert.equal(Object.hasOwn(events[0], 'essentialBytes'), false);
	assert.match(events[0].requestCorrelation, /^[a-f\d]{12}$/u);
	assert.doesNotMatch(JSON.stringify(events[0]), /PRIVATE-ID/u);
	const total = events[0].utf8Buckets.system + events[0].utf8Buckets.bridge + events[0].utf8Buckets.user + events[0].utf8Buckets.assistantText + events[0].utf8Buckets.callRecords + events[0].utf8Buckets.toolResults + events[0].utf8Buckets.injected + events[0].utf8Buckets.framing;
	assert.ok(total <= events[0].fullTextBytes, `${total} > ${events[0].fullTextBytes}`);
});

test('cli rejects an oversized request with numeric buckets and correlation', async () => {
	const { createAgy } = await import('../components/subscriptions/lib/antigravity-cli-local.js');
	const events = [];
	const agy = createAgy({ spawn: () => { throw new Error('must not spawn'); }, bin: 'agy-under-test', fixOf: () => false, onBudget: (event) => events.push(event) });
	await agy.run({ model: 'test', sessionId: 'session-PRIVATE-CLI', messages: [
		{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }, { role: 'user', source: { kind: 'user' }, content: 'é'.repeat(90_001) },
	] }).catch((error) => assert.equal(error.code, 'INVALID_REQUEST'));
	assert.equal(events.length, 1);
	assert.equal(events[0].reasonCode, 'essential-over-limit');
	assert.ok(Number.isSafeInteger(events[0].utf8Buckets.user));
	assert.match(events[0].requestCorrelation, /^[a-f\d]{12}$/u);
	assert.doesNotMatch(JSON.stringify(events[0]), /PRIVATE-CLI/u);
});

test('acp corrective retry that cannot fit emits budget-over-limit with correlation', async (t) => {
	const { mkdtemp, rm } = await import('node:fs/promises');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const { createAcpTransport } = await import('../components/subscriptions/lib/antigravity-acp-transport.js');
	const { ACP_DENIED_ANSWER } = await import('../components/subscriptions/lib/antigravity-acp-client.js');
	const root = await mkdtemp(join(tmpdir(), 'spig-acp-budget-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const prompts = [];
	const events = [];
	const mk = (limitBytes, reply) => createAcpTransport({ root, limitBytes, modeOf: () => 'acp',
		onBudget: (event) => events.push(event),
		fallback: async function* () { throw new Error('fallback must not run'); },
		clientFactory: () => ({ alive: true, async initialize() {}, async newSession() { return 'agy-seeded'; },
			async loadSession() { return true; }, async *prompt({ text }) { prompts.push(text); yield { type: 'text-delta', text: reply }; yield { type: 'finish', reason: { kind: 'stop' } }; }, dispose() {} }) });
	const seed = mk(150_000, 'seeded');
	const resumed = mk(200, ACP_DENIED_ANSWER);
	t.after(async () => { await seed.disposeAll(); await resumed.disposeAll(); });
	const ask = (text) => ({ role: 'user', content: text });
	const options = { sessionId: 'session-PRIVATE-CORR', model: 'm', tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }] };
	const collect = async (iter) => { const out = []; for await (const chunk of iter) out.push(chunk); return out; };
	await collect(seed.stream({ ...options, messages: [ask('first')] }));
	await seed.disposeAll();
	await assert.rejects(collect(resumed.stream({ ...options, messages: [ask('first'), { role: 'assistant', content: 'seeded' }, ask('continue')] })), { code: 'INVALID_REQUEST' });
	const blocked = events.find((event) => event.stage === 'session/prompt' && event.reasonCode === 'budget-over-limit');
	assert.ok(blocked, `no budget-over-limit in ${JSON.stringify(events.map((event) => event.reasonCode))}`);
	assert.match(blocked.requestCorrelation, /^[a-f\d]{12}$/u);
	assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE-CORR/u);
});

test('diagnostic shows the 12-hex correlation without raw session ids', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'spig-diag-corr-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	await mkdir(join(home, 'plugins', 'subscriptions'), { recursive: true });
	const path = join(home, 'plugins', 'subscriptions', 'subscriptions-lifecycle.log');
	await writeFile(path, `${JSON.stringify({ event: 'agy-budget', transport: 'acp', stage: 'session/prompt', outcome: 'rejected', reasonCode: 'budget-over-limit', limitBytes: 150000, fullTextBytes: 160000, requestCorrelation: 'abcdef123456' })}\n`);
	const child = spawnSync(process.execPath, [diagnostic], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /correlation=abcdef123456/u);
	assert.doesNotMatch(child.stdout, /PRIVATE/u);
});

test('session diagnostics count terminal errors in later Zstandard frames without echoing the session ID', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'spig-diag-session-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const dir = join(home, 'sessions', 'workspace', 'session-SYNTHETIC-ID');
	await mkdir(dir, { recursive: true });
	const frame = (record) => zstdCompressSync(JSON.stringify(record) + '\n');
	await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
		frame({ type: 'session' }), frame({ type: 'compaction/start' }),
		frame({ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'PRIVATE_DETAIL' } } } }),
	]));
	const child = spawnSync(process.execPath, [diagnostic, 'session-SYNTHETIC-ID'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /compactions: 1/u);
	assert.match(child.stdout, /MODEL_SWITCH_COMPACTION_FAILED/u);
	assert.doesNotMatch(child.stdout, /SYNTHETIC-ID|PRIVATE_DETAIL/u);
});

test('session diagnostics extract rc.5 reason.failure.code in assistant/attempt and support plain session.v4.jsonl', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'spig-diag-rc5-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const dir = join(home, 'sessions', 'workspace', 'session-RC5-PLAIN');
	await mkdir(dir, { recursive: true });
	const lines = [
		JSON.stringify({ type: 'session' }),
		JSON.stringify({ type: 'assistant/attempt', time: Date.now(), data: { stream: [{ chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'PRIVATE_QUOTA_BODY' } } } }] } }),
		JSON.stringify({ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'PRIVATE_NET' } } } }),
	].join('\n') + '\n';
	await writeFile(join(dir, 'session.v4.jsonl'), lines, 'utf8');
	const child = spawnSync(process.execPath, [diagnostic, 'session-RC5-PLAIN'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /error attempts: 1, terminal errors: 1/u);
	assert.match(child.stdout, /\[QUOTA\]/u);
	assert.match(child.stdout, /\[TRANSPORT\]/u);
	assert.doesNotMatch(child.stdout, /PRIVATE_QUOTA_BODY|PRIVATE_NET/u);
});
