import { dirname, join } from 'node:path';
import { loadSessionQueryLibrary } from '../../core/session-query-library.js';
import { TrashError, TrashStore, defaultSafePath, defaultTrashPath } from '../../core/trash-registry.js';
import { ALL_PROJECTS_ID, createArchiveCatalog } from './catalog.js';
import { createArchiveSearch } from './search.js';
import { createArchivePreview } from './preview.js';
import { FavoritesStore, defaultFavoritesPath } from './favorites.js';
import { ArchiveFolders, ArchiveSettingsStore, SAFE_ID, defaultArchiveSettingsPath } from './settings.js';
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
  const folders = new ArchiveFolders(safeStore);
  const hiddenIds = () => new Set([...trashStore.hiddenIds(), ...safeStore.hiddenIds()]);
  // Both stores replace their arrays after durable writes. A scan may be
  // suspended while the user moves a result from a different panel.
  function captureScope(inFolder) {
    const saved = safeStore.entries;
    const trashed = trashStore.entries;
    const descriptions = folders.descriptions;
    return () => {
      if (saved !== safeStore.entries || (inFolder ? descriptions !== folders.descriptions : trashed !== trashStore.entries)) {
        throw new TrashError('archive/stale', 'The session list changed. Please reload.');
      }
    };
  }
  const favoriteIds = () => favoritesStore.idSet();

  const catalog = createArchiveCatalog({
    workspaceRegistry,
    sessionQuery,
    hiddenSessionIds: hiddenIds,
    favoriteSessionIds: favoriteIds,
    sessionsService,
    agentsService,
  });
  const search = createArchiveSearch({
    catalog,
    captureScope,
    sessionQuery,
    buildSessionEventRecords,
    timeBudgetMs,
    maxSessionsPerCall,
    lifetimeSignal,
  });
  const preview = typeof sessionQuery?.observeSession === 'function'
    ? createArchivePreview({ sessionQuery, buildSessionEventRecords, lifetimeSignal })
    : null;
  // A store is readable only when it loaded cleanly: corrupt (unreadable or
  // unparseable) and newer-format stores have unknown contents. Every
  // movement between archived/trash/Safe needs BOTH stores readable to prove
  // exclusivity, so an illegible opposite store fails closed (ROUND2).
  const trashReadable = () => Boolean(trashStore) && trashStore.corrupt !== true && trashStore.newer !== true;
  const safeReadable = () => Boolean(safeStore) && safeStore.corrupt !== true && safeStore.newer !== true;
  // RISCO-02: the same guard protects every folder in purge cascades and
  // during orphan scans. Fails closed: an illegible or
  // newer-format Safe store (including the unavailable stub) protects every
  // session, because its real contents cannot be known.
  const isSessionProtected = (sessionId) => {
    if (!safeReadable()) return true;
    return safeStore.hiddenIds().has(sessionId);
  };
  const physicalDeleter = createPhysicalDeleter({
    agentsService,
    workspaceRegistry,
    sessionPersistence,
    sessionProjectionCache,
    sessionsService,
    spillStore,
    favoritesStore,
    emitRemoved,
    logger,
    isSessionProtected,
  });
  const orphanManager = createOrphanManager({
    sessionPersistence,
    sessionsService,
    isSessionProtected: id => !trashReadable() || trashStore.hiddenIds().has(id) || isSessionProtected(id),
    async moveToTrash(sessionId, headers) {
      physicalDeleter.checkTreeProtection(sessionId, headers);
      if (!catalog.isArchived(sessionId)) await archive({ sessionId });
      const { id: workspaceId } = catalog.workspaceOfSession(sessionId);
      const titles = await catalog.readTitles([sessionId]);
      await trashStore.trash({ sessionId, workspaceId, title: titles.get(sessionId)?.title || sessionId });
    },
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

  // Every mutation that moves a session between the archived list, the trash
  // and the Safe runs through this single queue. The checks ("is it in the
  // Safe?") and the writes are separated by awaits (title reads), so without
  // serialization two concurrent moves could both pass their checks and land
  // the same session in both stores (BUG-07) or race a restore against a
  // physical purge (BUG-01).
  let registryQueue = Promise.resolve();
  function enqueueRegistryOp(fn) {
    const next = registryQueue.then(fn, fn);
    registryQueue = next.then(() => undefined, () => undefined);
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
      canTrash: trashReadable() && safeReadable(),
      canRestore: trashReadable() && safeReadable(),
      canPurge: trashReadable() && safeReadable() && !folders.unreadable,
      canSafe: safeReadable() && trashReadable(),
      canFavorites: !favoritesStore.newer && !favoritesStore.corrupt,
      canSettings: !settingsStore.newer && !settingsStore.corrupt,
      canOpenExplorer: true,
      physicalDeleteSupported: physicalDeleter.supported,
      canCleanOrphans: orphanManager.supported && safeReadable() && trashReadable(),
      canRebuildCache: cacheRebuilder.supported,
      canMoveSession: Boolean(sessionPersistence && typeof sessionPersistence.locate === 'function') && trashReadable() && safeReadable(),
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

  function listTrash({ idsOnly = false } = {}) {
    // The sidebar needs only the union, including every folder and simulated purge.
    if (idsOnly === true) return { sessionIds: [...hiddenIds()] };
    const workspaces = projectTitles();
    const filed = safeStore.hiddenIds();
    const items = trashStore.list()
      .filter((e) => (e.state === 'trash' || e.state === 'purging') && !filed.has(e.sessionId))
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0))
      .map((e) => ({
        entryId: e.entryId,
        sessionId: e.sessionId,
        workspaceId: e.workspaceId,
        projectTitle: e.workspaceId ? (workspaces.get(e.workspaceId) ?? '') : '',
        title: e.title,
        trashedAt: e.trashedAt,
        revision: e.revision,
        state: e.state,
      }));
    return { items };
  }

  function trash({ sessionId, workspaceId }, signal) {
    return enqueueRegistryOp(async () => {
      if (!safeReadable()) {
        throw new TrashError('archive/in-safe', 'The Safe cannot be read, so trashed sessions cannot be proven absent from it.');
      }
      if (safeStore.hiddenIds().has(sessionId)) {
        throw new TrashError('archive/in-safe', 'Sessions in the Safe cannot be moved to the trash.');
      }
      await assertArchivedIn(sessionId, workspaceId, 'trash');
      const titles = await catalog.readTitles([sessionId], signal);
      const title = titles.get(sessionId)?.title ?? '';
      return trashStore.trash({ sessionId, workspaceId, title });
    });
  }

  function trashAll({ workspaceId }, signal) {
    return enqueueRegistryOp(async () => {
      if (!safeReadable()) {
        throw new TrashError('archive/in-safe', 'The Safe cannot be read, so no archived session in this project can be proven absent from it.');
      }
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
    });
  }

  function restore({ entryId, revision }) {
    return enqueueRegistryOp(async () => {
      if (!safeReadable()) {
        throw new TrashError('archive/in-safe', 'The Safe cannot be read, so a trashed session cannot be proven absent from it before restoring.');
      }
      const entry = trashStore.list().find(e => e.entryId === entryId);
      if (entry?.state === 'trash' && safeStore.hiddenIds().has(entry.sessionId)) {
        throw new TrashError('archive/in-safe', 'This session is still filed. Finish moving it to Trash from its folder.');
      }
      return trashStore.restore({ entryId, revision });
    });
  }

  function preparePurge({ entryId, revision }) {
    const prep = trashStore.preparePurge({ entryId, revision });
    const ws = prep.workspaceId ? workspaceRegistry.get?.(prep.workspaceId) : undefined;
    return { ...prep, projectTitle: ws?.title || ws?.path || '', physicalDeleteSupported: physicalDeleter.supported };
  }

  function confirmPurge({ token }) {
    return enqueueRegistryOp(async () => {
      const { entry } = trashStore.peekPurgeToken(token);
      folders.check();
      if (isSessionProtected(entry.sessionId)) {
        throw new TrashError('archive/in-safe', 'Sessions in the Safe cannot be deleted.');
      }
      // A reservation left by an EARLIER attempt (`purging` already, before
      // this call) may have removed bytes before a crash; it must never be
      // rolled back to `trash`, or restore would resurrect a half-deleted
      // session. Only a reservation created by THIS attempt may abort.
      const resumedReservation = entry.state === 'purging';
      // Durable reservation BEFORE the irreversible delete: the token is spent
      // here, so expiry mid-delete cannot strand the session, and a crash
      // leaves a retryable `purging` entry instead of a half-deleted one.
      const reservation = await trashStore.beginPurge({ token });
      // Keep cleanup retryable under the same durable purge reservation.
      const finish = async (physicallyDeleted) => {
        await folders.setDescription(entry.sessionId, '');
        const purged = await trashStore.completePurge({ entryId: reservation.entryId, revision: reservation.revision });
        return { ...purged, physicallyDeleted };
      };
      if (!physicalDeleter.supported) return finish(false);
      return enqueueDiskOp(async () => {
        let preflightRefusal;
        try {
          await physicalDeleter.deleteSession(entry.sessionId, {
            onPreflightRefusal(error) { preflightRefusal = error; },
          });
        } catch (error) {
          // Match this attempt's exact preflight error, never a code that
          // could recur after partial deletion or a failed resident release.
          if (!resumedReservation && preflightRefusal && error === preflightRefusal) {
            await trashStore.abortPurge({ entryId: reservation.entryId, revision: reservation.revision }).catch(() => {});
          }
          throw error;
        }
        return finish(true);
      });
    });
  }

  function diagnoseOrphans() {
    return orphanManager.diagnoseOrphans();
  }

  function cleanOrphans(payload) {
    return enqueueRegistryOp(() => enqueueDiskOp(() => orphanManager.cleanOrphans(payload)));
  }

  function diagnoseCaches() {
    return cacheRebuilder.diagnoseCaches();
  }

  function rebuildCaches(payload) {
    return enqueueDiskOp(() => cacheRebuilder.rebuildCaches(payload));
  }

  function moveSession({ sessionId, targetWorkspaceId }) {
    // Serialized with the other registry movements: the hidden/illegible
    // re-check runs inside the queue, so a trash/Safe move cannot land
    // between the check and the workspace move (ROUND2 race).
    return enqueueRegistryOp(async () => {
      if (!trashReadable()) {
        throw new TrashError('archive/in-trash', 'The trash cannot be read, so the session cannot be proven absent from it before moving.');
      }
      if (!safeReadable()) {
        throw new TrashError('archive/in-safe', 'The Safe cannot be read, so the session cannot be proven absent from it before moving.');
      }
      if (trashStore.hiddenIds().has(sessionId) || safeStore.hiddenIds().has(sessionId)) {
        throw new TrashError('archive/bad-request', 'Restore the session from Trash or Safe before moving it to another workspace.');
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
    });
  }

  function unarchive({ sessionId }) {
    // Serialized with trash/Safe movements (ROUND2 race): without the queue,
    // an unarchive could pass its hidden checks, wait on the registry, and
    // then unarchive a session that a concurrent trash just recorded.
    return enqueueRegistryOp(async () => {
      if (!trashReadable()) {
        throw new TrashError('archive/in-trash', 'The trash cannot be read, so the session cannot be proven absent from it before unarchiving.');
      }
      if (trashStore.hiddenIds().has(sessionId)) {
        throw new TrashError('archive/in-trash', 'Restore the session from the trash before unarchiving.');
      }
      if (!safeReadable()) {
        throw new TrashError('archive/in-safe', 'The Safe cannot be read, so the session cannot be proven absent from it before unarchiving.');
      }
      if (safeStore.hiddenIds().has(sessionId)) {
        throw new TrashError('archive/in-safe', 'Use Unarchive inside the Safe for this session.');
      }
      if (typeof workspaceRegistry.unarchiveSession !== 'function') {
        throw new TrashError('archive/unavailable', 'Unarchiving is not available in this host.');
      }
      await workspaceRegistry.unarchiveSession(sessionId);
      return { sessionId, unarchived: true };
    });
  }

  function listFolders() {
    return { folders: folders.list() };
  }

  function createFolder({ name }) {
    return enqueueRegistryOp(() => {
      if (!safeReadable()) throw new TrashError('archive/unavailable', 'Folder storage is unavailable.');
      return folders.saveName(name);
    });
  }

  function updateFolder(payload) {
    return enqueueRegistryOp(() => {
      if (!safeReadable()) throw new TrashError('archive/unavailable', 'Folder storage is unavailable.');
      return folders.update(payload);
    });
  }

  function setDescription({ sessionId, entryId, revision, previous, description }) {
    return enqueueRegistryOp(async () => {
      const entry = safeStore.bySession?.(sessionId);
      if (!safeReadable() || entry?.state !== 'safe' || entry.entryId !== entryId || entry.revision !== revision
        || folders.description(sessionId) !== previous) {
        throw new TrashError('archive/stale', 'This session changed. Reload the folder.');
      }
      await folders.setDescription(sessionId, description);
      return { sessionId, description };
    });
  }

  function moveToFolder({ items, folderId }, signal) {
    return enqueueRegistryOp(async () => {
      if (!trashReadable() || !safeReadable()) throw new TrashError('archive/unavailable', 'Folder storage is unavailable.');
      folders.require(folderId);
      const trashed = trashStore.hiddenIds();
      const ids = [];
      for (const item of items) {
        if (trashed.has(item.sessionId)) throw new TrashError('archive/in-trash', 'Restore the session from Trash first.');
        if (item.entryId === undefined) {
          await assertArchivedIn(item.sessionId, item.workspaceId, 'folder');
          ids.push(item.sessionId);
        }
      }
      const titles = await catalog.readTitles(ids, signal);
      return folders.move(items, folderId, titles, now());
    });
  }

  function listSafe({ folderId = SAFE_ID, term, cursor, limit } = {}, signal) {
    folders.require(folderId);
    const workspaces = projectTitles();
    const items = safeStore.list()
      .filter((e) => e.state === 'safe' && (e.folderId ?? SAFE_ID) === folderId)
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0))
      .map((e) => ({
        entryId: e.entryId,
        sessionId: e.sessionId,
        workspaceId: e.workspaceId,
        projectTitle: e.workspaceId ? (workspaces.get(e.workspaceId) ?? '') : '',
        title: e.title,
        folderId,
        description: folders.description(e.sessionId),
        savedAt: e.trashedAt,
        revision: e.revision,
      }));
    if (!term?.trim()) return { items };
    return search.searchArchived({ term, cursor, limit }, signal, { id: folderId, items });
  }

  function moveToSafe({ sessionId, workspaceId }, signal) {
    return enqueueRegistryOp(async () => {
      if (!trashReadable()) {
        throw new TrashError('archive/in-trash', 'The trash cannot be read, so Safe sessions cannot be proven absent from it.');
      }
      if (trashStore.hiddenIds().has(sessionId)) {
        throw new TrashError('archive/in-trash', 'Restore the session from the trash before moving it to the Safe.');
      }
      folders.require(SAFE_ID);
      await assertArchivedIn(sessionId, workspaceId, 'Safe');
      const titles = await catalog.readTitles([sessionId], signal);
      const title = titles.get(sessionId)?.title ?? '';
      return safeStore.trash({ sessionId, workspaceId, title });
    });
  }

  function folderEntry({ entryId, revision }, toTrash = false) {
    if (!trashReadable()) throw new TrashError('archive/in-trash', 'The trash cannot be read.');
    if (!safeReadable()) throw new TrashError('archive/in-safe', 'Folder storage is unavailable.');
    const entry = safeStore.list().find(e => e.entryId === entryId);
    if (entry?.state !== 'safe') throw new TrashError('archive/not-found', 'This folder entry no longer exists.');
    if (entry.revision !== revision) throw new TrashError('archive/stale', 'This entry changed; reload the folder.');
    const existing = trashStore.bySession(entry.sessionId);
    if (existing && !(toTrash && existing.state === 'trash')) {
      throw new TrashError('archive/in-trash', 'Finish moving this session to Trash first.');
    }
    return entry;
  }

  function folderToTrash(payload) {
    return enqueueRegistryOp(async () => {
      const entry = folderEntry(payload, true);
      // Destination first. On interruption the folder retains ownership and
      // purge protection; retry reuses the existing Trash entry by session ID.
      const trashed = await trashStore.trash(entry);
      try {
        await safeStore.restore(entry);
      } catch (error) {
        await trashStore.restore(trashed).catch(() => {});
        throw error;
      }
      return trashed;
    });
  }

  function safeToArchive(payload) {
    return enqueueRegistryOp(() => safeStore.restore(folderEntry(payload)));
  }

  function safeUnarchive({ entryId, revision }) {
    return enqueueRegistryOp(async () => {
      const entry = folderEntry({ entryId, revision });
      if (typeof workspaceRegistry.unarchiveSession !== 'function') {
        throw new TrashError('archive/unavailable', 'Unarchiving is not available in this host.');
      }
      await workspaceRegistry.unarchiveSession(entry.sessionId);
      await safeStore.restore({ entryId, revision });
      return { sessionId: entry.sessionId, unarchived: true };
    });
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
    listFolders,
    createFolder,
    updateFolder,
    moveToFolder,
    setDescription,
    folderToTrash,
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
  const queryLib = overrides.queryLib ?? await loadSessionQueryLibrary(ctx.loader);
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
