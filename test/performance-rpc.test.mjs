import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PerformanceStore } from '../src/components/performance/store.js';
import { createHostTuner } from '../src/components/performance/host-tuning.js';
import { createDiagnosticsCollector } from '../src/components/performance/diagnostics.js';
import { PERFORMANCE_RPC_ENDPOINTS, registerPerformanceRpc } from '../src/components/performance/rpc.js';

function makeHarness(t, { owner = true, editor = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-perf-rpc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routes = new Map();
  const ownerPeer = { principal: { kind: 'owner' }, signal: { aborted: false } };
  const apiPeer = { principal: { kind: 'owner' }, signal: { aborted: false }, ctx: { get: () => ({ lookup: () => undefined }) } };
  let currentPeer = owner ? ownerPeer : apiPeer;
  const connection = {
    browserPeer: ownerPeer,
    admit: () => (currentPeer ? { peer: currentPeer } : { rejection: 'unauthenticated' }),
    fetch: {
      register(def) {
        routes.set(def.path, def);
        return () => routes.delete(def.path);
      },
    },
  };
  const ctx = {
    get(key) {
      if (key === 'connection') return connection;
      if (key === 'configEditor') return editor;
      return undefined;
    },
    inject(_deps, cb) { cb(ctx); },
    effect(fn) { fn(); },
  };
  const store = new PerformanceStore({ filePath: join(dir, 'performance-settings.json'), onWarn() {} });
  const tuner = createHostTuner(ctx, { configEditor: editor });
  const diagnostics = createDiagnosticsCollector(ctx, { dshHomeDir: dir, configEditor: editor });
  registerPerformanceRpc(ctx, store, tuner, diagnostics);

  const post = async (endpoint, payload = {}, { origin = 'http://localhost:3080', contentType = 'application/json', rawBody = null, methodName = null } = {}) => {
    const route = routes.get(`/api/spig-performance.${endpoint}`);
    assert.ok(route, `route /api/spig-performance.${endpoint} must be registered`);
    const body = rawBody ?? JSON.stringify({
      type: 'client-request',
      method: methodName ?? `spig-performance.${endpoint}`,
      rpcId: 'rpc-1',
      payload,
    });
    const headers = { host: 'localhost:3080', 'content-type': contentType };
    if (origin !== null) headers.origin = origin;
    return route.fetch(new Request(`http://localhost:3080/api/spig-performance.${endpoint}`, {
      method: 'POST',
      headers,
      body,
    }));
  };

  return {
    routes,
    post,
    setPeer(mode) { currentPeer = mode === 'owner' ? ownerPeer : (mode === 'api' ? apiPeer : undefined); },
  };
}

test('registers all performance RPC endpoints and enforces owner + same-origin + content-type + size bounds', async (t) => {
  const h = makeHarness(t);
  for (const endpoint of PERFORMANCE_RPC_ENDPOINTS) {
    assert.ok(h.routes.has(`/api/spig-performance.${endpoint}`));
  }

  h.setPeer('api');
  assert.equal((await h.post('status', {})).status, 403);
  h.setPeer('none');
  assert.equal((await h.post('status', {})).status, 403);

  h.setPeer('owner');
  assert.equal((await h.post('status', {}, { origin: 'https://evil.example' })).status, 403);

  assert.equal((await h.post('status', {}, { contentType: 'text/plain' })).status, 415);
  assert.equal((await h.post('status', {}, { rawBody: '{bad json' })).status, 400);
  assert.equal((await h.post('status', {}, { rawBody: 'x'.repeat(20_000) })).status, 413);

  const badMethod = await (await h.post('status', {}, { methodName: 'spig-performance.other' })).json();
  assert.equal(badMethod.result.ok, false);
  assert.equal(badMethod.result.error.code, 'gateway/bad-request');
});

test('handles status, updateUi, updateHost, applyPreset, and diagnostics end-to-end with no-store header', async (t) => {
  let cacheSize = 5;
  let captureFetch = true;
  let profileStalls = true;
  const editor = {
    configuration: () => [
      {
        entry: {
          options: { id: 'experimental-inspector', config: { captureFetch, profileStalls } },
          fiber: { state: 2, config: { captureFetch: { get: () => captureFetch }, profileStalls: { get: () => profileStalls } } },
        },
        inherited: { captureFetch: true },
        override: {},
      },
      {
        entry: {
          options: { id: 'session-query-sqlite', config: { path: ':memory:', openAt: 'never', preparedSessionCacheSize: cacheSize } },
          fiber: { state: 2, config: { preparedSessionCacheSize: cacheSize } },
        },
        inherited: { path: ':memory:', openAt: 'never' },
        override: {},
      },
    ],
    async edit(entry, change) {
      const next = change(entry.options.config, entry.options.id === 'experimental-inspector' ? { captureFetch: true } : { path: ':memory:', openAt: 'never' });
      if (entry.options.id === 'experimental-inspector') {
        captureFetch = Object.hasOwn(next, 'captureFetch') ? next.captureFetch : true;
        profileStalls = Object.hasOwn(next, 'profileStalls') ? next.profileStalls : true;
      } else if (entry.options.id === 'session-query-sqlite') {
        cacheSize = Object.hasOwn(next, 'preparedSessionCacheSize') ? next.preparedSessionCacheSize : 5;
      }
    },
  };

  const h = makeHarness(t, { editor });

  const stRes = await h.post('status', {});
  assert.equal(stRes.status, 200);
  assert.equal(stRes.headers.get('cache-control'), 'no-store');
  const st = (await stRes.json()).result;
  assert.equal(st.ok, true);
  assert.equal(st.value.ui.chatContentVisibility, false);
  assert.equal(st.value.host.targets.preparedSessionCacheSize.live, 5);

  const upUi = (await (await h.post('updateUi', { chatContentVisibility: true })).json()).result;
  assert.equal(upUi.ok, true);
  assert.equal(upUi.value.ui.chatContentVisibility, true);

  const badUi = (await (await h.post('updateUi', { bad: true })).json()).result;
  assert.equal(badUi.ok, false);
  assert.equal(badUi.error.code, 'performance/bad-request');

  const upHost = (await (await h.post('updateHost', { preparedSessionCacheSize: 32 })).json()).result;
  assert.equal(upHost.ok, true);
  assert.equal(upHost.value.host.targets.preparedSessionCacheSize.live, 32);

  const rec = (await (await h.post('applyPreset', { preset: 'recommended' })).json()).result;
  assert.equal(rec.ok, true);
  assert.equal(rec.value.ui.chatContentVisibility, true);
  assert.equal(rec.value.ui.sidebarContentVisibility, true);
  assert.equal(rec.value.host.targets.inspectorCaptureFetch.live, false);
  assert.equal(rec.value.host.targets.inspectorProfileStalls.live, false);
  assert.equal(rec.value.host.targets.preparedSessionCacheSize.live, 32);

  const diag = (await (await h.post('diagnostics', {})).json()).result;
  assert.equal(diag.ok, true);
  assert.equal(typeof diag.value.diagnostics.collectedAt, 'number');
  assert.deepEqual(diag.value.diagnostics.advisories, []);

  const def = (await (await h.post('applyPreset', { preset: 'defaults' })).json()).result;
  assert.equal(def.ok, true);
  assert.equal(def.value.ui.chatContentVisibility, false);
  assert.equal(def.value.host.targets.inspectorCaptureFetch.live, true);
  assert.equal(def.value.host.targets.preparedSessionCacheSize.live, 5);
});

test('diagnostics scans nested session and projcache subdirectories instead of returning 0', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spig-perf-diag-nested-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nestedSessionDir = join(dir, 'sessions', 'proj-a', 'sess-1');
  const nestedProjDir = join(dir, 'storages', 'session_projcache', 'sessions');
  mkdirSync(nestedSessionDir, { recursive: true });
  mkdirSync(nestedProjDir, { recursive: true });
  writeFileSync(join(nestedSessionDir, 'session.v4.jsonl.zstd'), Buffer.alloc(1024));
  writeFileSync(join(dir, 'sessions', 'proj-a', 'meta.json'), Buffer.alloc(256));
  writeFileSync(join(nestedProjDir, 'cache-1.bin'), Buffer.alloc(512));

  const store = new PerformanceStore({ filePath: join(dir, 'performance-settings.json'), onWarn() {} });
  const tuner = createHostTuner({}, { configEditor: null });
  const diagnostics = createDiagnosticsCollector({}, { dshHomeDir: dir, configEditor: null });
  const report = await diagnostics.collect({ ui: store.snapshot().ui, host: tuner.readStatus() });
  assert.equal(report.storage.sessions.count, 2);
  assert.equal(report.storage.sessions.totalBytes, 1280);
  assert.equal(report.storage.sessions.largestBytes, 1024);
  assert.equal(report.storage.projCacheBytes, 512);
});
