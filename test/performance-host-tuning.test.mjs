import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createHostTuner, validateHostPatch } from '../src/components/performance/host-tuning.js';
import { buildAdvisories, createDiagnosticsCollector } from '../src/components/performance/diagnostics.js';

function volatile(initial) {
  let val = initial;
  return {
    get: () => val,
    set: (next) => { val = next; },
  };
}

function createFakeConfigEditor(initialRows, { overriddenIds = new Set() } = {}) {
  const rows = initialRows.map((spec) => ({
    id: spec.id,
    inherited: structuredClone(spec.inherited ?? {}),
    override: structuredClone(spec.override ?? {}),
    disabled: Boolean(spec.disabled),
    fiberState: spec.fiberState ?? (spec.disabled ? undefined : 2),
    volatileKeys: new Set(spec.volatileKeys ?? []),
    liveConfig: spec.liveConfig ?? {},
  }));

  const editCalls = [];

  const makeEntry = (row) => {
    const effective = Object.keys(row.override).length > 0 ? structuredClone(row.override) : structuredClone(row.inherited);
    const fiberConfig = {};
    for (const [k, v] of Object.entries(row.liveConfig)) fiberConfig[k] = v;
    return {
      options: { id: row.id, name: `@deepseek-ai/dsh-${row.id}`, disabled: row.disabled, config: effective },
      fiber: row.fiberState === undefined ? undefined : { state: row.fiberState, config: fiberConfig },
    };
  };

  return {
    editCalls,
    rows,
    configuration() {
      return rows.map((row) => ({
        entry: makeEntry(row),
        inherited: structuredClone(row.inherited),
        override: structuredClone(row.override),
        inserted: false,
      }));
    },
    async edit(entry, change) {
      const row = rows.find((r) => r.id === entry.options.id);
      if (!row) throw new Error('Configuration entry is no longer available');
      if (overriddenIds.has(row.id)) {
        throw new Error(`Configuration for "${row.id}" is overridden by a home patch or command-line overlay`);
      }
      const current = structuredClone(entry.options.config ?? {});
      const base = structuredClone(row.inherited);
      const next = change(current, base);
      editCalls.push({ id: row.id, next: structuredClone(next), matchesBase: isDeepStrictEqual(next, base) });
      row.override = isDeepStrictEqual(next, base) ? {} : structuredClone(next);
      for (const [k, v] of Object.entries(next)) {
        if (row.volatileKeys.has(k) && row.liveConfig[k]?.set) {
          row.liveConfig[k].set(v);
        } else {
          row.liveConfig[k] = v;
        }
      }
      for (const k of Object.keys(row.liveConfig)) {
        if (!Object.hasOwn(next, k)) {
          if (row.volatileKeys.has(k) && row.liveConfig[k]?.set) {
            const fallback = Object.hasOwn(base, k) ? base[k] : (k === 'recentViewLimit' ? 10 : true);
            row.liveConfig[k].set(fallback);
          } else {
            delete row.liveConfig[k];
          }
        }
      }
    },
  };
}

test('reads live volatile and non-volatile configEditor targets and preserves sibling keys on edit', async () => {
  const editor = createFakeConfigEditor([
    {
      id: 'experimental-inspector',
      inherited: { captureFetch: true },
      volatileKeys: ['captureFetch', 'profileStalls'],
      liveConfig: { captureFetch: volatile(true), profileStalls: volatile(true) },
    },
    {
      id: 'session-query-sqlite',
      inherited: { path: ':memory:', openAt: 'never', customExpr: { __jsExpr: 'dshHomePath("db")' } },
      liveConfig: { path: ':memory:', openAt: 'never', preparedSessionCacheSize: 5 },
    },
    {
      id: 'ui-workspace',
      inherited: {},
      volatileKeys: ['recentViewLimit'],
      liveConfig: { recentViewLimit: volatile(10) },
    },
  ]);

  const tuner = createHostTuner({ get: (k) => (k === 'configEditor' ? editor : undefined) });
  const initial = tuner.readStatus();
  assert.equal(initial.available, true);
  assert.equal(initial.targets.inspectorCaptureFetch.live, true);
  assert.equal(initial.targets.inspectorProfileStalls.live, true);
  assert.equal(initial.targets.preparedSessionCacheSize.live, 5);
  assert.equal(initial.targets.recentViewLimit.live, 10);

  const inspOut = await tuner.applyUpdates({ inspectorCaptureFetch: false, inspectorProfileStalls: false });
  assert.equal(editor.editCalls.length, 1);
  assert.equal(editor.editCalls[0].id, 'experimental-inspector');
  assert.deepEqual(editor.editCalls[0].next, { captureFetch: false, profileStalls: false });
  assert.equal(inspOut.host.targets.inspectorCaptureFetch.live, false);
  assert.equal(inspOut.host.targets.inspectorProfileStalls.live, false);
  assert.equal(inspOut.host.targets.inspectorCaptureFetch.customized, true);

  await tuner.applyUpdates({ preparedSessionCacheSize: 32 });
  const sqlCall = editor.editCalls.at(-1);
  assert.equal(sqlCall.id, 'session-query-sqlite');
  assert.deepEqual(sqlCall.next, {
    path: ':memory:',
    openAt: 'never',
    customExpr: { __jsExpr: 'dshHomePath("db")' },
    preparedSessionCacheSize: 32,
  });

  const resetOut = await tuner.resetDefaults();
  assert.equal(resetOut.results.inspectorCaptureFetch.status, 'applied');
  assert.equal(resetOut.results.preparedSessionCacheSize.status, 'applied');
  const lastInsp = editor.editCalls.filter((c) => c.id === 'experimental-inspector').at(-1);
  const lastSql = editor.editCalls.filter((c) => c.id === 'session-query-sqlite').at(-1);
  assert.equal(lastInsp.matchesBase, true);
  assert.equal(lastSql.matchesBase, true);
  assert.equal(resetOut.host.targets.inspectorCaptureFetch.live, true);
  assert.equal(resetOut.host.targets.inspectorProfileStalls.live, true);
  assert.equal(resetOut.host.targets.preparedSessionCacheSize.live, 5);
});

test('gracefully reports unavailable, missing, disabled, and externally overridden targets', async () => {
  const bareTuner = createHostTuner({ get: () => undefined });
  const bareStatus = bareTuner.readStatus();
  assert.equal(bareStatus.available, false);
  assert.equal(bareStatus.reason, 'config-editor-unavailable');
  await assert.rejects(() => bareTuner.applyUpdates({ preparedSessionCacheSize: 32 }), { code: 'performance/config-editor-unavailable' });

  const editor = createFakeConfigEditor([
    { id: 'session-query-sqlite', inherited: { path: ':memory:', openAt: 'never' }, liveConfig: { preparedSessionCacheSize: 5 } },
    { id: 'ui-workspace', disabled: true, inherited: {} },
  ], { overriddenIds: new Set(['session-query-sqlite']) });

  const tuner = createHostTuner({ get: (k) => (k === 'configEditor' ? editor : undefined) });
  const status = tuner.readStatus();
  assert.equal(status.targets.inspectorCaptureFetch.installed, false);
  assert.equal(status.targets.inspectorCaptureFetch.reason, 'not-installed');
  assert.equal(status.targets.recentViewLimit.installed, true);
  assert.equal(status.targets.recentViewLimit.active, false);
  assert.equal(status.targets.recentViewLimit.reason, 'plugin-disabled');

  await assert.rejects(() => tuner.applyUpdates({ inspectorCaptureFetch: false }), { code: 'performance/not-installed' });
  await assert.rejects(() => tuner.applyUpdates({ recentViewLimit: 5 }), { code: 'performance/plugin-disabled' });
  await assert.rejects(() => tuner.applyUpdates({ preparedSessionCacheSize: 32 }), { code: 'performance/overridden' });

  const preset = await tuner.applyRecommended();
  assert.equal(preset.results.inspectorCaptureFetch.status, 'skipped');
  assert.equal(preset.results.inspectorCaptureFetch.reason, 'not-installed');
  assert.equal(preset.results.preparedSessionCacheSize.status, 'failed');
  assert.equal(preset.results.preparedSessionCacheSize.reason, 'overridden');
});

test('validateHostPatch enforces strict types and numeric bounds', () => {
  assert.equal(validateHostPatch({ inspectorCaptureFetch: false }), true);
  assert.equal(validateHostPatch({ preparedSessionCacheSize: 32, recentViewLimit: 5 }), true);
  assert.equal(validateHostPatch({}), false);
  assert.equal(validateHostPatch({ preparedSessionCacheSize: 0 }), false);
  assert.equal(validateHostPatch({ preparedSessionCacheSize: 999 }), false);
  assert.equal(validateHostPatch({ preparedSessionCacheSize: 16.5 }), false);
  assert.equal(validateHostPatch({ recentViewLimit: 0 }), false);
  assert.equal(validateHostPatch({ recentViewLimit: 51 }), false);
  assert.equal(validateHostPatch({ inspectorCaptureFetch: 'false' }), false);
  assert.equal(validateHostPatch({ unknownKey: 1 }), false);
});

test('diagnostics collector reports counts, byte totals, heavy plugins, and advisories without leaking host paths', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'spig-perf-diag-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'sessions'), { recursive: true });
  mkdirSync(join(home, 'storages', 'session_projcache'), { recursive: true });
  writeFileSync(join(home, 'sessions', 'secret-session-id-1.v4.jsonl.zstd'), Buffer.alloc(1024));
  writeFileSync(join(home, 'sessions', 'secret-session-id-2.v4.jsonl.zstd'), Buffer.alloc(4096));
  writeFileSync(join(home, 'session-search.db'), Buffer.alloc(2048));
  writeFileSync(join(home, 'session-search.db-wal'), Buffer.alloc(512));
  writeFileSync(join(home, 'storages', 'session_projcache', 'cache.json'), Buffer.alloc(256));

  const fakeCtx = {
    get(key) {
      if (key === 'pluginManager') {
        return { listBundles: async () => [{ name: 'dsh-better-sidebar', enabled: true }, { name: 'spig-dsh-toolkit', enabled: true }] };
      }
      if (key === 'configEditor') {
        return {
          configuration: () => [
            { entry: { options: { id: 'client-ui-stats', name: '@deepseek-ai/dsh-experimental-client-ui-stats' }, fiber: { state: 2 } } },
          ],
        };
      }
      return undefined;
    },
  };

  const collector = createDiagnosticsCollector(fakeCtx, { dshHomeDir: home });
  const report = await collector.collect({
    ui: { masterEnabled: true, chatContentVisibility: false },
    host: {
      targets: {
        inspectorCaptureFetch: { active: true, live: true },
        inspectorProfileStalls: { active: true, live: true },
        preparedSessionCacheSize: { active: true, live: 5 },
      },
    },
  });

  assert.equal(report.storage.sessions.count, 2);
  assert.equal(report.storage.sessions.totalBytes, 5120);
  assert.equal(report.storage.sessions.largestBytes, 4096);
  assert.equal(report.storage.searchDb.dbBytes, 2048);
  assert.equal(report.storage.searchDb.walBytes, 512);
  assert.equal(report.storage.projCacheBytes, 256);
  assert.deepEqual(report.heavyPlugins, ['dsh-better-sidebar', 'client-ui-stats']);

  const ids = report.advisories.map((a) => a.id);
  assert.ok(ids.includes('inspector-capture-fetch-on'));
  assert.ok(ids.includes('inspector-profile-stalls-on'));
  assert.ok(ids.includes('chat-cv-off'));
  assert.ok(ids.includes('session-cache-small'));
  assert.ok(ids.includes('better-sidebar-active'));
  assert.ok(ids.includes('stats-active'));

  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(home), false);
  assert.equal(serialized.includes('secret-session-id'), false);

  const walAdv = buildAdvisories({
    ui: { masterEnabled: true, chatContentVisibility: true },
    host: { targets: {} },
    storage: { sessions: { count: 10, totalBytes: 1000 }, searchDb: { walBytes: 60 * 1024 * 1024 } },
    heavyPlugins: [],
  });
  assert.deepEqual(walAdv.map((a) => [a.id, a.severity]), [['search-wal-large', 'info']]);
});
