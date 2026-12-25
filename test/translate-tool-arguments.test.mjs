// Strict Responses gateways (e.g. Muse) reject replayed tool calls whose
// `arguments` string is empty or invalid JSON (`"arguments" must be valid JSON`).
// Parameterless Claude tool calls previously closed with `arguments: ""`, which
// broke cross-provider turns when switching to Muse. Both origin (Anthropic SSE)
// and replay (Responses + Chat Completions) must guarantee valid JSON without
// re-serializing already-valid strings.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AnthropicStreamTranslator } from '../components/subscriptions/lib/translate/anthropic.js';
import { toChatMessages } from '../components/subscriptions/lib/translate/chat-completions.js';
import { toResponsesInput } from '../components/subscriptions/lib/translate/responses.js';

function toolHistory(argsList) {
	const content = argsList.map((args, i) => ({
		type: 'tool-call',
		id: `toolu_${i}`,
		name: i === 0 ? 'list_agents' : `tool_${i}`,
		arguments: args,
	}));
	const results = argsList.map((_, i) => ({
		role: 'tool',
		toolCallId: `toolu_${i}`,
		content: [{ type: 'text', text: 'ok' }],
	}));
	return [
		{ role: 'user', content: [{ type: 'text', text: 'go' }] },
		{ role: 'assistant', content },
		...results,
	];
}

test('toResponsesInput falls back to {} for empty, whitespace, non-string, or invalid JSON arguments', () => {
	const verbatim = '{"z": 1,  "a": [2, 3]}';
	const { input } = toResponsesInput(toolHistory(['', '   \n\t ', undefined, null, '{"broken":', verbatim]));
	const calls = input.filter((item) => item.type === 'function_call');
	assert.deepEqual(calls.map((c) => c.arguments), ['{}', '{}', '{}', '{}', '{}', verbatim]);
});

test('toChatMessages falls back to {} for empty, whitespace, non-string, or invalid JSON arguments', () => {
	const verbatim = '{"z": 1,  "a": [2, 3]}';
	const messages = toChatMessages(toolHistory(['', '   \n\t ', undefined, null, '{"broken":', verbatim]));
	const assistant = messages.find((m) => m.role === 'assistant');
	assert.deepEqual(assistant.tool_calls.map((c) => c.function.arguments), ['{}', '{}', '{}', '{}', '{}', verbatim]);
});

test('AnthropicStreamTranslator emits {} when a parameterless tool_use closes with empty or no deltas', () => {
	for (const withEmptyDelta of [true, false]) {
		const tr = new AnthropicStreamTranslator();
		const events = [
			{ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
			{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_empty', name: 'list_agents', input: {} } },
			...(withEmptyDelta ? [
				{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
				{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
			] : []),
			{ type: 'content_block_stop', index: 0 },
			{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
			{ type: 'message_stop' },
		];
		const chunks = events.flatMap((ev) => tr.push(ev));
		const end = chunks.find((c) => c.type === 'block-end');
		assert.equal(end.block.type, 'tool-call');
		assert.equal(end.block.arguments, '{}');
	}
});

test('AnthropicStreamTranslator preserves non-empty initial input and streamed input_json_delta verbatim', () => {
	const trInitial = new AnthropicStreamTranslator();
	const initialChunks = [
		{ type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_init', name: 'search', input: { filter: 'active' } } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
		{ type: 'message_stop' },
	].flatMap((ev) => trInitial.push(ev));
	assert.equal(initialChunks.find((c) => c.type === 'block-end').block.arguments, '{"filter":"active"}');

	const trStreamed = new AnthropicStreamTranslator();
	const streamedChunks = [
		{ type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_stream', name: 'read', input: {} } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path": ' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"a.js"}' } },
		{ type: 'content_block_stop', index: 0 },
		{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
		{ type: 'message_stop' },
	].flatMap((ev) => trStreamed.push(ev));
	assert.equal(streamedChunks.find((c) => c.type === 'block-end').block.arguments, '{"path": "a.js"}');
});
