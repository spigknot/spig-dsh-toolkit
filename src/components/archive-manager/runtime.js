import { dirname, join } from 'node:path';
import { TrashError, TrashStore, defaultSafePath, defaultTrashPath } from '../../core/trash-registry.js';
import { ALL_PROJECTS_ID, createArchiveCatalog } from './catalog.js';
import { createArchiveSearch } from './search.js';
import { createArchivePreview } from './preview.js';
import { FavoritesStore, defaultFavoritesPath } from './favorites.js';
import { ArchiveSettingsStore, defaultArchiveSettingsPath } from './settings.js';
import { IDLE_MAX_DAYS, IDLE_MIN_DAYS, filterIdleCandidates } from './idle.js';
import { openAuthorizedWorkspaceFolder } from './explorer.js';
import { createPhysicalDeleter } from './physical-delete.js';
import { createOrphanManager } from './orphans.js';
import { createCacheRebuilder } from './cache-rebuild.js';
import { installSessionLifecycle } from './session-lifecycle.js';
import { moveSessionToWorkspace } from './session-move.js';
import { registerArchiveManagerRpc } from './rpc.js';

const safeUnavailable = () => Promise.reject(new TrashError('archive/unavailable', 'The Safe is not available in this host.'));
const UNAVAILABLE_SAFE = Object.freeze({
  newer: false, corrupt: true,
  list: () => [], hiddenIds: () => new Set(),
  trash: safeUnavailable, restore: safeUnavailable,
});

function createMemoryFavoritesStore() {
  const ids = new Set();
  return {
    newer: false,
    corrupt: false,
    list: () => [...ids],
    idSet: () => new Set(ids),
    has: (id) => ids.has(id),
    async set(id, fav) { if (fav) ids.add(id); else ids.delete(id); return { favoriteSessionIds: [...ids] }; },
    async remove(id) { ids.delete(id); return { favoriteSessionIds: [...ids] }; },
  };
}

function createMemorySettingsStore() {
  let state = { sidebarEntry: false };
  return {
    newer: false,
    corrupt: false,
    get: () => ({ ...state }),
    async update(patch) {
      if ('sidebarEntry' in patch) state = { ...state, sidebarEntry: Boolean(patch.sidebarEntry) };
      return { ...state };
    },
  };
}

export function createArchiveManagerHost({
  workspaceRegistry,
  sessionQuery,
  buildSessionEventRecords,
  trashStore,
  safeStore = UNAVAILABLE_SAFE,
  favoritesStore = createMemoryFavoritesStore(),
  settingsStore = createMemorySettingsStore(),
  sessionPersistence = null,
  sessionProjectionCache = null,
  sessionsService = null,
  agentsService = null,
  sessionController = null,
  workingDirectory = null,
  spillStore = null,
  emitRemoved = null,
  logger = null,
  revealDirectory,
  lifetimeSignal,
  timeBudgetMs,
  maxSessionsPerCall,
  now = () => Date.now(),
} = {}) {
  const hiddenIds = () => new Set([...trashStore.hiddenIds(), ...safeStore.hiddenIds()]);
  const favoriteIds = () => favoritesStore.idSet();

  const catalog = createArchiveCatalog({
    workspaceRegistry,
    sessionQuery,
    hiddenSessionIds: hiddenIds,
    favoriteSessionIds: favoriteIds,
    sessionsService,
  });
  const search = createArchiveSearch({
    catalog,
    sessionQuery,
    buildSessionEventRecords,
    timeBudgetMs,
    maxSessionsPerCall,
    lifetimeSignal,
  });
  const preview = typeof sessionQuery?.observeSession === 'function'
    ? createArchivePreview({ sessionQuery, buildSessionEventRecords, lifetimeSignal })
    : null;
  const physicalDeleter = createPhysicalDeleter({
    workspaceRegistry,
    sessionPersistence,
    sessionProjectionCache,
    sessionsService,
    spillStore,
    favoritesStore,
    emitRemoved,
    logger,
  });
  const orphanManager = createOrphanManager({
    sessionPersistence,
    sessionsService,
    physicalDeleter,
  });
  const cacheRebuilder = createCacheRebuilder({
    sessionPersistence,
    sessionProjectionCache,
  });

  let diskQueue = Promise.resolve();
  function enqueueDiskOp(fn) {
    const next = diskQueue.then(fn, fn);
    diskQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  function capabilities() {
    return {
      mode: physicalDeleter.supported ? 'physical-delete' : 'simulated-trash',
      canListArchived: true,
      canListUnarchived: true,
      canSearchArchived: true,
      canPreview: Boolean(preview),
      canArchive: typeof workspaceRegistry.archiveSession === 'function',
      canUnarchive: typeof workspaceRegistry.unarchiveSession === 'function',
      canTrash: !trashStore.newer && !trashStore.corrupt,
      canRestore: !trashStore.newer && !trashStore.corrupt,
      canPurge: !trashStore.newer && !trashStore.corrupt,
      canSafe: !safeStore.newer && !safeStore.corrupt,
      canFavorites: !favoritesStore.newer && !favoritesStore.corrupt,
      canSettings: !settingsStore.newer && !settingsStore.corrupt,
      canOpenExplorer: true,
      physicalDeleteSupported: physicalDeleter.supported,
      canCleanOrphans: orphanManager.supported,
      canRebuildCache: cacheRebuilder.supported,
      canMoveSession: Boolean(sessionPersistence && typeof sessionPersistence.locate === 'function'),
    };
  }

  function projectTitles() {
    return new Map((workspaceRegistry.list() ?? []).map((w) => [w.id, w.title || w.path || w.id]));
  }

  async function assertArchivedIn(sessionId, workspaceId, target) {
    if (!catalog.isArchived(sessionId)) {
      throw new TrashError('archive/not-archived', `Only archived sessions can be moved to the ${target}.`);
    }
    const owner = catalog.workspaceOfSession(sessionId);
    if (owner.id !== workspaceId) {
      throw new TrashError('archive/wrong-project', 'This session does not belong to the selected project.');
    }
  }

  function projects() {
    return { projects: catalog.listProjects() };
  }

  function listArchived(payload, signal) {
    return catalog.listArchived(payload, signal);
  }

  function listUnarchived(payload, signal) {
    return catalog.listUnarchived(payload, signal);
  }

  function searchArchived(payload, signal) {
    return search.searchArchived(payload, signal);
  }

  async function previewSession(payload, signal) {
    if (!preview) {
      throw new TrashError('archive/unavailable', 'Session preview is not available in this host.');
    }
    return preview.previewSession(payload, signal);
  }

  async function archive({ sessionId }) {
    if (typeof workspaceRegistry.archiveSession !== 'function') {
      throw new TrashError('archive/unavailable', 'Archiving is not available in this host.');
    }
    if (catalog.isArchived(sessionId)) {
      return { sessionId, archived: true, alreadyArchived: true };
    }
    await workspaceRegistry.archiveSession(sessionId);
    return { sessionId, archived: true };
  }

  async function idleCandidates({ workspaceId = ALL_PROJECTS_ID, days, currentSessionId } = {}, signal) {
    if (!Number.isInteger(days) || days < IDLE_MIN_DAYS || days > IDLE_MAX_DAYS) {
      throw new TrashError('archive/bad-request', `days must be an integer between ${IDLE_MIN_DAYS} and ${IDLE_MAX_DAYS}.`);
    }
    const res = await catalog.listUnarchived({ workspaceId, limit: 200, sort: 'updatedAsc' }, signal);
    const all = [...(res.items ?? [])];
    let cursor = res.nextCursor;
    while (cursor) {
      const page = await catalog.listUnarchived({ workspaceId, limit: 200, sort: 'updatedAsc', cursor }, signal);
      all.push(...(page.items ?? []));
      cursor = page.nextCursor;
    }
    const candidates = filterIdleCandidates(all, {
      days,
      now: now(),
      favorites: favoriteIds(),
      currentId: currentSessionId,
      protectedIds: hiddenIds(),
    });
    return {
      days,
      workspaceId,
      totalScanned: all.length,
      items: candidates,
    };
  }

  function listFavorites() {
    return { favoriteSessionIds: favoritesStore.list() };
  }

  function setFavorite({ sessionId, favorite }) {
    return favoritesStore.set(sessionId, favorite);
  }

  function getSettings() {
    return { settings: settingsStore.get() };
  }

  async function updateSettings(patch) {
    const settings = await settingsStore.update(patch);
    return { settings };
  }

  function openWorkspaceFolder({ workspaceId }) {
    return openAuthorizedWorkspaceFolder({
      workspaceId,
      workspaceRegistry,
      ...(revealDirectory ? { reveal: revealDirectory } : {}),
    });
  }

  function listTrash() {
    const workspaces = projectTitles();
    const items = trashStore.list()
      .filter((e) => e.state === 'trash')
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0))
      .map((e) => ({
        entryId: e.entryId,
        sessionId: e.sessionId,
        workspaceId: e.workspaceId,
        projectTitle: e.workspaceId ? (workspaces.get(e.workspaceId) ?? '') : '',
        title: e.title,
        trashedAt: e.trashedAt,
        revision: e.revision,
      }));
    return { items };
  }

  async function trash({ sessionId, workspaceId }, signal) {
    if (safeStore.hiddenIds().has(sessionId)) {
      throw new TrashError('archive/in-safe', 'Sessions in the Safe cannot be moved to the trash.');
    }
    await assertArchivedIn(sessionId, workspaceId, 'trash');
    const titles = await catalog.readTitles([sessionId], signal);
    const title = titles.get(sessionId)?.title ?? '';
    return trashStore.trash({ sessionId, workspaceId, title });
  }

  async function trashAll({ workspaceId }, signal) {
    const ids = catalog.archivedIdsForProject(workspaceId);
    if (ids === null) {
      throw new TrashError('archive/not-found', `Project "${workspaceId}" was not found.`);
    }
    if (ids.length === 0) return { count: 0, entries: [] };
    const titles = await catalog.readTitles(ids, signal);
    const batch = ids.map((sessionId) => ({
      sessionId,
      workspaceId: workspaceId === ALL_PROJECTS_ID ? catalog.workspaceOfSession(sessionId).id : workspaceId,
      title: titles.get(sessionId)?.title ?? '',
    }));
    const entries = await trashStore.trashMany(batch);
    return { count: entries.length, entries };
  }

  function restore({ entryId, revision }) {
    return trashStore.restore({ entryId, revision });
  }

  function preparePurge({ entryId, revision }) {
    const prep = trashStore.preparePurge({ entryId, revision });
    const ws = prep.workspaceId ? workspaceRegistry.get?.(prep.workspaceId) : undefined;
    return { ...prep, projectTitle: ws?.title || ws?.path || '', physicalDeleteSupported: physicalDeleter.supported };
  }

  async function confirmPurge({ token }) {
    if (!physicalDeleter.supported) {
      const purged = await trashStore.confirmPurge({ token });
      return { ...purged, physicallyDeleted: false };
    }
    return enqueueDiskOp(async () => {
      const { entry } = trashStore.peekPurgeToken(token);
      if (safeStore.hiddenIds().has(entry.sessionId)) {
        throw new TrashError('archive/in-safe', 'Sessions in the Safe cannot be deleted.');
      }
      await physicalDeleter.deleteSession(entry.sessionId);
      const purged = await trashStore.confirmPurge({ token });
      return { ...purged, physicallyDeleted: true };
    });
  }

  function diagnoseOrphans() {
    return orphanManager.diagnoseOrphans();
  }

  function cleanOrphans(payload) {
    return enqueueDiskOp(() => orphanManager.cleanOrphans(payload));
  }

  function diagnoseCaches() {
    return cacheRebuilder.diagnoseCaches();
  }

  function rebuildCaches(payload) {
    return enqueueDiskOp(() => cacheRebuilder.rebuildCaches(payload));
  }

  function moveSession({ sessionId, targetWorkspaceId }) {
    if (trashStore.hiddenIds().has(sessionId) || safeStore.hiddenIds().has(sessionId)) {
      return Promise.reject(new TrashError('archive/bad-request', 'Restore the session from Trash or Safe before moving it to another workspace.'));
    }
    return enqueueDiskOp(() => moveSessionToWorkspace({
      workspaceRegistry,
      sessionPersistence,
      sessionProjectionCache,
      sessions: sessionsService,
      agents: agentsService,
      sessionController,
      workingDirectory,
      logger,
    }, sessionId, targetWorkspaceId));
  }

  async function unarchive({ sessionId }) {
    if (trashStore.hiddenIds().has(sessionId)) {
      throw new TrashError('archive/in-trash', 'Restore the session from the trash before unarchiving.');
    }
    if (safeStore.hiddenIds().has(sessionId)) {
      throw new TrashError('archive/in-safe', 'Use Unarchive inside the Safe for this session.');
    }
    if (typeof workspaceRegistry.unarchiveSession !== 'function') {
      throw new TrashError('archive/unavailable', 'Unarchiving is not available in this host.');
    }
    await workspaceRegistry.unarchiveSession(sessionId);
    return { sessionId, unarchived: true };
  }

  function listSafe() {
    const workspaces = projectTitles();
    const items = safeStore.list()
      .filter((e) => e.state === 'safe')
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0))
      .map((e) => ({
        entryId: e.entryId,
        sessionId: e.sessionId,
        workspaceId: e.workspaceId,
        projectTitle: e.workspaceId ? (workspaces.get(e.workspaceId) ?? '') : '',
        title: e.title,
        savedAt: e.trashedAt,
        revision: e.revision,
      }));
    return { items };
  }

  async function moveToSafe({ sessionId, workspaceId }, signal) {
    if (trashStore.hiddenIds().has(sessionId)) {
      throw new TrashError('archive/in-trash', 'Restore the session from the trash before moving it to the Safe.');
    }
    await assertArchivedIn(sessionId, workspaceId, 'Safe');
    const titles = await catalog.readTitles([sessionId], signal);
    const title = titles.get(sessionId)?.title ?? '';
    return safeStore.trash({ sessionId, workspaceId, title });
  }

  function safeToArchive({ entryId, revision }) {
    return safeStore.restore({ entryId, revision });
  }

  async function safeUnarchive({ entryId, revision }) {
    const entry = safeStore.list().find((e) => e.entryId === entryId);
    if (!entry || entry.state !== 'safe') throw new TrashError('archive/not-found', 'This Safe entry no longer exists.');
    if (entry.revision !== revision) throw new TrashError('archive/stale', 'This entry changed; reload the list.');
    if (typeof workspaceRegistry.unarchiveSession !== 'function') {
      throw new TrashError('archive/unavailable', 'Unarchiving is not available in this host.');
    }
    await workspaceRegistry.unarchiveSession(entry.sessionId);
    await safeStore.restore({ entryId, revision });
    return { sessionId: entry.sessionId, unarchived: true };
  }

  return {
    capabilities,
    projects,
    listArchived,
    listUnarchived,
    searchArchived,
    previewSession,
    archive,
    idleCandidates,
    listFavorites,
    setFavorite,
    getSettings,
    updateSettings,
    openWorkspaceFolder,
    diagnoseOrphans,
    cleanOrphans,
    diagnoseCaches,
    rebuildCaches,
    moveSession,
    listTrash,
    trash,
    trashAll,
    restore,
    preparePurge,
    confirmPurge,
    unarchive,
    listSafe,
    moveToSafe,
    safeToArchive,
    safeUnarchive,
  };
}

export async function installArchiveManager(ctx, overrides = {}) {
  const workspaceRegistry = overrides.workspaceRegistry ?? ctx.get('workspaceRegistry');
  const sessionQuery = overrides.sessionQuery ?? ctx.get('sessionQuery');
  const connection = overrides.connection ?? ctx.get('connection');
  if (!workspaceRegistry) throw new Error('archive-manager requires the native workspaceRegistry service');
  if (!sessionQuery) throw new Error('archive-manager requires the native sessionQuery service');
  if (!connection) throw new Error('archive-manager requires the connection service');
  const queryLib = overrides.queryLib ?? await ctx.loader.import('@deepseek-ai/dsh-session-query');
  const trashPath = overrides.trashPath ?? defaultTrashPath(overrides.dshHomePath);
  const storeDir = overrides.trashPath ? dirname(overrides.trashPath) : null;
  const trashStore = overrides.trashStore ?? new TrashStore({
    filePath: trashPath,
    onWarn: (m) => ctx.logger?.warn?.(m),
  });
  const safeStore = overrides.safeStore ?? new TrashStore({
    kind: 'safe',
    filePath: overrides.safePath ?? (storeDir ? join(storeDir, 'archive-safe.json') : defaultSafePath(overrides.dshHomePath)),
    onWarn: (m) => ctx.logger?.warn?.(m),
  });
  const favoritesStore = overrides.favoritesStore ?? new FavoritesStore({
    filePath: overrides.favoritesPath ?? (storeDir ? join(storeDir, 'archive-favorites.json') : defaultFavoritesPath(overrides.dshHomePath)),
    onWarn: (m) => ctx.logger?.warn?.(m),
  });
  const settingsStore = overrides.settingsStore ?? new ArchiveSettingsStore({
    filePath: overrides.settingsPath ?? (storeDir ? join(storeDir, 'archive-settings.json') : defaultArchiveSettingsPath(overrides.dshHomePath)),
    onWarn: (m) => ctx.logger?.warn?.(m),
  });

  const sessionPersistence = overrides.sessionPersistence ?? ctx.get?.('sessionPersistence') ?? null;
  const sessionProjectionCache = overrides.sessionProjectionCache ?? ctx.get?.('sessionProjectionCache') ?? null;
  const sessionsService = overrides.sessionsService ?? ctx.get?.('sessions') ?? null;
  const agentsService = overrides.agentsService ?? ctx.get?.('agents') ?? null;
  const sessionController = overrides.sessionController ?? ctx.get?.('sessionController') ?? null;
  const workingDirectory = overrides.workingDirectory ?? ctx.get?.('workingDirectory') ?? null;
  const spillStore = overrides.spillStore ?? ctx.get?.('spillStore') ?? null;

  const disposeLifecycle = installSessionLifecycle(ctx);
  const lifetime = new AbortController();
  ctx.effect(() => () => {
    disposeLifecycle();
    lifetime.abort(new Error('archive-manager was unloaded'));
  }, 'spig-dsh-toolkit: archive-manager lifetime');

  const host = createArchiveManagerHost({
    workspaceRegistry,
    sessionQuery,
    buildSessionEventRecords: queryLib.buildSessionEventRecords,
    trashStore,
    safeStore,
    favoritesStore,
    settingsStore,
    sessionPersistence,
    sessionProjectionCache,
    sessionsService,
    agentsService,
    sessionController,
    workingDirectory,
    spillStore,
    emitRemoved: (id) => ctx.emit?.('api-session/removed', id),
    logger: ctx.logger,
    revealDirectory: overrides.revealDirectory,
    lifetimeSignal: lifetime.signal,
    timeBudgetMs: overrides.timeBudgetMs,
    maxSessionsPerCall: overrides.maxSessionsPerCall,
  });
  registerArchiveManagerRpc(ctx, connection, host);
  return host;
}
