// Host-level acceptance: real Cordis scopes and no HTTP listener, profile or running DSH services.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const sqlite = '@deepseek-ai/dsh-session-query-sqlite';
const queryPkg = '@deepseek-ai/dsh-session-query';
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-session-data-persisted', '@deepseek-ai/dsh-llm', sqlite, queryPkg, '@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-device-hub']);
if (executable) {
  test('toolkit host toggles offline under the installed DSH runtime', () => runDshIntegrationFile(executable, import.meta.url, 30_000));
} else {
  test('OpenGateway metadata reads real Models config through the loader, never settings.describe', { skip, timeout: 10_000 }, async t => {
    const { Context } = requireDsh('@deepseek-ai/cordis');
    const { Config } = requireDsh('@deepseek-ai/dsh-llm-pi-ai');
    const { openGatewayAccounts, OPENGATEWAY_API_BASE } = await import('../components/subscriptions/lib/opengateway-account.js');
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const effectiveConfig = Config({ providers: { 'open-gateway': { api: 'openai-completions', baseURL: OPENGATEWAY_API_BASE, apiKeyEnv: 'OG_FIXTURE', models: [{ id: 'm', reasoningEfforts: { low: 'low' } }] } } });
    ctx.reflect.provide('loader', { entries: () => [{ id: 'include:llm-pi-ai', fiber: { effectiveConfig } }] });
    ctx.reflect.provide('settings', { describe: () => assert.fail('settings.describe blocks the Host') });
    let efforts;
    // Like the real component, this scope does not declare `loader`.
    await ctx.plugin({ name: 'gateway-reader', apply: scope => { efforts = openGatewayAccounts(scope).reasoningEfforts('open-gateway', 'm'); } }).await();
    assert.equal(efforts?.low, 'low');
  });

  test('owner routes recheck DSH 0.3 browser admission in their own Cordis scopes', { skip, timeout: 15_000 }, async t => {
    const { Context } = requireDsh('@deepseek-ai/cordis');
    const ctx = new Context();
    const dir = await mkdtemp(join(tmpdir(), 'spig-browser-owner-'));
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = dir;
    t.after(async () => {
      try {
        await ctx.fiber.dispose();
        // Unmount enqueues journal writes; let them finish before removing the test home.
        const { flushLifecycleLogs } = await import('../components/subscriptions/lib/lifecycle-journal.js');
        await flushLifecycleLogs();
      }
      finally {
        if (previousHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = previousHome;
        await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      }
    });
    const { DEFAULT_COMPONENTS } = await import('../src/components/index.js');
    let reads = 0;
    ctx.reflect.provide('credentials', { async describe() { reads++; return { configured: false }; } });
    // A plain connection double misses Cordis's access check inside connection.admit().
    await ctx.plugin(requireDsh('@deepseek-ai/dsh-client-connection'), {}).await();
    await ctx.plugin(requireDsh('@deepseek-ai/dsh-device-hub').default, {}).await();
    const browser = ctx.connection.createPeer({ principal: { kind: 'owner' } });
    const api = ctx.connection.createPeer({ principal: { kind: 'owner' } });
    ctx.deviceHub.bindLogin(browser, { id: 'stt-test-phone', kind: 'phone', secure: false });
    let admitted = browser;
    ctx.connection.authentication.register({ authenticate: () => admitted });
    await ctx.plugin(requireDsh('@deepseek-ai/dsh-llm').default).await();
    const services = {
      sessionQuery: { observeSession: () => assert.fail('no session reads'), filterSessions: async () => [] },
      workspaceRegistry: { list: () => [], archivedSessionIds: [] },
      loader: { import: async name => { assert.equal(name, queryPkg); return requireDsh(name); } },
      subagents: {}, agents: { get: () => undefined }, agentPresets: { serviceFor: () => undefined },
      sessionProjections: { snapshot: () => ({ values: {} }) },
      settings: { writable: false, get: () => undefined, describe: () => [] },
      timer: { setTimeout: () => () => {}, setInterval: () => () => {} },
    };
    for (const [name, value] of Object.entries(services)) ctx.reflect.provide(name, value);
    for (const id of ['stt', 'mobile', 'session-search', 'archive-manager', 'compaction-selector', 'subagent-selection', 'subscriptions', 'operations', 'performance']) {
      await ctx.plugin(DEFAULT_COMPONENTS.find(c => c.id === id).hostPlugin, {}).await();
    }
    const transport = ctx.connection.createSharedFetchHandler('/api');
    const call = (method, origin = 'http://localhost:12345') => {
      const list = method === 'mobile-nav.host-files.list';
      const type = method.startsWith('subscriptions-auth.') ? 'text/plain' : 'application/json';
      const payload = method === 'spig-subagent.get' ? { scope: 'global' } : {};
      const request = new Request(`http://dsh.internal/api/${method}${list ? '?path=relative' : ''}`, {
        method: list ? 'GET' : 'POST', headers: { host: 'localhost:12345', origin, 'content-type': type },
        body: list ? undefined : JSON.stringify({ type: 'client-request', method, rpcId: 'offline', payload }),
      });
      return transport.fetch(request, admitted ?? browser);
    };
    const ticket = await call('spig-stt.ticket');
    assert.equal(ticket.status, 200, 'an admitted browser must be able to start dictation');
    assert.equal(ticket.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await ticket.json()).result, { ok: true, value: { provider: 'nemotron', language: 'pt', credential: null } });
    // Reach input validation without deleting a session, saving a selection,
    // reading a directory, sending audio or changing provider settings.
    const checks = [
      ['spig-stt.transcribe', 415, 403],
      ['mobile-nav.session.delete', 400, 403],
      ['mobile-nav.host-files.list', 400, 403],
      ['spig-search.scanSession', 'search/bad-request', 'search/forbidden'],
      ['spig-operations.status', 'ok', 403],
      ['spig-operations.metrics', 'operations/bad-request', 403],
      ['spig-operations.fast', 'operations/bad-request', 403],
      ['spig-operations.powershell', process.platform === 'win32' ? 'ok' : 'operations/unsupported', 403],
      ['spig-performance.status', 'ok', 403],
      ['spig-performance.updateUi', 'performance/bad-request', 403],
      ['spig-performance.updateHost', 'performance/bad-request', 403],
      ['spig-performance.applyPreset', 'performance/bad-request', 403],
      ['spig-archive.capabilities', 'ok', 'archive/forbidden'],
      ['spig-compaction.set', 'compaction/bad-request', 'compaction/forbidden'],
      ['spig-subagent.get', 'ok', 'spig-subagent/forbidden'],
    ];
    async function checkRoutes(allowed) {
      const actual = {}, expected = {};
      for (const [method, success, denied] of checks) {
        const response = await call(method);
        const result = response.status === 200 ? (await response.json()).result : null;
        actual[method] = result ? (result.ok ? 'ok' : result.error.code) : response.status;
        expected[method] = allowed ? success : denied;
      }
      assert.deepEqual(actual, expected);
    }
    await checkRoutes(true);
    const before = reads;
    assert.ok(before > 0);
    assert.equal((await call('spig-stt.ticket', 'https://other.invalid')).status, 403);
    await browser.dispose();
    for (const peer of [browser, api, undefined]) {
      admitted = peer;
      await checkRoutes(false);
      for (const endpoint of ['get', 'update', 'setKey', 'ticket']) {
        assert.equal((await call(`spig-stt.${endpoint}`)).status, 403, endpoint);
      }
    }
    assert.equal(reads, before, 'denials precede all credential reads');
  });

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
        await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      }
    });
    const toolkit = await import('../lib/index.js');
    const { DEFAULT_COMPONENTS } = await import('../src/components/index.js');
    const ids = DEFAULT_COMPONENTS.map(component => component.id);
    const statePath = join(home, 'components.json');
    await writeFile(statePath, JSON.stringify({ components: Object.fromEntries(ids.map(id => [id, false])) }));

    const { Context } = requireDsh('@deepseek-ai/cordis');
    const ctx = new Context();
    // DSH 0.3: the data service owns the log; the store enters the Session built from it.
    const createSession = async (id, { meta } = {}) => {
      const session = ctx.sessions.prepare(await ctx.sessionData.create(id, meta), { mode: 'create' });
      ctx.sessions.enter(session);
      ctx.sessions.announce(session);
      return session;
    };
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
    const browserPeer = { principal: { kind: 'owner' } };
    ctx.reflect.provide('connection.authentication', {});
    ctx.reflect.provide('connection', { browserPeer, admit: () => ({ peer: browserPeer }), fetch: { register(route) {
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
    // Doubles for business data; actual Cordis tracks provision/removal.
    const archivedSessionIds = Object.freeze([]);
    const workspaceRegistry = Object.freeze({ list: () => [], get archivedSessionIds() { return archivedSessionIds; } });
    ctx.reflect.provide('workspaceRegistry', workspaceRegistry);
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
      const method = endpoint.includes('.') ? endpoint : `spig-toolkit.${endpoint}`;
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
    const hostRoutes = ['/api/spig-toolkit.checkVersions', '/api/spig-toolkit.events', '/api/spig-toolkit.installVersion', '/api/spig-toolkit.setComponent', '/api/spig-toolkit.setProviderOrder', '/api/spig-toolkit.status'];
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

    await mount(requireDsh('@deepseek-ai/dsh-session-data-persisted').default);
    const session = await mount(requireDsh('@deepseek-ai/dsh-session-store').default);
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

    // Exercise all real host wrappers with offline business services and no legacy Mobile.
    const allIds = ['subscriptions', 'thinking-provider', 'session-search', 'general-configs',
      'subagent-selection', 'archive-manager', 'compaction-selector', 'mobile', 'stt', 'operations', 'performance'];
    assert.deepEqual([...ids].sort(), [...allIds].sort());
    await mount(requireDsh('@deepseek-ai/dsh-llm').default);
    const adapters = ctx.get('llm').adapters;
    assert.equal(adapters.size, 0);
    const services = {
      pluginManager: { listPlugins: async () => [] },
      settings: { writable: false, get: () => undefined, describe: () => [], update: () => assert.fail('read-only') },
      timer: { setTimeout: () => () => {}, setInterval: () => () => {} },
      subagents: { spawn: async () => { throw new Error('offline'); } },
      agents: { get: () => undefined }, agentPresets: { serviceFor: () => undefined },
      sessionProjections: { snapshot: () => ({ values: {} }) },
    };
    for (const [key, service] of Object.entries(services)) {
      if (!ctx.get(key)) ctx.reflect.provide(key, service);
    }
    const allConfig = { statePath, generalConfigs: { statePath: join(home, 'general-test.json') },
      operations: { statePath: join(home, 'operations-test.json') },
      performance: { settingsPath: join(home, 'performance-test.json') } };
    const allHost = await mount(toolkit, allConfig);
    for (const id of allIds) {
      const row = await toggle(id, true);
      assert.equal(row.state, 'active', JSON.stringify(row));
    }
    const assertTogether = async () => {
      const rows = (await rpc('status')).components;
      assert.deepEqual(rows.filter(c => c.active && c.state === 'active').map(c => c.id).sort(), [...allIds].sort());
      assert.deepEqual(duplicates, []);
      assert.ok(adapters.size > 0, 'Subscriptions registered adapters with DSH');
      assert.ok(routes.has('/api/mobile-nav.session.delete'));
      assert.ok(routes.has('/api/spig-stt.ticket'));
      assert.ok(routes.has('/api/spig-operations.status'));
      assert.ok(routes.has('/api/spig-performance.status'));
      assertConsumer();
    };
    await assertTogether();
    // Exercise the pinned Host dispatcher without opening a listener. A direct
    // call to route.fetch would bypass the Host's principal check entirely.
    const { HostConnectionService } = requireDsh('@deepseek-ai/dsh-client-connection');
    let calls = 0;
    const fetchRoutes = new Map([...routes].map(([path, route]) => [path, {
      methods: new Set(route.methods), requestBody: route.requestBody,
      fetch: request => { calls++; return route.fetch(request); },
    }]));
    const transport = HostConnectionService.prototype.createSharedFetchHandler.call({ fetchRoutes }, '/api');
    const agent = { principal: { kind: 'agent' } };
    for (const [path, route] of fetchRoutes) {
      for (const method of route.methods) {
        const request = new Request(`http://offline.invalid${path}`, { method });
        assert.equal((await transport.fetch(request, agent)).status, 403, path);
      }
    }
    assert.equal(calls, 0);
    const ownerProbe = await transport.fetch(new Request('http://offline.invalid/api/mobile-nav.session.delete', {
      method: 'POST', body: '{}',
    }), browserPeer);
    assert.equal(ownerProbe.status, 400);
    assert.equal((await ownerProbe.json()).error.code, 'invalid-session-id');
    assert.equal(calls, 1);
    const expectedSettings = { sidebarBottom: { settingsGear: false }, conversationHeader: { todoReminder: false, todoReminderMessage: 'Atualize a lista.' } };
    assert.equal((await rpc('spig-general.get')).settings.sidebarBottom.settingsGear, true);
    assert.deepEqual((await rpc('spig-general.update', expectedSettings)).settings, expectedSettings);
    async function checkOperations() {
      const [general, archive] = await Promise.all([rpc('spig-general.get'), rpc('spig-archive.capabilities')]);
      assert.deepEqual(general.settings, expectedSettings);
      assert.equal(archive.canListArchived, true);
      assert.equal(archive.canTrash, true);
      assert.equal(archive.physicalDeleteSupported, false, 'no physical persistence in this fixture');
      const mobile = routes.get('/api/mobile-nav.session.delete');
      const invalid = await mobile.fetch(new Request(`http://offline.invalid${mobile.path}`, { method: 'POST', body: '{}' }));
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error.code, 'invalid-session-id');
      assertConsumer();
    }
    await checkOperations();
    const expectedRoutes = [...routes.keys()].sort();
    const expectedAdapters = [...adapters.keys()].sort();
    for (const id of allIds) {
      assert.equal((await toggle(id, false)).state, 'disabled');
      const siblings = (await rpc('status')).components.filter(c => c.id !== id);
      assert.equal(siblings.filter(c => c.active).length, allIds.length - 1, `lost a sibling turning off ${id}`);
      if (id === 'subscriptions') assert.equal(adapters.size, 0);
      await toggle(id, true);
      await t.waitFor(assertTogether, { timeout: 3000, interval: 10 });
      assert.deepEqual([...adapters.keys()].sort(), expectedAdapters, id);
      assert.deepEqual([...routes.keys()].sort(), expectedRoutes, id);
      await checkOperations();
    }
    await dispose(allHost);
    assert.equal(routes.size, 0);
    assert.equal(adapters.size, 0);
    const restored = await mount(toolkit, allConfig);
    await t.waitFor(assertTogether, { timeout: 3000, interval: 10 });
    await checkOperations();
    assert.deepEqual([...routes.keys()].sort(), expectedRoutes);
    for (const id of [...allIds].reverse()) await toggle(id, false);
    await assertAllOff();
    await dispose(restored);
    assert.equal(routes.size, 0);
    assert.equal(adapters.size, 0);

    // A Cordis fiber waiting for a required service exists but is NOT active.
    const bare = new Context();
    function provideWorkspaceRegistry() {
      return bare.plugin({ name: 'test:workspace-registry-provider', apply(pCtx) {
        pCtx.reflect.provide('workspaceRegistry', workspaceRegistry);
      } });
    }
    const bareRoutes = new Map();
    bare.reflect.provide('connection.authentication', {});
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
    // Neither sessionQuery nor workspaceRegistry is present in this scope yet.
    const waiting = await bareRpc({ id: 'session-search', enabled: true });
    assert.equal(waiting.enabled, true);
    assert.equal(waiting.state, 'waiting', 'pending injection reports explicit waiting state');
    assert.ok(searchRoutes.every((route) => !bareRoutes.has(route)));
    assert.equal(waiting.active, false, 'a pending injection must not be reported as active');

    // Open SSE before late provision: activation/removal must push spontaneously.
    const sseAbort = new AbortController();
    t.after(() => sseAbort.abort());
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

    let revision = initialPush.revision;
    async function assertSearchTransition(active, reason) {
      await t.waitFor(() => {
        assert.ok(searchRoutes.every(route => bareRoutes.has(route) === active), reason);
      }, { timeout: 3000, interval: 10 });
      const push = await readEvent();
      assert.ok(push.revision > revision, reason);
      revision = push.revision;
      const search = push.components.find(c => c.id === 'session-search');
      assert.deepEqual([search.enabled, search.active, search.state], [true, active, active ? 'active' : 'waiting'], reason);
    }

    const sqFork = bare.plugin({ name: 'test:session-query-provider', apply(pCtx) { pCtx.reflect.provide('sessionQuery', native); } });
    await sqFork.await();
    assert.ok(searchRoutes.every(route => !bareRoutes.has(route)), 'sessionQuery alone must not mount Search');
    const wrFork = provideWorkspaceRegistry();
    await assertSearchTransition(true, 'late workspaceRegistry provision activates Search');

    await wrFork.dispose();
    await assertSearchTransition(false, 'workspaceRegistry removal withdraws routes and returns to waiting');
    assert.equal(bare.get('sessionQuery').probe(), 'existing query', 'workspaceRegistry removal leaves sessionQuery available');

    const remountedRegistry = provideWorkspaceRegistry();
    await assertSearchTransition(true, 'restoring workspaceRegistry reactivates Search');
    await sqFork.dispose();
    await assertSearchTransition(false, 'sessionQuery removal also withdraws routes and returns to waiting');
    assert.deepEqual(bare.get('workspaceRegistry').archivedSessionIds, [], 'sessionQuery removal leaves workspaceRegistry available');
    await remountedRegistry.dispose();
    sseAbort.abort();
    await reader.cancel();

    await bareHost.dispose(); // Dispose while Search is enabled, not just after an explicit toggle off.
    assert.equal(bareRoutes.size, 0);
    await dispose(session);
    assertConsumer();
    assert.deepEqual(duplicates, []);
  });
}
