import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installArchiveManager } from '../src/components/archive-manager/runtime.js';

function makeHarness(t, { owner = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-arch-rpc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routes = new Map();
  const effects = [];
  const browserPeer = { principal: { kind: 'owner' } };
  const connection = {
    browserPeer,
    admit: () => ({ peer: owner ? browserPeer : { principal: { kind: 'guest' } } }),
    fetch: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  const archived = new Set(['s1', 's2']);
  const workspaces = [
    { id: 'ws-a', title: 'Alpha', path: 'C:\\Alpha', sessionIds: ['s1', 's-active'] },
    { id: 'ws-b', title: 'Beta', path: 'C:\\Beta', sessionIds: ['s2'] },
  ];
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    get archivedSessionIds() { return [...archived]; },
    async unarchiveSession(id) { archived.delete(id); },
  };
  const sessionQuery = {
    async filterSessions([{ values }]) {
      return values.map((id) => ({ header: { id, createdAt: 1000 }, live: false, persisted: true }));
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1000 }, title: { title: 'Title ' + id, updatedAt: 1000 } } }));
    },
    async observeSession(id) {
      return {
        header: { id, createdAt: 1000 },
        events: [{ seq: 0, type: 'user/message', surfaceOp: 'append', data: { id: 'm0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello ' + id }] } }],
        [Symbol.dispose]() {},
      };
    },
  };
  const ctx = {
    get: (k) => ({ sessionQuery, workspaceRegistry, connection }[k]),
    effect(fn) { const d = fn(); effects.push(d); return d; },
  };
  const queryLib = { buildSessionEventRecords: (id, evs) => evs.map((e) => ({ sessionId: id, seq: e.seq, type: e.type, surface: 'current' })) };

  async function call(method, payload = {}) {
    const route = routes.get(`/api/${method}`);
    assert.ok(route, `route /api/${method} must exist`);
    const req = new Request(`http://local/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload }),
    });
    const res = await route.fetch(req);
    const json = await res.json();
    return json.result;
  }

  return { ctx, queryLib, routes, effects, trashPath: join(dir, 'archive-trash.json'), call, archived };
}

test('non-owner is rejected on reads and mutations', async (t) => {
  const h = makeHarness(t, { owner: false });
  await installArchiveManager(h.ctx, { queryLib: h.queryLib, trashPath: h.trashPath });
  const r1 = await h.call('spig-archive.projects');
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'archive/forbidden');
  const r2 = await h.call('spig-archive.trash', { sessionId: 's1', workspaceId: 'ws-a' });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'archive/forbidden');
});

test('trash rejects active session or wrong project, and supports full trash -> restore -> trash -> purge flow', async (t) => {
  const h = makeHarness(t);
  await installArchiveManager(h.ctx, { queryLib: h.queryLib, trashPath: h.trashPath });

  const badActive = await h.call('spig-archive.trash', { sessionId: 's-active', workspaceId: 'ws-a' });
  assert.equal(badActive.ok, false);
  assert.equal(badActive.error.code, 'archive/not-archived');

  const badProject = await h.call('spig-archive.trash', { sessionId: 's2', workspaceId: 'ws-a' });
  assert.equal(badProject.ok, false);
  assert.equal(badProject.error.code, 'archive/wrong-project');

  const trashed = await h.call('spig-archive.trash', { sessionId: 's1', workspaceId: 'ws-a' });
  assert.equal(trashed.ok, true);
  const list1 = await h.call('spig-archive.listTrash');
  assert.equal(list1.value.items.length, 1);
  const sidebar = () => h.call('spig-archive.listTrash', { idsOnly: true }).then(r => r.value);
  assert.deepEqual(await sidebar(), { sessionIds: ['s1'] }, 'sidebar reads only IDs, without titles or other metadata');

  const restored = await h.call('spig-archive.restore', { entryId: trashed.value.entryId, revision: trashed.value.revision });
  assert.equal(restored.ok, true);
  const list2 = await h.call('spig-archive.listTrash');
  assert.equal(list2.value.items.length, 0);
  assert.deepEqual(await sidebar(), { sessionIds: [] });

  const trashed2 = await h.call('spig-archive.trash', { sessionId: 's1', workspaceId: 'ws-a' });
  const prep = await h.call('spig-archive.preparePurge', { entryId: trashed2.value.entryId, revision: trashed2.value.revision });
  assert.equal(prep.ok, true);
  assert.ok(prep.value.token);
  const purged = await h.call('spig-archive.confirmPurge', { token: prep.value.token });
  assert.equal(purged.ok, true);
  assert.equal(purged.value.state, 'purged');
  const list3 = await h.call('spig-archive.listTrash');
  assert.equal(list3.value.items.length, 0);
  assert.deepEqual(await sidebar(), { sessionIds: ['s1'] }, 'simulated purge must not resurrect a sidebar row');
});

test('unarchive calls workspaceRegistry.unarchiveSession and removes from archived list', async (t) => {
  const h = makeHarness(t);
  await installArchiveManager(h.ctx, { queryLib: h.queryLib, trashPath: h.trashPath });
  const res = await h.call('spig-archive.unarchive', { sessionId: 's2' });
  assert.equal(res.ok, true);
  assert.equal(h.archived.has('s2'), false);
});

test('trashAll moves all archived sessions of the selected project to trash without touching other projects', async (t) => {
  const h = makeHarness(t);
  await installArchiveManager(h.ctx, { queryLib: h.queryLib, trashPath: h.trashPath });
  const res = await h.call('spig-archive.trashAll', { workspaceId: 'ws-a' });
  assert.equal(res.ok, true);
  assert.equal(res.value.count, 1);
  const listA = await h.call('spig-archive.listArchived', { workspaceId: 'ws-a' });
  assert.equal(listA.value.items.length, 0);
  const listB = await h.call('spig-archive.listArchived', { workspaceId: 'ws-b' });
  assert.equal(listB.value.items.length, 1);
});

test('renameSession enforces owner-only, validates input, renames archived and folder sessions, and rejects active or trashed sessions', async (t) => {
  const guest = makeHarness(t, { owner: false });
  await installArchiveManager(guest.ctx, { queryLib: guest.queryLib, trashPath: guest.trashPath });
  const forbidden = await guest.call('spig-archive.renameSession', { sessionId: 's1', title: 'Nope' });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error.code, 'archive/forbidden');

  const h = makeHarness(t);
  const titles = new Map([['s1', 'Title s1'], ['s2', 'Title s2']]);
  const renameCalls = [];
  const flushed = [];
  const cached = [];
  const liveSession = { id: 's1' };
  const sessionController = {
    async rename({ sessionId, title }) {
      renameCalls.push({ sessionId, title });
      const normalized = title.replace(/\s+/g, ' ').trim();
      titles.set(sessionId, normalized);
      return { title: normalized, seq: 7 };
    },
  };
  const sessionsService = {
    get: (id) => (id === 's1' ? liveSession : undefined),
    async flush(s) { flushed.push(s.id); },
  };
  const sessionProjectionCache = {
    async write(s) { cached.push(s.id); },
  };
  const sessionQuery = {
    ...h.ctx.get('sessionQuery'),
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1000 }, title: { title: titles.get(id) ?? ('Title ' + id), updatedAt: 1000 } } }));
    },
  };
  await installArchiveManager(h.ctx, {
    queryLib: h.queryLib,
    trashPath: h.trashPath,
    sessionQuery,
    sessionController,
    sessionsService,
    sessionProjectionCache,
  });

  const caps = await h.call('spig-archive.capabilities');
  assert.equal(caps.ok, true);
  assert.equal(caps.value.canRenameSession, true);

  // Validation guards
  const blank = await h.call('spig-archive.renameSession', { sessionId: 's1', title: '   ' });
  assert.equal(blank.ok, false);
  assert.equal(blank.error.code, 'archive/bad-request');
  const tooLong = await h.call('spig-archive.renameSession', { sessionId: 's1', title: 'x'.repeat(201) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error.code, 'archive/bad-request');

  // Refuses unarchived/active session
  const activeRes = await h.call('spig-archive.renameSession', { sessionId: 's-active', title: 'New Name' });
  assert.equal(activeRes.ok, false);
  assert.equal(activeRes.error.code, 'archive/not-archived');

  // Renames archived session, flushes + checkpoints cache, keeps archived
  const renamed = await h.call('spig-archive.renameSession', { sessionId: 's1', title: '  Deploy   checklist  ' });
  assert.equal(renamed.ok, true);
  assert.deepEqual(renamed.value, { sessionId: 's1', title: 'Deploy checklist', seq: 7 });
  assert.deepEqual(renameCalls, [{ sessionId: 's1', title: 'Deploy   checklist' }]);
  assert.deepEqual(flushed, ['s1']);
  assert.deepEqual(cached, ['s1']);
  assert.equal(h.archived.has('s1'), true, 'renaming must keep the session archived');

  // Renames archived session filed in a Folder/Safe and propagates title on folderToTrash
  const safeEntry = (await h.call('spig-archive.moveToSafe', { sessionId: 's2', workspaceId: 'ws-b' })).value;
  const renamedSafe = await h.call('spig-archive.renameSession', { sessionId: 's2', title: 'Safe renamed' });
  assert.equal(renamedSafe.ok, true);
  assert.equal(renamedSafe.value.title, 'Safe renamed');
  const safeList = await h.call('spig-archive.listSafe');
  assert.equal(safeList.value.items[0].title, 'Safe renamed');
  const movedToTrash = await h.call('spig-archive.folderToTrash', { entryId: safeEntry.entryId, revision: safeEntry.revision });
  assert.equal(movedToTrash.ok, true);
  const trashList = await h.call('spig-archive.listTrash');
  assert.equal(trashList.value.items.find((e) => e.sessionId === 's2')?.title, 'Safe renamed');

  // Refuses trashed session
  const trashedRes = await h.call('spig-archive.renameSession', { sessionId: 's2', title: 'Cannot rename in trash' });
  assert.equal(trashedRes.ok, false);
  assert.equal(trashedRes.error.code, 'archive/in-trash');
});

test('renameSession falls back to live sessionTitle and reports unavailable when neither service can rename', async (t) => {
  const h = makeHarness(t);
  const live = { id: 's1' };
  const calls = [];
  await installArchiveManager(h.ctx, {
    queryLib: h.queryLib,
    trashPath: h.trashPath,
    sessionsService: { get: (id) => (id === 's1' ? live : undefined) },
    sessionTitle: {
      rename(session, title) {
        calls.push([session.id, title]);
        return { title, eventSeq: 4 };
      },
    },
  });
  const ok = await h.call('spig-archive.renameSession', { sessionId: 's1', title: 'Live title' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { sessionId: 's1', title: 'Live title', seq: 4 });
  assert.deepEqual(calls, [['s1', 'Live title']]);

  const cold = await h.call('spig-archive.renameSession', { sessionId: 's2', title: 'Cold title' });
  assert.equal(cold.ok, false);
  assert.equal(cold.error.code, 'archive/unavailable');

  const hNone = makeHarness(t);
  await installArchiveManager(hNone.ctx, { queryLib: hNone.queryLib, trashPath: hNone.trashPath });
  const caps = await hNone.call('spig-archive.capabilities');
  assert.equal(caps.value.canRenameSession, false);
  const unavailable = await hNone.call('spig-archive.renameSession', { sessionId: 's1', title: 'No service' });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'archive/unavailable');
});
