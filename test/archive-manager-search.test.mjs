import assert from 'node:assert/strict';
import test from 'node:test';
import { createArchiveCatalog } from '../src/components/archive-manager/catalog.js';
import { createArchiveSearch } from '../src/components/archive-manager/search.js';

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

function makeFixture() {
  const workspaces = [
    { id: 'ws-a', title: 'Alpha', path: 'C:\\A', sessionIds: ['a-arch-1', 'a-arch-2', 'a-active', 'a-trashed'] },
    { id: 'ws-b', title: 'Alpha', path: 'D:\\B', sessionIds: ['b-arch-1'] },
  ];
  const archived = ['a-arch-1', 'a-arch-2', 'a-trashed', 'b-arch-1'];
  const sessions = {
    'a-arch-1': { createdAt: 3000, title: 'First', events: eventsOf([[0, 'user', 'body-only sentinel lighthouse storm']]) },
    'a-arch-2': { createdAt: 2000, title: 'Second', events: eventsOf([[0, 'assistant', 'storm without the other word'], [1, 'user', 'exact phrase "blue moon" here']]) },
    'a-active': { createdAt: 4000, title: 'Active', events: eventsOf([[0, 'user', 'active-only secret sentinel']]) },
    'a-trashed': { createdAt: 1000, title: 'Trashed', events: eventsOf([[0, 'user', 'trashed sentinel lighthouse']]) },
    'b-arch-1': { createdAt: 5000, title: 'Other Project', events: eventsOf([[0, 'user', 'sentinel lighthouse in project B']]) },
  };
  const opened = [];
  let disposed = 0;
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    get archivedSessionIds() { return archived; },
  };
  const sessionQuery = {
    async filterSessions([{ values }]) {
      return values.filter((id) => sessions[id]).map((id) => ({ header: { id, createdAt: sessions[id].createdAt }, live: false, persisted: true }));
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({
        sessionId: id,
        status: 'fulfilled',
        value: { session: { id, createdAt: sessions[id].createdAt }, title: { title: sessions[id].title, updatedAt: sessions[id].createdAt } },
      }));
    },
    async observeSession(id) {
      opened.push(id);
      return {
        header: { id, createdAt: sessions[id].createdAt },
        events: sessions[id].events,
        [Symbol.dispose]() { disposed += 1; },
      };
    },
  };
  const classifier = (sessionId, events) => events.map((e) => ({ sessionId, seq: e.seq, type: e.type, surface: 'current' }));
  const hidden = new Set(['a-trashed']);
  const catalog = createArchiveCatalog({ workspaceRegistry, sessionQuery, hiddenSessionIds: () => hidden });
  const search = createArchiveSearch({ catalog, sessionQuery, buildSessionEventRecords: classifier });
  return { search, opened, getDisposed: () => disposed };
}

test('searchArchived finds body-only term in archived sessions of project A without opening active, trashed, or project B', async () => {
  const { search, opened, getDisposed } = makeFixture();
  const res = await search.searchArchived({ workspaceId: 'ws-a', term: 'sentinel lighthouse' });
  assert.deepEqual(res.items.map((i) => i.sessionId), ['a-arch-1']);
  assert.equal(res.items[0].title, 'First');
  assert.match(res.items[0].snippet, /sentinel/i);
  assert.equal(res.complete, true);
  assert.deepEqual(opened.sort(), ['a-arch-1', 'a-arch-2']);
  assert.equal(getDisposed(), 2);
});

test('searchArchived does not find active-only term and supports exact quoted phrases', async () => {
  const { search } = makeFixture();
  const none = await search.searchArchived({ workspaceId: 'ws-a', term: 'active-only' });
  assert.deepEqual(none.items, []);
  const phrase = await search.searchArchived({ workspaceId: 'ws-a', term: '"blue moon"' });
  assert.deepEqual(phrase.items.map((i) => i.sessionId), ['a-arch-2']);
  const reversed = await search.searchArchived({ workspaceId: 'ws-a', term: '"moon blue"' });
  assert.deepEqual(reversed.items, []);
});

test('searchArchived rejects cross-project cursor reuse', async () => {
  const { search } = makeFixture();
  const p1 = await search.searchArchived({ workspaceId: 'ws-a', term: 'storm', limit: 1 });
  assert.equal(p1.items.length, 1);
  assert.ok(p1.nextCursor);
  await assert.rejects(
    search.searchArchived({ workspaceId: 'ws-b', term: 'storm', limit: 1, cursor: p1.nextCursor }),
    (e) => e.code === 'archive/stale' || e.code === 'archive/bad-cursor',
  );
});
