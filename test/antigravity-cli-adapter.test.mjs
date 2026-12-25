import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCliAdapter} from '../components/subscriptions/lib/antigravity-cli-adapter.js';
const setup = run => createCliAdapter({list: async () => [{id:'gemini-4-hydrogen-medium', name:'Gemini 4 Hydrogen (Medium)'}], run});
test('Hydrogen is resolved from CLI and yields DSH text and finish', async () => {
  const adapter = setup(async options => { assert.equal(options.model, 'gemini-4-hydrogen-medium'); return 'OK'; });
  assert.deepEqual((await adapter.listModels('antigravity')).map(model => model.id), ['gemini-4-hydrogen']);
  assert.equal((await adapter.resolveModel('antigravity','gemini-4-hydrogen')).reasoning.defaultEffort,'medium');
  // Compaction sizes its budget from this; without it every mid-session switch fails.
  const resolved = await adapter.resolveModel('antigravity','gemini-4-hydrogen');
  assert.equal(resolved.context.contextWindow, 1048576);
  assert.equal(resolved.defaultMaxTokens, 32768);
  const chunks = await Array.fromAsync(adapter.stream({provider:'antigravity',model:'gemini-4-hydrogen'}));
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text,'OK');
  assert.equal(chunks.at(-1).reason.kind,'stop');
});
test('Google model aliases update cached list and resolved metadata without renaming the CLI catalog or wire ID', async () => {
  const provider = 'antigravity';
  const model = 'gemini-4-hydrogen';
  let alias = 'Meu Gemini';
  const adapter = createCliAdapter({
    list: async () => [{ id: `${model}-medium`, name: 'Gemini 4 Hydrogen (Medium)' }],
    modelName: (id, fallback) => id === model ? alias ?? fallback : fallback,
    run: async (options) => { assert.equal(options.model, `${model}-medium`); return 'OK'; },
  });
  assert.equal((await adapter.listModels(provider))[0].name, alias);
  assert.equal((await adapter.resolveModel(provider, `${model}-medium`)).name, alias);
  const prepared = await adapter.prepareCall(provider, model);
  assert.equal(prepared.model.id, model);
  assert.equal(prepared.model.name, alias);
  await Array.fromAsync(prepared.stream({ provider, model }));
  assert.equal((await adapter.listCatalog(provider))[0].name, 'Gemini 4 Hydrogen');
  alias = undefined;
  assert.equal((await adapter.listModels(provider))[0].name, 'Gemini 4 Hydrogen');
  assert.equal((await adapter.resolveModel(provider, model)).name, 'Gemini 4 Hydrogen');
});
test('quota error propagates after one call', async () => {
  let calls=0;
  const error=Object.assign(new Error('quota'),{code:'RATE_LIMIT'});
  const adapter=setup(async () => {calls++; throw error;});
  await assert.rejects(Array.fromAsync(adapter.stream({provider:'antigravity',model:'gemini-4-hydrogen'})), value => value === error);
  assert.equal(calls,1);
});

test('stale-if-error returns last known-good catalog on transient list failure and backs off', async () => {
  let clock = 1_000;
  let listCalls = 0;
  let shouldFail = false;
  const adapter = createCliAdapter({
    list: async () => {
      listCalls++;
      if (shouldFail) throw new Error('lookup daily-cloudcode-pa.googleapis.com: no such host');
      return [{ id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' }];
    },
    run: async () => 'OK',
    ttlMs: 300_000,
    failureBackoffMs: 15_000,
    now: () => clock,
  });

  // Initial cold fetch populates cache.
  const first = await adapter.listModels('antigravity');
  assert.deepEqual(first.map(m => m.id), ['gemini-4-hydrogen']);
  assert.equal(listCalls, 1);

  // Within TTL, cache is reused without calling list().
  clock += 100_000;
  await adapter.listModels('antigravity');
  assert.equal(listCalls, 1);

  // After TTL expires, transient failure falls back to stale cache.
  clock += 250_000;
  shouldFail = true;
  const stale = await adapter.listModels('antigravity');
  assert.deepEqual(stale.map(m => m.id), ['gemini-4-hydrogen']);
  assert.equal(listCalls, 2);

  // During failure backoff, subsequent calls reuse stale cache without retrying list().
  clock += 5_000;
  const resolved = await adapter.resolveModel('antigravity', 'gemini-4-hydrogen');
  assert.equal(resolved.id, 'gemini-4-hydrogen');
  assert.equal(listCalls, 2);

  // After backoff expires and network recovers, list() refreshes the catalog.
  clock += 20_000;
  shouldFail = false;
  await adapter.listModels('antigravity');
  assert.equal(listCalls, 3);
});

test('cold list failure with no cached catalog still propagates error', async () => {
  const adapter = createCliAdapter({
    list: async () => { throw new Error('DNS down'); },
    run: async () => 'OK',
  });
  await assert.rejects(adapter.listModels('antigravity'), /DNS down/);
});

test('Neon, Hydrogen, and Carbon advertise image input on ACP and stay text-only on stream-json', async () => {
  const rows = [
    { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
    { id: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
    { id: 'gemini-4-hydrogen-medium', name: 'Gemini Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-low', name: 'Gemini Hydrogen (Low)' },
    { id: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
    { id: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
  ];
  let acp = true;
  const adapter = createCliAdapter({
    list: async () => rows,
    supportsImages: () => acp,
    stream: async function* () {},
  });
  for (const list of [await adapter.listCatalog('antigravity'), await adapter.listModels('antigravity')]) {
    assert.deepEqual(list.map(m => m.id), ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon']);
    for (const model of list) {
      assert.deepEqual(model.inputModalities, ['text', 'image'], `${model.id} must advertise vision on ACP`);
    }
  }
  for (const id of ['gemini-4-neon', 'gemini-4-neon-xhigh', 'gemini-4-hydrogen', 'gemini-4-hydrogen-low', 'gemini-4-carbon', 'gemini-4-carbon-high']) {
    assert.deepEqual((await adapter.resolveModel('antigravity', id)).inputModalities, ['text', 'image'], `resolveModel(${id})`);
    assert.deepEqual((await adapter.prepareCall('antigravity', id)).model.inputModalities, ['text', 'image'], `prepareCall(${id})`);
  }
  // Switching to stream-json (compaction) updates modalities dynamically without clearing catalog cache.
  acp = false;
  for (const model of await adapter.listModels('antigravity')) {
    assert.deepEqual(model.inputModalities, ['text'], `${model.id} must report text-only when image transport is off`);
  }
  assert.deepEqual((await adapter.resolveModel('antigravity', 'gemini-4-neon')).inputModalities, ['text']);
  // Legacy CLI-only adapter without stream defaults to text-only.
  const cliOnly = createCliAdapter({ list: async () => rows, run: async () => 'OK' });
  for (const model of await cliOnly.listModels('antigravity')) {
    assert.deepEqual(model.inputModalities, ['text']);
  }
});
