// Layer 4 — real installed DSH runtime: Cordis + dsh-session +
// dsh-session-persistence-jsonl, toolkit host toggles for `mobile`.
// Pattern follows test/toolkit-toggle-dsh.test.mjs (strict-integration
// executable branch, offline fake `connection` transport, reflect-provided
// doubles only where the real service is not mounted here: webServer capture,
// fs/sandboxPolicy/workspaceRegistry seams for the file-transfer inject).
// No HTTP listener, profile or running DSH services are contacted.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const sessionPkg = '@deepseek-ai/dsh-session-store';
const persistencePkg = '@deepseek-ai/dsh-session-persistence-jsonl';
const { executable, requireDsh, skip } = dshIntegrationRuntime([
  '@deepseek-ai/cordis', sessionPkg, persistencePkg,
]);

const DELETE_ROUTE = '/api/mobile-nav.session.delete';
const HOST_FILES_ROUTE = '/api/mobile-nav.host-files.list';
const MOBILE_WEB_ROUTES = [
  '/api/dsha/files/prepare',
  '/api/dsha/files/resolve',
  '/api/dsha/files/content',
  '/api/dsha/files/release',
];
const HOST_ROUTES = ['/api/spig-toolkit.checkVersions', '/api/spig-toolkit.events', '/api/spig-toolkit.installVersion', '/api/spig-toolkit.setComponent', '/api/spig-toolkit.setProviderOrder', '/api/spig-toolkit.status'];

if (executable) {
  test('mobile host toggles offline under the installed DSH runtime', () => runDshIntegrationFile(executable, import.meta.url, 60_000));
} else {
  test('mobile ON/OFF/ON preserves siblings and cleans routes without global changes', { skip, timeout: 55_000 }, async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-mobile-host-'));
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    const mounted = new Set();
    t.after(async () => {
      try { for (const fiber of [...mounted].reverse()) await fiber.dispose(); }
      finally {
        if (previousHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = previousHome;
        await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      }
    });
    const toolkit = await import('../lib/index.js');
    const { DEFAULT_COMPONENTS } = await import('../src/components/index.js');
    const ids = DEFAULT_COMPONENTS.map((c) => c.id);
    assert.ok(ids.includes('mobile'), 'mobile must be a registered toolkit component');
    const statePath = join(home, 'components.json');
    await writeFile(statePath, JSON.stringify({ components: Object.fromEntries(ids.map((id) => [id, false])) }));

    const { Context } = requireDsh('@deepseek-ai/cordis');
    const ctx = new Context();
    // Some installed plugins are ESM-shaped (named apply/inject, no CJS
    // default): requireDsh may yield undefined/namespace. Fall back to the
    // resolved-path dynamic import, mirroring DSH's own plugin loader.
    async function loadDshPlugin(name) {
      const mod = requireDsh(name);
      const plugin = mod?.default ?? mod;
      if (plugin && (typeof plugin === 'function' || typeof plugin.apply === 'function')) return plugin;
      const imported = await import(pathToFileURL(requireDsh.resolve(name)).href);
      return imported.default ?? imported;
    }
    async function mount(plugin, config) {
      const fiber = ctx.plugin(plugin.default ?? plugin, config);
      mounted.add(fiber);
      await fiber.await();
      return fiber;
    }
    async function dispose(fiber) {
      await fiber.dispose();
      mounted.delete(fiber);
    }

    // Explicit absence of legacy plugins in this isolated test host.
    ctx.reflect.provide('pluginManager', { listPlugins: async () => [] });
    // Offline transports/doubles (same seams as toolkit-toggle-dsh).
    const routes = new Map();
    const duplicates = [];
    ctx.reflect.provide('connection.authentication', {});
    ctx.reflect.provide('connection', { fetch: { register(route) {
      if (routes.has(route.path)) duplicates.push(route.path);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    } } });
    const webRoutes = new Map();
    const webDuplicates = [];
    ctx.reflect.provide('webServer', { register(route) {
      if (webRoutes.has(route.path)) webDuplicates.push(route.path);
      webRoutes.set(route.path, route);
      return () => { if (webRoutes.get(route.path) === route) webRoutes.delete(route.path); };
    } });
    ctx.reflect.provide('workspaceRegistry', Object.freeze({ get archivedSessionIds() { return []; } }));
    // File-transfer inject requires fs + sandboxPolicy alongside webServer/
    // connection/sessions (the real `sessions` comes from dsh-session below).
    ctx.reflect.provide('fs', Object.freeze({
      async lstat() { return undefined; },
      async resolve(p) { return { targetKey: p }; },
      async stat() { return undefined; },
      async readByteRange() { return Buffer.alloc(0); },
    }));
    ctx.reflect.provide('sandboxPolicy', Object.freeze({ workspaceRoot: home }));

    // Real installed DSH session stack.
    await mount(await loadDshPlugin('@deepseek-ai/dsh-session-data-persisted'));
    const session = await mount(await loadDshPlugin(sessionPkg));
    const persistence = await mount(await loadDshPlugin(persistencePkg), {
      root: join(home, 'sessions'), compression: 'none',
    });
    const persistenceService = ctx.get('sessionPersistence');
    assert.ok(persistenceService, 'real session-persistence-jsonl must provide sessionPersistence');

    // A dependent consumer must never restart across mobile toggles.
    let starts = 0; let stops = 0; let captured;
    const consumer = await mount({ name: 'existing-persistence-consumer', inject: ['sessionPersistence'], apply(child) {
      starts++;
      captured = child.get('sessionPersistence');
      child.effect(() => () => { stops++; });
    } });
    function assertConsumer() {
      assert.deepEqual([starts, stops], [1, 0], 'dependent service must never restart');
      // Cordis ctx.get() wraps services in a fresh proxy per call, so identity
      // is verified functionally (same note as toolkit-toggle-dsh): the
      // captured handle still exposes the live persistence surface.
      assert.ok(captured && typeof captured === 'object', 'consumer still holds a persistence service');
      assert.equal(typeof captured.list, 'function', 'captured persistence service is still functional');
    }

    async function rpc(endpoint, payload = {}) {
      const method = `spig-toolkit.${endpoint}`;
      const route = routes.get(`/api/${method}`);
      assert.ok(route, method);
      const response = await route.fetch(new Request(`http://offline.invalid${route.path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'offline', method, payload }),
      }));
      const { result } = await response.json();
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.value;
    }
    const toggle = async (id, enabled) => (await rpc('setComponent', { id, enabled })).component;
    const statusOf = async (id) => (await rpc('status')).components.find((c) => c.id === id);

    const proto = http.ServerResponse.prototype;
    const orig = { writeHead: proto.writeHead, write: proto.write, end: proto.end, flushHeaders: proto.flushHeaders };
    function assertRestored(label) {
      for (const key of Object.keys(orig)) assert.equal(proto[key], orig[key], `${label}: ${key} must be restored`);
    }
    function assertMobileWebRoutes(label) {
      assert.equal(routes.get(DELETE_ROUTE)?.requestBody, 'streaming', label);
      assert.deepEqual(routes.get(DELETE_ROUTE).methods, ['POST']);
      assert.equal(routes.get(HOST_FILES_ROUTE)?.requestBody, 'buffered', label);
      assert.deepEqual(routes.get(HOST_FILES_ROUTE).methods, ['GET']);
      assert.deepEqual([...webRoutes.keys()].sort(), [...MOBILE_WEB_ROUTES].sort(), label);
      for (const path of MOBILE_WEB_ROUTES) {
        assert.equal(webRoutes.get(path).kind, 'exact', path);
        assert.equal(typeof webRoutes.get(path).handler, 'function', path);
      }
    }

    assertRestored('before mount');
    const host = await mount(toolkit, { statePath });
    assert.deepEqual([...routes.keys()].sort(), HOST_ROUTES);
    assert.equal(webRoutes.size, 0, 'mobile off: no web routes');
    assertRestored('all off');
    assertConsumer();

    // Sibling first: general-configs owns /api/spig-general.get.
    assert.equal((await toggle('general-configs', true)).active, true);
    const siblingRoute = routes.get('/api/spig-general.get');
    assert.ok(siblingRoute, 'general-configs sibling route must mount');
    const assertSibling = async (label) => {
      assert.equal(routes.get('/api/spig-general.get'), siblingRoute, `${label}: sibling route identity preserved`);
      const general = await statusOf('general-configs');
      assert.deepEqual([general.enabled, general.active], [true, true], `${label}: sibling stays active`);
    };

    // ON (1st): web routes register without global changes.
    assert.equal((await toggle('mobile', true)).active, true);
    assert.deepEqual([(await statusOf('mobile')).enabled, (await statusOf('mobile')).active], [true, true]);
    assertMobileWebRoutes('mobile ON #1 web routes');
    assertRestored('mobile ON #1');
    await assertSibling('mobile ON #1');
    assertConsumer();

    // OFF: routes withdrawn + prototypes restored exactly; sibling intact.
    assert.equal((await toggle('mobile', false)).active, false);
    assert.equal(webRoutes.size, 0, 'mobile OFF: all web routes withdrawn');
    assert.equal(routes.has(DELETE_ROUTE), false);
    assert.equal(routes.has(HOST_FILES_ROUTE), false);
    assertRestored('mobile OFF #1');
    await assertSibling('mobile OFF #1');
    assertConsumer();

    // ON again: no duplicate registrations, response methods untouched.
    assert.equal((await toggle('mobile', true)).active, true);
    assertMobileWebRoutes('mobile ON #2 web routes');
    assertRestored('mobile ON #2');
    await assertSibling('mobile ON #2');
    assertConsumer();

    // OFF again.
    await toggle('mobile', false);
    assert.equal(webRoutes.size, 0);
    assertRestored('mobile OFF #2');
    await assertSibling('mobile OFF #2');
    assertConsumer();

    // Host dispose while mobile is ON (not just after explicit toggle off):
    // everything mobile-owned must still clean up.
    await toggle('mobile', true);
    assertMobileWebRoutes('before host dispose');
    assertRestored('before host dispose');
    await dispose(host);
    assert.equal(routes.size, 0, 'host dispose withdraws toolkit routes');
    assert.equal(webRoutes.size, 0, 'host dispose withdraws mobile web routes');
    assertRestored('host dispose');
    assertConsumer();
    assert.deepEqual(duplicates, [], 'no duplicate connection registrations');
    assert.deepEqual(webDuplicates, [], 'no duplicate webServer registrations');

    await dispose(consumer);
    await dispose(persistence);
    await dispose(session);
    assertRestored('final');
  });
}
