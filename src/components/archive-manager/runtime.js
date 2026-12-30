import { dirname, join } from 'node:path';
import { loadSessionQueryLibrary } from '../../core/session-query-library.js';
import { TrashError, TrashStore, defaultSafePath, defaultTrashPath, withRegistryLock } from '../../core/trash-registry.js';
import { ALL_PROJECTS_ID, createArchiveCatalog } from './catalog.js';
import { createArchiveSearch } from './search.js';
import { createArchivePreview } from './preview.js';
import { FavoritesStore, defaultFavoritesPath } from './favorites.js';
import { ALL_FOLDERS_ID, ArchiveFolders, ArchiveSettingsStore, SAFE_ID, defaultArchiveSettingsPath } from './settings.js';
import { IDLE_MAX_DAYS, IDLE_MIN_DAYS, filterIdleCandidates, isIdleCandidate } from './idle.js';
import { openAuthorizedWorkspaceFolder } from './explorer.js';
import { createPhysicalDeleter, isSessionTranscriptUnavailable } from './physical-delete.js';
import { createOrphanManager } from './orphans.js';
import { adaptProjectionCache, createCacheRebuilder } from './cache-rebuild.js';
import { installSessionLifecycle } from './session-lifecycle.js';
import { moveSessionToWorkspace } from './session-move.js';
import { registerArchiveManagerRpc } from './rpc.js';

const safeUnavailable = () => Promise.reject(new TrashError('archive/unavailable', 'The Safe is not available in this host.'));
const UNAVAILABLE_SAFE = Object.freeze({
  unavailable: true,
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
  sessionProjections = null,
  sessionProjectionCache = null,
  sessionsService = null,
  agentsService = null,
  sessionController = null,
  sessionTitle = null,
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
  const syncStores = (force = false) => {
    trashStore?.sync?.(force);
    safeStore?.sync?.(force);
    folders.sync?.(force);
  };
  const trashCorrupt = () => {
    trashStore?.sync?.();
    return Boolean(trashStore) && (trashStore.corrupt === true || trashStore.newer === true);
  };
  const safeCorrupt = () => {
    safeStore?.sync?.();
    return Boolean(safeStore) && safeStore.unavailable !== true && (safeStore.corrupt === true || safeStore.newer === true);
  };
  const assertVisibilityStoresReadable = () => {
    if (safeCorrupt()) {
      throw new TrashError(safeStore.newer ? 'archive/format-newer' : 'archive/corrupt',
        safeStore.newer ? 'The Safe was written by a newer version and is preserved read-only.' : 'The Safe file is corrupt and needs review; sessions are protected.');
    }
    if (trashCorrupt()) {
      throw new TrashError(trashStore.newer ? 'archive/format-newer' : 'archive/corrupt',
        trashStore.newer ? 'The trash was written by a newer version and is preserved read-only.' : 'The trash file is corrupt and needs review; sessions are protected.');
    }
  };
  const hiddenIds = () => new Set([...trashStore.hiddenIds(), ...safeStore.hiddenIds()]);
  // Both stores replace their arrays after durable writes or external disk sync.
  // A scan or list may be suspended while another panel or host moves a result.
  function captureScope(scopeKind) {
    syncStores();
    const saved = safeStore.entries;
    const trashed = trashStore.entries;
    const descriptions = folders.descriptions;
    const folderMap = folders.folders;
    const archivedKey = Array.isArray(workspaceRegistry.archivedSessionIds) ? workspaceRegistry.archivedSessionIds.join('\u0000') : '';
    return () => {
      syncStores();
      if (scopeKind === 'trash') {
        if (saved !== safeStore.entries || trashed !== trashStore.entries) {
          throw new TrashError('archive/stale', 'The session list changed. Please reload.');
        }
        return;
      }
      const inFolder = scopeKind === 'folder' || scopeKind === true;
      const currentArchived = Array.isArray(workspaceRegistry.archivedSessionIds) ? workspaceRegistry.archivedSessionIds.join('\u0000') : '';
      if (saved !== safeStore.entries || currentArchived !== archivedKey
        || (inFolder ? (descriptions !== folders.descriptions || folderMap !== folders.folders) : trashed !== trashStore.entries)) {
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
    sessionProjections,
    sessionProjectionCache,
    captureScope,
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
  const trashReadable = () => { trashStore?.sync?.(); return Boolean(trashStore) && trashStore.corrupt !== true && trashStore.newer !== true; };
  const safeReadable = () => { safeStore?.sync?.(); return Boolean(safeStore) && safeStore.corrupt !== true && safeStore.newer !== true; };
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

  // Every mutation that moves a session between the archived list, the trash,
  // and folders runs through BOTH this host's serial queue AND a shared
  // directory lockfile across host instances/processes (BUG-02 / BUG-07).
  const lockTarget = trashStore?.filePath || safeStore?.filePath || folders?.filePath || null;
  let registryQueue = Promise.resolve();
  function enqueueRegistryOp(fn) {
    const run = () => withRegistryLock(lockTarget, async () => {
      if (lifetimeSignal?.aborted) {
        throw new TrashError('archive/cancelled', 'Archive manager was unloaded.');
      }
      syncStores(true);
      return fn();
    });
    const next = registryQueue.then(run, run);
    registryQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  function capabilities() {
    syncStores();
    return {
      mode: physicalDeleter.supported ? 'physical-delete' : 'simulated-trash',
      canListArchived: !safeCorrupt() && !trashCorrupt(),
      canListUnarchived: true,
      canSearchArchived: !safeCorrupt() && !trashCorrupt(),
      canPreview: Boolean(preview),
      canArchive: typeof workspaceRegistry.archiveSession === 'function',
      canUnarchive: typeof workspaceRegistry.unarchiveSession === 'function',
      canTrash: trashReadable() && safeReadable(),
      canRestore: trashReadable() && safeReadable(),
      canPurge: trashReadable() && safeReadable() && !folders.unreadable,
      canSafe: safeReadable() && trashReadable() && !folders.unreadable,
      canFavorites: !favoritesStore.newer && !favoritesStore.corrupt,
      canSettings: !settingsStore.newer && !settingsStore.corrupt,
      canOpenExplorer: true,
      physicalDeleteSupported: physicalDeleter.supported,
      canCleanOrphans: orphanManager.supported && safeReadable() && trashReadable(),
      canRebuildCache: cacheRebuilder.supported,
      canMoveSession: Boolean(sessionPersistence && typeof sessionPersistence.locate === 'function') && trashReadable() && safeReadable(),
      canRenameSession: Boolean(typeof sessionController?.rename === 'function' || typeof sessionTitle?.rename === 'function') && trashReadable(),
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
    assertVisibilityStoresReadable();
    return catalog.listArchived(payload, signal);
  }

  function listUnarchived(payload, signal) {
    return catalog.listUnarchived(payload, signal);
  }

  function searchArchived(payload, signal) {
    assertVisibilityStoresReadable();
    return search.searchArchived(payload, signal);
  }

  async function previewSession(payload, signal) {
    if (!preview) {
      throw new TrashError('archive/unavailable', 'Session preview is not available in this host.');
    }
    return preview.previewSession(payload, signal);
  }

  async function verifyIdleActivity(item, signal) {
    if (item.activityAuthoritative) return item;
    if (typeof sessionQuery?.observeSession !== 'function') {
      return item.titleFailed ? { ...item, activityUnknown: true } : item;
    }
    let observation;
    try {
      observation = await sessionQuery.observeSession(item.sessionId, { signal, projectionMode: 'none' });
      const events = observation?.events;
      if (!Array.isArray(events)) return { ...item, activityUnknown: true };
      let maxActivityTime = 0;
      let hasAnyTimedEvent = false;
      let hasTimedTitle = false;
      for (const ev of events) {
        const t = typeof ev?.time === 'number' && Number.isFinite(ev.time) && ev.time > 0 ? ev.time : 0;
        if (t > 0) hasAnyTimedEvent = true;
        if (ev?.type === 'session/title') {
          if (t > 0) hasTimedTitle = true;
          continue;
        }
        if (t > maxActivityTime) maxActivityTime = t;
      }
      if (maxActivityTime > 0) {
        return { ...item, updatedAt: Math.max(item.createdAt || 0, maxActivityTime), activityAuthoritative: true };
      }
      if (hasTimedTitle) {
        return { ...item, updatedAt: item.createdAt || 0, activityAuthoritative: true };
      }
      if (item.titleFailed) return { ...item, activityUnknown: true };
      if (!hasAnyTimedEvent) return item;
      return { ...item, updatedAt: item.createdAt || 0, activityAuthoritative: true };
    } catch (error) {
      if (signal?.aborted === true || error?.code === 'SESSION_QUERY_ABORTED') {
        throw new TrashError('archive/cancelled', 'The operation was cancelled.');
      }
      return { ...item, activityUnknown: true };
    } finally {
      try { observation?.[Symbol.dispose]?.(); } catch {}
    }
  }

  function stripInternalIdleFlags(item) {
    const { activityAuthoritative, titleFailed, activityUnknown, ...clean } = item;
    return clean;
  }

  async function archive({ sessionId, workspaceId, idleOnly = false, days, currentSessionId } = {}, signal) {
    if (typeof workspaceRegistry.archiveSession !== 'function') {
      throw new TrashError('archive/unavailable', 'Archiving is not available in this host.');
    }
    if (workspaceId && workspaceId !== ALL_PROJECTS_ID) {
      const owner = catalog.workspaceOfSession(sessionId);
      if (owner.id !== workspaceId) {
        throw new TrashError('archive/wrong-project', 'This session does not belong to the selected project.');
      }
    }
    if (catalog.isArchived(sessionId)) {
      return { sessionId, archived: true, alreadyArchived: true };
    }
    if (idleOnly === true) {
      const favorites = favoriteIds();
      const protectedSet = hiddenIds();
      const liveState = catalog.liveStateFor(sessionId);
      if (favorites.has(sessionId) || protectedSet.has(sessionId)
        || (currentSessionId && sessionId === currentSessionId)
        || (liveState.retainedBy?.mainView ?? 0) > 0
        || liveState.running === true || (liveState.runningSubagentCount ?? 0) > 0
        || liveState.pendingInteraction != null) {
        throw new TrashError('archive/stale', 'This session is no longer eligible for idle archiving.');
      }
      if (days !== undefined) {
        const records = await catalog.loadMetadata([sessionId], signal);
        const rec = records[0];
        if (!rec) throw new TrashError('archive/not-found', 'Session not found.');
        const { titles, failed } = await catalog.readTitleDetails([sessionId], signal);
        const t = titles.get(sessionId);
        const activity = catalog.resolveActivity(rec, t);
        const candidate = await verifyIdleActivity({
          sessionId,
          createdAt: rec.header.createdAt ?? 0,
          updatedAt: activity.updatedAt,
          activityAuthoritative: activity.authoritative,
          ...(failed.has(sessionId) ? { titleFailed: true } : {}),
          ...liveState,
        }, signal);
        if (!isIdleCandidate(candidate, { days, now: now(), favorites, currentId: currentSessionId, protectedIds: protectedSet })) {
          throw new TrashError('archive/stale', 'This session is no longer eligible for idle archiving.');
        }
      }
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
    const favorites = favoriteIds();
    const protectedSet = hiddenIds();
    const verified = [];
    for (const item of all) {
      if (favorites.has(item.sessionId) || protectedSet.has(item.sessionId)
        || (currentSessionId && item.sessionId === currentSessionId)
        || (item.retainedBy?.mainView ?? 0) > 0
        || item.running === true || (item.runningSubagentCount ?? 0) > 0
        || item.pendingInteraction != null) {
        verified.push(item);
        continue;
      }
      verified.push(await verifyIdleActivity(item, signal));
    }
    const candidates = filterIdleCandidates(verified, {
      days,
      now: now(),
      favorites,
      currentId: currentSessionId,
      protectedIds: protectedSet,
    }).map(stripInternalIdleFlags);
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

  function listTrash({ idsOnly = false, term, cursor, limit } = {}, signal) {
    syncStores();
    // The sidebar needs only the union, including every folder and simulated purge.
    // Fail closed if Safe or Trash storage is corrupt/newer: hide all archived
    // sessions plus any last-known hidden IDs so protected chats never leak.
    if (idsOnly === true) {
      if (safeCorrupt() || trashCorrupt()) {
        const archived = Array.isArray(workspaceRegistry.archivedSessionIds) ? workspaceRegistry.archivedSessionIds : [];
        const knownTrash = trashStore.lastKnownHiddenIds?.() ?? trashStore.hiddenIds();
        const knownSafe = safeStore.lastKnownHiddenIds?.() ?? safeStore.hiddenIds();
        return { sessionIds: [...new Set([...archived, ...knownTrash, ...knownSafe])], corrupt: true };
      }
      return { sessionIds: [...hiddenIds()] };
    }
    const buildTrashItems = () => {
      const workspaces = projectTitles();
      const filed = safeStore.hiddenIds();
      return trashStore.list()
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
    };
    if (term?.trim()) {
      return (async () => {
        assertVisibilityStoresReadable();
        const items = buildTrashItems();
        return search.searchArchived({ term, cursor, limit }, signal, { kind: 'trash', id: '__trash__', items });
      })();
    }
    return { items: buildTrashItems() };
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
      if (entry?.state === 'trash' && entry.revision === revision && physicalDeleter.supported && !sessionsService?.get?.(entry.sessionId)) {
        if (await isSessionTranscriptUnavailable(sessionPersistence, entry.sessionId)) {
          throw new TrashError('archive/purged', 'This session no longer exists on disk and cannot be restored.');
        }
      }
      return trashStore.restore({ entryId, revision });
    });
  }

  function preparePurge({ entryId, revision }) {
    syncStores();
    const prep = trashStore.preparePurge({ entryId, revision });
    const entry = trashStore.list().find(e => e.entryId === prep.entryId);
    const descendantIds = entry ? physicalDeleter.knownDescendants(entry.sessionId) : [];
    const ws = prep.workspaceId ? workspaceRegistry.get?.(prep.workspaceId) : undefined;
    return {
      ...prep,
      projectTitle: ws?.title || ws?.path || '',
      physicalDeleteSupported: physicalDeleter.supported,
      ...(descendantIds.length > 0 ? { descendantIds, descendantCount: descendantIds.length } : {}),
    };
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
      const priorDescendants = Array.isArray(reservation.cascadeSessionIds) ? reservation.cascadeSessionIds : [];
      const finish = async (physicallyDeleted, deletedIds = [entry.sessionId]) => {
        const allDeleted = [...new Set([entry.sessionId, ...priorDescendants, ...(deletedIds ?? [])])];
        await folders.clearDescriptions(allDeleted);
        const purged = await trashStore.completePurge({
          entryId: reservation.entryId,
          revision: reservation.revision,
          extraSessionIds: allDeleted,
        });
        return { ...purged, physicallyDeleted };
      };
      if (!physicalDeleter.supported) return finish(false);
      return enqueueDiskOp(async () => {
        let preflightRefusal;
        let extraReservations = [];
        let closureDescendants = [];
        let deleteResult;
        try {
          deleteResult = await physicalDeleter.deleteSession(entry.sessionId, {
            onPreflightRefusal(error) { preflightRefusal = error; },
            async onClosure(closureIds) {
              closureDescendants = closureIds.filter((id) => id !== entry.sessionId);
              if (closureDescendants.length > 0) {
                extraReservations = await trashStore.reserveSessions(closureDescendants, reservation.entryId);
              }
            },
          });
        } catch (error) {
          // Match this attempt's exact preflight error (including read/list
          // errors strictly before any release or deletion), never an error
          // occurring after partial deletion or a failed resident release.
          if (!resumedReservation && preflightRefusal && error === preflightRefusal) {
            await trashStore.abortPurge({
              entryId: reservation.entryId,
              revision: reservation.revision,
              extraReservations,
            }).catch(() => {});
          }
          throw error;
        }
        return finish(true, [...closureDescendants, ...(deleteResult?.deletedSessionIds ?? [entry.sessionId])]);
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

  function renameSession({ sessionId, title } = {}) {
    const trimmed = typeof title === 'string' ? title.trim() : '';
    if (!trimmed || trimmed.length > 200) {
      return Promise.reject(new TrashError('archive/bad-request', 'title must be a non-empty string up to 200 characters'));
    }
    return enqueueRegistryOp(async () => {
      if (!trashReadable()) {
        throw new TrashError('archive/in-trash', 'The trash cannot be read, so the session cannot be proven absent from it before renaming.');
      }
      if (trashStore.hiddenIds().has(sessionId)) {
        throw new TrashError('archive/in-trash', 'Restore the session from the trash before renaming it.');
      }
      if (!catalog.isArchived(sessionId)) {
        throw new TrashError('archive/not-archived', 'Only archived sessions can be renamed here.');
      }
      if (typeof sessionController?.rename === 'function') {
        let renamed;
        try {
          renamed = await sessionController.rename({ sessionId, title: trimmed });
        } catch (error) {
          if (error instanceof TrashError) throw error;
          const code = error?.code ?? error?.name;
          if (code === 'SessionTitleInvalidError' || /invalid title|empty title/i.test(String(error?.message ?? ''))) {
            throw new TrashError('archive/bad-request', error?.message || 'Invalid session title.');
          }
          if (code === 'SESSION_NOT_FOUND' || code === 'ENOENT' || /not found/i.test(String(error?.message ?? ''))) {
            throw new TrashError('archive/not-found', error?.message || 'Session not found.');
          }
          throw new TrashError('archive/rename-failed', error?.message || 'Could not rename this session.');
        }
        const acceptedTitle = typeof renamed?.title === 'string' && renamed.title.length > 0 ? renamed.title : trimmed;
        const live = sessionsService?.get?.(sessionId) ?? agentsService?.get?.(sessionId)?.session;
        if (live) {
          try { await sessionsService?.flush?.(live); } catch {}
          try { await sessionProjectionCache?.write?.(live); } catch {}
        }
        return {
          sessionId,
          title: acceptedTitle,
          ...(typeof renamed?.seq === 'number' ? { seq: renamed.seq } : {}),
        };
      }
      if (typeof sessionTitle?.rename === 'function') {
        const live = sessionsService?.get?.(sessionId) ?? agentsService?.get?.(sessionId)?.session;
        if (!live) {
          throw new TrashError('archive/unavailable', 'Session renaming for archived sessions requires sessionController.rename in this host.');
        }
        let snap;
        try {
          snap = sessionTitle.rename(live, trimmed);
        } catch (error) {
          if (error?.name === 'SessionTitleInvalidError') {
            throw new TrashError('archive/bad-request', error.message || 'Invalid session title.');
          }
          throw new TrashError('archive/rename-failed', error?.message || 'Could not rename this session.');
        }
        try { await sessionsService?.flush?.(live); } catch {}
        try { await sessionProjectionCache?.write?.(live); } catch {}
        return {
          sessionId,
          title: snap?.title || trimmed,
          ...(typeof snap?.eventSeq === 'number' ? { seq: snap.eventSeq } : {}),
        };
      }
      throw new TrashError('archive/unavailable', 'Session renaming is not available in this host.');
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
    assertVisibilityStoresReadable();
    return { folders: folders.list() };
  }

  function createFolder({ name, parentId }) {
    return enqueueRegistryOp(() => {
      if (!safeReadable()) throw new TrashError('archive/unavailable', 'Folder storage is unavailable.');
      return folders.saveName(name, undefined, parentId);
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

  async function listSafe({ folderId = SAFE_ID, term, cursor, limit } = {}, signal) {
    assertVisibilityStoresReadable();
    const isAll = folderId === ALL_FOLDERS_ID;
    const isSearch = Boolean(term?.trim());
    if (isAll) folders.check();
    else folders.require(folderId);
    // Searching inside a folder covers that folder and all its descendant
    // subfolders; root Folders search (`__all__`) covers every folder.
    // Plain browsing inside a folder lists only its direct sessions.
    const allowedFolders = isAll ? null : (isSearch ? folders.subtreeIds(folderId) : new Set([folderId]));
    const workspaces = projectTitles();
    const entries = safeStore.list()
      .filter((e) => {
        if (e.state !== 'safe') return false;
        const actualFolderId = e.folderId ?? SAFE_ID;
        if (allowedFolders === null) {
          folders.require(actualFolderId);
          return true;
        }
        return allowedFolders.has(actualFolderId);
      })
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
    const liveTitles = entries.length > 0
      ? await catalog.readTitles(entries.map((e) => e.sessionId), signal)
      : new Map();
    const items = entries.map((e) => {
      const actualFolderId = e.folderId ?? SAFE_ID;
      return {
        entryId: e.entryId,
        sessionId: e.sessionId,
        workspaceId: e.workspaceId,
        projectTitle: e.workspaceId ? (workspaces.get(e.workspaceId) ?? '') : '',
        title: liveTitles.get(e.sessionId)?.title || e.title,
        folderId: actualFolderId,
        folderPath: folders.pathOf(actualFolderId),
        description: folders.description(e.sessionId),
        savedAt: e.trashedAt,
        revision: e.revision,
      };
    });
    if (!isSearch) return { items };
    return search.searchArchived({ term, cursor, limit }, signal, { kind: 'folder', id: folderId, items });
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
      const liveTitles = await catalog.readTitles([entry.sessionId]).catch(() => new Map());
      const freshTitle = liveTitles.get(entry.sessionId)?.title || entry.title;
      // Destination first. On interruption the folder retains ownership and
      // purge protection; retry reuses the existing Trash entry by session ID.
      const trashed = await trashStore.trash(freshTitle === entry.title ? entry : { ...entry, title: freshTitle });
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
      // Persist removal from the Safe FIRST so a Safe write failure can never
      // leave a session unarchived in DSH while still hidden in the Safe (BUG-03).
      // If unarchiveSession fails afterwards, roll back the exact Safe entry.
      await safeStore.restore({ entryId, revision });
      try {
        await workspaceRegistry.unarchiveSession(entry.sessionId);
      } catch (error) {
        await safeStore.restoreEntry(entry).catch((rbErr) => {
          logger?.warn?.(`archive-manager: safeUnarchive rollback failed for "${entry.sessionId}": ${String(rbErr)}`);
        });
        throw error;
      }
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
    renameSession,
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
  const sessionProjections = overrides.sessionProjections ?? ctx.get?.('sessionProjections') ?? null;
  const sessionProjectionCache = overrides.sessionProjectionCache
    ?? adaptProjectionCache(ctx.get?.('sessionProjectionCache') ?? null, ctx.get?.('sessionData'));
  const sessionsService = overrides.sessionsService ?? ctx.get?.('sessions') ?? null;
  const agentsService = overrides.agentsService ?? ctx.get?.('agents') ?? null;
  const sessionController = overrides.sessionController ?? ctx.get?.('sessionController') ?? null;
  const sessionTitle = overrides.sessionTitle ?? ctx.get?.('sessionTitle') ?? null;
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
    sessionProjections,
    sessionProjectionCache,
    sessionsService,
    agentsService,
    sessionController,
    sessionTitle,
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
