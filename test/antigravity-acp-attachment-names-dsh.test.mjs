import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAcpClient } from '../components/subscriptions/lib/antigravity-acp-client.js';
import { createAcpTransport } from '../components/subscriptions/lib/antigravity-acp-transport.js';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const runtime = dshIntegrationRuntime(['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm']);
const limit = 150_000;
const names = ['a.txt', 'a'.repeat(96) + '.txt', '漢'.repeat(96) + '.txt', 'ação-🐈.txt'];

// Only agy is replaced at the RPC boundary. Observe decoded prompt text, not the JSON envelope.
function offlinePeer(sent) {
	const child = new EventEmitter();
	for (const key of ['stdin', 'stdout', 'stderr']) child[key] = new PassThrough();
	const reply = message => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
	const sessionId = 'peer-session';
	let pending = '';
	child.stdin.setEncoding('utf8').on('data', chunk => {
		const lines = (pending + chunk).split('\n');
		pending = lines.pop();
		for (const line of lines) {
			const { method, id, params } = JSON.parse(line);
			if (method === 'initialize') reply({ id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.17' } } });
			else if (method === 'session/new') reply({ id, result: { sessionId, modes: { currentModeId: 'default' } } });
			else if (method === 'session/set_model') reply({ id, result: {} });
			else if (method === 'session/prompt') {
				assert.deepEqual(params.prompt.map(block => block.type), ['text']);
				sent.push(params.prompt[0].text);
				reply({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
				reply({ id, result: { stopReason: 'end_turn' } });
			} else assert.fail(`unexpected offline RPC: ${method}`);
		}
	});
	child.stdin.on('end', () => child.emit('close', 0));
	child.kill = () => child.emit('close', 1);
	return child;
}

if (runtime.executable) {
	test('ACP attachment filename byte accounting (installed DSH ASAR)', () => runDshIntegrationFile(runtime.executable, import.meta.url, 60_000));
} else for (const dispatch of ['stream', 'prepared']) {
	test(`ACP measures the projected filename on the wire (${dispatch})`, { skip: runtime.skip }, async t => {
		const { Context } = runtime.requireDsh('@deepseek-ai/cordis');
		const llm = runtime.requireDsh('@deepseek-ai/dsh-llm');
		const ctx = new Context();
		const root = await mkdtemp(join(tmpdir(), 'acp-attachment-names-'));
		const sent = [], events = [];
		let fallbacks = 0, serial = 0;
		const transport = createAcpTransport({
			root, modeOf: () => 'acp', bridgeEnabledOf: () => false,
			onBudget: event => events.push(event),
			fallback: async function* () { fallbacks++; throw new Error('unexpected CLI fallback'); },
			clientFactory: options => createAcpClient({ ...options, spawn: () => offlinePeer(sent) }),
		});
		const fiber = ctx.plugin(llm.default ?? llm);
		t.after(async () => { try { await transport.disposeAll(); await fiber.dispose(); } finally { await rm(root, { recursive: true, force: true }); } });
		await fiber;
		class Local extends llm.LlmAdapter {
			async listModels() { return []; }
			async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'] }; }
			async *stream(options) {
				try { yield* transport.stream(options); }
				catch (error) { throw new llm.LlmError(error.message, error.code); }
			}
		}
		const route = { provider: 'synthetic', model: 'offline' };
		ctx.llm.registerAdapter([route.provider], new Local());
		const baseText = 'Verifique: ';
		const observed = [];
		for (const name of names) {
			const attachment = { attachmentId: 'a'.repeat(64), bytes: 123456, name };
			const handle = ctx.llm.fileRequestText(attachment);
			assert.ok(handle.includes(name), 'the projected reference must preserve the filename');
			const baseline = Buffer.byteLength(`${baseText}\n${handle}`);
			for (const target of [baseline, limit - 1, limit, limit + 1]) {
				sent.length = events.length = 0;
				const text = baseText + 'x'.repeat(target - baseline);
				const message = llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }, { type: 'file', attachment }] });
				const options = { ...route, sessionId: `new-${++serial}`, messages: [message] };
				const call = dispatch === 'prepared' ? await ctx.llm.prepareCall(route) : undefined;
				let finish;
				for await (const chunk of call ? call.stream({ ...options, ...call.config }) : ctx.llm.stream(options)) {
					if (chunk.type === 'finish') finish = chunk.reason;
				}
				const delivery = events.filter(event => event.stage === 'context-delivery');
				const label = `${dispatch}: ${Buffer.byteLength(name)}-byte filename, ${target}-byte prompt`;
				assert.equal(delivery.length, 1, label);
				const event = delivery[0];
				assert.equal(event.fullTextBytes, target, label);
				assert.equal(fallbacks, 0, label);
				if (target <= limit) {
					assert.equal(finish?.kind, 'stop', label);
					assert.equal(sent.length, 1, label);
					assert.ok(sent[0] === `${text}\n${handle}`, label);
					assert.equal(event.deliveredTextBytes, Buffer.byteLength(sent[0]), label);
					if (target === baseline) observed.push(Buffer.byteLength(sent[0]));
				} else {
					assert.equal(finish?.failure?.code, 'INVALID_REQUEST', label);
					assert.equal(event.reasonCode, 'essential-over-limit', label);
					assert.equal(event.deliveredTextBytes, 0, label);
					assert.equal(sent.length, 0, label);
				}
			}
		}
		// With the same unpadded input and attachment, the only varying bytes are in the name.
		assert.deepEqual(observed.map(n => n - observed[0]), names.map(name => Buffer.byteLength(name) - Buffer.byteLength(names[0])));
	});
}
