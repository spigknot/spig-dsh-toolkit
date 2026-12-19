import {
  SCAN_GLOBAL_DEFAULT_LIMIT,
  SCAN_GLOBAL_MAX_LIMIT,
  SearchError,
  compileSearchQuery,
  decodeCursor,
  encodeCursor,
  normalizeTerm,
  requestFingerprint,
  scanSessionRecords,
} from '../../core/session-scan.js';
import { TrashError } from '../../core/trash-registry.js';
import { VALID_SORTS } from './catalog.js';
import { matchesDateRange, validDateRange } from './idle.js';

export const ARCHIVE_SEARCH_DEFAULT_LIMIT = SCAN_GLOBAL_DEFAULT_LIMIT;
export const ARCHIVE_SEARCH_MAX_LIMIT = SCAN_GLOBAL_MAX_LIMIT;
export const ARCHIVE_SEARCH_TIME_BUDGET_MS = 1500;
export const ARCHIVE_SEARCH_MAX_SESSIONS_PER_CALL = 25;

const tick = () => new Promise((resolve) => setImmediate(resolve));

function recordsFromObservation(sessionId, events, buildSessionEventRecords) {
  const records = [];
  for (const record of buildSessionEventRecords(sessionId, events)) {
    if (record.type !== 'user/message' && record.type !== 'assistant/message') continue;
    if (record.surface !== 'current' && record.surface !== 'shadowed') continue;
    const event = events[record.seq];
    if (!event || event.seq !== record.seq) continue;
    if (record.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue;
      records.push({
        seq: record.seq, type: record.type, surface: record.surface,
        sourceKind: 'user', content: event.data?.content,
      });
    } else {
      records.push({
        seq: record.seq, type: record.type, surface: record.surface,
        sourceKind: 'model', content: event.data?.message?.content,
      });
    }
  }
  return records;
}

function dispose(observation) {
  try { observation?.[Symbol.dispose]?.(); } catch {}
}

export function createArchiveSearch({
  catalog,
  captureScope,
  sessionQuery,
  buildSessionEventRecords,
  timeBudgetMs = ARCHIVE_SEARCH_TIME_BUDGET_MS,
  maxSessionsPerCall = ARCHIVE_SEARCH_MAX_SESSIONS_PER_CALL,
  now = () => Date.now(),
  lifetimeSignal,
} = {}) {
  if (!catalog) throw new Error('archive-manager search requires catalog');
  if (!sessionQuery || typeof sessionQuery.observeSession !== 'function') {
    throw new Error('archive-manager search requires sessionQuery.observeSession');
  }
  if (typeof buildSessionEventRecords !== 'function') {
    throw new Error('archive-manager search requires buildSessionEventRecords');
  }

  const folded = new WeakMap();
  const combine = (signal) => lifetimeSignal === undefined || signal === undefined
    ? (signal ?? lifetimeSignal)
    : AbortSignal.any([signal, lifetimeSignal]);

  // `scope` is a trusted snapshot built by the host (folder/subtree/all-folders
  // or Trash), never part of the RPC payload. Scoped and archived searches
  // share the same bounded body scanner.
  async function searchArchived({ workspaceId, term: rawTerm, limit = ARCHIVE_SEARCH_DEFAULT_LIMIT, cursor: rawCursor, dateFrom = '', dateTo = '', favoritesOnly = false, sort = 'createdDesc' } = {}, signal, scope) {
    const scopeKind = scope ? (scope.kind ?? 'folder') : null;
    let term;
    let pattern;
    try {
      term = normalizeTerm(rawTerm);
      pattern = compileSearchQuery(term);
    } catch (err) {
      throw new TrashError('archive/bad-request', err?.message ?? 'Invalid search term.');
    }
    if (!scope) {
      if (typeof dateFrom !== 'string' || typeof dateTo !== 'string' || !validDateRange(dateFrom, dateTo)) {
        throw new TrashError('archive/bad-request', 'Invalid date range.');
      }
      if (typeof sort !== 'string' || !VALID_SORTS.has(sort)) {
        throw new TrashError('archive/bad-request', 'Invalid sort order.');
      }
    }

    const combined = combine(signal);
    if (combined?.aborted === true) throw new TrashError('archive/cancelled', 'The search was cancelled.');

    // Resolve membership BEFORE opening a body. Scoped snapshots already have
    // titles and ordering, including entries whose logs are currently offline.
    const check = captureScope?.(scopeKind);
    let metaById;
    let preloadedTitles = null;
    if (scope) {
      metaById = new Map(scope.items.map(item => [item.sessionId, item]));
    } else {
      const candidateIds = catalog.archivedIdsForProject(workspaceId);
      if (candidateIds === null) throw new TrashError('archive/not-found', `Project "${workspaceId}" was not found.`);
      const favorites = catalog.getFavorites?.() ?? new Set();
      const scopedIds = favoritesOnly ? candidateIds.filter((id) => favorites.has(id)) : candidateIds;
      const records = await catalog.loadMetadata(scopedIds, combined);
      check?.();
      const needsFilterOrSort = Boolean(dateFrom || dateTo || (sort && sort !== 'createdDesc'));
      if (needsFilterOrSort) {
        preloadedTitles = await catalog.readTitles(records.map((r) => r.header.id), combined);
        check?.();
        const sortable = records.map((r) => {
          const id = r.header.id;
          const t = preloadedTitles.get(id);
          const activity = catalog.resolveActivity ? catalog.resolveActivity(r, t) : { updatedAt: t?.updatedAt ?? r.header.createdAt ?? 0 };
          return {
            sessionId: id,
            title: t?.title ?? '',
            createdAt: r.header.createdAt ?? 0,
            updatedAt: activity.updatedAt,
            record: r,
          };
        }).filter((it) => matchesDateRange(it.updatedAt || it.createdAt, dateFrom, dateTo));
        if (typeof catalog.sortItems === 'function') catalog.sortItems(sortable, sort);
        metaById = new Map(sortable.map((it) => [it.sessionId, it.record]));
      } else {
        metaById = new Map(records.map((r) => [r.header.id, r]));
      }
    }
    const eligible = [...metaById.keys()];
    const fp = scopeKind === 'trash'
      ? requestFingerprint({ op: 'trash', term, entries: scope.items.map(e => [e.entryId, e.revision, e.state ?? '']) })
      : scopeKind === 'folder'
        ? requestFingerprint({ op: 'folder', folderId: scope.id, term, entries: scope.items.map(e => [e.entryId, e.revision, e.folderId ?? '', e.description ?? '']) })
        : requestFingerprint({ v: 1, op: 'searchArchived', workspaceId, term, ids: eligible, dateFrom, dateTo, favoritesOnly: Boolean(favoritesOnly), sort });

    let startIndex = 0;
    let resume = null;
    if (rawCursor !== undefined) {
      let decoded;
      try {
        decoded = decodeCursor(rawCursor, fp);
      } catch (err) {
        throw new TrashError(err?.code === 'search/stale-cursor' ? 'archive/stale' : 'archive/bad-cursor', 'Invalid or stale search cursor.');
      }
      if (!Number.isSafeInteger(decoded.index) || decoded.index < 0 || decoded.index > eligible.length) {
        throw new TrashError('archive/bad-cursor', 'Invalid search cursor.');
      }
      startIndex = decoded.index;
      resume = decoded.resume ?? null;
    }

    const deadlineMs = now() + timeBudgetMs;
    const hits = [];
    const unreadable = [];
    let scanned = 0;
    let attempts = 0;
    const overBudget = () => attempts >= 1 && (attempts >= maxSessionsPerCall || now() >= deadlineMs);
    let index = startIndex;

    let nextResume;
    for (; index < eligible.length; index++) {
      if (hits.length >= limit || overBudget()) break;
      if (combined?.aborted === true) throw new TrashError('archive/cancelled', 'The search was cancelled.');
      const sessionId = eligible[index];
      const sessionResume = index === startIndex ? resume : null;
      if (sessionResume === null) attempts += 1;
      check?.();
      if (scope) {
        const item = metaById.get(sessionId);
        const text = scopeKind === 'trash'
          ? `${item.title ?? ''}`
          : `${item.title ?? ''}\n${item.description ?? ''}`;
        pattern.primary.lastIndex = 0;
        if (pattern.primary.test(text) && pattern.filters.every((re) => { re.lastIndex = 0; return re.test(text); })) {
          hits.push({ sessionId });
          scanned += 1;
          continue;
        }
      }
      let observation;
      try {
        observation = await sessionQuery.observeSession(sessionId, { signal: combined, projectionMode: 'none' });
      } catch (err) {
        if (combined?.aborted === true || err?.code === 'SESSION_QUERY_ABORTED') {
          throw new TrashError('archive/cancelled', 'The search was cancelled.');
        }
        if (err?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') continue;
        unreadable.push({ sessionId, code: 'archive/unavailable' });
        continue;
      }
      try {
        const events = observation?.events;
        if (!Array.isArray(events)) throw new TrashError('archive/unavailable', 'Invalid session observation.');
        let records = folded.get(events);
        if (!records) {
          records = recordsFromObservation(sessionId, events, buildSessionEventRecords);
          folded.set(events, records);
        }
        const page = await scanSessionRecords(records, {
          pattern,
          resume: sessionResume,
          limit: 1,
          signal: combined,
          deadlineMs,
        });
        scanned += 1;
        if (page.items.length > 0) {
          hits.push({ sessionId, snippet: page.items[0].snippet });
        } else if (page.nextResume) {
          nextResume = page.nextResume;
          break;
        }
      } catch (err) {
        if (combined?.aborted === true || err?.name === 'AbortError' || (err instanceof SearchError && err.code === 'search/cancelled')) {
          throw new TrashError('archive/cancelled', 'The search was cancelled.');
        }
        if (err instanceof TrashError && err.code === 'archive/cancelled') throw err;
        unreadable.push({ sessionId, code: 'archive/unavailable' });
      } finally {
        dispose(observation);
      }
      await tick();
    }

    const complete = index >= eligible.length;
    check?.();
    const items = scope
      ? hits.map(hit => ({ ...metaById.get(hit.sessionId), ...hit }))
      : await enrichHits(hits, workspaceId, metaById, catalog, combined, preloadedTitles);
    check?.();
    return {
      items,
      scannedSessions: scanned,
      totalCandidates: eligible.length,
      complete,
      unreadable,
      ...(!complete ? { nextCursor: encodeCursor({ fp, index, resume: nextResume }) } : {}),
    };
  }

  return { searchArchived };
}

async function enrichHits(hits, workspaceId, metaById, catalog, signal, preloadedTitles = null) {
  if (hits.length === 0) return [];
  const titles = preloadedTitles ?? await catalog.readTitles(hits.map((h) => h.sessionId), signal);
  const favorites = catalog.getFavorites?.() ?? new Set();
  return hits.map((h) => {
    const meta = metaById.get(h.sessionId);
    const t = titles.get(h.sessionId);
    const activity = catalog.resolveActivity ? catalog.resolveActivity(meta, t) : { updatedAt: t?.updatedAt ?? meta?.header?.createdAt ?? 0 };
    const owner = workspaceId === '__all__' ? catalog.workspaceOfSession(h.sessionId) : null;
    return {
      sessionId: h.sessionId,
      workspaceId: owner ? owner.id : workspaceId,
      ...(owner ? { projectTitle: owner.title } : {}),
      title: t?.title ?? '',
      snippet: h.snippet,
      createdAt: meta?.header?.createdAt ?? 0,
      updatedAt: activity.updatedAt,
      favorite: favorites.has(h.sessionId),
      ...(catalog.liveStateFor ? catalog.liveStateFor(h.sessionId) : {}),
    };
  });
}
