import { TrashError } from '../../core/trash-registry.js';
import { isSessionArtifactMissing, listStoredHeaders } from './physical-delete.js';

export const CACHE_REBUILD_MAX_BATCH = 20;

export function cacheIdentity(header) {
  return JSON.stringify([
    header?.version ?? null,
    header?.createdAt ?? null,
    header?.cwd ?? null,
    Boolean(header?.isSeeded),
  ]);
}

/**
 * DSH 0.3 split the persisted projection cache: `sessionData` decodes stored rows and opens
 * a log, while the cache only stores checkpoints. Present both behind the two operations
 * this component needs. Hosts that still own them are returned unchanged.
 */
export function adaptProjectionCache(cache, sessionData) {
  if (!cache || typeof cache.cachedSnapshot === 'function') return cache;
  if (typeof cache.write !== 'function' || typeof sessionData?.getStatesFromCache !== 'function'
    || typeof sessionData.open !== 'function') return cache;
  return {
    requireTable: () => cache.requireTable(),
    write: (session) => cache.write(session),
    cachedSnapshot(header, keys) {
      const decoded = sessionData.getStatesFromCache(header, keys);
      return decoded && { asOfSeq: decoded.asOfSeq, values: decoded.states };
    },
    async coldSnapshot(sessionId) {
      const data = await sessionData.open(sessionId, { mode: 'read' });
      // A read appends in-memory closers to an interrupted turn. Never checkpoint past the stored log.
      if (data.persistedEventCount !== undefined && Number(data.persistedEventCount) !== Number(data.seq)) {
        throw new Error('The last turn was interrupted. Open the session once before rebuilding its list cache.');
      }
      await cache.write({
        id: sessionId,
        header: data.header,
        inheritedEventCount: data.inheritedEventCount,
        readonlyView: () => data,
      });
    },
  };
}

function hasUsableCache(cache, header) {
  try {
    const snap = cache.cachedSnapshot?.(header);
    return snap !== undefined && snap !== null;
  } catch {
    return false;
  }
}

function isEligibleHeader(header) {
  if (!header || typeof header.id !== 'string' || header.id.length === 0) return false;
  if (header.origin === 'subagent' || header.origin === 'side') return false;
  return true;
}

export function createCacheRebuilder({
  sessionPersistence = null,
  sessionProjectionCache = null,
} = {}) {
  const supported = Boolean(
    sessionPersistence
    && typeof sessionPersistence.list === 'function'
    && typeof sessionPersistence.open === 'function'
    && sessionProjectionCache
    && typeof sessionProjectionCache.cachedSnapshot === 'function'
    && typeof sessionProjectionCache.coldSnapshot === 'function',
  );

  async function diagnoseCaches() {
    if (!supported) {
      return { supported: false, count: 0, items: [] };
    }
    const headers = await listStoredHeaders(sessionPersistence);
    const items = [];
    for (const header of headers) {
      if (!isEligibleHeader(header)) continue;
      if (hasUsableCache(sessionProjectionCache, header)) continue;
      items.push({
        sessionId: header.id,
        identity: cacheIdentity(header),
      });
    }
    return { supported: true, count: items.length, items };
  }

  async function readHeaderDirect(sessionId) {
    if (typeof sessionPersistence.stat === 'function') {
      const st = await sessionPersistence.stat(sessionId);
      if (st?.header) return st.header;
    }
    const all = await listStoredHeaders(sessionPersistence);
    return all.find((h) => h.id === sessionId);
  }

  async function rebuildCaches({ items } = {}) {
    if (!supported) {
      throw new TrashError('archive/unavailable', 'List cache rebuild is not supported by this host.');
    }
    if (!Array.isArray(items) || items.length === 0 || items.length > CACHE_REBUILD_MAX_BATCH) {
      throw new TrashError('archive/bad-request', `items must contain 1 to ${CACHE_REBUILD_MAX_BATCH} entries.`);
    }
    const unique = [...new Map(items.map((it) => [it.sessionId, it])).values()];
    const rebuiltSessionIds = [];
    const skippedSessionIds = [];
    const missingSourceSessionIds = [];
    const failures = [];

    for (const item of unique) {
      let stage = 'lookup';
      try {
        const header = await readHeaderDirect(item.sessionId);
        if (!header) {
          if (await isSessionArtifactMissing(sessionPersistence, item.sessionId)) {
            missingSourceSessionIds.push(item.sessionId);
            skippedSessionIds.push(item.sessionId);
          } else {
            throw new Error('Source log exists, but its session header could not be read.');
          }
          continue;
        }
        if (cacheIdentity(header) !== item.identity || !isEligibleHeader(header) || hasUsableCache(sessionProjectionCache, header)) {
          skippedSessionIds.push(item.sessionId);
          continue;
        }
        stage = 'read';
        const handle = await sessionPersistence.open(item.sessionId, 'read');
        let source;
        try {
          const { events } = await handle.read(0);
          source = {
            meta: handle.header ?? header,
            inheritedEventCount: handle.inheritedEventCount ?? 0,
            events: events ?? [],
          };
        } finally {
          await handle.close();
        }
        stage = 'lookup';
        const current = await readHeaderDirect(item.sessionId);
        if (!current || cacheIdentity(current) !== item.identity || cacheIdentity(source.meta) !== item.identity) {
          skippedSessionIds.push(item.sessionId);
          continue;
        }
        stage = 'save';
        if (sessionProjectionCache.coldSnapshot.length === 1) {
          await sessionProjectionCache.coldSnapshot(item.sessionId);
        } else {
          await sessionProjectionCache.coldSnapshot(source.meta, source.inheritedEventCount, source.events);
        }
        rebuiltSessionIds.push(item.sessionId);
      } catch (error) {
        failures.push({ sessionId: item.sessionId, stage, message: error?.message ?? String(error) });
      }
    }
    return { rebuiltSessionIds, skippedSessionIds, missingSourceSessionIds, failures };
  }

  return { supported, diagnoseCaches, rebuildCaches };
}
