import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { TrashError } from '../../core/trash-registry.js';

function errorCode(error) {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function encodeSegment(text) {
  return text.replace(
    /[^A-Za-z0-9._-]/g,
    (ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
}

export function isJsonlPersistence(persistence) {
  if (!persistence) return false;
  return persistence.name === 'session-persistence-jsonl'
    || persistence.name === 'sessionPersistence'
    || persistence.constructor?.name === 'JsonlSessionPersistence';
}

/**
 * Verify that a JSONL persistence artifact lives inside the expected
 * session-owned directory layout before allowing recursive directory deletion.
 */
export function jsonlSessionDirectory(persistence, header, location) {
  if (!isJsonlPersistence(persistence) || location?.kind !== 'jsonl') return undefined;
  const root = persistence.root ?? persistence.config?.root;
  if (typeof root !== 'string' || !isAbsolute(root) || !isAbsolute(location.path)) return undefined;
  if (!/^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/.test(basename(location.path))) return undefined;
  if (typeof header?.id !== 'string' || header.id.length === 0) return undefined;

  const segment = header.id === '.'
    ? '~002E'
    : header.id === '..'
      ? '~002E~002E'
      : encodeSegment(header.id);

  let project = '_no-cwd';
  if (header.cwd !== undefined) {
    if (typeof header.cwd !== 'string' || header.cwd.length === 0) return undefined;
    const readable = encodeSegment(header.cwd.replace(/[\\/:]+/g, '-')).replace(/^-+/, '') || 'root';
    project = `--${readable.slice(0, 251)}--`;
  }
  const directory = join(resolve(root), project, segment);
  if (resolve(location.path) !== resolve(join(directory, basename(location.path)))) return undefined;
  return directory;
}

export async function pathExists(targetPath) {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

export async function estimatePathSize(targetPath) {
  try {
    const st = await lstat(targetPath);
    if (st.isFile()) return st.size;
    if (st.isDirectory()) {
      const entries = await readdir(targetPath, { withFileTypes: true });
      let total = 0;
      for (const entry of entries) {
        if (entry.isFile()) {
          try {
            const f = await lstat(join(targetPath, entry.name));
            total += f.size;
          } catch {}
        }
      }
      return total;
    }
  } catch {
    return 0;
  }
  return 0;
}

/**
 * Confirm physically that a session has no artifact on disk.
 * Never relies solely on stat() === undefined because a corrupt first line can
 * make stat() return undefined while the file still exists.
 */
export async function isSessionArtifactMissing(sessionPersistence, sessionId) {
  if (!sessionPersistence) return false;
  if (typeof sessionPersistence.findLog === 'function') {
    try {
      const found = await sessionPersistence.findLog(sessionId);
      if (found !== undefined) return false;
    } catch {
      return false;
    }
  }
  const root = sessionPersistence.root ?? sessionPersistence.config?.root;
  if (typeof root === 'string' && isAbsolute(root)) {
    try {
      const segment = sessionId === '.' ? '~002E' : sessionId === '..' ? '~002E~002E' : encodeSegment(sessionId);
      const projects = await readdir(root);
      for (const proj of projects) {
        if (await pathExists(join(root, proj, segment))) return false;
      }
    } catch {}
  }
  if (typeof sessionPersistence.stat !== 'function') return false;
  try {
    return (await sessionPersistence.stat(sessionId)) === undefined;
  } catch {
    return false;
  }
}

export async function listStoredHeaders(sessionPersistence) {
  if (!sessionPersistence || typeof sessionPersistence.list !== 'function') return [];
  const listed = await sessionPersistence.list();
  const headers = [];
  for (const row of listed ?? []) {
    const h = row?.header ?? row;
    if (h && typeof h.id === 'string' && h.id.length > 0) headers.push(h);
  }
  return headers;
}

export function createPhysicalDeleter({
  workspaceRegistry,
  sessionPersistence = null,
  sessionProjectionCache = null,
  sessionsService = null,
  spillStore = null,
  favoritesStore = null,
  emitRemoved = null,
  logger = null,
  // Safe guard (RISCO-02): answer true for every session the Safe protects.
  // The guard fails closed — a throwing guard protects everything.
  isSessionProtected = () => false,
} = {}) {
  const supported = Boolean(sessionPersistence && typeof sessionPersistence.locate === 'function');

  function checkNotProtected(sessionId) {
    let protectedSession = true;
    try {
      protectedSession = Boolean(isSessionProtected(sessionId));
    } catch {
      protectedSession = true;
    }
    if (protectedSession) {
      throw new TrashError('archive/in-safe', `Session "${sessionId}" is protected by the Safe and cannot be deleted.`);
    }
  }

  // Root + every subagent descendant reachable from the stored/live headers.
  // Checked up front so a protected descendant aborts the whole deletion
  // before anything is removed.
  function deletionClosure(rootId, headers) {
    const byParent = new Map();
    const add = (h) => {
      if (h?.origin !== 'subagent' || typeof h.id !== 'string' || typeof h.parentSession !== 'string') return;
      if (!byParent.has(h.parentSession)) byParent.set(h.parentSession, []);
      byParent.get(h.parentSession).push(h.id);
    };
    for (const h of headers ?? []) add(h);
    for (const s of sessionsService?.list?.() ?? []) add(s?.header);
    const seen = new Set([rootId]);
    const stack = [rootId];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const childId of byParent.get(current) ?? []) {
        if (!seen.has(childId)) {
          seen.add(childId);
          stack.push(childId);
        }
      }
    }
    return seen;
  }

  async function readHeader(sessionId) {
    const cached = workspaceRegistry?.headers?.get?.(sessionId);
    if (cached) return cached;
    if (typeof workspaceRegistry?.readSessionHeader === 'function') {
      try {
        const h = await workspaceRegistry.readSessionHeader(sessionId);
        if (h) return h;
      } catch {}
    }
    if (typeof sessionPersistence?.stat === 'function') {
      const st = await sessionPersistence.stat(sessionId);
      if (st?.header) return st.header;
    }
    return undefined;
  }

  async function cleanSpill(sessionId) {
    try {
      if (!spillStore || typeof spillStore.root !== 'string' || !isAbsolute(spillStore.root)) return;
      const spillMod = await import('@deepseek-ai/dsh-spill-local').catch(() => null);
      const dir = typeof spillMod?.sessionDir === 'function'
        ? spillMod.sessionDir(spillStore.root, sessionId)
        : join(spillStore.root, encodeSegment(sessionId));
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      logger?.warn?.(`archive-manager: spill cleanup failed for "${sessionId}": ${String(error)}`);
    }
  }

  async function removeFromWorkspaces(sessionId) {
    if (typeof workspaceRegistry?.requireTable === 'function' && typeof workspaceRegistry?.requireState === 'function') {
      const table = workspaceRegistry.requireTable();
      const state = workspaceRegistry.requireState();
      for (const workspaceId of state.workspaceIds ?? []) {
        const rec = table.get(workspaceId);
        if (!rec || !rec.sessionIds?.includes(sessionId)) continue;
        const next = await table.update(workspaceId, (cur) => ({
          ...cur,
          sessionIds: cur.sessionIds.filter((id) => id !== sessionId),
          updatedAt: new Date().toISOString(),
        }));
        const entity = workspaceRegistry.entities?.get?.(workspaceId);
        if (entity) entity.record = next;
      }
      return;
    }
    for (const ws of workspaceRegistry?.list?.() ?? []) {
      if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId) && typeof ws.detachSession === 'function') {
        try { await ws.detachSession(sessionId); } catch {}
      }
    }
  }

  async function removeArchiveFlag(sessionId) {
    if (typeof workspaceRegistry?.requireState === 'function' && typeof workspaceRegistry?.setState === 'function') {
      const state = workspaceRegistry.requireState();
      if (Array.isArray(state.archivedSessionIds) && state.archivedSessionIds.includes(sessionId)) {
        await workspaceRegistry.setState({
          ...state,
          archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId),
        });
      }
      return;
    }
    if (typeof workspaceRegistry?.unarchiveSession === 'function' && workspaceRegistry.archivedSessionIds?.includes(sessionId)) {
      try { await workspaceRegistry.unarchiveSession(sessionId); } catch {}
    }
  }

  async function removeTranscriptArtifact(sessionId, header) {
    const location = sessionPersistence.locate(header);
    if (!location || typeof location.path !== 'string') {
      throw new TrashError('archive/delete-failed', `Cannot locate transcript artifact for session "${sessionId}".`);
    }
    let targetPath = location.path;
    const directory = jsonlSessionDirectory(sessionPersistence, header, location);
    if (directory !== undefined) {
      targetPath = directory;
      for (const checkPath of [dirname(directory), directory]) {
        let st;
        try {
          st = await lstat(checkPath);
        } catch (error) {
          if (errorCode(error) === 'ENOENT') continue;
          throw error;
        }
        if (st.isSymbolicLink()) {
          throw new TrashError('archive/delete-failed', `Refusing to delete through symbolic link "${checkPath}".`);
        }
        if (!st.isDirectory()) {
          throw new TrashError('archive/delete-failed', `Expected session storage directory at "${checkPath}".`);
        }
      }
    }
    const existed = await pathExists(targetPath);
    await rm(targetPath, { recursive: true, force: true });
    if (typeof sessionPersistence.stat === 'function') {
      try {
        const after = await sessionPersistence.stat(sessionId);
        if (after !== undefined) {
          throw new TrashError('archive/delete-failed', `Session "${sessionId}" is still present after artifact removal.`);
        }
      } catch (error) {
        if (error instanceof TrashError) throw error;
        const gone = !(await pathExists(targetPath));
        if (!existed || !gone) {
          throw new TrashError('archive/delete-failed', `Could not verify physical deletion of session "${sessionId}".`);
        }
      }
    }
  }

  async function deleteCore(sessionId, storedHeadersCache, visited) {
    if (visited.has(sessionId)) return { deleted: true, skipped: true };
    visited.add(sessionId);
    checkNotProtected(sessionId);

    const live = typeof sessionsService?.get === 'function' ? sessionsService.get(sessionId) : undefined;
    const header = live?.header ?? await readHeader(sessionId);

    if (live !== undefined) {
      try { await sessionsService.flush?.(live); } catch (error) {
        logger?.warn?.(`archive-manager: flush before delete failed for "${sessionId}": ${String(error)}`);
      }
      try {
        const entry = sessionsService.liveEntryFor?.(live);
        if (entry !== undefined) sessionsService.detachEntered?.(entry);
      } catch (error) {
        logger?.warn?.(`archive-manager: detach before delete failed for "${sessionId}": ${String(error)}`);
      }
    }

    if (sessionProjectionCache && typeof sessionProjectionCache.requireTable === 'function') {
      try { await sessionProjectionCache.requireTable().delete(sessionId); } catch {}
    }

    // Cascade ONLY to origin === 'subagent' descendants (never user forks).
    const descendants = new Set();
    for (const s of sessionsService?.list?.() ?? []) {
      if (s?.header?.parentSession === sessionId && s?.header?.origin === 'subagent') {
        descendants.add(s.id);
      }
    }
    const headers = storedHeadersCache ?? await listStoredHeaders(sessionPersistence);
    for (const h of headers) {
      if (h.parentSession === sessionId && h.origin === 'subagent') {
        descendants.add(h.id);
      }
    }
    for (const childId of descendants) {
      try {
        await deleteCore(childId, headers, visited);
      } catch (error) {
        logger?.warn?.(`archive-manager: cascade delete failed for subagent "${childId}": ${String(error)}`);
      }
    }

    await cleanSpill(sessionId);

    if (header) {
      await removeTranscriptArtifact(sessionId, header);
    }

    await removeArchiveFlag(sessionId);
    await removeFromWorkspaces(sessionId);
    workspaceRegistry?.headers?.delete?.(sessionId);
    workspaceRegistry?.sessionPaths?.delete?.(sessionId);
    workspaceRegistry?.invalidSessionPaths?.delete?.(sessionId);
    await favoritesStore?.remove?.(sessionId).catch?.(() => {});
    try { emitRemoved?.(sessionId); } catch {}

    return { deleted: true, skipped: !header };
  }

  async function deleteSession(sessionId, { storedHeaders } = {}) {
    if (!supported) {
      throw new TrashError('archive/unavailable', 'Physical session deletion is not supported by this host.');
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TrashError('archive/bad-request', 'sessionId must be a non-empty string.');
    }
    const headers = storedHeaders ?? await listStoredHeaders(sessionPersistence);
    for (const id of deletionClosure(sessionId, headers)) checkNotProtected(id);
    return deleteCore(sessionId, headers, new Set());
  }

  return {
    supported,
    deleteSession,
  };
}
