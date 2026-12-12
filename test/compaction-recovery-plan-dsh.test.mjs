/** Installed DSH LLM runtime; only the provider adapter is synthetic and offline. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { planRecoveryBlocks } from '../src/components/compaction-selector/recovery-plan.js';

const packages = ['llm'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...packages.map(n => `@deepseek-ai/dsh-${n}`)]);
const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
const tail = msg('user', 'You are now acting as a compaction engine for this AI coding assistant.');

if (executable) {
	test('recovery planner blocks survive the installed DSH LLM runtime (installed DSH ASAR)', () => runDshIntegrationFile(executable, import.meta.url, 60_000));
} else {
	test('recovery planner blocks survive the installed DSH LLM runtime offline', { skip }, async () => {
		const { LlmAdapter } = requireDsh('@deepseek-ai/dsh-llm');
		const { Context } = requireDsh('@deepseek-ai/cordis');
		const ctx = new Context();
		const fibers = [];
		try {
			for (const name of packages) {
				const plugin = requireDsh(`@deepseek-ai/dsh-${name}`);
				const fiber = ctx.plugin(plugin.default ?? plugin);
				fibers.push(fiber);
				await fiber;
			}
			const calls = [];
			class Local extends LlmAdapter {
				async listModels() { return []; }
				async resolveModel(provider, id) {
					return { provider, id, name: id, inputModalities: ['text'],
						context: { contextWindow: 1_000_000 }, defaultMaxTokens: 512,
						reasoning: { efforts: [{ id: 'medium', name: 'Medium' }], defaultEffort: 'medium' } };
				}
				async *stream(options) {
					calls.push(options.messages);
					for (const m of options.messages) {
						assert.notEqual(m.role, 'developer', 'developer history must be an inert record, never a direct block');
						if (m.role === 'assistant') assert.ok(
							m.source?.kind === 'model' && typeof m.source.provider === 'string' && m.source.provider.length > 0
							&& typeof m.source.model === 'string' && m.source.model.length > 0,
							'assistant block without a valid model source reached a DSH adapter');
					}
					const text = 'resumo sintético';
					yield { type: 'block-start', index: 0, blockType: 'text' };
					yield { type: 'text-delta', index: 0, text };
					yield { type: 'block-end', index: 0, block: { type: 'text', text } };
					yield { type: 'finish', reason: { kind: 'stop' } };
				}
			}
			ctx.llm.registerAdapter(['antigravity'], new Local());
			const giant = 'revisão 🚀\n'.repeat(900);
			const messages = [
				msg('system', 'Summarize faithfully.'),
				msg('assistant', giant),
				{ role: 'assistant', source: { kind: 'model', provider: 'antigravity' }, content: [{ type: 'text', text: 'sem modelo '.repeat(500) }] },
				{ role: 'developer', content: [{ type: 'text', text: 'instrução histórica '.repeat(500) }] },
				{ role: 'assistant', content: [{ type: 'tool-call', id: 'call1', name: 'read', arguments: giant }] },
				{ role: 'tool', toolCallId: 'call1', isError: true, content: [{ type: 'text', text: giant }] },
				msg('user', 'continue'),
				tail,
			];
			const fits = async x => Buffer.byteLength(JSON.stringify(x)) <= 6000;
			const plan = await planRecoveryBlocks(messages, fits);
			assert.ok(plan?.length > 1 && plan.length <= 16, `expected a bounded multi-block plan, got ${plan?.length}`);
			for (const block of plan) {
				let finish;
				for await (const chunk of ctx.llm.stream({
					provider: 'antigravity', model: 'gemini-4-neon', messages: block,
					purpose: 'compaction', signal: new AbortController().signal, maxTokens: 512,
				})) if (chunk.type === 'finish') finish = chunk;
				assert.equal(finish?.reason?.kind, 'stop');
			}
			assert.equal(calls.length, plan.length, 'every planned block must reach the adapter exactly once');
		} finally {
			for (const fiber of fibers.reverse()) { try { await fiber.dispose(); } catch {} }
		}
	});
}
