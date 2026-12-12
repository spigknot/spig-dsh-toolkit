/** Recovery em cadeia para sessões Antigravity com opt-in (useAntigravity true).
 *
 * Cadeia: primário → reserva → antigravity/gemini-4-hydrogen+medium (se
 * suportado) → modelo+esforço da conversa. Cada rota: 1 chamada se cabe,
 * senão blocos via ./recovery-plan.js com mensagens originais. Plano
 * pré-validado, orçamento global de chamadas, reuse de blocos provisórios,
 * erro compartilhado com evidência, abort imediato, sem checkpoint parcial,
 * dedup e sem queda para nativo extra. Outcome carrega
 * recovery:{routes:[{provider,model,effort,blocks}],blocks,calls}.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	installCompactionRouting,
	RECOVERY_AGY_MODEL,
	RECOVERY_AGY_EFFORT,
	RECOVERY_MAX_CALLS,
} from '../src/components/compaction-selector/routing.js';
import { estimateMessageBytes, MAX_AGY_PROMPT_BYTES } from '../components/subscriptions/lib/antigravity-cli-local.js';

const INSTRUCTION = 'You are now acting as a compaction engine for this AI coding assistant. Condense.';
const textMsg = (role, text) => ({ role, content: [{ type: 'text', text }] });
const stockMessages = (regionChars) => ([
	textMsg('system', 'sys'),
	textMsg('assistant', `region-${'x'.repeat(Math.max(0, regionChars - 7))}`),
	{ role: 'user', content: [{ type: 'text', text: INSTRUCTION }] },
]);

const lenMeter = () => ({
	estimateMessage: (m) => {
		const text = Array.isArray(m?.content)
			? m.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
			: '';
		return Math.max(1, Math.ceil(text.length / 4));
	},
});

function ctxWithHooks(meter) {
	const hooks = new Map();
	const ctx = {
		on: (key, cb) => { hooks.set(key, cb); return () => hooks.delete(key); },
		get: (name) => (name === 'tokenMeter' ? meter : undefined),
	};
	return { ctx, hooks };
}

function confirm(hooks, session, type, data) {
	hooks.get('session/event')(session, { type, data });
}

async function drain(iterable) {
	const chunks = [];
	for await (const chunk of iterable) chunks.push(chunk);
	return chunks;
}

const sessionNext = () => (async function* () {
	yield { type: 'block-end', index: 0, block: { type: 'text', text: 'session summary' } };
	yield { type: 'finish', reason: { kind: 'stop' }, from: 'next' };
})();

function streamingRuntime({ resolve = async (p, m) => ({ provider: p, id: m }), failOn = new Set(), calls = [] } = {}) {
	return {
		calls,
		async resolveModelInfo(p, m) { return resolve(p, m); },
		async *stream(options) {
			calls.push(options);
			if (failOn.has(options.provider) || failOn.has(`${options.provider}/${options.model}`)) {
				throw new Error(`${options.provider} down`);
			}
			yield { type: 'block-end', index: 0, block: { type: 'text', text: `summary-via-${options.provider}` } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
}

const agySession = (model = 'gem', extra = {}) => ({
	provider: 'antigravity', model, purpose: 'compaction', sessionId: 'agy-rec', signal: new AbortController().signal, ...extra,
});

test('RECOVERY-TRACER: sessão agy opt-in com primário que cabe resolve em 1 chamada com outcome+recovery', async () => {
	assert.equal(RECOVERY_AGY_MODEL, 'gemini-4-hydrogen');
	assert.equal(RECOVERY_AGY_EFFORT, 'medium');
	assert.ok(Number.isSafeInteger(RECOVERY_MAX_CALLS) && RECOVERY_MAX_CALLS > 0);
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = streamingRuntime();
	const messages = stockMessages(200);
	const session = { id: 'agy-rec-1' };
	const seen = await drain(hooks.get('llm/stream').call(runtime, { provider: 'antigravity', model: 'gem', purpose: 'compaction', messages, sessionId: 'agy-rec-1', signal: new AbortController().signal }, sessionNext));
	assert.equal(runtime.calls.length, 1, 'primário que cabe: exatamente 1 chamada');
	assert.equal(runtime.calls[0].provider, 'deepseek');
	assert.ok(seen.some((c) => c?.block?.text === 'summary-via-deepseek'));
	assert.equal(outcomes.length, 0, 'nada antes do checkpoint confirmar');
	confirm(hooks, session, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1, 'um único outcome após o checkpoint');
	assert.equal(outcomes[0].outcome, 'primary');
	assert.equal(outcomes[0].reasonCode, 'ok');
	assert.deepEqual(outcomes[0].model, { provider: 'deepseek', model: 'd', effort: 'default' });
	assert.deepEqual(outcomes[0].recovery, {
		routes: [{ provider: 'deepseek', model: 'd', effort: 'default', blocks: 1 }],
		blocks: 1,
		calls: 1,
	});
});

test('primário sem janela declarada não parcela mesmo com chunking:true legado; reserva com capacidade executa', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all', useAntigravity: true, chunking: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	const warnings = [];
	installCompactionRouting(ctx, { store, onWarn: (w) => warnings.push(w), onOutcome: (o) => outcomes.push(o) });
	const runtime = streamingRuntime({
		resolve: async (p) => p === 'p2' ? { provider: p, context: { contextWindow: 100_000_000 } } : { provider: p },
	});
	const messages = stockMessages(180_000);
	await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages }), () => { throw new Error('native extra must never run'); }));
	assert.equal(runtime.calls.length, 1, 'só o fallback executa; primário oversized não faz chamada nem bloco');
	assert.equal(runtime.calls[0].provider, 'p2');
	assert.match(warnings.join(' '), /single-only/u);
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'fallback');
	assert.equal(outcomes[0].failedAttempts, 1);
	assert.deepEqual(outcomes[0].recovery, {
		routes: [
			{ provider: 'deepseek', model: 'd', effort: 'default', blocks: 0 },
			{ provider: 'p2', model: 'm2', effort: 'default', blocks: 1 },
		],
		blocks: 1,
		calls: 1,
	});
});

test('cadeia: primário e reserva falham → hydrogen medium suportado vence em 1 chamada', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = streamingRuntime({
		failOn: new Set(['p1', 'p2']),
		resolve: async (p) => p === 'antigravity' ? { provider: p, reasoning: { efforts: [{ id: 'medium' }] } } : { provider: p },
	});
	const messages = stockMessages(200);
	await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages }), () => { throw new Error('native extra must never run'); }));
	assert.deepEqual(runtime.calls.map((c) => `${c.provider}/${c.model}`), ['p1/m1', 'p2/m2', 'antigravity/gemini-4-hydrogen']);
	assert.equal(runtime.calls[2].reasoningEffort, 'medium');
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'fallback');
	assert.deepEqual(outcomes[0].model, { provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'medium' });
	assert.equal(outcomes[0].failedAttempts, 2);
	assert.equal(outcomes[0].recovery.blocks, 1);
	assert.equal(outcomes[0].recovery.calls, 3);
	assert.equal(outcomes[0].recovery.routes.length, 3);
	assert.equal(outcomes[0].recovery.routes[2].effort, 'medium');
});

test('hydrogen sem medium declarado é pulado; rota da sessão vence com o esforço da conversa', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	const warnings = [];
	installCompactionRouting(ctx, { store, onWarn: (w) => warnings.push(w), onOutcome: (o) => outcomes.push(o) });
	const runtime = streamingRuntime({ failOn: new Set(['p1', 'p2']) });
	const messages = stockMessages(200);
	await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages, reasoningEffort: 'low' }), () => { throw new Error('native extra must never run'); }));
	assert.deepEqual(runtime.calls.map((c) => `${c.provider}/${c.model}`), ['p1/m1', 'p2/m2', 'antigravity/gem']);
	assert.equal(runtime.calls[2].reasoningEffort, 'low', 'a sessão carrega o esforço da conversa');
	assert.match(warnings.join(' '), /does not declare reasoning effort "medium"/u);
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'session');
	assert.deepEqual(outcomes[0].model, { provider: 'antigravity', model: 'gem', effort: 'low' });
	assert.equal(outcomes[0].failedAttempts, 3);
	assert.equal(outcomes[0].sessionEqualsPrimary, false);
});

test('blocos end-to-end: sessão sem hydrogen divide via helper real, cada chamada dentro do teto', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = streamingRuntime({ resolve: async (p) => ({ provider: p }) });
	const messages = stockMessages(180_000);
	await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages }), () => { throw new Error('native extra must never run'); }));
	assert.ok(runtime.calls.length >= 2, `blocos: ${runtime.calls.length}`);
	for (const call of runtime.calls) {
		assert.equal(call.provider, 'antigravity');
		assert.ok(estimateMessageBytes(call.messages) <= MAX_AGY_PROMPT_BYTES, 'envelope dentro do teto do CLI');
	}
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'session');
	assert.deepEqual(outcomes[0].recovery.routes, [
		{ provider: 'deepseek', model: 'd', effort: 'default', blocks: 0 },
		{ provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'medium', blocks: 0 },
		{ provider: 'antigravity', model: 'gem', effort: 'default', blocks: runtime.calls.length },
	]);
	assert.equal(outcomes[0].recovery.blocks, runtime.calls.length);
	assert.equal(outcomes[0].recovery.calls, runtime.calls.length);
});

test('reuse congelado: hydrogen faz 2 blocos e falha o 3º; sessão conclui 1 (3 blocos/4 chamadas)', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	const env = (tag) => [textMsg('system', 'sys'), textMsg('assistant', `${tag}-` + 'x'.repeat(400)), { role: 'user', content: [{ type: 'text', text: INSTRUCTION }] }];
	const envelopes = [env('alpha'), env('beta'), env('gamma')];
	const planner = async () => envelopes;
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o), recoveryPlan: planner });
	let nextCalls = 0;
	const calls = [];
	const runtime = {
		async resolveModelInfo(p) { return p === 'antigravity' ? { provider: p, reasoning: { efforts: [{ id: 'medium' }] } } : { provider: p }; },
		async *stream(options) {
			calls.push(`${options.provider}/${options.model}`);
			if (options.provider === 'antigravity' && options.model === 'gemini-4-hydrogen' && calls.filter((c) => c === 'antigravity/gemini-4-hydrogen').length === 3) {
				throw new Error('hydrogen third block down');
			}
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
	const messages = stockMessages(180_000);
	const seen = await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages }), () => { nextCalls++; return sessionNext(); }));
	assert.deepEqual(calls, [
		'antigravity/gemini-4-hydrogen',
		'antigravity/gemini-4-hydrogen',
		'antigravity/gemini-4-hydrogen',
		'antigravity/gem',
	]);
	assert.equal(nextCalls, 0, 'sem queda para nativo extra');
	assert.ok(seen.some((c) => c?.block?.text === 'ok\n\nok\n\nok'));
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'session');
	assert.deepEqual(outcomes[0].recovery.routes, [
		{ provider: 'deepseek', model: 'd', effort: 'default', blocks: 0 },
		{ provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'medium', blocks: 2 },
		{ provider: 'antigravity', model: 'gem', effort: 'default', blocks: 1 },
	]);
	assert.equal(outcomes[0].recovery.blocks, 3);
	assert.equal(outcomes[0].recovery.calls, 4);
});

test('over-budget: plano com 17 blocos é pulado com zero chamadas (cap conjunto)', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	const env = (i) => [textMsg('system', 'sys'), textMsg('assistant', `block-${i}-` + 'x'.repeat(200)), { role: 'user', content: [{ type: 'text', text: INSTRUCTION }] }];
	const planner = async () => Array.from({ length: 17 }, (_, i) => env(i));
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o), recoveryPlan: planner });
	const calls = [];
	const runtime = {
		async resolveModelInfo(p) { return p === 'antigravity' ? { provider: p, reasoning: { efforts: [{ id: 'medium' }] } } : { provider: p }; },
		async *stream(options) {
			calls.push(`${options.provider}/${options.model}`);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
	const err = await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages: stockMessages(180_000) }), () => { throw new Error('native extra must never run'); }))
		.then(() => { throw new Error('deveria ter lançado recovery-failed'); }, (e) => e);
	assert.equal(err.code, 'recovery-failed');
	assert.equal(calls.length, 0, 'estouro de orçamento: zero chamadas faturadas');
	assert.ok(err.routeFailures.some((e) => e.code === 'over-budget'), 'hydrogen registra over-budget');
	assert.ok(err.routeFailures.some((e) => e.code === 'single-only'), 'primário registra single-only');
	assert.deepEqual(err.recovery, {
		routes: [
			{ provider: 'deepseek', model: 'd', effort: 'default', blocks: 0 },
			{ provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'medium', blocks: 0 },
			{ provider: 'antigravity', model: 'gem', effort: 'default', blocks: 0 },
		],
		blocks: 0,
		calls: 0,
	});
	assert.equal(outcomes.length, 0, 'exaustão não gera outcome');
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 0, 'sem checkpoint parcial: nada confirma');
});

test('planner over-budget (throw) vira over-budget com zero chamadas, sem misturar planos', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const over = new Error('recovery plan needs more than 16 blocks');
	over.code = 'over-budget';
	const planner = async () => { throw over; };
	installCompactionRouting(ctx, { store, recoveryPlan: planner });
	const calls = [];
	const runtime = {
		async resolveModelInfo(p) { return p === 'antigravity' ? { provider: p, reasoning: { efforts: [{ id: 'medium' }] } } : { provider: p }; },
		async *stream(options) {
			calls.push(`${options.provider}/${options.model}`);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
	const err = await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages: stockMessages(180_000) }), () => { throw new Error('native extra must never run'); }))
		.then(() => { throw new Error('deveria ter lançado recovery-failed'); }, (e) => e);
	assert.equal(err.code, 'recovery-failed');
	assert.equal(calls.length, 0, 'planner over-budget: zero chamadas faturadas');
	assert.ok(err.routeFailures.some((e) => e.code === 'over-budget'), 'hydrogen registra over-budget, não plan-failed');
	assert.ok(err.routeFailures.some((e) => e.code === 'single-only'), 'primário single-only preservado');
	assert.ok(!err.routeFailures.some((e) => e.code === 'plan-failed'), 'throw over-budget não vira plan-failed');
});

test('erro compartilhado: 429 genérico preserva evidência sem virar quota; sem next, sem outcome', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p2', model: 'm2' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	let nextCalls = 0;
	const runtime = {
		calls: [],
		async resolveModelInfo(p) { return p === 'antigravity' ? { provider: p, reasoning: { efforts: [{ id: 'medium' }] } } : { provider: p, id: 'x' }; },
		async *stream(options) {
			this.calls.push(`${options.provider}/${options.model}`);
			if (options.provider === 'antigravity' && options.model === 'gemini-4-hydrogen') {
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'prefix-must-not-leak' } };
				yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } };
				return;
			}
			throw new Error(`${options.provider} down`);
		},
	};
	const err = await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages: stockMessages(200) }), () => { nextCalls++; return sessionNext(); }))
		.then(() => { throw new Error('deveria ter lançado recovery-failed'); }, (e) => e);
	assert.equal(err.code, 'recovery-failed');
	assert.match(err.message, /^compaction recovery failed on every route.*hydrogen=finish-error.*dispatches=4/u);
	assert.doesNotMatch(err.message, /prefix-must-not-leak| down/u);
	assert.equal(nextCalls, 0, 'exaustão nunca cai para nativo extra');
	assert.equal(err.routeFailures.length, 4);
	const hydrogen = err.routeFailures.find((e) => e.model === 'gemini-4-hydrogen');
	assert.equal(hydrogen.code, 'finish-error');
	assert.equal(hydrogen.causeCode, 'RATE_LIMIT', '429 genérico preserva o código original como evidência');
	assert.equal(hydrogen.quotaScope, undefined, 'sem sinal provider-wide: sem alegação de quota');
	assert.equal(err.quota, undefined, 'quota compartilhada só com evidência estruturada + provider-wide');
	assert.deepEqual(err.recovery.calls, 4, 'falhas também custam: 4 dispatches');
	assert.ok(err.recovery.routes.every((r) => r.blocks === 0));
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 0, 'falha total: nenhum checkpoint parcial confirma');
});

test('quota estruturada provider-wide é registrada e compartilhada', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	installCompactionRouting(ctx, { store });
	const runtime = {
		async resolveModelInfo(p) { return { provider: p }; },
		async *stream(options) {
			if (options.provider === 'antigravity') {
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'x' } };
				yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', quotaScope: 'provider' } } };
				return;
			}
			throw new Error(`${options.provider} down`);
		},
	};
	const err = await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages: stockMessages(200) }), () => { throw new Error('native extra must never run'); }))
		.then(() => { throw new Error('deveria ter lançado recovery-failed'); }, (e) => e);
	assert.equal(err.code, 'recovery-failed');
	const session = err.routeFailures.find((e) => e.model === 'gem');
	assert.equal(session?.quotaScope, 'provider');
	assert.deepEqual(err.quota, [{ provider: 'antigravity', model: 'gem', effort: 'default', code: 'finish-error' }]);
});

test('abort no meio dos blocos para tudo com o motivo do usuário, sem outcome', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	const env = (tag) => [textMsg('system', 'sys'), textMsg('assistant', `${tag}-` + 'x'.repeat(400)), { role: 'user', content: [{ type: 'text', text: INSTRUCTION }] }];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o), recoveryPlan: async () => [env('a'), env('b'), env('c')] });
	const controller = new AbortController();
	const calls = [];
	const runtime = {
		async resolveModelInfo(p) { return { provider: p }; },
		async *stream(options) {
			calls.push(`${options.provider}/${options.model}`);
			if (calls.length === 2) controller.abort(new Error('user stopped it'));
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
	const err = await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages: stockMessages(180_000), signal: controller.signal }), () => { throw new Error('native extra must never run'); }))
		.then(() => { throw new Error('deveria ter abortado'); }, (e) => e);
	assert.match(err.message, /user stopped it/u);
	assert.equal(calls.length, 2, 'abort após o 2º dispatch: nada além executa');
	assert.equal(outcomes.length, 0);
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 0, 'abort não confirma nada');
});

test('reasoning privado é removido da cópia de dispatch (fluxo normal, histórico intacto)', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const calls = [];
	const runtime = streamingRuntime({ calls });
	const messages = [
		textMsg('system', 'sys'),
		{
			role: 'assistant', source: { kind: 'model', provider: 'antigravity', model: 'gem', replayState: { trace: 'sig-secreta' } },
			content: [
				{ type: 'reasoning', text: 'cadeia privada gigantesca' },
				{ type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"a":1}', signature: 'sig-secreta' },
				{ type: 'thinking', thinking: 'privado', signature: 'sig2' },
				{ type: 'text', text: 'resposta-' + 'x'.repeat(400) },
			],
		},
		{ role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
		{ role: 'user', content: [{ type: 'text', text: INSTRUCTION }] },
	];
	const before = JSON.parse(JSON.stringify(messages));
	await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages }), () => { throw new Error('native extra must never run'); }));
	assert.equal(calls.length, 1, 'sem skip por reasoning: fluxo normal');
	const sent = calls[0].messages;
	assert.deepEqual(sent.map((m) => m.role), ['system', 'assistant', 'tool', 'user'], 'ordem e papéis preservados');
	assert.deepEqual(sent[1].source, { kind: 'model', provider: 'antigravity', model: 'gem' }, 'source real preservado sem replay');
	assert.doesNotMatch(JSON.stringify(sent), /sig-secreta|sig2|cadeia privada|privado/u);
	assert.deepEqual(sent[1].content.map((b) => b.type), ['tool-call', 'text'], 'só blocos públicos, em ordem');
	assert.equal(sent[1].content[0].signature, undefined, 'campo privado removido do bloco público');
	assert.deepEqual(messages, before, 'histórico original nunca é alterado');
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'primary');
});

test('erro provider-wide evita a segunda rota do mesmo provider', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p1', model: 'm2' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const calls = [];
	const runtime = {
		async resolveModelInfo(p) { return { provider: p }; },
		async *stream(options) {
			calls.push(`${options.provider}/${options.model}`);
			if (options.model === 'm1') {
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'x' } };
				yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', quotaScope: 'provider' } } };
				return;
			}
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
	const messages = stockMessages(200);
	await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages }), () => { throw new Error('native extra must never run'); }));
	assert.ok(!calls.some((c) => c === 'p1/m2'), 'segunda rota do provider bloqueado: zero chamadas');
	assert.ok(calls.some((c) => c === 'antigravity/gem'), 'rota de outro provider segue');
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'session');
	assert.ok(outcomes[0].recovery.routes.some((r) => r.model === 'm2' && r.blocks === 0));
});

test('429 genérico não bloqueia a segunda rota do mesmo provider', async () => {
	const store = { get: () => ({ primary: { provider: 'p1', model: 'm1' }, fallback: { provider: 'p1', model: 'm2' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const calls = [];
	const runtime = {
		async resolveModelInfo(p) { return { provider: p }; },
		async *stream(options) {
			calls.push(`${options.provider}/${options.model}`);
			if (options.model === 'm1') {
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'x' } };
				yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } };
				return;
			}
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
	const messages = stockMessages(200);
	await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages }), () => { throw new Error('native extra must never run'); }));
	assert.ok(calls.some((c) => c === 'p1/m2'), '429 genérico: fallback do mesmo provider é tentado');
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'fallback');
	assert.deepEqual(outcomes[0].model, { provider: 'p1', model: 'm2', effort: 'default' });
});

test('wire real: imagem passa na estimativa mas falha no prompt real (unplannable honesto, zero chamadas)', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	installCompactionRouting(ctx, { store });
	const calls = [];
	const runtime = {
		async resolveModelInfo(p) { return p === 'deepseek' ? { provider: p, context: { contextWindow: 10 } } : { provider: p, reasoning: { efforts: [{ id: 'medium' }] } }; },
		async *stream(options) {
			calls.push(options);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
	const messages = [
		textMsg('system', 'sys'),
		{ role: 'user', content: [{ type: 'text', text: 'pequeno' }, { type: 'image', attachment: { attachmentId: 'sha256:img' } }] },
		{ role: 'user', content: [{ type: 'text', text: INSTRUCTION }] },
	];
	const err = await drain(hooks.get('llm/stream').call(runtime, agySession('gem', { messages }), () => { throw new Error('native extra must never run'); }))
		.then(() => { throw new Error('deveria ter lançado recovery-failed'); }, (e) => e);
	assert.equal(err.code, 'recovery-failed');
	assert.equal(calls.length, 0, 'nada é faturado quando o wire real não prova o fit');
	assert.ok(err.routeFailures.some((e) => e.code === 'single-only'), 'primário sem janela: single-only');
	assert.equal(err.routeFailures.filter((e) => e.code === 'unplannable').length, 2, 'hydrogen e sessão: helper nulo na imagem');
});

test('dedup: primário hydrogen falha → hydrogen não é tentado de novo; sessão conclui', async () => {
	const store = { get: () => ({ primary: { provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'medium' }, scope: 'all', useAntigravity: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	const outcomes = [];
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = streamingRuntime({
		failOn: new Set(['antigravity/gemini-4-hydrogen']),
		resolve: async (p) => ({ provider: p, reasoning: { efforts: [{ id: 'medium' }] } }),
	});
	const messages = stockMessages(200);
	await drain(hooks.get('llm/stream').call(runtime, agySession('other', { messages }), () => { throw new Error('native extra must never run'); }));
	assert.deepEqual(runtime.calls.map((c) => `${c.provider}/${c.model}`), ['antigravity/gemini-4-hydrogen', 'antigravity/other']);
	confirm(hooks, { id: 'agy-rec' }, 'compaction/summary', { shadowedSeqs: [1] });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].failedAttempts, 1, 'dedup não conta como tentativa');
	assert.deepEqual(outcomes[0].recovery.routes, [
		{ provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'medium', blocks: 0 },
		{ provider: 'antigravity', model: 'other', effort: 'default', blocks: 1 },
	]);
	assert.equal(outcomes[0].recovery.calls, 2);
});
