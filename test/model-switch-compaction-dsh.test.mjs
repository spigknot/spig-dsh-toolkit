/** Installed DSH agent loop and compactor; only the model adapter is synthetic. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createAgy } from '../components/subscriptions/lib/antigravity-cli-local.js';
import { createCliAdapter } from '../components/subscriptions/lib/antigravity-cli-adapter.js';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { installCompactionRouting } from '../src/components/general-configs/compaction-model.js';

const packages = ['llm', 'agent', 'tools', 'system-prompt', 'session-projection', 'session', 'token-meter',
	'tool-executor-native', 'agent-loop', 'compaction-basic'];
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
	return createCliAdapter({ list: async () => [{ id: 'summary', name: 'summary' }], run: agy.run });
}

/** Same unbounded summary in both arms; the honoring adapter plans a complete answer within maxTokens. */
async function trial({ routing = true, redirect = false, behavior = 'honor', words = 4000, wire = false } = {}) {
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
		if (routing) disposeRouting = installCompactionRouting(ctx, { store: { get: () => redirect ? { scope: 'all', provider: wire ? 'antigravity' : 'fixture', model: 'summary' } : undefined } });
		const cli = wire && offlineCli(sent);
		class Local extends LlmAdapter {
			async listModels() { return []; }
			async resolveModel(provider, id) {
				return { provider, id, name: id, inputModalities: ['text'],
					context: { contextWindow: id === 'A' ? 100_000 : 4096 }, defaultMaxTokens: id === 'summary' ? configuredCap : 128 };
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
					if (behavior === 'quota') throw new LlmError('fixture quota exhausted', 'RATE_LIMIT');
					// One synthetic output token = four ASCII characters. Left unbounded,
					// the 4k case narrowly fails strict convergence after DSH frames it.
					const filler = Math.floor(words * 3133 / 4000);
					const room = Math.max(0, Math.floor((4 * maxTokens - FACT.length) / 5));
					text = FACT + ' echo'.repeat(behavior === 'ignore' ? filler : Math.min(filler, room));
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
		assert.equal(auxiliary.length, 1, `unexpected summary calls: ${auxiliary.length}`);
		assert.equal(auxiliary[0].model, redirect ? 'summary' : 'A');
		return { reason, summaries, prices, cap: auxiliary[0].maxTokens, calls, sent,
			target: calls.filter(c => c.model === 'B'), committed: agent.session.requestHeader().config.model };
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
		assertBlocked(await trial({ behavior: 'quota' }), /fixture quota exhausted/u);
	});
	test('a checkpoint truncated at the cap is not committed or retried', { skip }, async () => {
		assertBlocked(await trial({ behavior: 'truncated' }), /truncated at the token cap/u);
	});
	test('a model ignoring the requested cap cannot bypass the DSH shrink guard', { skip }, async () => {
		const r = await trial({ behavior: 'ignore' });
		assertBlocked(r, /summary is not smaller than the shadowed content/u);
		assert.ok(r.cap > 0 && r.cap < configuredCap, `expected a reduced cap on the wire; got ${r.cap}`);
	});
}
