// The gateway rejects `input[N].call_id` longer than 64 characters. Muse emits
// ~100-character ids, and a conversation that switched models replays them, so
// the shared translator must hand back legal ids for every provider that uses it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { toResponsesInput } from '../components/subscriptions/lib/translate/responses.js';

const LONG = 'call_rh1_' + 'a'.repeat(90);

function conversation(id) {
  return [
    { role: 'user', content: [{ type: 'text', text: 'run it' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id, name: 'read', arguments: '{"path":"a"}' }],
      source: { kind: 'model', provider: 'muse', model: 'muse-spark-1.3-contributor' },
    },
    { role: 'tool', content: [{ type: 'text', text: 'ok' }], toolCallId: id, source: { kind: 'tool', callId: id } },
  ];
}

test('toResponsesInput keeps every call_id within the 64-character gateway limit', () => {
  const { input } = toResponsesInput(conversation(LONG), undefined);
  const ids = input.filter((item) => item.call_id !== undefined).map((item) => item.call_id);
  assert.ok(ids.length >= 2, 'the call and its output are both present');
  for (const id of ids) assert.ok(id.length <= 64, `call_id too long: ${id.length}`);
});

test('toResponsesInput keeps the call and its output referring to the same id', () => {
  const { input } = toResponsesInput(conversation(LONG), undefined);
  const call = input.find((item) => item.type === 'function_call');
  const output = input.find((item) => item.type === 'function_call_output');
  assert.equal(call.call_id, output.call_id);
});

test('toResponsesInput leaves an already-legal id untouched', () => {
  const short = 'call_01a24a2f841773f08f44f8381d46c8a9';
  const { input } = toResponsesInput(conversation(short), undefined);
  const call = input.find((item) => item.type === 'function_call');
  assert.equal(call.call_id, short);
});

test('toResponsesInput is deterministic for the same over-long id', () => {
  const first = toResponsesInput(conversation(LONG), undefined).input.find((i) => i.type === 'function_call').call_id;
  const second = toResponsesInput(conversation(LONG), undefined).input.find((i) => i.type === 'function_call').call_id;
  assert.equal(first, second, 'a replayed history must not change ids between turns');
});
