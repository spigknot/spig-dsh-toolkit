import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installArchiveManager } from '../src/components/archive-manager/runtime.js';
import { TrashStore, readHiddenSessionIds } from '../src/core/trash-registry.js';

function makeHarness(t, { unarchiveFails = false, beforeOpen } = {}) {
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
  const opened = [];
  const sessionQuery = {
    async filterSessions([{ values }]) {
      return values.map((id) => ({ header: { id, createdAt: 1000 }, live: false, persisted: true }));
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1000 }, title: { title: 'Title ' + id, updatedAt: 1000 } } }));
    },
    async observeSession(id) {
      opened.push(id);
      await beforeOpen?.(id);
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
  return { call, install, archived, opened, trashPath, safePath: join(dir, 'archive-safe.json') };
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

  // The native archive flag excludes these from Session Search; file readers also see them.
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

test('user folders survive reload beside a pre-existing Safe; names are data, not paths', async (t) => {
  const h = makeHarness(t);
  const legacy = new TrashStore({ kind: 'safe', filePath: h.safePath });
  await legacy.trash({ sessionId: 's1', workspaceId: 'ws-a', title: 'Legacy' });
  await h.install();
  const create = (name) => h.call('spig-archive.createFolder', { name });
  const name = 'Reparos / UI: ação 🔧';
  const created = await create(` ${name} `);
  assert.equal(created.ok, true);
  assert.equal(created.value.name, name);
  assert.notEqual(created.value.id, name);
  assert.equal((await create('   ')).ok, false);
  assert.equal((await create(' SAFE ')).ok, false);
  assert.equal((await create(name.toLowerCase())).ok, false);
  await h.install();
  const { folders } = (await h.call('spig-archive.listFolders')).value;
  assert.deepEqual(folders, [{ id: 'safe', name: 'Safe', count: 1 }, { ...created.value, count: 0 }]);
  assert.deepEqual(ids(await h.call('spig-archive.listSafe', { folderId: 'safe' })), ['s1']);
  assert.deepEqual(ids(await h.call('spig-archive.listSafe', { folderId: created.value.id })), []);
  assert.equal((await h.call('spig-archive.listSafe', { folderId: 'missing' })).ok, false);
});

test('a folder move is exclusive, versioned, hidden in the sidebar and never unarchives a session', async t => {
  const h = makeHarness(t);
  await h.install();
  const { id } = (await h.call('spig-archive.createFolder', { name: 'Reparos' })).value;
  const source = { sessionId: 's1', workspaceId: 'ws-a' };
  const move = (items, folderId = id) => h.call('spig-archive.moveToFolder', { items, folderId });
  const sidebar = async () => (await h.call('spig-archive.listTrash', { idsOnly: true })).value.sessionIds;
  assert.equal((await move([source, { sessionId: 's2', workspaceId: 'ws-a' }])).error.code, 'archive/wrong-project');
  assert.deepEqual(await sidebar(), []);
  assert.equal((await move([source], 'unknown')).ok, false);
  assert.equal((await move([source, { sessionId: 's2', workspaceId: 'ws-b' }])).ok, true);
  await h.install();
  assert.deepEqual((await sidebar()).sort(), ['s1', 's2']);
  assert.deepEqual([...readHiddenSessionIds(h.safePath)].sort(), ['s1', 's2']);
  assert.deepEqual(ids(await h.call('spig-archive.listArchived', { workspaceId: '__all__' })), ['s3']);
  assert.deepEqual(ids(await h.call('spig-archive.listSafe')), []);
  const entries = (await h.call('spig-archive.listSafe', { folderId: id })).value.items;
  const saved = entries.find(e => e.sessionId === 's1');
  assert.equal(saved.folderId, id);
  assert.equal((await h.call('spig-archive.preparePurge', saved)).ok, false);
  assert.equal((await h.call('spig-archive.trash', source)).ok, false);
  assert.equal((await move([source], 'safe')).ok, false, 'an old archive row cannot move a filed session');
  assert.equal((await move([saved], 'safe')).ok, true);
  assert.equal((await h.call('spig-archive.safeToArchive', saved)).error.code, 'archive/stale');
  assert.deepEqual(ids(await h.call('spig-archive.listSafe')), ['s1']);
  assert.deepEqual(ids(await h.call('spig-archive.listSafe', { folderId: id })), ['s2']);
  assert.ok(h.archived.has('s1'));
  await h.call('spig-archive.safeToArchive', entries.find(e => e.sessionId === 's2'));
  assert.deepEqual(await sidebar(), ['s1']);
});

test('optional descriptions follow the session ID through folders, archive and Trash; purge forgets them', async t => {
  const h = makeHarness(t);
  await h.install();
  const { id } = (await h.call('spig-archive.createFolder', { name: 'Outro' })).value;
  const source = { sessionId: 's1', workspaceId: 'ws-a' };
  const first = async (folderId = 'safe') => (await h.call('spig-archive.listSafe', { folderId })).value.items[0];
  const edit = (entry, description) => h.call('spig-archive.setDescription', {
    sessionId: entry.sessionId, entryId: entry.entryId, revision: entry.revision, previous: entry.description, description,
  });
  await h.call('spig-archive.moveToSafe', source);
  const original = await first();
  assert.equal(original.description, '');
  const note = 'Sessão de reparo do bug do Antigravity\nSegunda linha.';
  assert.ok((await edit(original, note)).ok);
  assert.equal((await edit(original, 'late')).error.code, 'archive/stale');
  assert.ok((await h.call('spig-archive.moveToFolder', { items: [await first()], folderId: id })).ok);
  await h.install();
  const moved = await first(id);
  assert.equal(moved.description, note);
  assert.equal((await edit(original, 'stale')).ok, false);
  assert.ok((await h.call('spig-archive.safeToArchive', moved)).ok);
  const trashed = (await h.call('spig-archive.trash', source)).value;
  await h.call('spig-archive.restore', trashed);
  await h.call('spig-archive.moveToSafe', source);
  assert.equal((await first()).description, note, 'new entry, same session ID');
  assert.ok((await edit(await first(), '')).ok);
  assert.equal((await first()).description, '');
  await edit(await first(), note);
  await h.call('spig-archive.safeToArchive', await first());
  const prep = await h.call('spig-archive.preparePurge', (await h.call('spig-archive.trash', source)).value);
  assert.ok((await h.call('spig-archive.confirmPurge', prep.value)).ok);
  assert.doesNotMatch(readFileSync(join(h.safePath, '..', 'archive-folders.json'), 'utf8'), /Antigravity/);
});

test('folder search only opens its own bodies and covers title, description, Safe and scoped cursors', async t => {
  const h = makeHarness(t);
  await h.install();
  const { id } = (await h.call('spig-archive.createFolder', { name: 'Notas' })).value;
  const items = ['s1', 's3'].map(sessionId => ({ sessionId, workspaceId: 'ws-a' }));
  await h.call('spig-archive.moveToFolder', { folderId: id, items });
  await h.call('spig-archive.moveToSafe', { sessionId: 's2', workspaceId: 'ws-b' });
  const entry = (await h.call('spig-archive.listSafe', { folderId: id })).value.items[0];
  await h.call('spig-archive.setDescription', { ...entry, previous: '', description: 'Reparo do Antigravity' });
  const search = (folderId, term, options) => h.call('spig-archive.listSafe', { folderId, term, ...options });
  assert.deepEqual(ids(await search(id, 'ANTIGRAVITY reparo')), [entry.sessionId]);
  assert.deepEqual(ids(await search(id, '"Title s3"')), ['s3']);
  assert.deepEqual(ids(await search(id, 'needle s2')), []);
  const page = await search(id, 'needle', { limit: 1 });
  assert.equal(page.value.items.length, 1);
  assert.match(page.value.items[0].snippet, /needle/);
  const cursor = page.value.nextCursor;
  assert.ok(cursor);
  assert.equal((await search('safe', 'needle', { cursor })).error.code, 'archive/stale');
  assert.deepEqual([...ids(page), ...ids(await search(id, 'needle', { cursor }))].sort(), ['s1', 's3']);
  assert.deepEqual([...new Set(h.opened)].sort(), ['s1', 's3']);
  assert.deepEqual(ids(await search('safe', 'needle')), ['s2']);
  assert.deepEqual(ids(await h.call('spig-archive.searchArchived', { workspaceId: '__all__', term: 'needle', folderId: id })), []);
});

test('only a current folder entry can send a filed session to Trash; restore keeps the note', async t => {
  const h = makeHarness(t);
  await h.install();
  const source = { sessionId: 's1', workspaceId: 'ws-a' };
  const saved = (await h.call('spig-archive.moveToSafe', source)).value;
  const { id } = (await h.call('spig-archive.createFolder', { name: 'Transferências' })).value;
  await h.call('spig-archive.moveToFolder', { folderId: id, items: [saved] });
  assert.equal((await h.call('spig-archive.folderToTrash', saved)).error.code, 'archive/stale');
  const entry = (await h.call('spig-archive.listSafe', { folderId: id })).value.items[0];
  await h.call('spig-archive.setDescription', { ...entry, previous: '', description: 'Nota' });
  const trashed = (await h.call('spig-archive.folderToTrash', entry)).value;
  await h.install();
  assert.deepEqual(ids(await h.call('spig-archive.listTrash')), ['s1']);
  assert.deepEqual(ids(await h.call('spig-archive.listSafe', { folderId: id })), []);
  assert.deepEqual((await h.call('spig-archive.listTrash', { idsOnly: true })).value.sessionIds, ['s1']);
  assert.ok((await h.call('spig-archive.restore', trashed)).ok);
  await h.call('spig-archive.moveToSafe', source);
  assert.equal((await h.call('spig-archive.listSafe')).value.items[0].description, 'Nota');
});

test('illegible folder metadata cannot cause a new irreversible purge or get overwritten', async t => {
  const h = makeHarness(t);
  await h.install();
  const entry = (await h.call('spig-archive.trash', { sessionId: 's1', workspaceId: 'ws-a' })).value;
  const path = join(h.safePath, '..', 'archive-folders.json');
  writeFileSync(path, '{broken');
  await h.install();
  assert.equal((await h.call('spig-archive.createFolder', { name: 'New' })).ok, false);
  assert.equal((await h.call('spig-archive.capabilities')).value.canPurge, false);
  const prep = await h.call('spig-archive.preparePurge', entry);
  if (prep.ok) assert.equal((await h.call('spig-archive.confirmPurge', prep.value)).ok, false);
  assert.equal((await h.call('spig-archive.listTrash')).value.items[0].state, 'trash');
  assert.equal(readFileSync(path, 'utf8'), '{broken');
});

test('a concurrent move invalidates an in-flight search before it opens the next filed session', async t => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const h = makeHarness(t, { beforeOpen(id) { started.resolve(id); return resume.promise; } });
  const host = await h.install();
  const pending = host.searchArchived({ workspaceId: 'ws-a', term: 'needle' });
  await started.promise;
  await host.moveToFolder({ folderId: 'safe', items: ['s1', 's3'].map(sessionId => ({ sessionId, workspaceId: 'ws-a' })) });
  resume.resolve();
  await assert.rejects(pending, { code: 'archive/stale' });
  assert.equal(h.opened.length, 1);
});

test('an interrupted folder-to-trash transfer stays protected, invisible in Trash, and retryable', async t => {
  const h = makeHarness(t);
  await h.install();
  const entry = (await h.call('spig-archive.moveToSafe', { sessionId: 's1', workspaceId: 'ws-a' })).value;
  const shadow = await new TrashStore({ filePath: h.trashPath }).trash(entry);
  const host = await h.install();
  assert.deepEqual(ids(await h.call('spig-archive.listSafe')), ['s1']);
  assert.deepEqual(ids(await h.call('spig-archive.listTrash')), []);
  await assert.rejects(host.restore(shadow), { code: 'archive/in-safe' });
  await assert.rejects(host.confirmPurge(host.preparePurge(shadow)), { code: 'archive/in-safe' });
  const trashed = await host.folderToTrash(entry);
  assert.equal(trashed.entryId, shadow.entryId);
  assert.deepEqual(ids(await h.call('spig-archive.listTrash')), ['s1']);
  assert.deepEqual(ids(await h.call('spig-archive.listSafe')), []);
});

test('Safe is an ordinary initial folder: rename with legacy contents, delete when empty and never recreate on restart', async t => {
  const h = makeHarness(t);
  await h.install();
  const source = { sessionId: 's1', workspaceId: 'ws-a' };
  const entry = (await h.call('spig-archive.moveToSafe', source)).value;
  const change = (folderId, previous, name) => h.call('spig-archive.updateFolder', { folderId, previous, name, action: name === undefined ? 'delete' : 'rename' });
  assert.ok((await change('safe', 'Safe', 'Projetos')).ok);
  await h.install();
  assert.equal((await change('safe', 'Safe')).error.code, 'archive/stale');
  assert.equal((await change('safe', 'Projetos')).error.code, 'archive/folder-not-empty');
  assert.deepEqual(ids(await h.call('spig-archive.listSafe')), ['s1']);
  const other = (await h.call('spig-archive.createFolder', { name: 'Safe' })).value;
  assert.equal((await change(other.id, 'Safe', 'PROJETOS')).error.code, 'archive/duplicate-folder');
  await h.call('spig-archive.safeToArchive', entry);
  assert.ok((await change('safe', 'Projetos')).ok);
  assert.ok((await change(other.id, 'Safe', 'Outra')).ok);
  assert.ok((await change(other.id, 'Outra')).ok);
  await h.install();
  assert.deepEqual((await h.call('spig-archive.listFolders')).value.folders, []);
  assert.equal((await h.call('spig-archive.moveToSafe', source)).ok, false);
  assert.deepEqual([...readHiddenSessionIds(h.safePath)], []);
});

test('the Safe survives a reinstall and reports capability', async (t) => {
  const h = makeHarness(t);
  await h.install();
  await h.call('spig-archive.moveToSafe', { sessionId: 's3', workspaceId: 'ws-a' });
  await h.install();
  assert.deepEqual(ids(await h.call('spig-archive.listSafe')), ['s3']);
  assert.equal((await h.call('spig-archive.capabilities')).value.canSafe, true);
});

test('subfolders persist across reload, scope search to self + descendants, and all-folders search covers every folder only', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spig-arch-subfolders-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routes = new Map();
  const browserPeer = { principal: { kind: 'owner' } };
  const connection = {
    browserPeer,
    admit: () => ({ peer: browserPeer }),
    fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
  };
  const allIds = ['s-safe', 's-work', 's-back', 's-auth', 's-pers', 's-pers-sub', 's-arch', 's-trash'];
  const archived = new Set(allIds);
  const workspaces = [{ id: 'ws-a', title: 'Alpha', path: 'C:\\Alpha', sessionIds: allIds }];
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    get archivedSessionIds() { return [...archived]; },
  };
  const opened = [];
  const sessionQuery = {
    async filterSessions([{ values }]) {
      return values.map((id) => ({ header: { id, createdAt: 1000 }, live: false, persisted: true }));
    },
    async readTitleSnapshots(idList) {
      return idList.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1000 }, title: { title: 'Title ' + id, updatedAt: 1000 } } }));
    },
    async observeSession(id) {
      opened.push(id);
      return {
        header: { id, createdAt: 1000 },
        events: [{ seq: 0, type: 'user/message', surfaceOp: 'append', data: { id: 'm0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'common-token ' + id }] } }],
        [Symbol.dispose]() {},
      };
    },
  };
  const ctx = { get: (k) => ({ sessionQuery, workspaceRegistry, connection }[k]), effect(fn) { return fn(); } };
  const queryLib = { buildSessionEventRecords: (id, evs) => evs.map((e) => ({ sessionId: id, seq: e.seq, type: e.type, surface: 'current' })) };
  async function call(method, payload = {}) {
    const route = routes.get(`/api/${method}`);
    assert.ok(route, `route /api/${method} must exist`);
    const res = await route.fetch(new Request(`http://local/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload }),
    }));
    return (await res.json()).result;
  }
  const trashPath = join(dir, 'archive-trash.json');
  const install = () => installArchiveManager(ctx, { queryLib, trashPath });
  await install();

  const work = (await call('spig-archive.createFolder', { name: 'Work' })).value;
  const personal = (await call('spig-archive.createFolder', { name: 'Personal' })).value;
  const backend = (await call('spig-archive.createFolder', { name: 'Backend', parentId: work.id })).value;
  assert.equal(backend.parentId, work.id);
  const auth = (await call('spig-archive.createFolder', { name: 'Auth', parentId: backend.id })).value;
  assert.equal(auth.parentId, backend.id);
  // Same subfolder name allowed under a different parent, refused under the same parent:
  const persBack = (await call('spig-archive.createFolder', { name: 'Backend', parentId: personal.id })).value;
  assert.equal(persBack.parentId, personal.id);
  assert.equal((await call('spig-archive.createFolder', { name: 'backend', parentId: work.id })).error.code, 'archive/duplicate-folder');
  assert.equal((await call('spig-archive.createFolder', { name: 'Orphan', parentId: 'missing' })).error.code, 'archive/not-found');

  await call('spig-archive.moveToFolder', { folderId: 'safe', items: [{ sessionId: 's-safe', workspaceId: 'ws-a' }] });
  await call('spig-archive.moveToFolder', { folderId: work.id, items: [{ sessionId: 's-work', workspaceId: 'ws-a' }] });
  await call('spig-archive.moveToFolder', { folderId: backend.id, items: [{ sessionId: 's-back', workspaceId: 'ws-a' }] });
  await call('spig-archive.moveToFolder', { folderId: auth.id, items: [{ sessionId: 's-auth', workspaceId: 'ws-a' }] });
  await call('spig-archive.moveToFolder', { folderId: personal.id, items: [{ sessionId: 's-pers', workspaceId: 'ws-a' }] });
  await call('spig-archive.moveToFolder', { folderId: persBack.id, items: [{ sessionId: 's-pers-sub', workspaceId: 'ws-a' }] });
  await call('spig-archive.trash', { sessionId: 's-trash', workspaceId: 'ws-a' });

  // Reload from disk and verify hierarchy survives:
  await install();
  const listedFolders = (await call('spig-archive.listFolders')).value.folders;
  assert.equal(listedFolders.find((f) => f.id === auth.id)?.parentId, backend.id);

  // Browsing Work without term shows ONLY direct sessions:
  assert.deepEqual(ids(await call('spig-archive.listSafe', { folderId: work.id })), ['s-work']);

  // Searching inside Work covers Work + Backend + Auth ONLY:
  opened.length = 0;
  const workSearch = await call('spig-archive.listSafe', { folderId: work.id, term: 'common-token' });
  assert.deepEqual(ids(workSearch).sort(), ['s-auth', 's-back', 's-work']);
  assert.deepEqual([...new Set(opened)].sort(), ['s-auth', 's-back', 's-work']);
  assert.equal(workSearch.value.items.find((i) => i.sessionId === 's-auth').folderPath, 'Work / Backend / Auth');

  // Searching inside Backend covers Backend + Auth ONLY (excludes parent Work):
  opened.length = 0;
  const backSearch = await call('spig-archive.listSafe', { folderId: backend.id, term: 'common-token' });
  assert.deepEqual(ids(backSearch).sort(), ['s-auth', 's-back']);
  assert.deepEqual([...new Set(opened)].sort(), ['s-auth', 's-back']);

  // Searching inside Auth covers Auth ONLY:
  opened.length = 0;
  const authSearch = await call('spig-archive.listSafe', { folderId: auth.id, term: 'common-token' });
  assert.deepEqual(ids(authSearch), ['s-auth']);
  assert.deepEqual(opened, ['s-auth']);

  // Searching all folders (`__all__`) covers every folder & subfolder, NEVER regular archived or Trash:
  opened.length = 0;
  const allPage1 = await call('spig-archive.listSafe', { folderId: '__all__', term: 'common-token', limit: 2 });
  assert.equal(allPage1.value.items.length, 2);
  assert.ok(allPage1.value.nextCursor);
  // Cursor from __all__ cannot be replayed against a specific folder:
  assert.equal((await call('spig-archive.listSafe', { folderId: work.id, term: 'common-token', cursor: allPage1.value.nextCursor })).error.code, 'archive/stale');
  const allCollected = [...ids(allPage1)];
  let cur = allPage1.value.nextCursor;
  while (cur) {
    const next = await call('spig-archive.listSafe', { folderId: '__all__', term: 'common-token', limit: 2, cursor: cur });
    allCollected.push(...ids(next));
    cur = next.value.nextCursor;
  }
  assert.deepEqual(allCollected.sort(), ['s-auth', 's-back', 's-pers', 's-pers-sub', 's-safe', 's-work']);
  assert.ok(!opened.includes('s-arch'), 'all-folders search must never open regular archived sessions');
  assert.ok(!opened.includes('s-trash'), 'all-folders search must never open Trash sessions');

  // Rename preserves parentId; cannot delete folder with subfolders even when direct sessions are empty:
  const renamed = (await call('spig-archive.updateFolder', { action: 'rename', folderId: backend.id, previous: 'Backend', name: 'API' })).value;
  assert.equal(renamed.parentId, work.id);
  const workDirect = (await call('spig-archive.listSafe', { folderId: work.id })).value.items[0];
  await call('spig-archive.safeToArchive', workDirect);
  assert.equal((await call('spig-archive.updateFolder', { action: 'delete', folderId: work.id, previous: 'Work' })).error.code, 'archive/folder-not-empty');

  // Corrupt cycle in archive-folders.json fails closed without overwriting:
  const foldersFile = join(dir, 'archive-folders.json');
  const cyclic = JSON.stringify({ version: 3, folders: [{ id: 'a', name: 'A', parentId: 'b' }, { id: 'b', name: 'B', parentId: 'a' }], descriptions: {} });
  writeFileSync(foldersFile, cyclic, 'utf8');
  await install();
  assert.equal((await call('spig-archive.capabilities')).value.canSafe, false);
  assert.equal((await call('spig-archive.listSafe', { folderId: '__all__', term: 'common-token' })).error.code, 'archive/corrupt');
  assert.equal(readFileSync(foldersFile, 'utf8'), cyclic);
});

test('Trash search only inspects Trash entries (title + body), paginates, and rejects cross-scope cursors', async (t) => {
  const h = makeHarness(t);
  await h.install();
  // s1 -> Trash, s2 -> Safe folder, s3 -> stays in Archived
  await h.call('spig-archive.trash', { sessionId: 's1', workspaceId: 'ws-a' });
  await h.call('spig-archive.moveToSafe', { sessionId: 's2', workspaceId: 'ws-b' });

  // Search Trash by body:
  h.opened.length = 0;
  const bodyRes = await h.call('spig-archive.listTrash', { term: 'needle' });
  assert.equal(bodyRes.ok, true);
  assert.deepEqual(ids(bodyRes), ['s1']);
  assert.match(bodyRes.value.items[0].snippet, /needle s1/);
  assert.deepEqual(h.opened, ['s1'], 'Trash search must never open Safe or Archived sessions');

  // Search Trash by title (fast path without opening body):
  h.opened.length = 0;
  const titleRes = await h.call('spig-archive.listTrash', { term: 'Title s1' });
  assert.deepEqual(ids(titleRes), ['s1']);
  assert.deepEqual(h.opened, []);

  // Searching for a term only in Safe/Archived returns empty:
  assert.deepEqual(ids(await h.call('spig-archive.listTrash', { term: 's2' })), []);
  assert.deepEqual(ids(await h.call('spig-archive.listTrash', { term: 's3' })), []);

  // Pagination & stale cursor when Trash changes:
  await h.call('spig-archive.trash', { sessionId: 's3', workspaceId: 'ws-a' });
  const page1 = await h.call('spig-archive.listTrash', { term: 'needle', limit: 1 });
  assert.equal(page1.value.items.length, 1);
  assert.ok(page1.value.nextCursor);
  // Folder endpoint rejects Trash cursor:
  assert.equal((await h.call('spig-archive.listSafe', { folderId: '__all__', term: 'needle', cursor: page1.value.nextCursor })).error.code, 'archive/stale');
  const page2 = await h.call('spig-archive.listTrash', { term: 'needle', limit: 1, cursor: page1.value.nextCursor });
  assert.deepEqual([...ids(page1), ...ids(page2)].sort(), ['s1', 's3']);

  // Mutating Trash invalidates cursor:
  const entry1 = page1.value.items[0];
  await h.call('spig-archive.restore', { entryId: entry1.entryId, revision: entry1.revision });
  assert.equal((await h.call('spig-archive.listTrash', { term: 'needle', limit: 1, cursor: page1.value.nextCursor })).error.code, 'archive/stale');

  // RPC validation guards:
  assert.equal((await h.call('spig-archive.listTrash', { idsOnly: true, term: 'needle' })).error.code, 'archive/bad-request');
  assert.equal((await h.call('spig-archive.listTrash', { cursor: 'abc' })).error.code, 'archive/bad-request');
});
