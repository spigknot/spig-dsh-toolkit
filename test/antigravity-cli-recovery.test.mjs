import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeTailStart, chooseCompactionRange, compactHistoryForAgy, installAgyOverflowRecovery, surfaceBytes } from '../components/subscriptions/lib/antigravity-cli-recovery.js';
import { AGY_PROMPT_TOO_LARGE, MAX_AGY_PROMPT_BYTES, createAgy, estimateMessageBytes } from '../components/subscriptions/lib/antigravity-cli-local.js';

/** A session double with a positional surface, as compaction-basic sees it. */
function fakeSession(specs) {
	const log = [];
	const nodes = [];
	const add = (type, message) => {
		const seq = log.length;
		log.push({ seq, type, message });
		nodes.push(seq);
		return seq;
	};
	for (const [type, message] of specs) add(type, message);
	const surface = { nodes, replaceGeneration: 0 };
	return {
		surface,
		eventAt: (seq) => log[seq],
		deriveEventMessage: (event) => event.message,
		replace(start, end, message) {
			const from = nodes.indexOf(start);
			const to = nodes.indexOf(end);
			const seq = log.length;
			log.push({ seq, type: 'user/message', message });
			nodes.splice(from, to - from + 1, seq);
			surface.replaceGeneration += 1;
		}
	};
}

const user = (text, kind = 'user') => ['user/message', { role: 'user', source: { kind }, content: text }];
const assistant = (text) => ['assistant/message', { role: 'assistant', content: text }];
const system = (text) => ['system/message', { role: 'system', source: { kind: 'system-prompt' }, content: text }];
const big = (label) => `${label} ${'conteúdo histórico ó. '.repeat(4_000)}`; // ~92 kB

/** Compaction double that records each summarized span and its estimated prompt. */
function fakeCompaction(session) {
	const spans = [];
	return {
		spans,
		async compactRegion(start, end) {
			const nodes = session.surface.nodes;
			const messages = nodes.slice(nodes.indexOf(start), nodes.indexOf(end) + 1).map((seq) => session.eventAt(seq).message);
			const head = session.eventAt(nodes[0]).message.role === 'system' ? [session.eventAt(nodes[0]).message] : [];
			spans.push({ seqs: nodes.slice(nodes.indexOf(start), nodes.indexOf(end) + 1), bytes: estimateMessageBytes([...head, ...messages]) });
			session.replace(start, end, { role: 'user', source: { kind: 'compact-checkpoint' }, content: `<compacted-summary>${spans.length}</compacted-summary>` });
		}
	};
}

test('the active tail starts after the last assistant answer', () => {
	const session = fakeSession([system('S'), user('q1'), assistant('a1'), user('NOW'), user('ctx', 'runtime-context')]);
	const entries = session.surface.nodes.map((seq) => ({ seq, event: session.eventAt(seq), message: session.eventAt(seq).message }));
	assert.equal(activeTailStart(entries), 3);
});

test('the DSH turn boundary protects the initiating request even after a text-only step', () => {
	const messages = [system('S')[1], user('prior request')[1], assistant('prior answer')[1],
		user('CURRENT REQUEST')[1], assistant('a text-only step')[1], user('later request')[1]];
	const entries = messages.map((message, index) => ({ seq: [0, 9, 10, 14, 17, 20][index], message }));
	assert.equal(activeTailStart(entries, 11), 3);
	assert.deepEqual(chooseCompactionRange(entries, MAX_AGY_PROMPT_BYTES, 11), { start: 9, end: 10 });
});

test('recovery protects the initiating request across internal continuations without a turn marker', () => {
	const history = [user('old request')[1], assistant('old answer')[1], user('CURRENT REQUEST')[1], assistant('intermediate progress')[1]];
	const entriesFor = (suffix) => [...history, ...suffix].map((message, seq) => ({ seq, message }));
	for (const kind of ['subagent-settled', 'tool-jobs', 'agent-message', 'schedule', 'user-approval', 'goal', 'tool-goal']) {
		const notice = user('continue the task', kind)[1];
		const entries = entriesFor([notice]);
		assert.equal(activeTailStart(entries), 2, kind);
		assert.deepEqual(chooseCompactionRange(entries), { start: 0, end: 1 }, kind);
		assert.equal(activeTailStart(entriesFor([notice, user('new request')[1]])), 4, kind);
		assert.equal(activeTailStart(entriesFor([notice, user('retry this', 'retry')[1]])), 4, kind);
		assert.equal(activeTailStart(entriesFor([notice, user('', 'retry')[1]])), 2, kind);
	}
});

test('a 450 kB history is summarized oldest-first in spans that each fit the route, never touching the request', async () => {
	const session = fakeSession([
		system('Follow the rules.'),
		user(big('R1')), assistant(big('A1')), user(big('R2')), assistant(big('A2')), user(big('R3')),
		assistant('short answer'),
		user('CURRENT REQUEST'), user('runtime facts', 'runtime-context'), user('time', 'time-context')
	]);
	const tail = session.surface.nodes.slice(-3);
	const entries = () => session.surface.nodes.map((seq) => ({ seq, event: session.eventAt(seq), message: session.eventAt(seq).message }));
	assert.ok(surfaceBytes(entries()) > 450_000);
	const compaction = fakeCompaction(session);
	const rounds = await compactHistoryForAgy({ agent: { session }, compaction });
	assert.ok(rounds >= 2, `needed several summaries, got ${rounds}`);
	for (const span of compaction.spans) {
		assert.ok(span.bytes < MAX_AGY_PROMPT_BYTES - 8_000, `a summarization prompt would exceed the route: ${span.bytes}`);
		assert.ok(span.seqs.every((seq) => !tail.includes(seq)), 'the current request entered a summary');
	}
	assert.deepEqual(session.surface.nodes.slice(-3), tail, 'request and its context kept verbatim and in place');
	assert.ok(surfaceBytes(entries()) <= MAX_AGY_PROMPT_BYTES);
});

test('continues after a historical system message without re-summarizing a lone checkpoint', async () => {
	const session = fakeSession([
		system('head'), user('first question'), assistant('first answer'), system('reissued rules'),
		user('x'.repeat(150_000)), assistant('done'), user('NOW'),
	]);
	const spans = [];
	const compaction = { async compactRegion(start, end) {
		spans.push([start, end]);
		const message = start === end ? session.eventAt(start).message
			: user(start === 1 ? 'first summary' : 'later summary', 'compact-checkpoint')[1];
		session.replace(start, end, message);
	} };
	assert.equal(await compactHistoryForAgy({ agent: { session }, compaction, budget: 152_000, chunkBudget: 180_000 }), 2);
	assert.deepEqual(spans, [[1, 2], [4, 5]]);
	assert.deepEqual(session.surface.nodes.filter((seq) => seq < 7), [0, 3, 6]);
});

test('with a large-window summarizer the whole history is summarized in one round', async () => {
	const session = fakeSession([
		system('Follow the rules.'),
		user(big('R1')), assistant(big('A1')), user(big('R2')), assistant(big('A2')), user(big('R3')),
		assistant('short answer'),
		user('CURRENT REQUEST'), user('runtime facts', 'runtime-context')
	]);
	const tail = session.surface.nodes.slice(-2);
	const compaction = fakeCompaction(session);
	const rounds = await compactHistoryForAgy({ agent: { session }, compaction, chunkBudget: 1_500_000 });
	assert.equal(rounds, 1);
	assert.deepEqual(session.surface.nodes.slice(-2), tail);
});

test('adapter recovery keeps CLI-sized spans without General Configs and reads a newly available budget', async (t) => {
	const { installAdapterRecovery } = await import('../components/subscriptions/lib/antigravity-cli-recovery.js');
	const { flushLifecycleLogs } = await import('../components/subscriptions/lib/lifecycle-journal.js');
	const { mkdtemp, rm } = await import('node:fs/promises');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const home = await mkdtemp(join(tmpdir(), 'spig-adapter-budget-'));
	const previous = process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG;
	process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG = join(home, 'journal.log');
	t.after(async () => {
		await flushLifecycleLogs();
		if (previous === undefined) delete process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG;
		else process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG = previous;
		await rm(home, { recursive: true, force: true });
	});
	let handler, cleanup, compaction, activeBudget;
	installAdapterRecovery({
		on(_event, fn) { handler = fn; return () => {}; }, effect(fn) { cleanup = fn(); },
		get(name) { return name === 'compaction' ? compaction : name === 'spigCompactionBudget' ? activeBudget : undefined; },
	}, () => {});
	try {
		for (const hasBudget of [false, true, false]) {
			activeBudget = hasBudget ? { forSummary: () => 1_500_000 } : undefined;
			const session = fakeSession([user(big('R1')), assistant(big('A1')), user(big('R2')), assistant(big('A2')), user('NOW')]);
			compaction = fakeCompaction(session);
			const result = await handler({ agent: { session }, turn: 1, step: 1, provider: 'antigravity', failure: { code: AGY_PROMPT_TOO_LARGE }, signal: new AbortController().signal });
			assert.deepEqual(result, { kind: 'retry' });
			assert.equal(compaction.spans.length === 1, hasBudget);
			if (!hasBudget) assert.ok(compaction.spans.every(span => span.bytes < MAX_AGY_PROMPT_BYTES));
		}
	} finally { cleanup(); }
});

test('the listener asks for the summarizer chunk budget of this agent', async () => {
	const session = fakeSession([user(big('R1')), assistant(big('A1')), user(big('R2')), assistant(big('A2')), user('NOW')]);
	const compaction = fakeCompaction(session);
	let handler;
	const ctx = { on: (_name, fn) => { handler = fn; return () => {}; }, get: (name) => (name === 'compaction' ? compaction : undefined) };
	installAgyOverflowRecovery(ctx, { chunkBudgetFor: async () => 1_500_000 });
	const payload = { agent: { session }, turn: 1, step: 1, provider: 'antigravity', failure: { code: AGY_PROMPT_TOO_LARGE }, signal: new AbortController().signal };
	assert.deepEqual(await handler(payload, async () => 'next'), { kind: 'retry' });
	assert.equal(compaction.spans.length, 1, 'one summary instead of 180 kB slices');
});

test('the bridge header is reserved: the history is compacted further so header + surface fit', async () => {
	const specs = () => [user(big('R1')), assistant(big('A1')), user('R2 '.repeat(50_000)), assistant('a'), user('NOW')];
	const entriesOf = (session) => session.surface.nodes.map((seq) => ({ seq, event: session.eventAt(seq), message: session.eventAt(seq).message }));
	const plain = fakeSession(specs());
	await compactHistoryForAgy({ agent: { session: plain }, compaction: fakeCompaction(plain) });
	const reserved = fakeSession(specs());
	await compactHistoryForAgy({ agent: { session: reserved }, compaction: fakeCompaction(reserved), reserveBytes: 30_000 });
	assert.ok(surfaceBytes(entriesOf(reserved)) + 30_000 <= MAX_AGY_PROMPT_BYTES, `${surfaceBytes(entriesOf(reserved))} + 30000`);
	assert.ok(surfaceBytes(entriesOf(reserved)) < surfaceBytes(entriesOf(plain)));
});

test('the listener reserves the bytes the bridge header takes in this session', async () => {
	const session = fakeSession([user(big('R1')), assistant(big('A1')), user('R2 '.repeat(50_000)), assistant('a'), user('NOW')]);
	session.id = 'reserve-session';
	const compaction = fakeCompaction(session);
	let handler;
	const ctx = { on: (_name, fn) => { handler = fn; return () => {}; }, get: (name) => (name === 'compaction' ? compaction : undefined) };
	const asked = [];
	installAgyOverflowRecovery(ctx, { reserveFor: (agent) => { asked.push(agent.session.id); return 30_000; } });
	const payload = { agent: { session }, turn: 1, step: 1, provider: 'antigravity', failure: { code: AGY_PROMPT_TOO_LARGE }, signal: new AbortController().signal };
	assert.deepEqual(await handler(payload, async () => 'next'), { kind: 'retry' });
	assert.deepEqual(asked, ['reserve-session']);
	const entries = session.surface.nodes.map((seq) => ({ seq, event: session.eventAt(seq), message: session.eventAt(seq).message }));
	assert.ok(surfaceBytes(entries) + 30_000 <= MAX_AGY_PROMPT_BYTES);
});

test('a span never ends between a tool call and its result', () => {
	const session = fakeSession([
		user('q'),
		['assistant/message', { role: 'assistant', content: [{ type: 'tool-call', id: 't', name: 'ls', arguments: '{}' }] }],
		['tool/result', { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't', content: [{ type: 'text', text: 'a.txt' }] }] }],
		assistant('done'),
		user('NOW')
	]);
	const entries = session.surface.nodes.map((seq) => ({ seq, event: session.eventAt(seq), message: session.eventAt(seq).message }));
	const range = chooseCompactionRange(entries, 180_000);
	assert.equal(range.end, 3, 'ends after the result and the answer, not after the call');
	// With room only for the call, no span may end there.
	const tight = chooseCompactionRange(entries, estimateMessageBytes([entries[0].message]) + 8_000 + 200);
	assert.notEqual(tight?.end, 1);
});

test('a non-adjacent result keeps a multi-call batch indivisible', () => {
	const entries = [user('prior'), ['assistant/message', { role: 'assistant', content: [
		{ type: 'tool-call', id: 'A', name: 'one', arguments: {} },
		{ type: 'tool-call', id: 'B', name: 'two', arguments: {} }
	] }], ['tool/result', { role: 'tool', toolCallId: 'A', content: 'first' }],
	user('intervening context', 'runtime-context'), ['tool/result', { role: 'tool', toolCallId: 'B', content: 'B'.repeat(400) }],
	assistant('done'), user('CURRENT')].map(([type, message], seq) => ({ seq, event: { type }, message }));
	assert.deepEqual(chooseCompactionRange(entries, 8_400), { start: 0, end: 0 });
	assert.deepEqual(chooseCompactionRange(entries), { start: 0, end: 5 });
});

test('an irreducible admitted turn fails before even the first summary attempt', async () => {
	const session = fakeSession([system('S'), user('prior'), assistant('done'), user('seed'),
		assistant('text from a step inside the same turn'), user('late ' + '界'.repeat(60_000))]);
	session.snapshotEvents = () => [{ type: 'turn/start', seq: 2, data: { turn: 7 } }];
	let calls = 0;
	await assert.rejects(compactHistoryForAgy({ agent: { session }, turn: 7, compaction: {
		async compactRegion() { calls += 1; throw new Error('no summary should be attempted'); }
	} }), { code: 'INVALID_REQUEST', message: /protected.*UTF-8 bytes/u });
	assert.equal(calls, 0);
});

test('a historical system message is not included in the summary range', () => {
	const entries = [system('head'), user('first'), assistant('done'), system('reissued rules'),
		user('second'), assistant('done'), user('CURRENT')].map(([type, message], seq) => ({ seq, event: { type }, message }));
	assert.deepEqual(chooseCompactionRange(entries), { start: 1, end: 2 });
});

test('a single message too large to summarize fails instead of sending or cutting it', async () => {
	const session = fakeSession([user('x'.repeat(200_000)), assistant('a'), user('NOW')]);
	await assert.rejects(compactHistoryForAgy({ agent: { session }, compaction: fakeCompaction(session) }), /no history span small enough/u);
});

test('the listener handles only this route and this code, once per step', async () => {
	const listeners = [];
	const ctx = { on: (name, fn, options) => { listeners.push({ name, fn, options }); return () => {}; }, get: () => undefined };
	installAgyOverflowRecovery(ctx);
	const [{ name, fn, options }] = listeners;
	assert.equal(name, 'agent/request-error');
	assert.deepEqual(options, { prepend: true });
	const next = async () => 'next';
	const agent = { session: fakeSession([user('NOW')]) };
	assert.equal(await fn({ agent, turn: 1, step: 1, provider: 'claude', failure: { code: AGY_PROMPT_TOO_LARGE } }, next), 'next');
	assert.equal(await fn({ agent, turn: 1, step: 1, provider: 'antigravity', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, next), 'next');
	// Ours, but no compaction service: terminal, and never delegated to stock recovery.
	assert.equal(await fn({ agent, turn: 1, step: 1, provider: 'antigravity', failure: { code: AGY_PROMPT_TOO_LARGE } }, next), undefined);
});

test('budget operation follows refusal, recovery and only its next main retry', async () => {
	const session = fakeSession([user(big('R1')), assistant(big('A1')), user(big('R2')), assistant('done'), user('NOW')]);
	session.id = 'PRIVATE_ID';
	const signal = new AbortController().signal;
	const events = [];
	const onBudget = event => events.push(event);
	const options = { sessionId: session.id, signal, messages: session.surface.nodes.map(seq => session.eventAt(seq).message) };
	const agy = createAgy({ onBudget });
	// Simulate an upstream ACP rebuild/fallback before the local refusal.
	await assert.rejects(agy.run({ ...options, budgetOperation: { requestCorrelation: '1a2b3c4d5e6f', retryAttempt: 2 } }), { code: AGY_PROMPT_TOO_LARGE });
	let handler;
	installAgyOverflowRecovery({ on: (_, fn) => { handler = fn; }, get: () => undefined }, { onBudget });
	const decision = await handler({ agent: { session }, signal, failure: { code: AGY_PROMPT_TOO_LARGE }, provider: 'antigravity', turn: 1, step: 1 });
	assert.deepEqual(decision, { kind: 'retry' });
	// Title and summarizer calls sharing the signal may neither consume the note nor inherit the operation.
	for (const purpose of ['title', 'compaction']) await assert.rejects(agy.run({ ...options, purpose }));
	await assert.rejects(agy.run(options), { code: 'INVALID_REQUEST', message: /could not be compacted/u });
	await assert.rejects(agy.run(options), { code: AGY_PROMPT_TOO_LARGE });
	const keys = events.map(e => e.requestCorrelation);
	assert.equal(keys[0], keys[1]);
	assert.equal(keys[0], keys[4]);
	assert.deepEqual(events.map(e => e.retryAttempt), [2, 2, 0, 0, 3, 0]);
	assert.equal(new Set([keys[0], keys[2], keys[3], keys[5]]).size, 4);
	assert.doesNotMatch(JSON.stringify(events), /PRIVATE_ID/u);
});

test('successful compaction links its one retry, even when the original call options are rebuilt', async () => {
	const session = fakeSession([user(big('R1')), assistant(big('A1')), user(big('R2')), assistant('done'), user('NOW')]);
	session.id = 'PRIVATE_SUCCESS';
	const signal = new AbortController().signal;
	const events = [];
	const onBudget = event => events.push(event);
	const agy = createAgy({ onBudget, spawn: () => { throw new Error('offline fixture stops at spawn'); } });
	const options = () => ({ signal, sessionId: session.id, messages: session.surface.nodes.map(seq => session.eventAt(seq).message) });
	await assert.rejects(agy.run(options()), { code: AGY_PROMPT_TOO_LARGE });
	const compaction = fakeCompaction(session);
	let handler;
	installAgyOverflowRecovery({ on: (_, fn) => { handler = fn; }, get: () => compaction }, { onBudget });
	assert.deepEqual(await handler({ agent: { session }, signal, failure: { code: AGY_PROMPT_TOO_LARGE }, provider: 'antigravity', turn: 1, step: 1 }), { kind: 'retry' });
	await assert.rejects(agy.run(options()), /offline fixture stops at spawn/u);
	assert.deepEqual(events.map(e => [e.reasonCode, e.retryAttempt]), [['compaction-required', 0], ['compaction-complete', 0], ['fits', 1]]);
	assert.equal(new Set(events.map(e => e.requestCorrelation)).size, 1);
});

test('an aborted or expired recovery handoff cannot mark a later operation', async (t) => {
	const { armBudgetRetry, beginBudgetOperation, noteBudgetOverflow, takeBudgetOverflow } = await import('../components/subscriptions/lib/antigravity-budget-metrics.js');
	let clock = Date.now();
	t.mock.method(Date, 'now', () => clock);
	for (const end of ['expire', 'abort', 'unhandled']) {
		const controller = new AbortController();
		const scope = { sessionId: 'PRIVATE_ID', signal: controller.signal };
		const op = beginBudgetOperation(scope);
		noteBudgetOverflow(scope, op);
		if (end !== 'unhandled') armBudgetRetry(scope, takeBudgetOverflow(scope));
		if (end === 'expire') clock += 10 * 60_000;
		if (end === 'abort') controller.abort();
		const other = beginBudgetOperation(scope);
		assert.notEqual(other.requestCorrelation, op.requestCorrelation, end);
		assert.equal(other.retryAttempt, 0);
	}
});

test('recovery aborts if another replacement occurs during summarization', async () => {
	const session = fakeSession([user(big('R1')), assistant(big('A1')), user(big('R2')), assistant('done'), user('NOW')]);
	const owner = fakeCompaction(session);
	const compaction = { async compactRegion(start, end) {
		await owner.compactRegion(start, end);
		const first = session.surface.nodes[0];
		session.replace(first, first, user('foreign checkpoint', 'compact-checkpoint')[1]);
	} };
	await assert.rejects(compactHistoryForAgy({ agent: { session }, compaction }), { code: 'INVALID_REQUEST', message: /another replacement/u });
	assert.equal(owner.spans.length, 1);
});

test('when compaction fails, the turn ends with the real cause instead of "must be compacted"', async () => {
	const session = fakeSession([user(big('R1')), assistant(big('A1')), user(big('R2')), assistant('a'), user('NOW')]);
	session.id = 'session-quota';
	const quota = Object.assign(new Error('Antigravity CLI quota exhausted: Individual quota reached. Resets in 107h16m44s.'), { code: 'RATE_LIMIT' });
	const compaction = { async compactRegion() { throw quota; } };
	let handler;
	const ctx = { on: (_name, fn) => { handler = fn; return () => {}; }, get: (name) => (name === 'compaction' ? compaction : undefined) };
	const events = [];
	installAgyOverflowRecovery(ctx, { onBudget: (event) => events.push(event) });
	const payload = { agent: { session }, turn: 1, step: 1, provider: 'antigravity', failure: { code: AGY_PROMPT_TOO_LARGE }, signal: new AbortController().signal };
	// One retry, so the adapter can report the cause.
	assert.deepEqual(await handler(payload, async () => 'next'), { kind: 'retry' });
	assert.deepEqual(events.map(({ transport, stage, outcome, reasonCode }) => ({ transport, stage, outcome, reasonCode })), [
		{ transport: 'stream-json', stage: 'cli-recovery', outcome: 'rejected', reasonCode: 'compaction-quota' },
	]);
	assert.doesNotMatch(JSON.stringify(events), /session-quota|Resets/u);
	const { spawn, calls } = { calls: [], spawn: () => { throw new Error('must not start agy'); } };
	const agy = createAgy({ spawn, bin: 'agy-under-test', fixOf: () => false });
	const messages = session.surface.nodes.map((seq) => session.eventAt(seq).message);
	await assert.rejects(agy.run({ model: 'test', sessionId: 'session-quota', signal: payload.signal, messages }), (error) => error.code === 'RATE_LIMIT' && /could not be compacted/u.test(error.message) && /Resets in 107h16m44s/u.test(error.message));
	assert.equal(calls.length, 0);
	// The note is consumed: a later turn gets the normal refusal again.
	await assert.rejects(agy.run({ model: 'test', sessionId: 'session-quota', messages }), { code: AGY_PROMPT_TOO_LARGE });
});

test('quota after partial progress is reported without wire even if the new serialization fits', async () => {
	const session = fakeSession([user('x'.repeat(100_000)), assistant('done'), user('y'.repeat(76_500)), assistant('previous answer'), user('NOW')]);
	session.id = 'partial-quota';
	const signal = new AbortController().signal;
	const quota = Object.assign(new Error('Resets in 2 hours'), { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 7_200_000 });
	let rounds = 0;
	const compaction = { async compactRegion(start, end) {
		if (++rounds > 1) throw quota;
		session.replace(start, end, user('retained checkpoint', 'compact-checkpoint')[1]);
	} };
	let handler;
	installAgyOverflowRecovery({ on: (_name, fn) => { handler = fn; }, get: () => compaction }, { reserveFor: () => 101_000 });
	assert.deepEqual(await handler({ agent: { session }, turn: 1, step: 1, provider: 'antigravity', failure: { code: AGY_PROMPT_TOO_LARGE }, signal }, async () => undefined), { kind: 'retry' });
	assert.equal(rounds, 2);
	assert.equal(session.surface.replaceGeneration, 1);
	let spawns = 0;
	const agy = createAgy({ spawn: () => { spawns += 1; throw new Error('must not start agy'); }, fixOf: () => false });
	await assert.rejects(agy.run({ model: 'test', sessionId: session.id, signal, messages: session.surface.nodes.map((seq) => session.eventAt(seq).message) }), {
		code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 7_200_000, message: /Resets in 2 hours/u
	});
	assert.equal(spawns, 0);
});

test('the listener compacts with the agent\'s own compaction service and retries', async () => {
	const session = fakeSession([user(big('R1')), assistant(big('A1')), user(big('R2')), assistant('a'), user('NOW')]);
	const compaction = fakeCompaction(session);
	let handler;
	const ctx = {
		on: (_name, fn) => { handler = fn; return () => {}; },
		get: (name) => (name === 'agentPresets' ? { serviceFor: (_agent, service) => (service === 'compaction' ? compaction : undefined) } : undefined)
	};
	installAgyOverflowRecovery(ctx);
	const agent = { session, ctx: {} };
	const payload = { agent, turn: 3, step: 1, provider: 'antigravity', failure: { code: AGY_PROMPT_TOO_LARGE }, signal: new AbortController().signal };
	assert.deepEqual(await handler(payload, async () => 'next'), { kind: 'retry' });
	assert.ok(compaction.spans.length >= 1);
	// A second refusal in the same step is terminal: no compaction loop.
	assert.equal(await handler(payload, async () => 'next'), undefined);
});

test('recovery reserves a large options.system outside the surface so a refusal never returns 0 rounds', async () => {
	// Surface alone is ~152 kB (below 180 kB), but options.system adds ~38 kB -> ~190 kB total.
	const session = fakeSession([user('a'.repeat(80_000)), assistant('a1'), user('b'.repeat(70_000)), assistant('a2'), user('NOW')]);
	session.id = 'session-big-system';
	const agy = createAgy({ spawn: () => { throw new Error('must not start agy'); }, bin: 'agy-under-test', fixOf: () => false, bridgeOf: () => false });
	const messages = session.surface.nodes.map((seq) => session.eventAt(seq).message);
	const bigSystem = 'S'.repeat(38_000);
	await assert.rejects(agy.run({ model: 'test', sessionId: session.id, messages, system: bigSystem }), { code: AGY_PROMPT_TOO_LARGE });
	const compaction = fakeCompaction(session);
	let handler;
	const ctx = { on: (_name, fn) => { handler = fn; return () => {}; }, get: (name) => (name === 'compaction' ? compaction : undefined) };
	installAgyOverflowRecovery(ctx);
	const payload = { agent: { session }, turn: 35, step: 16, provider: 'antigravity', failure: { code: AGY_PROMPT_TOO_LARGE }, signal: new AbortController().signal };
	assert.deepEqual(await handler(payload, async () => 'next'), { kind: 'retry' });
	assert.ok(compaction.spans.length >= 1, 'expected compaction to run when options.system pushed prompt over 180 kB');
});
