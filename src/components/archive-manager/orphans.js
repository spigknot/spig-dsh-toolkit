import { TrashError } from '../../core/trash-registry.js';
import {
  estimatePathSize,
  isSessionArtifactMissing,
  jsonlSessionDirectory,
  listStoredHeaders,
} from './physical-delete.js';

export async function isOrphanSubagent(header, knownIds, { sessionPersistence, sessionsService } = {}) {
  if (!header || header.origin !== 'subagent') return false;
  const parentId = header.parentSession;
  if (typeof parentId !== 'string' || parentId.length === 0) return false;
  if (sessionsService?.get?.(header.id) !== undefined) return false;
  if (knownIds.has(parentId) || sessionsService?.get?.(parentId) !== undefined) return false;
  if (!(await isSessionArtifactMissing(sessionPersistence, parentId))) return false;
  if (await isSessionArtifactMissing(sessionPersistence, header.id)) return false;
  return true;
}

export function createOrphanManager({
  sessionPersistence = null,
  sessionsService = null,
  physicalDeleter = null,
  // Safe guard (RISCO-02): true for sessions the Safe protects. Fails closed:
  // a throwing guard protects everything.
  isSessionProtected = () => false,
} = {}) {
  const supported = Boolean(
    sessionPersistence
    && typeof sessionPersistence.list === 'function'
    && physicalDeleter?.supported,
  );

  function isProtected(sessionId) {
    try {
      return Boolean(isSessionProtected(sessionId));
    } catch {
      return true;
    }
  }

  async function diagnoseOrphans() {
    if (!supported) {
      return { supported: false, count: 0, totalSizeBytes: 0, items: [] };
    }
    const storedHeaders = await listStoredHeaders(sessionPersistence);
    const liveSessions = sessionsService?.list?.() ?? [];
    const knownIds = new Set();
    for (const s of liveSessions) if (s?.id) knownIds.add(s.id);
    for (const h of storedHeaders) knownIds.add(h.id);

    const items = [];
    let totalSizeBytes = 0;
    for (const header of storedHeaders) {
      if (isProtected(header.id)) continue;
      if (!(await isOrphanSubagent(header, knownIds, { sessionPersistence, sessionsService }))) continue;
      let sizeBytes = 0;
      try {
        if (typeof sessionPersistence.locate === 'function') {
          const location = sessionPersistence.locate(header);
          if (location?.path) {
            const dir = jsonlSessionDirectory(sessionPersistence, header, location);
            sizeBytes = await estimatePathSize(dir ?? location.path);
          }
        }
      } catch {
        sizeBytes = 0;
      }
      totalSizeBytes += sizeBytes;
      items.push({
        sessionId: header.id,
        parentSessionId: header.parentSession,
        createdAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
        sizeBytes,
      });
    }
    return { supported: true, count: items.length, totalSizeBytes, items };
  }

  async function cleanOrphans({ sessionIds } = {}) {
    if (!supported) {
      throw new TrashError('archive/unavailable', 'Orphan subagent cleanup is not supported by this host.');
    }
    const storedHeaders = await listStoredHeaders(sessionPersistence);
    const liveSessions = sessionsService?.list?.() ?? [];
    const knownIds = new Set();
    for (const s of liveSessions) if (s?.id) knownIds.add(s.id);
    for (const h of storedHeaders) knownIds.add(h.id);

    const headerById = new Map(storedHeaders.map((h) => [h.id, h]));
    const targets = Array.isArray(sessionIds)
      ? [...new Set(sessionIds)]
      : (await diagnoseOrphans()).items.map((it) => it.sessionId);

    const cleanedSessionIds = [];
    const skippedSessionIds = [];
    const failures = [];

    for (const sessionId of targets) {
      try {
        const header = headerById.get(sessionId);
        if (!header || isProtected(sessionId) || !(await isOrphanSubagent(header, knownIds, { sessionPersistence, sessionsService }))) {
          skippedSessionIds.push(sessionId);
          continue;
        }
        await physicalDeleter.deleteSession(sessionId, { storedHeaders });
        cleanedSessionIds.push(sessionId);
      } catch (error) {
        failures.push({ sessionId, message: error?.message ?? String(error) });
      }
    }
    return { cleanedSessionIds, skippedSessionIds, failures };
  }

  return { supported, diagnoseOrphans, cleanOrphans };
}
