import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TrashStore } from '../src/core/trash-registry.js';
import { FavoritesStore } from '../src/components/archive-manager/favorites.js';
import { ArchiveSettingsStore } from '../src/components/archive-manager/settings.js';
import { buildPreview, extractConversationMessages } from '../src/components/archive-manager/preview.js';
import { isIdleCandidate, matchesDateRange, validDateRange } from '../src/components/archive-manager/idle.js';
import { openAuthorizedWorkspaceFolder, resolveAuthorizedWorkspacePath } from '../src/components/archive-manager/explorer.js';
import { createArchiveManagerHost } from '../src/components/archive-manager/runtime.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'spig-am-p1-'));
}

function makeWorkspaceRegistry({ workspaces, archived = [] }) {
  const archivedList = [...archived];
  return {
    get archivedSessionIds() { return [...archivedList]; },
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    async archiveSession(id) { if (!archivedList.includes(id)) archivedList.push(id); },
    async unarchiveSession(id) {
      const idx = archivedList.indexOf(id);
      if (idx >= 0) archivedList.splice(idx, 1);
    },
  };
}

test('FavoritesStore persists, deduplicates, and removes favorites', async () => {
  const dir = makeTempDir();
  try {
    const filePath = join(dir, 'archive-favorites.json');
    const store = new FavoritesStore({ filePath });
    assert.deepEqual(store.list(), []);
    await store.set('s1', true);
    await store.set('s2', true);
    await store.set('s1', true);
    assert.deepEqual(store.list(), ['s1', 's2']);
    const reloaded = new FavoritesStore({ filePath });
    assert.equal(reloaded.has('s1'), true);
    assert.equal(reloaded.has('s2'), true);
    await reloaded.set('s1', false);
    assert.deepEqual(reloaded.list(), ['s2']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ArchiveSettingsStore defaults sidebarEntry to false and persists updates', async () => {
  const dir = makeTempDir();
  try {
    const filePath = join(dir, 'archive-settings.json');
    const store = new ArchiveSettingsStore({ filePath });
    assert.deepEqual(store.get(), { sidebarEntry: false });
    await store.update({ sidebarEntry: true });
    assert.deepEqual(store.get(), { sidebarEntry: true });
    const reloaded = new ArchiveSettingsStore({ filePath });
    assert.deepEqual(reloaded.get(), { sidebarEntry: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview extracts only user/assistant messages and centers window on search term', () => {
  const events = [];
  for (let i = 0; i < 12; i += 1) {
    events.push({
      seq: i,
      type: i % 2 === 0 ? 'user/message' : 'assistant/message',
      data: i % 2 === 0
        ? { source: { kind: 'user' }, content: i === 4 ? 'Needle keyword here' : `User msg ${i}` }
        : { message: { content: `Assistant reply ${i}` } },
    });
  }
  events.push({ seq: 12, type: 'tool/result', data: { content: 'secret tool output' } });
  events.push({ seq: 13, type: 'user/message', data: { source: { kind: 'system' }, content: 'injected' } });

  const msgs = extractConversationMessages('s1', events);
  assert.equal(msgs.length, 12);
  assert.ok(!msgs.some((m) => m.text.includes('secret tool output')));
  assert.ok(!msgs.some((m) => m.text.includes('injected')));

  const latest = buildPreview(msgs, '');
  assert.equal(latest.messages.length, 8);
  assert.equal(latest.hasEarlier, true);
  assert.equal(latest.hasLater, false);
  assert.equal(latest.messages[0].seq, 4);

  const matched = buildPreview(msgs, 'needle');
  assert.equal(matched.messages.length, 8);
  assert.equal(matched.messages[0].seq, 2);
  assert.equal(matched.hasEarlier, true);
  assert.equal(matched.hasLater, true);
});

test('idle cleanup protects favorites, running, pendingInteraction, and current mainView session', () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);
  const old = now - 20 * 86_400_000;
  const recent = now - 2 * 86_400_000;
  const favorites = new Set(['fav']);

  assert.equal(isIdleCandidate({ sessionId: 'ok', updatedAt: old }, { days: 10, now, favorites }), true);
  assert.equal(isIdleCandidate({ sessionId: 'recent', updatedAt: recent }, { days: 10, now, favorites }), false);
  assert.equal(isIdleCandidate({ sessionId: 'fav', updatedAt: old }, { days: 10, now, favorites }), false);
  assert.equal(isIdleCandidate({ sessionId: 'curr', updatedAt: old }, { days: 10, now, favorites, currentId: 'curr' }), false);
  assert.equal(isIdleCandidate({ sessionId: 'mv', updatedAt: old, retainedBy: { mainView: 1 } }, { days: 10, now, favorites }), false);
  assert.equal(isIdleCandidate({ sessionId: 'run', updatedAt: old, running: true }, { days: 10, now, favorites }), false);
  assert.equal(isIdleCandidate({ sessionId: 'sub', updatedAt: old, runningSubagentCount: 1 }, { days: 10, now, favorites }), false);
  assert.equal(isIdleCandidate({ sessionId: 'pend', updatedAt: old, pendingInteraction: {} }, { days: 10, now, favorites }), false);
});

test('date range validation and local day boundary matching', () => {
  assert.equal(validDateRange('2026-12-01', '2026-12-06'), true);
  assert.equal(validDateRange('2026-12-06', '2026-12-01'), false);
  assert.equal(validDateRange('2026-02-30', ''), false);
  const mid = new Date(2026, 11, 5, 15, 0, 0).getTime();
  assert.equal(matchesDateRange(mid, '2026-12-05', '2026-12-05'), true);
  assert.equal(matchesDateRange(mid, '2026-12-06', ''), false);
});

test('openAuthorizedWorkspaceFolder enforces registered workspace allowlist', async () => {
  const workspaces = [{ id: 'w1', title: 'Alpha', path: 'D:\\Projetos\\alpha' }];
  assert.equal(resolveAuthorizedWorkspacePath('w1', workspaces), 'D:\\Projetos\\alpha');
  assert.equal(resolveAuthorizedWorkspacePath('unknown', workspaces), undefined);
  let revealed = null;
  const res = await openAuthorizedWorkspaceFolder({
    workspaceId: 'w1',
    workspaceRegistry: { list: () => workspaces },
    reveal: async (p) => { revealed = p; return { opened: true, via: 'spawn' }; },
  });
  assert.equal(revealed, 'D:\\Projetos\\alpha');
  assert.equal(res.opened, true);
  await assert.rejects(() => openAuthorizedWorkspaceFolder({
    workspaceId: 'nope',
    workspaceRegistry: { list: () => workspaces },
  }), /not registered/i);
});

test('host supports listUnarchived, archive, idleCandidates, favorites filter, and preview', async () => {
  const dir = makeTempDir();
  try {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    const old = now - 30 * 86_400_000;
    const fresh = now - 1 * 86_400_000;
    const workspaces = [{ id: 'w1', title: 'Alpha', path: 'D:\\Projetos\\alpha', sessionIds: ['s1', 's2', 's3', 's4'] }];
    const workspaceRegistry = makeWorkspaceRegistry({ workspaces, archived: ['s4'] });
    const meta = {
      s1: { header: { id: 's1', createdAt: old }, live: false, persisted: true },
      s2: { header: { id: 's2', createdAt: old }, live: false, persisted: true },
      s3: { header: { id: 's3', createdAt: fresh }, live: true, persisted: true },
      s4: { header: { id: 's4', createdAt: old }, live: false, persisted: true },
    };
    const sessionQuery = {
      async filterSessions([{ values }]) { return values.map((id) => meta[id]).filter(Boolean); },
      async readTitleSnapshots(ids) {
        return ids.map((id) => ({ status: 'fulfilled', sessionId: id, value: { title: { title: `Title ${id}`, updatedAt: meta[id].header.createdAt } } }));
      },
      async observeSession(id) {
        return {
          events: [
            { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: `Hello from ${id}` } },
            { seq: 1, type: 'assistant/message', data: { message: { content: 'Reply' } } },
          ],
          [Symbol.dispose]() {},
        };
      },
    };
    const host = createArchiveManagerHost({
      workspaceRegistry,
      sessionQuery,
      buildSessionEventRecords: (_id, events) => events.map((e) => ({ seq: e.seq, type: e.type, surface: 'current' })),
      trashStore: new TrashStore({ filePath: join(dir, 'trash.json') }),
      safeStore: new TrashStore({ kind: 'safe', filePath: join(dir, 'safe.json') }),
      favoritesStore: new FavoritesStore({ filePath: join(dir, 'fav.json') }),
      settingsStore: new ArchiveSettingsStore({ filePath: join(dir, 'settings.json') }),
      sessionsService: { get: (id) => (id === 's3' ? { running: true } : undefined) },
      now: () => now,
    });

    await host.setFavorite({ sessionId: 's2', favorite: true });
    const unarchived = await host.listUnarchived({ workspaceId: 'w1' });
    assert.equal(unarchived.items.length, 3);
    const favOnly = await host.listUnarchived({ workspaceId: 'w1', favoritesOnly: true });
    assert.deepEqual(favOnly.items.map((i) => i.sessionId), ['s2']);

    const idle = await host.idleCandidates({ workspaceId: 'w1', days: 10 });
    // s1 is old and unprotected; s2 is favorited; s3 is recent & running; s4 is already archived.
    assert.deepEqual(idle.items.map((i) => i.sessionId), ['s1']);

    await host.archive({ sessionId: 's1' });
    assert.equal((await host.listArchived({ workspaceId: 'w1' })).items.length, 2);

    const prev = await host.previewSession({ sessionId: 's4', term: 'Hello' });
    assert.equal(prev.sessionId, 's4');
    assert.equal(prev.messages.length, 2);
    assert.equal(prev.messages[0].text, 'Hello from s4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createArchivePreview passes AbortSignal inside options to sessionQuery.observeSession', async () => {
  const { createArchivePreview } = await import('../src/components/archive-manager/preview.js');
  const observedCalls = [];
  const controller = new AbortController();
  const preview = createArchivePreview({
    sessionQuery: {
      async observeSession(...args) {
        observedCalls.push(args);
        return {
          events: [{ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hi' }] } }],
          [Symbol.dispose]() {},
        };
      },
    },
  });
  const res = await preview.previewSession({ sessionId: 's1' }, controller.signal);
  assert.equal(res.messages.length, 1);
  assert.equal(observedCalls.length, 1);
  assert.equal(observedCalls[0].length, 2, 'observeSession must be called with (sessionId, options)');
  assert.equal(observedCalls[0][1]?.projectionMode, 'none');
  assert.equal(observedCalls[0][1]?.signal, controller.signal);
});
