import { loadSessionQueryLibrary } from '../../core/session-query-library.js';
import {
  SCAN_GLOBAL_DEFAULT_LIMIT,
  SCAN_SESSION_DEFAULT_LIMIT,
  SearchError,
  compileSearchQuery,
  decodeCursor,
  encodeCursor,
  normalizeTerm,
  requestFingerprint,
  scanSessionRecords,
} from './scan.js';
import { SCAN_GLOBAL_METHOD, SCAN_SESSION_METHOD, registerSessionSearchRpc } from './rpc.js';

/**
 * Host runtime for the session-search component.
 *
 * Reads only, through the native `sessionQuery` service: point observations
 * (`observeSession`, disposed in the same request) over the live-preferred
 * logical corpus. No provider is mounted, no index is opened, nothing is
 * written back, and the global `sessionQuery`/`SessionController` wiring is
 * never touched.
 *
 * Cursors are stateless positions bound to the normalized request: no server
 * state, no TTL, nothing to close. Every observation lease is disposed in a
 * `finally` before the page resolves; toggling the component off aborts
 * in-flight requests through the host scope signal.
 */
export const SCAN_TIME_BUDGET_MS = 1500;
export const SCAN_GLOBAL_MAX_SESSIONS_PER_CALL = 25;

const tick = () => new Promise((resolve) => setImmediate(resolve));

function throwIfClientAborted(signal) {
  if (signal?.aborted === true) {
    throw new SearchError('search/cancelled', 'the search was cancelled', { reason: signal.reason });
  }
}

function mapObservationError(sessionId, error, signal) {
  if (signal?.aborted === true || error?.code === 'SESSION_QUERY_ABORTED') {
    throwIfClientAborted(signal);
    return new SearchError('search/cancelled', 'the search was cancelled');
  }
  if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
    return new SearchError('search/not-found', `session "${sessionId}" was not found`);
  }
  if (error?.code === 'SESSION_QUERY_CORRUPT_SESSION') {
    return new SearchError('search/unavailable', `session "${sessionId}" could not be read`);
  }
  return new SearchError('search/unavailable', `session "${sessionId}" is unavailable`);
}

export const SEARCH_QUERY_VERSION = 2;
// Global cursor indices now address the immutable request, not a filtered list.
const GLOBAL_CURSOR_VERSION = 3;

export function fingerprintSessionRequest({ sessionId, term }) {
  return requestFingerprint({ v: SEARCH_QUERY_VERSION, endpoint: SCAN_SESSION_METHOD, sessionId, term });
}

export function fingerprintGlobalRequest({ ids, term }) {
  return requestFingerprint({ v: GLOBAL_CURSOR_VERSION, endpoint: SCAN_GLOBAL_METHOD, ids, term });
}

/**
 * Build scan records from one atomic observation in a single pass.
 *
 * Surface classification comes from the native fold (`buildSessionEventRecords`,
 * required to distinguish current from shadowed pre-compaction messages);
 * the event payload is read by log position (`events[seq]`), so no second
 * copy of the log and no match array are ever materialized.
 */
export function recordsFromObservation(sessionId, events, buildSessionEventRecords) {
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

export function createSessionSearchHost({
  sessionQuery,
  workspaceRegistry,
  buildSessionEventRecords,
  timeBudgetMs = SCAN_TIME_BUDGET_MS,
  maxSessionsPerCall = SCAN_GLOBAL_MAX_SESSIONS_PER_CALL,
  now = () => Date.now(),
  lifetimeSignal,
} = {}) {
  let frozenArchiveIds;
  let frozenArchiveSet;
  function readArchived() {
    try {
      const ids = workspaceRegistry?.archivedSessionIds;
      if (ids !== undefined && ids === frozenArchiveIds) return frozenArchiveSet;
      if (!Array.isArray(ids)) throw new TypeError('expected archive id array');
      const archived = new Set();
      for (const id of ids) {
        if (typeof id !== 'string' || id.length === 0) throw new TypeError('invalid archive id');
        archived.add(id);
      }
      if (Object.isFrozen(ids)) {
        frozenArchiveIds = ids;
        frozenArchiveSet = archived;
      }
      return archived;
    } catch {
      throw new SearchError('search/unavailable', 'the native archive state is unavailable', { systemic: true });
    }
  }
  function requireUnarchived(id) {
    if (readArchived().has(id)) {
      throw new SearchError('search/not-found', `session "${id}" was not found`);
    }
  }
  if (!sessionQuery || typeof sessionQuery.observeSession !== 'function') {
    throw new Error('session-search requires the native sessionQuery service');
  }
  if (typeof buildSessionEventRecords !== 'function') {
    throw new Error('session-search requires the native surface classifier');
  }

  // Weak keys follow DSH's own immutable cuts. Unlike a session-id cache this
  // neither pins cold sessions nor reuses a fold after a log replacement.
  const folded = new WeakMap();
  function recordsAt(id, observation) {
    if (!observation || !Array.isArray(observation.events)) {
      throw new SearchError('search/unavailable', 'the session observation contract was violated', { systemic: true });
    }
    const events = observation.events;
    let records = folded.get(events);
    if (!records) { records = recordsFromObservation(id, events, buildSessionEventRecords); folded.set(events, records); }
    return records;
  }
  const combine = (signal) => lifetimeSignal === undefined || signal === undefined
    ? (signal ?? lifetimeSignal)
    : AbortSignal.any([signal, lifetimeSignal]);

  async function observe(sessionId, signal) {
    let observation;
    try {
      observation = await sessionQuery.observeSession(sessionId, { signal, projectionMode: 'none' });
    } catch (error) {
      throw mapObservationError(sessionId, error, signal);
    }
    return observation;
  }

  function dispose(observation) {
    try {
      observation?.[Symbol.dispose]?.();
    } catch {}
  }

  async function scanSessionPage(payload, signal) {
    const term = normalizeTerm(payload.term);
    const limit = payload.limit ?? SCAN_SESSION_DEFAULT_LIMIT;
    const fingerprint = fingerprintSessionRequest({ sessionId: payload.sessionId, term, limit });
    const resume = payload.cursor === undefined ? null : decodeCursor(payload.cursor, fingerprint);
    const pattern = compileSearchQuery(term);
    const combined = combine(signal);
    throwIfClientAborted(combined);
    requireUnarchived(payload.sessionId);
    const observation = await observe(payload.sessionId, combined);
    try {
      throwIfClientAborted(combined);
      requireUnarchived(payload.sessionId);
      const records = recordsAt(payload.sessionId, observation);
      const { items, nextResume } = await scanSessionRecords(records, {
        pattern,
        resume,
        limit,
        signal: combined,
        deadlineMs: now() + timeBudgetMs,
      });
      throwIfClientAborted(combined);
      requireUnarchived(payload.sessionId);
      return {
        items,
        ...(nextResume ? { nextCursor: encodeCursor({ fp: fingerprint, ...nextResume }) } : {}),
      };
    } finally {
      dispose(observation);
    }
  }

  async function knownGlobalSessions(ids, signal) {
    if (ids.length === 0) return new Set();
    let records;
    try {
      records = await sessionQuery.filterSessions([{ kind: 'id', values: ids }], signal);
    } catch (error) {
      if (signal?.aborted === true || error?.code === 'SESSION_QUERY_ABORTED') {
        throw new SearchError('search/cancelled', 'the search was cancelled');
      }
      throw new SearchError('search/unavailable', 'the session list is unavailable');
    }
    return new Set((records ?? []).map((record) => record?.header?.id));
  }

  async function scanGlobalPage(payload, signal) {
    const term = normalizeTerm(payload.term);
    const limit = payload.limit ?? SCAN_GLOBAL_DEFAULT_LIMIT;
    const fingerprint = fingerprintGlobalRequest({ ids: payload.ids, term, limit });
    const cursor = payload.cursor === undefined ? null : decodeCursor(payload.cursor, fingerprint);
    if (cursor?.resume !== undefined && cursor?.resume !== null
      && (typeof cursor.resume !== 'object'
        || !Number.isSafeInteger(cursor.resume.seq) || cursor.resume.seq < 0
        || !Number.isSafeInteger(cursor.resume.block) || cursor.resume.block < 0
        || !Number.isSafeInteger(cursor.resume.index) || cursor.resume.index < 0
        || !Number.isSafeInteger(cursor.resume.ordinal) || cursor.resume.ordinal < 0)) {
      throw new SearchError('search/invalid-cursor', 'the search cursor carries invalid coordinates');
    }
    const pattern = compileSearchQuery(term);
    const combined = combine(signal);
    throwIfClientAborted(combined);

    // Anchor continuations to the original ordered batch, including entries
    // that may disappear from the eligible set between calls.
    const startIndex = cursor?.index ?? 0;
    const resume = cursor?.resume ?? null;
    const archivedAtStart = readArchived();
    const candidates = payload.ids.slice(startIndex).filter(id => !archivedAtStart.has(id));
    const known = await knownGlobalSessions(candidates, combined);
    throwIfClientAborted(combined);

    const deadlineMs = now() + timeBudgetMs;
    const items = [];
    const unreadable = [];
    let scanned = 0;
    let attempts = 0;
    const overBudget = () => attempts >= 1 && (attempts >= maxSessionsPerCall || now() >= deadlineMs);
    function finish(nextIndex, nextResume = null) {
      throwIfClientAborted(combined);
      const archived = readArchived();
      const complete = nextIndex >= payload.ids.length;
      return {
        items: items.filter(item => !archived.has(item.sessionId)),
        scannedSessions: scanned,
        complete,
        unreadable: unreadable.filter(item => !archived.has(item.sessionId)),
        ...(!complete ? { nextCursor: encodeCursor({ fp: fingerprint, index: nextIndex, ...(nextResume ? { resume: nextResume } : {}) }) } : {}),
      };
    }
    let index = startIndex;
    for (; index < payload.ids.length; index++) {
      if (overBudget()) break;
      throwIfClientAborted(combined);
      const sessionId = payload.ids[index];
      if (!known.has(sessionId) || readArchived().has(sessionId)) continue;
      const sessionResume = index === startIndex ? resume : null;
      if (sessionResume === null) attempts += 1;
      let observation;
      try {
        observation = await observe(sessionId, combined);
      } catch (error) {
        if (error instanceof SearchError && error.code === 'search/cancelled') throw error;
        if (error instanceof SearchError && error.code === 'search/not-found') continue;
        unreadable.push({ sessionId, code: error instanceof SearchError ? error.code : 'search/unavailable' });
        continue;
      }
      try {
        throwIfClientAborted(combined);
        if (readArchived().has(sessionId)) continue;
        const records = recordsAt(sessionId, observation);
        const page = await scanSessionRecords(records, {
          pattern,
          resume: sessionResume,
          limit: 1,
          signal: combined,
          deadlineMs,
        });
        throwIfClientAborted(combined);
        if (readArchived().has(sessionId)) continue;
        scanned += 1;
        if (page.items.length > 0) {
          items.push({ sessionId, snippet: page.items[0].snippet });
          if (items.length >= limit) return finish(index + 1);
        } else if (page.nextResume) {
          return finish(index, page.nextResume);
        }
      } catch (error) {
        if (signal?.aborted === true || combined?.aborted === true || error?.name === 'AbortError'
          || (error instanceof SearchError && error.code === 'search/cancelled')) {
          throw error instanceof SearchError && error.code === 'search/cancelled'
            ? error
            : new SearchError('search/cancelled', 'the search was cancelled');
        }
        if (error instanceof SearchError && (error.details?.systemic === true
          || error.code === 'search/invalid-cursor'
          || error.code === 'search/stale-cursor'
          || error.code === 'search/invalid-term')) {
          throw error;
        }
        unreadable.push({ sessionId, code: error instanceof SearchError ? error.code : 'search/unavailable' });
        continue;
      } finally {
        dispose(observation);
      }
      await tick();
    }
    return finish(index);
  }

  return { scanSessionPage, scanGlobalPage };
}

export async function installSessionSearch(ctx, overrides = {}) {
  const sessionQuery = overrides.sessionQuery ?? ctx.get('sessionQuery');
  const connection = overrides.connection ?? ctx.get('connection');
  const workspaceRegistry = ctx.get('workspaceRegistry');
  if (!sessionQuery) throw new Error('session-search requires the native sessionQuery service');
  if (!connection) throw new Error('session-search requires the connection service');
  const queryLib = overrides.queryLib
    ?? await loadSessionQueryLibrary(ctx.loader);
  const lifetime = new AbortController();
  ctx.effect(() => () => {
    lifetime.abort(new Error('session-search was unloaded'));
  }, 'spig-dsh-toolkit: session-search lifetime');
  const host = createSessionSearchHost({
    sessionQuery,
    workspaceRegistry,
    buildSessionEventRecords: queryLib.buildSessionEventRecords,
    timeBudgetMs: overrides.timeBudgetMs,
    maxSessionsPerCall: overrides.maxSessionsPerCall,
    lifetimeSignal: lifetime.signal,
  });
  registerSessionSearchRpc(ctx, connection, host);
  return host;
}
