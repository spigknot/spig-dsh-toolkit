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

  async function searchArchived({ workspaceId, term: rawTerm, limit = ARCHIVE_SEARCH_DEFAULT_LIMIT, cursor: rawCursor } = {}, signal) {
    let term;
    let pattern;
    try {
      term = normalizeTerm(rawTerm);
      pattern = compileSearchQuery(term);
    } catch (err) {
      throw new TrashError('archive/bad-request', err?.message ?? 'Invalid search term.');
    }

    const combined = combine(signal);
    if (combined?.aborted === true) throw new TrashError('archive/cancelled', 'The search was cancelled.');

    // Intersect project + archived - hidden BEFORE opening any session body.
    const candidateIds = catalog.archivedIdsForProject(workspaceId);
    if (candidateIds === null) {
      throw new TrashError('archive/not-found', `Project "${workspaceId}" was not found.`);
    }
    if (candidateIds.length === 0) {
      return { items: [], scannedSessions: 0, totalCandidates: 0, complete: true, unreadable: [] };
    }

    let metadata;
    try {
      metadata = await sessionQuery.filterSessions([{ kind: 'id', values: candidateIds }], combined);
    } catch (err) {
      if (combined?.aborted === true || err?.code === 'SESSION_QUERY_ABORTED') {
        throw new TrashError('archive/cancelled', 'The search was cancelled.');
      }
      throw new TrashError('archive/unavailable', 'The session catalog is unavailable.');
    }
    const sorted = (metadata ?? []).slice().sort((a, b) => {
      const ta = Number(a?.header?.createdAt ?? 0);
      const tb = Number(b?.header?.createdAt ?? 0);
      if (tb !== ta) return tb - ta;
      return String(a?.header?.id ?? '').localeCompare(String(b?.header?.id ?? ''));
    });
    const eligible = sorted.map((r) => r.header.id);
    const metaById = new Map(sorted.map((r) => [r.header.id, r]));
    const fp = requestFingerprint({ v: 1, op: 'searchArchived', workspaceId, term, ids: eligible });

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

    for (; index < eligible.length; index++) {
      if (overBudget()) break;
      if (combined?.aborted === true) throw new TrashError('archive/cancelled', 'The search was cancelled.');
      const sessionId = eligible[index];
      const sessionResume = index === startIndex ? resume : null;
      if (sessionResume === null) attempts += 1;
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
          if (hits.length >= limit) {
            const done = index + 1 >= eligible.length;
            const items = await enrichHits(hits, workspaceId, metaById, catalog, combined);
            return {
              items,
              scannedSessions: scanned,
              totalCandidates: eligible.length,
              complete: done,
              unreadable,
              ...(!done ? { nextCursor: encodeCursor({ fp, index: index + 1 }) } : {}),
            };
          }
        } else if (page.nextResume) {
          const items = await enrichHits(hits, workspaceId, metaById, catalog, combined);
          return {
            items,
            scannedSessions: scanned,
            totalCandidates: eligible.length,
            complete: false,
            unreadable,
            nextCursor: encodeCursor({ fp, index, resume: page.nextResume }),
          };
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
    const items = await enrichHits(hits, workspaceId, metaById, catalog, combined);
    return {
      items,
      scannedSessions: scanned,
      totalCandidates: eligible.length,
      complete,
      unreadable,
      ...(!complete ? { nextCursor: encodeCursor({ fp, index }) } : {}),
    };
  }

  return { searchArchived };
}

async function enrichHits(hits, workspaceId, metaById, catalog, signal) {
  if (hits.length === 0) return [];
  const titles = await catalog.readTitles(hits.map((h) => h.sessionId), signal);
  return hits.map((h) => {
    const meta = metaById.get(h.sessionId);
    const t = titles.get(h.sessionId);
    const owner = workspaceId === '__all__' ? catalog.workspaceOfSession(h.sessionId) : null;
    return {
      sessionId: h.sessionId,
      workspaceId: owner ? owner.id : workspaceId,
      ...(owner ? { projectTitle: owner.title } : {}),
      title: t?.title ?? '',
      snippet: h.snippet,
      createdAt: meta?.header?.createdAt ?? 0,
      updatedAt: t?.updatedAt ?? meta?.header?.createdAt ?? 0,
    };
  });
}
