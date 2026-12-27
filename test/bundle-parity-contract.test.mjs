/**
 * Bundle parity contract for `components/subscriptions/lib/index.js`.
 *
 * The DSH host executes `components/subscriptions/lib/index.js`, which carries
 * inline Rollup regions alongside standalone `translate/*` and `providers/*`
 * files. This test exercises the actual code inside the bundle (not only the
 * standalone files) for every mirrored fix or TOOLKIT DIVERGENCE so a fix
 * applied to only one copy fails immediately.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';

const STUB_LLM_URL = 'data:text/javascript,' + encodeURIComponent([
	'export const CONTEXT_WINDOW_EXCEEDED_CODE = "CONTEXT_WINDOW_EXCEEDED";',
	'export const EMPTY_RESPONSE_CODE = "EMPTY_RESPONSE";',
	'export const QUOTA_EXCEEDED_CODE = "QUOTA_EXCEEDED";',
	'export const ToolCallId = (id) => id;',
	'export const ReasoningEffortId = (id) => id;',
	'export const isContextWindowExceededError = () => false;',
	'export const isQuotaExceededError = () => false;',
	'export const resolveRetryPolicy = (policy) => ({ retryableCodes: ["SERVER"], ...policy });',
	'export class LlmAdapter {}',
	'export class LlmError extends Error { constructor(msg, code) { super(msg); this.code = code; } }',
].join('\n'));

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '@deepseek-ai/dsh-llm') return { url: STUB_LLM_URL, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

const bundlePath = new URL('../components/subscriptions/lib/index.js', import.meta.url);
const bundle = readFileSync(bundlePath, 'utf8');

test('standalone subscription cards match bundled provider order, names and categories', () => {
	const cards = file => {
		const source = readFileSync(new URL(file, bundlePath), 'utf8');
		const rows = source.match(/const PROVIDERS = (\[[\s\S]*?\n\]);/u);
		assert.ok(rows);
		return new Function(`return ${rows[1]}`)();
	};
	const bundled = cards('./client.js');
	assert.equal(bundled.length, 12);
	assert.deepEqual(cards('./client/SubscriptionsSection.js'), bundled);
});

test('standalone subscription status matches bundled Codex and Antigravity settings', async () => {
	const raw = readFileSync(new URL('./auth/rpc.js', bundlePath), 'utf8');
	const invoke = async source => {
		const dispatch = new Function('PROVIDER_IDS', 'agyTransport', 'agyPromptGuard', 'agyToolBridge', 'agyFastMode', `${source}\nreturn dispatch;`)(
			['codex', 'antigravity'], () => 'acp', () => true, () => false, () => false);
		return dispatch({ status: async () => ({ accounts: [] }) }, null, null, null, 'status', {}, undefined,
			{ codexFastAllowed: () => true, codexRotationAllowed: () => false });
	};
	const bundled = await invoke(extractRegion('src/auth/rpc.ts'));
	assert.equal(bundled.value.providers.codex.fastAllowed, true);
	assert.equal(bundled.value.providers.antigravity.agyTransport, 'acp');
	assert.deepEqual(await invoke(raw.replace(/^import .*;$/gm, '').replace(/^export /gm, '')), bundled);
});

function extractRegion(regionName) {
	const marker = `//#region ${regionName}`;
	const start = bundle.indexOf(marker);
	assert.notEqual(start, -1, `bundle region ${regionName} must exist in index.js`);
	const end = bundle.indexOf('//#endregion', start);
	assert.notEqual(end, -1, `bundle region ${regionName} must have a closing //#endregion`);
	return bundle.slice(start + marker.length, end);
}

const standaloneAnthropic = await import('../components/subscriptions/lib/translate/anthropic.js');
const standaloneResponses = await import('../components/subscriptions/lib/translate/responses.js');
const standaloneChat = await import('../components/subscriptions/lib/translate/chat-completions.js');
const standaloneRateLimit = await import('../components/subscriptions/lib/providers/rate-limit.js');
const standaloneAccountPrefs = await import('../components/subscriptions/lib/providers/account-preferences.js');
const standalonePool = await import('../components/subscriptions/lib/providers/pool.js');

test('bundled src/translate/anthropic.ts matches standalone sanitizeAnthropicToolId and assembleAnthropicMessages', () => {
	const region = extractRegion('src/translate/anthropic.ts');
	const LlmError = class extends Error { constructor(msg, code) { super(msg); this.code = code; } };
	const bundled = new Function(
		'createHash', 'CONTEXT_WINDOW_EXCEEDED_CODE', 'EMPTY_RESPONSE_CODE', 'ToolCallId', 'LlmError',
		'parseJsonText', 'isQuotaExceededError', 'isContextWindowExceededError',
		`${region}\nreturn { sanitizeAnthropicToolId, assembleAnthropicMessages, toAnthropicTools, toAnthropicToolsDeferred, AnthropicStreamTranslator };`,
	)(createHash, 'CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE', (id) => id, LlmError, JSON.parse, () => false, () => false);

	const sampleIds = [
		'toolu_01ABC_def-99',
		'call_502eec11e94a42b7807f1855e7f4fadb',
		'call_260c8982bc7c42899ff4dc8d119dc0e3|fc_04ded117bb9e3496016b0374ed3eb887d2820ea2a0d0b4f73d',
		'call_rh1_4J2seo_sDQOOu3dY6TCrFyZj5ybdcIVcsAL2xY5oCJjaGn2KSewBQdIHIsi4bKDVTfTx44xGYOFM',
		'call with spaces & symbols:123/456',
		'',
	];
	for (const id of sampleIds) {
		const out = bundled.sanitizeAnthropicToolId(id);
		assert.equal(
			out,
			standaloneAnthropic.sanitizeAnthropicToolId(id),
			`bundled vs standalone sanitizeAnthropicToolId diverged for ${JSON.stringify(id)}`,
		);
		assert.ok(out.length > 0 && out.length <= 64, `sanitized id out of bounds: ${out.length}`);
		assert.match(out, /^[a-zA-Z0-9_-]+$/u);
	}

	const id1 = 'call_abc|fc_123';
	const id2 = 'call_def|fc_456';
	const messages = [
		{ role: 'user', content: [{ type: 'text', text: 'check' }] },
		{
			role: 'assistant',
			content: [
				{ type: 'tool-call', id: id1, name: 'read', arguments: '{"file_path":"a.js"}' },
				{ type: 'tool-call', id: id2, name: 'read', arguments: '{"file_path":"b.js"}' },
			],
		},
		{ role: 'tool', toolCallId: id1, content: [{ type: 'text', text: 'out1' }] },
		{ role: 'user', content: [{ type: 'tool-result', toolCallId: id2, content: [{ type: 'text', text: 'out2' }] }] },
	];
	assert.deepEqual(bundled.assembleAnthropicMessages(messages).messages, standaloneAnthropic.toAnthropicMessages(messages));

	const tools = [
		{ name: 'read', description: 'r', parameters: { type: 'object', properties: {} } },
		{ name: 'mcp__gh__list', description: 'g', parameters: { type: 'object', properties: {} } },
		{ name: 'bash', description: 'b', parameters: { type: 'object', properties: {} } },
	];
	assert.deepEqual(bundled.toAnthropicToolsDeferred(tools, { deferPatterns: [] }), standaloneAnthropic.toAnthropicTools(tools));
	const deferredBundled = bundled.toAnthropicToolsDeferred(tools, { deferPatterns: ['mcp__*'] });
	const deferredStandalone = standaloneAnthropic.toAnthropicToolsDeferred(tools, { deferPatterns: ['mcp__*'] });
	assert.deepEqual(deferredBundled, deferredStandalone);
	assert.equal(deferredBundled[0].name, 'tool_search_tool_regex');
	assert.equal(deferredBundled.find((t) => t.name === 'mcp__gh__list').defer_loading, true);
	assert.equal(deferredBundled.find((t) => t.name === 'read').defer_loading, undefined);

	const toolUseEvents = [
		{ type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_empty', name: 'list_agents', input: {} } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
		{ type: 'message_stop' },
	];
	const runAnthropic = (Ctor) => {
		const tr = new Ctor();
		return toolUseEvents.flatMap((ev) => tr.push(ev));
	};
	const sAnthropicChunks = runAnthropic(standaloneAnthropic.AnthropicStreamTranslator);
	const bAnthropicChunks = runAnthropic(bundled.AnthropicStreamTranslator);
	assert.deepEqual(bAnthropicChunks, sAnthropicChunks);
	assert.equal(bAnthropicChunks.find((c) => c.type === 'block-end').block.arguments, '{}');
});

test('bundled src/providers/rate-limit.ts matches standalone fail-fast quota wait defaults and policy', () => {
	const region = extractRegion('src/providers/rate-limit.ts');
	const bundled = new Function(
		'resolveRetryPolicy', 'QUOTA_EXCEEDED_CODE', 'LlmError',
		`${region}\nreturn { DEFAULT_RATE_LIMIT_MAX_WAIT_MS, DEFAULT_RATE_LIMIT_WAIT, DEFAULT_RETRY, resolveRateLimitWait, subscriptionRetryPolicy };`,
	)((policy) => ({ retryableCodes: ['SERVER'], ...policy }), 'QUOTA_EXCEEDED', Error);

	assert.deepEqual(bundled.subscriptionRetryPolicy(bundled.DEFAULT_RETRY, bundled.DEFAULT_RATE_LIMIT_WAIT, 'contract').retryableCodes, ['SERVER', 'STREAM_CLOSED']);
	assert.equal(bundled.DEFAULT_RATE_LIMIT_MAX_WAIT_MS, standaloneRateLimit.DEFAULT_RATE_LIMIT_MAX_WAIT_MS);
	assert.equal(bundled.DEFAULT_RATE_LIMIT_MAX_WAIT_MS, 120_000);
	assert.deepEqual({ ...bundled.DEFAULT_RATE_LIMIT_WAIT }, { ...standaloneRateLimit.DEFAULT_RATE_LIMIT_WAIT });
	assert.deepEqual(
		{ ...bundled.resolveRateLimitWait(undefined, 'contract') },
		{ ...standaloneRateLimit.resolveRateLimitWait(undefined, 'contract') },
	);
	assert.deepEqual(
		bundled.subscriptionRetryPolicy(bundled.DEFAULT_RETRY, bundled.DEFAULT_RATE_LIMIT_WAIT, 'contract'),
		standaloneRateLimit.subscriptionRetryPolicy(standaloneRateLimit.DEFAULT_RETRY, standaloneRateLimit.DEFAULT_RATE_LIMIT_WAIT, 'contract'),
	);
	assert.deepEqual(
		bundled.subscriptionRetryPolicy(bundled.DEFAULT_RETRY, bundled.resolveRateLimitWait({ wait: true, maxWaitMs: 600_000 }, 'contract'), 'contract'),
		standaloneRateLimit.subscriptionRetryPolicy(standaloneRateLimit.DEFAULT_RETRY, standaloneRateLimit.resolveRateLimitWait({ wait: true, maxWaitMs: 600_000 }, 'contract'), 'contract'),
	);
});

test('bundled src/translate/responses.ts matches standalone replayState, call_id normalization, and reconciliation', () => {
	const region = extractRegion('src/translate/responses.ts');
	const LlmError = class extends Error { constructor(msg, code) { super(msg); this.code = code; } };
	const bundled = new Function(
		'createHash', 'CONTEXT_WINDOW_EXCEEDED_CODE', 'EMPTY_RESPONSE_CODE', 'QUOTA_EXCEEDED_CODE', 'ToolCallId', 'LlmError',
		'isQuotaExceededError', 'isContextWindowExceededError', 'parseSse', 'withToolResultImages',
		`${region}
return { toResponsesInput, toResponsesTools, normalizeResponsesCallIds: normalizeResponsesCallIds$1, reconcileResponsesInputToolCalls, ResponsesStreamTranslator };`,
	)(createHash, 'CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE', 'QUOTA_EXCEEDED', (id) => id, LlmError, () => false, () => false, async function* () {}, (m) => m);

	const sseEvents = [
		{ type: 'response.created', response: { id: 'resp_1' } },
		{ type: 'response.output_item.done', item: { id: 'rs_resp1:rs_item1', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'ENC_BLOB_123' } },
		{ type: 'response.output_text.delta', item_id: 'rs_msg1', content_index: 0, delta: 'Vou checar.' },
		{ type: 'response.output_item.done', item: { id: 'rs_msg1', type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'Vou checar.' }] } },
		{ type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', call_id: 'call_short|fc_1', name: 'read', arguments: '' } },
		{ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"a":1}' },
		{ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call', call_id: 'call_short|fc_1', name: 'read', arguments: '{"a":1}' } },
		{ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 5 } } },
	];
	const run = (Ctor) => {
		const tr = new Ctor();
		return sseEvents.flatMap((ev) => tr.push(ev));
	};
	const standaloneChunks = run(standaloneResponses.ResponsesStreamTranslator);
	const bundledChunks = run(bundled.ResponsesStreamTranslator);
	assert.deepEqual(bundledChunks, standaloneChunks);

	const finish = standaloneChunks.find((c) => c.type === 'finish');
	assert.ok(finish.replayState, 'must emit replayState for encrypted reasoning and commentary phase');
	const messages = [
		{ role: 'user', content: [{ type: 'text', text: 'go' }] },
		{
			role: 'assistant',
			source: { kind: 'model', provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor', replayState: finish.replayState },
			content: [
				{ type: 'reasoning', text: '' },
				{ type: 'text', text: 'Vou checar.' },
				{ type: 'tool-call', id: 'call_short|fc_1', name: 'read', arguments: '{"a":1}' },
			],
		},
		{ role: 'tool', toolCallId: 'call_short|fc_1', content: [{ type: 'text', text: 'ok' }] },
	];
	const route = { provider: 'spig-opencode', model: 'go/muse-spark-1.3-contributor' };
	const sOut = standaloneResponses.toResponsesInput(messages, 'sys', undefined, route);
	const bOut = bundled.toResponsesInput(messages, 'sys', undefined, route);
	assert.deepEqual(bOut, sOut);
	assert.equal(bOut.input[1].type, 'reasoning');
	assert.equal(bOut.input[1].encrypted_content, 'ENC_BLOB_123');
	assert.equal(bOut.input[2].phase, 'commentary');
	assert.match(bOut.input[3].call_id, /^[A-Za-z0-9_-]{1,64}$/u);
	assert.equal(bOut.input[3].call_id, bOut.input[4].call_id);

	const unbalanced = [{ type: 'function_call', call_id: 'c1', name: 'x', arguments: '{}' }, { type: 'function_call_output', call_id: 'orphan', output: 'y' }];
	assert.deepEqual(bundled.reconcileResponsesInputToolCalls(unbalanced), standaloneResponses.reconcileResponsesInputToolCalls(unbalanced));

	const rawTools = [
		{ name: 'zebra', description: 'z', parameters: { type: 'object', properties: {} } },
		{ name: 'alpha', description: 'a', parameters: { type: 'object', properties: {} } },
		{ name: 'Alpha', description: 'A', parameters: { type: 'object', properties: {} } },
		{ name: 'beta', description: 'b', parameters: { type: 'object', properties: {} } },
	];
	const rawOrder = rawTools.map((t) => t.name);
	const sTools = standaloneResponses.toResponsesTools(rawTools, { strict: false });
	const bTools = bundled.toResponsesTools(rawTools, { strict: false });
	assert.deepEqual(bTools, sTools);
	assert.deepEqual(bTools.map((t) => t.name), ['Alpha', 'alpha', 'beta', 'zebra']);
	assert.deepEqual(rawTools.map((t) => t.name), rawOrder, 'toResponsesTools must not mutate caller tools');
	assert.deepEqual(bundled.toResponsesTools(rawTools), standaloneResponses.toResponsesTools(rawTools));

	const argMessages = [
		{ role: 'user', content: [{ type: 'text', text: 'check' }] },
		{
			role: 'assistant',
			content: [
				{ type: 'tool-call', id: 'toolu_1', name: 'list_agents', arguments: '' },
				{ type: 'tool-call', id: 'toolu_2', name: 'read', arguments: '{"z": 1,  "a": 2}' },
			],
		},
		{ role: 'tool', toolCallId: 'toolu_1', content: [{ type: 'text', text: 'ok' }] },
		{ role: 'tool', toolCallId: 'toolu_2', content: [{ type: 'text', text: 'ok' }] },
	];
	const sArgsOut = standaloneResponses.toResponsesInput(argMessages);
	const bArgsOut = bundled.toResponsesInput(argMessages);
	assert.deepEqual(bArgsOut, sArgsOut);
	const fnCalls = bArgsOut.input.filter((item) => item.type === 'function_call');
	assert.equal(fnCalls[0].arguments, '{}');
	assert.equal(fnCalls[1].arguments, '{"z": 1,  "a": 2}');
});

test('bundled src/translate/chat-completions.ts matches standalone call_id normalization and reasoning_content replay', () => {
	const region = extractRegion('src/translate/chat-completions.ts');
	const LlmError = class extends Error { constructor(msg, code) { super(msg); this.code = code; } };
	const bundled = new Function(
		'createHash', 'EMPTY_RESPONSE_CODE', 'ToolCallId', 'LlmError', 'parseSse', 'withToolResultImages',
		`${region}
return { toChatMessages, normalizeChatCallIds: normalizeChatCallIds$1 };`,
	)(createHash, 'EMPTY_RESPONSE', (id) => id, LlmError, async function* () {}, (m) => m);

	const longId = 'call_rh1_' + 'x'.repeat(80);
	const pipeId = 'call_abc|fc_123';
	const messages = [
		{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
		{
			role: 'assistant',
			content: [
				{ type: 'reasoning', text: 'thinking step' },
				{ type: 'text', text: 'checking' },
				{ type: 'tool-call', id: longId, name: 'read', arguments: '{}' },
				{ type: 'tool-call', id: pipeId, name: 'read', arguments: '{}' },
			],
		},
		{ role: 'tool', toolCallId: longId, content: [{ type: 'text', text: 'r1' }] },
		{ role: 'tool', toolCallId: pipeId, content: [{ type: 'text', text: 'r2' }] },
	];
	const opts = { reasoningField: 'reasoning_content' };
	const sOut = standaloneChat.toChatMessages(messages, 'sys', opts);
	const bOut = bundled.toChatMessages(messages, 'sys', opts);
	assert.deepEqual(bOut, sOut);
	assert.equal(bOut[2].reasoning_content, 'thinking step');
	for (const tc of bOut[2].tool_calls) assert.match(tc.id, /^[A-Za-z0-9_-]{1,64}$/u);
	assert.equal(bOut[2].tool_calls[0].id, bOut[3].tool_call_id);
	assert.equal(bOut[2].tool_calls[1].id, bOut[4].tool_call_id);

	const argMessages = [
		{ role: 'user', content: [{ type: 'text', text: 'check' }] },
		{
			role: 'assistant',
			content: [
				{ type: 'tool-call', id: 'toolu_1', name: 'list_agents', arguments: '' },
				{ type: 'tool-call', id: 'toolu_2', name: 'read', arguments: '{"z": 1,  "a": 2}' },
			],
		},
		{ role: 'tool', toolCallId: 'toolu_1', content: [{ type: 'text', text: 'ok' }] },
		{ role: 'tool', toolCallId: 'toolu_2', content: [{ type: 'text', text: 'ok' }] },
	];
	const sChatArgs = standaloneChat.toChatMessages(argMessages);
	const bChatArgs = bundled.toChatMessages(argMessages);
	assert.deepEqual(bChatArgs, sChatArgs);
	assert.equal(bChatArgs[1].tool_calls[0].function.arguments, '{}');
	assert.equal(bChatArgs[1].tool_calls[1].function.arguments, '{"z": 1,  "a": 2}');
});

test('every TOOLKIT DIVERGENCE region inside index.js is explicitly covered by a bundle contract test', () => {
	const guardedRegions = new Set([
		'src/providers/rate-limit.ts',
		'src/translate/anthropic.ts',
		'src/provider-settings.ts',
		'src/index.ts',
	]);
	const regionPattern = /\/\/#region ([^\r\n]+)([\s\S]*?)\/\/#endregion/gu;
	const unguarded = [];
	for (const match of bundle.matchAll(regionPattern)) {
		const [, name, body] = match;
		if (body.includes('TOOLKIT DIVERGENCE') && !guardedRegions.has(name.trim())) {
			unguarded.push(name.trim());
		}
	}
	assert.deepEqual(unguarded, [], `Unguarded TOOLKIT DIVERGENCE regions in index.js: ${unguarded.join(', ')}`);
});

test('index.js imports external Antigravity and lifecycle modules directly', () => {
	const head = bundle.slice(0, 1500);
	for (const spec of [
		'./antigravity-cli-adapter.js',
		'./antigravity-acp-transport.js',
		'./antigravity-cli-local.js',
		'./lifecycle-journal.js',
	]) {
		assert.ok(head.includes(spec), `index.js must import ${spec} from its external single-source module`);
	}
	assert.match(bundle, /createAcpTransport\(\{[^\n]+onBudget: agyBudgetLog/u, 'the mounted route must use the structured journal sink');
	assert.match(bundle, /createAcpTransport\(\{[^\n]+resolveAttachments[^\n]+resolveImages/u, 'the mounted ACP route must wire DSH attachment resolution');
	assert.match(bundle, /supportsImages:\s*\(\)\s*=>\s*agyTransport\(\)\s*===\s*"acp"/u, 'Antigravity CLI adapter must advertise vision whenever ACP transport is active');
});

test('bundled src/providers/account-preferences.ts matches standalone direct default routing when rotation is off', async () => {
	const region = extractRegion('src/providers/account-preferences.ts');
	const LlmAdapter = class {};
	const LlmError = class extends Error { constructor(msg, code) { super(msg); this.code = code; } };
	const withAbortSignal = (fn) => fn();
	const withTimeout = (fn) => fn(undefined);
	const streamAccountWithReplay = async function* (adapter, options, account, model = options.model) {
		yield* adapter.streamAccount({ ...options, model }, account);
	};
	const bundled = new Function(
		'LlmAdapter', 'LlmError', 'DISCOVERY_TIMEOUT_MS', 'withAbortSignal', 'withTimeout', 'streamAccountWithReplay',
		`${region}
return { AccountPreferencesAdapter, accountAllowsPool };`,
	)(LlmAdapter, LlmError, 5000, withAbortSignal, withTimeout, streamAccountWithReplay);

	for (const [label, AdapterClass] of [
		['standalone', standaloneAccountPrefs.AccountPreferencesAdapter],
		['bundled', bundled.AccountPreferencesAdapter],
	]) {
		const used = [];
		let poolEnabledMode = false;
		const catalogs = {
			'team-default': [{ provider: 'codex', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }],
			'plus-secondary': [
				{ provider: 'codex', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
				{ provider: 'codex', id: 'secondary-only', name: 'Secondary Only' },
			],
		};
		const rawAdapter = {
			providerInfo: (p) => ({ id: p, name: 'Codex' }),
			providerRetryPolicy: () => ({}),
			listOwnModels: async (_p, account) => catalogs[account] ?? [],
			resolveOwnModel: async (p, model, account) => ({ provider: p, id: model, name: `${account}:${model}` }),
			streamAccount: async function* (options, account) {
				used.push({ account, model: options.model });
				yield { type: 'text-delta', text: account };
			},
		};
		const settings = {
			get: () => ({
				accounts: {
					// Simulates stale poolModels allowlist and poolEnabled: false on the selected default account.
					'team-default': { poolEnabled: false, poolModels: ['gpt-6.2-astra'] },
					'plus-secondary': { independentEntry: true },
				},
			}),
			visible: () => true,
			modelName: (_p, _id, name) => name,
		};
		const fakePool = { owns: async () => false, modelsForProvider: async () => [] };
		const route = new AdapterClass({
			provider: 'codex',
			adapter: rawAdapter,
			settings,
			pool: () => (poolEnabledMode ? fakePool : undefined),
			accounts: async () => [
				{ key: 'team-default', label: 'team' },
				{ key: 'plus-secondary', label: 'plus' },
			],
		});

		// 1. Rotation OFF: default account MUST be used directly even when poolModels/poolEnabled exclude it.
		const prepared = await route.prepareCall('codex', 'gpt-6.3-astra');
		assert.equal(prepared.model.name, 'team-default:gpt-6.3-astra', `${label}: prepareCall must resolve default account`);
		const chunks = await Array.fromAsync(prepared.stream({ provider: 'codex', model: 'gpt-6.3-astra', messages: [] }));
		assert.deepEqual(chunks, [{ type: 'text-delta', text: 'team-default' }], `${label}: prepared.stream must use default account`);
		const directChunks = await Array.fromAsync(route.stream({ provider: 'codex', model: 'gpt-6.3-astra', messages: [] }));
		assert.deepEqual(directChunks, [{ type: 'text-delta', text: 'team-default' }], `${label}: stream must use default account`);
		assert.deepEqual(used, [
			{ account: 'team-default', model: 'gpt-6.3-astra' },
			{ account: 'team-default', model: 'gpt-6.3-astra' },
		], `${label}: must never fall back to secondary account when rotation is off`);

		// 2. Rotation OFF: model missing on default account must fail NO_ADAPTER instead of silently using secondary.
		await assert.rejects(() => route.prepareCall('codex', 'secondary-only'), /Account route unavailable/u, `${label}: prepareCall must not fall back`);
		await assert.rejects(() => Array.fromAsync(route.stream({ provider: 'codex', model: 'secondary-only', messages: [] })), /Account route unavailable/u, `${label}: stream must not fall back`);

		// 3. Rotation OFF: listModels exposes default account models (ignoring poolModels) + independent entries only.
		const listedOff = (await route.listModels('codex')).map((m) => m.id);
		assert.ok(listedOff.includes('gpt-6.3-astra'), `${label}: default model must stay listed with rotation off`);
		assert.ok(!listedOff.includes('secondary-only'), `${label}: secondary-only model must not appear in shared list with rotation off`);
		assert.ok(listedOff.includes('~account:plus-secondary:secondary-only'), `${label}: independent entry must remain listed`);

		// 4. Rotation ON: pool policy still governs pooled fallback.
		poolEnabledMode = true;
		used.length = 0;
		const pooledChunks = await Array.fromAsync(route.stream({ provider: 'codex', model: 'gpt-6.3-astra', messages: [] }));
		assert.deepEqual(pooledChunks, [{ type: 'text-delta', text: 'plus-secondary' }], `${label}: pooled fallback still respects poolEnabled/poolModels`);
	}
});

test('PoolAdapter.clearSticky clears only the target provider in standalone and bundled index.js', () => {
	const region = extractRegion('src/providers/pool.ts');
	const LlmAdapter = class {};
	const bundled = new Function(
		'LlmAdapter', 'LlmError', 'EMPTY_RESPONSE_CODE', 'QUOTA_EXCEEDED_CODE', 'poolKey', 'accountKey', 'classifyPoolFailure', 'memberKey', 'llmErrorFromFailure', 'withAbortSignal', 'streamAccountWithReplay',
		`${region}
return { PoolAdapter };`,
	)(LlmAdapter, Error, 'EMPTY_RESPONSE', 'QUOTA_EXCEEDED', (p, m) => `${p}/${m}`, (p, a) => `${p}/${a}`, () => ({ action: 'throw' }), (p, a, m) => `${p}/${a}/${m}`, (f) => new Error(f.message), (fn) => fn(), async function* () {});

	for (const [label, PoolClass] of [
		['standalone', standalonePool.PoolAdapter],
		['bundled', bundled.PoolAdapter],
	]) {
		const pool = new PoolClass({ adapters: {}, tiers: {}, families: async () => new Map(), onWarn: () => {} });
		pool.remember('gpt-6.3-astra', 's1', { provider: 'codex', account: 'acc/plus', model: 'gpt-6.3-astra' });
		pool.remember('claude-opus', 's1', { provider: 'claude', account: 'acc-claude', model: 'claude-opus' });
		assert.equal(pool.servingAccount('codex', 's1', 'gpt-6.3-astra'), 'acc/plus');
		assert.equal(pool.servingAccount('codex', 's2', 'gpt-6.3-astra'), undefined);
		assert.equal(pool.servingAccount('claude', 's1', 'gpt-6.3-astra'), undefined);
		pool.clearSticky('codex');
		assert.equal(pool.servingAccount('codex', 's1', 'gpt-6.3-astra'), undefined);
		assert.equal(pool.sticky.has('s1|gpt-6.3-astra'), false, `${label}: codex sticky must be cleared`);
		assert.equal(pool.sticky.has('s1|claude-opus'), true, `${label}: other provider sticky must stay`);
	}
});

test('PoolAdapter.confirmServing skips onServing when prior === account in standalone and bundled index.js', async () => {
	const region = extractRegion('src/providers/pool.ts');
	const { orderedAccounts } = await import('../components/subscriptions/lib/providers/pool-family.js');
	const LlmAdapter = class {};
	const bundled = new Function(
		'LlmAdapter', 'LlmError', 'EMPTY_RESPONSE_CODE', 'QUOTA_EXCEEDED_CODE', 'poolKey', 'accountKey', 'classifyPoolFailure', 'memberKey', 'llmErrorFromFailure', 'withAbortSignal', 'streamAccountWithReplay', 'orderedAccounts',
		`${region}
return { PoolAdapter };`,
	)(LlmAdapter, Error, 'EMPTY_RESPONSE', 'QUOTA_EXCEEDED', (p, m) => `${p}/${m}`, (p, a) => `${p}/${a}`, () => ({ action: 'throw' }), (p, a, m) => `${p}/${a}/${m}`, (f) => new Error(f.message), (fn) => fn(), async function* () {}, orderedAccounts);

	for (const [label, PoolClass] of [
		['standalone', standalonePool.PoolAdapter],
		['bundled', bundled.PoolAdapter],
	]) {
		const changes = [];
		const members = ['a', 'b'].map((account) => ({ provider: 'claude', account, model: 'm' }));
		const pool = new PoolClass({
			adapters: {},
			rotationFor: () => ({ accountOrder: ['b', 'a'], rotationAtPercent: 95, rotationNextMaxPercent: 95 }),
			onServing: async (...args) => { changes.push(args); },
			onWarn: () => {},
		});
		pool.remember('m', 's1', members[0]);
		await pool.confirmServing({ sessionId: 's1', model: 'm' }, members, members[0]);
		assert.deepEqual(changes, [], `${label}: same serving account must not invoke onServing`);
		await pool.confirmServing({ sessionId: 's1', model: 'm' }, members, members[1]);
		assert.deepEqual(changes, [['claude', 'a', 'b']], `${label}: real switch must invoke onServing`);
	}
});

test('standalone subscriptions-rpc syncAccountOrder and rosterMembershipChanged match bundled client.js', async () => {
	const standaloneRpc = await import('../components/subscriptions/lib/client/subscriptions-rpc.js');
	const clientSource = readFileSync(new URL('./client.js', bundlePath), 'utf8');
	const start = clientSource.indexOf('function syncAccountOrder(');
	const end = clientSource.indexOf('var SubscriptionsAuthError =', start);
	assert.ok(start !== -1 && end > start, 'syncAccountOrder must exist in client.js');
	const bundledRpc = new Function(`${clientSource.slice(start, end)}
return { syncAccountOrder, rosterMembershipChanged };`)();

	for (const [label, api] of [['standalone', standaloneRpc], ['bundled', bundledRpc]]) {
		const view = { provider: 'codex', accounts: [
			{ key: 'a', isDefault: true, account: 'a@x', usage: { windows: [] } },
			{ key: 'b', isDefault: false, account: 'b@x', usage: { windows: [] } },
		] };
		// No change preserves identity.
		assert.equal(api.syncAccountOrder(view, { accounts: [{ key: 'a', isDefault: true }, { key: 'b', isDefault: false }] }), view, `${label}: unchanged identity`);
		// Same pinned order, remote default switched a -> b.
		const pinned = api.syncAccountOrder(view, { accounts: [{ key: 'a', isDefault: false }, { key: 'b', isDefault: true }] });
		assert.deepEqual(pinned.accounts.map((r) => [r.key, r.isDefault]), [['a', false], ['b', true]], `${label}: pinned default sync`);
		assert.equal(pinned.accounts[0].usage, view.accounts[0].usage, `${label}: preserves usage object`);
		// Reordered + default switched.
		const reordered = api.syncAccountOrder(view, { accounts: [{ key: 'b', isDefault: true }, { key: 'a', isDefault: false }] });
		assert.deepEqual(reordered.accounts.map((r) => [r.key, r.isDefault]), [['b', true], ['a', false]], `${label}: reordered default sync`);
		// Length mismatch returns original view.
		assert.equal(api.syncAccountOrder(view, { accounts: [{ key: 'b', isDefault: true }] }), view, `${label}: length mismatch`);
		// Roster membership change detection.
		assert.equal(api.rosterMembershipChanged({ codex: { accounts: [{ key: 'a' }, { key: 'b' }] } }, { codex: { accounts: [{ key: 'b' }] } }), true, `${label}: logout detected`);
		assert.equal(api.rosterMembershipChanged({ codex: { accounts: [{ key: 'a' }, { key: 'b' }] } }, { codex: { accounts: [{ key: 'b' }, { key: 'a' }] } }), false, `${label}: reorder only`);
	}
});

test('the default Codex prompt keeps its exact value but is never contiguous in source', () => {
	// Google answers a bare 429 when a conversation contains this identity line,
	// so merely reading these files would block an Antigravity session.
	// See docs/ANTIGRAVITY-DIAGNOSTICO.md. Keep the line split here as well.
	const identity = ['You are', 'Codex, a coding agent based on GPT-5.'].join(' ');
	for (const file of ['index.js', 'providers/codex.js']) {
		const source = readFileSync(new URL(`../components/subscriptions/lib/${file}`, import.meta.url), 'utf8');
		const [, expression] = /const DEFAULT_CODEX_INSTRUCTIONS = ([\s\S]*?);\r?\n/u.exec(source);
		assert.equal(new Function(`return ${expression}`)(), `${identity} Help the user with their software engineering tasks.`, file);
		assert.ok(!source.includes(identity.slice(0, 13)), `${file} must keep the identity line split`);
	}
});
