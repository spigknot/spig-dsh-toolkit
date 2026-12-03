import { decodeCursor, encodeCursor, requestFingerprint } from '../session-search/scan.js';
import { TrashError } from '../../core/trash-registry.js';

export const ALL_PROJECTS_ID = '__all__';
export const UNASSIGNED_PROJECT_ID = '__unassigned__';
export const LIST_DEFAULT_LIMIT = 50;
export const LIST_MAX_LIMIT = 200;

const EMPTY_SET = new Set();

/**
 * Read-only archived-session catalog backed by `workspaceRegistry` (source of
 * truth for workspaces and `archivedSessionIds`) and `sessionQuery` (metadata
 * and titles only; never opens session bodies).
 */
export function createArchiveCatalog({
  workspaceRegistry,
  sessionQuery,
  hiddenSessionIds = () => EMPTY_SET,
} = {}) {
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') {
    throw new Error('archive-manager requires the native workspaceRegistry service');
  }
  if (!sessionQuery || typeof sessionQuery.filterSessions !== 'function') {
    throw new Error('archive-manager requires the native sessionQuery service');
  }

  function getHidden() {
    try { return hiddenSessionIds() ?? EMPTY_SET; } catch { return EMPTY_SET; }
  }

  function archivedSet() {
    const raw = workspaceRegistry.archivedSessionIds;
    return new Set(Array.isArray(raw) ? raw : []);
  }

  function listProjects() {
    const archived = archivedSet();
    const hidden = getHidden();
    const workspaces = workspaceRegistry.list() ?? [];
    const claimed = new Set();
    const projects = [];
    for (const ws of workspaces) {
      const ids = Array.isArray(ws.sessionIds) ? ws.sessionIds : [];
      let count = 0;
      for (const id of ids) {
        claimed.add(id);
        if (archived.has(id) && !hidden.has(id)) count += 1;
      }
      projects.push({
        id: ws.id,
        title: ws.title || ws.path || ws.id,
        path: ws.path ?? '',
        archivedCount: count,
      });
    }
    let unassignedCount = 0;
    for (const id of archived) {
      if (!claimed.has(id) && !hidden.has(id)) unassignedCount += 1;
    }
    if (unassignedCount > 0) {
      projects.push({
        id: UNASSIGNED_PROJECT_ID,
        title: '',
        path: '',
        unassigned: true,
        archivedCount: unassignedCount,
      });
    }
    return projects;
  }

  /**
   * Resolve the ordered list of archived, non-hidden session IDs for one project.
   * Returns `null` if the project id does not exist.
   */
  function archivedIdsForProject(workspaceId) {
    const archived = archivedSet();
    const hidden = getHidden();
    const workspaces = workspaceRegistry.list() ?? [];
    if (workspaceId === ALL_PROJECTS_ID) {
      return [...archived].filter((id) => !hidden.has(id));
    }
    if (workspaceId === UNASSIGNED_PROJECT_ID) {
      const claimed = new Set();
      for (const ws of workspaces) {
        for (const id of ws.sessionIds ?? []) claimed.add(id);
      }
      return [...archived].filter((id) => !claimed.has(id) && !hidden.has(id));
    }
    const ws = workspaces.find((w) => w.id === workspaceId);
    if (!ws) return null;
    const seen = new Set();
    const ids = [];
    for (const id of ws.sessionIds ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (archived.has(id) && !hidden.has(id)) ids.push(id);
    }
    return ids;
  }

  function workspaceOfSession(sessionId) {
    const workspaces = workspaceRegistry.list() ?? [];
    for (const ws of workspaces) {
      if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) {
        return { id: ws.id, title: ws.title || ws.path || ws.id };
      }
    }
    return { id: UNASSIGNED_PROJECT_ID, title: '' };
  }

  async function loadMetadata(ids, signal) {
    if (ids.length === 0) return [];
    let records;
    try {
      records = await sessionQuery.filterSessions([{ kind: 'id', values: ids }], signal);
    } catch (error) {
      if (signal?.aborted === true || error?.code === 'SESSION_QUERY_ABORTED') {
        throw new TrashError('archive/cancelled', 'The operation was cancelled.');
      }
      throw new TrashError('archive/unavailable', 'The session catalog is unavailable.');
    }
    const sorted = (records ?? []).slice().sort((a, b) => {
      const ta = Number(a?.header?.createdAt ?? 0);
      const tb = Number(b?.header?.createdAt ?? 0);
      if (tb !== ta) return tb - ta;
      return String(a?.header?.id ?? '').localeCompare(String(b?.header?.id ?? ''));
    });
    return sorted;
  }

  async function readTitles(ids, signal) {
    const map = new Map();
    if (ids.length === 0 || typeof sessionQuery.readTitleSnapshots !== 'function') return map;
    try {
      const results = await sessionQuery.readTitleSnapshots(ids, signal);
      for (const r of results ?? []) {
        if (r?.status === 'fulfilled' && r.value?.title?.title) {
          map.set(r.sessionId, {
            title: r.value.title.title,
            updatedAt: r.value.title.updatedAt ?? r.value.session?.createdAt ?? 0,
          });
        }
      }
    } catch (error) {
      if (signal?.aborted === true || error?.code === 'SESSION_QUERY_ABORTED') {
        throw new TrashError('archive/cancelled', 'The operation was cancelled.');
      }
    }
    return map;
  }

  async function listArchived({ workspaceId, limit = LIST_DEFAULT_LIMIT, cursor } = {}, signal) {
    const ids = archivedIdsForProject(workspaceId);
    if (ids === null) {
      throw new TrashError('archive/not-found', `Project "${workspaceId}" was not found.`);
    }
    const records = await loadMetadata(ids, signal);
    const orderedIds = records.map((r) => r.header.id);
    const fp = requestFingerprint({ v: 1, op: 'listArchived', workspaceId, ids: orderedIds });
    let offset = 0;
    if (cursor !== undefined) {
      let decoded;
      try {
        decoded = decodeCursor(cursor, fp);
      } catch (err) {
        throw new TrashError(err?.code === 'search/stale-cursor' ? 'archive/stale' : 'archive/bad-cursor', 'Invalid or stale pagination cursor.');
      }
      if (!Number.isSafeInteger(decoded.offset) || decoded.offset < 0 || decoded.offset > records.length) {
        throw new TrashError('archive/bad-cursor', 'Invalid pagination cursor.');
      }
      offset = decoded.offset;
    }
    const slice = records.slice(offset, offset + limit);
    const titles = await readTitles(slice.map((r) => r.header.id), signal);
    const items = slice.map((r) => {
      const id = r.header.id;
      const t = titles.get(id);
      const owner = workspaceId === ALL_PROJECTS_ID ? workspaceOfSession(id) : null;
      return {
        sessionId: id,
        workspaceId: owner ? owner.id : workspaceId,
        ...(owner ? { projectTitle: owner.title } : {}),
        title: t?.title ?? '',
        createdAt: r.header.createdAt ?? 0,
        updatedAt: t?.updatedAt ?? r.header.createdAt ?? 0,
        live: Boolean(r.live),
        persisted: Boolean(r.persisted),
      };
    });
    const nextOffset = offset + slice.length;
    const done = nextOffset >= records.length;
    return {
      items,
      total: records.length,
      complete: done,
      ...(!done ? { nextCursor: encodeCursor({ fp, offset: nextOffset }) } : {}),
    };
  }

  return {
    listProjects,
    archivedIdsForProject,
    workspaceOfSession,
    isArchived: (sessionId) => archivedSet().has(sessionId),
    readTitles,
    listArchived,
  };
}
