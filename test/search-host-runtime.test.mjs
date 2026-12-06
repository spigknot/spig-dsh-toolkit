import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SEARCH_QUERY_VERSION,
  createSessionSearchHost,
  fingerprintGlobalRequest,
  fingerprintSessionRequest,
} from '../src/components/session-search/runtime.js';
import { SearchError, encodeCursor, requestFingerprint } from '../src/components/session-search/scan.js';

function eventsOf(texts) {
  return texts.map(([seq, role, text], i) => ({
    seq,
    type: role === 'user' ? 'user/message' : 'assistant/message',
    surfaceOp: 'append',
    data: role === 'user'
      ? { id: `m${i}`, role, source: { kind: 'user' }, content: [{ type: 'text', text }] }
      : { turn: 1, step: 0, message: { id: `m${i}`, role, source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] }, stream: [] },
  }));
}

function fakeQuery({ sessions, failures = {} }) {
  return {
    async filterSessions([{ values }]) {
      return values
        .filter((id) => sessions[id] !== undefined)
        .map((id) => ({ header: { id, origin: sessions[id].origin }, live: true, persisted: false }));
    },
    async observeSession(sessionId) {
      if (failures[sessionId]) throw failures[sessionId];
      const found = sessions[sessionId];
      if (!found) {
        const error = new Error(`session "${sessionId}" not found`);
        error.code = 'SESSION_QUERY_SESSION_NOT_FOUND';
        throw error;
      }
      return {
        header: { id: sessionId },
        events: found.events,
        [Symbol.dispose]() {},
      };
    },
  };
}

function classifier(sessionId, events) {
  return events.map((event) => ({ sessionId, seq: event.seq, type: event.type, surface: 'current' }));
}

const emptyWorkspaceRegistry = Object.freeze({ archivedSessionIds: Object.freeze([]) });

const hostWith = (sessions, overrides = {}) => createSessionSearchHost({
  workspaceRegistry: emptyWorkspaceRegistry,
  sessionQuery: fakeQuery({ sessions }),
  buildSessionEventRecords: classifier,
  ...overrides,
});

const SESSIONS = {
  s1: { events: eventsOf([[0, 'user', 'the lighthouse keeper logged the storm'], [1, 'assistant', 'noted storm damage']]) },
  s2: { events: eventsOf([[0, 'user', 'unrelated gardening chatter']]) },
  sub: { origin: 'subagent', events: eventsOf([[0, 'user', 'subagent storm report']]) },
};

test('scanSessionPage reads one atomic observation and disposes it', async () => {
  let disposed = 0;
  const query = fakeQuery({ sessions: SESSIONS });
  const host = createSessionSearchHost({
    workspaceRegistry: emptyWorkspaceRegistry,
    sessionQuery: {
      ...query,
      async observeSession(id, options) {
        assert.equal(options.projectionMode, 'none', 'projections stay off for scans');
        const observation = await query.observeSession(id);
        return { ...observation, [Symbol.dispose]() { disposed += 1; } };
      },
    },
    buildSessionEventRecords: classifier,
  });
  const page = await host.scanSessionPage({ sessionId: 's1', term: 'storm', limit: 10 });
  assert.deepEqual(page.items.map((item) => [item.seq, item.ordinal]), [[0, 0], [1, 0]]);
  assert.equal(page.nextCursor, undefined);
  assert.equal(disposed, 1, 'the observation lease is released in the same request');
});

test('paged cold observations reuse classification for the identical immutable event array, not for a changed snapshot', async () => {
 let folds=0;const session={events:eventsOf([[0,'user','one one']])};const host=hostWith({cold:session},{buildSessionEventRecords:(id,events)=>{folds++;return classifier(id,events);}});
 const query={sessionId:'cold',term:'one',limit:1};const a=await host.scanSessionPage(query);await host.scanSessionPage({...query,cursor:a.nextCursor});assert.equal(folds,1);
 session.events=eventsOf([[0,'user','new snapshot']]);assert.deepEqual((await host.scanSessionPage(query)).items,[]);assert.equal(folds,2);
});
test('scanGlobalPage searches subagent origins like any other session', async () => {
  // Regression: real corpora live in delegationDepth=1 subagent sessions.
  // Excluding them emptied global search while titles still listed them.
  const query = fakeQuery({
    sessions: SESSIONS,
    failures: { s2: Object.assign(new Error('disk gone'), { code: 'SESSION_QUERY_CORRUPT_SESSION' }) },
  });
  const host = createSessionSearchHost({ workspaceRegistry: emptyWorkspaceRegistry, sessionQuery: query, buildSessionEventRecords: classifier });
  const page = await host.scanGlobalPage({ ids: ['s1', 's2', 'sub', 'ghost'], term: 'storm', limit: 10 });
  assert.deepEqual(page.items.map((item) => item.sessionId), ['s1', 'sub']);
  assert.deepEqual(page.unreadable, [{ sessionId: 's2', code: 'search/unavailable' }]);
  assert.equal(page.complete, true);
});

test('natively archived sessions are skipped before any body is opened', async () => {
  const opened = [];
  const query = fakeQuery({ sessions: SESSIONS });
  const host = createSessionSearchHost({
    workspaceRegistry: { archivedSessionIds: ['sub'] },
    sessionQuery: { ...query, async observeSession(id, o) { opened.push(id); return query.observeSession(id, o); } },
    buildSessionEventRecords: classifier,
  });
  const page = await host.scanGlobalPage({ ids: ['s1', 'sub'], term: 'storm', limit: 10 });
  assert.deepEqual(page.items.map((item) => item.sessionId), ['s1']);
  assert.deepEqual(opened, ['s1'], 'the archived body is never read');
  await assert.rejects(host.scanSessionPage({ sessionId: 'sub', term: 'storm' }), (e) => e.code === 'search/not-found');
  assert.deepEqual(opened, ['s1']);
});

test('a vanished session between list and read is skipped, never fatal', async () => {
  const host = hostWith(SESSIONS);
  const page = await host.scanGlobalPage({ ids: ['ghost', 's1'], term: 'storm', limit: 10 });
  assert.deepEqual(page.items.map((item) => item.sessionId), ['s1']);
  assert.deepEqual(page.unreadable, []);
  assert.equal(page.complete, true);
});

test('expired budget still guarantees one session of progress per call', async () => {
  let now = 1000;
  const host = hostWith(SESSIONS, { now: () => now, timeBudgetMs: 0, maxSessionsPerCall: 25 });
  const first = await host.scanGlobalPage({ ids: ['s2', 's1'], term: 'storm', limit: 10 });
  assert.equal(first.complete, false, 'budget exhausted but the call must progress');
  assert.ok(first.nextCursor, 'a continuation cursor is always returned with partial work');
  assert.equal(first.scannedSessions, 1);
  const second = await host.scanGlobalPage({ ids: ['s2', 's1'], term: 'storm', limit: 10, cursor: first.nextCursor });
  assert.deepEqual(second.items.map((item) => item.sessionId), ['s1']);
  assert.equal(second.complete, true);
});

test('max sessions per call bounds zero-hit queries without feedback loss', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `empty-${i}`);
  const sessions = Object.fromEntries(ids.map((id) => [id, { events: eventsOf([[0, 'user', 'nothing relevant']]) }]));
  const host = hostWith(sessions, { maxSessionsPerCall: 3 });
  const first = await host.scanGlobalPage({ ids, term: 'storm', limit: 10 });
  assert.equal(first.items.length, 0);
  assert.equal(first.scannedSessions, 3);
  assert.equal(first.complete, false);
  assert.ok(first.nextCursor);
});

test('toggling the component off cancels in-flight requests', async () => {
  const lifetime = new AbortController();
  lifetime.abort(new Error('session-search was unloaded'));
  const host = hostWith(SESSIONS, { lifetimeSignal: lifetime.signal });
  await assert.rejects(host.scanSessionPage({ sessionId: 's1', term: 'storm' }), (error) => {
    assert.ok(error instanceof SearchError);
    return error.code === 'search/cancelled';
  });
  await assert.rejects(host.scanGlobalPage({ ids: ['s1'], term: 'storm' }), (error) => error.code === 'search/cancelled');
});

test('client cancellation surfaces as cancelled, never as unavailable', async () => {
  const host = hostWith(SESSIONS);
  const controller = new AbortController();
  controller.abort(new Error('client went away'));
  await assert.rejects(host.scanSessionPage({ sessionId: 's1', term: 'storm' }, controller.signal), (error) => error.code === 'search/cancelled');
});

test('multi-word AND and quoted phrases work in both scanSessionPage and scanGlobalPage', async () => {
  const host = hostWith(SESSIONS);
  // SESSIONS.s1 seq 0: 'the lighthouse keeper logged the storm'
  const andSession = await host.scanSessionPage({ sessionId: 's1', term: 'storm lighthouse', limit: 10 });
  assert.deepEqual(andSession.items.map((i) => i.seq), [0]);

  const exactMiss = await host.scanSessionPage({ sessionId: 's1', term: '"storm lighthouse"', limit: 10 });
  assert.deepEqual(exactMiss.items, []);

  const exactHit = await host.scanSessionPage({ sessionId: 's1', term: '"lighthouse keeper"', limit: 10 });
  assert.deepEqual(exactHit.items.map((i) => i.seq), [0]);

  const andGlobal = await host.scanGlobalPage({ ids: ['s1', 's2', 'sub'], term: 'report subagent', limit: 10 });
  assert.deepEqual(andGlobal.items.map((i) => i.sessionId), ['sub']);
});

test('versioned query fingerprint rejects legacy v1 cursors as stale', async () => {
  assert.equal(SEARCH_QUERY_VERSION, 2);
  const legacySessionFp = requestFingerprint({ endpoint: 'spig-search.scanSession', sessionId: 's1', term: 'storm' });
  assert.notEqual(fingerprintSessionRequest({ sessionId: 's1', term: 'storm' }), legacySessionFp);
  const legacyGlobalFp = requestFingerprint({ endpoint: 'spig-search.scanGlobal', ids: ['s1'], term: 'storm' });
  assert.notEqual(fingerprintGlobalRequest({ ids: ['s1'], term: 'storm' }), legacyGlobalFp);

  const host = hostWith(SESSIONS);
  const legacyCursor = encodeCursor({ fp: legacySessionFp, seq: 0, block: 0, index: 0, ordinal: 0 });
  await assert.rejects(
    host.scanSessionPage({ sessionId: 's1', term: 'storm', cursor: legacyCursor }),
    (error) => error instanceof SearchError && error.code === 'search/stale-cursor',
  );
});

test('maxSessionsPerCall bounds unreadable attempts per call and paginates all sessions without repetition', async () => {
  const ids = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
  const sessions = Object.fromEntries(ids.map((id) => [id, { events: eventsOf([[0, 'user', 'storm']]) }]));
  const failures = Object.fromEntries(ids.map((id) => [id, Object.assign(new Error('corrupt'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })]));
  const observedCalls = [];
  const base = fakeQuery({ sessions, failures });
  const host = createSessionSearchHost({
    workspaceRegistry: emptyWorkspaceRegistry,
    sessionQuery: {
      ...base,
      async observeSession(id, opts) {
        observedCalls.push(id);
        return base.observeSession(id, opts);
      },
    },
    buildSessionEventRecords: classifier,
    maxSessionsPerCall: 2,
  });

  const pages = [];
  let cursor;
  do {
    const before = observedCalls.length;
    const page = await host.scanGlobalPage({ ids, term: 'storm', limit: 10, ...(cursor ? { cursor } : {}) });
    const attemptsInPage = observedCalls.length - before;
    assert.ok(attemptsInPage <= 2, `expected at most 2 attempts per call, got ${attemptsInPage}`);
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  assert.equal(pages.length, 3, 'six unreadable sessions with cap 2 must finish in 3 pages');
  assert.deepEqual(observedCalls, ids, 'every session attempted once with no repetition');
  assert.deepEqual(
    pages.flatMap((p) => p.unreadable.map((u) => u.sessionId)),
    ids,
  );
  assert.equal(pages.at(-1).complete, true);
});

test('a localized classification error is isolated to unreadable while healthy sessions still publish and leases dispose once', async () => {
  const sessions = {
    good1: { events: eventsOf([[0, 'user', 'storm one']]) },
    bad: { events: eventsOf([[0, 'user', 'storm bad']]) },
    good2: { events: eventsOf([[0, 'user', 'storm two']]) },
  };
  const disposed = new Map();
  const base = fakeQuery({ sessions });
  const host = createSessionSearchHost({
    workspaceRegistry: emptyWorkspaceRegistry,
    sessionQuery: {
      ...base,
      async observeSession(id, opts) {
        const obs = await base.observeSession(id, opts);
        return {
          ...obs,
          [Symbol.dispose]() {
            disposed.set(id, (disposed.get(id) ?? 0) + 1);
          },
        };
      },
    },
    buildSessionEventRecords(id, events) {
      if (id === 'bad') throw new Error('malformed event payload');
      return classifier(id, events);
    },
  });

  const page = await host.scanGlobalPage({ ids: ['good1', 'bad', 'good2'], term: 'storm', limit: 10 });
  assert.deepEqual(page.items.map((item) => item.sessionId), ['good1', 'good2']);
  assert.deepEqual(page.unreadable, [{ sessionId: 'bad', code: 'search/unavailable' }]);
  assert.equal(page.complete, true);
  assert.deepEqual(Object.fromEntries(disposed), { good1: 1, bad: 1, good2: 1 });
});

test('systemic observation contract failure is not masked as unreadable sessions', async () => {
  const base = fakeQuery({ sessions: SESSIONS });
  const host = createSessionSearchHost({
    workspaceRegistry: emptyWorkspaceRegistry,
    sessionQuery: {
      ...base,
      async observeSession() {
        return { header: { id: 's1' }, events: null, [Symbol.dispose]() {} };
      },
    },
    buildSessionEventRecords: classifier,
  });
  await assert.rejects(
    host.scanGlobalPage({ ids: ['s1', 's2'], term: 'storm', limit: 10 }),
    (error) => error instanceof SearchError && error.code === 'search/unavailable',
  );
});
