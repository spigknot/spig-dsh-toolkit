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
import { dirname, join } from 'node:path';
import { defaultSafePath, defaultTrashPath, readHiddenSessionIds } from '../../core/trash-registry.js';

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

const EMPTY_SET = new Set();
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

export function fingerprintSessionRequest({ sessionId, term }) {
  return requestFingerprint({ v: SEARCH_QUERY_VERSION, endpoint: SCAN_SESSION_METHOD, sessionId, term });
}

export function fingerprintGlobalRequest({ ids, term }) {
  return requestFingerprint({ v: SEARCH_QUERY_VERSION, endpoint: SCAN_GLOBAL_METHOD, ids, term });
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
  buildSessionEventRecords,
  timeBudgetMs = SCAN_TIME_BUDGET_MS,
  maxSessionsPerCall = SCAN_GLOBAL_MAX_SESSIONS_PER_CALL,
  now = () => Date.now(),
  lifetimeSignal,
  hiddenSessionIds = () => EMPTY_SET,
} = {}) {
  const isHidden = (id) => {
    try { return hiddenSessionIds()?.has?.(id) === true; } catch { return false; }
  };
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
    throwIfClientAborted(signal);
    // Archive Manager trash: hidden sessions are never opened by search.
    if (isHidden(payload.sessionId)) {
      throw new SearchError('search/not-found', `session "${payload.sessionId}" was not found`);
    }
    const observation = await observe(payload.sessionId, combined);
    try {
      throwIfClientAborted(signal);
      const records = recordsAt(payload.sessionId, observation);
      const { items, nextResume } = await scanSessionRecords(records, {
        pattern,
        resume,
        limit,
        signal: combined,
        deadlineMs: now() + timeBudgetMs,
      });
      return {
        items,
        ...(nextResume ? { nextCursor: encodeCursor({ fp: fingerprint, ...nextResume }) } : {}),
      };
    } finally {
      dispose(observation);
    }
  }

  async function eligibleGlobalSessions(ids, signal) {
    let records;
    try {
      records = await sessionQuery.filterSessions([{ kind: 'id', values: ids }], signal);
    } catch (error) {
      if (signal?.aborted === true || error?.code === 'SESSION_QUERY_ABORTED') {
        throw new SearchError('search/cancelled', 'the search was cancelled');
      }
      throw new SearchError('search/unavailable', 'the session list is unavailable');
    }
    const byId = new Map((records ?? []).map((record) => [record?.header?.id, record]));
    const eligible = [];
    for (const id of ids) {
      // Every listed session is searchable, whatever its origin: real corpora
      // keep working conversations in delegationDepth=1 subagent sessions,
      // and the sidebar lists them. Excluding them emptied global search
      // while titles still matched (regression, Dec 2026).
      const record = byId.get(id);
      if (!record) continue;
      // Sessions in the Archive Manager trash weigh nothing: dropped before any read.
      if (isHidden(record.header.id)) continue;
      eligible.push(record.header.id);
    }
    return eligible;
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
    throwIfClientAborted(signal);

    const eligible = await eligibleGlobalSessions(payload.ids, combined);
    let startIndex = 0;
    let resume = null;
    if (cursor) {
      const at = Number.isSafeInteger(cursor.index) ? cursor.index : 0;
      if (eligible[at] === cursor.nextId) {
        startIndex = at;
        resume = cursor.resume ?? null;
      } else {
        const found = cursor.nextId === undefined ? -1 : eligible.indexOf(cursor.nextId);
        startIndex = found === -1 ? Math.min(at, eligible.length) : found + (cursor.resume ? 0 : 1);
        resume = found !== -1 ? (cursor.resume ?? null) : null;
      }
    }

    const deadlineMs = now() + timeBudgetMs;
    const items = [];
    const unreadable = [];
    let scanned = 0;
    let attempts = 0;
    const overBudget = () => attempts >= 1 && (attempts >= maxSessionsPerCall || now() >= deadlineMs);
    let index = startIndex;
    for (; index < eligible.length; index++) {
      if (overBudget()) break;
      throwIfClientAborted(signal);
      const sessionId = eligible[index];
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
        const records = recordsAt(sessionId, observation);
        const page = await scanSessionRecords(records, {
          pattern,
          resume: sessionResume,
          limit: 1,
          signal: combined,
          deadlineMs,
        });
        scanned += 1;
        if (page.items.length > 0) {
          items.push({ sessionId, snippet: page.items[0].snippet });
          if (items.length >= limit) {
            const done = index + 1 >= eligible.length;
            return {
              items,
              scannedSessions: scanned,
              complete: done,
              unreadable,
              ...(!done ? { nextCursor: encodeCursor({ fp: fingerprint, index: index + 1, nextId: sessionId }) } : {}),
            };
          }
        } else if (page.nextResume) {
          return {
            items,
            scannedSessions: scanned,
            complete: false,
            unreadable,
            nextCursor: encodeCursor({ fp: fingerprint, index, nextId: sessionId, resume: page.nextResume }),
          };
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
    const complete = index >= eligible.length;
    return {
      items,
      scannedSessions: scanned,
      complete,
      unreadable,
      ...(!complete ? { nextCursor: encodeCursor({ fp: fingerprint, index, nextId: eligible[index - 1] }) } : {}),
    };
  }

  return { scanSessionPage, scanGlobalPage };
}

export async function installSessionSearch(ctx, overrides = {}) {
  const sessionQuery = overrides.sessionQuery ?? ctx.get('sessionQuery');
  const connection = overrides.connection ?? ctx.get('connection');
  if (!sessionQuery) throw new Error('session-search requires the native sessionQuery service');
  if (!connection) throw new Error('session-search requires the connection service');
  const queryLib = overrides.queryLib
    ?? await ctx.loader.import('@deepseek-ai/dsh-session-query');
  const trashPath = overrides.trashPath ?? defaultTrashPath(overrides.dshHomePath);
  // Trash and Safe sessions are both skipped before any body is opened.
  const safePath = overrides.safePath ?? (overrides.trashPath ? join(dirname(overrides.trashPath), 'archive-safe.json') : defaultSafePath(overrides.dshHomePath));
  const lifetime = new AbortController();
  ctx.effect(() => () => {
    lifetime.abort(new Error('session-search was unloaded'));
  }, 'spig-dsh-toolkit: session-search lifetime');
  const host = createSessionSearchHost({
    sessionQuery,
    buildSessionEventRecords: queryLib.buildSessionEventRecords,
    timeBudgetMs: overrides.timeBudgetMs,
    maxSessionsPerCall: overrides.maxSessionsPerCall,
    lifetimeSignal: lifetime.signal,
    // Read-only view of the Archive Manager trash file (no dependency on that
    // component being mounted; a missing/corrupt file hides nothing).
    hiddenSessionIds: overrides.hiddenSessionIds ?? (() => new Set([...readHiddenSessionIds(trashPath), ...readHiddenSessionIds(safePath)])),
  });
  registerSessionSearchRpc(ctx, connection, host);
  return host;
}
