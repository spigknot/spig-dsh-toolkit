import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_PROJECTS_ID, UNASSIGNED_PROJECT_ID, createArchiveCatalog } from '../src/components/archive-manager/catalog.js';

import { createArchiveManagerHost } from '../src/components/archive-manager/runtime.js';

test('Archive host reports current agent activity without opening archived bodies', async () => {
  const mocks = makeMocks();
  const agent = { status: 'running', inbox: { hasPending: false } };
  const host = createArchiveManagerHost({
    ...mocks, trashStore: { hiddenIds: () => [] }, buildSessionEventRecords: () => [],
    sessionsService: { get: id => ({ header: { id } }) },
    agentsService: { get: id => id === 's1' ? agent : undefined },
  });
  const flags = async () => (await host.listArchived({ workspaceId: 'ws-a', limit: 10 })).items.map(item => item.running);
  assert.deepEqual(await flags(), [false, true]);
  agent.status = 'idle';
  assert.deepEqual(await flags(), [false, false]);
  agent.phase = { kind: 'maintenance' };
  assert.deepEqual(await flags(), [false, true]);
  agent.phase = undefined;
  agent.inbox.hasPending = true;
  assert.deepEqual(await flags(), [false, true]);
  assert.deepEqual(mocks.openedBodies, []);
});

function makeMocks() {
  const workspaces = [
    { id: 'ws-a', title: 'Alpha', path: 'C:\\Proj\\Alpha', sessionIds: ['s1', 's2', 's3'] },
    { id: 'ws-b', title: 'Alpha', path: 'D:\\Other\\Alpha', sessionIds: ['s4'] },
  ];
  const archived = ['s1', 's3', 's4', 's-orphan'];
  const sessions = {
    s1: { header: { id: 's1', createdAt: 1000 }, live: false, persisted: true },
    s2: { header: { id: 's2', createdAt: 2000 }, live: false, persisted: true }, // active, same title as s1
    s3: { header: { id: 's3', createdAt: 3000 }, live: false, persisted: true },
    s4: { header: { id: 's4', createdAt: 4000 }, live: false, persisted: true },
    's-orphan': { header: { id: 's-orphan', createdAt: 500 }, live: false, persisted: true },
  };
  const titles = {
    s1: 'Same Title',
    s2: 'Same Title',
    s3: 'Older Archived',
    s4: 'Project B Archived',
    's-orphan': 'Orphan Archived',
  };
  const openedBodies = [];
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    get archivedSessionIds() { return archived; },
  };
  const sessionQuery = {
    async filterSessions([{ values }]) {
      return values.filter((id) => sessions[id]).map((id) => sessions[id]);
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({
        sessionId: id,
        status: 'fulfilled',
        value: { session: sessions[id].header, title: titles[id] ? { title: titles[id], updatedAt: sessions[id].header.createdAt } : undefined },
      }));
    },
    async observeSession(id) {
      openedBodies.push(id);
      throw new Error('catalog must never open session bodies');
    },
  };
  return { workspaceRegistry, sessionQuery, openedBodies };
}

test('listProjects keeps duplicate-named workspaces distinct by native id and includes unassigned when needed', async () => {
  const { workspaceRegistry, sessionQuery } = makeMocks();
  const catalog = createArchiveCatalog({ workspaceRegistry, sessionQuery, hiddenSessionIds: () => new Set() });
  const projects = catalog.listProjects();
  assert.deepEqual(projects.map((p) => [p.id, p.archivedCount]), [
    ['ws-a', 2],
    ['ws-b', 1],
    [UNASSIGNED_PROJECT_ID, 1],
  ]);
});

test('listArchived returns only archived sessions of the requested project without opening bodies', async () => {
  const { workspaceRegistry, sessionQuery, openedBodies } = makeMocks();
  const catalog = createArchiveCatalog({ workspaceRegistry, sessionQuery, hiddenSessionIds: () => new Set() });
  const page = await catalog.listArchived({ workspaceId: 'ws-a', limit: 10 });
  assert.deepEqual(page.items.map((i) => i.sessionId), ['s3', 's1']);
  assert.equal(page.total, 2);
  assert.equal(page.nextCursor, undefined);
  assert.deepEqual(openedBodies, []);
});

test('listArchived excludes hidden (trashed) sessions and supports stable pagination', async () => {
  const { workspaceRegistry, sessionQuery } = makeMocks();
  const catalog = createArchiveCatalog({ workspaceRegistry, sessionQuery, hiddenSessionIds: () => new Set(['s3']) });
  const page = await catalog.listArchived({ workspaceId: 'ws-a', limit: 10 });
  assert.deepEqual(page.items.map((i) => i.sessionId), ['s1']);
  assert.equal(page.total, 1);

  const catalogAll = createArchiveCatalog({ workspaceRegistry, sessionQuery, hiddenSessionIds: () => new Set() });
  const p1 = await catalogAll.listArchived({ workspaceId: 'ws-a', limit: 1 });
  assert.deepEqual(p1.items.map((i) => i.sessionId), ['s3']);
  assert.ok(p1.nextCursor);
  const p2 = await catalogAll.listArchived({ workspaceId: 'ws-a', limit: 1, cursor: p1.nextCursor });
  assert.deepEqual(p2.items.map((i) => i.sessionId), ['s1']);
  assert.equal(p2.nextCursor, undefined);
});

test('listArchived supports ALL_PROJECTS_ID across all projects and unassigned', async () => {
  const { workspaceRegistry, sessionQuery } = makeMocks();
  const catalog = createArchiveCatalog({ workspaceRegistry, sessionQuery, hiddenSessionIds: () => new Set() });
  const all = await catalog.listArchived({ workspaceId: ALL_PROJECTS_ID, limit: 10 });
  assert.deepEqual(all.items.map((i) => i.sessionId), ['s4', 's3', 's1', 's-orphan']);
  assert.equal(all.items[0].workspaceId, 'ws-b');
});

test('listArchived supports unassigned project and rejects unknown workspaceId', async () => {
  const { workspaceRegistry, sessionQuery } = makeMocks();
  const catalog = createArchiveCatalog({ workspaceRegistry, sessionQuery, hiddenSessionIds: () => new Set() });
  const orphan = await catalog.listArchived({ workspaceId: UNASSIGNED_PROJECT_ID, limit: 10 });
  assert.deepEqual(orphan.items.map((i) => i.sessionId), ['s-orphan']);
  await assert.rejects(catalog.listArchived({ workspaceId: 'nope', limit: 10 }), (e) => e.code === 'archive/not-found');
});
