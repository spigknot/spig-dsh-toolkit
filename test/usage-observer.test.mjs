import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { observeUsage, usageSink } from '../components/subscriptions/lib/usage-observer.js';

async function* from(chunks) { yield* chunks; }
const usage = { inputTokens: 11, outputTokens: 22, cacheReadTokens: 330 };
const good = [{ type: 'text-delta', text: 'hi' }, { type: 'usage', usage }, { type: 'finish', reason: { kind: 'stop' } }];
const run = (chunks, config) => Array.fromAsync(observeUsage(from(chunks), { provider: 'claude', ...config }));

test('one numeric sample per successful turn, also when the reader stops at finish', async () => {
  const samples = [];
  const options = { sessionId: 'secret-id', model: 'secret-model', reasoningEffort: 'secret-effort', messages: ['secret'] };
  for await (const chunk of observeUsage(from(good), { sink: s => samples.push(s), provider: 'claude', options, delegated: true })) if (chunk.type === 'finish') break;
  assert.equal(samples.length, 1);
  const [{ durationMs, requestedAt, trace, ...rest }] = samples;
  assert.deepEqual(rest, { provider: 'claude', transport: 'http', delegated: true, ...usage }, 'a count that was not reported is absent');
  assert.ok(durationMs >= 0 && Math.abs(Date.now() - requestedAt) < 5000);
  assert.doesNotMatch(JSON.stringify(samples), /secret/u);
  const again = async extra => { await run(good, { sink: s => samples.push(s), options: { ...options, ...extra } }); return samples.at(-1).trace; };
  assert.deepEqual(await again({}), trace, 'equal values stay comparable');
  const other = await again({ model: 'another' });
  assert.equal(other.conversation, trace.conversation);
  assert.notEqual(other.model, trace.model);
});

test('auxiliary, failed and aborted turns are not reported', async () => {
  const samples = [], sink = s => samples.push(s), aborted = AbortSignal.abort();
  const end = kind => [good[1], { type: 'finish', reason: { kind } }];
  for (const [chunks, options] of [[good, { purpose: 'title' }], [end('error'), {}], [end('aborted'), {}], [good.slice(0, 2), {}], [good, { signal: aborted }]]) await run(chunks, { sink, options });
  assert.deepEqual(samples, []);
});

test('the stream is the same with no listener, a dead one or a throwing one', async () => {
  const sinks = [undefined, usageSink({ get: () => undefined }), usageSink({ get: () => ({ record() { throw new Error('x'); } }) }), usageSink({ get() { throw new Error('disposed'); } })];
  for (const sink of sinks) assert.deepEqual(await run(good, { sink, options: {} }), good);
});

test('Subscriptions reports usage from all provider adapters and keeps no metrics of its own', () => {
  const read = f => readFileSync(new URL(`../components/subscriptions/lib/${f}`, import.meta.url), 'utf8');
  const host = read('index.js');
  assert.equal(host.match(/onMetrics: onUsage/gu).length, 11);
  for (const [file, provider] of [
    ['index.js', 'claude'], ['index.js', 'codex'], ['index.js', 'grok'], ['index.js', 'copilot'],
    ['providers/claude.js', 'claude'], ['providers/codex.js', 'codex'],
    ['providers/grok.js', 'grok'], ['providers/copilot.js', 'copilot'],
    ['muse-provider.js', 'muse'], ['commandcode-provider.js', 'commandcode'],
    ['opengateway-provider.js', 'opengateway'], ['opencode-provider.js', 'opencode'],
    ['aistudio-provider.js', 'aistudio'], ['liquid-provider.js', 'liquid'],
  ]) {
    assert.match(read(file), new RegExp(`observeUsage\\([\\s\\S]*?provider:\\s*['"]${provider}['"]`, 'u'), `${file} ${provider}`);
  }
  for (const file of ['index.js', 'client.js', 'auth/rpc.js']) assert.doesNotMatch(read(file), /agyMetrics|AgyMetrics|providerMetrics|agy-metrics\.json/u, file);
  for (const kept of ['agyToolBridge', 'agyTransport', 'agyPromptGuard']) assert.ok(read('client.js').includes(kept), kept);
});
