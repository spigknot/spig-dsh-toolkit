import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installArchiveManager } from '../src/components/archive-manager/runtime.js';
import { TrashStore, readHiddenSessionIds } from '../src/core/trash-registry.js';

function makeHarness(t, { unarchiveFails = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-arch-safe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routes = new Map();
  const browserPeer = { principal: { kind: 'owner' } };
  const connection = {
    browserPeer,
    admit: () => ({ peer: browserPeer }),
    fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
  };
  const archived = new Set(['s1', 's2', 's3']);
  const workspaces = [
    { id: 'ws-a', title: 'Alpha', path: 'C:\\Alpha', sessionIds: ['s1', 's3'] },
    { id: 'ws-b', title: 'Beta', path: 'C:\\Beta', sessionIds: ['s2'] },
  ];
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    get archivedSessionIds() { return [...archived]; },
    async unarchiveSession(id) {
      if (unarchiveFails) throw new Error('host refused');
      archived.delete(id);
    },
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
        events: [{ seq: 0, type: 'user/message', surfaceOp: 'append', data: { id: 'm0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'needle ' + id }] } }],
        [Symbol.dispose]() {},
      };
    },
  };
  const ctx = {
    get: (k) => ({ sessionQuery, workspaceRegistry, connection }[k]),
    effect(fn) { return fn(); },
  };
  const queryLib = { buildSessionEventRecords: (id, evs) => evs.map((e) => ({ sessionId: id, seq: e.seq, type: e.type, surface: 'current' })) };
  async function call(method, payload = {}) {
    const route = routes.get(`/api/${method}`);
    assert.ok(route, `route /api/${method} must exist`);
    const res = await route.fetch(new Request(`http://local/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload }),
    }));
    return (await res.json()).result;
  }
  const trashPath = join(dir, 'archive-trash.json');
  const install = () => installArchiveManager(ctx, { queryLib, trashPath });
  return { call, install, archived, trashPath, safePath: join(dir, 'archive-safe.json') };
}

const ids = (result) => result.value.items.map((item) => item.sessionId);

test('Safe takes a session out of the archived list and searches, and keeps it beside the trash file', async (t) => {
  const h = makeHarness(t);
  await h.install();
  const saved = await h.call('spig-archive.moveToSafe', { sessionId: 's1', workspaceId: 'ws-a' });
  assert.equal(saved.ok, true);
  assert.equal(saved.value.state, 'safe');

  assert.deepEqual(ids(await h.call('spig-archive.listArchived', { workspaceId: 'ws-a' })), ['s3']);
  assert.deepEqual(ids(await h.call('spig-archive.searchArchived', { workspaceId: '__all__', term: 'needle' })).sort(), ['s2', 's3']);
  const safe = await h.call('spig-archive.listSafe');
  assert.deepEqual(ids(safe), ['s1']);
  assert.equal(safe.value.items[0].projectTitle, 'Alpha');
  assert.equal(safe.value.items[0].title, 'Title s1');
  assert.equal(typeof safe.value.items[0].savedAt, 'number');

  // Global Session Search reads the same files: Safe ids are skipped like trashed ones.
  assert.deepEqual([...readHiddenSessionIds(h.safePath)], ['s1']);
  assert.equal(JSON.parse(readFileSync(h.safePath, 'utf8')).entries[0].state, 'safe');
  assert.equal((await h.call('spig-archive.listTrash')).value.items.length, 0, 'the Safe is not the trash');
});

test('Safe has no delete path: purge is refused at the store and nothing reaches the trash', async (t) => {
  const h = makeHarness(t);
  await h.install();
  const saved = (await h.call('spig-archive.moveToSafe', { sessionId: 's1', workspaceId: 'ws-a' })).value;

  const intoTrash = await h.call('spig-archive.trash', { sessionId: 's1', workspaceId: 'ws-a' });
  assert.equal(intoTrash.ok, false);
  assert.equal(intoTrash.error.code, 'archive/in-safe', 'a Safe session can never be moved to the trash');
  const trashAll = await h.call('spig-archive.trashAll', { workspaceId: '__all__' });
  assert.ok(!trashAll.value.entries.some((entry) => entry.sessionId === 's1'), 'trash all skips the Safe');
  const purge = await h.call('spig-archive.preparePurge', { entryId: saved.entryId, revision: saved.revision });
  assert.equal(purge.ok, false, 'Safe entries are unknown to the trash purge');

  const store = new TrashStore({ kind: 'safe', filePath: h.safePath });
  assert.throws(() => store.preparePurge({ entryId: saved.entryId, revision: saved.revision }), { code: 'archive/safe-no-delete' });
  await assert.rejects(store.confirmPurge({ token: 'anything' }), { code: 'archive/safe-no-delete' });
  assert.deepEqual([...store.hiddenIds()], ['s1'], 'the entry survives every delete attempt');
});

test('a trashed session cannot enter the Safe, and only archived sessions of the right project can', async (t) => {
  const h = makeHarness(t);
  await h.install();
  await h.call('spig-archive.trash', { sessionId: 's2', workspaceId: 'ws-b' });
  const fromTrash = await h.call('spig-archive.moveToSafe', { sessionId: 's2', workspaceId: 'ws-b' });
  assert.equal(fromTrash.ok, false);
  assert.equal(fromTrash.error.code, 'archive/in-trash');
  const wrong = await h.call('spig-archive.moveToSafe', { sessionId: 's3', workspaceId: 'ws-b' });
  assert.equal(wrong.error.code, 'archive/wrong-project');
  const active = await h.call('spig-archive.moveToSafe', { sessionId: 'not-archived', workspaceId: 'ws-a' });
  assert.equal(active.error.code, 'archive/not-archived');
});

test('Move to archive returns the session to the archived list', async (t) => {
  const h = makeHarness(t);
  await h.install();
  const saved = (await h.call('spig-archive.moveToSafe', { sessionId: 's1', workspaceId: 'ws-a' })).value;
  const back = await h.call('spig-archive.safeToArchive', { entryId: saved.entryId, revision: saved.revision });
  assert.equal(back.ok, true);
  assert.deepEqual(ids(await h.call('spig-archive.listSafe')), []);
  assert.deepEqual(ids(await h.call('spig-archive.listArchived', { workspaceId: 'ws-a' })).sort(), ['s1', 's3']);
  assert.ok(h.archived.has('s1'), 'still archived');
});

test('Unarchive from the Safe unarchives first and keeps the session protected if the host refuses', async (t) => {
  const ok = makeHarness(t);
  await ok.install();
  const saved = (await ok.call('spig-archive.moveToSafe', { sessionId: 's1', workspaceId: 'ws-a' })).value;
  const direct = await ok.call('spig-archive.unarchive', { sessionId: 's1' });
  assert.equal(direct.error.code, 'archive/in-safe', 'the archived-list unarchive cannot bypass the Safe');
  const done = await ok.call('spig-archive.safeUnarchive', { entryId: saved.entryId, revision: saved.revision });
  assert.equal(done.ok, true);
  assert.equal(ok.archived.has('s1'), false);
  assert.deepEqual(ids(await ok.call('spig-archive.listSafe')), []);

  const failing = makeHarness(t, { unarchiveFails: true });
  await failing.install();
  const kept = (await failing.call('spig-archive.moveToSafe', { sessionId: 's1', workspaceId: 'ws-a' })).value;
  const refused = await failing.call('spig-archive.safeUnarchive', { entryId: kept.entryId, revision: kept.revision });
  assert.equal(refused.ok, false);
  assert.deepEqual(ids(await failing.call('spig-archive.listSafe')), ['s1'], 'a failed unarchive never drops the Safe entry');
  const stale = await failing.call('spig-archive.safeUnarchive', { entryId: kept.entryId, revision: kept.revision + 1 });
  assert.equal(stale.error.code, 'archive/stale');
});

test('the Safe survives a reinstall and reports capability', async (t) => {
  const h = makeHarness(t);
  await h.install();
  await h.call('spig-archive.moveToSafe', { sessionId: 's3', workspaceId: 'ws-a' });
  await h.install();
  assert.deepEqual(ids(await h.call('spig-archive.listSafe')), ['s3']);
  assert.equal((await h.call('spig-archive.capabilities')).value.canSafe, true);
});
