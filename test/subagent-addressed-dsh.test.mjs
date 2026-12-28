/** Installed DSH agent loop with a real origin:subagent agent; only the model adapter is synthetic. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { AddressedPendingStore, changeAddressedModel } from '../src/components/subagent-selection/addressed.js';

const packages = ['llm', 'agent', 'tools', 'system-prompt', 'session-projection', 'session-store', 'session-data-persisted', 'token-meter',
	'tool-registry-native', 'agent-loop'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...packages.map(n => `@deepseek-ai/dsh-${n}`)]);

const OLD = { provider: 'fixture', model: 'A' };
const NEW = { provider: 'fixture', model: 'B', reasoningEffort: 'xhigh' };

async function trial() {
	const dsh = name => requireDsh(`@deepseek-ai/dsh-${name}`);
	const { Context } = requireDsh('@deepseek-ai/cordis');
	const { LlmAdapter, createUserMessage } = dsh('llm');
	const ctx = new Context();
	const fibers = [], calls = [];
	const directory = await mkdtemp(join(tmpdir(), 'spig-subagent-addressed-dsh-'));
	try {
		for (const name of packages) {
			const plugin = dsh(name);
			const fiber = ctx.plugin(plugin.default ?? plugin);
			fibers.push(fiber);
			await fiber;
		}
		const info = id => ({ provider: 'fixture', id, name: id, inputModalities: ['text'],
			context: { contextWindow: 100_000 }, defaultMaxTokens: 128,
			...(id === 'B' ? { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'XHigh' }], defaultEffort: 'xhigh' } } : {}) });
		class Local extends LlmAdapter {
			async listModels() { return [info('A'), info('B')]; }
			async resolveModel(provider, id) { return { ...info(id), provider }; }
			async *stream(options) {
				calls.push({ provider: options.provider, model: options.model, purpose: options.purpose });
				yield { type: 'block-start', index: 0, blockType: 'text' };
				yield { type: 'text-delta', index: 0, text: 'ok' };
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
				yield { type: 'finish', reason: { kind: 'stop' } };
			}
		}
		ctx.llm.registerAdapter(['fixture'], new Local());

		const root = await ctx.agentLoop.create('addressed-root-1', { ...OLD });
		const child = await ctx.agentLoop.create('addressed-child-1', { ...OLD },
			{ origin: 'subagent', parentSession: 'addressed-root-1' });
		assert.equal(child.session.header.origin, 'subagent');
		assert.equal(child.session.header.parentSession, 'addressed-root-1');
		assert.ok(Number.isSafeInteger(child.session.header.createdAt) && child.session.header.createdAt >= 0,
			`child header createdAt missing: ${JSON.stringify(child.session.header)}`);

		async function turn(agent, text) {
			let stop;
			const end = new Promise(resolve => { stop = ctx.on('agent/status', ({ agent: owner, status }) => {
				if (owner === agent && status === 'idle') resolve();
			}); });
			const timer = setTimeout(() => agent.cancel({ kind: 'disposed' }), 10_000);
			try {
				agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }));
				await end;
				return agent.session.snapshotEvents(0).findLast(e => e.type === 'turn/end').data.reason;
			} finally { clearTimeout(timer); stop(); }
		}

		assert.equal((await turn(child, 'seed on A')).kind, 'completed');
		assert.deepEqual(calls.map(c => `${c.provider}/${c.model}`), ['fixture/A']);

		const probe = {};
		try { probe.models = await ctx.llm.listModels('fixture'); } catch (error) { probe.listError = String(error?.stack ?? error); }
		try { probe.resolved = await ctx.llm.resolveCallConfig({ ...NEW }); } catch (error) { probe.resolveError = String(error?.stack ?? error); }
		assert.ok(!probe.listError && !probe.resolveError,
			`llm validation probe failed: ${JSON.stringify(probe).slice(0, 2000)}`);

		const pending = new AddressedPendingStore(join(directory, 'addressed-pending.json'));
		let coldReads = 0;
		const result = await changeAddressedModel({
			llm: ctx.llm,
			agents: ctx.agents,
			pending,
			readHeader: async () => { coldReads++; throw new Error('live path must not read a cold header'); },
		}, child.id, NEW);

		assert.equal(coldReads, 0);
		assert.deepEqual(result, {
			sessionId: 'addressed-child-1',
			createdAt: child.session.header.createdAt,
			selection: NEW,
			previous: OLD,
			applied: 'live',
			pendingCleared: true,
		});
		assert.equal(pending.getPending(child.id, child.session.header.createdAt), null);

		// Durable in the real session log: exactly one model/selection with the new route.
		const selections = child.session.snapshotEvents(0).filter(e => e.type === 'model/selection');
		assert.equal(selections.length, 1);
		assert.deepEqual(selections[0].data, NEW);
		assert.deepEqual(child.model.current(), NEW);

		// The next real step is prepared and streamed on the changed route.
		assert.equal((await turn(child, 'next step must run on B')).kind, 'completed');
		assert.deepEqual(calls.map(c => `${c.provider}/${c.model}`), ['fixture/A', 'fixture/B']);
		const committed = child.session.requestHeader().config;
		assert.equal(committed.provider, 'fixture');
		assert.equal(committed.model, 'B');
		assert.equal(committed.reasoningEffort, 'xhigh');

		// The root was never touched.
		assert.deepEqual(root.model.current(), OLD);
		assert.equal(root.session.snapshotEvents(0).filter(e => e.type === 'model/selection').length, 0);
	} finally {
		for (const fiber of fibers.reverse()) await fiber.dispose();
		await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
	}
}

if (executable) {
	test('addressed subagent model change (installed DSH ASAR)', () => runDshIntegrationFile(executable, import.meta.url, 60_000));
} else {
	test('real origin:subagent agent changes model for real and its next step runs on the new route', { skip }, trial);
}
