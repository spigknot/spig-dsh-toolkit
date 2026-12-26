/** Regression: a valid dense checkpoint must not be truncated outside model switching. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { installCompactionRouting } from '../src/components/compaction-selector/routing.js';

const packages = ['llm', 'agent', 'tools', 'system-prompt', 'session-projection', 'session-store', 'session-data-persisted', 'token-meter',
	'tool-registry-native', 'agent-loop', 'compaction-basic'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...packages.map(n => `@deepseek-ai/dsh-${n}`)]);
const facts = Array.from({ length: 900 }, (_, i) => `ID${String(i).padStart(3, '0')}=${(i * 17777).toString(16).padStart(6, '0')}`);
const seed = facts.map(fact => `Entry ${fact}.`).join('\n');
const pending = 'PENDING: use the saved mappings.';
const textOf = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('');

async function sameModelTrial(trigger) {
	const { Context } = requireDsh('@deepseek-ai/cordis');
	const dsh = name => requireDsh(`@deepseek-ai/dsh-${name}`);
	const { LlmAdapter, createUserMessage } = dsh('llm');
	const ctx = new Context();
	const fibers = [], summaryCaps = [], requests = [];
	let disposeRouting;
	try {
		for (const name of packages) {
			const plugin = dsh(name);
			const fiber = ctx.plugin(plugin.default ?? plugin, name === 'compaction-basic'
				? { headroomTokens: 128, retainTokens: 0, maxTokens: 8192 } : undefined);
			fibers.push(fiber);
			await fiber;
		}
		disposeRouting = installCompactionRouting(ctx, { store: { get: () => undefined } });
		class Local extends LlmAdapter {
			async listModels() { return []; }
			async resolveModel(provider, id) {
				return { provider, id, name: id, inputModalities: ['text'],
					context: { contextWindow: trigger === 'manual' ? 100_000 : 4800 }, defaultMaxTokens: 128 };
			}
			async *stream(options) {
				assert.equal(options.model, 'fixed');
				let text = 'ok', finish = 'stop';
				if (options.purpose === 'compaction') {
					// Condense only the facts actually supplied; don't synthesize a checkpoint from the fixture's answer key.
					const selected = options.messages.flatMap(m => textOf(m).match(/ID\d{3}=[a-f\d]{6}/gu) ?? []);
					assert.deepEqual(selected, facts);
					text = selected.join('; ');
					summaryCaps.push(options.maxTokens);
					// The offline adapter uses one synthetic token per four ASCII characters and reports real truncation.
					if (text.length > options.maxTokens * 4) { text = text.slice(0, options.maxTokens * 4); finish = 'max-tokens'; }
				} else { requests.push(options.messages); }
				yield { type: 'block-start', index: 0, blockType: 'text' };
				yield { type: 'text-delta', index: 0, text };
				yield { type: 'block-end', index: 0, block: { type: 'text', text } };
				yield { type: 'finish', reason: { kind: finish } };
			}
		}
		ctx.llm.registerAdapter(['fixture'], new Local());
		const agent = await ctx.agentLoop.create(`same-model-${trigger}`, { provider: 'fixture', model: 'fixed' });
		async function turn(text) {
			let off;
			const end = new Promise(resolve => { off = ctx.on('agent/status', ({ agent: owner, status }) => {
				if (owner === agent && status === 'idle') resolve();
			}); });
			const timer = setTimeout(() => agent.cancel({ kind: 'disposed' }), 8000);
			try {
				agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }));
				await end;
				assert.equal(agent.session.snapshotEvents(0).findLast(e => e.type === 'turn/end').data.reason.kind, 'completed');
			} finally { clearTimeout(timer); off(); }
		}
		await turn(seed);
		assert.equal(summaryCaps.length, 0, 'seed must not trigger compaction');
		if (trigger === 'manual') {
			await ctx.compaction.compactNow(agent, new AbortController().signal);
		} else {
			await turn(pending);
			assert.equal(requests.length, 2);
			assert.ok(requests[1].some(m => m.role === 'user' && textOf(m) === pending), 'pending request was not delivered');
		}
		assert.equal(summaryCaps.length, 1, 'one auxiliary call should suffice');
		assert.equal(agent.session.snapshotEvents(0).filter(e => e.type === 'compaction/summary').length, 1,
			`${trigger}: no valid checkpoint committed (summarizer cap=${summaryCaps[0]}, complete checkpoint needs 3150 synthetic tokens)`);
		// For pressure, inspect the actual messages delivered, not just the backing session.
		const messages = trigger === 'manual' ? agent.session.deriveMessages() : requests[1];
		const checkpoint = messages.find(m => m.source?.kind === 'compact-checkpoint');
		assert.ok(checkpoint, 'committed checkpoint missing from the conversation');
		assert.deepEqual(textOf(checkpoint).match(/ID\d{3}=[a-f\d]{6}/gu), facts);
	} finally {
		disposeRouting?.();
		for (const fiber of fibers.reverse()) await fiber.dispose();
	}
}

if (executable) {
	test('same-model compaction (installed DSH ASAR)', () => runDshIntegrationFile(executable, import.meta.url, 60_000));
} else {
	test('manual compaction on the same model retains all 900 mappings in a valid dense checkpoint', { skip }, () => sameModelTrial('manual'));
	test('same-model pressure delivers the compacted 900 mappings alongside the pending request', { skip }, () => sameModelTrial('pressure'));
}
