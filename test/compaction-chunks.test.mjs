/** Opt-in block summarization: sanitized text chunks, bounded spend, honest skip. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	installCompactionRouting,
	splitSummaryChunks,
	sanitizeBlockMessages,
	MAX_CHUNKS,
} from '../src/components/compaction-selector/routing.js';
import { estimateMessageBytes, MAX_AGY_PROMPT_BYTES } from '../components/subscriptions/lib/antigravity-cli-local.js';

const INSTRUCTION = 'You are now acting as a compaction engine for this AI coding assistant. Condense.';
const textMsg = (role, text) => ({ role, content: [{ type: 'text', text }] });
const stockMessages = (regionSizes, meterScale = 4) => {
	const region = regionSizes.map((chars, i) => textMsg('assistant', `r${i}-` + 'x'.repeat(Math.max(0, chars - 4))));
	return [textMsg('system', 'sys'), ...region, { role: 'user', content: [{ type: 'text', text: INSTRUCTION }] }];
};
const lenMeter = () => ({
	estimateMessage: (m) => {
		const text = Array.isArray(m?.content)
			? m.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
			: '';
		return Math.max(1, Math.ceil(text.length / 4));
	},
});
const bytesOf = (m) => estimateMessageBytes(m);

function ctxWithHooks(meter) {
	const hooks = new Map();
	const ctx = {
		on: (key, cb) => { hooks.set(key, cb); return () => hooks.delete(key); },
		get: (name) => (name === 'tokenMeter' ? meter : undefined),
	};
	return { ctx, hooks };
}

function fakeRuntime({ window, texts, calls = [] } = {}) {
	let n = 0;
	return {
		calls,
		async resolveModelInfo(provider, model) {
			return { provider, id: model, name: model, context: window === undefined ? undefined : { contextWindow: window }, defaultMaxTokens: 512 };
		},
		async *stream(options) {
			calls.push(options);
			const text = texts === undefined ? 'short summary' : texts[Math.min(n++, texts.length - 1)];
			yield { type: 'block-end', index: 0, block: { type: 'text', text } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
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

const synthText = (chunks) => chunks.filter((c) => c?.type === 'block-end').map((c) => c.block.text).join('');

test('sanitizeBlockMessages: texto verbatim, tools viram marcadores, ordem e roles intactos', () => {
	const messages = [
		textMsg('system', 'sys'),
		{ role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'tool-call', name: 'pwsh', arguments: '{"a":1}' }] },
		{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'x', output: 'ok'.repeat(3000) }] },
		{ role: 'assistant', content: [{ type: 'image', attachment: { attachmentId: 'sha256:abcd1234', name: 'shot.png' } }] },
		{ role: 'user', content: [{ type: 'text', text: INSTRUCTION }] },
	];
	const clean = sanitizeBlockMessages(messages);
	assert.ok(clean !== null);
	assert.equal(clean.length, messages.length);
	assert.deepEqual(clean.map((m) => m.role), ['system', 'assistant', 'tool', 'assistant', 'user']);
	for (const m of clean) {
		assert.equal(m.content.length, 1);
		assert.equal(m.content[0].type, 'text');
	}
	assert.ok(clean[1].content[0].text.includes('hello'));
	assert.ok(clean[1].content[0].text.includes('[tool-call'));
	assert.ok(clean[1].content[0].text.includes('pwsh'));
	assert.ok(clean[2].content[0].text.includes('[tool-result'));
	assert.ok(clean[3].content[0].text.includes('[imagem omitida'));
	assert.ok(clean[4].content[0].text.startsWith(INSTRUCTION.slice(0, 20)));
});

test('sanitizeBlockMessages: entrada inválida retorna null, nunca lança', () => {
	assert.equal(sanitizeBlockMessages(null), null);
	assert.equal(sanitizeBlockMessages([{ role: 'user' }]), null);
	assert.equal(sanitizeBlockMessages([{ role: 'user', content: 'x' }]), null);
});

test('splitSummaryChunks: cobertura exata, head/tail repetidos, orçamento respeitado', () => {
	const messages = stockMessages([1000, 1000, 1000, 1000, 1000]);
	const chunks = splitSummaryChunks(messages, lenMeter().estimateMessage, 600);
	assert.ok(chunks !== null && chunks.length === 3);
	const middle = messages.slice(1, -1).map((m) => m.content[0].text).join('|');
	const covered = chunks.map((c) => c.slice(1, -1).map((m) => m.content[0].text).join('|')).join('|');
	assert.equal(covered, middle);
	for (const c of chunks) {
		assert.equal(c[0].content[0].text, 'sys');
		assert.ok(c[c.length - 1].content[0].text.startsWith(INSTRUCTION.slice(0, 20)));
		const size = c.reduce((a, m) => a + lenMeter().estimateMessage(m), 0);
		assert.ok(size <= 600, `bloco ${size} acima do orçamento`);
	}
});

test('splitSummaryChunks: mensagem indivisível, excesso de blocos e cauda não-padrão → null', () => {
	assert.equal(splitSummaryChunks(stockMessages([10000]), lenMeter().estimateMessage, 600), null);
	assert.equal(splitSummaryChunks(stockMessages([500, 500, 500, 500]), lenMeter().estimateMessage, 160, 2), null);
	const noTail = [textMsg('system', 's'), textMsg('assistant', 'x'.repeat(2000))];
	assert.equal(splitSummaryChunks(noTail, lenMeter().estimateMessage, 600), null);
});

test('roteamento: chunking desligado preserva chamada única mesmo com span oversized', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all' }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	installCompactionRouting(ctx, { store });
	const runtime = fakeRuntime({ window: 4000 });
	const messages = stockMessages([4000, 4000, 4000, 4000]);
	const got = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's1', signal: new AbortController().signal }, sessionNext));
	assert.equal(runtime.calls.length, 1);
	assert.ok(synthText(got).includes('short summary'));
});

test('roteamento: chunking ligado divide span oversized em blocos de texto e concatena', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', chunking: true }) };
	const outcomes = [];
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime({ window: 4000, texts: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'] });
	const messages = stockMessages(new Array(10).fill(4000));
	const session = { id: 's2' };
	const got = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's2', signal: new AbortController().signal }, sessionNext));
	assert.ok(runtime.calls.length >= 2 && runtime.calls.length <= MAX_CHUNKS, `blocos: ${runtime.calls.length}`);
	for (const call of runtime.calls) {
		for (const m of call.messages) {
			assert.ok(m.content.every((b) => b.type === 'text'), 'bloco só com texto sanitizado');
		}
	}
	const text = synthText(got);
	for (let i = 0; i < 10; i += 1) assert.ok(text.includes(`p${i}`), `parte p${i} presente`);
	hooks.get('session/event')(session, { type: 'compaction/summary', data: { shadowedSeqs: [1] } });
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].outcome, 'primary');
});

test('roteamento: chunking ligado com span dentro do fit faz chamada única', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', chunking: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	installCompactionRouting(ctx, { store });
	const runtime = fakeRuntime({ window: 1000000 });
	const messages = stockMessages([1000, 1000]);
	const got = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's3', signal: new AbortController().signal }, sessionNext));
	assert.equal(runtime.calls.length, 1);
	assert.ok(synthText(got).includes('short summary'));
});

test('roteamento: bloco indivisível pula o candidato sem chamada (gasto zero)', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', chunking: true }) };
	const outcomes = [];
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime({ window: 4000 });
	const messages = stockMessages([40000]);
	const session = { id: 's4' };
	const got = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's4', signal: new AbortController().signal }, sessionNext));
	assert.equal(runtime.calls.length, 0);
	assert.ok(synthText(got).includes('session summary'));
	hooks.get('session/event')(session, { type: 'compaction/summary', data: { shadowedSeqs: [1] } });
	assert.equal(outcomes[0].outcome, 'session');
	assert.equal(outcomes[0].reasonCode, 'all-skipped');
});

test('roteamento: total não-enxuto cai para a sessão (guarda preservada)', async () => {
	const store = { get: () => ({ primary: { provider: 'deepseek', model: 'd' }, scope: 'all', chunking: true }) };
	const outcomes = [];
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
	const runtime = fakeRuntime({ window: 4000, texts: ['z'.repeat(20000)] });
	const messages = stockMessages([4000, 4000, 4000, 4000]);
	const session = { id: 's5' };
	const got = await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's5', signal: new AbortController().signal }, sessionNext));
	assert.ok(synthText(got).includes('session summary'));
	hooks.get('session/event')(session, { type: 'compaction/summary', data: { shadowedSeqs: [1] } });
	assert.equal(outcomes[0].outcome, 'session');
});

test('roteamento: candidato antigravity em blocos, cada chamada dentro do teto do CLI', async () => {
	const store = { get: () => ({ primary: { provider: 'antigravity', model: 'm' }, scope: 'all', chunking: true }) };
	const { ctx, hooks } = ctxWithHooks(lenMeter());
	installCompactionRouting(ctx, { store });
	const runtime = fakeRuntime({});
	const region = [];
	for (let i = 0; i < 12; i += 1) region.push('r'.repeat(20000));
	const messages = [textMsg('system', 'sys'), ...region.map((t) => textMsg('assistant', t)), { role: 'user', content: [{ type: 'text', text: INSTRUCTION }] }];
	await drain(hooks.get('llm/stream').call(runtime, { provider: 'codex', model: 'g', purpose: 'compaction', messages, sessionId: 's6', signal: new AbortController().signal }, sessionNext));
	assert.ok(runtime.calls.length >= 2, `blocos agy: ${runtime.calls.length}`);
	for (const call of runtime.calls) {
		const estimate = estimateMessageBytes(call.messages);
		assert.ok(estimate <= MAX_AGY_PROMPT_BYTES, `bloco ${estimate} acima do teto`);
		for (const m of call.messages) {
			assert.ok(m.content.every((b) => b.type === 'text'), 'bloco agy só texto');
		}
	}
});
