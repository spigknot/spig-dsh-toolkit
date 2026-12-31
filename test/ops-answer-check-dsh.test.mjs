// Isolated Cordis Host with the installed DSH agent loop and a fake local LLM adapter.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { AnswerCheck } from '../src/components/operations/answer-check.js';

const DSH_MODULES = ['session-store', 'session-data-persisted', 'session-projection', 'system-prompt', 'agent', 'llm', 'tools',
	'token-meter', 'tool-registry-native', 'session-persistence-jsonl', 'fs-local', 'working-directory', 'agent-loop'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...DSH_MODULES.map(name => `@deepseek-ai/dsh-${name}`)]);
const CLAIM = 'The full test suite passed.';
const textOf = message => (message?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n');

function* reply(block, reason) {
	yield { type: 'block-start', index: 0, blockType: block.type };
	if (block.type === 'text') yield { type: 'text-delta', index: 0, text: block.text };
	yield { type: 'block-end', index: 0, block };
	yield { type: 'finish', reason: { kind: reason } };
}

/** One user message to a real agent that runs a check, then answers with a claim. */
async function trial(t, decide, timeoutMs = 250) {
	const { Context } = requireDsh('@deepseek-ai/cordis');
	const { LlmAdapter, createUserMessage } = requireDsh('@deepseek-ai/dsh-llm');
	const { defineTool } = requireDsh('@deepseek-ai/dsh-tools');
	const directory = await mkdtemp(join(tmpdir(), 'spig-ops-answer-dsh-'));
	const ctx = new Context();
	const fibers = [];
	let handle;
	t.after(async () => {
		try { await handle?.dispose(); } finally {
			for (const fiber of fibers.reverse()) await fiber.dispose();
			await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
		}
	});
	const mount = async (plugin, config) => { const fiber = ctx.plugin(plugin.default ?? plugin, config); fibers.push(fiber); await fiber.await(); };
	const configs = { 'session-persistence-jsonl': { root: join(directory, 'sessions'), compression: 'none' },
		'fs-local': { cwd: directory }, 'working-directory': { defaultDirectory: directory } };
	for (const name of DSH_MODULES) await mount(requireDsh(`@deepseek-ai/dsh-${name}`), configs[name]);
	const asked = [];
	if (decide) ctx.reflect.provide('spigDecisionV1', { version: 1, live: true, first: async () => null, decide: async (request) => { asked.push(request); return decide(); } });
	let check;
	await mount({ name: 'ops-answer', inject: [], apply(scope) { check = new AnswerCheck(scope, join(directory, 'answer.json'), { timeoutMs }); } });
	await check.setEnabled(true);
	ctx.get('tools').register(defineTool({
		name: 'pwsh', description: 'Offline fixture for a shell result.', parameters: { command: { type: 'string', required: true } },
		output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] }, execute: () => 'ℹ tests 3\nℹ pass 3\nℹ fail 0',
	}));
	const requests = [];
	ctx.get('llm').registerAdapter(['fixture'], Object.assign(new LlmAdapter(), {
		async listModels() { return [{ provider: 'fixture', id: 'model', name: 'model' }]; },
		async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 }, defaultMaxTokens: 128 }; },
		async *stream(options) {
			requests.push(options.messages);
			if (requests.length === 1) yield* reply({ type: 'tool-call', id: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'node --test a.test.mjs' }) }, 'tool-calls');
			else yield* reply({ type: 'text', text: requests.length === 2 ? `Done. ${CLAIM}` : `Correction: only a.test.mjs ran. Still, ${CLAIM}` }, 'stop');
		},
	}));
	handle = await ctx.get('agents').create({ sessionId: 'fixture', agentOptions: { provider: 'fixture', model: 'model' }, meta: { cwd: directory } });
	handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the tests.' }] }));
	let timer;
	try { await Promise.race([handle.agent.whenIdle(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the answer never ended')), 10_000); })]); } finally { clearTimeout(timer); }
	const events = await handle.agent.session.readEvents(0);
	return { requests, asked, turns: events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), notices: events.filter(e => e.type === 'user/message' && e.data.source?.kind === 'spig-ops') };
}

if (executable) {
	test('answer check with the installed DSH agent loop', () => runDshIntegrationFile(executable, import.meta.url, 90_000));
} else {
	const unproven = () => ({ answers: { claim1: { type: 'choice', choice: 'undetermined', probabilities: { supported: 0.01 } } } });
	test('an unproven answer gets one notice and one more step in the same turn, then ends', { skip, timeout: 30_000 }, async t => {
		const run = await trial(t, unproven);
		assert.deepEqual([run.requests.length, run.turns, run.notices.length, run.asked.length], [3, ['completed'], 1, 1]);
		assert.match(run.asked[0].state, /1\. ran `node --test a\.test\.mjs` -> exit 0; output: tests 3, pass 3, fail 0$/);
		const [before, notice] = run.requests[2].slice(-2);
		assert.match(textOf(before), /Done\. The full test suite passed\./);
		assert.match(textOf(notice), /^\[SPIG Ops\] Your answer states something[\s\S]*"The full test suite passed\."/);
	});
	test('a proven answer, no provider or a late one end the answer as usual', { skip, timeout: 30_000 }, async t => {
		for (const [decide, asked] of [[() => ({ answers: { claim1: { type: 'choice', choice: 'supported', probabilities: { supported: 0.98 } } } }), 1], [null, 0], [() => new Promise(() => {}), 1]]) {
			const run = await trial(t, decide, 40);
			assert.deepEqual([run.requests.length, run.turns, run.notices.length, run.asked.length], [2, ['completed'], 0, asked]);
		}
	});
}
