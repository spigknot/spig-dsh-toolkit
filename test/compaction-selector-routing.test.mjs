import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	installCompactionRouting,
	summaryChunkBudget,
	RESOLVE_TIMEOUT_MS,
	STREAM_TIMEOUT_MS,
	MAX_ATTEMPT_BYTES,
	AGY_RESERVE_BUDGET_BYTES
} from '../src/components/compaction-selector/routing.js';

function fakeRuntime(info = {}) {
	const calls = [];
	return {
		calls,
		async resolveModelInfo(provider, model) {
			return { provider, id: model, name: model, ...info };
		},
		async *stream(options) {
			calls.push(options);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'short summary' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
}

async function drain(iterable) {
	const chunks = [];
	for await (const chunk of iterable) chunks.push(chunk);
	return chunks;
}

const nextMarker = () => (async function* () {
	yield { type: 'block-end', index: 0, block: { type: 'text', text: 'session summary' } };
	yield { type: 'finish', reason: { kind: 'stop' }, from: 'next' };
})();

function ctxWithHooks(meter) {
	const hooks = new Map();
	const ctx = {
		on: (key, cb) => { hooks.set(key, cb); return () => hooks.delete(key); },
		get: (name) => (name === 'tokenMeter' ? meter : undefined)
	};
	return { ctx, hooks };
}

test('unreadable preferences warn once per compaction and preserve the session summary', async () => {
	const { ctx, hooks } = ctxWithHooks();
	const warnings = [];
	const stop = installCompactionRouting(ctx, {
		store: { get() { throw new Error('private marker'); } },
		onWarn(message) { warnings.push(message); throw new Error('broken logger'); },
	});
	try {
		const chunks = await drain(hooks.get('llm/stream').call(fakeRuntime(), {
			purpose: 'compaction', provider: 'p', model: 'm', sessionId: 's', messages: [],
		}, nextMarker));
		assert.equal(chunks.at(-1).from, 'next');
		assert.equal(warnings.length, 1);
		assert.doesNotMatch(warnings[0], /private marker/);
	} finally { stop(); }
});

function confirm(hooks, session, type, data) {
	hooks.get('session/event')(session, { type, data });
}

const meterOf = (tokens = 4000) => ({ estimateMessage: () => tokens });

/** Length-priced meter like the DSH estimator: 1 token per 4 chars of text. */
const lenMeter = () => ({
	estimateMessage: (m) => {
		const text = Array.isArray(m?.content)
			? m.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
			: '';
		return Math.max(1, Math.ceil(text.length / 4));
	}
});

test('CONFIRM-GATE: stream drain alone emits nothing; compaction/summary confirms', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const session = { id: 's9' };
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's9', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.length, 1);
	assert.equal(outcomes.length, 0, 'drain without checkpoint confirmation must not notify');
	confirm(hooks, session, 'compaction/summary', { shadowedSeqs: [1, 2] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'primary');
	assert.equal(outcomes[0].reasonCode, 'ok');
});

test('compaction/end with error drops the pending outcome', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const session = { id: 's-err' };
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-err', signal: new AbortController().signal }, nextMarker));
	assert.equal(outcomes.length, 0);
	confirm(hooks, session, 'compaction/end', { error: { code: 'MODEL_SWITCH_COMPACTION_FAILED' } });
	assert.equal(outcomes.length, 0);
	confirm(hooks, session, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 0, 'dropped pending must not confirm later');
});

test('compaction/end with success data confirms when no summary event exists', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const session = { id: 's-end' };
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-end', signal: new AbortController().signal }, nextMarker));
	confirm(hooks, session, 'compaction/end', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'primary');
});

test('conversation requests are untouched', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const normal = await drain(hooks.get('llm/stream').call(runtime, { provider: 'claude', model: 'opus', purpose: undefined, messages: [] }, nextMarker));
	assert.equal(normal[1].from, 'next');
	assert.equal(runtime.calls.length, 0);
	assert.equal(outcomes.length, 0);
});

test('scope antigravity keeps other providers on session; confirmed via summary', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'antigravity' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const session = { id: 's1' };
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's1', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.length, 0);
	assert.equal(outcomes.length, 0);
	confirm(hooks, session, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'scope-mismatch');
});

test('agy session without opt-in stays on session; opt-in routes', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const session = { id: 'agy-s' };
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'antigravity', model: 'gem', purpose: 'compaction', messages: [], sessionId: 'agy-s', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.length, 0);
	confirm(hooks, session, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'session-agy-opt-out');

	const store2 = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx: c2, hooks: h2 } = ctxWithHooks(meterOf());
	const outcomes2 = [];
	installCompactionRouting(c2, { store: store2, onOutcome: (o) => outcomes2.push(o) });
	const runtime2 = fakeRuntime();
	await drain(h2.get('llm/stream').call(runtime2, { provider: 'antigravity', model: 'gem', purpose: 'compaction', messages: [], sessionId: 'agy-s2', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime2.calls[0].provider, 'deepseek');
	confirm(h2, { id: 'agy-s2' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes2[0].outcome, 'primary');
});

test('antigravity summarizer target is allowed and confirmed', async () => {
	const store = { get: () => ({ primary: { provider: 'antigravity', model: 'gemini' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-agy', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls[0].provider, 'antigravity');
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 's-agy' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'primary');
});

test('cycle guard passes through as session and confirms', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'deepseek', model: 'd', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.length, 0);
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'no-route');
	assert.equal(outcomes[0].sessionEqualsPrimary, true, 'skip means the session already runs the selected model');
});

test('fallback on primary stream error; session when all fail', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	let n = 0;
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(options) {
			this.calls.push(options);
			n += 1;
			if (n === 1) throw new Error('primary boom');
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fb' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.map((c) => c.provider).join(','), 'p1,p2');
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'fallback');
	assert.equal(outcomes[0].reasonCode, 'ok');
});

test('finish max-tokens fails the candidate and tries the next', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	let n = 0;
	const runtime = {
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(options) {
			n += 1;
			if (n === 1) {
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'truncated' } };
				yield { type: 'finish', reason: { kind: 'max-tokens' } };
				return;
			}
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const seen = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.ok(!seen.some((c) => c?.block?.text === 'truncated'), 'truncated candidate must not reach DSH');
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'fallback');
});

test('user abort: no reroute work, no fallback, no outcome', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const controller = new AbortController();
	controller.abort();
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: controller.signal }, nextMarker));
	assert.equal(runtime.calls.length, 0);
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 0);
});

test('partial stream: breaking early emits no outcome even after summary event', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const iterable = hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker);
	const iterator = iterable[Symbol.asyncIterator]();
	await iterator.next();
	await iterator.return?.();
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 0);
});

test('undeclared effort retries the same candidate with default instead of falling back', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1', effort: 'xhigh' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const warnings = [];
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onWarn: (m) => warnings.push(m), onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime({ reasoning: { efforts: [{ id: 'low' }] } });
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.length, 1);
	assert.equal(runtime.calls[0].provider, 'p1', 'undeclared effort retries the same route with default');
	assert.equal(runtime.calls[0].reasoningEffort, undefined, 'downgraded to default (omitted)');
	assert.match(warnings.join(' '), /does not declare reasoning effort/u);
	assert.match(warnings.join(' '), /retrying with the default effort/u);
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'primary');
	assert.deepEqual(outcomes[0].model, { provider: 'p1', model: 'm1', effort: 'default' });
	assert.equal(outcomes[0].failedAttempts, 0);
});

test('declared effort is passed; default omitted', async () => {
	const mk = (effort) => ({ get: () => ({ primary: { provider: 'deepseek', model: 'd', effort }, scope: 'all' }) });
	const { ctx: c1, hooks: h1 } = ctxWithHooks(meterOf());
	installCompactionRouting(c1, { store: mk('default') });
	const r1 = fakeRuntime();
	await drain(h1.get('llm/stream').call(r1, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(r1.calls[0].reasoningEffort, undefined);
	const { ctx: c2, hooks: h2 } = ctxWithHooks(meterOf());
	installCompactionRouting(c2, { store: mk('low') });
	const r2 = fakeRuntime({ reasoning: { efforts: [{ id: 'low' }] } });
	await drain(h2.get('llm/stream').call(r2, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], reasoningEffort: 'high', sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(r2.calls[0].reasoningEffort, 'low');
});

test('adapter effort id survives routing only while declared by the exact model', async () => {
	for (const declared of [true, false]) {
		const effort = 'adaptive-v2';
		const store = { get: () => ({ primary: { provider: 'p', model: 'm', effort }, scope: 'all' }) };
		const { ctx, hooks } = ctxWithHooks(meterOf());
		installCompactionRouting(ctx, { store });
		const runtime = fakeRuntime(declared ? { reasoning: { efforts: [{ id: effort }] } } : {});
		await drain(hooks.get('llm/stream').call(runtime, { provider: 'chat', model: 'g', purpose: 'compaction', messages: [], sessionId: 's' }, nextMarker));
		assert.equal(runtime.calls.length, 1);
		assert.equal(runtime.calls[0].reasoningEffort, declared ? effort : undefined);
	}
});

test('maxTokens never exceeds target declaration; invalid declaration skips', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	installCompactionRouting(ctx, { store });
	const runtime = fakeRuntime({ defaultMaxTokens: 100 });
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], maxTokens: 9999, sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls[0].maxTokens, 100);

	const bad = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx: c2, hooks: h2 } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(c2, { store: bad, onOutcome: (o) => outcomes.push(o) });
	const runtime2 = {
		calls: [],
		async resolveModelInfo(p) {
			if (p === 'p1') return { provider: p, id: 'm1', defaultMaxTokens: -5 };
			return { provider: p, id: 'm2' };
		},
		async *stream(options) {
			this.calls.push(options);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	await drain(h2.get('llm/stream').call(runtime2, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.deepEqual(runtime2.calls.map((c) => c.provider), ['p2']);
	confirm(h2, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'fallback');
});

test('non-shrinking summary fails the candidate and tries the next', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const big = 'x'.repeat(4000);
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(options) {
			this.calls.push(options);
			const text = options.provider === 'p1' ? big : 'tiny ok';
			yield { type: 'block-end', index: 0, block: { type: 'text', text } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
	const messages = [msg('system', 'h'), msg('user', 'r'.repeat(400)), msg('user', 'You are performing a CONTEXT CHECKPOINT COMPACTION.')];
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.length, 2, 'bloated primary must be rejected before acceptance');
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'fallback');
});

test('all fail: primary+fallback errors fall back to session with confirmation', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(options) { this.calls.push(options); throw new Error('boom'); }
	};
	const seen = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, () => nextMarker()));
	assert.equal(seen[1].from, 'next');
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'fallback-failed');
});

test('invalid store shape is treated as no-route session, never throws', async () => {
	const store = { get: () => ({ primary: { provider: '', model: '' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.length, 0);
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'no-route');
	assert.equal(outcomes[0].sessionEqualsPrimary, false, 'invalid store is not a primary skip');
});

test('switch compaction without route gets a sized cap, confirmed via summary', async () => {
	const instruction = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
	const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
	const region = msg('user', `FACT ${'r'.repeat(5995)}`);
	const tail = msg('user', instruction);
	const hooks = new Map();
	const ctx = {
		on: (key, cb) => { hooks.set(key, cb); return () => hooks.delete(key); },
		get: (name) => (name === 'tokenMeter' ? lenMeter() : undefined)
	};
	const outcomes = [];
	const dispose = installCompactionRouting(ctx, { store: { get: () => undefined }, onOutcome: (o) => outcomes.push(o) });
	const session = { id: 's', requestHeader: () => ({ config: { provider: 'p', model: 'A' } }) };
	const signal = new AbortController().signal;
	const options = { sessionId: 's', signal, provider: 'p', purpose: 'compaction', maxTokens: 8192, messages: [msg('system', 'h'), region, tail] };
	const listener = hooks.get('llm/stream');
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(callOptions) {
			this.calls.push(callOptions);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 's' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const untouched = async (o) => assert.equal((await drain(listener.call(runtime, o, nextMarker)))[1].from, 'next');
	await untouched(options);
	confirm(hooks, session, 'compaction/summary', { shadowedSeqs: [0] });
	const step = { agent: { session }, signal, turn: 2, step: 1, modelSelection: { provider: 'p', model: 'B' } };
	let leave;
	// DSH 0.3 compacts for the switch inside this hook, before the step starts.
	const entered = hooks.get('agent/pre-step')(step, () => new Promise(resolve => { leave = () => resolve({ kind: 'enter', messages: [region] }); }));
	hooks.get('session/event')(session, { type: 'compaction/start', data: { turn: 2 } });
	outcomes.length = 0;
	await drain(listener.call(runtime, options, nextMarker));
	assert.equal(runtime.calls[0].maxTokens, 686);
	assert.equal(outcomes.length, 0);
	confirm(hooks, session, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'no-route', 'the passed reason is preserved through the span-capped attempt');
	leave();
	assert.equal((await entered).kind, 'enter');
	await untouched(options);
	dispose();
});

test('post-failure last resort during a switch keeps the span cap and the reason', async () => {
	const instruction = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
	const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
	const region = msg('user', `FACT ${'r'.repeat(5995)}`);
	const tail = msg('user', instruction);
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const hooks = new Map();
	const ctx = {
		on: (key, cb) => { hooks.set(key, cb); return () => hooks.delete(key); },
		get: (name) => (name === 'tokenMeter' ? lenMeter() : undefined)
	};
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const session = { id: 's', requestHeader: () => ({ config: { provider: 'codex', model: 'g' } }) };
	const signal = new AbortController().signal;
	const messages = [msg('system', 'h'), region, tail];
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(options) {
			this.calls.push(options);
			if (options.provider === 'codex') {
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'session ok' } };
				yield { type: 'finish', reason: { kind: 'stop' } };
				return;
			}
			throw new Error('candidate down');
		}
	};
	const step = { agent: { session }, signal, turn: 2, step: 1, modelSelection: { provider: 'codex', model: 'h' } };
	let leave;
	// DSH 0.3 compacts for the switch inside this hook, before the step starts.
	const entered = hooks.get('agent/pre-step')(step, () => new Promise(resolve => { leave = () => resolve({ kind: 'enter', messages: [region] }); }));
	hooks.get('session/event')(session, { type: 'compaction/start', data: { turn: 2 } });
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's', signal }, nextMarker));
	assert.deepEqual(runtime.calls.map((c) => c.provider), ['p1', 'p2', 'codex']);
	assert.equal(runtime.calls.at(-1).maxTokens, 686, 'the last resort keeps the switch span cap');
	confirm(hooks, session, 'compaction/summary', { shadowedSeqs: [1] });
	assert.deepEqual(outcomes.map((o) => [o.outcome, o.reasonCode]), [['session', 'fallback-failed']]);
});

test('routed primary without a switch keeps the declaration cap', async () => {
	const instruction = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
	const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
	const region = msg('user', `FACT ${'r'.repeat(5995)}`);
	const tail = msg('user', instruction);
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const hooks = new Map();
	const ctx = {
		on: (key, cb) => { hooks.set(key, cb); return () => hooks.delete(key); },
		get: (name) => (name === 'tokenMeter' ? lenMeter() : undefined)
	};
	installCompactionRouting(ctx, { store });
	const runtime = fakeRuntime({ defaultMaxTokens: 8192 });
	const messages = [msg('system', 'h'), region, tail];
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls[0].provider, 'deepseek', 'ordinary reroute reaches the primary');
	assert.equal(runtime.calls[0].maxTokens, 8192, 'no span budget outside a switch: the declaration cap rules');
	assert.ok(!String(runtime.calls[0].messages.at(-1).content[0].text).includes('Keep the checkpoint under'), 'no span hint outside a switch');
});

test('routed primary during a switch gets the span cap', async () => {
	const instruction = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
	const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
	const region = msg('user', `FACT ${'r'.repeat(5995)}`);
	const tail = msg('user', instruction);
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const hooks = new Map();
	const ctx = {
		on: (key, cb) => { hooks.set(key, cb); return () => hooks.delete(key); },
		get: (name) => (name === 'tokenMeter' ? lenMeter() : undefined)
	};
	installCompactionRouting(ctx, { store });
	const session = { id: 's', requestHeader: () => ({ config: { provider: 'codex', model: 'g' } }) };
	const signal = new AbortController().signal;
	const runtime = fakeRuntime();
	const messages = [msg('system', 'h'), region, tail];
	const step = { agent: { session }, signal, turn: 2, step: 1, modelSelection: { provider: 'codex', model: 'h' } };
	let leave;
	// DSH 0.3 compacts for the switch inside this hook, before the step starts.
	const entered = hooks.get('agent/pre-step')(step, () => new Promise(resolve => { leave = () => resolve({ kind: 'enter', messages: [region] }); }));
	hooks.get('session/event')(session, { type: 'compaction/start', data: { turn: 2 } });
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's', signal }, nextMarker));
	assert.equal(runtime.calls[0].provider, 'deepseek');
	assert.equal(runtime.calls[0].maxTokens, 686, 'span budget caps the switched candidate without regressing dense checkpoints');
});

test('timeouts are bounded per candidate and resolve', async () => {
	assert.ok(Number.isSafeInteger(RESOLVE_TIMEOUT_MS) && RESOLVE_TIMEOUT_MS > 0 && RESOLVE_TIMEOUT_MS <= 15000);
	assert.ok(Number.isSafeInteger(STREAM_TIMEOUT_MS) && STREAM_TIMEOUT_MS > 0);
	assert.ok(Number.isSafeInteger(MAX_ATTEMPT_BYTES) && MAX_ATTEMPT_BYTES >= 1_000_000);
	assert.ok(Number.isSafeInteger(AGY_RESERVE_BUDGET_BYTES) && AGY_RESERVE_BUDGET_BYTES > 0 && AGY_RESERVE_BUDGET_BYTES <= 180_000);
});

test('switch-budget failure never calls next() again; wrapped error preserves the native cause', async () => {
	const instruction = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
	const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
	const region = msg('user', `FACT ${'r'.repeat(5995)}`);
	const tail = msg('user', instruction);
	const hooks = new Map();
	let nextCalls = 0;
	const ctx = {
		on: (key, cb) => { hooks.set(key, cb); return () => hooks.delete(key); },
		get: (name) => (name === 'tokenMeter' ? lenMeter() : undefined)
	};
	const outcomes = [];
	installCompactionRouting(ctx, { store: { get: () => undefined }, onOutcome: (o) => outcomes.push(o) });
	const session = { id: 's', requestHeader: () => ({ config: { provider: 'p', model: 'A' } }) };
	const signal = new AbortController().signal;
	const messages = [msg('system', 'h'), region, tail];
	const quota = Object.assign(new Error('fixture quota exhausted'), { code: 'RATE_LIMIT', status: 429 });
	const runtime = {
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream() { throw quota; }
	};
	const countingNext = () => { nextCalls += 1; return nextMarker(); };
	const step = { agent: { session }, signal, turn: 2, step: 1, modelSelection: { provider: 'p', model: 'B' } };
	let leave;
	// DSH 0.3 compacts for the switch inside this hook, before the step starts.
	const entered = hooks.get('agent/pre-step')(step, () => new Promise(resolve => { leave = () => resolve({ kind: 'enter', messages: [region] }); }));
	hooks.get('session/event')(session, { type: 'compaction/start', data: { turn: 2 } });
	let thrown = null;
	try {
		await drain(hooks.get('llm/stream').call(runtime, { sessionId: 's', signal, provider: 'p', purpose: 'compaction', messages }, countingNext));
	} catch (error) {
		thrown = error;
	}
	assert.match(String(thrown?.message ?? ''), /compaction summary attempt failed \(finish-error\)/u);
	assert.equal(thrown?.cause, quota, 'the native quota error stays on the cause chain');
	assert.equal(nextCalls, 0, 'a failed switch attempt must never trigger a second summary');
	assert.equal(outcomes.length, 0);
	confirm(hooks, session, 'compaction/end', { error: { code: 'RATE_LIMIT' } });
	assert.equal(outcomes.length, 0);
});

test('last-resort session failure propagates natively; history preserved', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = {
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream() { throw new Error('primary down'); }
	};
	const native = new Error('session summarizer failed natively');
	await assert.rejects(
		drain(hooks.get('llm/stream').call(runtime,
			{ provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal },
			async function* () { throw native; })),
		(native)
	);
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 's' }, 'compaction/end', { error: { code: 'NATIVE' } });
	assert.equal(outcomes.length, 0);
});

test('re-entrant routed call passes through untouched with a single outcome', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime();
	const options = { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-re', signal: new AbortController().signal };
	await drain(hooks.get('llm/stream').call(runtime, options, nextMarker));
	assert.equal(runtime.calls.length, 1, 'outer attempt reaches the primary once');
	// DSH re-invokes the waterfall for the routed call: same object, linked signal.
	const inner = runtime.calls[0];
	const before = runtime.calls.length;
	await drain(hooks.get('llm/stream').call(runtime, inner, nextMarker));
	assert.equal(runtime.calls.length, before, 're-entry must not stream again');
	confirm(hooks, { id: 's-re' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'primary');
});

test('buffer cap counts every chunk byte, not just text', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const seen = [];
	const runtime = {
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(options) {
			if (options.provider === 'p1') {
				for (let i = 0; i < 4000; i++) {
					yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(2000) };
				}
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
				yield { type: 'finish', reason: { kind: 'stop' } };
				return;
			}
			seen.push(options.provider);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const drained = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal }, nextMarker));
	assert.deepEqual(seen, ['p2'], 'reasoning flood must trip the byte cap before acceptance');
	assert.ok(!drained.some((c) => c?.type === 'reasoning-delta'), 'rejected bytes must not reach DSH');
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes[0].outcome, 'fallback');
});

test('mid-flight abort wins over a hanging provider without fallback', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const calls = [];
	const runtime = {
		async resolveModelInfo(p, m) { calls.push(p); return { provider: p, id: m }; },
		async *stream() { await new Promise(() => {}); }
	};
	const controller = new AbortController();
	setTimeout(() => controller.abort(new Error('user stopped it')), 20);
	const started = Date.now();
	await assert.rejects(
		drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's', signal: controller.signal }, nextMarker)),
		/user stopped it/u
	);
	assert.ok(Date.now() - started < 10_000, 'abort must win without waiting for the stream deadline');
	assert.deepEqual(calls, ['p1'], 'user cancel must not fall through to the next candidate');
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 0);
});

test('selection equal to the session passes through without touching route or fallback', async () => {
	const options = { provider: 'deepseek', model: 'd', purpose: 'compaction', messages: [], sessionId: 's', signal: new AbortController().signal };
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, fallback: { provider: 'other', model: 'm' }, scope: 'all' }) };
	let resolved = 0;
	let nextCalls = 0;
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = {
		async resolveModelInfo() { resolved += 1; return {}; },
		async *stream(o) { throw new Error('must not stream when nothing is rerouted'); }
	};
	function* countingNext() { nextCalls += 1; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'session summary' } }; yield { type: 'finish', reason: { kind: 'stop' } }; }
	await drain(hooks.get('llm/stream').call(runtime, options, countingNext));
	assert.equal(resolved, 0, 'no resolve when nothing is rerouted');
	assert.equal(nextCalls, 1, 'original options flow to next() exactly once');
	confirm(hooks, { id: 's' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].sessionEqualsPrimary, true, 'skip means the session already runs the selected model');
});

test('timeouts are bounded per candidate and resolve', async () => {
	assert.ok(Number.isSafeInteger(RESOLVE_TIMEOUT_MS) && RESOLVE_TIMEOUT_MS > 0 && RESOLVE_TIMEOUT_MS <= 15000);
	assert.ok(Number.isSafeInteger(STREAM_TIMEOUT_MS) && STREAM_TIMEOUT_MS > 0);
	assert.ok(Number.isSafeInteger(MAX_ATTEMPT_BYTES) && MAX_ATTEMPT_BYTES >= 1_000_000);
	assert.ok(Number.isSafeInteger(AGY_RESERVE_BUDGET_BYTES) && AGY_RESERVE_BUDGET_BYTES > 0 && AGY_RESERVE_BUDGET_BYTES <= 180_000);
});

test('summaryChunkBudget: opt-out returns the CLI default without probing', async () => {
	const calls = [];
	const llm = {
		async resolveModelInfo(p, m) { calls.push(p); return { context: { contextWindow: 1_000_000 } }; }
	};
	const noChoice = { get: () => undefined };
	assert.equal(await summaryChunkBudget({ store: noChoice, llm }), undefined);
	// No opt-in: no external probing at all.
	const deep = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	assert.equal(await summaryChunkBudget({ store: deep, llm }), undefined);
	assert.deepEqual(calls, [], 'opt-out must not resolve external models');
	const agyOnly = { get: () => ({ primary: { provider: 'antigravity', model: 'g' }, scope: 'all' }) };
	assert.equal(await summaryChunkBudget({ store: agyOnly, llm }), undefined);
});

test('summaryChunkBudget: opt-in is bounded by the smallest endpoint', async () => {
	// External 1M window, but the session CLI wire is smaller.
	const deep = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	assert.equal(await summaryChunkBudget({ store: deep, llm: fakeRuntime({ context: { contextWindow: 1_000_000 } }) }), AGY_RESERVE_BUDGET_BYTES);
	// Agy route alone is the last resort with the conservative wire guard.
	const agyOnly = { get: () => ({ primary: { provider: 'antigravity', model: 'g' }, scope: 'all', useAntigravity: true }) };
	assert.equal(await summaryChunkBudget({ store: agyOnly, llm: fakeRuntime({ context: { contextWindow: 1_000_000 } }) }), AGY_RESERVE_BUDGET_BYTES);
	// A small external window binds below the CLI wire.
	const small = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	assert.equal(await summaryChunkBudget({ store: small, llm: fakeRuntime({ context: { contextWindow: 64_000 } }) }), 96_000);
	const aborted = new AbortController();
	aborted.abort();
	assert.equal(await summaryChunkBudget({ store: deep, llm: fakeRuntime(), signal: aborted.signal }), undefined);
});

test('summaryChunkBudget skips unmeasurable primary for fallback', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all', useAntigravity: true }) };
	const llm = {
		async resolveModelInfo(p) {
			if (p === 'p1') return {};
			return { context: { contextWindow: 200_000 } };
		}
	};
	// Fallback window share (300k) still capped by the session CLI wire.
	assert.equal(await summaryChunkBudget({ store, llm, signal: new AbortController().signal }), AGY_RESERVE_BUDGET_BYTES);
});

test('PROOF-A: local finish:aborted with live signal discards prefix and uses fallback once', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const calls = [];
	const runtime = {
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(options) {
			calls.push(options.provider);
			if (options.provider === 'p1') {
				yield { type: 'text-delta', index: 0, text: 'primary-prefix-must-not-leak' };
				yield { type: 'finish', reason: { kind: 'aborted' } };
				return;
			}
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fallback ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	const seen = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-proof-a', signal: new AbortController().signal }, nextMarker));
	assert.deepEqual(calls, ['p1', 'p2'], 'local abort must fall through to the fallback exactly once');
	assert.ok(!seen.some((c) => JSON.stringify(c).includes('primary-prefix-must-not-leak')), 'aborted prefix must be discarded');
	assert.equal(outcomes.length, 0, 'no outcome before the checkpoint confirms');
	confirm(hooks, { id: 's-proof-a' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1, 'single outcome only after checkpoint');
	assert.equal(outcomes[0].outcome, 'fallback');
	assert.equal(outcomes[0].reasonCode, 'ok');
});

test('PROOF-B: both candidates finish:aborted locally with live signal → session once', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const calls = [];
	const runtime = {
		async resolveModelInfo(p, m) { calls.push(p); return { provider: p, id: m }; },
		async *stream(options) {
			yield { type: 'text-delta', index: 0, text: `prefix-from-${options.provider}-must-not-leak` };
			yield { type: 'finish', reason: { kind: 'aborted' } };
		}
	};
	const seen = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-proof-b', signal: new AbortController().signal }, () => nextMarker()));
	assert.deepEqual(calls, ['p1', 'p2'], 'both routed candidates are attempted once each');
	assert.ok(!seen.some((c) => JSON.stringify(c).includes('must-not-leak')), 'aborted prefixes must be discarded');
	assert.equal(seen[1].from, 'next', 'the last resort serves the session summarizer');
	assert.equal(outcomes.length, 0, 'no outcome before the checkpoint confirms');
	confirm(hooks, { id: 's-proof-b' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1, 'single outcome only after checkpoint');
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'fallback-failed');
});

test('PROOF-C: user cancel mid-attempt → no further route, no outcome', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const controller = new AbortController();
	const calls = [];
	const runtime = {
		async resolveModelInfo(p, m) { calls.push(`resolve:${p}`); return { provider: p, id: m }; },
		async *stream(options) {
			calls.push(`stream:${options.provider}`);
			yield { type: 'text-delta', index: 0, text: 'prefix-before-cancel' };
			controller.abort(new Error('user stopped it'));
			yield { type: 'finish', reason: { kind: 'aborted' } };
		}
	};
	await assert.rejects(
		drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-proof-c', signal: controller.signal }, nextMarker)),
		/user stopped it/u
	);
	assert.ok(!calls.some((c) => c === 'stream:p2' || c === 'resolve:p2'), 'user cancel must not reach the next candidate');
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 's-proof-c' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 0, 'cancelled attempts confirm nothing');
});

test('effort: undeclared primary effort downgrades in place; fallback stays untouched', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1', effort: 'high' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const warnings = [];
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onWarn: (m) => warnings.push(m), onOutcome: (o) => outcomes.push(o) });
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) { return { provider: p, id: m, reasoning: { efforts: [{ id: 'low' }] } }; },
		async *stream(options) {
			this.calls.push(options);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fallback ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-effort', signal: new AbortController().signal }, nextMarker));
	assert.equal(runtime.calls.length, 1, 'downgrade keeps the attempt on the same route');
	assert.equal(runtime.calls[0].provider, 'p1', 'undeclared primary effort retries with default instead of skipping');
	assert.equal(runtime.calls[0].reasoningEffort, undefined, 'downgraded to default (omitted)');
	assert.match(warnings.join(' '), /does not declare reasoning effort/u);
	assert.equal(outcomes.length, 0, 'no outcome before the checkpoint confirms');
	confirm(hooks, { id: 's-effort' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1, 'single outcome only after checkpoint');
	assert.equal(outcomes[0].outcome, 'primary');
	assert.deepEqual(outcomes[0].model, { provider: 'p1', model: 'm1', effort: 'default' });
	assert.equal(outcomes[0].failedAttempts, 0, 'downgrade is not a failure');
});

test('failed attempts are counted: primary fails, fallback delivers', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1', effort: 'high' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) { return { provider: p, id: m, reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] } }; },
		async *stream(options) {
			this.calls.push(options);
			if (options.provider === 'p1') throw new Error('p1 down');
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fallback ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], reasoningEffort: 'low', sessionId: 's-fail', signal: new AbortController().signal }, nextMarker));
	assert.deepEqual(runtime.calls.map((c) => c.provider), ['p1', 'p2']);
	assert.equal(runtime.calls[1].reasoningEffort, undefined, 'fallback without configured effort omits it');
	confirm(hooks, { id: 's-fail' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'fallback');
	assert.deepEqual(outcomes[0].model, { provider: 'p2', model: 'm2', effort: 'default' });
	assert.equal(outcomes[0].failedAttempts, 1, 'one failed attempt before the fallback');
});

test('skipped candidates count as failed attempts', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) {
			if (p === 'p1') return { provider: p, id: m, defaultMaxTokens: -5 };
			return { provider: p, id: m };
		},
		async *stream(options) {
			this.calls.push(options);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fallback ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	};
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: 's-skip', signal: new AbortController().signal }, nextMarker));
	assert.deepEqual(runtime.calls.map((c) => c.provider), ['p2'], 'invalid primary is skipped, not sent');
	confirm(hooks, { id: 's-skip' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'fallback');
	assert.equal(outcomes[0].failedAttempts, 1, 'the skip counts as a failed attempt');
});

test('two failures then session records two fallbacks with the session route and effort', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = {
		calls: [],
		async resolveModelInfo(p, m) { return { provider: p, id: m }; },
		async *stream(options) {
			this.calls.push(options);
			if (options.provider !== 'codex') throw new Error(`${options.provider} down`);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'session summary' } };
			yield { type: 'finish', reason: { kind: 'stop' }, from: 'next' };
		}
	};
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], reasoningEffort: 'low', sessionId: 's-both', signal: new AbortController().signal }, nextMarker));
	assert.deepEqual(runtime.calls.map((c) => c.provider), ['p1', 'p2'], 'both candidates tried before the session');
	confirm(hooks, { id: 's-both' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'fallback-failed');
	assert.deepEqual(outcomes[0].model, { provider: 'codex', model: 'g', effort: 'low' }, 'session route carries the session effort');
	assert.equal(outcomes[0].failedAttempts, 2, 'two failed candidates before the session');
});

test('TURN-ANCHOR: outcome carries the turn the compaction ran in', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(meterOf());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const run = async (session) => drain(hooks.get('llm/stream').call(fakeRuntime(), { provider: 'codex', model: 'g', purpose: 'compaction', messages: [], sessionId: session.id, signal: new AbortController().signal }, nextMarker));
	// Automatic compaction inside turn 7: summary (no turn of its own) confirms with the start turn.
	const auto = { id: 's-auto' };
	confirm(hooks, auto, 'step/start', { turn: 7, step: 0 });
	confirm(hooks, auto, 'compaction/start', { compactionId: 'c1', turn: 7 });
	await run(auto);
	confirm(hooks, auto, 'compaction/summary', { shadowedSeqs: [1] });
	confirm(hooks, auto, 'compaction/end', { compactionId: 'c1', turn: 7 });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].turn, 7);
	// Later turns never re-anchor or re-emit the confirmed outcome.
	confirm(hooks, auto, 'step/start', { turn: 8, step: 0 });
	confirm(hooks, auto, 'turn/end', { turn: 8 });
	assert.equal(outcomes.length, 1);
	// Manual compaction (turn: null) anchors to the last turn seen before it.
	const manual = { id: 's-manual' };
	confirm(hooks, manual, 'step/start', { turn: 4, step: 2 });
	confirm(hooks, manual, 'compaction/start', { compactionId: 'c2', turn: null });
	await run(manual);
	confirm(hooks, manual, 'compaction/end', { compactionId: 'c2', turn: null });
	assert.equal(outcomes.length, 2);
	assert.equal(outcomes[1].turn, 4);
	// No turn ever seen: no anchor key at all (the client then renders no line).
	const bare = { id: 's-bare' };
	confirm(hooks, bare, 'compaction/start', { compactionId: 'c3', turn: null });
	await run(bare);
	confirm(hooks, bare, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 3);
	assert.equal('turn' in outcomes[2], false);
});
