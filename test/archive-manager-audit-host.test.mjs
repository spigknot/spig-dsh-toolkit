// Permanent regression tests for the 18-bug Archive Manager audit (host + cross-host/process):
// BUG-01, BUG-02, BUG-03, BUG-04, BUG-05 (host), BUG-07, BUG-08, BUG-10 (host), BUG-11 (host), BUG-12 (host), BUG-14.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { TrashStore } from '../src/core/trash-registry.js';
import { FavoritesStore } from '../src/components/archive-manager/favorites.js';
import { ArchiveSettingsStore } from '../src/components/archive-manager/settings.js';
import { createArchiveManagerHost } from '../src/components/archive-manager/runtime.js';

const execFileAsync = promisify(execFile);

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-am-audit-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function encodeSeg(s) {
  return s.replace(/[^A-Za-z0-9._-]/g, (c) => `~${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

function sessionArtifactPath(root, header) {
  const readable = encodeSeg(header.cwd.replace(/[\\/:]+/g, '-')).replace(/^-+/, '') || 'root';
  return join(root, `--${readable.slice(0, 251)}--`, encodeSeg(header.id), 'session.jsonl');
}

function makePersistence(root, headersMap, { listFail = () => false, locateFail = () => false } = {}) {
  return {
    name: 'session-persistence-jsonl',
    root,
    locate(header) {
      if (locateFail(header?.id)) throw new Error(`synthetic locate failure for ${header?.id}`);
      if (!header?.id || !header?.cwd) return undefined;
      return { kind: 'jsonl', path: sessionArtifactPath(root, header) };
    },
    async list() {
      if (listFail()) throw new Error('synthetic persistence.list failure');
      return [...headersMap.values()].filter((h) => existsSync(sessionArtifactPath(root, h))).map((header) => ({ header }));
    },
    async stat(id) {
      const h = headersMap.get(id);
      if (!h || !existsSync(sessionArtifactPath(root, h))) return undefined;
      return { header: h };
    },
    async findLog(id) {
      const h = headersMap.get(id);
      if (!h) return undefined;
      const p = sessionArtifactPath(root, h);
      return existsSync(p) ? p : undefined;
    },
  };
}

function seedArtifacts(root, headersList) {
  const map = new Map();
  for (const h of headersList) {
    map.set(h.id, h);
    const file = sessionArtifactPath(root, h);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify(h) + '\n', 'utf8');
  }
  return map;
}

function makeBaseHost(dir, {
  archived = ['p1'],
  workspaces = [{ id: 'w1', title: 'Alpha', path: 'C:\\Alpha', sessionIds: archived }],
  headers = new Map(),
  titles = new Map(),
  events = new Map(),
  sessionPersistence = null,
  sessionProjectionCache = null,
  sessionsService = null,
  agentsService = null,
  unarchiveFails = false,
  filterPause = null,
  titleFail = false,
  now = () => Date.now(),
} = {}) {
  const archivedSet = new Set(archived);
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    get archivedSessionIds() { return [...archivedSet]; },
    headers: new Map(headers),
    async archiveSession(id) { archivedSet.add(id); },
    async unarchiveSession(id) {
      if (unarchiveFails) throw new Error('host refused unarchive');
      archivedSet.delete(id);
    },
  };
  const sessionQuery = {
    async filterSessions([{ values }]) {
      if (filterPause) await filterPause(values);
      return values.map((id) => {
        const h = headers.get(id) ?? { id, createdAt: 1000 };
        return { header: h, live: Boolean(sessionsService?.get?.(id)), persisted: true };
      });
    },
    async readTitleSnapshots(ids) {
      if (titleFail === 'throw') throw new Error('title service down');
      return ids.map((id) => {
        if (titleFail === 'reject') return { sessionId: id, status: 'rejected', reason: new Error('title unreadable') };
        const t = titles.get(id);
        return {
          sessionId: id,
          status: 'fulfilled',
          value: {
            session: headers.get(id) ?? { id, createdAt: 1000 },
            ...(t ? { title: t } : {}),
          },
        };
      });
    },
    async observeSession(id) {
      return { header: headers.get(id) ?? { id, createdAt: 1000 }, events: events.get(id) ?? [], [Symbol.dispose]() {} };
    },
  };
  const trashStore = new TrashStore({ filePath: join(dir, 'archive-trash.json'), now, onWarn() {} });
  const safeStore = new TrashStore({ kind: 'safe', filePath: join(dir, 'archive-safe.json'), now, onWarn() {} });
  const favoritesStore = new FavoritesStore({ filePath: join(dir, 'archive-favorites.json'), onWarn() {} });
  const settingsStore = new ArchiveSettingsStore({ filePath: join(dir, 'archive-settings.json'), onWarn() {} });
  const host = createArchiveManagerHost({
    workspaceRegistry,
    sessionQuery,
    buildSessionEventRecords: (id, evs) => evs.map((e) => ({ sessionId: id, seq: e.seq, type: e.type, surface: 'current' })),
    trashStore,
    safeStore,
    favoritesStore,
    settingsStore,
    sessionPersistence,
    sessionProjectionCache,
    sessionsService,
    agentsService,
    now,
  });
  return { host, trashStore, safeStore, favoritesStore, archivedSet, workspaceRegistry };
}

test('BUG-01: cascade purge finalizes subagent trash entry and note, and restore refuses missing artifacts', async (t) => {
  const dir = makeTempDir(t);
  const root = join(dir, 'sessions');
  const cwd = 'C:\\Alpha';
  const headers = seedArtifacts(root, [
    { id: 'p1', cwd, createdAt: 1, version: 1 },
    { id: 'sub-out', cwd, createdAt: 2, version: 1, origin: 'subagent', parentSession: 'p1' },
    { id: 'sub-note', cwd, createdAt: 3, version: 1, origin: 'subagent', parentSession: 'p1' },
    { id: 'fork1', cwd, createdAt: 4, version: 1, origin: 'user', parentSession: 'p1' },
  ]);
  const persistence = makePersistence(root, headers);
  const { host, trashStore } = makeBaseHost(dir, {
    archived: ['p1', 'sub-note', 'fork1'],
    workspaces: [{ id: 'w1', title: 'Alpha', path: cwd, sessionIds: ['p1', 'sub-out', 'sub-note', 'fork1'] }],
    headers,
    sessionPersistence: persistence,
  });

  // Give sub-note a description via Safe then move it to Trash, and trash p1.
  const safeEntry = await host.moveToSafe({ sessionId: 'sub-note', workspaceId: 'w1' });
  await host.setDescription({ sessionId: 'sub-note', entryId: safeEntry.entryId, revision: safeEntry.revision, previous: '', description: 'Important note' });
  await host.folderToTrash({ entryId: safeEntry.entryId, revision: safeEntry.revision });
  const parentTrash = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });

  const prep = host.preparePurge({ entryId: parentTrash.entryId, revision: parentTrash.revision });
  assert.equal(prep.descendantCount, 2);
  const res = await host.confirmPurge({ token: prep.token });
  assert.equal(res.physicallyDeleted, true);
  assert.equal(existsSync(sessionArtifactPath(root, headers.get('p1'))), false);
  assert.equal(existsSync(sessionArtifactPath(root, headers.get('sub-out'))), false);
  assert.equal(existsSync(sessionArtifactPath(root, headers.get('sub-note'))), false);
  assert.equal(existsSync(sessionArtifactPath(root, headers.get('fork1'))), true, 'user fork preserved');

  const subEntry = trashStore.list().find((e) => e.sessionId === 'sub-note');
  assert.equal(subEntry.state, 'purged', 'cascade-deleted subagent trash entry must be finalized as purged');
  const foldersFile = JSON.parse(readFileSync(join(dir, 'archive-folders.json'), 'utf8'));
  assert.equal(foldersFile.descriptions['sub-note'], undefined, 'cascade-deleted subagent description must be cleared');
  await assert.rejects(host.restore({ entryId: subEntry.entryId, revision: subEntry.revision }), { code: 'archive/purged' });

  // Adversarial restore guards: 0-byte truncated log or empty session dir must also be refused.
  const dirEdge = makeTempDir(t);
  const rootEdge = join(dirEdge, 'sessions');
  const hEdge = seedArtifacts(rootEdge, [
    { id: 'zero', cwd, createdAt: 1, version: 1 },
    { id: 'empty-dir', cwd, createdAt: 2, version: 1 },
  ]);
  const pEdge = makePersistence(rootEdge, hEdge);
  const envEdge = makeBaseHost(dirEdge, {
    archived: ['zero', 'empty-dir'],
    workspaces: [{ id: 'w1', title: 'Alpha', path: cwd, sessionIds: ['zero', 'empty-dir'] }],
    headers: hEdge,
    sessionPersistence: pEdge,
  });
  const eZero = await envEdge.host.trash({ sessionId: 'zero', workspaceId: 'w1' });
  const eEmpty = await envEdge.host.trash({ sessionId: 'empty-dir', workspaceId: 'w1' });
  writeFileSync(sessionArtifactPath(rootEdge, hEdge.get('zero')), '', 'utf8');
  rmSync(sessionArtifactPath(rootEdge, hEdge.get('empty-dir'))); // empty session dir remains
  await assert.rejects(envEdge.host.restore({ entryId: eZero.entryId, revision: eZero.revision }), { code: 'archive/purged' }, '0-byte transcript must not restore');
  await assert.rejects(envEdge.host.restore({ entryId: eEmpty.entryId, revision: eEmpty.revision }), { code: 'archive/purged' }, 'empty session directory without transcript must not restore');
});

test('BUG-02 & BUG-07: two host instances and two OS processes keep purge exclusivity and folder/description updates', async (t) => {
  const dir = makeTempDir(t);
  const root = join(dir, 'sessions');
  const cwd = 'C:\\Alpha';
  const headers = seedArtifacts(root, [{ id: 's1', cwd, createdAt: 1, version: 1 }]);
  const persistence = makePersistence(root, headers);
  const makeOpts = () => ({
    archived: ['s1'],
    workspaces: [{ id: 'w1', title: 'Alpha', path: cwd, sessionIds: ['s1'] }],
    headers,
    sessionPersistence: persistence,
  });
  const hostA = makeBaseHost(dir, makeOpts());
  const hostB = makeBaseHost(dir, makeOpts());

  // BUG-02: A prepares purge; B restores and moves s1 to a folder; A's stale confirmPurge must refuse.
  const trashed = await hostA.host.trash({ sessionId: 's1', workspaceId: 'w1' });
  const prep = hostA.host.preparePurge({ entryId: trashed.entryId, revision: trashed.revision });
  await hostB.host.restore({ entryId: trashed.entryId, revision: trashed.revision });
  const folder = await hostB.host.createFolder({ name: 'Protected' });
  await hostB.host.moveToFolder({ folderId: folder.id, items: [{ sessionId: 's1', workspaceId: 'w1' }] });
  await assert.rejects(hostA.host.confirmPurge({ token: prep.token }), (e) => e.code === 'archive/not-found' || e.code === 'archive/in-safe');
  assert.equal(existsSync(sessionArtifactPath(root, headers.get('s1'))), true, 'artifact must survive stale confirmPurge from second host');

  // BUG-07: concurrent folder creations & descriptions across two hosts never overwrite each other.
  const dir7 = makeTempDir(t);
  const a7 = makeBaseHost(dir7, { archived: ['s1', 's2'], workspaces: [{ id: 'w1', title: 'A', path: cwd, sessionIds: ['s1', 's2'] }] });
  const b7 = makeBaseHost(dir7, { archived: ['s1', 's2'], workspaces: [{ id: 'w1', title: 'A', path: cwd, sessionIds: ['s1', 's2'] }] });
  const e1 = await a7.host.moveToSafe({ sessionId: 's1', workspaceId: 'w1' });
  const e2 = await b7.host.moveToSafe({ sessionId: 's2', workspaceId: 'w1' });
  await a7.host.createFolder({ name: 'Alfa' });
  await b7.host.createFolder({ name: 'Beta' });
  await a7.host.setDescription({ sessionId: 's1', entryId: e1.entryId, revision: e1.revision, previous: '', description: 'nota-A' });
  await b7.host.setDescription({ sessionId: 's2', entryId: e2.entryId, revision: e2.revision, previous: '', description: 'nota-B' });
  const reopened = makeBaseHost(dir7, { archived: ['s1', 's2'], workspaces: [{ id: 'w1', title: 'A', path: cwd, sessionIds: ['s1', 's2'] }] });
  const names = reopened.host.listFolders().folders.map((f) => f.name);
  assert.deepEqual(names, ['Safe', 'Alfa', 'Beta']);
  const safeItems = (await reopened.host.listSafe()).items;
  assert.equal(safeItems.find((i) => i.sessionId === 's1').description, 'nota-A');
  assert.equal(safeItems.find((i) => i.sessionId === 's2').description, 'nota-B');

  // Cross-process check for BUG-07: a child Node process creates folder Gamma while parent creates Delta.
  const settingsUrl = pathToFileURL(join(process.cwd(), 'src/components/archive-manager/settings.js')).href;
  const trashUrl = pathToFileURL(join(process.cwd(), 'src/core/trash-registry.js')).href;
  const script = `import { TrashStore } from ${JSON.stringify(trashUrl)}; import { ArchiveFolders } from ${JSON.stringify(settingsUrl)}; const s = new TrashStore({ kind: 'safe', filePath: ${JSON.stringify(join(dir7, 'archive-safe.json'))} }); const f = new ArchiveFolders(s); await f.saveName('Gamma');`;
  await Promise.all([
    execFileAsync(process.execPath, ['--input-type=module', '-e', script]),
    a7.host.createFolder({ name: 'Delta' }),
  ]);
  const finalNames = reopened.host.listFolders().folders.map((f) => f.name);
  assert.ok(finalNames.includes('Gamma') && finalNames.includes('Delta'), `both cross-process folders must survive: ${finalNames}`);
});

test('BUG-03: safeUnarchive write failure never leaks an unarchived session while still in Safe', async (t) => {
  const dir = makeTempDir(t);
  const { host, safeStore, archivedSet } = makeBaseHost(dir, { archived: ['s1'] });
  const entry = await host.moveToSafe({ sessionId: 's1', workspaceId: 'w1' });
  const realPersist = safeStore._persist.bind(safeStore);
  safeStore._persist = async () => { throw new Error('simulated disk full'); };
  await assert.rejects(host.safeUnarchive({ entryId: entry.entryId, revision: entry.revision }), /simulated disk full/);
  safeStore._persist = realPersist;

  assert.equal(archivedSet.has('s1'), true, 'session must remain archived when Safe write fails');
  assert.equal(host.listTrash({ idsOnly: true }).sessionIds.includes('s1'), true, 'session remains hidden in Safe');
  // Retry after disk recovers succeeds cleanly.
  const retried = await host.safeUnarchive({ entryId: entry.entryId, revision: entry.revision });
  assert.equal(retried.unarchived, true);
  assert.equal(archivedSet.has('s1'), false);
  assert.deepEqual(host.listTrash({ idsOnly: true }).sessionIds, []);
});

test('BUG-04: corrupt archive-safe.json fails closed on visibility and archive-folders.json sets canSafe=false', async (t) => {
  const dir = makeTempDir(t);
  const healthy = makeBaseHost(dir, { archived: ['s1', 's2'], workspaces: [{ id: 'w1', title: 'A', path: 'C:\\A', sessionIds: ['s1', 's2'] }] });
  await healthy.host.moveToSafe({ sessionId: 's1', workspaceId: 'w1' });
  await healthy.host.trash({ sessionId: 's2', workspaceId: 'w1' });

  // Corrupt archive-safe.json
  writeFileSync(join(dir, 'archive-safe.json'), '{broken', 'utf8');
  const badSafe = makeBaseHost(dir, { archived: ['s1', 's2'], workspaces: [{ id: 'w1', title: 'A', path: 'C:\\A', sessionIds: ['s1', 's2'] }] });
  const caps = badSafe.host.capabilities();
  assert.equal(caps.canSafe, false);
  assert.equal(caps.canPurge, false);
  assert.equal(caps.canListArchived, false);
  const hidden = badSafe.host.listTrash({ idsOnly: true });
  assert.equal(hidden.corrupt, true);
  assert.ok(hidden.sessionIds.includes('s1') && hidden.sessionIds.includes('s2'), 'fail-closed sidebar hides all archived sessions');
  assert.throws(() => badSafe.host.listArchived({ workspaceId: 'w1' }), { code: 'archive/corrupt' });
  assert.throws(() => badSafe.host.listFolders(), { code: 'archive/corrupt' });
  await assert.rejects(badSafe.host.listSafe(), { code: 'archive/corrupt' });

  // Corrupt archive-folders.json only: canSafe must be false, while archive visibility remains intact.
  const dir2 = makeTempDir(t);
  const ok2 = makeBaseHost(dir2, { archived: ['s1', 's2'], workspaces: [{ id: 'w1', title: 'A', path: 'C:\\A', sessionIds: ['s1', 's2'] }] });
  await ok2.host.moveToSafe({ sessionId: 's1', workspaceId: 'w1' });
  writeFileSync(join(dir2, 'archive-folders.json'), '{broken', 'utf8');
  const badFolders = makeBaseHost(dir2, { archived: ['s1', 's2'], workspaces: [{ id: 'w1', title: 'A', path: 'C:\\A', sessionIds: ['s1', 's2'] }] });
  assert.equal(badFolders.host.capabilities().canSafe, false);
  assert.equal(badFolders.host.capabilities().canPurge, false);
  assert.deepEqual(badFolders.host.listTrash({ idsOnly: true }).sessionIds, ['s1']);
  assert.deepEqual((await badFolders.host.listArchived({ workspaceId: 'w1' })).items.map((i) => i.sessionId), ['s2']);
});

test('BUG-08: pre-effect persistence.list error rolls back purging reservation while post-effect failure keeps purging', async (t) => {
  const dir = makeTempDir(t);
  const root = join(dir, 'sessions');
  const cwd = 'C:\\Alpha';
  const headers = seedArtifacts(root, [
    { id: 'p1', cwd, createdAt: 1, version: 1 },
    { id: 'sub1', cwd, createdAt: 2, version: 1, origin: 'subagent', parentSession: 'p1' },
    { id: 'sub2', cwd, createdAt: 3, version: 1, origin: 'subagent', parentSession: 'p1' },
  ]);
  let failList = true;
  let failLocateSub2 = false;
  const persistence = makePersistence(root, headers, { listFail: () => failList, locateFail: (id) => failLocateSub2 && id === 'sub2' });
  const { host, trashStore } = makeBaseHost(dir, { archived: ['p1'], headers, sessionPersistence: persistence });

  const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
  const prep1 = host.preparePurge({ entryId: trashed.entryId, revision: trashed.revision });
  await assert.rejects(host.confirmPurge({ token: prep1.token }), /synthetic persistence\.list failure/);
  const afterListErr = trashStore.list().find((e) => e.sessionId === 'p1');
  assert.equal(afterListErr.state, 'trash', 'pre-effect list failure must roll back reservation to trash');
  assert.equal(existsSync(sessionArtifactPath(root, headers.get('p1'))), true);
  await host.restore({ entryId: afterListErr.entryId, revision: afterListErr.revision });

  // Control: failure AFTER sub1 is physically removed MUST keep purging and block restore.
  failList = false;
  failLocateSub2 = true;
  const trashed2 = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
  const prep2 = host.preparePurge({ entryId: trashed2.entryId, revision: trashed2.revision });
  await assert.rejects(host.confirmPurge({ token: prep2.token }), /synthetic locate failure for sub2/);
  assert.equal(existsSync(sessionArtifactPath(root, headers.get('sub1'))), false);
  const afterPartial = trashStore.list().find((e) => e.sessionId === 'p1');
  assert.equal(afterPartial.state, 'purging', 'post-effect failure must remain purging');
  await assert.rejects(host.restore({ entryId: afterPartial.entryId, revision: afterPartial.revision }), { code: 'archive/purging' });

  failLocateSub2 = false;
  const retryPrep = host.preparePurge({ entryId: afterPartial.entryId, revision: afterPartial.revision });
  const done = await host.confirmPurge({ token: retryPrep.token });
  assert.equal(done.state, 'purged');

  // Combined BUG-01 x BUG-08: sub1 (already in Trash with note) deleted on attempt 1, sub2 fails;
  // retry of p1 must finalize sub1 from purging -> purged AND clear sub1's note.
  const dirCombo = makeTempDir(t);
  const rootCombo = join(dirCombo, 'sessions');
  const hCombo = seedArtifacts(rootCombo, [
    { id: 'p1', cwd, createdAt: 1, version: 1 },
    { id: 'sub1', cwd, createdAt: 2, version: 1, origin: 'subagent', parentSession: 'p1' },
    { id: 'sub2', cwd, createdAt: 3, version: 1, origin: 'subagent', parentSession: 'p1' },
  ]);
  let failSub2 = true;
  const pCombo = makePersistence(rootCombo, hCombo, { locateFail: (id) => failSub2 && id === 'sub2' });
  const combo = makeBaseHost(dirCombo, {
    archived: ['p1', 'sub1', 'sub2'],
    workspaces: [{ id: 'w1', title: 'Alpha', path: cwd, sessionIds: ['p1', 'sub1', 'sub2'] }],
    headers: hCombo,
    sessionPersistence: pCombo,
  });
  const s1Safe = await combo.host.moveToSafe({ sessionId: 'sub1', workspaceId: 'w1' });
  await combo.host.setDescription({ sessionId: 'sub1', entryId: s1Safe.entryId, revision: s1Safe.revision, previous: '', description: 'nota-sub1' });
  await combo.host.folderToTrash({ entryId: s1Safe.entryId, revision: s1Safe.revision });
  const p1Trash = await combo.host.trash({ sessionId: 'p1', workspaceId: 'w1' });
  await assert.rejects(combo.host.confirmPurge({ token: combo.host.preparePurge(p1Trash).token }), /synthetic locate failure for sub2/);
  assert.equal(existsSync(sessionArtifactPath(rootCombo, hCombo.get('sub1'))), false);
  assert.equal(combo.trashStore.list().find((e) => e.sessionId === 'sub1').state, 'purging');

  failSub2 = false;
  const p1Purging = combo.trashStore.list().find((e) => e.sessionId === 'p1');
  const retryDone = await combo.host.confirmPurge({ token: combo.host.preparePurge(p1Purging).token });
  assert.equal(retryDone.state, 'purged');
  assert.equal(combo.trashStore.list().find((e) => e.sessionId === 'sub1').state, 'purged', 'retry must finalize already-deleted sub1 as purged');
  const comboFolders = JSON.parse(readFileSync(join(dirCombo, 'archive-folders.json'), 'utf8'));
  assert.equal(comboFolders.descriptions.sub1, undefined, 'retry must clear nota-sub1');
});

test('BUG-10 & BUG-05 (host): idleCandidates uses real activity, protects mainView, fails closed on title failure, and archive revalidates', async (t) => {
  const dir = makeTempDir(t);
  const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
  const DAY = 86_400_000;
  const headers = new Map([
    ['activeOldTitle', { id: 'activeOldTitle', createdAt: NOW - 60 * DAY }],
    ['renamedOld', { id: 'renamedOld', createdAt: NOW - 80 * DAY }],
    ['mainOld', { id: 'mainOld', createdAt: NOW - 60 * DAY }],
    ['trulyIdle', { id: 'trulyIdle', createdAt: NOW - 60 * DAY }],
  ]);
  const titles = new Map([
    ['activeOldTitle', { title: 'Old title', updatedAt: NOW - 55 * DAY }],
    ['renamedOld', { title: 'Just renamed', updatedAt: NOW - 2 * DAY }],
    ['mainOld', { title: 'Open chat', updatedAt: NOW - 55 * DAY }],
    ['trulyIdle', { title: 'Idle chat', updatedAt: NOW - 55 * DAY }],
  ]);
  const events = new Map([
    ['activeOldTitle', [{ seq: 0, type: 'session/title', time: NOW - 55 * DAY }, { seq: 1, type: 'user/message', time: NOW - 0.05 * DAY }]],
    ['renamedOld', [{ seq: 0, type: 'user/message', time: NOW - 70 * DAY }, { seq: 1, type: 'session/title', time: NOW - 2 * DAY }]],
    ['mainOld', [{ seq: 0, type: 'user/message', time: NOW - 55 * DAY }]],
    ['trulyIdle', [{ seq: 0, type: 'user/message', time: NOW - 55 * DAY }]],
  ]);
  const { host } = makeBaseHost(dir, {
    archived: [],
    workspaces: [
      { id: 'wa', title: 'A', path: 'C:\\A', sessionIds: ['activeOldTitle', 'renamedOld', 'mainOld', 'trulyIdle'] },
      { id: 'wb', title: 'B', path: 'C:\\B', sessionIds: [] },
    ],
    headers,
    titles,
    events,
    sessionsService: { get: (id) => (id === 'mainOld' ? { header: headers.get(id), retainedBy: { mainView: 1 } } : undefined) },
    now: () => NOW,
  });

  const res = await host.idleCandidates({ workspaceId: 'wa', days: 30 });
  assert.deepEqual(res.items.map((i) => i.sessionId).sort(), ['renamedOld', 'trulyIdle']);

  // BUG-05 host project check + BUG-10 favorite revalidation on idle archive confirm:
  await assert.rejects(host.archive({ sessionId: 'trulyIdle', workspaceId: 'wb' }), { code: 'archive/wrong-project' });
  await host.setFavorite({ sessionId: 'trulyIdle', favorite: true });
  await assert.rejects(host.archive({ sessionId: 'trulyIdle', workspaceId: 'wa', idleOnly: true, days: 30 }), { code: 'archive/stale' });

  // Title service unavailable with no projection/event activity fails closed:
  const dirFail = makeTempDir(t);
  const fHost = makeBaseHost(dirFail, {
    archived: [],
    workspaces: [{ id: 'wa', title: 'A', path: 'C:\\A', sessionIds: ['s1'] }],
    headers: new Map([['s1', { id: 's1', createdAt: NOW - 60 * DAY }]]),
    events: new Map([['s1', []]]),
    titleFail: 'throw',
    now: () => NOW,
  });
  assert.deepEqual((await fHost.host.idleCandidates({ workspaceId: 'wa', days: 30 })).items, []);
});

test('BUG-11 (host): searchArchived honors favoritesOnly, dateFrom/dateTo, sort, and preserves favorite flag', async (t) => {
  const dir = makeTempDir(t);
  const d1 = new Date(2026, 9, 10, 12, 0, 0).getTime();
  const d2 = new Date(2026, 11, 15, 12, 0, 0).getTime();
  const headers = new Map([
    ['s1', { id: 's1', createdAt: d1 }],
    ['s2', { id: 's2', createdAt: d2 }],
  ]);
  const titles = new Map([
    ['s1', { title: 'Zulu', updatedAt: d1 }],
    ['s2', { title: 'Alpha', updatedAt: d2 }],
  ]);
  const mkMsg = (text) => [{ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }];
  const { host } = makeBaseHost(dir, {
    archived: ['s1', 's2'],
    workspaces: [{ id: 'w1', title: 'W', path: 'C:\\W', sessionIds: ['s1', 's2'] }],
    headers,
    titles,
    events: new Map([['s1', mkMsg('needle match')], ['s2', mkMsg('needle match')]]),
  });
  await host.setFavorite({ sessionId: 's1', favorite: true });

  const favOnly = await host.searchArchived({ workspaceId: 'w1', term: 'needle', favoritesOnly: true });
  assert.deepEqual(favOnly.items.map((i) => [i.sessionId, i.favorite]), [['s1', true]]);

  const decOnly = await host.searchArchived({ workspaceId: 'w1', term: 'needle', dateFrom: '2026-12-01' });
  assert.deepEqual(decOnly.items.map((i) => [i.sessionId, i.favorite]), [['s2', false]]);

  const titleSorted = await host.searchArchived({ workspaceId: 'w1', term: 'needle', sort: 'titleAsc' });
  assert.deepEqual(titleSorted.items.map((i) => i.sessionId), ['s2', 's1']);
});

test('BUG-12 (host) & BUG-14: pending listArchived detects concurrent moveToFolder, and listSafe refreshes renamed titles', async (t) => {
  const dir = makeTempDir(t);
  let gate = null;
  let entered = null;
  const titles = new Map([
    ['s1', { title: 'Original Title', updatedAt: 1000 }],
    ['s2', { title: 'Second Title', updatedAt: 2000 }],
  ]);
  const { host } = makeBaseHost(dir, {
    archived: ['s1', 's2'],
    workspaces: [{ id: 'w1', title: 'W', path: 'C:\\W', sessionIds: ['s1', 's2'] }],
    titles,
    filterPause: async () => { if (gate) { entered.resolve(); await gate.promise; } },
  });
  const folder = await host.createFolder({ name: 'Docs' });
  gate = Promise.withResolvers();
  entered = Promise.withResolvers();
  const pending = host.listArchived({ workspaceId: 'w1' });
  await entered.promise;
  await host.moveToFolder({ folderId: folder.id, items: [{ sessionId: 's1', workspaceId: 'w1' }] });
  gate.resolve();
  gate = null;
  await assert.rejects(pending, { code: 'archive/stale' }, 'pending listArchived must reject stale membership');
  assert.deepEqual((await host.listArchived({ workspaceId: 'w1' })).items.map((i) => i.sessionId), ['s2']);

  // BUG-14: renaming s1 after filing shows live title in listSafe, falling back when title unavailable.
  titles.set('s1', { title: 'Renamed Live Title', updatedAt: 3000 });
  const listed = await host.listSafe({ folderId: folder.id });
  assert.equal(listed.items[0].title, 'Renamed Live Title');
  titles.delete('s1');
  const fallback = await host.listSafe({ folderId: folder.id });
  assert.equal(fallback.items[0].title, 'Original Title');
});
