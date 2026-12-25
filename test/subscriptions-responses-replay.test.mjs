/**
 * End-to-end regression tests for Subscriptions Responses replay,
 * commentary phase preservation, cross-provider call_id hardening,
 * tool-call pairing reconciliation, and wire parity across OpenCode,
 * Muse, and CommandCode.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { registerHooks } from 'node:module';

const STUB_LLM_URL = 'data:text/javascript,' + encodeURIComponent([
	'export const CONTEXT_WINDOW_EXCEEDED_CODE = "CONTEXT_WINDOW_EXCEEDED";',
	'export const EMPTY_RESPONSE_CODE = "EMPTY_RESPONSE";',
	'export const QUOTA_EXCEEDED_CODE = "QUOTA_EXCEEDED";',
	'export const ToolCallId = (id) => id;',
	'export const ReasoningEffortId = (id) => id;',
	'export const resolveRetryPolicy = (policy) => ({ retryableCodes: ["SERVER"], ...policy });',
	'export const isContextWindowExceededError = () => false;',
	'export const isQuotaExceededError = () => false;',
	'export class LlmAdapter {}',
	'export class LlmError extends Error { constructor(msg, code, extra) { super(msg); this.code = code; if (extra) Object.assign(this, extra); } }',
].join('\n'));

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '@deepseek-ai/dsh-llm') return { url: STUB_LLM_URL, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

const {
	ResponsesStreamTranslator,
	streamResponses,
	toResponsesInput,
	toResponsesTools,
	normalizeResponsesCallIds,
	reconcileResponsesInputToolCalls,
	clampPromptCacheKey,
} = await import('../components/subscriptions/lib/translate/responses.js');
const { toChatMessages, toChatTools, streamChatCompletions } = await import('../components/subscriptions/lib/translate/chat-completions.js');
const { sanitizeAnthropicToolId, toAnthropicMessages, toAnthropicSystem, toAnthropicTools, streamAnthropic } = await import('../components/subscriptions/lib/translate/anthropic.js');
const { streamAccountWithReplay } = await import('../components/subscriptions/lib/providers/replay.js');
const { createOpenCodeAdapterClass, parseOpenCodeModelEntry, normalizeOpenCodeCallIds, openCodeErrorReason } = await import('../components/subscriptions/lib/opencode-provider.js');
const { createMuseAdapterClass } = await import('../components/subscriptions/lib/muse-provider.js');
const { createCommandCodeAdapterClass } = await import('../components/subscriptions/lib/commandcode-provider.js');

function sseResponse(events) {
	const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
	return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

class StubLlmAdapter {}
class StubLlmError extends Error {
	constructor(message, code, failure) {
		super(message);
		this.code = code;
		if (failure) Object.assign(this, failure);
	}
}
class StubCatalog {
	async get(fn) { return fn(); }
	lastKnown() { return undefined; }
	invalidate() {}
}

function sharedDeps(fetchFn) {
	return {
		LlmAdapter: StubLlmAdapter,
		LlmError: StubLlmError,
		EMPTY_RESPONSE_CODE: 'EMPTY_RESPONSE',
		ModelCatalogCache: StubCatalog,
		ReasoningEffortId: (v) => v,
		attributionHeaders: () => ({}),
		discoverAcrossAccounts: async () => undefined,
		discoverOrRetryAuth: async () => [],
		errorChain: (e) => String(e?.message ?? e),
		httpLlmError: async (res, label) => new StubLlmError(`${label} HTTP ${res.status}`, 'REQUEST', { status: res.status }),
		idleWatchdog: (signal) => ({ signal, pulse() {}, stop() {} }),
		isDiscoveryAborted: () => false,
		isMissingOrInvalidCredential: () => false,
		jsonBody: (t) => { try { return JSON.parse(t); } catch { return undefined; } },
		mapFetchFailure: (_label, err) => err,
		mergeReasoning: (_pref, base) => base,
		proxiedFetch: fetchFn,
		resetFromFields: () => undefined,
		resolveImages: async (msgs) => msgs,
		streamResponses,
		toResponsesInput,
		toResponsesTools,
		reconcileResponsesInputToolCalls,
		streamChatCompletions,
		toChatMessages,
		toChatTools,
		streamAnthropic,
		toAnthropicMessages,
		toAnthropicSystem,
		toAnthropicTools,
		subscriptionRetryPolicy: () => ({}),
		unionAccountCatalogs: async (keys, fn) => (await Promise.all(keys.map(fn))).flat(),
		DEFAULT_RETRY: {},
		DEFAULT_RATE_LIMIT_WAIT: {},
		DISCOVERY_TIMEOUT_MS: 5000,
	};
}

describe('Responses replayState: encrypted_content + commentary phase', () => {
	it('captures empty-summary encrypted reasoning (colon item id) and commentary phase, then replays both on same route', () => {
		const tr = new ResponsesStreamTranslator();
		const chunks = [
			...tr.push({ type: 'response.created', response: { id: 'resp_muse_1' } }),
			...tr.push({
				type: 'response.output_item.done',
				item: {
					id: 'rs_6b130230:rs_01a24240',
					type: 'reasoning',
					status: 'completed',
					summary: [],
					encrypted_content: 'gAAAA_MUSE_ENCRYPTED_REASONING_BLOB',
				},
			}),
			...tr.push({ type: 'response.output_text.delta', item_id: 'rs_msg_01', content_index: 0, delta: 'Vou baixar o tarball direto.' }),
			...tr.push({
				type: 'response.output_item.done',
				item: {
					id: 'rs_msg_01',
					type: 'message',
					phase: 'commentary',
					content: [{ type: 'output_text', text: 'Vou baixar o tarball direto.' }],
				},
			}),
			...tr.push({ type: 'response.output_item.added', item: { id: 'fc_01', type: 'function_call', call_id: 'call_01', name: 'pwsh', arguments: '' } }),
			...tr.push({ type: 'response.function_call_arguments.delta', item_id: 'fc_01', delta: '{"command":"ls"}' }),
			...tr.push({ type: 'response.output_item.done', item: { id: 'fc_01', type: 'function_call', call_id: 'call_01', name: 'pwsh', arguments: '{"command":"ls"}' } }),
			...tr.push({ type: 'response.completed', response: { id: 'resp_muse_1', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 25 } } }),
		];

		const endedBlocks = chunks.filter((c) => c.type === 'block-end').map((c) => c.block);
		assert.deepEqual(endedBlocks.map((b) => b.type), ['reasoning', 'text', 'tool-call']);
		const finish = chunks.find((c) => c.type === 'finish');
		assert.equal(finish.reason.kind, 'tool-calls');
		assert.equal(finish.replayState.blocks.length, endedBlocks.length);
		assert.equal(finish.replayState.blocks[0].item.encrypted_content, 'gAAAA_MUSE_ENCRYPTED_REASONING_BLOB');
		assert.equal(finish.replayState.blocks[1].phase, 'commentary');

		const history = [
			{ role: 'user', content: [{ type: 'text', text: 'check repo' }] },
			{
				role: 'assistant',
				source: { kind: 'model', provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor', replayState: finish.replayState },
				content: endedBlocks,
			},
			{ role: 'tool', toolCallId: 'call_01', content: [{ type: 'text', text: 'ok' }] },
		];

		// Same route: replays BOTH encrypted_content AND commentary phase.
		const same = toResponsesInput(history, 'sys', undefined, { provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor' });
		assert.equal(same.input[1].type, 'reasoning');
		assert.equal(same.input[1].id, 'rs_6b130230:rs_01a24240');
		assert.equal(same.input[1].encrypted_content, 'gAAAA_MUSE_ENCRYPTED_REASONING_BLOB');
		assert.equal(same.input[2].type, 'message');
		assert.equal(same.input[2].phase, 'commentary');
		assert.equal(same.input[2].id, 'rs_msg_01');
		assert.equal(same.input[3].type, 'function_call');

		// Cross-route: strips foreign encrypted_content, preserves semantic commentary phase.
		const cross = toResponsesInput(history, 'sys', undefined, { provider: 'muse', model: 'muse-spark-1.3-contributor' });
		assert.equal(cross.input.some((item) => item.type === 'reasoning'), false);
		assert.equal(cross.input[1].type, 'message');
		assert.equal(cross.input[1].phase, 'commentary');
		assert.equal(cross.input[1].id, undefined);
	});

	it('preserves commentary phase from legacy dsh-opencode-go pi-ai v2 replayState without forwarding foreign encrypted blobs', () => {
		const legacyReplay = {
			response: { kind: 'pi-ai', version: 2, api: 'openai-responses', provider: 'dsh-opencode-go', model: 'muse-spark-1.3-contributor', stopReason: 'toolUse' },
			blocks: [
				{ type: 'reasoning', thinkingSignature: JSON.stringify({ id: 'rs_old', type: 'reasoning', encrypted_content: 'FOREIGN_SECRET' }) },
				{ type: 'text', textSignature: JSON.stringify({ v: 1, id: 'rs_text_1', phase: 'commentary' }) },
				{ type: 'tool-call' },
			],
		};
		const dshId = 'call_01a24669bf6170a69df828392c92a13a|fc_01a24669bf6170a69df828392c92a13a';
		const history = [
			{ role: 'user', content: [{ type: 'text', text: 'check' }] },
			{
				role: 'assistant',
				source: { kind: 'model', provider: 'dsh-opencode-go', model: 'muse-spark-1.3-contributor', replayState: legacyReplay },
				content: [
					{ type: 'reasoning', text: '' },
					{ type: 'text', text: 'Vou conferir.' },
					{ type: 'tool-call', id: dshId, name: 'pwsh', arguments: '{}' },
				],
			},
			{ role: 'tool', toolCallId: dshId, content: [{ type: 'text', text: 'done' }] },
		];
		const out = toResponsesInput(history, 'sys', undefined, { provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor' });
		assert.equal(out.input.some((i) => i.type === 'reasoning'), false, 'never replay foreign pi-ai encrypted blob');
		assert.equal(out.input[1].phase, 'commentary');
		assert.match(out.input[2].call_id, /^[A-Za-z0-9_-]{1,64}$/u);
		assert.equal(out.input[2].call_id, out.input[3].call_id);
	});

	it('treats an empty-summary encrypted reasoning item with no text/tools as EMPTY_RESPONSE', () => {
		const tr = new ResponsesStreamTranslator();
		const chunks = [
			...tr.push({ type: 'response.output_item.done', item: { id: 'rs_1', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'BLOB' } }),
			...tr.push({ type: 'response.completed', response: { id: 'r1', status: 'completed', output: [] } }),
		];
		const finish = chunks.find((c) => c.type === 'finish');
		assert.equal(finish.reason.kind, 'error');
		assert.equal(finish.reason.failure.code, 'EMPTY_RESPONSE');
	});

	it('backfills encrypted_content from response.completed when omitted on output_item.done', () => {
		const tr = new ResponsesStreamTranslator();
		const chunks = [
			...tr.push({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_bf', summary_index: 0, delta: 'plan' }),
			...tr.push({ type: 'response.output_item.done', item: { id: 'rs_bf', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'plan' }] } }),
			...tr.push({ type: 'response.output_text.delta', item_id: 'm1', content_index: 0, delta: 'done' }),
			...tr.push({
				type: 'response.completed',
				response: {
					id: 'r_bf',
					status: 'completed',
					output: [{ id: 'rs_bf', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'plan' }], encrypted_content: 'BACKFILLED_BLOB' }],
				},
			}),
		];
		const finish = chunks.find((c) => c.type === 'finish');
		assert.equal(finish.replayState.blocks[0].item.encrypted_content, 'BACKFILLED_BLOB');
	});

	it('round-trips Responses replayState cleanly through streamAccountWithReplay', async () => {
		const seenMessages = [];
		const fakeAdapter = {
			async *streamAccount(options) {
				seenMessages.push(options.messages);
				yield { type: 'block-start', index: 0, blockType: 'reasoning' };
				yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '' } };
				yield { type: 'block-start', index: 1, blockType: 'text' };
				yield { type: 'block-end', index: 1, block: { type: 'text', text: 'ok' } };
				yield {
					type: 'finish',
					reason: { kind: 'stop' },
					replayState: {
						response: { kind: 'responses', version: 1, responseId: 'r1' },
						blocks: [{ type: 'reasoning', item: { type: 'reasoning', id: 'rs_1', status: 'completed', summary: [], encrypted_content: 'ENC' } }, { type: 'text', phase: 'commentary' }],
					},
				};
			},
		};
		let capturedFinish;
		for await (const chunk of streamAccountWithReplay(fakeAdapter, { provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor', messages: [] }, 'acct-a')) {
			if (chunk.type === 'finish') capturedFinish = chunk;
		}
		const history = [{
			role: 'assistant',
			source: { kind: 'model', provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor', replayState: capturedFinish.replayState },
			content: [{ type: 'reasoning', text: '' }, { type: 'text', text: 'ok' }],
		}];
		// Same account unwraps replayState.
		for await (const _ of streamAccountWithReplay(fakeAdapter, { provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor', messages: history }, 'acct-a')) {}
		assert.equal(seenMessages[1][0].source.replayState.response.kind, 'responses');
		// Different account drops replayState.
		for await (const _ of streamAccountWithReplay(fakeAdapter, { provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor', messages: history }, 'acct-b')) {}
		assert.equal(seenMessages[2][0].source.replayState, undefined);
	});
});

describe('Cross-provider call_id hardening & prompt_cache_key clamping', () => {
	it('normalizes short unsafe call_ids (pipe, space, colon) and >64-char ids across Responses, Chat, and Anthropic', () => {
		const ids = [
			'call_1|fc_1',
			'call_01a24669bf6170a69df828392c92a13a|fc_01a24669bf6170a69df828392c92a13a',
			'call_rh1_4J2seo_sDQOOu3dY6TCrFyZj5ybdcIVcsAL2xY5oCJjaGn2KSewBQdIHIsi4bKDVTfTx44xGYOFM',
			'call with space',
		];
		for (const bad of ids) {
			const resp = normalizeResponsesCallIds([
				{ type: 'function_call', call_id: bad, name: 'read', arguments: '{}' },
				{ type: 'function_call_output', call_id: bad, output: 'ok' },
			]);
			assert.equal(resp[0].call_id, resp[1].call_id);
			assert.match(resp[0].call_id, /^[A-Za-z0-9_-]{1,64}$/u);
			assert.notEqual(resp[0].call_id, bad);

			const oc = normalizeOpenCodeCallIds([
				{ type: 'function_call', call_id: bad, name: 'read', arguments: '{}' },
				{ type: 'function_call_output', call_id: bad, output: 'ok' },
			]);
			assert.equal(oc[0].call_id, oc[1].call_id);
			assert.match(oc[0].call_id, /^[A-Za-z0-9_-]{1,64}$/u);

			const chat = toChatMessages([
				{ role: 'assistant', content: [{ type: 'tool-call', id: bad, name: 'read', arguments: '{}' }] },
				{ role: 'tool', toolCallId: bad, content: [{ type: 'text', text: 'ok' }] },
			]);
			assert.equal(chat[0].tool_calls[0].id, chat[1].tool_call_id);
			assert.match(chat[0].tool_calls[0].id, /^[A-Za-z0-9_-]{1,64}$/u);

			const anth = sanitizeAnthropicToolId(bad);
			assert.match(anth, /^[A-Za-z0-9_-]{1,64}$/u);
		}
	});

	it('clamps prompt_cache_key > 64 chars deterministically', () => {
		assert.equal(clampPromptCacheKey('short-session'), 'short-session');
		const longKey = 'session-' + 'a'.repeat(100);
		const clamped = clampPromptCacheKey(longKey);
		assert.ok(clamped.length <= 64);
		assert.equal(clamped, clampPromptCacheKey(longKey));
	});
});

describe('Provider wire parity: OpenCode, Muse, and CommandCode', () => {
	it('OpenCode sends include, summary:auto, strict:false, clamped prompt_cache_key, reconciles orphans, and replays encrypted_content + commentary phase', async () => {
		const sentBodies = [];
		const modelsBody = {
			data: [
				{
					id: 'muse-spark-1.3-contributor',
					recommended_api: 'responses',
					limit: { context: 1048576, output: 131072 },
					capabilities: { reasoning: { supported: true, effort: ['minimal', 'low', 'medium', 'high', 'xhigh'] } },
				},
				{
					id: 'deepseek-v4.1-flash',
					recommended_api: 'chat-completions',
					limit: { context: 1000000, output: 384000 },
					capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
					api: { 'chat-completions': { compatibility: { reasoning_field: 'reasoning_content' } } },
				},
			],
		};
		assert.equal(parseOpenCodeModelEntry(modelsBody.data[1]).reasoningField, 'reasoning_content');

		const fetchFn = async (url, init) => {
			if (String(url).endsWith('/v1/models')) return new Response(JSON.stringify(modelsBody), { status: 200 });
			sentBodies.push(JSON.parse(init.body));
			if (String(url).endsWith('/chat/completions')) {
				return sseResponse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
			}
			return sseResponse([
				{ type: 'response.output_item.done', item: { id: 'rs_1:rs_2', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'OC_ENC_1' } },
				{ type: 'response.output_text.delta', item_id: 'm_1', content_index: 0, delta: 'Vou checar.' },
				{ type: 'response.output_item.done', item: { id: 'm_1', type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'Vou checar.' }] } },
				{ type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', call_id: 'call_oc_1', name: 'read', arguments: '{}' } },
				{ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call', call_id: 'call_oc_1', name: 'read', arguments: '{}' } },
				{ type: 'response.completed', response: { id: 'resp_oc_1', status: 'completed', output: [] } },
			]);
		};
		const OpenCodeAdapter = createOpenCodeAdapterClass(sharedDeps(fetchFn));
		const adapter = new OpenCodeAdapter({
			tokens: {
				session: async () => ({ accessToken: 'oc_sk_k', mode: 'go', authMode: 'api_key' }),
				peek: async () => ({ accessToken: 'oc_sk_k', mode: 'go', authMode: 'api_key' }),
				defaultAccount: async () => 'a',
				list: async () => [{ key: 'a' }],
			},
			models: [],
			discovery: true,
			streamIdleTimeoutMs: 5000,
			fetchFn,
		});

		const longSession = 'session-' + 'z'.repeat(90);
		const chunks = [];
		for await (const c of adapter.streamCore({
			provider: 'spig-opencode',
			model: 'go/muse-spark-1.3-contributor',
			reasoningEffort: 'xhigh',
			sessionId: longSession,
			tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
			messages: [
				{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
				{ role: 'assistant', content: [{ type: 'tool-call', id: 'dangling_call', name: 'read', arguments: '{}' }] },
			],
		}, 'a')) chunks.push(c);

		assert.deepEqual(sentBodies[0].include, ['reasoning.encrypted_content']);
		assert.deepEqual(sentBodies[0].reasoning, { effort: 'xhigh', summary: 'auto' });
		assert.equal(sentBodies[0].tools[0].strict, false);
		assert.ok(sentBodies[0].prompt_cache_key.length <= 64);
		assert.ok(sentBodies[0].input.some((i) => i.type === 'function_call_output' && i.call_id === 'dangling_call'), 'dangling call reconciled');

		const finish = chunks.find((c) => c.type === 'finish');
		const assistantBlocks = chunks.filter((c) => c.type === 'block-end').map((c) => c.block);
		// Step 2: replay captured reasoning + commentary phase.
		for await (const _ of adapter.streamCore({
			provider: 'spig-opencode',
			model: 'go/muse-spark-1.3-contributor',
			reasoningEffort: 'xhigh',
			sessionId: longSession,
			messages: [
				{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
				{ role: 'assistant', source: { kind: 'model', provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor', replayState: finish.replayState }, content: assistantBlocks },
				{ role: 'tool', toolCallId: 'call_oc_1', content: [{ type: 'text', text: 'file content' }] },
			],
		}, 'a')) {}

		assert.equal(sentBodies[1].input[1].type, 'reasoning');
		assert.equal(sentBodies[1].input[1].encrypted_content, 'OC_ENC_1');
		assert.equal(sentBodies[1].input[2].phase, 'commentary');

		// Chat-completions wire with reasoning_field replays reasoning_content.
		for await (const _ of adapter.streamCore({
			provider: 'spig-opencode',
			model: 'go/deepseek-v4.1-flash',
			reasoningEffort: 'max',
			messages: [
				{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
				{ role: 'assistant', content: [{ type: 'reasoning', text: 'deep thought' }, { type: 'text', text: 'ans' }] },
			],
		}, 'a')) {}
		assert.equal(sentBodies[2].messages[1].reasoning_content, 'deep thought');
		assert.match(openCodeErrorReason(JSON.stringify({ error: { code: 'bad_param', message: 'oops' } })), /bad_param: oops/);
	});

	it('Muse sends summary:auto, strict:false, clamped prompt_cache_key, and replays encrypted_content + commentary phase through createMuseSseTransform', async () => {
		const sentBodies = [];
		const fetchFn = async (_url, init) => {
			sentBodies.push(JSON.parse(init.body));
			return sseResponse([
				{ type: 'response.output_item.done', item: { id: 'rs_m1:rs_m2', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'MUSE_ENC_BLOB' } },
				{ type: 'response.output_text.delta', item_id: 'm_1', content_index: 0, delta: 'Verificando.' },
				{ type: 'response.output_item.done', item: { id: 'm_1', type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'Verificando.' }] } },
				{ type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', call_id: 'call_m1', name: 'client_bash', arguments: '' } },
				{ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"cmd":"ls"}' },
				{ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call', call_id: 'call_m1', name: 'client_bash', arguments: '' } },
				{ type: 'response.completed', response: { id: 'resp_m1', status: 'completed', output: [] } },
			]);
		};
		const MuseAdapter = createMuseAdapterClass(sharedDeps(fetchFn));
		const adapter = new MuseAdapter({
			models: [],
			streamIdleTimeoutMs: 5000,
			tokens: { session: async () => ({ accessToken: 'LLM|k', authMode: 'oauth' }) },
			fetchFn,
		});

		const chunks = [];
		for await (const c of adapter.stream({
			provider: 'muse',
			model: 'muse-spark-1.3-contributor',
			reasoningEffort: 'high',
			sessionId: 's_' + 'x'.repeat(80),
			tools: [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: {} } }],
			messages: [{ role: 'user', content: [{ type: 'text', text: 'run' }] }],
		})) chunks.push(c);

		assert.deepEqual(sentBodies[0].include, ['reasoning.encrypted_content']);
		assert.deepEqual(sentBodies[0].reasoning, { effort: 'high', summary: 'auto' });
		assert.equal(sentBodies[0].tools[0].strict, false);
		assert.equal(sentBodies[0].tools[0].name, 'client_bash');
		assert.ok(sentBodies[0].prompt_cache_key.length <= 64);

		const finish = chunks.find((c) => c.type === 'finish');
		const blocks = chunks.filter((c) => c.type === 'block-end').map((c) => c.block);
		assert.equal(blocks[2].name, 'bash', 'aliased tool name restored');

		for await (const _ of adapter.stream({
			provider: 'muse',
			model: 'muse-spark-1.3-contributor',
			reasoningEffort: 'high',
			tools: [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: {} } }],
			messages: [
				{ role: 'user', content: [{ type: 'text', text: 'run' }] },
				{ role: 'assistant', source: { kind: 'model', provider: 'muse', model: 'muse-spark-1.3-contributor', replayState: finish.replayState }, content: blocks },
				{ role: 'tool', toolCallId: 'call_m1', content: [{ type: 'text', text: 'ok' }] },
			],
		})) {}
		assert.equal(sentBodies[1].input[1].type, 'reasoning');
		assert.equal(sentBodies[1].input[1].encrypted_content, 'MUSE_ENC_BLOB');
		assert.equal(sentBodies[1].input[2].phase, 'commentary');
		assert.equal(sentBodies[1].input[3].name, 'client_bash');
	});

	it('CommandCode normalizes >64-char call_ids on chat-completions, responses, and messages, and enables Responses replay + strict:false', async () => {
		const sent = [];
		const fetchFn = async (url, init) => {
			sent.push({ url: String(url), body: JSON.parse(init.body) });
			if (String(url).includes('/responses')) {
				return sseResponse([
					{ type: 'response.output_text.delta', item_id: 'm1', delta: 'ok' },
					{ type: 'response.completed', response: { id: 'r1', status: 'completed', output: [] } },
				]);
			}
			return sseResponse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
		};
		const CommandCodeAdapter = createCommandCodeAdapterClass(sharedDeps(fetchFn));
		const adapter = new CommandCodeAdapter({
			tokens: { session: async () => ({ accessToken: 'cc_k', authMode: 'subscription' }) },
			streamIdleTimeoutMs: 5000,
			fetchFn,
		});
		const longId = 'call_rh1_' + 'z'.repeat(80);
		const history = [
			{ role: 'user', content: [{ type: 'text', text: 'check' }] },
			{ role: 'assistant', content: [{ type: 'reasoning', text: 'thought' }, { type: 'tool-call', id: longId, name: 'read', arguments: '{}' }] },
			{ role: 'tool', toolCallId: longId, content: [{ type: 'text', text: 'ok' }] },
		];

		// 1. chat-completions wire
		adapter.findModel = async () => ({ id: 'deepseek/deepseek-v4.1-flash', aggregatorWire: 'chat-completions', reasoning: { efforts: [{ id: 'max' }] } });
		for await (const _ of adapter.streamCore({ provider: 'spig-commandcode', model: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'max', messages: history }, 'a')) {}
		assert.equal(sent[0].body.messages[1].reasoning_content, 'thought');
		assert.match(sent[0].body.messages[1].tool_calls[0].id, /^[A-Za-z0-9_-]{1,64}$/u);
		assert.equal(sent[0].body.messages[1].tool_calls[0].id, sent[0].body.messages[2].tool_call_id);

		// 2. responses wire
		adapter.findModel = async () => ({ id: 'openai/gpt-6', aggregatorWire: 'responses', reasoning: { efforts: [{ id: 'high' }] } });
		for await (const _ of adapter.streamCore({
			provider: 'spig-commandcode',
			model: 'openai/gpt-6',
			reasoningEffort: 'high',
			tools: [{ name: 'read', description: 'r', parameters: { type: 'object', properties: {} } }],
			messages: history,
		}, 'a')) {}
		assert.deepEqual(sent[1].body.include, ['reasoning.encrypted_content']);
		assert.equal(sent[1].body.store, false);
		assert.deepEqual(sent[1].body.reasoning, { effort: 'high', summary: 'auto' });
		assert.equal(sent[1].body.tools[0].strict, false);
		assert.match(sent[1].body.input[1].call_id, /^[A-Za-z0-9_-]{1,64}$/u);
		assert.equal(sent[1].body.input[1].call_id, sent[1].body.input[2].call_id);
	});

	it('toResponsesTools sorts tools deterministically by name without mutating caller input', () => {
		const schema = { type: 'object', properties: {} };
		const orderA = [
			{ name: 'zebra', description: 'z', parameters: schema },
			{ name: 'beta', description: 'b', parameters: schema },
			{ name: 'Alpha', description: 'A', parameters: schema },
			{ name: 'alpha', description: 'a', parameters: schema },
		];
		const orderB = [orderA[3], orderA[0], orderA[2], orderA[1]];
		const snapshotA = orderA.map((t) => t.name);
		const wireA = toResponsesTools(orderA, { strict: false });
		const wireB = toResponsesTools(orderB, { strict: false });
		assert.deepEqual(orderA.map((t) => t.name), snapshotA, 'must not mutate caller tools array');
		assert.deepEqual(wireA.map((t) => t.name), ['Alpha', 'alpha', 'beta', 'zebra']);
		assert.deepEqual(wireA, wireB, 'wire tools must be identical regardless of registration order');
		assert.ok(wireA.every((t) => t.type === 'function' && t.strict === false));
		const defaultStrict = toResponsesTools(orderA);
		assert.ok(defaultStrict.every((t) => !('strict' in t)));
	});

	it('observeProviderMetrics captures Claude cacheWriteTokens from real Anthropic SSE without storing content or IDs', async (t) => {
		const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
		const { tmpdir } = await import('node:os');
		const { join } = await import('node:path');
		const { createAgyMetricsStore, observeProviderMetrics } = await import('../components/subscriptions/lib/antigravity-metrics-store.js');
		const dir = mkdtempSync(join(tmpdir(), 'claude-sse-metrics-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, 'metrics.json');
		const store = createAgyMetricsStore({ file });
		const body = sseResponse([
			{ type: 'message_start', message: { id: 'msg_secret_1', usage: { input_tokens: 40, cache_read_input_tokens: 2000, cache_creation_input_tokens: 650 } } },
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'secret claude reply' } },
			{ type: 'content_block_stop', index: 0 },
			{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 35 } },
			{ type: 'message_stop' },
		]).body;
		for await (const _ of observeProviderMetrics(streamAnthropic(body, () => {}), {
			sink: store.record,
			provider: 'claude',
			options: { sessionId: 'sess_claude_secret', model: 'claude-opus-5' },
			delegated: false,
		})) {}
		await store.flush();
		const raw = readFileSync(file, 'utf8');
		assert.doesNotMatch(raw, /msg_secret_1|sess_claude_secret|secret claude reply|claude-opus-5/u);
		const day = store.snapshot().days.find((d) => d.provider === 'claude');
		assert.ok(day);
		assert.equal(day.requests, 1);
		assert.equal(day.measured, 1);
		assert.equal(day.inputTokens, 40);
		assert.equal(day.cacheReadTokens, 2000);
		assert.equal(day.cacheWriteTokens, 650);
		assert.equal(day.outputTokens, 35);
	});
});
