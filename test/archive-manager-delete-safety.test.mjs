// Regression tests for the archive-manager deletion/Safe audit:
// BUG-01 (purge reservation), BUG-07 (Safe x Trash exclusivity),
// BUG-08 (unreadable store) and RISCO-02 (Safe guard on cascade/orphans).
// All fixtures are synthetic, in the environment temp dir; nothing real is touched.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TrashStore, TRASH_FORMAT } from '../src/core/trash-registry.js';
import { createArchiveManagerHost } from '../src/components/archive-manager/runtime.js';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-am-delete-safety-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('BUG-08: an unreadable (non-ENOENT) trash file is read-only and never overwritten', async (t) => {
  const dir = makeTempDir(t);
  const file = join(dir, 'archive-trash.json');
  mkdirSync(file); // a directory sits where the store file should be: read fails with EISDIR
  const warnings = [];
  const store = new TrashStore({ filePath: file, onWarn: (m) => warnings.push(m) });

  assert.equal(store.corrupt, true, 'a non-ENOENT read failure must mark the store corrupt (read-only)');
  await assert.rejects(
    store.trash({ sessionId: 's1', workspaceId: 'w1', title: 'x' }),
    (e) => e.code === 'archive/corrupt',
    'the first write after a failed load must be refused instead of replacing the previous content',
  );
  assert.ok(warnings.length >= 1, 'the read failure is reported');
  assert.ok(statSync(file).isDirectory(), 'the original path is untouched');
});

function makeHost(t, { readTitleSnapshots, archived = ['s1'], extra = {} } = {}) {
  const dir = makeTempDir(t);
  const archivedSet = new Set(archived);
  const workspaces = [{ id: 'w1', title: 'Alpha', path: 'C:\\Alpha', sessionIds: [...archived] }];
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    get archivedSessionIds() { return [...archivedSet]; },
    headers: new Map(),
  };
  const sessionQuery = {
    async filterSessions() { return []; },
    readTitleSnapshots: readTitleSnapshots ?? (async (ids) => ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1 }, title: { title: 'Title ' + id, updatedAt: 1 } } }))),
    async observeSession() { return { events: [], [Symbol.dispose]() {} }; },
  };
  const trashStore = new TrashStore({ filePath: join(dir, 'trash.json'), onWarn() {} });
  const safeStore = new TrashStore({ kind: 'safe', filePath: join(dir, 'safe.json'), onWarn() {} });
  const host = createArchiveManagerHost({
    workspaceRegistry,
    sessionQuery,
    buildSessionEventRecords: () => [],
    trashStore,
    safeStore,
    ...extra,
  });
  return { host, trashStore, safeStore, archivedSet, workspaces, dir };
}

test('BUG-07: concurrent trash and move-to-Safe cannot both win the same session', async (t) => {
  const pendingTitles = [];
  const readTitleSnapshots = (ids) => new Promise((resolve) => {
    pendingTitles.push(() => resolve(ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1 }, title: { title: 'Title ' + id, updatedAt: 1 } } }))));
  });
  const { host, trashStore, safeStore } = makeHost(t, { readTitleSnapshots });

  const pTrash = host.trash({ sessionId: 's1', workspaceId: 'w1' });
  const pSafe = host.moveToSafe({ sessionId: 's1', workspaceId: 'w1' });
  // Let both operations reach their title read, then release them together.
  for (let i = 0; i < 50 && pendingTitles.length === 0; i++) await new Promise((r) => setTimeout(r, 1));
  await new Promise((r) => setTimeout(r, 5));
  for (const release of pendingTitles.splice(0)) release();

  const [rTrash, rSafe] = await Promise.allSettled([pTrash, pSafe]);
  const fulfilled = [rTrash, rSafe].filter((r) => r.status === 'fulfilled');
  assert.equal(fulfilled.length, 1, `exactly one move may win (trash=${rTrash.status}, safe=${rSafe.status})`);
  const inTrash = trashStore.hiddenIds().has('s1');
  const inSafe = safeStore.hiddenIds().has('s1');
  assert.ok(inTrash !== inSafe, `the session must live in exactly one store (trash=${inTrash}, safe=${inSafe})`);
  if (rTrash.status === 'rejected') assert.equal(rTrash.reason.code, 'archive/in-safe');
  if (rSafe.status === 'rejected') assert.equal(rSafe.reason.code, 'archive/in-trash');
});

test('BUG-01: beginPurge persists a purging reservation that survives a restart and blocks restore', async (t) => {
  const dir = makeTempDir(t);
  const file = join(dir, 'trash.json');
  const store = new TrashStore({ filePath: file, onWarn() {} });
  const entry = await store.trash({ sessionId: 's1', workspaceId: 'w1', title: 'T' });
  const { token } = store.preparePurge({ entryId: entry.entryId, revision: entry.revision });

  const reservation = await store.beginPurge({ token });
  assert.equal(reservation.state, 'purging');
  assert.equal(reservation.revision, entry.revision + 1);
  const onDisk = JSON.parse(readFileSync(file, 'utf8')).entries.find((x) => x.sessionId === 's1');
  assert.equal(onDisk.state, 'purging', 'the reservation is durable before any physical delete runs');

  await assert.rejects(store.restore({ entryId: entry.entryId, revision: entry.revision }), (e) => e.code === 'archive/stale');
  await assert.rejects(store.restore({ entryId: entry.entryId, revision: reservation.revision }), (e) => e.code === 'archive/purging');
  await assert.rejects(store.beginPurge({ token }), (e) => e.code === 'archive/bad-token', 'the token is single-use');

  // Crash/restart: a fresh store (empty token map) still sees the reservation.
  const reopened = new TrashStore({ filePath: file, onWarn() {} });
  const loaded = reopened.list().find((x) => x.sessionId === 's1');
  assert.equal(loaded.state, 'purging', 'the reservation survives a restart');
  const retryToken = reopened.preparePurge({ entryId: loaded.entryId, revision: loaded.revision }).token;
  const retry = await reopened.beginPurge({ token: retryToken });
  assert.equal(retry.state, 'purging', 'beginPurge is idempotent on an already-reserved entry');
  const purged = await reopened.completePurge({ entryId: retry.entryId, revision: retry.revision });
  assert.equal(purged.state, 'purged');
  const again = await reopened.completePurge({ entryId: retry.entryId, revision: retry.revision });
  assert.equal(again.state, 'purged', 'completePurge is idempotent when retried after a crash');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.find((x) => x.sessionId === 's1').state, 'purged');
});

async function makePhysicalHarness(t, { gate, started, header = { id: 'p1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 }, extra = {} } = {}) {
  const built = makeHost(t, { archived: [header.id], extra: {} });
  const dir = built.dir;
  const headers = new Map([[header.id, header]]);
  writeFileSync(join(dir, header.id + '.jsonl'), JSON.stringify(header) + '\n');
  const sessionPersistence = {
    locate(h) { return h?.id ? { kind: 'file', path: join(dir, h.id + '.jsonl') } : undefined; },
    async stat(id) { const h = headers.get(id); return h && existsSync(join(dir, id + '.jsonl')) ? { header: h } : undefined; },
    async list() { return [...headers.values()].filter((h) => existsSync(join(dir, h.id + '.jsonl'))).map((h) => ({ header: h })); },
  };
  const live = new Map([[header.id, { header }]]);
  const sessionsService = {
    get: (id) => live.get(id),
    list: () => [...live.values()],
    async flush() { started?.resolve(); if (gate) await gate.promise; return true; },
  };
  const { acquireAgentHandleCapture } = await import('../src/core/agent-handle-capture.js');
  const agent = { id: header.id, session: live.get(header.id), inbox: { hasPending: false }, cancel() {}, async whenIdle() {} };
  const agentsService = {
    get: id => live.has(id) ? agent : undefined,
    async create() { return { agent, async dispose() { live.delete(header.id); } }; },
  };
  const capture = acquireAgentHandleCapture(agentsService);
  t.after(() => capture.release());
  await agentsService.create({ sessionId: header.id });
  const host = createArchiveManagerHost({
    agentsService,
    workspaceRegistry: {
      list: () => built.workspaces,
      get: (id) => built.workspaces.find((w) => w.id === id),
      get archivedSessionIds() { return [header.id]; },
      headers,
    },
    sessionQuery: {
      async filterSessions() { return []; },
      async readTitleSnapshots(ids) { return ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1 }, title: { title: 'Title ' + id, updatedAt: 1 } } })); },
      async observeSession() { return { events: [], [Symbol.dispose]() {} }; },
    },
    buildSessionEventRecords: () => [],
    trashStore: built.trashStore,
    safeStore: built.safeStore,
    sessionPersistence,
    sessionsService,
    ...extra,
  });
  return { host, trashStore: built.trashStore, safeStore: built.safeStore, dir, header, headers, artifact: join(dir, header.id + '.jsonl') };
}

test('BUG-01: the purging reservation is durable before the physical delete, and restore cannot win mid-delete', async (t) => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { host, dir, artifact } = await makePhysicalHarness(t, { gate, started });

  const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
  const prep = host.preparePurge({ entryId: trashed.entryId, revision: trashed.revision });
  const pConfirm = host.confirmPurge({ token: prep.token });
  await Promise.race([started.promise, pConfirm.then(() => assert.fail('purge ended before flush'))]);

  const onDisk = JSON.parse(readFileSync(join(dir, 'trash.json'), 'utf8')).entries.find((x) => x.sessionId === 'p1');
  assert.equal(onDisk.state, 'purging', 'reservation persisted before the delete runs');
  assert.ok(existsSync(artifact), 'artifact not yet deleted while the delete is gated');

  const pRestore = host.restore({ entryId: trashed.entryId, revision: trashed.revision + 1 }).then(() => null, (e) => e);
  gate.resolve();

  const res = await pConfirm;
  assert.equal(res.physicallyDeleted, true);
  assert.equal(res.state, 'purged');
  const restoreErr = await pRestore;
  assert.ok(restoreErr instanceof Error, 'restore during/after the delete must not succeed');
  assert.equal(existsSync(artifact), false, 'artifact deleted exactly once, by the purge');
});

test('BUG-01: token expiry during the physical delete does not strand the deleted session', async (t) => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const probeDir = makeTempDir(t);
  let clock = 1000;
  const trashStore = new TrashStore({ filePath: join(probeDir, 'trash.json'), now: () => clock, onWarn() {} });
  const { host, artifact } = await makePhysicalHarness(t, { gate, started, extra: { trashStore } });

  const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
  const prep = host.preparePurge({ entryId: trashed.entryId, revision: trashed.revision });
  const pConfirm = host.confirmPurge({ token: prep.token });
  await Promise.race([started.promise, pConfirm.then(() => assert.fail('purge ended before flush'))]);
  clock += 10 * 60_000; // far past the 2-minute token TTL, while the delete is in flight
  gate.resolve();

  const res = await pConfirm;
  assert.equal(res.physicallyDeleted, true);
  assert.equal(res.state, 'purged');
  assert.equal(existsSync(artifact), false);
});

function makeCascadeHarness(t, { headersList, liveHeaders = [], extra = {} } = {}) {
  const built = makeHost(t, { archived: headersList.map((h) => h.id), extra: {} });
  const dir = built.dir;
  const headers = new Map(headersList.map((h) => [h.id, h]));
  for (const h of headersList) writeFileSync(join(dir, h.id + '.jsonl'), JSON.stringify(h) + '\n');
  const sessionPersistence = {
    locate(h) { return h?.id ? { kind: 'file', path: join(dir, h.id + '.jsonl') } : undefined; },
    async stat(id) { const h = headers.get(id); return h && existsSync(join(dir, id + '.jsonl')) ? { header: h } : undefined; },
    async list() { return [...headers.values()].filter((h) => existsSync(join(dir, h.id + '.jsonl'))).map((h) => ({ header: h })); },
  };
  const live = new Map(liveHeaders.map((h) => [h.id, { header: h }]));
  const host = createArchiveManagerHost({
    workspaceRegistry: {
      list: () => built.workspaces,
      get: (id) => built.workspaces.find((w) => w.id === id),
      get archivedSessionIds() { return headersList.map((h) => h.id); },
      headers,
    },
    sessionQuery: {
      async filterSessions() { return []; },
      async readTitleSnapshots(ids) { return ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1 }, title: { title: 'Title ' + id, updatedAt: 1 } } })); },
      async observeSession() { return { events: [], [Symbol.dispose]() {} }; },
    },
    buildSessionEventRecords: () => [],
    trashStore: built.trashStore,
    safeStore: built.safeStore,
    sessionPersistence,
    sessionsService: { get: (id) => live.get(id), list: () => [...live.values()] },
    ...extra,
  });
  return { host, trashStore: built.trashStore, safeStore: built.safeStore, dir, headers, artifact: (id) => join(dir, id + '.jsonl') };
}

for (const busyId of ['p1', 'sub1']) {
  test(`fresh purge refused before effects by busy ${busyId} remains restorable`, async t => {
    const headersList = [{ id: 'p1' }, { id: 'sub1', origin: 'subagent', parentSession: 'p1' }];
    const { host, trashStore, artifact } = makeCascadeHarness(t, { headersList, extra: {
      agentsService: { get: id => id === busyId ? { busy: true } : undefined },
    } });
    const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
    const { token } = host.preparePurge(trashed);
    await assert.rejects(host.confirmPurge({ token }), { code: 'archive/session-busy' });
    for (const header of headersList) assert.equal(readFileSync(artifact(header.id), 'utf8'), JSON.stringify(header) + '\n');
    const entry = trashStore.list().find(e => e.sessionId === 'p1');
    assert.equal(entry.state, 'trash');
    await host.restore(entry);
    assert.ok(!trashStore.hiddenIds().has('p1'));
  });
}

for (const mode of ['existing log', 'stat alone', 'lookup failed', 'scan failed', 'verified retry']) {
  test(`missing purge header: ${mode}`, async t => {
    const removed = [];
    const persistence = { list: async () => [], stat: async () => undefined,
      locate() { throw new Error('must not invent a path'); } };
    const { host, headers, trashStore, artifact } = makeCascadeHarness(t, {
      headersList: [{ id: 'p1' }],
      extra: { sessionPersistence: persistence, emitRemoved: id => removed.push(id) },
    });
    const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
    headers.clear();
    if (mode !== 'stat alone') persistence.findLog = async () => {
      if (mode === 'lookup failed') throw new Error('unreadable');
      return mode === 'existing log' ? artifact('p1') : undefined;
    };
    if (mode === 'scan failed') persistence.root = artifact('p1'); // file, not a directory
    if (mode === 'verified retry') {
      const reservation = await trashStore.beginPurge(host.preparePurge(trashed));
      rmSync(artifact('p1'));
      const result = await host.confirmPurge(host.preparePurge(reservation));
      assert.equal(result.physicallyDeleted, true);
      assert.deepEqual(removed, ['p1']);
      return;
    }
    await assert.rejects(host.confirmPurge(host.preparePurge(trashed)), { code: 'archive/delete-failed' });
    assert.ok(existsSync(artifact('p1')));
    assert.deepEqual(removed, []);
    assert.notEqual(trashStore.list().find(e => e.sessionId === 'p1')?.state, 'purged');
  });
}

test('a late Safe refusal after a child was removed cannot unlock the parent', async t => {
  const headersList = [{ id: 'p1' }, { id: 'sub1', origin: 'subagent', parentSession: 'p1' }];
  const { host, trashStore, safeStore, artifact } = makeCascadeHarness(t, { headersList });
  const hidden = safeStore.hiddenIds.bind(safeStore);
  safeStore.hiddenIds = () => existsSync(artifact('sub1')) ? hidden() : new Set(['p1']);
  const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
  await assert.rejects(host.confirmPurge(host.preparePurge(trashed)), { code: 'archive/in-safe' });
  assert.equal(existsSync(artifact('sub1')), false);
  assert.equal(existsSync(artifact('p1')), true);
  const entry = trashStore.list().find(e => e.sessionId === 'p1');
  assert.equal(entry.state, 'purging');
  await assert.rejects(host.restore(entry), { code: 'archive/purging' });
});

test('RISCO-02: a Safe-protected subagent descendant blocks the whole cascade purge', async (t) => {
  const parent = { id: 'p1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 };
  const child = { id: 'sub1', cwd: 'C:\\Alpha', createdAt: 2, version: 1, origin: 'subagent', parentSession: 'p1' };
  const { host, trashStore, safeStore, artifact } = makeCascadeHarness(t, { headersList: [parent, child] });

  await safeStore.trash({ sessionId: 'sub1', workspaceId: 'w1', title: 'keep me' });
  const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
  const prep = host.preparePurge({ entryId: trashed.entryId, revision: trashed.revision });

  await assert.rejects(host.confirmPurge({ token: prep.token }), (e) => e.code === 'archive/in-safe');
  assert.ok(existsSync(artifact('p1')), 'parent artifact must survive when a descendant is protected');
  assert.ok(existsSync(artifact('sub1')), 'protected descendant artifact must survive');
  assert.equal(trashStore.list().find((e) => e.sessionId === 'p1').state, 'trash', 'the reservation is rolled back to trash');
});

test('RISCO-02: a Safe-protected orphan is invisible to diagnosis and skipped by cleanup', async (t) => {
  const orphan = { id: 'sub-orphan', cwd: 'C:\\Alpha', createdAt: 1, version: 1, origin: 'subagent', parentSession: 'p-gone' };
  const { host, safeStore, artifact } = makeCascadeHarness(t, { headersList: [orphan] });
  await safeStore.trash({ sessionId: 'sub-orphan', workspaceId: 'w1', title: 'keep me' });

  const diag = await host.diagnoseOrphans();
  assert.equal(diag.count, 0, 'protected orphans are not offered for deletion');

  const cleaned = await host.cleanOrphans({ sessionIds: ['sub-orphan'] });
  assert.deepEqual(cleaned.cleanedSessionIds, []);
  assert.deepEqual(cleaned.skippedSessionIds, ['sub-orphan']);
  assert.ok(existsSync(artifact('sub-orphan')), 'protected orphan artifact survives');
});

test('RISCO-02: orphan cleanup refuses to delete through a Safe-protected descendant', async (t) => {
  const orphan = { id: 'sub-orphan', cwd: 'C:\\Alpha', createdAt: 1, version: 1, origin: 'subagent', parentSession: 'p-gone' };
  const grandchild = { id: 'sub-grand', cwd: 'C:\\Alpha', createdAt: 2, version: 1, origin: 'subagent', parentSession: 'sub-orphan' };
  const { host, safeStore, artifact } = makeCascadeHarness(t, { headersList: [orphan, grandchild] });
  await safeStore.trash({ sessionId: 'sub-grand', workspaceId: 'w1', title: 'keep me' });

  const cleaned = await host.cleanOrphans({ sessionIds: ['sub-orphan'] });
  assert.deepEqual(cleaned.cleanedSessionIds, [], 'nothing is cleaned when a descendant is protected');
  assert.ok(existsSync(artifact('sub-orphan')), 'orphan survives');
  assert.ok(existsSync(artifact('sub-grand')), 'protected grandchild survives');
});

function makeIllegibleSafeStore(t) {
  const dir = makeTempDir(t);
  const file = join(dir, 'archive-safe.json');
  mkdirSync(file); // a directory where the Safe file should be: unreadable store
  return new TrashStore({ kind: 'safe', filePath: file, onWarn() {} });
}

function makeIllegibleTrashStore(t) {
  const dir = makeTempDir(t);
  const file = join(dir, 'archive-trash.json');
  mkdirSync(file); // a directory where the trash file should be: unreadable store
  return new TrashStore({ filePath: file, onWarn() {} });
}

test('RISCO-02: an illegible Safe fails closed — purge is refused and nothing is deleted', async (t) => {
  const parent = { id: 'p1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 };
  const safeStore = makeIllegibleSafeStore(t);
  assert.equal(safeStore.corrupt, true, 'fixture: the Safe store really is illegible');
  const { host, trashStore, artifact } = makeCascadeHarness(t, { headersList: [parent], extra: { safeStore } });

  // Seed the trash directly: host.trash itself is (correctly) refused while
  // the Safe is illegible, which is what this test then proves for purge.
  const trashed = await trashStore.trash({ sessionId: 'p1', workspaceId: 'w1', title: 'x' });
  const prep = host.preparePurge({ entryId: trashed.entryId, revision: trashed.revision });
  await assert.rejects(host.confirmPurge({ token: prep.token }), (e) => e.code === 'archive/in-safe');
  assert.ok(existsSync(artifact('p1')), 'artifact survives when the Safe cannot be read');
  assert.equal(trashStore.list().find((e) => e.sessionId === 'p1').state, 'trash', 'no reservation was left behind');
});

test('RISCO-02: an illegible Safe also blocks orphan cleanup', async (t) => {
  const orphan = { id: 'sub-orphan', cwd: 'C:\\Alpha', createdAt: 1, version: 1, origin: 'subagent', parentSession: 'p-gone' };
  const safeStore = makeIllegibleSafeStore(t);
  const { host, artifact } = makeCascadeHarness(t, { headersList: [orphan], extra: { safeStore } });

  const diag = await host.diagnoseOrphans();
  assert.equal(diag.count, 0, 'with an illegible Safe, nothing is offered for deletion');
  const cleaned = await host.cleanOrphans({ sessionIds: ['sub-orphan'] });
  assert.deepEqual(cleaned.cleanedSessionIds, []);
  assert.deepEqual(cleaned.skippedSessionIds, ['sub-orphan']);
  assert.ok(existsSync(artifact('sub-orphan')), 'orphan artifact survives');
});

test('BUG-01: an expired token cannot begin a purge reservation', async (t) => {
  const dir = makeTempDir(t);
  const file = join(dir, 'trash.json');
  let clock = 1000;
  const store = new TrashStore({ filePath: file, now: () => clock, onWarn() {} });
  const entry = await store.trash({ sessionId: 's1', workspaceId: 'w1', title: 'T' });
  const { token } = store.preparePurge({ entryId: entry.entryId, revision: entry.revision, ttlMs: 10 });
  clock += 11;
  await assert.rejects(store.beginPurge({ token }), (e) => e.code === 'archive/bad-token');
  assert.equal(store.list().find((x) => x.sessionId === 's1').state, 'trash', 'no reservation was made');
});

test('ROUND2: trash and trashAll are refused when the Safe store is illegible', async (t) => {
  const safeStore = makeIllegibleSafeStore(t);
  const { host, trashStore } = makeCascadeHarness(t, {
    headersList: [{ id: 's1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 }],
    extra: { safeStore },
  });

  await assert.rejects(host.trash({ sessionId: 's1', workspaceId: 'w1' }), (e) => e.code === 'archive/in-safe');
  await assert.rejects(host.trashAll({ workspaceId: 'w1' }), (e) => e.code === 'archive/in-safe');
  assert.equal(trashStore.hiddenIds().has('s1'), false, 'nothing was trashed while the Safe is unreadable');
});

test('ROUND2: moveToSafe is refused when the trash store is illegible', async (t) => {
  const trashStore = makeIllegibleTrashStore(t);
  const { host, safeStore } = makeCascadeHarness(t, {
    headersList: [{ id: 's1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 }],
    extra: { trashStore },
  });

  await assert.rejects(host.moveToSafe({ sessionId: 's1', workspaceId: 'w1' }), (e) => e.code === 'archive/in-trash');
  assert.equal(safeStore.hiddenIds().has('s1'), false, 'nothing entered the Safe while the trash is unreadable');
});

test('ROUND2: capabilities align with illegible stores', async (t) => {
  const safeBad = makeCascadeHarness(t, {
    headersList: [{ id: 's1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 }],
    extra: { safeStore: makeIllegibleSafeStore(t) },
  }).host.capabilities();
  assert.equal(safeBad.canTrash, false);
  assert.equal(safeBad.canRestore, false);
  assert.equal(safeBad.canPurge, false);
  assert.equal(safeBad.canSafe, false);
  assert.equal(safeBad.canCleanOrphans, false);

  const trashBad = makeCascadeHarness(t, {
    headersList: [{ id: 's1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 }],
    extra: { trashStore: makeIllegibleTrashStore(t) },
  }).host.capabilities();
  assert.equal(trashBad.canTrash, false);
  assert.equal(trashBad.canSafe, false, 'Safe moves need a readable trash to prove exclusivity');
  assert.equal(trashBad.canRestore, false);
  assert.equal(trashBad.canPurge, false);
});

function makeUnarchiveRaceHarness(t, { unarchiveGate = null, titlesGate = null } = {}) {
  const dir = makeTempDir(t);
  const archived = new Set(['s1']);
  const workspaces = [{ id: 'w1', title: 'Alpha', path: 'C:\\Alpha', sessionIds: ['s1'] }];
  const unarchiveStarted = Promise.withResolvers();
  const titlesStarted = Promise.withResolvers();
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    get archivedSessionIds() { return [...archived]; },
    headers: new Map(),
    async unarchiveSession(id) {
      unarchiveStarted.resolve();
      if (unarchiveGate) await unarchiveGate.promise;
      archived.delete(id);
    },
  };
  const sessionQuery = {
    async filterSessions() { return []; },
    async readTitleSnapshots(ids) {
      titlesStarted.resolve();
      if (titlesGate) await titlesGate.promise;
      return ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: { session: { id, createdAt: 1 }, title: { title: 'Title ' + id, updatedAt: 1 } } }));
    },
    async observeSession() { return { events: [], [Symbol.dispose]() {} }; },
  };
  const trashStore = new TrashStore({ filePath: join(dir, 'trash.json'), onWarn() {} });
  const safeStore = new TrashStore({ kind: 'safe', filePath: join(dir, 'safe.json'), onWarn() {} });
  const host = createArchiveManagerHost({ workspaceRegistry, sessionQuery, buildSessionEventRecords: () => [], trashStore, safeStore });
  return { host, trashStore, safeStore, archived, unarchiveStarted, titlesStarted };
}

test('ROUND2 race: unarchive in flight, then trash — the trash must lose', async (t) => {
  const gate = Promise.withResolvers();
  const { host, trashStore, archived, unarchiveStarted } = makeUnarchiveRaceHarness(t, { unarchiveGate: gate });

  const pUnarchive = host.unarchive({ sessionId: 's1' });
  await unarchiveStarted.promise;
  const pTrash = host.trash({ sessionId: 's1', workspaceId: 'w1' }).then(() => null, (e) => e);
  gate.resolve();

  const unarchived = await pUnarchive;
  assert.equal(unarchived.unarchived, true);
  const trashErr = await pTrash;
  assert.ok(trashErr instanceof Error, 'trash racing a committed unarchive must be refused');
  assert.equal(trashStore.hiddenIds().has('s1'), false, 'session is not in the trash');
  assert.equal(archived.has('s1'), false, 'session ends unarchived, exactly once');
});

test('ROUND2 race: trash in flight, then unarchive — the unarchive must lose', async (t) => {
  const gate = Promise.withResolvers();
  const { host, trashStore, archived, titlesStarted } = makeUnarchiveRaceHarness(t, { titlesGate: gate });

  const pTrash = host.trash({ sessionId: 's1', workspaceId: 'w1' });
  await titlesStarted.promise;
  const pUnarchive = host.unarchive({ sessionId: 's1' }).then(() => null, (e) => e);
  gate.resolve();

  const trashed = await pTrash;
  assert.ok(trashed.entryId, 'the first move (trash) wins');
  const unarchiveErr = await pUnarchive;
  assert.ok(unarchiveErr instanceof Error, 'unarchive racing a committed trash must be refused');
  assert.equal(unarchiveErr.code, 'archive/in-trash');
  assert.equal(trashStore.hiddenIds().has('s1'), true);
  assert.equal(archived.has('s1'), true, 'a trashed session remains archived underneath (valid trash state)');
});

test('ROUND2: restore/safeToArchive/safeUnarchive/unarchive refuse when the opposite store is illegible', async (t) => {
  const header = { id: 's1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 };

  const safeBad = makeCascadeHarness(t, { headersList: [header], extra: { safeStore: makeIllegibleSafeStore(t) } });
  const seededTrash = await safeBad.trashStore.trash({ sessionId: 's1', workspaceId: 'w1', title: 'x' });
  await assert.rejects(safeBad.host.restore({ entryId: seededTrash.entryId, revision: seededTrash.revision }), (e) => e.code === 'archive/in-safe');
  // s2 is not in the trash, so the Safe-illegible check is what refuses it.
  await assert.rejects(safeBad.host.unarchive({ sessionId: 's2' }), (e) => e.code === 'archive/in-safe');

  const trashBad = makeCascadeHarness(t, { headersList: [header], extra: { trashStore: makeIllegibleTrashStore(t) } });
  const seededSafe = await trashBad.safeStore.trash({ sessionId: 's1', workspaceId: 'w1', title: 'x' });
  await assert.rejects(trashBad.host.safeToArchive({ entryId: seededSafe.entryId, revision: seededSafe.revision }), (e) => e.code === 'archive/in-trash');
  await assert.rejects(trashBad.host.safeUnarchive({ entryId: seededSafe.entryId, revision: seededSafe.revision }), (e) => e.code === 'archive/in-trash');
  await assert.rejects(trashBad.host.unarchive({ sessionId: 's1' }), (e) => e.code === 'archive/in-trash');
  assert.equal(trashBad.safeStore.hiddenIds().has('s1'), true, 'Safe entry untouched by refused moves');
});

test('ROUND2: a Safe refusal on a RETRIED purge never releases the entry back to restore', async (t) => {
  const parent = { id: 'p1', cwd: 'C:\\Alpha', createdAt: 1, version: 1 };
  const protectedChild = { id: 'sub1', cwd: 'C:\\Alpha', createdAt: 2, version: 1, origin: 'subagent', parentSession: 'p1' };
  const removedChild = { id: 'sub2', cwd: 'C:\\Alpha', createdAt: 3, version: 1, origin: 'subagent', parentSession: 'p1' };
  const { host, trashStore, safeStore, artifact } = makeCascadeHarness(t, { headersList: [parent, protectedChild, removedChild] });

  await safeStore.trash({ sessionId: 'sub1', workspaceId: 'w1', title: 'keep me' });
  const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });

  // Previous attempt: reservation persisted, one descendant already removed,
  // then the host died before completing (simulated by a fresh token below).
  const firstToken = host.preparePurge({ entryId: trashed.entryId, revision: trashed.revision }).token;
  const reservation = await trashStore.beginPurge({ token: firstToken });
  assert.equal(reservation.state, 'purging');
  rmSync(artifact('sub2'), { force: true });

  // Retry hits the Safe preflight before removing anything new...
  const retryToken = host.preparePurge({ entryId: reservation.entryId, revision: reservation.revision }).token;
  await assert.rejects(host.confirmPurge({ token: retryToken }), (e) => e.code === 'archive/in-safe');

  // ...but the entry must remain reserved: the earlier attempt may already
  // have removed bytes, so releasing it to restore would resurrect a
  // half-deleted session.
  const entry = trashStore.list().find((e) => e.sessionId === 'p1');
  assert.equal(entry.state, 'purging', 'resumed purge stays reserved after a preflight refusal');
  await assert.rejects(host.restore({ entryId: entry.entryId, revision: entry.revision }), (e) => e.code === 'archive/purging');
  assert.ok(existsSync(artifact('p1')), 'parent artifact untouched by the refused retry');
  assert.ok(existsSync(artifact('sub1')), 'protected descendant untouched');
});

test('ROUND2 schema: purging reservations are written as TRASH_FORMAT 2 (downgrade stays read-only)', async (t) => {
  const dir = makeTempDir(t);
  const file = join(dir, 'trash.json');
  const store = new TrashStore({ filePath: file, onWarn() {} });
  const entry = await store.trash({ sessionId: 's1', workspaceId: 'w1', title: 'T' });
  const { token } = store.preparePurge({ entryId: entry.entryId, revision: entry.revision });
  await store.beginPurge({ token });

  const written = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(TRASH_FORMAT, 2);
  assert.equal(written.version, 2, 'builds without the purging state see a newer format and refuse writes');
  assert.equal(written.entries.find((e) => e.sessionId === 's1').state, 'purging');

  // A version-1 file that already carries a purging entry still loads and
  // can be completed; the next write upgrades it to format 2.
  const legacyFile = join(dir, 'legacy-trash.json');
  writeFileSync(legacyFile, JSON.stringify({ version: 1, entries: [{ entryId: 'e1', sessionId: 's9', workspaceId: 'w1', title: 'x', state: 'purging', trashedAt: 1, purgingAt: 2, revision: 3 }] }));
  const reopened = new TrashStore({ filePath: legacyFile, onWarn() {} });
  assert.equal(reopened.list().find((e) => e.sessionId === 's9')?.state, 'purging');
  const purged = await reopened.completePurge({ entryId: 'e1', revision: 3 });
  assert.equal(purged.state, 'purged');
  assert.equal(JSON.parse(readFileSync(legacyFile, 'utf8')).version, 2);
});
