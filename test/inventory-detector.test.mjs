import test from 'node:test';
import assert from 'node:assert/strict';

import { detectLegacyConflict, enabledBundles } from '../src/core/conflict-detector.js';

const signal = () => new AbortController().signal;

test('inventory: rc.5 fallback retains a Loader entry independently of bundle selection', async () => {
  const result = await enabledBundles(ctxWithManager({
    listBundles: () => [{ name: 'legacy-holder', enabled: false, rows: [
      { rowId: 'r1', moduleName: 'dsh-web-mobile', entryId: 'e1' },
      { rowId: 'r2', moduleName: 'only-declared' },
    ] }],
  }), signal());
  assert.deepEqual(result, { status: 'confirmed', names: ['dsh-web-mobile'] });
});
const ctxWithManager = (manager) => ({ get: (key) => (key === 'pluginManager' ? manager : undefined) });
const mobileLike = { id: 'mobile', legacyPluginNames: ['dsh-web-mobile'], inventoryRequired: true };

test('inventory: confirmed empty is distinct from an absent manager', async () => {
  const confirmed = await enabledBundles(
    ctxWithManager({ listPlugins: async () => [{ moduleName: 'other', enabled: true }] }),
    signal(),
  );
  assert.deepEqual(confirmed, { status: 'confirmed', names: ['other'] });

  const empty = await enabledBundles(ctxWithManager({ listPlugins: async () => [] }), signal());
  assert.deepEqual(empty, { status: 'confirmed', names: [] });

  const absent = await enabledBundles({ get: () => undefined }, signal());
  assert.equal(absent.status, 'unknown');
  assert.equal(absent.reason, 'unavailable');
  assert.deepEqual(absent.names, []);
  assert.match(absent.message, /pluginManager|inventory/i);
});

test('inventory: listPlugins failure falls back to listBundles, both failing is unknown/error', async () => {
  const fallback = await enabledBundles(
    ctxWithManager({
      listPlugins: async () => { throw new Error('plugins boom'); },
      listBundles: async () => [{ name: 'legacy-x', enabled: true }, { name: 'legacy-off', enabled: false }],
    }),
    signal(),
  );
  assert.deepEqual(fallback, { status: 'confirmed', names: ['legacy-x'] });

  const failed = await enabledBundles(
    ctxWithManager({
      listPlugins: async () => { throw new Error('plugins boom'); },
      listBundles: async () => { throw new Error('bundles boom'); },
    }),
    signal(),
  );
  assert.equal(failed.status, 'unknown');
  assert.equal(failed.reason, 'error');
  assert.equal(failed.message, 'Plugin inventory failed.');
});

test('inventory: a synthetic manager error never leaks into the unavailable message', async () => {
  const secret = 'BOOM at C:\\Users\\segredo\\token=abc123 exploded';
  const result = await enabledBundles(
    ctxWithManager({
      listPlugins: async () => { throw new Error(secret); },
      listBundles: async () => { throw new Error(secret); },
    }),
    signal(),
  );
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'error');
  assert.ok(!result.message.includes(secret), 'raw error text must not leak');
  assert.ok(!result.message.includes('segredo') && !result.message.includes('token='), 'no paths or secrets in the message');
  assert.equal(result.message, 'Plugin inventory failed.');

  const conflict = detectLegacyConflict({}, mobileLike, result);
  assert.equal(conflict.unavailable.message, 'Plugin inventory failed.');
});

test('inventory: timeout is unknown, and a late result is reported once via onLateResult', async () => {
  let release;
  const late = [];
  const result = await enabledBundles(
    ctxWithManager({ listPlugins: () => new Promise((resolve) => { release = resolve; }) }),
    signal(),
    { timeoutMs: 20, onLateResult: (r) => late.push(r) },
  );
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'timeout');
  assert.deepEqual(late, []);

  release([{ moduleName: 'dsh-web-mobile', enabled: true }]);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(late, [{ status: 'confirmed', names: ['dsh-web-mobile'] }]);
});

test('inventory: abort settles unknown/aborted and a late success does not fire onLateResult', async () => {
  const controller = new AbortController();
  let release;
  const late = [];
  const pending = enabledBundles(
    ctxWithManager({ listPlugins: () => new Promise((resolve) => { release = resolve; }) }),
    controller.signal,
    { timeoutMs: 5000, onLateResult: (r) => late.push(r) },
  );
  controller.abort();
  const result = await pending;
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'aborted');

  release([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(late, []);
});

test('conflict: proven legacy wins over unknown inventory; unknown without proof is unavailable, not conflict', () => {
  const unknown = { status: 'unknown', reason: 'timeout', names: [], message: 'Inventory timed out.' };

  const provenByInventory = detectLegacyConflict({}, mobileLike, { status: 'confirmed', names: ['dsh-web-mobile'] });
  assert.equal(provenByInventory.hasConflict, true);
  assert.deepEqual(provenByInventory.conflictingPlugins, ['dsh-web-mobile']);
  assert.equal(provenByInventory.inventoryStatus, 'confirmed');

  const confirmedEmpty = detectLegacyConflict({}, mobileLike, { status: 'confirmed', names: [] });
  assert.equal(confirmedEmpty.hasConflict, false);
  assert.equal(confirmedEmpty.inventoryStatus, 'confirmed');
  assert.equal(confirmedEmpty.unavailable, undefined);

  const unknownNoProof = detectLegacyConflict({}, mobileLike, unknown);
  assert.equal(unknownNoProof.hasConflict, false);
  assert.equal(unknownNoProof.inventoryStatus, 'unknown');
  assert.deepEqual(unknownNoProof.unavailable, { reason: 'timeout', message: 'Inventory timed out.', retryable: true });

  // Direct legacy callers passing a plain names array keep the old confirmed semantics.
  const plainArray = detectLegacyConflict({}, mobileLike, ['dsh-web-mobile']);
  assert.equal(plainArray.hasConflict, true);
  const plainEmpty = detectLegacyConflict({}, mobileLike, []);
  assert.equal(plainEmpty.hasConflict, false);
  assert.equal(plainEmpty.inventoryStatus, 'confirmed');
});

test('conflict: legacy proven in the live Cordis registry is a conflict even when inventory is unknown', () => {
  const registry = new Map([[{ name: 'dsh-web-mobile' }, { disposed: false, runtime: { name: 'dsh-web-mobile' } }]]);
  const ctx = { [Symbol.for('cordis.root')]: { registry } };
  const result = detectLegacyConflict(ctx, mobileLike, { status: 'unknown', reason: 'error', names: [], message: 'boom' });
  assert.equal(result.hasConflict, true);
  assert.deepEqual(result.conflictingPlugins, ['dsh-web-mobile']);
  assert.equal(result.inventoryStatus, 'unknown');
});

test('inventory: malformed listPlugins payloads are unknown, never confirmed empty', async () => {
  const malformed = [
    [{ moduleName: 'x' }],
    [{ enabled: true }],
    [null],
    [{ moduleName: 'ok', enabled: true }, null],
    [{ moduleName: '', enabled: true }],
    [{ moduleName: 'x', enabled: 'yes' }],
    'not-an-array',
    null,
  ];
  for (const payload of malformed) {
    const result = await enabledBundles(ctxWithManager({ listPlugins: async () => payload }), signal());
    assert.equal(result.status, 'unknown', `payload ${JSON.stringify(payload)} must not confirm`);
    assert.deepEqual(result.names, []);
  }
  const empty = await enabledBundles(ctxWithManager({ listPlugins: async () => [] }), signal());
  assert.deepEqual(empty, { status: 'confirmed', names: [] });
});

test('inventory: malformed listPlugins falls back to a well-formed listBundles', async () => {
  const result = await enabledBundles(
    ctxWithManager({
      listPlugins: async () => [{ bogus: true }],
      listBundles: async () => [{ name: 'bundle-a', enabled: true }],
    }),
    signal(),
  );
  assert.deepEqual(result, { status: 'confirmed', names: ['bundle-a'] });
});

test('inventory: listBundles fallback collects enabled rows[].moduleName even under another bundle name', async () => {
  const result = await enabledBundles(
    ctxWithManager({
      listBundles: async () => [
        {
          name: 'some-bundle',
          enabled: true,
          rows: [
            { moduleName: 'dsh-web-mobile', enabled: true },
            { moduleName: 'disabled-legacy', enabled: false },
            { entryId: 'no-module-row' },
          ],
        },
        { name: 'off-bundle', enabled: false, rows: [
          { moduleName: 'hidden-legacy', enabled: true },
          { moduleName: 'off-by-default' },
          { moduleName: 'explicitly-off', enabled: false },
        ] },
      ],
    }),
    signal(),
  );
  assert.deepEqual(result, { status: 'confirmed', names: ['some-bundle', 'dsh-web-mobile', 'hidden-legacy'] });

  const conflict = detectLegacyConflict({}, mobileLike, result);
  assert.equal(conflict.hasConflict, true);
  assert.deepEqual(conflict.conflictingPlugins, ['dsh-web-mobile']);
});

test('inventory: malformed listBundles payloads are unknown, never confirmed', async () => {
  const malformed = [
    [null],
    [{ name: 'x' }],
    [{ enabled: true }],
    [{ name: 'x', enabled: true, rows: 'nope' }],
    [{ name: 'x', enabled: true, rows: [null] }],
    [{ name: 'x', enabled: true, rows: [{ moduleName: 42, enabled: true }] }],
    [{ name: 'x', enabled: true, rows: [{ moduleName: 'y', enabled: 'yes' }] }],
    null,
    { entries: null },
  ];
  for (const payload of malformed) {
    const result = await enabledBundles(ctxWithManager({ listBundles: async () => payload }), signal());
    assert.equal(result.status, 'unknown', `payload ${JSON.stringify(payload)} must not confirm`);
  }
});

test('conflict: legacy components without inventoryRequired keep historical semantics under unknown inventory', () => {
  const thinkingLike = { id: 'thinking-provider', legacyPluginNames: ['spig-dsh-thinking-provider'] };
  const result = detectLegacyConflict({}, thinkingLike, { status: 'unknown', reason: 'timeout', names: [], message: 'timed out' });
  assert.equal(result.hasConflict, false);
  assert.equal(result.inventoryStatus, 'unknown');
  assert.equal(result.unavailable, undefined, 'only inventoryRequired components are held unavailable');
});

test('conflict: components without legacy names never require inventory', () => {
  const result = detectLegacyConflict({}, { id: 'general-configs', legacyPluginNames: [] }, { status: 'unknown', reason: 'error', names: [], message: 'boom' });
  assert.equal(result.hasConflict, false);
  assert.equal(result.inventoryStatus, 'not-required');
  assert.equal(result.unavailable, undefined);
});
