// Isolated Cordis Host with the installed DSH agent loop, tools and file service, and a fake local LLM adapter.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { ScreenCheck } from '../src/components/operations/screen-check.js';

const DSH_MODULES = ['session-store', 'session-data-persisted', 'session-projection', 'system-prompt', 'agent', 'llm', 'tools',
	'token-meter', 'tool-registry-native', 'session-persistence-jsonl', 'fs-local', 'working-directory', 'agent-loop'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...DSH_MODULES.map(name => `@deepseek-ai/dsh-${name}`)]);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function* reply(block, reason) {
	yield { type: 'block-start', index: 0, blockType: block.type };
	if (block.type === 'text') yield { type: 'text-delta', index: 0, text: block.text };
	yield { type: 'block-end', index: 0, block };
	yield { type: 'finish', reason: { kind: reason } };
}

/** One real agent turn that calls check_screen once, then ends. */
async function trial(t, args, { enabled = true, decide = () => ({ answers: { q1: { type: 'noul', noul: 0.97 }, q2: { type: 'noul', noul: 0.5 } } }) } = {}) {
	const { Context } = requireDsh('@deepseek-ai/cordis');
	const { LlmAdapter, createUserMessage } = requireDsh('@deepseek-ai/dsh-llm');
	const directory = await mkdtemp(join(tmpdir(), 'spig-ops-screen-dsh-'));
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
	await writeFile(join(directory, 'shot.png'), PNG);
	await writeFile(join(directory, 'secret.png'), 'API_KEY=not-an-image');
	await writeFile(join(directory, 'big.png'), Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]));
	const asked = [];
	if (decide) ctx.reflect.provide('spigDecisionV1', { version: 1, live: true, first: async () => ({ provider: 'aistudio', model: 'g' }), decide: async (request, options) => { asked.push({ request, options }); return decide(); } });
	let check;
	await mount({ name: 'ops-screen', inject: [], apply(scope) { check = new ScreenCheck(scope, join(directory, 'screen.json'), { timeoutMs: 100 }); } });
	if (enabled) await check.setEnabled(true);
	const requests = [], offered = [];
	ctx.get('llm').registerAdapter(['fixture'], Object.assign(new LlmAdapter(), {
		async listModels() { return [{ provider: 'fixture', id: 'model', name: 'model' }]; },
		async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 }, defaultMaxTokens: 128 }; },
		async *stream(options) {
			requests.push(options.messages);
			offered.push((options.tools ?? []).map(tool => tool.name));
			if (args && requests.length === 1) yield* reply({ type: 'tool-call', id: 'c1', name: 'check_screen', arguments: JSON.stringify(args) }, 'tool-calls');
			else yield* reply({ type: 'text', text: 'Done.' }, 'stop');
		},
	}));
	handle = await ctx.get('agents').create({ sessionId: 'fixture', agentOptions: { provider: 'fixture', model: 'model' }, meta: { cwd: directory } });
	const turn = async () => {
		handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Look.' }] }));
		let timer;
		try { await Promise.race([handle.agent.whenIdle(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the turn never ended')), 10_000); })]); } finally { clearTimeout(timer); }
	};
	await turn();
	const result = (await handle.agent.session.readEvents(0)).find(e => e.type === 'tool/result')?.data.message;
	return { check, asked, offered, turn, result, text: (result?.content ?? []).map(b => b.text ?? `<${b.type}>`).join('') };
}

const questions = ['Is any text cut off?', 'Is the button blue?'];
if (executable) {
	test('screen check with the installed DSH agent loop', () => runDshIntegrationFile(executable, import.meta.url, 90_000));
} else {
	test('an agent asks about an image file and only short answers come back', { skip, timeout: 30_000 }, async t => {
		const run = await trial(t, { image_path: 'shot.png', questions, context: 'The settings page.' });
		assert.match(run.text, /^- yes \(97% yes\): Is any text cut off\?\n- unsure \(50% yes\): Is the button blue\?\nThis is an automated reading/);
		assert.equal(run.result.content.length, 1);
		const { request, options } = run.asked[0];
		assert.deepEqual(request.images, [`data:image/png;base64,${PNG.toString('base64')}`]);
		assert.equal(request.state, 'A screenshot of a user interface. The settings page.');
		assert.match(request.questions.q2.instructions, /Is the button blue\?$/);
		assert.ok(Number.isFinite(options.createdAt));
		assert.deepEqual(await run.check.status(), { enabled: true, problem: null, checked: 1, unanswered: 0, provider: 'aistudio', model: 'g' });
	});
	test('the tool exists only while the switch is on', { skip, timeout: 30_000 }, async t => {
		const run = await trial(t, null, { enabled: false });
		await run.check.setEnabled(true); await run.turn();
		await run.check.setEnabled(false); await run.turn();
		assert.deepEqual(run.offered.map(names => names.includes('check_screen')), [false, true, false]);
	});
	test('nothing is sent when the file is not a small image, and failures are explained', { skip, timeout: 60_000 }, async t => {
		for (const [args, message] of [
			[{ image_path: 'secret.png', questions }, /not a PNG, JPEG or WebP image\. Nothing was sent/],
			[{ image_path: 'big.png', questions }, /larger than 4 MB/],
			[{ image_path: 'missing.png', questions }, /no file at missing\.png/],
			[{ image_path: 'shot.png', questions: [] }, /needs 1 to 8 questions/],
			[{ image_path: 'shot.png', questions: ['x'.repeat(700)] }, /up to 600 characters/],
		]) {
			const run = await trial(t, args);
			assert.deepEqual([run.result.isError, run.asked.length], [true, 0], String(message));
			assert.match(run.text, message);
		}
		for (const [decide, message] of [[null, /Subscriptions is off/], [() => new Promise(() => {}), /did not answer in time/], [() => { throw new Error('no provider supports images'); }, /no provider supports images/]]) {
			const run = await trial(t, { image_path: 'shot.png', questions }, { decide });
			assert.equal(run.result.isError, true);
			assert.match(run.text, message);
			assert.equal((await run.check.status()).unanswered, 1);
		}
	});
}
