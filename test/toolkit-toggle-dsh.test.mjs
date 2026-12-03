// Host-level acceptance: real Cordis scopes and no HTTP listener, profile or running DSH services.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const sqlite = '@deepseek-ai/dsh-session-query-sqlite';
const queryPkg = '@deepseek-ai/dsh-session-query';
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', '@deepseek-ai/dsh-session', sqlite, queryPkg]);
if (executable) {
  test('toolkit host toggles offline under the installed DSH runtime', () => runDshIntegrationFile(executable, import.meta.url, 30_000));
} else {
  test('toolkit RPC toggles isolate siblings and preserve an existing sessionQuery consumer across host remounts', { skip, timeout: 20_000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-toolkit-toggle-'));
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    const mounted = new Set();
    t.after(async () => {
      try { for (const fiber of [...mounted].reverse()) await fiber.dispose(); }
      finally {
        if (previousHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = previousHome;
        await rm(home, { recursive: true, force: true });
      }
    });
    const toolkit = await import('../lib/index.js');
    const { DEFAULT_COMPONENTS } = await import('../src/components/index.js');
    const ids = DEFAULT_COMPONENTS.map(component => component.id);
    const statePath = join(home, 'components.json');
    await writeFile(statePath, JSON.stringify({ components: Object.fromEntries(ids.map(id => [id, false])) }));

    const { Context } = requireDsh('@deepseek-ai/cordis');
    const ctx = new Context();
    async function mount(plugin, config) {
      const fiber = ctx.plugin(plugin, config);
      mounted.add(fiber);
      await fiber.await();
      return fiber;
    }
    async function dispose(fiber) {
      await fiber.dispose();
      mounted.delete(fiber);
    }
    const routes = new Map();
    const duplicates = [];
    ctx.reflect.provide('connection', { fetch: { register(route) {
      if (routes.has(route.path)) duplicates.push(route.path);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    } } });
    const native = Object.freeze({
      probe: () => 'existing query',
      async observeSession() {
        return { header: { id: 'native' }, events: [], cursor: -1, [Symbol.dispose]() {} };
      },
      async filterSessions() { return []; },
    });
    ctx.reflect.provide('sessionQuery', native);
    let starts = 0, stops = 0, consume;
    await mount({ name: 'existing-session-query-consumer', inject: ['sessionQuery'], apply(child) {
      starts++;
      consume = () => child.get('sessionQuery').probe();
      child.effect(() => () => { stops++; });
    } });
    function assertConsumer() {
      assert.equal(ctx.get('sessionQuery'), native);
      assert.equal(consume(), 'existing query');
      assert.deepEqual([starts, stops], [1, 0], 'dependent service must never restart');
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
    const hostRoutes = ['/api/spig-toolkit.events', '/api/spig-toolkit.setComponent', '/api/spig-toolkit.status'];
    const searchRoutes = ['/api/spig-search.scanSession', '/api/spig-search.scanGlobal'];
    async function waitForSearch() {
      await t.waitFor(() => assert.ok(searchRoutes.every((route) => routes.has(route))), { timeout: 3000, interval: 10 });
    }
    async function assertAllOff() {
      const { components } = await rpc('status');
      assert.deepEqual(components.map(c => c.id).sort(), [...ids].sort());
      for (const c of components) assert.deepEqual([c.enabled, c.active], [false, false], c.id);
      assert.deepEqual([...routes.keys()].sort(), hostRoutes);
      assert.equal(ctx.get('spigCompactionBudget'), undefined);
      assertConsumer();
    }

    const session = await mount(requireDsh('@deepseek-ai/dsh-session').default);
    ctx.reflect.provide('loader', { import: async name => {
      assert.ok([sqlite, queryPkg].includes(name), `unexpected loader import ${name}`);
      return requireDsh(name);
    } });
    for (let cycle = 0; cycle < 2; cycle++) {
      const host = await mount(toolkit, { statePath });
      await assertAllOff();
      assert.equal((await toggle('general-configs', true)).active, true);
      assert.equal(ctx.get('spigCompactionBudget'), undefined, 'general-configs alone sizes nothing');
      const sibling = routes.get('/api/spig-general.get');
      assert.ok(sibling);
      assert.equal((await toggle('compaction-selector', true)).active, true);
      const budget = ctx.get('spigCompactionBudget');
      assert.equal(typeof budget?.forSummary, 'function', 'the selector sizes the adapter-owned recovery');
      assert.equal((await toggle('session-search', true)).enabled, true);
      await waitForSearch();
      assert.equal((await rpc('status')).components.find(c => c.id === 'session-search').active, true);
      const search = searchRoutes.map((route) => routes.get(route));
      assert.ok(search.every(Boolean), 'private search became reachable');
      await toggle('session-search', true);
      assert.deepEqual(searchRoutes.map((route) => routes.get(route)), search, 'repeated enable did not replace routes');
      assertConsumer();
      assert.equal((await toggle('session-search', false)).active, false);
      assert.ok(searchRoutes.every((route) => !routes.has(route)));
      assert.equal(ctx.get('spigCompactionBudget'), budget);
      assert.equal(routes.get('/api/spig-general.get'), sibling);
      await toggle('compaction-selector', false);
      assert.equal(await ctx.get('spigCompactionBudget')?.forSummary?.(new AbortController().signal), undefined, 'toggle off stops sizing');
      await toggle('general-configs', false);
      await assertAllOff();
      await dispose(host);
      assert.equal(routes.size, 0);
      assert.deepEqual(duplicates, []);
      assertConsumer();
    }

    // A Cordis fiber waiting for a required service exists but is NOT active.
    const bare = new Context();
    const bareRoutes = new Map();
    bare.reflect.provide('connection', { fetch: { register(route) {
      bareRoutes.set(route.path, route);
      return () => bareRoutes.delete(route.path);
    } } });
    bare.reflect.provide('loader', { import: async (name) => requireDsh(name) });
    t.after(async () => { await bare.fiber.dispose(); });
    const bareStatePath = join(home, 'bare-components.json');
    await writeFile(bareStatePath, JSON.stringify({ components: Object.fromEntries(ids.map((id) => [id, false])) }));
    const bareHost = bare.plugin(toolkit, { statePath: bareStatePath });
    await bareHost.await();
    async function bareRpc(payload = {}) {
      const route = bareRoutes.get('/api/spig-toolkit.setComponent');
      const response = await route.fetch(new Request('http://offline.invalid/api/spig-toolkit.setComponent', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'offline', method: 'spig-toolkit.setComponent', payload }),
      }));
      const { result } = await response.json();
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.value.component;
    }
    // No sessionQuery service here: the search fork waits for its injection.
    const waiting = await bareRpc({ id: 'session-search', enabled: true });
    assert.equal(waiting.enabled, true);
    assert.equal(waiting.state, 'waiting', 'pending injection reports explicit waiting state');
    assert.ok(searchRoutes.every((route) => !bareRoutes.has(route)));
    assert.equal(waiting.active, false, 'a pending injection must not be reported as active');

    // Open the SSE status stream before injecting sessionQuery: activation must push spontaneously.
    const sseAbort = new AbortController();
    const sseRoute = bareRoutes.get('/api/spig-toolkit.events');
    assert.equal(sseRoute.requestBody, 'buffered', 'GET routes under DSH /api bridge must declare requestBody=buffered');
    const sseRes = await sseRoute.fetch(new Request('http://offline.invalid/api/spig-toolkit.events', { signal: sseAbort.signal }));
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const readEvent = async () => {
      let buf = '';
      while (!buf.includes('\n\n')) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      const dataLine = buf.split('\n').find((line) => line.startsWith('data: '));
      return dataLine ? JSON.parse(dataLine.slice(6)) : null;
    };
    const initialPush = await readEvent();
    assert.equal(initialPush.components.find((c) => c.id === 'session-search').state, 'waiting');

    const sqFork = bare.plugin({ name: 'test:session-query-provider', apply(pCtx) { pCtx.reflect.provide('sessionQuery', native); } });
    await t.waitFor(() => assert.ok(searchRoutes.every((route) => bareRoutes.has(route))), { timeout: 3000, interval: 10 });
    const activePush = await readEvent();
    assert.ok(activePush.revision > initialPush.revision, 'late activation bumps revision');
    assert.equal(activePush.components.find((c) => c.id === 'session-search').active, true);
    assert.equal(activePush.components.find((c) => c.id === 'session-search').state, 'active');

    // Removing sessionQuery spontaneously pushes transition back to waiting.
    await sqFork.dispose();
    const inactivePush = await readEvent();
    assert.ok(inactivePush.revision > activePush.revision, 'dependency removal bumps revision');
    assert.equal(inactivePush.components.find((c) => c.id === 'session-search').active, false);
    assert.equal(inactivePush.components.find((c) => c.id === 'session-search').state, 'waiting');
    sseAbort.abort();
    await reader.cancel();

    await bareHost.dispose(); // Dispose while Search is enabled, not just after an explicit toggle off.
    assert.equal(bareRoutes.size, 0);
    await dispose(session);
    assertConsumer();
    assert.deepEqual(duplicates, []);
  });
}
