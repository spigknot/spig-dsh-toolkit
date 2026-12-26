/**
 * Installed-DSH offline integration for regional Antigravity compaction.
 *
 * Synthetic, anonymized fixture equivalent to the 2026-12-11 incident
 * (Neon history grown to ~3.3 MB of rendered prompt, mostly tool results,
 * then a switch to Astra): real agent loop, session projection, token meter
 * and compaction-basic from the installed DSH; only the LLM adapter is a
 * fake. No network, no profile, no provider, and no writes to any log.
 *
 * Except for the dedicated pressure case, pre-step is not installed: the
 * switch gate is exercised directly through the `agent/request` waterfall
 * (the compaction-basic handler) and manual compaction through
 * `ctx.compaction.compactNow`, so any regionalization observed here comes
 * from the compaction router's `llm/stream` hook alone.
 *
 * Optional historical replay: set AGY_REPLAY_LOG to a session
 * `session.v4.jsonl.zstd` (or plain .jsonl) path at run time. The log is
 * only read; its content is never stored, printed, or copied into this
 * repository — assertions use counts, seqs and sizes only.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { zstdDecompressSync } from 'node:zlib';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { installCompactionRouting, RECOVERY_MAX_CALLS, RECOVERY_PRESSURE_BYTES } from '../src/components/compaction-selector/routing.js';
import { apply as installPressure } from '../components/thinking-provider/lib/entries/compaction.js';
import { buildPrompt, finalPrompt, MAX_AGY_PROMPT_BYTES } from '../components/subscriptions/lib/antigravity-cli-local.js';

const packages = ['llm', 'agent', 'tools', 'system-prompt', 'session-projection', 'session-store', 'session-data-persisted', 'token-meter',
	'tool-registry-native', 'agent-loop', 'compaction-basic'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...packages.map(n => `@deepseek-ai/dsh-${n}`)]);

const NEON = 'gemini-4-neon';
const HYDROGEN = 'gemini-4-hydrogen';
const ASTRA = { provider: 'codex', model: 'gpt-6.2-astra' };
const PRIMARY = { provider: 'open-gateway', model: 'amazon/ergo-1.0-ultrafast', effort: 'high' };
const FALLBACK = { provider: 'spig-opencode', model: 'go/muse-ember-1.1-free', effort: 'high' };
// Deliberately vary the simulated summarizer capacity, not the Neon fixture.
const EXTERNAL_WINDOW = 1_048_576;
const EXTERNAL_MAX_TOKENS = 8_192;
/** Declared external ceiling per paged call: input + output <= 60% of window. */
const EXTERNAL_CEILING = Math.floor(EXTERNAL_WINDOW * 0.6);
const FACT = 'FACT=violet-harbor-4417';
const NEXT = 'Next: report the saved fact.';
const SHARD_CHARS = 150_000;
const TARGET_BYTES = 3_200_000;
const textOf = message => Array.isArray(message?.content)
	? message.content.map(block => block?.type === 'text' ? block.text : '').join('')
	: String(message?.content ?? '');
const renderedBytes = (messages, system) => {
	// The CLI renderer needs a trailing request; compaction envelopes already
	// end with the instruction tail, chat-shaped histories get a probe tail
	// for measurement only (never stored or dispatched).
	const probe = messages.at(-1)?.role === 'user' ? [] : [{
		role: 'user',
		content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }],
	}];
	return Buffer.byteLength(finalPrompt(buildPrompt({ messages: [...messages, ...probe], system }, undefined), true, undefined), 'utf8');
};
const windowOf = (provider, windows) => provider === 'codex' ? 272_000 : windows[provider] ?? EXTERNAL_WINDOW;
const isExternal = call => call.provider === PRIMARY.provider || call.provider === FALLBACK.provider;

function shardText(shard) {
	const head = `${shard === 0 ? `${FACT}\n` : ''}SHARD=${shard}\n`;
	const sentence = 'registro sintetico de ferramenta com numeros 0123456789 e texto repetido para contexto. ';
	return head + sentence.repeat(Math.ceil((SHARD_CHARS - head.length) / sentence.length)).slice(0, SHARD_CHARS - head.length);
}

/** Pair balance + textual-only scan over derived messages. Counts only. */
function fixtureProblems(messages) {
	const calls = new Set();
	const problems = { orphanResults: 0, danglingCalls: 0, nonTextual: 0, byType: {} };
	const noteNonTextual = (message, block) => {
		problems.nonTextual++;
		const key = `${message.role}:${block?.type ?? 'none'}`;
		problems.byType[key] = (problems.byType[key] ?? 0) + 1;
	};
	for (const message of messages) {
		if (!Array.isArray(message?.content)) { noteNonTextual(message, null); continue; }
		for (const block of message.content) {
			if (block?.type === 'tool-call' && typeof block.id === 'string') calls.add(block.id);
			else if (block?.type !== 'text' && !(message.role === 'assistant' && block?.type === 'tool-call')) noteNonTextual(message, block);
		}
		if (message.role === 'tool') {
			if (typeof message.toolCallId !== 'string' || !calls.has(message.toolCallId)) problems.orphanResults++;
			else calls.delete(message.toolCallId);
		}
	}
	problems.danglingCalls = calls.size;
	return problems;
}

async function buildCtx({ selection, mode = 'ok', mountAgent = true, windows = {} } = {}) {
	const dsh = name => requireDsh(`@deepseek-ai/dsh-${name}`);
	const { Context } = requireDsh('@deepseek-ai/cordis');
	const { LlmAdapter, LlmError } = dsh('llm');
	const { defineTool } = dsh('tools');
	const ctx = new Context();
	const fibers = [], calls = [], warns = [], outcomes = [];
	const selectionRef = { current: selection };
	const state = { seeding: false, seedCalls: 0, abortController: null, abortStarted: false, externalCompactionCalls: 0 };
	let disposeRouting;
	try {
		for (const name of packages) {
			const plugin = dsh(name);
			const fiber = ctx.plugin(plugin.default ?? plugin, name === 'compaction-basic'
				? { maxTokens: EXTERNAL_MAX_TOKENS, compactionRetries: 1,
					modelPolicies: [{ provider: 'antigravity', model: NEON, thresholdRatio: 1, headroomTokens: 8_192 }] }
				: undefined);
			fibers.push(fiber);
			await fiber;
		}
		disposeRouting = installCompactionRouting(ctx, { store: { get: () => selectionRef.current },
			onWarn: warning => warns.push(String(warning)),
			onOutcome: outcome => outcomes.push(outcome) });
		ctx.tools.register(defineTool({
			name: 'fixture_read',
			description: 'Read one synthetic shard.',
			parameters: { shard: { type: 'number', required: true, description: 'Shard index.' } },
			output: {
				schema: { type: 'object', additionalProperties: false, properties: { shard: { type: 'number', required: true } } },
				render: (_args, value) => [{ type: 'text', text: shardText(value.shard) }],
			},
			async execute(args) { return { shard: args.shard }; },
		}));
		const summaryFor = messages => {
			const fact = messages.some(m => textOf(m).includes(FACT)) ? `${FACT} ` : '';
			return `${fact}resumo sintético regional da janela compactada.`;
		};
		class Local extends LlmAdapter {
			async listModels() { return []; }
			async resolveModel(provider, id) {
				return { provider, id, name: id, inputModalities: ['text'],
					context: { contextWindow: windowOf(provider, windows) },
					defaultMaxTokens: provider === 'antigravity' ? 32_768 : EXTERNAL_MAX_TOKENS,
					reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'medium', name: 'Medium' }, { id: 'low', name: 'Low' }], defaultEffort: 'medium' } };
			}
			async *stream(options) {
				const { provider, model, purpose, maxTokens, messages } = options;
				calls.push({ provider, model, purpose, maxTokens, messages, system: options.system });
				if (purpose === 'compaction') {
					if (isExternal({ provider })) {
						state.externalCompactionCalls++;
						// Fail only after one full external region succeeded: the
						// router must discard the good prefix, not checkpoint it.
						if (mode === 'fail-second-region' && state.externalCompactionCalls > 1) {
							throw new LlmError('fixture quota exhausted', 'RATE_LIMIT');
						}
						if (mode === 'abort' && state.externalCompactionCalls === 2 && !state.abortStarted) {
							state.abortStarted = true;
							state.abortController?.abort();
							yield { type: 'block-start', index: 0, blockType: 'text' };
							await new Promise(resolve => options.signal?.addEventListener('abort', resolve, { once: true }));
							options.signal?.throwIfAborted();
							return;
						}
					}
					if (provider === 'antigravity') {
						// Same local guard as the real CLI adapter: refuse oversized
						// envelopes before anything is "sent"; never truncate.
						if (renderedBytes(messages, options.system) > MAX_AGY_PROMPT_BYTES) {
							yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'fixture CLI prompt over limit' } } };
							return;
						}
					}
					const text = summaryFor(messages);
					yield { type: 'block-start', index: 0, blockType: 'text' };
					yield { type: 'text-delta', index: 0, text };
					yield { type: 'block-end', index: 0, block: { type: 'text', text } };
					yield { type: 'finish', reason: { kind: 'stop' } };
					return;
				}
				if (state.seeding) {
					if (messages.at(-1)?.role === 'tool') {
						const text = 'Shard registrado.';
						yield { type: 'block-start', index: 0, blockType: 'text' };
						yield { type: 'text-delta', index: 0, text };
						yield { type: 'block-end', index: 0, block: { type: 'text', text } };
						yield { type: 'finish', reason: { kind: 'stop' } };
						return;
					}
					const shard = state.seedCalls++;
					const callId = `seed-call-${shard}`;
					yield { type: 'block-start', index: 0, blockType: 'text' };
					yield { type: 'text-delta', index: 0, text: 'Vou ler o shard sintético.' };
					yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Vou ler o shard sintético.' } };
					yield { type: 'block-start', index: 1, blockType: 'tool-call' };
					yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'fixture_read', arguments: JSON.stringify({ shard }) } };
					yield { type: 'finish', reason: { kind: 'tool-calls' } };
					return;
				}
				const text = 'ok';
				yield { type: 'block-start', index: 0, blockType: 'text' };
				yield { type: 'text-delta', index: 0, text };
				yield { type: 'block-end', index: 0, block: { type: 'text', text } };
				yield { type: 'finish', reason: { kind: 'stop' } };
			}
		}
		ctx.llm.registerAdapter([PRIMARY.provider, FALLBACK.provider, 'antigravity', ASTRA.provider], new Local());
		const agent = mountAgent
			? await ctx.agentLoop.create('agy-regional-fixture', { provider: 'antigravity', model: NEON })
			: null;
		return { ctx, agent, calls, warns, outcomes, state, selectionRef, windows,
			dispose: async () => { disposeRouting?.(); for (const fiber of fibers.reverse()) await fiber.dispose(); } };
	} catch (error) {
		disposeRouting?.();
		for (const fiber of fibers.reverse()) await fiber.dispose();
		throw error;
	}
}

async function seedIncidentHistory(fx) {
	const { ctx, agent, state } = fx;
	const { createUserMessage } = requireDsh('@deepseek-ai/dsh-llm');
	async function turn(text) {
		let off;
		const end = new Promise(resolve => { off = ctx.on('agent/status', ({ agent: owner, status }) => {
			if (owner === agent && status === 'idle') resolve();
		}); });
		const timer = setTimeout(() => agent.cancel({ kind: 'disposed' }), 30_000);
		try {
			agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }));
			await end;
			return agent.session.snapshotEvents(0).findLast(e => e.type === 'turn/end')?.data.reason;
		} finally { clearTimeout(timer); off(); }
	}
	state.seeding = true;
	try {
		for (let shard = 0; renderedBytes(agent.session.deriveMessages()) < TARGET_BYTES && shard < 28; shard++) {
			const reason = await turn(`Seed shard ${shard}: read the synthetic shard.`);
			assert.equal(reason?.kind, 'completed', `seed turn ${shard} failed: ${JSON.stringify(reason).slice(0, 300)}`);
		}
	} finally { state.seeding = false; }
	const messages = agent.session.deriveMessages();
	const bytes = renderedBytes(messages);
	const tokens = ctx.tokenMeter.measure(agent.session).totalTokens;
	assert.ok(bytes >= 3_000_000, `fixture must render >= 3 MB like the incident; got ${bytes}`);
	assert.ok(tokens > EXTERNAL_CEILING, `fixture span (${tokens}) must exceed one external paged ceiling (${EXTERNAL_CEILING})`);
	assert.deepEqual(fixtureProblems(messages), { orphanResults: 0, danglingCalls: 0, nonTextual: 0, byType: {} },
		'synthetic fixture must keep every tool pair balanced and textual');
	assert.equal(agent.session.snapshotEvents(0).filter(e => e.type === 'compaction/summary').length, 0,
		'seeding must not compact');
	return { turn, bytes, tokens };
}

/** Open one synthetic turn around a direct `agent/request` waterfall call:
 * real switch gates fire inside a turn, and DSH regional compaction
 * requires an open turn to enclose its markers. */
async function withOpenTurn(session, run) {
	const turn = session.snapshotEvents(0).reduce((max, e) =>
		e.type === 'turn/start' && Number.isSafeInteger(e.data?.turn) ? Math.max(max, e.data.turn) : max, 0) + 1;
	session.append('turn/start', { turn });
	try { return await run(turn); }
	finally { session.append('turn/end', { turn, reason: { kind: 'completed' } }); }
}

function assertRegionalLimits(fx, { from = 0 } = {}) {
	const dispatches = fx.calls.slice(from).filter(c => c.purpose === 'compaction');
	assert.ok(dispatches.length >= 1, 'expected at least one compaction dispatch');
	assert.ok(dispatches.length <= RECOVERY_MAX_CALLS,
		`total dispatches across all routes must stay <= ${RECOVERY_MAX_CALLS}; got ${dispatches.length}`);
	for (const call of dispatches) {
		assert.deepEqual(fixtureProblems(call.messages), { orphanResults: 0, danglingCalls: 0, nonTextual: 0, byType: {} },
			'each envelope must be balanced, without private reasoning or opaque content');
		assert.ok(!call.messages.some(m => m.source?.replayState !== undefined));
		if (!isExternal(call)) {
			assert.ok(renderedBytes(call.messages, call.system) <= MAX_AGY_PROMPT_BYTES - 4096);
			continue;
		}
		const inputTokens = call.messages.reduce((sum, m) => sum + fx.ctx.tokenMeter.estimateMessage(m), 0);
		const outputTokens = call.maxTokens ?? EXTERNAL_MAX_TOKENS;
		const ceiling = Math.floor(windowOf(call.provider, fx.windows) * 0.6);
		assert.ok(inputTokens + outputTokens <= ceiling,
			`external ${call.provider}/${call.model} input+output ${inputTokens}+${outputTokens} exceeds ${ceiling}`);
	}
	assert.ok(dispatches.some(isExternal), 'expected the external summarizers to carry the regional compaction');
	return dispatches;
}

function assertTailPreserved(session, beforeNodes, firstSeq = 0) {
	const summaries = session.snapshotEvents(firstSeq).filter(e => e.type === 'compaction/summary');
	assert.ok(summaries.length >= 1, 'expected at least one new committed checkpoint');
	// Surface ordering (not numeric seq ordering) survives older replacements.
	const replaced = new Set(summaries.flatMap(s => s.data.shadowedSeqs));
	const end = beforeNodes.findLastIndex(seq => replaced.has(seq));
	assert.ok(end >= 0, 'the operation must replace an actual span of the original surface');
	const tail = beforeNodes.slice(end + 1);
	assert.ok(tail.length > 0, 'expected a nonempty retained tail');
	assert.deepEqual(session.surface.nodes.slice(-tail.length), tail, 'verbatim tail seqs must survive in order');
}

/** DSH 0.3 compacts for a model switch in the pre-step hook, inside the open turn. */
function switchTo(ctx, agent, { provider, model }, signal) {
	const turn = agent.session.snapshotEvents(0).findLast(e => e.type === 'turn/start').data.turn;
	return ctx.waterfall('agent/pre-step', { agent, signal, turn, step: 1, messages: [], modelSelection: { provider, model } },
		async () => ({ kind: 'enter', messages: [] }));
}

if (executable) {
	test('agy regional compaction (installed DSH ASAR)', () => runDshIntegrationFile(executable, import.meta.url, 180_000));
} else {
	test('switch gate regionalizes the 3.3MB Neon span on external routes and admits Astra + next message', { skip, timeout: 180_000 }, async () => {
		const fx = await buildCtx({ selection: { scope: 'all', primary: PRIMARY, fallback: FALLBACK, useAntigravity: true } });
		try {
			const seeded = await seedIncidentHistory(fx);
			const { ctx, agent } = fx;
			const beforeNodes = [...agent.session.surface.nodes];
			const callsBefore = fx.calls.length;
			const target = { ...ASTRA, maxTokens: 8_192 };
			const decision = await withOpenTurn(agent.session, () => switchTo(ctx, agent, target, new AbortController().signal));
			assert.equal(decision.kind, 'enter', 'switch gate must admit the Astra target');
			const dispatches = assertRegionalLimits(fx, { from: callsBefore });
			assert.ok(dispatches.filter(isExternal).length >= 2,
				'the oversized span must be regionalized into multiple external dispatches');
			assertTailPreserved(agent.session, beforeNodes);
			const checkpoint = agent.session.deriveMessages().find(m => m.source?.kind === 'compact-checkpoint');
			assert.ok(checkpoint && textOf(checkpoint).includes(FACT), 'committed checkpoint must carry the planted fact');
			// NOTE: `compaction/summary` data.provider records the ORIGINAL
			// request provider (summarizer.ts), not the summarizing route.
			// The real route is proven by the runtime dispatches above and
			// by the router outcome below.
			assert.ok(fx.outcomes.length >= 1, 'router must confirm the checkpoint via onOutcome');
			const outcome = fx.outcomes.at(-1);
			assert.ok(outcome.model.provider === PRIMARY.provider || outcome.model.provider === FALLBACK.provider,
				`router outcome must name an external summarizer; got ${outcome.model?.provider}/${outcome.model?.model}`);
			// Next useful message really lands on Astra after the gate.
			agent.model.select({ ...ASTRA });
			const { turn } = seeded;
			const reason = await turn(NEXT);
			assert.equal(reason?.kind, 'completed', `next Astra turn failed: ${JSON.stringify(reason).slice(0, 300)}`);
			const astraChat = fx.calls.filter(c => c.purpose !== 'compaction' && c.provider === ASTRA.provider && c.model === ASTRA.model);
			assert.ok(astraChat.length >= 1, 'expected a chat dispatch on Astra');
			assert.ok(astraChat[0].messages.some(m => m.source?.kind === 'compact-checkpoint' && textOf(m).includes(FACT)),
				'Astra must receive the checkpoint with the fact');
			assert.ok(astraChat[0].messages.some(m => m.role === 'user' && textOf(m) === NEXT), 'Astra must receive the next request');
		} finally { await fx.dispose(); }
	});

	test('manual compactNow regionalizes the same span within the dispatch budget', { skip, timeout: 180_000 }, async () => {
		const fx = await buildCtx({ selection: { scope: 'all', primary: PRIMARY, fallback: FALLBACK, useAntigravity: true } });
		try {
			await seedIncidentHistory(fx);
			const { ctx, agent } = fx;
			const beforeNodes = [...agent.session.surface.nodes];
			const callsBefore = fx.calls.length;
			const result = await ctx.compaction.compactNow(agent, new AbortController().signal);
			assert.ok(result !== null, 'compactNow must land a checkpoint');
			assertRegionalLimits(fx, { from: callsBefore });
			assertTailPreserved(agent.session, beforeNodes);
			const checkpoint = agent.session.deriveMessages().find(m => m.source?.kind === 'compact-checkpoint');
			assert.ok(checkpoint && textOf(checkpoint).includes(FACT), 'manual checkpoint must carry the planted fact');
		} finally { await fx.dispose(); }
	});

	test('failure on the second region commits no partial checkpoint and preserves the surface', { skip, timeout: 180_000 }, async () => {
		const fx = await buildCtx({ selection: { scope: 'all', primary: PRIMARY, fallback: FALLBACK, useAntigravity: true }, mode: 'fail-second-region' });
		try {
			await seedIncidentHistory(fx);
			const { ctx, agent } = fx;
			const beforeNodes = [...agent.session.surface.nodes];
			await assert.rejects(ctx.compaction.compactNow(agent, new AbortController().signal));
			assert.ok(fx.state.externalCompactionCalls >= 2,
				'fixture must have landed one good region before the failure');
			assert.equal(agent.session.snapshotEvents(0).filter(e => e.type === 'compaction/summary').length, 0,
				'a good first region must never become a partial checkpoint');
			assert.deepEqual(agent.session.surface.nodes, beforeNodes, 'failed compaction must not rewrite the surface');
		} finally { await fx.dispose(); }
	});

	test('abort during regional compaction commits no partial checkpoint and preserves the surface', { skip, timeout: 180_000 }, async () => {
		const fx = await buildCtx({ selection: { scope: 'all', primary: PRIMARY, fallback: FALLBACK, useAntigravity: true }, mode: 'abort' });
		try {
			await seedIncidentHistory(fx);
			const { ctx, agent } = fx;
			const controller = new AbortController();
			fx.state.abortController = controller;
			const beforeNodes = [...agent.session.surface.nodes];
			await assert.rejects(ctx.compaction.compactNow(agent, controller.signal));
			assert.ok(controller.signal.aborted);
			assert.equal(agent.session.snapshotEvents(0).filter(e => e.type === 'compaction/summary').length, 0);
			assert.deepEqual(agent.session.surface.nodes, beforeNodes, 'aborted compaction must not rewrite the surface');
		} finally { await fx.dispose(); }
	});

	test('opt-out (useAntigravity:false) sends nothing to the external summarizers and blocks the switch', { skip, timeout: 180_000 }, async () => {
		const fx = await buildCtx({ selection: { scope: 'all', primary: PRIMARY, fallback: FALLBACK, useAntigravity: false } });
		try {
			await seedIncidentHistory(fx);
			const { ctx, agent } = fx;
			const beforeNodes = [...agent.session.surface.nodes];
			const target = { ...ASTRA, maxTokens: 8_192 };
			await assert.rejects(
				withOpenTurn(agent.session, () => switchTo(ctx, agent, target, new AbortController().signal)),
				error => error?.code === 'MODEL_SWITCH_COMPACTION_FAILED');
			assert.equal(fx.calls.filter(c => c.purpose === 'compaction' && isExternal(c)).length, 0,
				'opt-out must never dispatch to an external summarizer');
			assert.equal(agent.session.snapshotEvents(0).filter(e => e.type === 'compaction/summary').length, 0);
			assert.deepEqual(agent.session.surface.nodes, beforeNodes);
		} finally { await fx.dispose(); }
	});

	test('early byte pressure compacts old history before the next Neon chat, below token pressure', { skip, timeout: 180_000 }, async () => {
		const fx = await buildCtx({ selection: { scope: 'all', primary: PRIMARY, useAntigravity: true } });
		try {
			const { ctx, agent } = fx;
			const { turn, tokens } = await seedIncidentHistory(fx);
			assert.ok(tokens < EXTERNAL_WINDOW * 0.99, 'this must be the byte trigger, not a token overflow');
			const notices = [];
			ctx.reflect.provide('spigCompactionBudget', { forPrevention: () => ({
				thresholdBytes: RECOVERY_PRESSURE_BYTES, selectionKey: 'fixture', report: (...args) => notices.push(args),
			}) });
			installPressure(ctx, { compaction: { thresholdRatio: 0.99, retainRatio: 0.16 } });
			const from = fx.calls.length;
			const reason = await turn(NEXT);
			assert.equal(reason?.kind, 'completed');
			assert.deepEqual(notices.map(n => n[1]), ['pressure']);
			assert.ok(notices[0][2] >= RECOVERY_PRESSURE_BYTES);
			const dispatches = assertRegionalLimits(fx, { from });
			assert.ok(dispatches.every(c => c.messages.every(m => !textOf(m).includes(NEXT))));
			const chat = fx.calls.at(-1);
			assert.equal(chat.model, NEON);
			assert.ok(chat.messages.some(m => textOf(m) === NEXT));
			assert.ok(chat.messages.some(m => m.source?.kind === 'compact-checkpoint' && textOf(m).includes(FACT)));
		} finally { await fx.dispose(); }
	});

	test('small windows: refuse indivisible pairs over budget before billing; 200k reserve succeeds', { skip, timeout: 180_000 }, async () => {
		const selection = { scope: 'all', primary: PRIMARY, useAntigravity: true };
		const fx = await buildCtx({ selection, windows: { [PRIMARY.provider]: 128_000, [FALLBACK.provider]: 200_000 } });
		try {
			await seedIncidentHistory(fx);
			const { agent, ctx } = fx;
			const before = [...agent.session.surface.nodes];
			await assert.rejects(ctx.compaction.compactNow(agent, new AbortController().signal));
			assert.equal(fx.calls.filter(c => c.purpose === 'compaction').length, 0);
			assert.deepEqual(agent.session.surface.nodes, before);
			fx.selectionRef.current = { ...selection, fallback: FALLBACK };
			await ctx.compaction.compactNow(agent, new AbortController().signal);
			const dispatches = assertRegionalLimits(fx);
			assert.ok(dispatches.every(c => c.provider === FALLBACK.provider));
			assertTailPreserved(agent.session, before);
		} finally { await fx.dispose(); }
	});

	const replayPath = process.env.AGY_REPLAY_LOG;
	// Registered only when explicitly requested: strict runs without the
	// env var must not count a skip.
	if (replayPath) for (const window of [128_000, 200_000, EXTERNAL_WINDOW]) test(`private in-memory replay with a ${window} token summarizer`, {
		skip, timeout: 180_000,
	}, async () => {
		const raw = await readFile(replayPath);
		let text;
		if (replayPath.endsWith('.zstd')) {
			// DSH session logs are append-only frame sequences: walk frames
			// with the consumed-byte counter instead of one-shot decoding.
			const parts = [];
			for (let offset = 0; offset < raw.length;) {
				const { buffer, engine } = zstdDecompressSync(raw.subarray(offset), { info: true });
				assert.ok(engine.bytesWritten > 0, 'invalid zstd frame in replay log');
				offset += engine.bytesWritten;
				parts.push(buffer);
			}
			text = Buffer.concat(parts).toString('utf8');
		} else text = raw.toString('utf8');
		const events = text.split('\n').filter(Boolean).map(line => JSON.parse(line));
		assert.ok(events.length > 1, 'replay log parsed to too few events');
		const fx = await buildCtx({ selection: { scope: 'all', primary: PRIMARY, fallback: FALLBACK, useAntigravity: true },
			windows: { [PRIMARY.provider]: window, [FALLBACK.provider]: window }, mountAgent: false });
		try {
			const { Session } = requireDsh('@deepseek-ai/dsh-session');
			const session = Session.create('agy-regional-replay', events.slice(1));
			// The replayed log is closed (every turn ended). Regional
			// compaction runs inside an open turn, so open a fresh one for
			// the simulation before measuring or dispatching anything.
			const lastTurn = events.reduce((max, e) =>
				e.type === 'turn/start' && Number.isSafeInteger(e.data?.turn) ? Math.max(max, e.data.turn) : max, -1);
			session.append('turn/start', { turn: lastTurn + 1 });
			const messages = session.deriveMessages();
			const problems = fixtureProblems(messages);
			assert.equal(problems.orphanResults, 0,
				`replay has tool results without calls (counts only): ${JSON.stringify(problems)}`);
			assert.equal(problems.danglingCalls, 0,
				`replay has tool calls without results (counts only): ${JSON.stringify(problems)}`);
			// Private reasoning blocks are expected in real histories and are
			// stripped by the router before dispatch; anything else textual-
			// opaque (image/file/attachment records) fails closed here.
			const unexpected = Object.entries(problems.byType)
				.filter(([key]) => !/:(reasoning|thinking|redacted_thinking)$/u.test(key));
			assert.deepEqual(unexpected, [],
				`replay non-textual blocks beyond private reasoning (counts only): ${JSON.stringify(problems.byType)}`);
			const bytes = renderedBytes(messages);
			const tokens = fx.ctx.tokenMeter.measure(session).totalTokens;
			assert.ok(bytes >= 3_000_000, `replay must render >= 3 MB like the incident; got ${bytes}`);
			assert.ok(tokens > EXTERNAL_CEILING, `replay span (${tokens}) must exceed one external ceiling (${EXTERNAL_CEILING})`);
			const firstSeq = session.seq;
			const agent = { session, options: { provider: 'antigravity', model: NEON } };
			const beforeNodes = [...session.surface.nodes];
			const target = { ...ASTRA, maxTokens: 8_192 };
			const config = await fx.switchTo(ctx, agent, target, new AbortController().signal);
			assert.equal(config.model, ASTRA.model, 'replay switch gate must admit Astra');
			assert.equal(config.provider, ASTRA.provider);
			assertRegionalLimits(fx);
			assertTailPreserved(session, beforeNodes, firstSeq);
			assert.ok(fx.ctx.tokenMeter.measure(session).totalTokens < tokens);
			// No onOutcome assertion here: a standalone Session.create is not
			// wired to this ctx's `session/event` bus, so router outcome
			// confirmation cannot fire. The external route is proven by the
			// runtime dispatches asserted above.
		} finally { await fx.dispose(); }
	});
}
