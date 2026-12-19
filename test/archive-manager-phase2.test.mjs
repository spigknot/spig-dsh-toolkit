import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TrashStore } from '../src/core/trash-registry.js';
import { FavoritesStore } from '../src/components/archive-manager/favorites.js';
import { createArchiveManagerHost } from '../src/components/archive-manager/runtime.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'spig-am-p2-'));
}

function encodeSeg(s) {
  return s.replace(/[^A-Za-z0-9._-]/g, (c) => `~${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

function sessionArtifactPath(root, header) {
  const readable = encodeSeg(header.cwd.replace(/[\\/:]+/g, '-')).replace(/^-+/, '') || 'root';
  const proj = `--${readable.slice(0, 251)}--`;
  return join(root, proj, encodeSeg(header.id), 'session.jsonl');
}

function makePersistence(root, headersMap, eventsMap = new Map()) {
  return {
    name: 'session-persistence-jsonl',
    root,
    locate(header) {
      if (!header?.id || !header?.cwd) return undefined;
      return { kind: 'jsonl', path: sessionArtifactPath(root, header) };
    },
    async list() {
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
    async open(id) {
      const h = headersMap.get(id);
      if (!h) throw new Error(`session "${id}" not found`);
      return {
        header: h,
        inheritedEventCount: 0,
        async read() { return { events: eventsMap.get(id) ?? [] }; },
        async close() {},
      };
    },
  };
}

test('physical confirmPurge deletes session + subagent descendants but preserves user forks', async () => {
  const dir = makeTempDir();
  try {
    const root = join(dir, 'sessions');
    const cwd = 'D:\\Projetos\\alpha';
    const parent = { id: 'p1', cwd, createdAt: 100, version: 1 };
    const subagent = { id: 'sub1', cwd, createdAt: 101, version: 1, origin: 'subagent', parentSession: 'p1' };
    const userFork = { id: 'fork1', cwd, createdAt: 102, version: 1, origin: 'user', parentSession: 'p1' };
    const headers = new Map([[parent.id, parent], [subagent.id, subagent], [userFork.id, userFork]]);
    for (const h of headers.values()) {
      const file = sessionArtifactPath(root, h);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify(h) + '\n', 'utf8');
    }
    const persistence = makePersistence(root, headers);
    const state = { workspaceIds: ['w1'], archivedSessionIds: ['p1'] };
    const wsRecord = { id: 'w1', title: 'Alpha', path: cwd, sessionIds: ['p1', 'fork1'] };
    const removedEvents = [];
    const deletedCacheIds = [];
    const workspaceRegistry = {
      get archivedSessionIds() { return [...state.archivedSessionIds]; },
      list: () => [wsRecord],
      get: (id) => (id === 'w1' ? wsRecord : undefined),
      requireState: () => state,
      async setState(next) { state.archivedSessionIds = next.archivedSessionIds; },
      requireTable: () => ({
        get: (id) => (id === 'w1' ? wsRecord : undefined),
        async update(_id, fn) { Object.assign(wsRecord, fn(wsRecord)); return wsRecord; },
      }),
      headers: new Map(headers),
      sessionPaths: new Map([['p1', cwd]]),
      invalidSessionPaths: new Set(),
    };
    const favoritesStore = new FavoritesStore({ filePath: join(dir, 'fav.json') });
    await favoritesStore.set('p1', true);
    const host = createArchiveManagerHost({
      workspaceRegistry,
      sessionQuery: {
        async filterSessions() { return []; },
        async readTitleSnapshots() { return []; },
        async observeSession() { return { events: [], [Symbol.dispose]() {} }; },
      },
      buildSessionEventRecords: () => [],
      trashStore: new TrashStore({ filePath: join(dir, 'trash.json') }),
      safeStore: new TrashStore({ kind: 'safe', filePath: join(dir, 'safe.json') }),
      favoritesStore,
      sessionPersistence: persistence,
      sessionProjectionCache: { requireTable: () => ({ async delete(id) { deletedCacheIds.push(id); } }) },
      emitRemoved: (id) => removedEvents.push(id),
    });

    assert.equal(host.capabilities().physicalDeleteSupported, true);
    const trashed = await host.trash({ sessionId: 'p1', workspaceId: 'w1' });
    const prep = host.preparePurge({ entryId: trashed.entryId, revision: trashed.revision });
    const res = await host.confirmPurge({ token: prep.token });
    assert.equal(res.physicallyDeleted, true);
    assert.equal(existsSync(sessionArtifactPath(root, parent)), false);
    assert.equal(existsSync(sessionArtifactPath(root, subagent)), false);
    assert.equal(existsSync(sessionArtifactPath(root, userFork)), true, 'user fork must never be cascade-deleted');
    assert.equal(state.archivedSessionIds.includes('p1'), false);
    assert.equal(wsRecord.sessionIds.includes('p1'), false);
    assert.equal(favoritesStore.has('p1'), false);
    assert.ok(deletedCacheIds.includes('p1') && deletedCacheIds.includes('sub1'));
    assert.ok(removedEvents.includes('p1'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('maintenance sends only true orphan subagents to Trash without permanently deleting sessions', async () => {
  const dir = makeTempDir();
  try {
    const root = join(dir, 'sessions');
    const cwd = 'D:\\Projetos\\beta';
    const liveParent = { id: 'p-alive', cwd, createdAt: 100, version: 1 };
    const childAlive = { id: 'sub-alive', cwd, createdAt: 101, version: 1, origin: 'subagent', parentSession: 'p-alive' };
    const orphanSub = { id: 'sub-orphan', cwd, createdAt: 102, version: 1, origin: 'subagent', parentSession: 'p-gone' };
    const orphanFork = { id: 'fork-orphan', cwd, createdAt: 103, version: 1, origin: 'user', parentSession: 'p-gone' };
    const headers = new Map([liveParent, childAlive, orphanSub, orphanFork].map((h) => [h.id, h]));
    for (const h of headers.values()) {
      const file = sessionArtifactPath(root, h);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify(h) + '\n'.repeat(10), 'utf8');
    }
    const persistence = makePersistence(root, headers);
    const host = createArchiveManagerHost({
      workspaceRegistry: { archivedSessionIds: [], list: () => [], async archiveSession(id) { this.archivedSessionIds.push(id); } },
      sessionQuery: { async filterSessions() { return []; }, async observeSession() { return { events: [], [Symbol.dispose]() {} }; } },
      buildSessionEventRecords: () => [],
      trashStore: new TrashStore({ filePath: join(dir, 'trash.json') }),
      safeStore: new TrashStore({ kind: 'safe', filePath: join(dir, 'safe.json') }),
      sessionPersistence: persistence,
    });

    const diag = await host.diagnoseOrphans();
    assert.equal(diag.count, 1);
    assert.equal(diag.items[0].sessionId, 'sub-orphan');
    assert.ok(diag.totalSizeBytes > 0);

    const cleaned = await host.cleanOrphans({ sessionIds: ['sub-orphan', 'sub-alive'] });
    assert.deepEqual(cleaned.cleanedSessionIds, ['sub-orphan']);
    assert.deepEqual(cleaned.skippedSessionIds, ['sub-alive']);
    assert.equal(existsSync(sessionArtifactPath(root, orphanSub)), true);
    assert.deepEqual(host.listTrash().items.map(e => e.sessionId), ['sub-orphan']);
    assert.equal((await host.diagnoseOrphans()).count, 0, 'already in Trash');
    assert.equal(existsSync(sessionArtifactPath(root, childAlive)), true);
    assert.equal(existsSync(sessionArtifactPath(root, orphanFork)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('diagnoseCaches and rebuildCaches rebuild missing projection snapshots read-only', async () => {
  const dir = makeTempDir();
  try {
    const root = join(dir, 'sessions');
    const cwd = 'D:\\Projetos\\gamma';
    const h1 = { id: 's-cached', cwd, createdAt: 100, version: 1 };
    const h2 = { id: 's-missing', cwd, createdAt: 200, version: 1 };
    const headers = new Map([[h1.id, h1], [h2.id, h2]]);
    for (const h of headers.values()) {
      const file = sessionArtifactPath(root, h);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify(h) + '\n', 'utf8');
    }
    const cacheMap = new Map([['s-cached', { asOfSeq: 1, values: {} }]]);
    const persistence = makePersistence(root, headers, new Map([['s-missing', [{ seq: 0, type: 'user/message' }]]]));
    const sessionProjectionCache = {
      cachedSnapshot: (meta) => cacheMap.get(meta.id),
      coldSnapshot: (meta, _inh, events) => {
        const snap = { asOfSeq: events.length, values: { rebuilt: true } };
        cacheMap.set(meta.id, snap);
        return snap;
      },
    };
    const host = createArchiveManagerHost({
      workspaceRegistry: { archivedSessionIds: [], list: () => [] },
      sessionQuery: { async filterSessions() { return []; }, async observeSession() { return { events: [], [Symbol.dispose]() {} }; } },
      buildSessionEventRecords: () => [],
      trashStore: new TrashStore({ filePath: join(dir, 'trash.json') }),
      safeStore: new TrashStore({ kind: 'safe', filePath: join(dir, 'safe.json') }),
      sessionPersistence: persistence,
      sessionProjectionCache,
    });

    const diag = await host.diagnoseCaches();
    assert.equal(diag.count, 1);
    assert.equal(diag.items[0].sessionId, 's-missing');

    const rebuilt = await host.rebuildCaches({ items: diag.items });
    assert.deepEqual(rebuilt.rebuiltSessionIds, ['s-missing']);
    assert.equal(rebuilt.failures.length, 0);
    assert.equal((await host.diagnoseCaches()).count, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
