import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { agyBridgeFor, buildPrompt, createAgy, finalPrompt, noteRecoveryFailure, parseModels, classifyFailure, parseUsage } from '../components/subscriptions/lib/antigravity-cli-local.js';
import { streamCliResult } from '../components/subscriptions/lib/antigravity-cli-adapter.js';

import { markSwitchSummaryMessages, isSwitchSummaryMessages } from '../components/subscriptions/lib/compaction-switch-wire.js';

test('marking a switch summary creates a call-local, non-serializable identity', () => {
	const stock = Object.freeze([{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }]);
	const marked = markSwitchSummaryMessages(stock);
	assert.notEqual(marked, stock);
	assert.notEqual(marked[0], stock[0]);
	assert.equal(marked[0].content, stock[0].content);
	assert.equal(JSON.stringify(marked), JSON.stringify(stock));
	assert.ok(isSwitchSummaryMessages(marked));
	assert.ok(!isSwitchSummaryMessages(stock));
	assert.ok(isSwitchSummaryMessages([...marked]), 'file projection copies the array but keeps the stock instruction object');
	assert.ok(!isSwitchSummaryMessages([{ ...marked[0] }]));
	assert.notEqual(marked[0], markSwitchSummaryMessages(stock)[0]);
});

/** Minimal stand-in for a spawned CLI that records its argv and what it was fed on stdin. */
function fakeSpawn(behaviour) {
	const calls = [];
	const spawn = (bin, args, options) => {
		const call = { bin, args, options, stdin: '', settings: undefined };
		// The transport deletes its temp directory on return, so snapshot the policy here.
		const settingsAt = args.indexOf('--settings');
		if (settingsAt !== -1) {
			try {
				call.settings = JSON.parse(readFileSync(args[settingsAt + 1], 'utf8'));
			} catch {}
		}
		calls.push(call);
		const child = new EventEmitter();
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.stdin = new PassThrough();
		child.stdin.on('data', (chunk) => { call.stdin += chunk; });
		child.kill = () => {};
		setImmediate(() => behaviour({ args, stdout: child.stdout, stderr: child.stderr, child }));
		return child;
	};
	return { spawn, calls };
}

const wireText = call => JSON.parse(call.stdin).message.content[0].text;
function switchWireFixture() {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
		child.emit('close', 0);
	});
	const events = [];
	const agy = createAgy({ spawn, fixOf: () => true, guardOf: () => true, onBudget: event => events.push(event) });
	const stock = [
		{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'MAP=produção 🐈' }] },
		{ role: 'assistant', content: [{ type: 'text', text: 'saved' }] },
		{ role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }] }
	];
	const opts = { model: 'fake', purpose: 'compaction', sessionId: 'same', maxTokens: 1936, messages: stock };
	return { run: agy.run, calls, events, stock, opts };
}

test('CLI puts the effective switch summary cap on the real wire once, with no cross-talk', async () => {
	const { run, calls, events, stock, opts } = switchWireFixture();
	const original = finalPrompt(buildPrompt(opts), true);
	// Same content/session for every call. The final text-only instruction survives
	// DSH's file projection, which may return a *different* array to the adapter.
	await Promise.all([512, 1936].map(maxTokens => run({ ...opts, maxTokens, messages: [...markSwitchSummaryMessages(stock)] })));
	await run(opts);
	await run({ ...opts, purpose: undefined, messages: markSwitchSummaryMessages(stock) });
	assert.equal(calls.length, 4);
	for (const limit of [409, 1548]) {
		const needle = `Keep the checkpoint under ${limit} output tokens`;
		const text = calls.map(wireText).find(s => s.includes(needle));
		assert.ok(text?.startsWith(original), `missing exactly preserved stock prefix with hint for ${limit}`);
		assert.equal(text.split('Keep the checkpoint under').length, 2, 'one hint on the wire');
		const e = events.find(e => e.deliveredTextBytes === Buffer.byteLength(text));
		assert.equal(e?.fullTextBytes, Buffer.byteLength(text));
		assert.equal(Object.values(e.utf8Buckets).reduce((a, b) => a + b), e.fullTextBytes);
	}
	assert.equal(wireText(calls[2]), original);
	assert.equal(wireText(calls[3]), original, 'a conversation never receives a summary hint');
	assert.doesNotMatch(JSON.stringify(events), /Keep the checkpoint|maxTokens|MAP=|switchSummary/iu);
});

test('switch hints never change CLI admission at 179999, 180000 or 180001 UTF-8 bytes', async () => {
	for (const bytes of [179_999, 180_000, 180_001]) {
		const { run, calls, events, stock, opts } = switchWireFixture();
		const block = stock[0].content[0];
		block.text += 'b'.repeat(bytes - Buffer.byteLength(finalPrompt(buildPrompt(opts), true)));
		const original = finalPrompt(buildPrompt(opts), true);
		assert.equal(Buffer.byteLength(original), bytes);
		const invoke = () => run({ ...opts, messages: markSwitchSummaryMessages(stock) });
		if (bytes > 180_000) {
			await assert.rejects(invoke, error => error.code === 'INVALID_REQUEST' && error.message.includes(`${bytes} UTF-8 bytes`));
			assert.equal(calls.length, 0, 'the guard rejected the original, with no provider fallback');
			assert.equal(events.at(-1).reasonCode, 'compaction-input-over-limit');
			assert.equal(events.at(-1).deliveredTextBytes, 0);
		} else {
			await invoke();
			assert.equal(calls.length, 1);
			assert.equal(wireText(calls[0]), original);
			assert.equal(events.at(-1).deliveredTextBytes, bytes);
		}
		assert.equal(events.at(-1).fullTextBytes, bytes);
		assert.equal(Object.values(events.at(-1).utf8Buckets).reduce((a, b) => a + b), bytes);
	}
});

const modelsOutput = [
	'Fetching available models...',
	'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
	'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
	''
].join('\n');

test('parseModels keeps only <slug>\t<label> rows', () => {
	assert.deepEqual(parseModels(modelsOutput), [
		{ id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
		{ id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' }
	]);
});

test('buildPrompt sends one user turn verbatim and refuses non-text blocks', () => {
	assert.equal(buildPrompt({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }), 'hi');
	assert.match(buildPrompt({ messages: [
		{ role: 'user', content: [{ type: 'text', text: 'q' }] },
		{ role: 'assistant', content: [{ type: 'text', text: 'a' }] },
		{ role: 'user', content: [{ type: 'text', text: 'q2' }] }
	] }), /^User: q\n\nAssistant: a\n\nUser: q2$/);
	assert.throws(() => buildPrompt({ messages: [{ role: 'user', content: [{ type: 'image', attachment: {} }] }] }), /text-only/u);
});

test('buildPrompt drops reasoning and tool-call blocks so a mid-session switch survives', () => {
	const prompt = buildPrompt({ messages: [
		{ role: 'user', content: [{ type: 'text', text: 'q' }] },
		{ role: 'assistant', content: [{ type: 'reasoning', text: 'private thinking' }, { type: 'tool-call', name: 'pwsh', arguments: '{"command":"ls"}' }, { type: 'text', text: 'a' }] },
		{ role: 'user', content: [{ type: 'reasoning', text: 'more thinking' }, { type: 'text', text: 'q2' }] }
	] });
	assert.equal(prompt, 'User: q\n\nAssistant: a\n\nUser: q2');
	assert.doesNotMatch(prompt, /thinking|ls/u);
});

test('buildPrompt keeps tool-result text and still refuses a nested image', () => {
	const prompt = buildPrompt({ messages: [
		{ role: 'user', content: [{ type: 'text', text: 'q' }] },
		{ role: 'assistant', content: [{ type: 'text', text: 'a' }] },
		{ role: 'tool', content: [{ type: 'tool-result', content: [{ type: 'text', text: 'ok' }] }] },
		{ role: 'user', content: [{ type: 'text', text: 'next' }] }
	] });
	assert.match(prompt, /Tool result: ok\n\nUser: next$/u);
	assert.throws(() => buildPrompt({ messages: [
		{ role: 'tool', content: [{ type: 'tool-result', content: [{ type: 'text', text: 'ok' }, { type: 'image', attachment: {} }] }] }
	] }), /text-only/u);
});

test('with the route fix on, the CLI is called shell-free and the prompt says so', async () => {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		// `--output-format stream-json` on 1.5.14: one event per line, last one wins.
		stdout.end([
			'{"event":"init","conversation_id":"c1","init":{"model":"gemini-4-hydrogen-medium"}}',
			'{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"OK"}}',
			JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK\n', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6, thinking_tokens: 1 } } }),
			''
		].join('\n'));
		child.emit('close', 0);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test' });
	const result = await agy.run({ model: 'gemini-4-hydrogen-medium', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
	assert.equal(result.text, 'OK\n');
	assert.equal(result.usage.totalTokens, 6);
	assert.equal(result.usage.reasoningTokens, 1);
	const [call] = calls;
	assert.equal(call.bin, 'agy-under-test');
	assert.equal(call.options.shell, false);
	// The prompt rides stdin, never argv: argv has a hard size cap on Windows.
	assert.deepEqual(call.args.slice(0, 4), ['--input-format', 'stream-json', '--output-format', 'stream-json']);
	assert.ok(call.args.includes('gemini-4-hydrogen-medium'));
	assert.ok(!call.args.some((arg) => arg.includes('"hi"')), 'prompt must not appear in argv');
	const turn = JSON.parse(call.stdin.trim());
	assert.equal(turn.event, 'user');
	// The route note comes first, then the request itself.
	const text = turn.message.content[0].text;
	assert.match(text, /^Route note:/u);
	assert.match(text, /\n\nhi$/u);
	// The policy is a file (argv has a size cap), passed by path.
	const settingsPath = call.args[call.args.indexOf('--settings') + 1];
	assert.match(settingsPath, /settings\.json$/u);
	assert.deepEqual(call.settings, {
		permissions: {
			allow: ['read_file(*)', 'read_url(*)'],
			deny: ['write_file(*)', 'command(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)']
		}
	});
	// Without a workspace the CLI runs in its temp directory and adds nothing.
	assert.ok(!call.args.includes('--add-dir'), 'no workspace, no --add-dir');
	assert.ok(settingsPath.startsWith(call.options.cwd), 'policy lives next to the run cwd');
	assert.match(settingsPath, /settings\.json$/u);
});

test('with the route fix off, every CLI tool is granted and no note is added', async () => {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
		child.emit('close', 0);
	});
	// The switch is read per call, so the same transport follows a live change.
	let fix = false;
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => fix });
	await agy.run({ model: 'gemini-4-hydrogen-medium', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
	const [call] = calls;
	// No note: the prompt is exactly the request.
	assert.equal(JSON.parse(call.stdin.trim()).message.content[0].text, 'hi');
	// Every tool granted, and no deny list at all.
	assert.deepEqual(call.settings, { permissions: { allow: ['*'] } });
});

test('the route fix follows the switch without rebuilding the transport', async () => {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
		child.emit('close', 0);
	});
	let fix = true;
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => fix });
	const run = () => agy.run({ model: 'gemini-4-hydrogen-medium', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
	await run();
	fix = false;
	await run();
	const [on, off] = calls;
	assert.deepEqual(on.settings.permissions, {
		allow: ['read_file(*)', 'read_url(*)'],
		deny: ['write_file(*)', 'command(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)']
	});
	assert.match(JSON.parse(on.stdin.trim()).message.content[0].text, /^Route note:/u);
	assert.deepEqual(off.settings, { permissions: { allow: ['*'] } });
	assert.equal(JSON.parse(off.stdin.trim()).message.content[0].text, 'hi');
});

test('a session workspace becomes the CLI cwd and is registered with --add-dir', async () => {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
		child.emit('close', 0);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test' });
	await agy.run({ model: 'gemini-4-hydrogen-medium', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], workspaceDir: 'D:\\Projetos\\SIG' });
	const [call] = calls;
	const at = call.args.indexOf('--add-dir');
	assert.notEqual(at, -1);
	assert.equal(call.args[at + 1], 'D:\\Projetos\\SIG');
	assert.equal(call.options.cwd, 'D:\\Projetos\\SIG');
	// The policy file still lives in the temp directory, not in the repo.
	const settingsPath = call.args[call.args.indexOf('--settings') + 1];
	assert.ok(!settingsPath.startsWith('D:\\Projetos\\SIG'), 'policy must not pollute the workspace');
	assert.deepEqual(call.settings, {
		permissions: {
			allow: ['read_file(*)', 'read_url(*)'],
			deny: ['write_file(*)', 'command(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)']
		}
	});
});

test('a prompt far past the Windows command-line cap is still delivered', async () => {
	// ~4x the ~32 KB argv cap, yet under the route's prompt ceiling.
	const longText = 'x'.repeat(128 * 1024);
	let seen = '';
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
		child.emit('close', 0);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test' });
	await agy.run({ model: 'gemini-4-hydrogen-medium', messages: [{ role: 'user', content: [{ type: 'text', text: longText }] }] });
	const [call] = calls;
	const argvBytes = call.args.reduce((total, arg) => total + Buffer.byteLength(arg) + 1, 0);
	assert.ok(argvBytes < 8192, `argv stayed small (${argvBytes} bytes)`);
	seen = JSON.parse(call.stdin.trim()).message.content[0].text;
	// The route note prefixes the prompt; the payload itself must survive whole.
	assert.ok(seen.endsWith(longText), 'prompt body delivered intact');
});

test('the quota report becomes one window per bucket, remaining turned into used', () => {
	// Shape captured from `agy -p /usage --output-format json` on 1.5.14.
	const payload = { command: { name: 'usage', data: { groups: [
		{ name: 'Gemini Models', buckets: [
			{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9678482413291931, reset_time: '2026-11-29T19:31:40Z' },
			{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.9442857503890991, reset_time: '2026-11-23T05:31:40Z' }
		] },
		{ name: 'Claude and GPT models', buckets: [
			{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.9427, reset_time: '2026-11-29T21:42:20Z' }
		] },
		{ name: 'Unmetered', buckets: [{ id: 'x', window: 'weekly', remaining_fraction: 0.5 }] }
	] } } };
	const windows = parseUsage(payload);
	assert.deepEqual(windows.map((w) => `${w.scope}/${w.kind}`), [
		'Gemini Models/weekly',
		'Gemini Models/session',
		'Claude and GPT models/weekly'
	]);
	assert.ok(Math.abs(windows[0].usedPercent - 3.215175867080689) < 1e-9);
	assert.equal(windows[1].resetsAt, Date.parse('2026-11-23T05:31:40Z'));
	assert.deepEqual(parseUsage({}), []);
});

test('a quota failure surfaces once, as RATE_LIMIT, without another attempt', async () => {
	let attempts = 0;
	const { spawn } = fakeSpawn(({ stderr, child }) => {
		attempts += 1;
		stderr.end('AGY_ERROR: {"short_error":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED","retryable":false}');
		child.emit('close', 1);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test' });
	await assert.rejects(
		agy.run({ model: 'gemini-4-hydrogen-medium', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
		(error) => error.code === 'RATE_LIMIT' && error.status === 429
	);
	assert.equal(attempts, 1);
});

test('a signed-out CLI is reported as AUTH, not as a model failure', () => {
	assert.equal(classifyFailure('UNAUTHENTICATED: please sign in').code, 'AUTH');
	assert.equal(classifyFailure('boom').code, 'ANTIGRAVITY_CLI');
});

test('listing models runs the CLI once and then serves the cached catalog', async () => {
	let runs = 0;
	const { spawn } = fakeSpawn(({ stdout, child }) => {
		runs += 1;
		stdout.end('gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n');
		child.emit('close', 0);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test' });
	assert.equal((await agy.listModels()).length, 1);
	assert.equal((await agy.listModels()).length, 1);
	assert.equal(runs, 1);
});

test('a late CLI version cannot repopulate the cache after unmount', async () => {
	const cp = (await import('node:child_process')).default;
	const { syncBuiltinESMExports } = await import('node:module');
	const { readAgyVersion, onAgyTransportChange } = await import('../components/subscriptions/lib/antigravity-cli-local.js?version-test');
	const original = cp.spawn;
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end(calls.length === 1 ? '1.0.0\n' : '2.0.0\n');
		child.emit('close', 0);
	});
	try {
		cp.spawn = spawn;
		syncBuiltinESMExports();
		const off = onAgyTransportChange(() => {});
		const old = readAgyVersion();
		off();
		assert.equal(await old, '1.0.0');
		assert.equal(await readAgyVersion(), '2.0.0');
		assert.equal(await readAgyVersion(), '2.0.0');
		assert.equal(calls.length, 2);
	} finally { cp.spawn = original; syncBuiltinESMExports(); }
});

test('the CLI version is read once and reported', async () => {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('1.5.15\n');
		child.emit('close', 0);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test' });
	assert.equal(await agy.version(), '1.5.15');
	assert.deepEqual(calls[0].args, ['--version']);
});

test('the opt-in journal records sizes and failure codes without text excerpts', async () => {
	const log = join(tmpdir(), `dsh-agy-test-${Date.now()}.log`);
	let failure = false;
	const { spawn } = fakeSpawn(({ stdout, child }) => {
		const result = failure ? { status: 'ERROR', error: 'PRIVATE_PROVIDER_FAILURE' } : { status: 'SUCCESS', response: 'PRIVATE_RESPONSE' };
		stdout.end(`${JSON.stringify({ event: 'result', result })}\n`);
		child.emit('close', 0);
	});
	const prevDebug = process.env.DSH_AGY_DEBUG;
	const prevLog = process.env.DSH_AGY_DEBUG_LOG;
	process.env.DSH_AGY_DEBUG = '1';
	process.env.DSH_AGY_DEBUG_LOG = log;
	try {
		const agy = createAgy({ spawn, bin: 'agy-under-test' });
		const request = { model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: [{ type: 'text', text: 'PRIVATE_PROMPT' }] }] };
		await agy.run(request);
		failure = true;
		await assert.rejects(agy.run(request), { code: 'ANTIGRAVITY_CLI' });
		const logged = readFileSync(log, 'utf8');
		const [line, failed] = logged.trim().split('\n').map(JSON.parse);
		assert.equal(line.model, 'gemini-4-hydrogen');
		assert.equal(line.fix, true);
		assert.ok(line.promptBytes > 0);
		assert.equal(line.responseBytes, Buffer.byteLength('PRIVATE_RESPONSE'));
		assert.ok(line.ms >= 0);
		assert.deepEqual(failed.failure, { code: 'ANTIGRAVITY_CLI' });
		assert.doesNotMatch(logged, /PRIVATE_|promptTail|responseHead/u);
	} finally {
		if (prevDebug === undefined) delete process.env.DSH_AGY_DEBUG;
		else process.env.DSH_AGY_DEBUG = prevDebug;
		if (prevLog === undefined) delete process.env.DSH_AGY_DEBUG_LOG;
		else process.env.DSH_AGY_DEBUG_LOG = prevLog;
		await rm(log, { force: true });
	}
});

test('oversized history raises DSH context overflow without launching the CLI', async () => {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"stale topic"}}\n');
		child.emit('close', 0);
	});
	const budget = [];
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => false, onBudget: (event) => budget.push(event) });
	const request = { model: 'test', messages: [
		{ role: 'user', content: 'q' },
		{ role: 'assistant', content: 'ó'.repeat(100_000) },
		{ role: 'user', content: 'PRIVATE_CURRENT_REQUEST' }
	] };
	await assert.rejects(agy.run(request), { code: 'ANTIGRAVITY_PROMPT_TOO_LARGE' });
	assert.equal(calls.length, 0);
	assert.equal(budget.length, 1);
	assert.equal(budget[0].event, 'agy-budget');
	assert.equal(budget[0].reasonCode, 'compaction-required');
	assert.equal(budget[0].fullTextBytes, Buffer.byteLength(buildPrompt(request)));
	assert.deepEqual(Object.keys(budget[0].utf8Buckets).sort(), ['assistantText', 'bridge', 'callRecords', 'framing', 'injected', 'system', 'toolResults', 'user']);
	assert.ok(budget[0].essentialBytes > 0 && budget[0].essentialBytes < budget[0].limitBytes);
	assert.ok(budget[0].elapsedMs >= 0);
	assert.doesNotMatch(JSON.stringify(budget), /PRIVATE_CURRENT_REQUEST/u);
});

test('the answer is returned as soon as the result arrives, without waiting for agy to exit', async () => {
	// agy 1.5.16 in a git workspace keeps running ~10 minutes after its result.
	let killed = false;
	const { spawn } = fakeSpawn(({ stdout, child }) => {
		child.kill = () => { killed = true; };
		stdout.write('{"event":"init","conversation_id":"c"}\n');
		stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"pronto"}}\n');
		// no end, no close: the process lingers
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test', timeoutMs: 60_000 });
	const started = Date.now();
	const result = await agy.run({ model: 'test', messages: [{ role: 'user', content: 'q' }] });
	assert.equal(result.text, 'pronto');
	assert.ok(Date.now() - started < 5_000);
	assert.equal(killed, true, 'the lingering process is terminated');
});

test('a quota error result is classified as a rate limit, not a generic failure', async () => {
	const { spawn } = fakeSpawn(({ stdout, child }) => {
		child.kill = () => {};
		stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '', error: 'transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 107h16m44s.' } })}\n`);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test' });
	await assert.rejects(agy.run({ model: 'test', messages: [{ role: 'user', content: 'q' }] }), (error) => error.code === 'RATE_LIMIT' && /Individual quota reached/u.test(error.message));
});

test('compaction quota is reported without repeating failure text or spawning its retry', async () => {
	const events = [];
	const secret = 'PRIVATE_QUOTA_ERROR';
	const { spawn, calls } = fakeSpawn(({ stdout }) => {
		stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: `${secret}: HTTP 429, quota exhausted` } })}\n`);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test', onBudget: (event) => {
		events.push(event);
		if (event.outcome === 'rejected') return Promise.reject(new Error('unavailable sink'));
	} });
	const options = { model: 'test', sessionId: 'PRIVATE_SESSION', signal: new AbortController().signal,
		messages: [{ role: 'user', content: 'PRIVATE_PROMPT' }] };
	const error = await agy.run({ ...options, purpose: 'compaction' }).catch((error) => error);
	assert.equal(error.code, 'RATE_LIMIT');
	assert.equal(noteRecoveryFailure(options.sessionId, error, options.signal), true);
	await assert.rejects(agy.run(options), { code: 'RATE_LIMIT' });
	assert.equal(calls.length, 1);
	const quota = events.filter(({ reasonCode }) => reasonCode === 'compaction-quota');
	assert.deepEqual(quota.map(({ outcome, retryAttempt, deliveredTextBytes }) => [outcome, retryAttempt, Boolean(deliveredTextBytes)]),
		[['rejected', 0, true], ['rejected', 1, false]]);
	assert.equal(quota[1].deliveredTextBytes, 0);
	assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/u);
});

test('identical CLI requests in the same session and signal are separate budget operations', async () => {
	const events = [];
	const agy = createAgy({ onBudget: event => events.push(event) });
	const options = { sessionId: 'PRIVATE_SESSION', signal: new AbortController().signal,
		messages: [{ role: 'user', content: 'x'.repeat(190_000) }] };
	for (let i = 0; i < 2; i++) await assert.rejects(agy.run(options), { code: 'INVALID_REQUEST' });
	assert.deepEqual(events.map(e => e.retryAttempt), [0, 0]);
	assert.match(events[0].requestCorrelation, /^[0-9a-f]{12}$/u);
	assert.notEqual(events[0].requestCorrelation, events[1].requestCorrelation);
});

test('with the long-prompt guard off the route sends everything, as before', async () => {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
		child.emit('close', 0);
	});
	const events = [];
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => false, guardOf: () => false,
		onBudget: (event) => { events.push(event); return new Promise(() => {}); } });
	const text = 'é'.repeat(130_000);
	await agy.run({ model: 'test', messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }, { role: 'user', content: text }] });
	assert.equal(calls.length, 1);
	const delivered = JSON.parse(calls[0].stdin.trim()).message.content[0].text;
	assert.ok(delivered.endsWith(text));
	assert.equal(events.length, 1);
	assert.equal(events[0].outcome, 'bypass');
	assert.equal(events[0].reasonCode, 'guard-disabled');
	assert.equal(events[0].fullTextBytes, Buffer.byteLength(delivered));
	assert.equal(events[0].deliveredTextBytes, events[0].fullTextBytes);
});

test('a prompt exactly at the ceiling is sent whole', async () => {
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
		child.emit('close', 0);
	});
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => false });
	const text = 'x'.repeat(180_000 - 2) + 'é';
	assert.equal(Buffer.byteLength(text, 'utf8'), 180_000);
	await agy.run({ model: 'test', messages: [{ role: 'user', content: text }] });
	assert.equal(JSON.parse(calls[0].stdin.trim()).message.content[0].text, text);
});

test('a non-compactable oversized request fails with INVALID_REQUEST before spawn', async () => {
	const { spawn, calls } = fakeSpawn(() => {});
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => false });
	await assert.rejects(agy.run({ model: 'test', messages: [
		{ role: 'user', content: 'q' },
		{ role: 'assistant', content: 'a' },
		{ role: 'user', content: 'é'.repeat(90_001) }
	] }), { code: 'INVALID_REQUEST', message: /current request with its instructions alone/u });
	assert.equal(calls.length, 0);
});

test('an oversized active tool trajectory is not recoverable by compacting earlier history', async () => {
	const { spawn, calls } = fakeSpawn(() => {});
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => false });
	await assert.rejects(agy.run({ model: 'test', messages: [
		{ role: 'user', content: 'prior question' },
		{ role: 'assistant', content: 'prior answer' },
		{ role: 'user', source: { kind: 'user' }, content: 'CURRENT REQUEST' },
		{ role: 'assistant', content: [{ type: 'text', text: 'progress ' + '界'.repeat(60_000) }, { type: 'tool-call', id: 'A', name: 'read', arguments: {} }] },
		{ role: 'tool', toolCallId: 'A', content: 'small result' }
	] }), { code: 'INVALID_REQUEST', message: /active trajectory.*UTF-8 bytes/iu });
	assert.equal(calls.length, 0);
});

test('a subagent notification after a text step cannot make the initiating request compactable', async () => {
	const { spawn, calls } = fakeSpawn(() => {});
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => false });
	await assert.rejects(agy.run({ model: 'test', messages: [
		{ role: 'user', content: 'old question' },
		{ role: 'assistant', content: 'old answer' },
		{ role: 'user', source: { kind: 'user' }, content: 'x'.repeat(150_000) },
		{ role: 'assistant', content: 'intermediate progress' },
		{ role: 'user', source: { kind: 'subagent-settled' }, content: 'subagent finished' },
		{ role: 'assistant', content: [{ type: 'tool-call', id: 'A', name: 'read', arguments: {} }] },
		{ role: 'tool', toolCallId: 'A', content: 'é'.repeat(20_000) },
	] }), { code: 'INVALID_REQUEST', message: /active trajectory.*UTF-8 bytes/iu });
	assert.equal(calls.length, 0);
});

test('late bridge correction overflow does not spawn or request surface recovery', async () => {
	const options = { model: 'test', sessionId: 'cli-correction', tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
		messages: [{ role: 'user', content: 'current request' }] };
	const { tag } = agyBridgeFor(options, { enabled: true });
	const invalid = `${'界'.repeat(60_000)}\n<${tag}>{"name":"unknown","arguments":{}}</${tag}>`;
	const { spawn, calls } = fakeSpawn(({ stdout, child }) => {
		stdout.end(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: invalid } })}\n`);
		child.emit('close', 0);
	});
	const events = [];
	const agy = createAgy({ spawn, bin: 'agy-under-test', bridgeOf: () => true, onBudget: event => events.push(event) });
	await assert.rejects(async () => {
		for await (const chunk of streamCliResult(agy.run, options)) assert.fail(`unexpected chunk: ${chunk.type}`);
	}, { code: 'INVALID_REQUEST' });
	assert.equal(calls.length, 1, 'only the initial prompt reached stdin');
	assert.deepEqual(events.map(e => e.retryAttempt), [0, 1]);
	assert.equal(events[0].requestCorrelation, events[1].requestCorrelation);
});

test('the CLI distinguishes all oversized requests that cannot be compacted', async () => {
	const { spawn, calls } = fakeSpawn(() => {});
	const events = [];
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => false, onBudget: (event) => events.push(event) });
	const ask = (content) => ({ role: 'user', content });
	await assert.rejects(agy.run({ model: 'test', purpose: 'compaction', messages: [ask('x'.repeat(180_000)), ask('summarize this region')] }),
		{ code: 'INVALID_REQUEST', message: /summariz/u });
	await assert.rejects(agy.run({ model: 'test', messages: [ask('é'.repeat(90_001))] }), { code: 'INVALID_REQUEST' });
	await assert.rejects(agy.run({ model: 'test', messages: [ask('current'),
		{ role: 'assistant', content: [{ type: 'text', text: '界'.repeat(60_000) }, { type: 'tool-call', id: 'A', name: 'read', arguments: {} }] },
		{ role: 'tool', toolCallId: 'A', content: 'result' }
	] }), { code: 'INVALID_REQUEST' });
	assert.equal(calls.length, 0);
	assert.deepEqual(events.map(({ reasonCode, deliveredTextBytes }) => [reasonCode, deliveredTextBytes]), [
		['compaction-input-over-limit', 0], ['essential-over-limit', 0], ['active-trajectory-over-limit', 0],
	]);
});

test('without the switch the journal stays silent', async () => {
	const log = join(tmpdir(), `dsh-agy-test-off-${Date.now()}.log`);
	const { spawn } = fakeSpawn(({ stdout, child }) => {
		stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
		child.emit('close', 0);
	});
	const prevDebug = process.env.DSH_AGY_DEBUG;
	const prevLog = process.env.DSH_AGY_DEBUG_LOG;
	process.env.DSH_AGY_DEBUG = '0';
	process.env.DSH_AGY_DEBUG_LOG = log;
	try {
		await createAgy({ spawn, bin: 'agy-under-test' }).run({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
		assert.equal(existsSync(log), false);
	} finally {
		if (prevDebug === undefined) delete process.env.DSH_AGY_DEBUG;
		else process.env.DSH_AGY_DEBUG = prevDebug;
		if (prevLog === undefined) delete process.env.DSH_AGY_DEBUG_LOG;
		else process.env.DSH_AGY_DEBUG_LOG = prevLog;
	}
});


test('real user text starting with reminder markup is preserved in full', () => {
	const prompt = buildPrompt({ messages: [
		{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<system-reminder>quoted</system-reminder>' }, { type: 'text', text: 'NEW_REQUEST' }] },
		{ role: 'user', source: { kind: 'runtime-context' }, content: 'live runtime facts' },
		{ role: 'user', source: { kind: 'time-context' }, content: 'sampled time' },
		{ role: 'user', source: { kind: 'model-selection', form: 'notice' }, content: 'route notice' }
	] });
	assert.match(prompt, /<system-reminder>quoted<\/system-reminder>\nNEW_REQUEST$/u);
	// Context admitted with the request stays visible, but ahead of it.
	for (const context of ['live runtime facts', 'sampled time', 'route notice']) {
		assert.ok(prompt.indexOf(context) !== -1 && prompt.indexOf(context) < prompt.indexOf('NEW_REQUEST'), context);
	}
});

test('a system head is labelled as system, not as a user turn', () => {
	const prompt = buildPrompt({ messages: [
		{ role: 'system', source: { kind: 'system-prompt' }, content: 'BE BRIEF' },
		{ role: 'user', source: { kind: 'user' }, content: 'q' }
	] });
	assert.equal(prompt, 'System: BE BRIEF\n\nUser: q');
});

test('a whitespace-only current request does not fall back to an older user message', () => {
	assert.throws(() => buildPrompt({ messages: [
		{ role: 'user', source: { kind: 'user' }, content: 'old question' },
		{ role: 'user', source: { kind: 'user' }, content: '  ' },
		{ role: 'user', source: { kind: 'time-context' }, content: 'sampled time' }
	] }), { code: 'EMPTY_REQUEST' });
});

test('a projected attachment alone remains the actual request', () => {
	const ref = 'Attached file: NEW.md (123 bytes, sha256:12345678)';
	assert.ok(buildPrompt({ messages: [
		{ role: 'user', source: { kind: 'user' }, content: ref },
		{ role: 'user', source: { kind: 'time-context' }, content: 'sampled time' }
	] }).endsWith(ref));
});

test('a typed retry becomes an explicit continuation', () => {
	assert.match(buildPrompt({ messages: [
		{ role: 'user', source: { kind: 'user' }, content: 'request to resume' },
		{ role: 'assistant', content: 'partial answer' },
		{ role: 'user', source: { kind: 'retry' }, content: [] }
	] }), /retry the last request/iu);
});

test('context admitted after the request never takes its place at the end', () => {
	const prompt = buildPrompt({
		messages: [
			{ role: 'user', source: { kind: 'user' }, content: 'relatorio da R38 anexado' },
			{ role: 'assistant', content: 'li o relatorio' },
			{ role: 'user', source: { kind: 'user' }, content: 'gere o prompt da R39' },
			{ role: 'user', source: { kind: 'time-context' }, content: 'Time sampled while preparing turn 59, step 1' },
			{ role: 'user', source: { kind: 'model-selection', form: 'notice' }, content: '[model changed: gemini-4-argon -> gemini-4-hydrogen]' }
		]
	});
	assert.match(prompt, /User: gere o prompt da R39$/u);
	assert.ok(prompt.indexOf('model changed') < prompt.indexOf('gere o prompt da R39'));
});

test('only harness context after the last answer fails closed instead of answering the history', () => {
	// Without a request after the last answer the model would continue an older
	// round; that must be an explicit failure, never a guess.
	assert.throws(
		() => buildPrompt({
			messages: [
				{ role: 'user', source: { kind: 'user' }, content: 'relatorio da R30 anexado' },
				{ role: 'assistant', content: 'parecer da R30' },
				{ role: 'user', source: { kind: 'skill-catalog' }, content: '<available_skills>…</available_skills>' },
				{ role: 'user', source: { kind: 'time-context' }, content: 'Time sampled while preparing turn 59, step 1' },
				{ role: 'user', source: { kind: 'model-selection', form: 'notice' }, content: '[model changed: gemini-4-argon -> gemini-4-neon]' }
			]
		}),
		(error) => error.code === 'EMPTY_REQUEST'
	);
});

test('a lone model-switch notice is not a request', () => {
	assert.throws(
		() => buildPrompt({ messages: [{ role: 'user', source: { kind: 'model-selection', form: 'notice' }, content: '[model changed: a -> b]' }] }),
		(error) => error.code === 'EMPTY_REQUEST'
	);
});

test('tool results after the last answer continue the task instead of failing', () => {
	const prompt = buildPrompt({ messages: [
		{ role: 'user', source: { kind: 'user' }, content: 'list the files' },
		{ role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'ls', arguments: '{}' }] },
		{ role: 'tool', content: [{ type: 'tool-result', content: [{ type: 'text', text: 'a.txt' }] }] }
	] });
	assert.match(prompt, /Tool result: a\.txt\n\nUser: Continue the task/u);
});

test('DSH 0.3.0-rc.5 reminders and notices stay ahead of the real request, while actionable continuations remain requests', () => {
	const prompt = buildPrompt({ messages: [
		{ role: 'user', source: { kind: 'user' }, content: 'REAL_TASK' },
		{ role: 'user', source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'repeat' }, content: '<system-reminder>repeat</system-reminder>' },
		{ role: 'user', source: { kind: 'todo-reminder' }, content: '<system-reminder>todo</system-reminder>' },
		{ role: 'user', source: { kind: 'latest-reminder', form: 'snapshot', sections: [] }, content: '<system-reminder>date</system-reminder>' },
		{ role: 'user', source: { kind: 'working-directory' }, content: 'cwd changed' },
		{ role: 'user', source: { kind: 'timeline-priority', form: 'notice', summary: 'p0' }, content: 'P0 changed' },
		{ role: 'user', source: { kind: 'ptc-mode' }, content: 'fresh PTC env' },
		{ role: 'user', source: { kind: 'spig-ops', form: 'notice', summary: 'pressure' }, content: '[SPIG Ops] pressure' },
		{ role: 'user', source: { kind: 'future-plugin', form: 'notice', summary: 'fyi' }, content: 'future fyi' },
	] });
	assert.match(prompt, /User: REAL_TASK$/u);
	for (const ctx of ['repeat', 'todo', 'date', 'cwd changed', 'P0 changed', 'fresh PTC env', '[SPIG Ops] pressure', 'future fyi']) {
		assert.ok(prompt.indexOf(ctx) !== -1 && prompt.indexOf(ctx) < prompt.indexOf('REAL_TASK'), ctx);
	}
	// Actionable continuations (including tool-jobs / subagent-settled with form: 'notice') remain requests.
	for (const source of [
		{ kind: 'tool-jobs', form: 'notice', summary: 'done' },
		{ kind: 'subagent-settled', form: 'notice', summary: 'settled' },
		{ kind: 'session-auto-resume' },
		{ kind: 'user-question-reply' },
	]) {
		const out = buildPrompt({ messages: [
			{ role: 'user', source: { kind: 'user' }, content: 'old' },
			{ role: 'assistant', content: 'done' },
			{ role: 'user', source, content: 'ACTIONABLE_EVENT' },
		] });
		assert.match(out, /User: ACTIONABLE_EVENT$/u, source.kind);
	}
});
