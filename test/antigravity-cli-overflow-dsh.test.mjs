/**
 * End-to-end overflow recovery through the installed DSH runtime: real agent
 * loop, session, token meter and compaction-basic, with a fake `agy` that
 * behaves like 1.5.16 (only the first 192,000 bytes of a message are visible).
 *
 * No Google quota is used. On a packaged (ASAR) DSH the file re-runs itself
 * under the DSH executable, which can read the archive.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { createCliAdapter } from '../components/subscriptions/lib/antigravity-cli-adapter.js';
import { createAgy, MAX_AGY_PROMPT_BYTES } from '../components/subscriptions/lib/antigravity-cli-local.js';
import { installAgyOverflowRecovery } from '../components/subscriptions/lib/antigravity-cli-recovery.js';
import { CompactionSelectorStore } from '../src/components/compaction-selector/store.js';
import { installCompactionRouting, summaryChunkBudget } from '../src/components/compaction-selector/routing.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const packages = [
	'llm', 'agent', 'agent-loop', 'tools', 'system-prompt', 'session-projection',
	'session-store', 'session-data-persisted', 'token-meter', 'tool-registry-native', 'compaction-basic'
];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...packages.map(name => `@deepseek-ai/dsh-${name}`)]);
const AGY_VISIBLE_BYTES = 192_000;

const scenarios = [
	['a long history is compacted through the CLI itself and the current request is answered', false],
	['runtime context admitted after the request does not get the request compacted', true],
	['a quota error while summarizing ends the turn with the real cause', false, 'quota'],
	['an oversized active tool batch is refused without a summary or second CLI turn', true, 'tools'],
	['a chosen compaction model summarizes the history instead of the CLI, in one round', true, 'routed'],
	['a failing primary falls back to the second summarizer and the session continues', true, 'routed-fallback']
];

if (executable) {
	test('DSH overflow recovery (re-run under the DSH runtime)', () => {
		runDshIntegrationFile(executable, import.meta.url, 60_000);
	});
} else {
	for (const [scenario, trailingContext, mode] of scenarios) {
		test(scenario, { skip, timeout: 30_000 }, async (t) => {
			const dsh = (name) => requireDsh(`@deepseek-ai/dsh-${name}`);
			const { Context } = requireDsh('@deepseek-ai/cordis');
			const { LlmAdapter, LlmError, createUserMessage } = dsh('llm');
			const ctx = new Context();
			const fibers = [];
			t.after(async () => {
				for (const fiber of fibers.reverse()) await fiber.dispose();
			});
			const mount = async (name, config) => {
				const plugin = dsh(name);
				const fiber = ctx.plugin(plugin.default ?? plugin, config);
				fibers.push(fiber);
				await fiber;
			};
			for (const service of packages.filter((name) => !['agent-loop', 'compaction-basic'].includes(name))) await mount(service);
			await mount('agent-loop');
			// Stock defaults: no separate summarizer, so summaries go through the CLI route too.
			await mount('compaction-basic');

			const model = 'gemini-4-hydrogen-low';
			const toolResults = [];
			if (mode === 'tools') {
				const { defineTool } = dsh('tools');
				for (const name of ['fixture_first', 'fixture_second']) ctx.tools.register(defineTool({
					name, description: 'Return synthetic data.', parameters: {},
					output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
					async execute() { toolResults.push(name); return name + '界'.repeat(32_000); }
				}));
			}
			const sent = [];
			const summaries = [];
			let quotaExhausted = mode === 'quota';
			const failures = [];
			const warnings = [];
			const facts = ['FACT=cobalt-river-7729', 'FACT=amber-gate-4410'];
			const current = 'CURRENT=ivory-kite-1349';
			const afterReset = 'CURRENT=quota-reset-2718';
			const factsIn = (text) => [...new Set(text.match(/FACT=[a-z0-9-]+/gu) ?? [])];
			const budgets = [];
			const onBudget = event => budgets.push(event);
			const transport = createAgy({ onBudget, bin: 'fixture-cli', spawn(_bin, args) {
				const child = new EventEmitter();
				child.stdout = new PassThrough();
				child.stderr = new PassThrough();
				child.stdin = new PassThrough();
				child.kill = () => {};
				assert.ok(args.includes('--input-format'));
				const buffers = [];
				child.stdin.on('data', (chunk) => buffers.push(chunk));
				child.stdin.on('end', () => {
					const [{ text }] = JSON.parse(Buffer.concat(buffers).toString('utf8')).message.content;
					const bytes = Buffer.from(text, 'utf8');
					sent.push(bytes.length);
					// What agy 1.5.16 actually lets the model see.
					const visible = bytes.subarray(0, AGY_VISIBLE_BYTES).toString('utf8');
					let response;
					if (quotaExhausted && visible.includes('CONTEXT CHECKPOINT COMPACTION')) {
						summaries.push({ bytes: bytes.length, current: text.includes(current) });
						// What agy 1.5.16 prints for an exhausted quota (captured from a real run).
						child.stdout.end(`${JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '', error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 107h16m44s.', finished_reason: 'error' } })}\n`);
						setImmediate(() => child.emit('close', 3));
						return;
					}
					if (visible.includes('CONTEXT CHECKPOINT COMPACTION')) {
						summaries.push({ bytes: bytes.length, current: text.includes(current) });
						response = `## Primary Request and Intent\n- ${factsIn(visible).join(' ') || '(none)'}`;
					} else if (visible.includes(current)) {
						const tag = /<(dsh_tc_[0-9a-f]{12})>\{"name":"TOOL_NAME"/u.exec(text)?.[1];
						response = mode === 'tools' && toolResults.length === 0
							? ['fixture_first', 'fixture_second'].map((name) => `<${tag}>${JSON.stringify({ name, arguments: {} })}</${tag}>`).join('\n')
							: `${factsIn(visible).join(' ')} ${visible.includes(afterReset) ? afterReset : current}`;
					} else if (visible.includes(afterReset)) {
						response = `${factsIn(visible).join(' ')} ${afterReset}`;
					} else if (visible.includes('Remember')) {
						response = 'Noted.';
					} else {
						response = 'ANSWERED_PREVIOUS_TOPIC';
					}
					child.stdout.end(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } })}\n`);
					setImmediate(() => child.emit('close', 0));
				});
				return child;
			} });
			// The same adapter and AgyCliError→LlmError translation the mounted route uses.
			ctx.llm.registerAdapter(['antigravity'], Object.assign(new LlmAdapter(), createCliAdapter({
				list: async () => [{ id: model, name: 'Fixture (Low)' }],
				run: async (options) => {
					try {
						return await transport.run(options);
					} catch (cause) {
						options.signal?.throwIfAborted();
						failures.push(cause.code);
						throw new LlmError(cause.message, cause.code ?? 'ANTIGRAVITY_CLI');
					}
				},
				error: (message, code) => new LlmError(message, code)
			})));
			// The Settings choice: a cheap model on another route summarizes history.
			const storeDir = mkdtempSync(join(tmpdir(), 'dsh-compaction-model-'));
			t.after(() => rmSync(storeDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }));
			const store = new CompactionSelectorStore(join(storeDir, 'compaction-selector.json'));
			const routedSummaries = [];
			const routingOutcomes = [];
			const routed = mode === 'routed' || mode === 'routed-fallback';
			const failPrimary = mode === 'routed-fallback';
			if (routed) {
				class FakeDeepSeek extends LlmAdapter {
					async resolveModel(provider, id) {
						return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 1_048_576 }, defaultMaxTokens: 8192 };
					}
					async listModels(provider) {
						return [
							{ provider, id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
							{ provider, id: 'deepseek-v4.1-fallback', name: 'DeepSeek V4.1 Fallback' },
						];
					}
					async *stream(options) {
						if (options.purpose === 'compaction' && failPrimary && options.model === 'deepseek-v4.1-flash') {
							throw new LlmError('fixture primary quota exhausted', 'RATE_LIMIT');
						}
						const input = options.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [{ text: message.content }])).map((block) => block.text ?? '').join('\n');
						routedSummaries.push({ bytes: Buffer.byteLength(input), model: options.model, purpose: options.purpose, maxTokens: options.maxTokens, current: input.includes(current), tools: options.tools?.map((tool) => tool.name) });
						const text = `## Primary Request and Intent\n- ${factsIn(input).join(' ') || '(none)'}`;
						yield { type: 'block-start', index: 0, blockType: 'text' };
						yield { type: 'text-delta', index: 0, text };
						yield { type: 'block-end', index: 0, block: { type: 'text', text } };
						yield { type: 'finish', reason: { kind: 'stop' } };
					}
				}
				ctx.llm.registerAdapter(['fixture-deepseek'], new FakeDeepSeek());
				await store.set({
					primary: { provider: 'fixture-deepseek', model: 'deepseek-v4.1-flash' },
					...(failPrimary ? { fallback: { provider: 'fixture-deepseek', model: 'deepseek-v4.1-fallback' } } : {}),
					scope: 'antigravity',
					// Antigravity sessions keep the CLI ceiling unless opted in.
					useAntigravity: true,
				});
				installCompactionRouting(ctx, { store, onOutcome: (outcome) => routingOutcomes.push(outcome) });
			}
			installAgyOverflowRecovery(ctx, {
				onBudget, onWarn: (message) => warnings.push(message),
				chunkBudgetFor: (_agent, signal) => summaryChunkBudget({ store, llm: ctx.llm, signal })
			});

			if (routed) {
				const { defineTool } = dsh('tools');
				ctx.tools.register(defineTool({ name: 'fixture_other', description: 'A synthetic tool.', parameters: {},
					output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
					async execute() { return 'ok'; }
				}));
			}
			let runtimeContext = '';
			if (trailingContext) ctx.systemPrompt.context({ name: 'fixture-runtime-context', order: 1, text: () => runtimeContext });
			const agent = await ctx.agentLoop.create('fixture-overflow', { provider: 'antigravity', model });
			const lastTurnEnd = () => agent.session.snapshotEvents(0).findLast((event) => event.type === 'turn/end')?.data;
			async function turn(text, target = agent) {
				let unlisten;
				const ended = new Promise((resolve) => {
					unlisten = ctx.on('agent/status', ({ agent: owner, status }) => {
						if (owner === target && status === 'idle') resolve();
					});
				});
				const timer = setTimeout(() => target.cancel({ kind: 'disposed' }), 20_000);
				try {
					target.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }));
					await ended;
				} finally {
					clearTimeout(timer);
					unlisten();
				}
			}
			// Two seed turns of ~83 kB each: the history alone still fits, so the
			// overflow happens on the turn that carries the current request.
			for (const fact of facts) {
				await turn(`Remember ${fact}.\n${'registro detalhado de teste ó. '.repeat(mode === 'tools' ? 150 : 2_600)}`);
				assert.equal(lastTurnEnd()?.reason?.kind, 'completed', JSON.stringify(lastTurnEnd()));
			}
			assert.equal(failures.length, 0, 'the seed history must fit before the current turn');
			if (trailingContext) runtimeContext = 'Runtime context contributed by the integration fixture.';
			const request = `Reply with every historical fact and ${current}.\n${'dados do pedido atual. '.repeat(700)}`;
			await turn(request);

			const reason = lastTurnEnd()?.reason;
			if (mode === 'tools') {
				assert.deepEqual([...toolResults].sort(), ['fixture_first', 'fixture_second']);
				assert.equal(reason?.kind, 'error', JSON.stringify(reason));
				assert.equal(reason.error.code, 'INVALID_REQUEST');
				assert.match(reason.error.message, /active trajectory/u);
				assert.deepEqual(failures, ['INVALID_REQUEST']);
				assert.equal(summaries.length, 0);
				assert.equal(sent.length, facts.length + 1, 'only the initial prompts reached the CLI');
				assert.ok(agent.session.deriveMessages().some((message) => message.content[0]?.text === request));
				return;
			}
			const refusal = budgets.find(event => event.reasonCode === 'compaction-required');
			assert.match(refusal.requestCorrelation, /^[a-f0-9]{12}$/u);
			const chain = budgets.filter(event => event.requestCorrelation === refusal.requestCorrelation);
			assert.deepEqual(chain.map(event => [event.stage, event.retryAttempt]), [
				['cli-prompt', 0], ['cli-recovery', 0], ['cli-prompt', 1],
			]);
			if (mode === 'quota') {
				assert.equal(reason?.kind, 'error', JSON.stringify(reason));
				assert.equal(reason.error.code, 'RATE_LIMIT', `the turn must end as a quota error: ${JSON.stringify(reason)}`);
				assert.match(reason.error.message, /could not be compacted/u);
				assert.match(reason.error.message, /Resets in 107h16m44s/u);
				assert.ok(sent.every((bytes) => bytes <= MAX_AGY_PROMPT_BYTES), `a prompt above the ceiling reached the CLI: ${sent.join(', ')}`);
				assert.equal(summaries.length, 1, 'one summary attempt, no loop');
				assert.deepEqual(failures, ['ANTIGRAVITY_PROMPT_TOO_LARGE', 'RATE_LIMIT', 'RATE_LIMIT'], 'refusal, failed summary, then a same-step report with no second send');
				assert.equal(sent.length, facts.length + 1, 'the only additional wire send was the failed summarizer');

				quotaExhausted = false;
				const replacement = `Answer the new request with both facts and ${afterReset}.`;
				await turn(replacement);
				assert.equal(lastTurnEnd()?.reason?.kind, 'completed', JSON.stringify(lastTurnEnd()?.reason));
				assert.equal(summaries.length, 2, 'the changed request can compact once quota is restored');
				assert.equal(sent.length, facts.length + 3, 'one successful summary and one answer after quota reset');
				assert.ok(sent.every(bytes => bytes <= MAX_AGY_PROMPT_BYTES));
				const reply = agent.session.deriveMessages().at(-1).content.map(block => block.text).join('');
				assert.equal(reply, `${facts.join(' ')} ${afterReset}`);
				return;
			}
			assert.equal(reason?.kind, 'completed', `turn failed: ${JSON.stringify(reason)}; warnings=${warnings.join(' | ')}; failures=${failures.join(',')}`);
			assert.ok(sent.every((bytes) => bytes <= MAX_AGY_PROMPT_BYTES), `a prompt above the ceiling reached the CLI: ${sent.join(', ')}`);
			assert.equal(failures.length, 1, `exactly one refusal, then a compacted retry: ${failures.join(',')}`);
			if (routed) {
				assert.equal(summaries.length, 0, 'no summary went to the CLI');
				if (failPrimary) {
					assert.equal(routedSummaries.length, 1, 'one fallback summary of the whole history');
					assert.equal(routedSummaries[0].model, 'deepseek-v4.1-fallback');
					assert.equal(routedSummaries[0].purpose, 'compaction');
					assert.equal(routedSummaries[0].maxTokens, 8192, 'output cap lowered to the chosen model');
					assert.ok(routedSummaries[0].bytes > 100_000, `fallback summary must carry the long history in one round, got ${routedSummaries[0].bytes} bytes`);
					assert.ok(!routedSummaries[0].current, 'the current request entered the summary');
					assert.deepEqual(routingOutcomes.map(o => [o.outcome, o.reasonCode]), [['fallback', 'ok']]);
				} else {
				assert.equal(routedSummaries.length, 1, 'one summary of the whole history by the chosen model');
				assert.equal(routedSummaries[0].purpose, 'compaction');
				assert.equal(routedSummaries[0].maxTokens, 8192, 'output cap lowered to the chosen model');
				assert.ok(!routedSummaries[0].current, 'the current request entered the summary');
				assert.deepEqual(routingOutcomes.map(o => [o.outcome, o.reasonCode]), [['primary', 'ok']]);
				const other = await ctx.agentLoop.create('fixture-other', { provider: 'fixture-deepseek', model: 'deepseek-v4.1-flash' });
				const cliSends = sent.length;
				await turn('界'.repeat(61_000), other);
				const otherEnd = other.session.snapshotEvents(0).findLast((event) => event.type === 'turn/end')?.data;
				assert.equal(otherEnd?.reason?.kind, 'completed', JSON.stringify(otherEnd));
				assert.equal(sent.length, cliSends);
				assert.equal(routedSummaries.length, 2);
				assert.ok(routedSummaries[1].bytes > MAX_AGY_PROMPT_BYTES);
				assert.equal(routedSummaries[1].purpose, undefined);
				assert.ok(routedSummaries[1].tools?.includes('fixture_other'));
				}
			} else {
				assert.ok(summaries.length >= 1, 'history was summarized');
			}
			assert.ok(summaries.every((summary) => !summary.current), 'the current request entered a compaction region');
			const messages = agent.session.deriveMessages();
			assert.ok(messages.some((message) => message.source?.kind === 'user' && message.content[0]?.text === request), 'current request kept verbatim');
			assert.ok(messages.some((message) => message.source?.kind === 'compact-checkpoint'), 'a checkpoint replaced the old history');
			const reply = messages.at(-1);
			assert.equal(reply.role, 'assistant');
			const text = reply.content.map((block) => block.text).join('');
			assert.ok(text.endsWith(current), `answered: ${text}`);
			for (const fact of facts) assert.ok(text.includes(fact), `history fact ${fact} lost: ${text}`);
			if (failPrimary) {
				// The session continues after fallback recovery: a follow-up request
				// is answered directly (no second compaction) with history intact.
				const sentBefore = sent.length;
				const routedBefore = routedSummaries.length;
				await turn(`Answer with both facts and ${afterReset}.`);
				const followEnd = lastTurnEnd();
				assert.equal(followEnd?.reason?.kind, 'completed', JSON.stringify(followEnd));
				assert.equal(sent.length, sentBefore + 1, 'follow-up must send once, without another compaction round');
				assert.equal(routedSummaries.length, routedBefore);
				assert.ok(sent.every((bytes) => bytes <= MAX_AGY_PROMPT_BYTES));
				const followText = agent.session.deriveMessages().at(-1).content.map((block) => block.text).join('');
				assert.equal(followText, `${facts.join(' ')} ${afterReset}`);
			}
		});
	}
}
