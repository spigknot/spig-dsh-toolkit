import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { toChatTools } from '../components/subscriptions/lib/translate/chat-completions.js';
import { toAntigravityTools } from '../components/subscriptions/lib/translate/antigravity.js';
import { clampPromptCacheKey } from '../components/subscriptions/lib/translate/responses.js';
import { toAiStudioRequest } from '../components/subscriptions/lib/aistudio-provider.js';
import { serializeToolsCompact } from '../components/subscriptions/lib/antigravity-tool-bridge.js';
import { codexRequestBody } from '../components/subscriptions/lib/providers/codex.js';
import { grokRequestBody } from '../components/subscriptions/lib/providers/grok.js';
import { createCommandCodeAdapterClass } from '../components/subscriptions/lib/commandcode-provider.js';

const bundlePath = new URL('../components/subscriptions/lib/index.js', import.meta.url);
const bundle = readFileSync(bundlePath, 'utf8');

function extractRegion(regionName) {
	const marker = `//#region ${regionName}`;
	const start = bundle.indexOf(marker);
	assert.notEqual(start, -1, `bundle region ${regionName} must exist`);
	const end = bundle.indexOf('//#endregion', start);
	assert.notEqual(end, -1, `bundle region ${regionName} must have closing marker`);
	return bundle.slice(start + marker.length, end);
}

const unsortedTools = [
	{ name: 'zeta_tool', description: 'Zeta', parameters: { type: 'object', properties: {} } },
	{ name: 'alpha_tool', description: 'Alpha', parameters: { type: 'object', properties: {} } },
	{ name: 'mid_tool', description: 'Mid', parameters: { type: 'object', properties: {} } },
];

test('toChatTools sorts tools deterministically by name without mutating input (standalone + bundle)', () => {
	const copy = unsortedTools.map((t) => ({ ...t }));
	const out = toChatTools(copy);
	assert.deepEqual(out.map((t) => t.function.name), ['alpha_tool', 'mid_tool', 'zeta_tool']);
	assert.deepEqual(copy.map((t) => t.name), ['zeta_tool', 'alpha_tool', 'mid_tool']);

	const region = extractRegion('src/translate/chat-completions.ts');
	const bundledToChatTools = new Function(
		'createHash', 'CONTEXT_WINDOW_EXCEEDED_CODE', 'EMPTY_RESPONSE_CODE', 'ToolCallId', 'LlmError',
		'parseJsonText', 'isQuotaExceededError', 'isContextWindowExceededError',
		`${region}
return toChatTools;`,
	)(createHash, 'CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE', (id) => id, Error, JSON.parse, () => false, () => false);
	assert.deepEqual(bundledToChatTools(unsortedTools).map((t) => t.function.name), ['alpha_tool', 'mid_tool', 'zeta_tool']);
});

test('toAntigravityTools and toAiStudioRequest sort function declarations by name', () => {
	const out = toAntigravityTools(unsortedTools, 'gemini-2.5-pro');
	assert.deepEqual(out[0].functionDeclarations.map((d) => d.name), ['alpha_tool', 'mid_tool', 'zeta_tool']);

	const reqFallback = toAiStudioRequest({ model: 'gemini-2.5-pro', tools: unsortedTools }, [], { LlmError: Error });
	assert.deepEqual(reqFallback.tools[0].functionDeclarations.map((d) => d.name), ['alpha_tool', 'mid_tool', 'zeta_tool']);

	const region = extractRegion('src/translate/antigravity.ts');
	const bundledToAgyTools = new Function(
		'createHash', 'CONTEXT_WINDOW_EXCEEDED_CODE', 'EMPTY_RESPONSE_CODE', 'ToolCallId', 'LlmError',
		'parseJsonText', 'isQuotaExceededError', 'isContextWindowExceededError', 'AntigravityOutputImages', 'antigravityToolParameters',
		`${region}
return toAntigravityTools;`,
	)(createHash, 'CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE', (id) => id, Error, JSON.parse, () => false, () => false, class {}, (p) => p);
	assert.deepEqual(bundledToAgyTools(unsortedTools, 'gemini-2.5-pro')[0].functionDeclarations.map((d) => d.name), ['alpha_tool', 'mid_tool', 'zeta_tool']);
});

test('serializeToolsCompact produces identical catalog regardless of tool registration order', () => {
	const a = serializeToolsCompact(unsortedTools);
	const b = serializeToolsCompact([...unsortedTools].reverse());
	assert.deepEqual(a.names, ['alpha_tool', 'mid_tool', 'zeta_tool']);
	assert.equal(a.text, b.text);
	assert.equal(a.bytes, b.bytes);
});

test('codexRequestBody and grokRequestBody clamp prompt_cache_key <= 64 chars', () => {
	const longId = 'session-' + 'x'.repeat(120);
	const expected = clampPromptCacheKey(longId);
	assert.ok(expected && expected.length <= 64 && expected.startsWith('pck_'));

	const codexLong = codexRequestBody({ model: 'gpt-5', sessionId: longId }, { input: [] }, false);
	assert.equal(codexLong.prompt_cache_key, expected);
	const codexEmpty = codexRequestBody({ model: 'gpt-5', sessionId: '' }, { input: [] }, false);
	assert.equal('prompt_cache_key' in codexEmpty, false);

	const grokLong = grokRequestBody({ model: 'grok-4', sessionId: longId }, { input: [] });
	assert.equal(grokLong.prompt_cache_key, expected);
	const grokEmpty = grokRequestBody({ model: 'grok-4', sessionId: '' }, { input: [] });
	assert.equal('prompt_cache_key' in grokEmpty, false);

	assert.match(bundle, /function codexRequestBody[\s\S]{0,600}clampPromptCacheKey\(options\.sessionId\)/);
	assert.match(bundle, /function grokRequestBody[\s\S]{0,600}clampPromptCacheKey\(options\.sessionId\)/);
});

test('CommandCode Responses wire includes clamped prompt_cache_key and parallel_tool_calls', async () => {
	const sent = [];
	const Adapter = createCommandCodeAdapterClass({
		LlmAdapter: class {},
		LlmError: Error,
		ModelCatalogCache: class { constructor() {} lastKnown() { return undefined; } invalidate() {} get() { return undefined; } },
		idleWatchdog: (signal) => ({ signal, pulse() {}, stop() {} }),
		mapFetchFailure: (_label, e) => e,
		proxiedFetch: async (_url, init) => {
			sent.push(JSON.parse(init.body));
			return new Response('', { status: 200 });
		},
		resolveImages: async (m) => m,
		streamResponses: async function* () {},
		toResponsesInput: () => ({ instructions: 'sys', input: [] }),
		toResponsesTools: (tools) => tools,
		reconcileResponsesInputToolCalls: (input) => input,
		clampPromptCacheKey,
	});
	const adapter = new Adapter({
		models: [{ id: 'gpt-5', aggregatorWire: 'responses' }],
		tokens: {
			defaultAccount: async () => 'default',
			peek: async () => ({ accessToken: 'cc_k', authMode: 'api_key' }),
			session: async () => ({ accessToken: 'cc_k', authMode: 'api_key' }),
			listAccounts: async () => ['default'],
		},
	});
	const longId = 'cc-session-' + 'y'.repeat(100);
	for await (const _ of adapter.streamCore({ provider: 'spig-commandcode', model: 'gpt-5', messages: [], sessionId: longId, tools: unsortedTools }, 'default')) {}
	assert.equal(sent.length, 1);
	assert.equal(sent[0].prompt_cache_key, clampPromptCacheKey(longId));
	assert.ok(sent[0].prompt_cache_key.length <= 64);
	assert.equal(sent[0].parallel_tool_calls, true);
});
