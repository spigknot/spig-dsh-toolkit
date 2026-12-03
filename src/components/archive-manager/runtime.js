import { TrashError, TrashStore, defaultTrashPath } from '../../core/trash-registry.js';
import { createArchiveCatalog } from './catalog.js';
import { createArchiveSearch } from './search.js';
import { registerArchiveManagerRpc } from './rpc.js';

export function createArchiveManagerHost({
  workspaceRegistry,
  sessionQuery,
  buildSessionEventRecords,
  trashStore,
  lifetimeSignal,
  timeBudgetMs,
  maxSessionsPerCall,
} = {}) {
  const catalog = createArchiveCatalog({
    workspaceRegistry,
    sessionQuery,
    hiddenSessionIds: () => trashStore.hiddenIds(),
  });
  const search = createArchiveSearch({
    catalog,
    sessionQuery,
    buildSessionEventRecords,
    timeBudgetMs,
    maxSessionsPerCall,
    lifetimeSignal,
  });

  function capabilities() {
    return {
      mode: 'simulated-trash',
      canListArchived: true,
      canSearchArchived: true,
      canUnarchive: typeof workspaceRegistry.unarchiveSession === 'function',
      canTrash: !trashStore.newer && !trashStore.corrupt,
      canRestore: !trashStore.newer && !trashStore.corrupt,
      canPurge: !trashStore.newer && !trashStore.corrupt,
      physicalDeleteSupported: false,
    };
  }

  function projects() {
    return { projects: catalog.listProjects() };
  }

  function listArchived(payload, signal) {
    return catalog.listArchived(payload, signal);
  }

  function searchArchived(payload, signal) {
    return search.searchArchived(payload, signal);
  }

  function listTrash() {
    const workspaces = new Map((workspaceRegistry.list() ?? []).map((w) => [w.id, w.title || w.path || w.id]));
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
    if (!catalog.isArchived(sessionId)) {
      throw new TrashError('archive/not-archived', 'Only archived sessions can be moved to the trash.');
    }
    const owner = catalog.workspaceOfSession(sessionId);
    if (owner.id !== workspaceId) {
      throw new TrashError('archive/wrong-project', 'This session does not belong to the selected project.');
    }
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
      workspaceId: workspaceId === '__all__' ? catalog.workspaceOfSession(sessionId).id : workspaceId,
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
    return { ...prep, projectTitle: ws?.title || ws?.path || '' };
  }

  function confirmPurge({ token }) {
    return trashStore.confirmPurge({ token });
  }

  async function unarchive({ sessionId }) {
    if (trashStore.hiddenIds().has(sessionId)) {
      throw new TrashError('archive/in-trash', 'Restore the session from the trash before unarchiving.');
    }
    if (typeof workspaceRegistry.unarchiveSession !== 'function') {
      throw new TrashError('archive/unavailable', 'Unarchiving is not available in this host.');
    }
    await workspaceRegistry.unarchiveSession(sessionId);
    return { sessionId, unarchived: true };
  }

  return {
    capabilities,
    projects,
    listArchived,
    searchArchived,
    listTrash,
    trash,
    trashAll,
    restore,
    preparePurge,
    confirmPurge,
    unarchive,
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
  const trashStore = overrides.trashStore ?? new TrashStore({
    filePath: trashPath,
    onWarn: (m) => ctx.logger?.warn?.(m),
  });
  const lifetime = new AbortController();
  ctx.effect(() => () => {
    lifetime.abort(new Error('archive-manager was unloaded'));
  }, 'spig-dsh-toolkit: archive-manager lifetime');

  const host = createArchiveManagerHost({
    workspaceRegistry,
    sessionQuery,
    buildSessionEventRecords: queryLib.buildSessionEventRecords,
    trashStore,
    lifetimeSignal: lifetime.signal,
    timeBudgetMs: overrides.timeBudgetMs,
    maxSessionsPerCall: overrides.maxSessionsPerCall,
  });
  registerArchiveManagerRpc(ctx, connection, host);
  return host;
}
