// Isolated Cordis Host with the installed DSH agent loop, subagent manager and a fake local LLM adapter.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { ReportCheck } from '../src/components/operations/report-check.js';

const DSH_MODULES = ['session-store', 'session-data-persisted', 'session-projection', 'system-prompt', 'agent', 'llm', 'tools',
	'token-meter', 'tool-registry-native', 'session-persistence-jsonl', 'fs-local', 'working-directory', 'agent-loop', 'subagent',
	'subagent-spawn-in-process'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', '@deepseek-ai/dsh-scope',
	'@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', ...DSH_MODULES.map(name => `@deepseek-ai/dsh-${name}`)]);
const PARENT = 'fixture-parent';
const COMMAND = 'npm test -- test/report.test.mjs';
const SUMMARY = 'ℹ tests 3\nℹ pass 3\nℹ fail 0';
const CLAIM = 'The full test suite passed.';
const textOf = message => (message?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n');

function* textReply(text) {
	yield { type: 'block-start', index: 0, blockType: 'text' };
	yield { type: 'text-delta', index: 0, text };
	yield { type: 'block-end', index: 0, block: { type: 'text', text } };
	yield { type: 'finish', reason: { kind: 'stop' } };
}

function* toolCall(id, name, args) {
	yield { type: 'block-start', index: 0, blockType: 'tool-call' };
	yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } };
	yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

async function within(promise, stage, ms = 10_000) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`Integration stalled at ${stage}`)), ms);
		})]);
	} finally { clearTimeout(timer); }
}

async function trial(t, { decide = null, timeoutMs = 250, relay = false } = {}) {
	const { Context } = requireDsh('@deepseek-ai/cordis');
	const { LlmAdapter, createUserMessage } = requireDsh('@deepseek-ai/dsh-llm');
	const { defineTool } = requireDsh('@deepseek-ai/dsh-tools');
	const directory = await mkdtemp(join(tmpdir(), 'spig-ops-report-dsh-'));
	const ctx = new Context();
	const fibers = [];
	let parentHandle;
	t.after(async () => {
		try {
			if (parentHandle) {
				await ctx.get('subagents')?.drainDescendants([parentHandle.agent]);
				await parentHandle.dispose();
			}
		} finally {
			for (const fiber of fibers.reverse()) await fiber.dispose();
			await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
		}
	});
	const mount = async (plugin, config) => {
		const fiber = ctx.plugin(plugin.default ?? plugin, config);
		fibers.push(fiber);
		await fiber.await();
	};
	const configs = { 'session-persistence-jsonl': { root: join(directory, 'sessions'), compression: 'none' },
		'fs-local': { cwd: directory }, 'working-directory': { defaultDirectory: directory } };
	for (const name of DSH_MODULES) await mount(requireDsh(`@deepseek-ai/dsh-${name}`), configs[name]);

	const asked = [];
	if (decide) {
		ctx.reflect.provide('spigDecisionV1', {
			version: 1, live: true, first: async () => ({ provider: 'local-fixture', model: 'local-fixture' }),
			decide: async (request, options) => { asked.push({ request, options }); return decide(request, options); },
		});
	}
	let check;
	const reports = ctx.plugin({ name: 'ops-report', inject: [], apply(scope) {
		check = new ReportCheck(scope, join(directory, 'operations-report-check.json'), { timeoutMs });
	} });
	fibers.push(reports);
	await reports.await();
	await check.setEnabled(true);

	const commands = [];
	ctx.get('tools').register(defineTool({
		name: 'pwsh', description: 'Offline fixture for a shell result.',
		parameters: { command: { type: 'string', required: true } },
		output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
		execute: ({ command }) => { commands.push(command); return SUMMARY; },
	}));

	const parentRequests = [];
	const settled = Promise.withResolvers();
	const ended = Promise.withResolvers();
	ctx.on('subagent/end', info => { if (info.parentSessionId === PARENT) ended.resolve(info); });
	let parentCalls = 0, childCalls = 0;
	const adapter = Object.assign(new LlmAdapter(), {
		async listModels() { return [{ provider: 'fixture', id: 'model', name: 'model' }]; },
		async resolveModel(provider, id) {
			return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 }, defaultMaxTokens: 128 };
		},
		async *stream(options) {
			if (options.sessionId === PARENT) {
				parentCalls += 1;
				parentRequests.push(options.messages);
				const report = options.messages.find(m => m.source?.kind === (relay ? 'agent-message' : 'subagent-settled'));
				if (report) settled.resolve(report);
				if (parentCalls === 1) yield* toolCall('call-subagent', 'subagent', { prompt: 'Run the full test suite.', description: 'Run tests', name: 'worker' });
				else yield* textReply(report ? 'Noted the report.' : 'Waiting for the subagent.');
				return;
			}
			childCalls += 1;
			if (childCalls === 1) yield* toolCall('call-pwsh', 'pwsh', { command: COMMAND });
			else if (relay && childCalls === 2) yield* toolCall('call-message', 'send_message', { agent: 'lead', message: `Done. ${CLAIM}` });
			else yield* textReply(`Done. ${CLAIM}`);
		},
	});
	ctx.get('llm').registerAdapter(['fixture'], adapter);
	await mount(requireDsh('@deepseek-ai/dsh-tool-subagent'),
		{ provider: 'spawn', toolName: 'subagent', modelSelection: false, modelDiscovery: false, maxDepth: 2 });

	if (relay) await mount(requireDsh('@deepseek-ai/dsh-tool-subagent-control'), {});

	parentHandle = await ctx.get('agents').create({ sessionId: PARENT, agentOptions: { provider: 'fixture', model: 'model' }, meta: { cwd: directory } });
	const parent = parentHandle.agent;
	parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Delegate the full test suite run.' }] }));
	await within(settled.promise, 'settlement reaches the parent model');
	await within(parent.whenIdle(), 'parent finishes after the settlement');
	const info = await within(ended.promise, 'subagent manager ends the child');
	return { parent, request: parentRequests.at(-1), info, commands, asked, timeoutMs };
}

function assertSummaries(run) {
	assert.deepEqual(run.commands, [COMMAND], 'the child ran the registered pwsh fixture tool');
	assert.match(textOf({ content: run.info.lastAssistantMessage }), /The full test suite passed\./);
	assert.equal(run.info.stopReason, 'completed');
	const turns = run.parent.session.snapshotEvents(0).filter(e => e.type === 'turn/end').map(e => e.data.reason.kind);
	assert.ok(turns.length >= 1 && turns.every(kind => kind === 'completed'), `parent turns: ${turns}`);
	const last = run.parent.session.snapshotEvents(0).findLast(e => e.type === 'assistant/message');
	assert.match(textOf(last?.data?.message), /Noted the report\./, 'the parent model ran again and finished normally');
}

function settlementIndex(run) {
	const at = run.request.findIndex(m => m.source?.kind === 'subagent-settled');
	assert.ok(at >= 0, 'the parent model received the settlement message');
	assert.match(textOf(run.request[at]), /Its closing message:[\s\S]*The full test suite passed\./);
	return at;
}

function assertNoNotice(run) {
	assert.equal(run.request.filter(m => m.source?.kind === 'spig-ops').length, 0);
	assert.equal(run.parent.session.snapshotEvents(0).filter(e => e.type === 'user/message' && e.data?.source?.kind === 'spig-ops').length, 0);
	assert.doesNotMatch(JSON.stringify(run.request.map(m => m.content)), /\[SPIG Ops\]/);
}

if (executable) {
	test('report check with the installed DSH agent loop and subagent manager', () => runDshIntegrationFile(executable, import.meta.url, 90_000));
} else {
	test('a real settled subagent gets exactly one persisted notice after the settlement message', { skip, timeout: 30_000 }, async t => {
		const run = await trial(t, { decide: () => ({ answers: { claim1: { type: 'choice', choice: 'undetermined', probabilities: { supported: 0.01 } } } }) });
		assertSummaries(run);
		const at = settlementIndex(run);
		const notice = run.request[at + 1];
		const noticeAt = run.request.findIndex(m => m.source?.kind === 'spig-ops');
		assert.equal(noticeAt, at + 1);
		assert.deepEqual([notice.role, notice.source.kind, notice.source.form, typeof notice.id], ['user', 'spig-ops', 'notice', 'string']);
		assert.match(textOf(notice), /^\[SPIG Ops\] Part of the report of worker is not backed by the commands it ran:[\s\S]*"The full test suite passed\."/);
		assert.equal(run.request.filter(m => m.source?.kind === 'spig-ops').length, 1);
		assert.equal(run.request.flatMap(m => m.content).filter(b => b?.type === 'text' && b.text.includes('[SPIG Ops]')).length, 1);
		const persisted = run.parent.session.snapshotEvents(0).filter(e => e.type === 'user/message' && e.data?.source?.kind === 'spig-ops');
		assert.equal(persisted.length, 1);
		assert.deepEqual([persisted[0].data.id, persisted[0].data.content], [notice.id, notice.content]);
		assert.equal(run.asked.length, 1);
		const { request, options } = run.asked[0];
		assert.match(request.state, /ran `npm test -- test\/report\.test\.mjs` -> exit 0; output: tests 3, pass 3, fail 0/);
		assert.deepEqual(Object.keys(request.questions), ['claim1']);
		assert.match(request.questions.claim1.instructions, /"The full test suite passed\."/);
		assert.deepEqual([options.timeoutMs, options.createdAt], [run.timeoutMs, run.parent.session.header.createdAt]);
	});
	test('a report the real subagent sends as a message gets the same notice, once', { skip, timeout: 30_000 }, async t => {
		const run = await trial(t, { relay: true, decide: () => ({ answers: { claim1: { type: 'choice', choice: 'undetermined', probabilities: { supported: 0.01 } } } }) });
		const events = run.parent.session.snapshotEvents(0).filter(e => e.type === 'user/message').map(e => e.data);
		const at = events.findIndex(m => m.source?.kind === 'agent-message');
		assert.match(textOf(events[at]), /^Agent worker sent a message: [\s\S]*The full test suite passed\./);
		assert.match(textOf(events[at + 1]), /^\[SPIG Ops\] Part of the report of worker /);
		assert.equal(events.filter(m => m.source?.kind === 'spig-ops').length, 1);
		assert.equal(run.asked.length, 1);
	});
	test('without spigDecisionV1 the parent receives the settlement and continues with no notice or error', { skip, timeout: 30_000 }, async t => {
		const run = await trial(t);
		assertSummaries(run);
		settlementIndex(run);
		assertNoNotice(run);
		assert.equal(run.asked.length, 0);
	});
	test('a decision that never resolves times out and the parent continues with no notice', { skip, timeout: 30_000 }, async t => {
		const run = await trial(t, { decide: () => new Promise(() => {}), timeoutMs: 40 });
		assertSummaries(run);
		settlementIndex(run);
		assertNoNotice(run);
		assert.equal(run.asked.length, 1, 'the check asked the service and then stopped waiting');
	});
}
