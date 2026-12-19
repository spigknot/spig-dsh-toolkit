import { decodeCursor, encodeCursor, requestFingerprint } from '../../core/session-scan.js';
import { TrashError } from '../../core/trash-registry.js';
import { matchesDateRange, validDateRange } from './idle.js';

export const ALL_PROJECTS_ID = '__all__';
export const UNASSIGNED_PROJECT_ID = '__unassigned__';
export const LIST_DEFAULT_LIMIT = 50;
export const LIST_MAX_LIMIT = 200;
export const VALID_SORTS = new Set(['updatedDesc', 'updatedAsc', 'createdDesc', 'titleAsc']);

const EMPTY_SET = new Set();

/**
 * Read-only archived/unarchived session catalog backed by `workspaceRegistry`
 * and `sessionQuery` (metadata and titles only; never opens session bodies).
 */
export function createArchiveCatalog({
  workspaceRegistry,
  sessionQuery,
  hiddenSessionIds = () => EMPTY_SET,
  favoriteSessionIds = () => EMPTY_SET,
  sessionsService = null,
  agentsService = null,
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

  function getFavorites() {
    try { return favoriteSessionIds() ?? EMPTY_SET; } catch { return EMPTY_SET; }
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
      let archivedCount = 0;
      let unarchivedCount = 0;
      const seen = new Set();
      for (const id of ids) {
        claimed.add(id);
        if (seen.has(id)) continue;
        seen.add(id);
        if (hidden.has(id)) continue;
        if (archived.has(id)) archivedCount += 1;
        else unarchivedCount += 1;
      }
      projects.push({
        id: ws.id,
        title: ws.title || ws.path || ws.id,
        path: ws.path ?? '',
        archivedCount,
        unarchivedCount,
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
        unarchivedCount: 0,
      });
    }
    return projects;
  }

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

  function unarchivedIdsForProject(workspaceId) {
    const archived = archivedSet();
    const hidden = getHidden();
    const workspaces = workspaceRegistry.list() ?? [];
    if (workspaceId === UNASSIGNED_PROJECT_ID) return [];
    if (workspaceId === ALL_PROJECTS_ID) {
      const seen = new Set();
      const ids = [];
      for (const ws of workspaces) {
        for (const id of ws.sessionIds ?? []) {
          if (seen.has(id)) continue;
          seen.add(id);
          if (!archived.has(id) && !hidden.has(id)) ids.push(id);
        }
      }
      return ids;
    }
    const ws = workspaces.find((w) => w.id === workspaceId);
    if (!ws) return null;
    const seen = new Set();
    const ids = [];
    for (const id of ws.sessionIds ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!archived.has(id) && !hidden.has(id)) ids.push(id);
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

  function liveStateFor(sessionId) {
    const agent = agentsService?.get?.(sessionId);
    const live = sessionsService?.get?.(sessionId) ?? agent?.session;
    if (!live && !agent) return {};
    const running = agent?.status === 'running' || agent?.busy === true
      || agent?.phase?.kind === 'maintenance' || agent?.inbox?.hasPending === true
      || live?.running === true || live?.status === 'running' || live?.status === 'ongoing';
    return {
      running,
      ...(typeof live?.runningSubagentCount === 'number' ? { runningSubagentCount: live.runningSubagentCount } : {}),
      ...(live?.pendingInteraction != null ? { pendingInteraction: true } : {}),
    };
  }

  function sortItems(items, sort) {
    if (sort === 'updatedAsc') {
      return items.sort((a, b) => ((a.updatedAt || a.createdAt) - (b.updatedAt || b.createdAt)) || a.sessionId.localeCompare(b.sessionId));
    }
    if (sort === 'createdDesc') {
      return items.sort((a, b) => (b.createdAt - a.createdAt) || a.sessionId.localeCompare(b.sessionId));
    }
    if (sort === 'titleAsc') {
      return items.sort((a, b) => (a.title || '').localeCompare(b.title || '') || a.sessionId.localeCompare(b.sessionId));
    }
    return items.sort((a, b) => ((b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)) || a.sessionId.localeCompare(b.sessionId));
  }

  async function listScope({
    op,
    ids,
    workspaceId,
    limit = LIST_DEFAULT_LIMIT,
    cursor,
    dateFrom = '',
    dateTo = '',
    favoritesOnly = false,
    sort = 'createdDesc',
  }, signal) {
    if (ids === null) {
      throw new TrashError('archive/not-found', `Project "${workspaceId}" was not found.`);
    }
    if (!validDateRange(dateFrom, dateTo)) {
      throw new TrashError('archive/bad-request', 'Invalid date range.');
    }
    if (sort && !VALID_SORTS.has(sort)) {
      throw new TrashError('archive/bad-request', 'Invalid sort order.');
    }
    const favorites = getFavorites();
    const filteredIds = favoritesOnly ? ids.filter((id) => favorites.has(id)) : ids;
    const records = await loadMetadata(filteredIds, signal);
    const needsFullTitles = Boolean(dateFrom || dateTo || sort === 'updatedDesc' || sort === 'updatedAsc' || sort === 'titleAsc');
    let allItems;
    if (needsFullTitles) {
      const titles = await readTitles(records.map((r) => r.header.id), signal);
      allItems = records.map((r) => {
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
          favorite: favorites.has(id),
          ...liveStateFor(id),
        };
      }).filter((it) => matchesDateRange(it.updatedAt || it.createdAt, dateFrom, dateTo));
      sortItems(allItems, sort);
    }

    const orderedIds = needsFullTitles ? allItems.map((it) => it.sessionId) : records.map((r) => r.header.id);
    const fp = requestFingerprint({ v: 1, op, workspaceId, ids: orderedIds, dateFrom, dateTo, favoritesOnly: Boolean(favoritesOnly), sort });
    let offset = 0;
    if (cursor !== undefined) {
      let decoded;
      try {
        decoded = decodeCursor(cursor, fp);
      } catch (err) {
        throw new TrashError(err?.code === 'search/stale-cursor' ? 'archive/stale' : 'archive/bad-cursor', 'Invalid or stale pagination cursor.');
      }
      if (!Number.isSafeInteger(decoded.offset) || decoded.offset < 0 || decoded.offset > orderedIds.length) {
        throw new TrashError('archive/bad-cursor', 'Invalid pagination cursor.');
      }
      offset = decoded.offset;
    }

    let items;
    if (needsFullTitles) {
      items = allItems.slice(offset, offset + limit);
    } else {
      const slice = records.slice(offset, offset + limit);
      const titles = await readTitles(slice.map((r) => r.header.id), signal);
      items = slice.map((r) => {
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
          favorite: favorites.has(id),
          ...liveStateFor(id),
        };
      });
    }

    const nextOffset = offset + items.length;
    const done = nextOffset >= orderedIds.length;
    return {
      items,
      total: orderedIds.length,
      complete: done,
      ...(!done ? { nextCursor: encodeCursor({ fp, offset: nextOffset }) } : {}),
    };
  }

  async function listArchived({ workspaceId, limit = LIST_DEFAULT_LIMIT, cursor, dateFrom, dateTo, favoritesOnly, sort } = {}, signal) {
    return listScope({
      op: 'listArchived',
      ids: archivedIdsForProject(workspaceId),
      workspaceId,
      limit,
      cursor,
      dateFrom,
      dateTo,
      favoritesOnly,
      sort,
    }, signal);
  }

  async function listUnarchived({ workspaceId, limit = LIST_DEFAULT_LIMIT, cursor, dateFrom, dateTo, favoritesOnly, sort = 'updatedDesc' } = {}, signal) {
    return listScope({
      op: 'listUnarchived',
      ids: unarchivedIdsForProject(workspaceId),
      workspaceId,
      limit,
      cursor,
      dateFrom,
      dateTo,
      favoritesOnly,
      sort,
    }, signal);
  }

  return {
    listProjects,
    archivedIdsForProject,
    unarchivedIdsForProject,
    workspaceOfSession,
    isArchived: (sessionId) => archivedSet().has(sessionId),
    readTitles,
    loadMetadata,
    listArchived,
    listUnarchived,
  };
}
