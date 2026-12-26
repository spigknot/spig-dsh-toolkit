/** Installed DSH agent loop and compactor; only the model adapter is synthetic. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createAgy } from '../components/subscriptions/lib/antigravity-cli-local.js';
import { createCliAdapter } from '../components/subscriptions/lib/antigravity-cli-adapter.js';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { installCompactionRouting, RECOVERY_AGY_MODEL, RECOVERY_AGY_EFFORT } from '../src/components/compaction-selector/routing.js';

const packages = ['llm', 'agent', 'tools', 'system-prompt', 'session-projection', 'session-store', 'session-data-persisted', 'token-meter',
	'tool-registry-native', 'agent-loop', 'compaction-basic'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...packages.map(n => `@deepseek-ai/dsh-${n}`)]);
const FACT = 'FACT=blue.';
const CURRENT = 'Next: report the saved fact.';
const configuredCap = 8192;
const textOf = message => Array.isArray(message.content)
	? message.content.map(block => block.type === 'text' ? block.text : '').join('') : message.content;

/** Exercise the real CLI renderer and NDJSON channel; no profile or child process. */
function offlineCli(sent) {
	const agy = createAgy({ spawn() {
		const child = new EventEmitter();
		child.stdin = new PassThrough();
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.kill = () => {};
		let ndjson = '';
		child.stdin.on('data', chunk => { ndjson += chunk; });
		child.stdin.on('end', () => {
			const text = JSON.parse(ndjson).message.content[0].text;
			sent.push(text);
			const result = { status: 'SUCCESS', response: text.includes(FACT) ? FACT : 'missing' };
			child.stdout.end(`${JSON.stringify({ event: 'result', result })}\n`);
			child.emit('close', 0);
		});
		return child;
	} });
	return createCliAdapter({ list: async () => [{ id: 'summary', name: 'summary' },
		{ id: 'gemini-4-neon', name: 'Neon' },
		{ id: 'gemini-4-hydrogen', name: 'Hydrogen' },
		{ id: 'gemini-4-hydrogen-medium', name: 'Hydrogen (Medium)' }], run: agy.run });
}

/** Same unbounded summary in both arms; the honoring adapter plans a complete answer within maxTokens. */
async function trial({ routing = true, redirect = false, selection: explicit, behavior = 'honor', words = 4000, wire = false, failModels = [], fallbackShort = false, stockShort = false, outcomes = null } = {}) {
	const dsh = name => requireDsh(`@deepseek-ai/dsh-${name}`);
	const { Context } = requireDsh('@deepseek-ai/cordis');
	const { LlmAdapter, LlmError, createUserMessage } = dsh('llm');
	const ctx = new Context();
	const fibers = [], calls = [], sent = [];
	let disposeRouting;
	try {
		for (const name of packages) {
			const plugin = dsh(name);
			const fiber = ctx.plugin(plugin.default ?? plugin, name === 'compaction-basic'
				? { headroomTokens: 128, retainTokens: 0, maxTokens: wire ? 512 : configuredCap } : undefined);
			fibers.push(fiber);
			await fiber;
		}
		const selection = explicit ?? (redirect === true
			? { scope: 'all', primary: { provider: wire ? 'antigravity' : 'fixture', model: 'summary' }, ...(wire ? { useAntigravity: true } : {}) }
			: (redirect || undefined));
		if (routing) disposeRouting = installCompactionRouting(ctx, { store: { get: () => selection },
			...(outcomes === null ? {} : { onOutcome: (outcome) => outcomes.push(outcome) }) });
		const cli = wire && offlineCli(sent);
		class Local extends LlmAdapter {
			async listModels() { return []; }
			async resolveModel(provider, id) {
				return { provider, id, name: id, inputModalities: ['text'],
					context: { contextWindow: id === 'A' ? 100_000 : 4096 }, defaultMaxTokens: id === 'summary' || id === 'fb-summary' ? configuredCap : 128 };
			}
			async *stream(options) {
				const { model, purpose, maxTokens, messages } = options;
				calls.push({ model, purpose, maxTokens, messages });
				if (wire && options.provider === 'antigravity') {
					yield* cli.stream(options);
					return;
				}
				let text = 'ok';
				if (purpose === 'compaction') {
					assert.ok(messages.some(message => textOf(message)?.includes(FACT)), 'the selected region must contain the fact');
					if (failModels.includes(model)) throw new LlmError(`fixture ${model} quota exhausted`, 'RATE_LIMIT');
					if (behavior === 'quota') throw new LlmError('fixture quota exhausted', 'RATE_LIMIT');
					if (stockShort || (fallbackShort && model === 'fb-summary')) {
						text = `${FACT} short`;
					} else {
					// One synthetic output token = four ASCII characters. Left unbounded,
					// the 4k case narrowly fails strict convergence after DSH frames it.
					// stockShort forces a tiny summary so the session default converges.
					const filler = Math.floor(words * 3133 / 4000);
						const room = Math.max(0, Math.floor((4 * maxTokens - FACT.length) / 5));
						text = FACT + ' echo'.repeat(behavior === 'ignore' ? filler : Math.min(filler, room));
					}
				}
				yield { type: 'block-start', index: 0, blockType: 'text' };
				yield { type: 'text-delta', index: 0, text };
				yield { type: 'block-end', index: 0, block: { type: 'text', text } };
				yield { type: 'finish', reason: { kind: purpose === 'compaction' && behavior === 'truncated' ? 'max-tokens' : 'stop' } };
			}
		}
		ctx.llm.registerAdapter(wire ? ['fixture', 'antigravity'] : ['fixture'], new Local());
		const agent = await ctx.agentLoop.create('switch-fixture', { provider: 'fixture', model: 'A' });
		async function turn(text) {
			let stop;
			const end = new Promise(resolve => { stop = ctx.on('agent/status', ({ agent: owner, status }) => {
				if (owner === agent && status === 'idle') resolve();
			}); });
			const timer = setTimeout(() => agent.cancel({ kind: 'disposed' }), 10_000);
			try {
				const content = [{ type: 'text', text }];
				if (wire && text.startsWith(FACT)) content.push({ type: 'file', attachment: { attachmentId: 'fixture-file', name: 'fixture-map.txt', bytes: 42 } });
				agent.followup(createUserMessage({ source: { kind: 'user' }, content }));
				await end;
				return agent.session.snapshotEvents(0).findLast(e => e.type === 'turn/end').data.reason;
			} finally { clearTimeout(timer); stop(); }
		}
		assert.equal((await turn(FACT + ' old'.repeat(words))).kind, 'completed');
		const prices = new Map(ctx.tokenMeter.measure(agent.session).nodes.map(n => [n.seq, n.tokens]));
		agent.model.select({ provider: 'fixture', model: 'B' });
		const reason = await turn(CURRENT);
		const summaries = agent.session.snapshotEvents(0).filter(e => e.type === 'compaction/summary');
		const auxiliary = calls.filter(c => c.purpose === 'compaction');
		if (outcomes === null) {
			assert.equal(auxiliary.length, 1, `unexpected summary calls: ${auxiliary.length}`);
			assert.equal(auxiliary[0].model, selection === undefined ? 'A' : selection.primary.model);
		}
		return { reason, summaries, prices, cap: auxiliary[0].maxTokens, calls, sent, outcomes,
			target: calls.filter(c => c.model === 'B'), committed: agent.session.requestHeader().config.model };
	} finally {
		disposeRouting?.();
		for (const fiber of fibers.reverse()) await fiber.dispose();
	}
}

/** Closest offline integration for the NEW recovery chain (test-only helper).
 * agy hydrogen → Neon switch (both `antigravity` via the real CLI renderer +
 * NDJSON channel, fake upstream via `offlineCli`) with opt-in
 * `useAntigravity: true`: primary + fallback (fixture) refuse with RATE_LIMIT,
 * so the switch compaction falls through to the session's own hydrogen wire,
 * which produces the checkpoint delivered to Neon. The chat model must land on
 * the explicit target (Neon, never a summarizer) and the next request must be
 * admitted.
 * NOTE: the recovery chain (`runRecoveryChain`: primary → fallback →
 * antigravity/gemini-4-hydrogen medium → session, fragmented via the sibling
 * planner) is live in routing.js behind the opt-in branch
 * (`options.provider === 'antigravity' && useAntigravity === true`), which this
 * switch takes. The planner only pages text/tool-call transcripts and fails
 * closed on opaque blocks, so this helper sends no file attachment. */
/** 4 000 words ≈ 16 KB: fits the CLI one-call reserve (180 000 B minus margin),
 * so hydrogen wins in a single call. Fragmented hydrogen on the CLI wire is
 * NOT reachable here by design: any span past the ~176 KB reserve could never
 * arrive through CLI chats (each capped at 180 000 B by the real renderer
 * guard), so block paging on this wire is covered at unit level
 * (compaction-recovery-plan / compaction-chunks) instead. */
async function trialAgyNeonSession({ words = 4000, failModels = ['summary', 'fb-summary'] } = {}) {
	const dsh = name => requireDsh(`@deepseek-ai/dsh-${name}`);
	const { Context } = requireDsh('@deepseek-ai/cordis');
	const { LlmAdapter, LlmError, createUserMessage } = dsh('llm');
	const NEON = 'gemini-4-neon';
	const HYDROGEN = 'gemini-4-hydrogen';
	const FOLLOWUP = 'Follow-up: repeat the saved fact.';
	const ctx = new Context();
	const fibers = [], calls = [], sent = [];
	const outcomes = [], warns = [];
	let disposeRouting;
	try {
		for (const name of packages) {
			const plugin = dsh(name);
			const fiber = ctx.plugin(plugin.default ?? plugin, name === 'compaction-basic'
				? { headroomTokens: 128, retainTokens: 0, maxTokens: 512 } : undefined);
			fibers.push(fiber);
			await fiber;
		}
		const selection = { scope: 'all',
			primary: { provider: 'fixture', model: 'summary' },
			fallback: { provider: 'fixture', model: 'fb-summary' },
			useAntigravity: true };
		disposeRouting = installCompactionRouting(ctx, { store: { get: () => selection },
			onWarn: (warning) => warns.push(String(warning)),
			onOutcome: (outcome) => outcomes.push(outcome) });
		const cli = offlineCli(sent);
		class Local extends LlmAdapter {
			async listModels() { return []; }
			async resolveModel(provider, id) {
				if (provider === 'antigravity' && (id === NEON || id === HYDROGEN)) {
					return { provider, id, name: id, inputModalities: ['text'],
						...(id === HYDROGEN ? { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } } : {}),
						context: { contextWindow: id === HYDROGEN ? 100_000 : 4096 }, defaultMaxTokens: 512 };
				}
				return { provider, id, name: id, inputModalities: ['text'],
					context: { contextWindow: id === 'A' ? 100_000 : 4096 }, defaultMaxTokens: id === 'summary' || id === 'fb-summary' ? configuredCap : 128 };
			}
			async *stream(options) {
				const { model, purpose, maxTokens, messages } = options;
				calls.push({ model, purpose, maxTokens, messages });
				if (options.provider === 'antigravity') {
					yield* cli.stream(options);
					return;
				}
				let text = 'ok';
				if (purpose === 'compaction') {
					assert.ok(messages.some(message => textOf(message)?.includes(FACT)), 'the selected region must contain the fact');
					if (failModels.includes(model)) throw new LlmError(`fixture ${model} quota exhausted`, 'RATE_LIMIT');
					text = `${FACT} short`;
				}
				yield { type: 'block-start', index: 0, blockType: 'text' };
				yield { type: 'text-delta', index: 0, text };
				yield { type: 'block-end', index: 0, block: { type: 'text', text } };
				yield { type: 'finish', reason: { kind: 'stop' } };
			}
		}
		ctx.llm.registerAdapter(['fixture', 'antigravity'], new Local());
		const agent = await ctx.agentLoop.create('agy-neon-fixture', { provider: 'antigravity', model: HYDROGEN });
		async function turn(text) {
			let stop;
			const end = new Promise(resolve => { stop = ctx.on('agent/status', ({ agent: owner, status }) => {
				if (owner === agent && status === 'idle') resolve();
			}); });
			const timer = setTimeout(() => agent.cancel({ kind: 'disposed' }), 10_000);
			try {
				// No file attachment here: the recovery planner only pages
				// text/tool-call transcripts and fails closed (unplannable) on
				// opaque blocks; file projection on the CLI wire is already
				// covered by the 'projected file' switch test above.
				const content = [{ type: 'text', text }];
				agent.followup(createUserMessage({ source: { kind: 'user' }, content }));
				await end;
				return agent.session.snapshotEvents(0).findLast(e => e.type === 'turn/end').data.reason;
			} finally { clearTimeout(timer); stop(); }
		}
		const seedReason = await turn(FACT + ' old'.repeat(words));
		assert.equal(seedReason.kind, 'completed', `seed turn failed: ${seedReason.error?.message ?? JSON.stringify(seedReason).slice(0, 300)}`);
		agent.model.select({ provider: 'antigravity', model: NEON });
		const reason = await turn(CURRENT);
		const reason3 = await turn(FOLLOWUP);
		const summaries = agent.session.snapshotEvents(0).filter(e => e.type === 'compaction/summary');
		const auxiliary = calls.filter(c => c.purpose === 'compaction');
		return { seedReason, reason, reason3, summaries, calls, sent, outcomes, warns, auxiliary,
			committed: agent.session.requestHeader().config.model,
			target: calls.filter(c => c.model === NEON),
			sourceModel: HYDROGEN, sessionModel: NEON, followup: FOLLOWUP };
	} finally {
		disposeRouting?.();
		for (const fiber of fibers.reverse()) await fiber.dispose();
	}
}

function assertBlocked(r, cause) {
	assert.equal(r.reason.kind, 'error');
	assert.equal(r.reason.error.code, 'MODEL_SWITCH_COMPACTION_FAILED');
	assert.match(r.reason.error.message, cause);
	assert.equal(r.committed, 'A');
	assert.equal(r.summaries.length, 0);
	assert.equal(r.target.length, 0);
	assert.equal(r.calls.length, 2, 'seed request and one failing auxiliary call only');
}

if (executable) {
	test('model switch compaction (installed DSH ASAR)', () => runDshIntegrationFile(executable, import.meta.url, 60_000));
} else {
	test('stock DSH rejects a non-shrinking checkpoint during the switch', { skip }, async () => {
		const r = await trial({ routing: false });
		assert.equal(r.cap, configuredCap);
		assertBlocked(r, /summary is not smaller than the shadowed content/u);
	});
	test('routing without a redirect budgets for the selected span and delivers fact and pending request to B', { skip }, async () => {
		let previousCap = 0;
		for (const words of [4000, 6000]) {
			const r = await trial({ words });
			assert.equal(r.reason.kind, 'completed', `maxTokens=${r.cap}; ${r.reason.error?.message}`);
			assert.equal(r.committed, 'B');
			assert.equal(r.summaries.length, 1);
			const span = r.summaries[0].data.shadowedSeqs.reduce((n, seq) => n + r.prices.get(seq), 0);
			assert.ok(Number.isSafeInteger(r.cap) && previousCap < r.cap && r.cap < span,
				`cap=${r.cap}, previousCap=${previousCap}, selected span=${span}`);
			previousCap = r.cap;
			assert.equal(r.target.length, 1);
			const messages = r.target[0].messages;
			assert.ok(messages.some(m => m.source?.kind === 'compact-checkpoint' && textOf(m).includes(FACT)), 'fact missing from the checkpoint delivered to B');
			assert.ok(messages.some(m => m.role === 'user' && textOf(m) === CURRENT), 'pending request missing from the wire to B');
		}
	});
	test('an explicit summarizer gets the span budget without another adapter call', { skip }, async () => {
		const r = await trial({ redirect: true });
		assert.equal(r.reason.kind, 'completed');
		assert.ok(r.cap < configuredCap);
		assert.deepEqual(r.calls.map(c => c.model), ['A', 'summary', 'B']);
		assert.ok(r.target[0].messages.some(m => m.source?.kind === 'compact-checkpoint' && textOf(m).includes(FACT)));
	});
	test('projected file and effective lower cap reach the final Antigravity CLI switch summary exactly once', { skip }, async () => {
		const r = await trial({ redirect: true, wire: true });
		assert.equal(r.reason.kind, 'completed', r.reason.error?.message);
		assert.equal(r.cap, 512);
		assert.equal(r.sent.length, 1, 'one provider invocation, including after file projection');
		assert.ok(r.sent[0].includes('fixture-map.txt'), 'projected file reference missing');
		assert.equal(r.sent[0].split('Keep the checkpoint under 409 output tokens').length, 2);
		assert.ok(r.sent[0].includes(FACT));
		assert.deepEqual(r.calls.map(c => c.model), ['A', 'summary', 'B']);
		assert.ok(r.target[0].messages.some(m => m.source?.kind === 'compact-checkpoint' && textOf(m).includes(FACT)));
		assert.ok(r.target[0].messages.some(m => m.role === 'user' && textOf(m) === CURRENT));
	});
	test('summarizer quota is terminal without another summary or a B call', { skip }, async () => {
		assertBlocked(await trial({ behavior: 'quota' }), /compaction summary attempt failed \(finish-error\)/u);
	});
	test('a checkpoint truncated at the cap is not committed or retried', { skip }, async () => {
		assertBlocked(await trial({ behavior: 'truncated' }), /compaction summary attempt failed \(finish-max-tokens\)/u);
	});
	test('a model ignoring the requested cap cannot bypass the DSH shrink guard', { skip }, async () => {
		const r = await trial({ behavior: 'ignore' });
		assertBlocked(r, /summary is not smaller than the shadowed content/u);
		assert.ok(r.cap > 0 && r.cap < configuredCap, `expected a reduced cap on the wire; got ${r.cap}`);
	});
	test('primary quota falls back to the second summarizer and completes the switch', { skip }, async () => {
		const outcomes = [];
		const r = await trial({
			selection: { scope: 'all', primary: { provider: 'fixture', model: 'summary' }, fallback: { provider: 'fixture', model: 'fb-summary' } },
			failModels: ['summary'], fallbackShort: true, outcomes,
		});
		assert.equal(r.reason.kind, 'completed', JSON.stringify(r.reason).slice(0, 400));
		assert.equal(r.committed, 'B');
		assert.equal(r.summaries.length, 1);
		assert.deepEqual(r.calls.map(c => c.model), ['A', 'summary', 'fb-summary', 'B']);
		assert.deepEqual(outcomes.map(o => [o.outcome, o.reasonCode]), [['fallback', 'ok']]);
		assert.equal(outcomes[0].model.model, 'fb-summary');
		// The answer on B comes from the fallback checkpoint, not from the refused primary attempt.
		assert.equal(r.target.length, 1);
		assert.ok(r.target[0].messages.some(m => m.source?.kind === 'compact-checkpoint' && textOf(m).includes(FACT)), 'fact missing from the fallback checkpoint delivered to B');
		assert.ok(r.target[0].messages.some(m => m.role === 'user' && textOf(m) === CURRENT), 'pending request missing from the wire to B');
	});
	test('primary and fallback failures fall through to the session model and still complete', { skip }, async () => {
		const outcomes = [];
		const r = await trial({
			selection: { scope: 'all', primary: { provider: 'fixture', model: 'summary' }, fallback: { provider: 'fixture', model: 'fb-summary' } },
			failModels: ['summary', 'fb-summary'], stockShort: true, outcomes,
		});
		assert.equal(r.reason.kind, 'completed', JSON.stringify(r.reason).slice(0, 400));
		assert.equal(r.committed, 'B');
		assert.equal(r.summaries.length, 1, 'the session default summary must be the committed checkpoint');
		// Both selected summarizers refused; the last resort is the session's
		// own model, whose short summary converges and carries the switch.
		assert.deepEqual(r.calls.map(c => c.model), ['A', 'summary', 'fb-summary', 'A', 'B']);
		assert.deepEqual(outcomes.map(o => [o.outcome, o.reasonCode]), [['session', 'fallback-failed']]);
		assert.equal(r.target.length, 1);
		assert.ok(r.target[0].messages.some(m => m.source?.kind === 'compact-checkpoint' && textOf(m).includes(FACT)), 'fact missing from the session checkpoint delivered to B');
		assert.ok(r.target[0].messages.some(m => m.role === 'user' && textOf(m) === CURRENT), 'pending request missing from the wire to B');
	});
	test('agy hydrogen->Neon switch: primary+fallback fail, hydrogen checkpoints; next request admitted, chat lands on Neon', { skip }, async () => {
		// Contract sync with the NEW recovery chain (live in routing.js: the
		// opt-in Antigravity branch replaces the normal loop; the session last
		// resort is only reached when hydrogen is unsupported or over budget).
		assert.equal(RECOVERY_AGY_MODEL, 'gemini-4-hydrogen');
		assert.equal(RECOVERY_AGY_EFFORT, 'medium');
		const r = await trialAgyNeonSession();
		assert.equal(r.reason.kind, 'completed', `CURRENT not admitted: ${JSON.stringify(r.reason).slice(0, 400)} warns=${JSON.stringify(r.warns).slice(0, 1500)}`);
		assert.equal(r.reason3.kind, 'completed', `follow-up not admitted: ${JSON.stringify(r.reason3).slice(0, 400)}`);
		assert.equal(r.summaries.length, 1, 'one committed checkpoint from the hydrogen recovery wire');
		// primary + fallback cannot carry the span single-only (skipped with
		// zero billing); hydrogen fits it in one call (real CLI renderer,
		// fake upstream) and wins.
		assert.deepEqual(r.auxiliary.map(c => c.model), [r.sourceModel]);
		assert.deepEqual(r.outcomes.map(o => [o.outcome, o.reasonCode]), [['fallback', 'ok']]);
		assert.equal(r.outcomes[0].failedAttempts, 2);
		assert.deepEqual(r.outcomes[0].model, { provider: 'antigravity', model: r.sourceModel, effort: 'medium' });
		assert.deepEqual(r.outcomes[0].recovery.routes.map(route => `${route.provider}/${route.model}`),
			['fixture/summary', 'fixture/fb-summary', `antigravity/${r.sourceModel}`]);
		assert.deepEqual([r.outcomes[0].recovery.blocks, r.outcomes[0].recovery.calls], [1, 1]);
		// The checkpoint carries the fact and the pending request rides it to Neon.
		assert.ok(r.target.length >= 2, `expected CURRENT + follow-up on Neon; got ${r.target.length}`);
		assert.ok(r.target[0].messages.some(m => m.source?.kind === 'compact-checkpoint' && textOf(m).includes(FACT)), 'fact missing from the hydrogen checkpoint delivered to Neon');
		assert.ok(r.target[0].messages.some(m => m.role === 'user' && textOf(m) === CURRENT), 'pending request missing from the wire to Neon');
		assert.ok(r.target.some(c => c.messages.some(m => m.role === 'user' && textOf(m) === r.followup)), 'follow-up missing after the checkpoint');
		// Chat model lands on the explicit target, never on a summarizer.
		assert.equal(r.committed, r.sessionModel);
		for (const c of r.calls.filter(c => c.purpose !== 'compaction')) assert.ok(c.model === r.sourceModel || c.model === r.sessionModel, `chat call on unexpected model ${c.model}`);
		assert.ok(!r.calls.some(c => c.purpose !== 'compaction' && (c.model === 'summary' || c.model === 'fb-summary')), 'chat flipped to a summarizer');
		// Real CLI wire exercised (seed + block calls + 2 chats on Neon).
		assert.ok(r.sent.length >= 3, `expected CLI wire invocations; got ${r.sent.length}`);
		assert.ok(r.sent.some(text => text.includes(FACT)), 'CLI wire never carried the fact');
	});
}
