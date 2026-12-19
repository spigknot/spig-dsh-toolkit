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
  sessionProjections = null,
  sessionProjectionCache = null,
  captureScope = null,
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

  async function readTitleDetails(ids, signal) {
    const titles = new Map();
    const failed = new Set();
    if (ids.length === 0) return { titles, failed, unavailable: false };
    if (typeof sessionQuery.readTitleSnapshots !== 'function') {
      for (const id of ids) failed.add(id);
      return { titles, failed, unavailable: true };
    }
    try {
      const results = await sessionQuery.readTitleSnapshots(ids, signal);
      const seen = new Set();
      for (const r of results ?? []) {
        if (!r?.sessionId) continue;
        seen.add(r.sessionId);
        if (r.status === 'fulfilled') {
          if (r.value?.title?.title) {
            titles.set(r.sessionId, {
              title: r.value.title.title,
              updatedAt: r.value.title.updatedAt ?? r.value.session?.createdAt ?? 0,
            });
          }
        } else {
          failed.add(r.sessionId);
        }
      }
      for (const id of ids) {
        if (!seen.has(id)) failed.add(id);
      }
      return { titles, failed, unavailable: false };
    } catch (error) {
      if (signal?.aborted === true || error?.code === 'SESSION_QUERY_ABORTED') {
        throw new TrashError('archive/cancelled', 'The operation was cancelled.');
      }
      for (const id of ids) failed.add(id);
      return { titles, failed, unavailable: true };
    }
  }

  async function readTitles(ids, signal) {
    return (await readTitleDetails(ids, signal)).titles;
  }

  function readCachedListMetadata(header) {
    if (!sessionProjectionCache || typeof sessionProjectionCache.cachedSnapshot !== 'function' || !header) return undefined;
    try {
      const snap = sessionProjectionCache.cachedSnapshot(header, ['sessionListMetadata']);
      if (snap?.values?.sessionListMetadata) return snap.values.sessionListMetadata;
    } catch {}
    try {
      const snap = sessionProjectionCache.cachedSnapshot(header);
      if (snap?.values?.sessionListMetadata) return snap.values.sessionListMetadata;
    } catch {}
    return undefined;
  }

  function readLiveListMetadata(live) {
    if (!live) return undefined;
    if (sessionProjections && typeof sessionProjections.snapshot === 'function') {
      try {
        const snap = sessionProjections.snapshot(live, ['sessionListMetadata']);
        if (snap?.values?.sessionListMetadata) return snap.values.sessionListMetadata;
      } catch {}
    }
    return undefined;
  }

  function resolveActivity(record, titleEntry) {
    const header = record?.header;
    const id = header?.id;
    const createdAt = Number(header?.createdAt ?? 0) || 0;
    const live = id ? (sessionsService?.get?.(id) ?? agentsService?.get?.(id)?.session) : undefined;

    // 1. Authoritative DSH projection metadata (live or cached): lastPromptAt / blank.
    const liveMeta = readLiveListMetadata(live);
    if (liveMeta && (typeof liveMeta.lastPromptAt === 'number' || liveMeta.blank === true)) {
      const lastPrompt = typeof liveMeta.lastPromptAt === 'number' && Number.isFinite(liveMeta.lastPromptAt) ? liveMeta.lastPromptAt : 0;
      return { updatedAt: Math.max(createdAt, lastPrompt), authoritative: true };
    }
    const cachedMeta = readCachedListMetadata(header);
    if (cachedMeta && (typeof cachedMeta.lastPromptAt === 'number' || cachedMeta.blank === true)) {
      const lastPrompt = typeof cachedMeta.lastPromptAt === 'number' && Number.isFinite(cachedMeta.lastPromptAt) ? cachedMeta.lastPromptAt : 0;
      return { updatedAt: Math.max(createdAt, lastPrompt), authoritative: true };
    }

    // 2. Live in-memory events or explicit activity timestamp on record/live.
    if (Array.isArray(live?.events) && live.events.length > 0) {
      let maxEventTime = 0;
      for (const ev of live.events) {
        if (ev?.type === 'session/title') continue;
        if (typeof ev?.time === 'number' && Number.isFinite(ev.time) && ev.time > maxEventTime) maxEventTime = ev.time;
      }
      if (maxEventTime > 0) return { updatedAt: Math.max(createdAt, maxEventTime), authoritative: true };
    }
    for (const candidate of [live?.lastActivityAt, live?.updatedAt, record?.lastActivityAt, record?.updatedAt, header?.updatedAt]) {
      if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
        return { updatedAt: Math.max(createdAt, candidate), authoritative: true };
      }
    }

    // 3. Fallback when projection cache/activity metadata is unavailable.
    const titleUpdated = typeof titleEntry?.updatedAt === 'number' && Number.isFinite(titleEntry.updatedAt) ? titleEntry.updatedAt : 0;
    return { updatedAt: Math.max(createdAt, titleUpdated), authoritative: false };
  }

  function liveStateFor(sessionId) {
    const agent = agentsService?.get?.(sessionId);
    const live = sessionsService?.get?.(sessionId) ?? agent?.session;
    let retainMainView = Number(live?.retainedBy?.mainView ?? agent?.session?.retainedBy?.mainView ?? 0) || 0;
    try {
      const info = sessionsService?.retainInfo?.(sessionId)?.getSnapshot?.()?.retainedBy?.mainView;
      if (typeof info === 'number' && info > retainMainView) retainMainView = info;
    } catch {}
    if (!live && !agent && retainMainView <= 0) return {};
    const running = agent?.status === 'running' || agent?.busy === true
      || agent?.phase?.kind === 'maintenance' || agent?.inbox?.hasPending === true
      || live?.running === true || live?.status === 'running' || live?.status === 'ongoing';
    return {
      running,
      ...(retainMainView > 0 ? { retainedBy: { mainView: retainMainView } } : {}),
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
    const checkScope = captureScope?.(false);
    const favorites = getFavorites();
    const filteredIds = favoritesOnly ? ids.filter((id) => favorites.has(id)) : ids;
    const records = await loadMetadata(filteredIds, signal);
    checkScope?.();
    const needsFullTitles = Boolean(dateFrom || dateTo || sort === 'updatedDesc' || sort === 'updatedAsc' || sort === 'titleAsc');
    const buildRow = (r, titles, failedTitles) => {
      const id = r.header.id;
      const t = titles.get(id);
      const activity = resolveActivity(r, t);
      const owner = workspaceId === ALL_PROJECTS_ID ? workspaceOfSession(id) : null;
      return {
        sessionId: id,
        workspaceId: owner ? owner.id : workspaceId,
        ...(owner ? { projectTitle: owner.title } : {}),
        title: t?.title ?? '',
        createdAt: r.header.createdAt ?? 0,
        updatedAt: activity.updatedAt,
        activityAuthoritative: activity.authoritative,
        ...(failedTitles?.has(id) ? { titleFailed: true } : {}),
        live: Boolean(r.live),
        persisted: Boolean(r.persisted),
        favorite: favorites.has(id),
        ...liveStateFor(id),
      };
    };
    let allItems;
    if (needsFullTitles) {
      const { titles, failed } = await readTitleDetails(records.map((r) => r.header.id), signal);
      checkScope?.();
      allItems = records.map((r) => buildRow(r, titles, failed))
        .filter((it) => matchesDateRange(it.updatedAt || it.createdAt, dateFrom, dateTo));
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
      const { titles, failed } = await readTitleDetails(slice.map((r) => r.header.id), signal);
      checkScope?.();
      items = slice.map((r) => buildRow(r, titles, failed));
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
    getFavorites,
    liveStateFor,
    resolveActivity,
    sortItems,
    readTitles,
    readTitleDetails,
    loadMetadata,
    listArchived,
    listUnarchived,
  };
}
