import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAggregatorAdapterClass } from '../components/subscriptions/lib/aggregator-adapter.js';

function fixture() {
  const sessions = { a: { mode: 'go' }, b: { mode: 'zen' } };
  let current = 'a';
  const reads = [];
  class Cache {
    async get(fetcher) { return this.rows ??= await fetcher(); }
    invalidate() { this.rows = undefined; }
    lastKnown() { return this.rows; }
  }
  const Adapter = createAggregatorAdapterClass({ LlmAdapter: class {}, LlmError: Error, ModelCatalogCache: Cache, mergeReasoning: () => undefined }, {
    id: 'opencode', name: 'OpenCode', acceptsModel: (s, id) => id.startsWith(s.mode + '/'),
    async fetchModels(session) { reads.push(session.mode); return [{ id: `${session.mode}/shared`, contextWindow: 64000, maxOutputTokens: 4096 }]; },
  });
  const adapter = new Adapter({ discovery: true, tokens: { peek: async key => sessions[key], session: async key => sessions[key], defaultAccount: async () => current } });
  return { adapter, reads, select: key => { current = key; } };
}

test('changing the default account cannot reuse a different billing lane’s model catalog', async () => {
  const { adapter, reads, select } = fixture();
  const go = await adapter.resolveModel('spig-opencode', 'go/shared');
  assert.equal(go.context.contextWindow, 64000);
  assert.equal(go.defaultMaxTokens, 4096);
  select('b');
  await assert.rejects(adapter.resolveModel('spig-opencode', 'go/shared'), /unavailable/);
  assert.equal((await adapter.resolveModel('spig-opencode', 'zen/shared')).id, 'zen/shared');
  assert.deepEqual(reads, ['go', 'zen']);
  adapter.clearAccountCatalog('a');
  assert.equal(adapter.lastKnownOwnModels('opencode', 'a').length, 0);
  assert.equal(adapter.lastKnownOwnModels('opencode', 'b')[0].id, 'zen/shared');
});

test('stream fixes its default account for the full request', async () => {
  const { adapter, select } = fixture();
  adapter.streamCore = async function* (_, key) { select('b'); yield key; };
  const streamed = [];
  for await (const value of adapter.stream({})) streamed.push(value);
  assert.deepEqual(streamed, ['a']);
});

test('a misplaced row in a cached catalog cannot authorize another billing lane', async () => {
  const { adapter } = fixture();
  adapter.catalogFor('a').rows = [{ id: 'zen/shared' }, { id: 'go/shared' }];
  assert.deepEqual((await adapter.listOwnModels('opencode', 'a')).map(row => row.id), ['go/shared']);
  await assert.rejects(adapter.findModel('a', 'zen/shared'), /unavailable/);
});

test('manual model overrides do not permit crossing billing lanes', async () => {
  const { adapter, reads } = fixture();
  adapter.options.discovery = false;
  adapter.options.models = [{ id: 'go/shared' }, { id: 'zen/shared' }];
  assert.deepEqual((await adapter.listOwnModels('opencode', 'a')).map(m => m.id), ['go/shared']);
  assert.deepEqual(await adapter.listOwnModels('opencode', 'absent'), []);
  await assert.rejects(adapter.findModel('a', 'zen/shared'), /unavailable/);
  assert.deepEqual(reads, []);
});
