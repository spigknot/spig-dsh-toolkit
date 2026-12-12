/**
 * Regression tests for the wire translators (BUG-06/17/18):
 *  - BUG-18: late tool-call `id`/`name` deltas in Chat Completions.
 *  - BUG-17: Responses `function_call` delivered only on `output_item.done`.
 *  - BUG-06: mid-stream Chat Completions error payloads must surface as a
 *    classified LlmError (never silent `[DONE]` success, never STREAM_CLOSED)
 *    so the pool failover classifier sees the real failure.
 * Every scenario runs against BOTH the standalone translate modules and the
 * mirrored regions inside the production bundle (`lib/index.js`).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	CONTEXT_WINDOW_EXCEEDED_CODE,
	EMPTY_RESPONSE_CODE,
	QUOTA_EXCEEDED_CODE,
	isContextWindowExceededError,
	isQuotaExceededError,
} from '@deepseek-ai/dsh-llm';
import { classifyPoolFailure } from '../components/subscriptions/lib/providers/pool-health.js';
import { parseSse } from '../components/subscriptions/lib/translate/sse.js';
import {
	ChatCompletionsStreamTranslator,
	streamChatCompletions,
} from '../components/subscriptions/lib/translate/chat-completions.js';
import { ResponsesStreamTranslator } from '../components/subscriptions/lib/translate/responses.js';

const bundle = readFileSync(new URL('../components/subscriptions/lib/index.js', import.meta.url), 'utf8');

function extractRegion(regionName) {
	const marker = `//#region ${regionName}`;
	const start = bundle.indexOf(marker);
	assert.notEqual(start, -1, `bundle region ${regionName} must exist in index.js`);
	const end = bundle.indexOf('//#endregion', start);
	assert.notEqual(end, -1, `bundle region ${regionName} must have a closing //#endregion`);
	return bundle.slice(start + marker.length, end);
}

class StubLlmError extends Error {
	constructor(message, code, extra = {}) {
		super(message);
		this.code = code;
		this.failure = { message, code, ...extra };
		Object.assign(this, extra);
	}
}

function bundledChat() {
	const region = extractRegion('src/translate/chat-completions.ts');
	const factory = new Function(
		'createHash', 'CONTEXT_WINDOW_EXCEEDED_CODE', 'EMPTY_RESPONSE_CODE', 'QUOTA_EXCEEDED_CODE',
		'ToolCallId', 'LlmError', 'isContextWindowExceededError', 'isQuotaExceededError', 'parseSse', 'withToolResultImages',
		`${region}\nreturn { ChatCompletionsStreamTranslator, streamChatCompletions };`,
	);
	return factory(
		createHash, CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, QUOTA_EXCEEDED_CODE,
		(id) => id, StubLlmError, isContextWindowExceededError, isQuotaExceededError, parseSse, (m) => m,
	);
}

function bundledResponses() {
	const region = extractRegion('src/translate/responses.ts');
	const factory = new Function(
		'createHash', 'CONTEXT_WINDOW_EXCEEDED_CODE', 'EMPTY_RESPONSE_CODE', 'QUOTA_EXCEEDED_CODE',
		'ToolCallId', 'LlmError', 'isQuotaExceededError', 'isContextWindowExceededError', 'parseSse', 'withToolResultImages',
		`${region}\nreturn { ResponsesStreamTranslator };`,
	);
	return factory(
		createHash, CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, QUOTA_EXCEEDED_CODE,
		(id) => id, StubLlmError, isQuotaExceededError, isContextWindowExceededError, parseSse, (m) => m,
	);
}

function sseStream(payloads) {
	const text = payloads.map((p) => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`).join('');
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text));
			controller.close();
		},
	});
}

async function collectChat(streamFn, payloads) {
	const out = [];
	for await (const chunk of streamFn(sseStream(payloads))) out.push(chunk);
	return out;
}

function errorShape(error) {
	return { message: error.message, code: error.code, failure: error.failure };
}

const lateToolCallEvents = [
	{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '' } }] }, finish_reason: null }] },
	{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_late_1', function: { name: 'read', arguments: '{"a":1}' } }] }, finish_reason: null }] },
	{ choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
];

function runChatEvents(Translator, events) {
	const tr = new Translator();
	return events.flatMap((ev) => [...tr.push(ev), ...tr.flush()]);
}

test('BUG-18: adopts a tool-call id/name that only arrive on a later delta', () => {
	const chunks = runChatEvents(ChatCompletionsStreamTranslator, lateToolCallEvents);
	const ended = chunks.filter((c) => c.type === 'block-end');
	assert.equal(ended.length, 1);
	assert.deepEqual(ended[0].block, { type: 'tool-call', id: 'call_late_1', name: 'read', arguments: '{"a":1}' });
	// The adoption must be published as a delta before/with the arguments, and
	// every later tool-call delta must carry the adopted id (never the empty one).
	const metaDelta = chunks.find((c) => c.type === 'tool-call-delta' && c.name === 'read');
	assert.ok(metaDelta, 'a tool-call-delta must publish the late name');
	assert.equal(metaDelta.id, 'call_late_1');
	const argsDelta = chunks.filter((c) => c.type === 'tool-call-delta').at(-1);
	assert.equal(argsDelta.id, 'call_late_1');
	assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
});

test('BUG-18: first-wins when a later delta conflicts on id/name', () => {
	const events = [
		{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_first', function: { name: 'read', arguments: '' } }] }, finish_reason: null }] },
		{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_other', function: { name: 'write', arguments: '{}' } }] }, finish_reason: null }] },
		{ choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
	];
	const chunks = runChatEvents(ChatCompletionsStreamTranslator, events);
	const ended = chunks.filter((c) => c.type === 'block-end');
	assert.deepEqual(ended[0].block, { type: 'tool-call', id: 'call_first', name: 'read', arguments: '{}' });
});

test('BUG-18 parity: bundled chat translator matches standalone on late id/name', () => {
	const bundled = bundledChat();
	assert.deepEqual(
		runChatEvents(bundled.ChatCompletionsStreamTranslator, lateToolCallEvents),
		runChatEvents(ChatCompletionsStreamTranslator, lateToolCallEvents),
	);
});

/* ---------------- BUG-17: Responses function_call only on output_item.done ---------------- */

function runResponsesEvents(Translator, events) {
	const tr = new Translator();
	return events.flatMap((ev) => tr.push(ev));
}

const doneOnlyEvents = [
	{ type: 'response.created', response: { id: 'resp_done' } },
	{ type: 'response.output_item.done', item: { id: 'fc_done', type: 'function_call', call_id: 'call_done_1', name: 'read', arguments: '{"x":2}' } },
	{ type: 'response.completed', response: { id: 'resp_done', status: 'completed', output: [{ id: 'fc_done', type: 'function_call', call_id: 'call_done_1', name: 'read', arguments: '{"x":2}' }], usage: { input_tokens: 10, output_tokens: 5 } } },
];

const deltaOpenedEvents = [
	{ type: 'response.function_call_arguments.delta', item_id: 'fc_d', delta: '{"y":1}' },
	{ type: 'response.output_item.done', item: { id: 'fc_d', type: 'function_call', call_id: 'call_delta_1', name: 'write', arguments: '{"y":1}' } },
	{ type: 'response.completed', response: { id: 'resp_d', status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 2 } } },
];

test('BUG-17: synthesizes a function_call delivered only on output_item.done', () => {
	const chunks = runResponsesEvents(ResponsesStreamTranslator, doneOnlyEvents);
	const ended = chunks.filter((c) => c.type === 'block-end');
	assert.deepEqual(ended.map((c) => c.block), [{ type: 'tool-call', id: 'call_done_1', name: 'read', arguments: '{"x":2}' }]);
	const metaDelta = chunks.find((c) => c.type === 'tool-call-delta');
	assert.equal(metaDelta.id, 'call_done_1');
	assert.equal(metaDelta.name, 'read');
	const finish = chunks.find((c) => c.type === 'finish');
	assert.equal(finish.reason.kind, 'tool-calls');
});

test('BUG-17: adopts call_id/name from done when the block was opened by an arguments delta', () => {
	const chunks = runResponsesEvents(ResponsesStreamTranslator, deltaOpenedEvents);
	const ended = chunks.filter((c) => c.type === 'block-end');
	assert.deepEqual(ended.map((c) => c.block), [{ type: 'tool-call', id: 'call_delta_1', name: 'write', arguments: '{"y":1}' }]);
	const finish = chunks.find((c) => c.type === 'finish');
	assert.equal(finish.reason.kind, 'tool-calls');
});

test('BUG-17 guard: a done function_call without call_id stays MALFORMED_RESPONSE', () => {
	const events = [
		{ type: 'response.output_item.done', item: { id: 'fc_bad', type: 'function_call', name: 'read', arguments: '{}' } },
		{ type: 'response.completed', response: { id: 'resp_bad', status: 'completed', output: [] } },
	];
	const chunks = runResponsesEvents(ResponsesStreamTranslator, events);
	const finish = chunks.find((c) => c.type === 'finish');
	assert.equal(finish.reason.kind, 'error');
	assert.equal(finish.reason.failure.code, 'MALFORMED_RESPONSE');
});

test('BUG-17 guard: added+delta+done does not duplicate streamed arguments', () => {
	const events = [
		{ type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read', arguments: '' } },
		{ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"a":1}' },
		{ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"a":1}' } },
		{ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1 } } },
	];
	const chunks = runResponsesEvents(ResponsesStreamTranslator, events);
	const ended = chunks.filter((c) => c.type === 'block-end');
	assert.deepEqual(ended.map((c) => c.block), [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"a":1}' }]);
	assert.equal(chunks.find((c) => c.type === 'finish').reason.kind, 'tool-calls');
});

test('BUG-17 parity: bundled responses translator matches standalone on done-only and delta-opened calls', () => {
	const bundled = bundledResponses();
	for (const events of [doneOnlyEvents, deltaOpenedEvents]) {
		assert.deepEqual(
			runResponsesEvents(bundled.ResponsesStreamTranslator, events),
			runResponsesEvents(ResponsesStreamTranslator, events),
		);
	}
});

/* ---------------- BUG-06: mid-stream Chat Completions errors ---------------- */

async function settleChat(streamFn, payloads) {
	const chunks = [];
	try {
		for await (const chunk of streamFn(sseStream(payloads))) chunks.push(chunk);
		return { chunks, error: null, thrown: null };
	} catch (error) {
		return { chunks, error: errorShape(error), thrown: error };
	}
}

function capturePushError(Translator, event) {
	const tr = new Translator();
	try {
		return { chunks: tr.push(event), thrown: null };
	} catch (error) {
		return { chunks: [], thrown: error };
	}
}

const quotaErrorPayload = { error: { message: 'You exceeded your current quota, please check your plan', type: 'insufficient_quota', param: null, code: 'insufficient_quota' } };
const overloadedErrorPayload = { error: { message: 'The server is overloaded', code: 'server_is_overloaded' } };
const rateLimitErrorPayload = { error: { message: 'slow down', code: 429, headers: { 'retry-after-ms': '317000' } } };

test('BUG-06: a mid-stream error followed by [DONE] throws instead of silently succeeding', async () => {
	const settled = await settleChat(streamChatCompletions, [quotaErrorPayload, '[DONE]']);
	assert.ok(settled.error, 'must throw, not resolve empty');
	assert.equal(settled.error.code, QUOTA_EXCEEDED_CODE);
	assert.equal(settled.error.message, 'You exceeded your current quota, please check your plan');
	assert.equal(classifyPoolFailure(settled.thrown, 'copilot').action, 'switch');
});

test('BUG-06: a mid-stream error at EOF keeps its SERVER classification (not STREAM_CLOSED)', async () => {
	const settled = await settleChat(streamChatCompletions, [overloadedErrorPayload]);
	assert.ok(settled.error, 'must throw');
	assert.equal(settled.error.code, 'SERVER');
	assert.notEqual(settled.error.code, 'STREAM_CLOSED');
	assert.equal(classifyPoolFailure(settled.thrown, 'copilot').action, 'switch');
});

test('BUG-06: numeric 429 carries RATE_LIMIT and the disclosed retry-after', async () => {
	const settled = await settleChat(streamChatCompletions, [rateLimitErrorPayload, '[DONE]']);
	assert.ok(settled.error, 'must throw');
	assert.equal(settled.error.code, 'RATE_LIMIT');
	assert.equal(settled.error.failure.providerRetryAfterMs, 317000);
	assert.equal(classifyPoolFailure(settled.thrown, 'copilot').action, 'switch');
});

test('BUG-06: an error chunk emits none of its deltas (no partial-content leak)', async () => {
	const payloads = [
		{ error: { message: 'boom', code: 'server_error' }, choices: [{ delta: { content: 'SECRET_TEXT' }, finish_reason: null }] },
		'[DONE]',
	];
	const settled = await settleChat(streamChatCompletions, payloads);
	assert.ok(settled.error, 'must throw');
	assert.equal(settled.error.code, 'SERVER');
	assert.deepEqual(settled.chunks, []);
});

test('BUG-06 guard: a normal text stream still completes', async () => {
	const chunks = await collectChat(streamChatCompletions, [
		{ choices: [{ delta: { content: 'hello' }, finish_reason: null }] },
		{ choices: [{ delta: {}, finish_reason: 'stop' }] },
		'[DONE]',
	]);
	assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'hello'));
	assert.equal(chunks.find((c) => c.type === 'finish').reason.kind, 'stop');
});

test('BUG-06 classification table: context, auth, rate-limit names, string and generic errors', () => {
	const cases = [
		{
			event: { error: { message: "This model's maximum context length is 32000 tokens", code: 'context_length_exceeded' } },
			code: CONTEXT_WINDOW_EXCEEDED_CODE,
			poolAction: 'throw',
		},
		{
			event: { error: { message: 'Incorrect API key provided', code: 401 } },
			code: 'AUTH',
			poolAction: 'switch',
			poolScope: 'account',
		},
		{
			event: { error: { message: 'Rate limit reached', code: 'rate_limit_exceeded', type: 'rate_limit_error' } },
			code: 'RATE_LIMIT',
			poolAction: 'switch',
		},
		{
			event: { error: 'upstream exploded' },
			code: 'SERVER',
			message: 'upstream exploded',
			poolAction: 'switch',
		},
		{
			event: { error: { type: 'server_error' } },
			code: 'SERVER',
			message: 'the provider reported a failed response',
			poolAction: 'switch',
		},
	];
	for (const { event, code, message, poolAction, poolScope } of cases) {
		const { thrown } = capturePushError(ChatCompletionsStreamTranslator, event);
		assert.ok(thrown, `expected a throw for ${JSON.stringify(event.error)}`);
		assert.equal(thrown.code, code, `for ${JSON.stringify(event.error)}`);
		if (message !== undefined) assert.equal(thrown.message, message);
		const classified = classifyPoolFailure(thrown, 'copilot');
		assert.equal(classified.action, poolAction, `pool action for ${code}`);
		if (poolScope !== undefined) assert.equal(classified.scope, poolScope);
	}
});

test('BUG-06 parity: bundled chat stream matches standalone on error+[DONE], error+EOF and 429', async () => {
	const bundled = bundledChat();
	for (const payloads of [
		[quotaErrorPayload, '[DONE]'],
		[overloadedErrorPayload],
		[rateLimitErrorPayload, '[DONE]'],
	]) {
		const standalone = await settleChat(streamChatCompletions, payloads);
		const bundledSettled = await settleChat(bundled.streamChatCompletions, payloads);
		assert.deepEqual(
			{ chunks: bundledSettled.chunks, error: bundledSettled.error },
			{ chunks: standalone.chunks, error: standalone.error },
		);
	}
});
