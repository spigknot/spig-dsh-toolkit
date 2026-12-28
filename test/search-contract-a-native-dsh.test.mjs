import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const dsh = name => `@deepseek-ai/dsh-${name}`;
const packages = ['session-store', 'session-projection', 'session-data-persisted', 'llm', 'session-title', 'session-persistence-jsonl', 'storage', 'storage-json',
  'storage-domain', 'workspace', 'session-query-sqlite', 'session-query'].map(dsh);
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...packages]);
const title = 'Contrato A: Search independente com registro durável no DSH instalado';
const direct = 'spig-search.scanSession';
const global = 'spig-search.scanGlobal';

if (executable) {
  test(title, () => runDshIntegrationFile(executable, import.meta.url, 60_000));
} else {
  test(title, { skip, timeout: 30_000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'search-native-contract-a-'));
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    const mounted = [];
    t.after(async () => {
      try {
        for (const fiber of mounted.reverse()) await fiber.dispose();
      } finally {
        if (previousHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = previousHome;
        await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      }
    });
    const { Context } = requireDsh('@deepseek-ai/cordis');
    const mod = name => requireDsh(dsh(name));
    const plugin = name => mod(name).default ?? mod(name);
    const { createUserMessage } = mod('llm');
    // Register the installed title event vocabulary, but do not mount a title
    // provider or invoke any model. All titles are explicit fixture events.
    mod('session-title');
    const { SqliteSessionQueryEngine } = mod('session-query-sqlite');
    const queryLib = mod('session-query');
    const { apply: applyToolkit } = await import('../lib/index.js');
    const { DEFAULT_COMPONENTS } = await import('../src/components/index.js');
    const ctx = new Context();
    // DSH 0.3: the data service owns the log; the store enters the Session built from it.
    const createSession = async (id, { meta } = {}) => {
      const session = ctx.sessions.prepare(await ctx.sessionData.create(id, meta), { mode: 'create' });
      ctx.sessions.enter(session);
      ctx.sessions.announce(session);
      return session;
    };
    async function mount(entry, config) {
      const fiber = ctx.plugin(entry, config);
      mounted.push(fiber);
      await fiber.await();
      return fiber;
    }
    async function dispose(fiber) {
      await fiber.dispose();
      mounted.splice(mounted.indexOf(fiber), 1);
    }

    // Only connection/loader are test facades. RPC handlers run verbatim and
    // in-process; no listener, login, session logs or profile from outside home.
    const browserPeer = { principal: { kind: 'owner' } };
    const routes = new Map();
    ctx.reflect.provide('connection.authentication', {});
    ctx.reflect.provide('connection', {
      browserPeer,
      admit: () => ({ peer: browserPeer }),
      fetch: { register(route) {
        assert.ok(!routes.has(route.path), `duplicate route: ${route.path}`);
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      } },
    });
    const trace = { observe: [], classify: [], metadata: [] };
    const originalObserve = SqliteSessionQueryEngine.prototype.observeSession;
    t.mock.method(SqliteSessionQueryEngine.prototype, 'observeSession', function (id, options) {
      trace.observe.push(id);
      return originalObserve.call(this, id, options);
    });
    const originalFilter = SqliteSessionQueryEngine.prototype.filterSessions;
    t.mock.method(SqliteSessionQueryEngine.prototype, 'filterSessions', function (filters, signal) {
      trace.metadata.push(structuredClone(filters));
      return originalFilter.call(this, filters, signal);
    });
    ctx.reflect.provide('loader', { async import(name) {
      assert.equal(name, dsh('session-query'));
      return { ...queryLib, buildSessionEventRecords(id, events) {
        trace.classify.push(id);
        return queryLib.buildSessionEventRecords(id, events);
      } };
    } });
    function resetTrace() { for (const calls of Object.values(trace)) calls.length = 0; }
    function rejectBody(id) {
      assert.ok(!trace.observe.includes(id), `${id}: no body observation`);
      assert.ok(!trace.classify.includes(id), `${id}: no body classification`);
    }
    async function rpc(method, payload = {}) {
      const route = routes.get(`/api/${method}`);
      assert.ok(route, `route missing: ${method}`);
      const res = await route.fetch(new Request(`http://offline.invalid${route.path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'native-contract-a', method, payload }),
      }));
      assert.equal(res.status, 200);
      return (await res.json()).result;
    }
    async function ok(method, payload) {
      const result = await rpc(method, payload);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.value;
    }
    async function setComponent(id, enabled) {
      const { component } = await ok('spig-toolkit.setComponent', { id, enabled });
      assert.equal(component.enabled, enabled);
      await t.waitFor(async () => {
        const { components } = await ok('spig-toolkit.status');
        assert.equal(components.find(entry => entry.id === id).active, enabled);
      }, { timeout: 3000, interval: 10 });
    }
    async function onlyComponents(expected) {
      const { components } = await ok('spig-toolkit.status');
      assert.deepEqual(components.filter(entry => entry.enabled).map(entry => entry.id).sort(), [...expected].sort());
      assert.deepEqual(components.filter(entry => entry.active).map(entry => entry.id).sort(), [...expected].sort());
    }

    await mount(plugin('session-data-persisted'));
    await mount(plugin('session-store'));
    await mount(plugin('session-projection'));
    await mount(plugin('session-persistence-jsonl'), { root: join(home, 'sessions'), compression: 'none' });
    await mount(plugin('storage'));
    const storageRoot = join(home, 'storage');
    const storageBackend = () => mount(plugin('storage-json'), { root: storageRoot });
    const domainLayer = () => mount(plugin('storage-domain'), { backend: 'json' });
    const workspaceLayer = () => mount(plugin('workspace'));
    let backend = await storageBackend();
    let domain = await domainLayer();
    let workspaceFiber = await workspaceLayer();
    const indexPath = join(home, 'never-opened.sqlite3');
    await mount(plugin('session-query-sqlite'), { path: indexPath, openAt: 'never' });
    const nativeQuery = ctx.get('sessionQuery');
    assert.equal(nativeQuery.config.openAt, 'never');
    const countQueryEngines = () => [...ctx.registry.keys()].filter(key => key?.name === 'SqliteSessionQueryEngine').length;
    assert.equal(countQueryEngines(), 1);

    const term = 'nativequartz';
    const ids = ['p5-native-eligible', 'p5-native-archived', 'p5-native-second'];
    const [eligible, archived, second] = ids;
    const archivedTitle = 'Native archival title only';
    for (const [id, sessionTitle] of [[eligible, 'Native eligible title'], [archived, archivedTitle], [second, 'Native second title']]) {
      const session = await createSession(id, { meta: { cwd: home } });
      session.append('session/title', { title: sessionTitle, messageSeqs: [], source: { kind: 'user' } });
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `${term} ${id}` }],
        source: { kind: 'user' } }), { surfaceOp: 'append' });
    }
    const workspace = await ctx.workspaceRegistry.create(home);
    for (const id of ids) await workspace.attachSession(id);
    await ctx.workspaceRegistry.archiveSession(archived);
    assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, [archived]);
    assert.ok(ctx.workspaceRegistry.get(workspace.id).sessionIds.includes(archived), 'archiving preserves membership');
    // Replace the actual domain and backend instances too. The archive state
    // must return from disk, not from a JS object that survived the remount.
    await dispose(workspaceFiber);
    await dispose(domain);
    await dispose(backend);
    backend = await storageBackend();
    domain = await domainLayer();
    workspaceFiber = await workspaceLayer();
    assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, [archived]);
    assert.ok(ctx.workspaceRegistry.get(workspace.id).sessionIds.includes(archived));
    // Native title projection is checked separately: it is not a Search RPC
    // and is not counted as Search body I/O. Browser decides title visibility.
    assert.equal((await nativeQuery.readTitle(archived)).title, archivedTitle);
    t.diagnostic(`durable workspace reopened: ${archived} archived, still member, native title preserved`);

    const statePath = join(home, 'components.json');
    await writeFile(statePath, JSON.stringify({ components: Object.fromEntries(DEFAULT_COMPONENTS.map(({ id }) => [id, false])) }));
    await mount({ name: 'spig-toolkit-native-test', apply(child) { applyToolkit(child, { statePath }); } });
    await onlyComponents([]);
    await setComponent('session-search', true);
    await onlyComponents(['session-search']);
    assert.ok(!routes.has('/api/spig-archive.capabilities'));
    assert.equal(countQueryEngines(), 1);

    const blocked = { sessionId: archived, term };
    const mixed = { ids, term, limit: 1 };
    async function measureSearch() {
      resetTrace();
      const blockedResult = await rpc(direct, blocked);
      assert.deepEqual([blockedResult.ok, blockedResult.error?.code], [false, 'search/not-found']);
      assert.deepEqual(trace, { observe: [], classify: [], metadata: [] });
      const first = await ok(global, mixed);
      assert.deepEqual(first.items.map(item => item.sessionId), [eligible]);
      assert.match(first.items[0].snippet, new RegExp(`${term} ${eligible}`));
      assert.equal(first.scannedSessions, 1);
      assert.equal(first.complete, false);
      assert.ok(first.nextCursor, 'fixture must exercise a real continuation');
      const next = await ok(global, { ...mixed, cursor: first.nextCursor });
      assert.deepEqual(next.items.map(item => item.sessionId), [second]);
      assert.equal(next.scannedSessions, 1);
      assert.equal(next.complete, true);
      assert.equal(next.nextCursor, undefined);
      rejectBody(archived);
      assert.deepEqual(trace.observe, [eligible, second]);
      assert.deepEqual(trace.metadata.map(filters => filters[0].values), [[eligible, second], [second]]);
      // The classifier is allowed to reuse a folded immutable observation.
      assert.ok(trace.classify.every(id => id === eligible || id === second));
      return { blocked: blockedResult, pages: [first, next], trace: structuredClone(trace) };
    }

    const before = await measureSearch();
    t.diagnostic(`Search alone: hits=${before.pages.flatMap(page => page.items.map(item => item.sessionId))} scanned=${before.pages.map(page => page.scannedSessions)} observed=${before.trace.observe} classified=${before.trace.classify}`);
    await ctx.workspaceRegistry.unarchiveSession(archived);
    assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, []);
    resetTrace();
    const restored = await ok(direct, blocked);
    assert.match(restored.items[0].snippet, new RegExp(`${term} ${archived}`));
    assert.deepEqual(trace.observe, [archived]);
    assert.deepEqual(trace.classify, [archived]);
    const formerlyVisible = await ok(direct, { ...blocked, limit: 1 });
    assert.ok(formerlyVisible.nextCursor);
    await ctx.workspaceRegistry.archiveSession(archived);
    resetTrace();
    const deniedCursor = await rpc(direct, { ...blocked, cursor: formerlyVisible.nextCursor });
    assert.deepEqual([deniedCursor.ok, deniedCursor.error?.code], [false, 'search/not-found']);
    rejectBody(archived);
    t.diagnostic('native unarchive restores body; native rearchive blocks a valid existing cursor without observing');

    await setComponent('session-search', false);
    await onlyComponents([]);
    assert.ok(!routes.has(`/api/${direct}`) && !routes.has(`/api/${global}`));
    assert.equal(countQueryEngines(), 1);
    assert.equal((await nativeQuery.readTitle(archived)).title, archivedTitle);
    assert.equal((await nativeQuery.filterSessions([{ kind: 'id', values: ids }])).length, ids.length);
    await assert.rejects(nativeQuery.searchSessions({ query: term }), { code: 'SESSION_QUERY_SEARCH_DISABLED' });
    await setComponent('session-search', true);
    await onlyComponents(['session-search']);

    // Separate comparison: Archive's switch is the only variable. Prime
    // the Search fold cache before taking the OFF/ON/OFF measurements.
    await measureSearch();
    const archiveOff = await measureSearch();
    await setComponent('archive-manager', true);
    await onlyComponents(['session-search', 'archive-manager']);
    assert.ok(routes.has('/api/spig-archive.capabilities'));
    const archiveOn = await measureSearch();
    await setComponent('archive-manager', false);
    await onlyComponents(['session-search']);
    assert.ok(!routes.has('/api/spig-archive.capabilities'));
    assert.deepEqual(archiveOn, archiveOff, 'Archive toggle must not alter Search results, I/O or page budgets');
    assert.deepEqual(await measureSearch(), archiveOff);
    assert.equal(countQueryEngines(), 1);
    assert.ok(!(await readdir(home)).some(name => name.startsWith('never-opened.sqlite3')));
    t.diagnostic(`Archive OFF/ON/OFF equal: results, scanned per page=${archiveOff.pages.map(page => page.scannedSessions)}, body observations=${archiveOff.trace.observe.length}, classifier calls=${archiveOff.trace.classify.length}, metadata batches=${archiveOff.trace.metadata.length}; SQLite file absent`);
  });
}
