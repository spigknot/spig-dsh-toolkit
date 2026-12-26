import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionSearchComponent } from '../src/components/session-search.js';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const sqlite = '@deepseek-ai/dsh-session-query-sqlite';
const queryPkg = '@deepseek-ai/dsh-session-query';
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-session-data-persisted', '@deepseek-ai/dsh-llm', sqlite, queryPkg]);

if (executable) {
  test('exact session search on installed DSH', () => runDshIntegrationFile(executable, import.meta.url, 60_000));
} else {
  test('component scans native corpus without mounting an index', { skip }, async (t) => {
    const { Context } = requireDsh('@deepseek-ai/cordis');
    const { createUserMessage, createAssistantMessage } = requireDsh('@deepseek-ai/dsh-llm');
    const { compileSessionTextFilter: nativePattern } = requireDsh(queryPkg);
    const ctx = new Context();
    // DSH 0.3: the data service owns the log; the store enters the Session built from it.
    const createSession = async (id, { meta } = {}) => {
      const session = ctx.sessions.prepare(await ctx.sessionData.create(id, meta), { mode: 'create' });
      ctx.sessions.enter(session);
      ctx.sessions.announce(session);
      return session;
    };
    const mounted = [];
    t.after(async () => { for (const f of mounted.reverse()) await f.dispose(); });

    const browserPeer = { principal: { kind: 'owner' } };
    const routes = new Map();
    ctx.reflect.provide('connection.authentication', {});
    ctx.reflect.provide('connection', {
      browserPeer,
      admit: () => ({ peer: browserPeer }),
      fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    });
    ctx.reflect.provide('loader', { import: async (name) => requireDsh(name) });
    // Only the visibility projection is a double; the session corpus, classifier
    // and query provider below remain native. P5 covers the durable registry.
    let archivedSessionIds = Object.freeze([]);
    ctx.reflect.provide('workspaceRegistry', Object.freeze({
      get archivedSessionIds() { return archivedSessionIds; },
    }));

    const providerFibers = () => [...ctx.registry.keys()].filter((key) => key?.name === 'SqliteSessionQueryEngine').length;
    await ctx.plugin(requireDsh('@deepseek-ai/dsh-session-data-persisted').default);
    const sessions = ctx.plugin(requireDsh('@deepseek-ai/dsh-session-store').default);
    mounted.push(sessions);
    await sessions.await();
    await ctx.plugin(requireDsh('@deepseek-ai/dsh-session-projection').default);
    const provider = ctx.plugin(requireDsh(sqlite).default ?? requireDsh(sqlite), {
      path: ':memory:',
      openAt: 'never',
    });
    mounted.push(provider);
    await provider.await();
    assert.equal(providerFibers(), 1, 'exactly one native query provider is mounted');
    assert.ok(ctx.get('sessionQuery'), 'native query service must be present');

    const user = (text, source = { kind: 'user' }) => createUserMessage({ content: [{ type: 'text', text }], source });
    const assistant = (text) => createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'fixture-provider', model: 'fixture-model' },
    });
    const s1 = await createSession('spig-scan-s1', { meta: { cwd: process.cwd() } });
    s1.append('user/message', user('the lighthouse keeper logged the storm'), { surfaceOp: 'append' });
    s1.append('assistant/message', { turn: 1, step: 0, message: assistant('noted the storm damage near the cliffs'), stream: [] }, { surfaceOp: 'append' });
    s1.append('user/message', user('runtime-context snapshot noise storm', { kind: 'runtime-context', form: 'snapshot', sections: [] }), { surfaceOp: 'append' });
    const s2 = await createSession('spig-scan-s2', { meta: { cwd: process.cwd() } });
    s2.append('user/message', user('unrelated chatter about gardening'), { surfaceOp: 'append' });
    const sub = await createSession('spig-scan-sub', { meta: { cwd: process.cwd(), origin: 'subagent' } });
    sub.append('user/message', user('the subagent storm report'), { surfaceOp: 'append' });

    const fiber = ctx.plugin(sessionSearchComponent.hostPlugin);
    mounted.push(fiber);
    await fiber.await();
    assert.ok(routes.has('/api/spig-search.scanSession'));
    assert.ok(routes.has('/api/spig-search.scanGlobal'));
    assert.equal(providerFibers(), 1, 'the component mounts no query provider of its own');
    // The component resolves the ambient provider instead of shadowing it.
    // (Live Cordis services compare by resolution, never by reference: every
    // ctx.get() call returns a fresh accessor, so identity is not asserted.)
    assert.ok(fiber.ctx.get('sessionQuery'), 'component scope sees a sessionQuery service');

    async function request(path, method, payload) {
      const route = routes.get(path);
      const response = await route.fetch(new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 't', method, payload }),
      }));
      return (await response.json()).result;
    }
    async function call(path, method, payload) {
      const result = await request(path, method, payload);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.value;
    }

    // scanSession: finds both messages, skips the synthetic one, paginates.
    const page1 = await call('/api/spig-search.scanSession', 'spig-search.scanSession', { sessionId: s1.id, term: 'storm', limit: 1 });
    assert.equal(page1.items.length, 1);
    assert.deepEqual([page1.items[0].seq, page1.items[0].ordinal], [0, 0]);
    assert.ok(page1.items[0].snippet.includes('storm'));
    assert.ok(page1.nextCursor);
    const page2 = await call('/api/spig-search.scanSession', 'spig-search.scanSession', { sessionId: s1.id, term: 'storm', limit: 10, cursor: page1.nextCursor });
    assert.deepEqual(page2.items.map((item) => [item.seq, item.ordinal]), [[1, 0]]);
    assert.equal(page2.nextCursor, undefined);
    const synth = await call('/api/spig-search.scanSession', 'spig-search.scanSession', { sessionId: s1.id, term: 'snapshot noise', limit: 10 });
    assert.equal(synth.items.length, 0, 'synthetic runtime-context messages never match');

    // scanGlobal: sessions with real occurrences, whatever their origin.
    // Real corpora keep working conversations in subagent sessions; excluding
    // them emptied global search while titles still matched (2.2.1).
    const global = await call('/api/spig-search.scanGlobal', 'spig-search.scanGlobal', { ids: [s1.id, s2.id, sub.id, 'spig-scan-ghost'], term: 'storm', limit: 10 });
    assert.equal(global.complete, true);
    assert.deepEqual(global.items.map((item) => item.sessionId), [s1.id, sub.id]);
    assert.ok(global.items[0].snippet.includes('storm'));

    // Change only native visibility while retaining the same real corpus.
    const directPath = '/api/spig-search.scanSession';
    const directMethod = 'spig-search.scanSession';
    archivedSessionIds = Object.freeze([s1.id]);
    const blocked = await request(directPath, directMethod, { sessionId: s1.id, term: 'storm', cursor: page1.nextCursor });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'search/not-found');
    const visible = await call('/api/spig-search.scanGlobal', 'spig-search.scanGlobal', { ids: [s1.id, sub.id], term: 'storm' });
    assert.deepEqual(visible.items.map(({ sessionId }) => sessionId), [sub.id]);
    archivedSessionIds = Object.freeze([]);
    const restored = await call(directPath, directMethod, { sessionId: s1.id, term: 'storm' });
    assert.equal(restored.items.length, 2);

    // Unknown sessions report not-found, not a gateway failure.
    const missing = await request(directPath, directMethod, { sessionId: 'spig-scan-ghost', term: 'storm' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'search/not-found');

    // Native parity: identical match sets on representative samples.
    for (const sample of ['Storm DAMAGE', 'keeper logged\nthe storm', 'sto(rm)?']) {
      const mine = new RegExp(sample.trim().split(/\s+/u).map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\s+'), 'igu');
      const native = nativePattern(sample);
      for (const haystack of ['the Storm DAMAGE report', 'keeper logged\nthe storm', 'sto(rm)? literal']) {
        assert.equal(mine.test(haystack), native.test(haystack), `${sample} on ${JSON.stringify(haystack)}`);
      }
    }

    await fiber.dispose();
    mounted.pop();
    assert.equal(routes.size, 0, 'disposing the component removes both scan routes');
    assert.equal(providerFibers(), 1, 'disposing the component leaves the native provider alone');
    // The native corpus keeps working after the component is gone.
    const records = await ctx.get('sessionQuery').filterSessions([{ kind: 'id', values: [s1.id] }]);
    assert.equal(records.length, 1);
  });
}
