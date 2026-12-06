import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, resolve } from 'node:path';
import zlib from 'node:zlib';
import { TrashError } from '../../core/trash-registry.js';
import { withReleasedSession } from './session-lifecycle.js';

const ZSTD_MAGIC = 0xfd2fb528;

function normalizePath(p) {
  if (typeof p !== 'string' || p.trim() === '') return undefined;
  const norm = normalize(resolve(p)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function rawWorkspaceSessionIds(ws) {
  const raw = ws?.record?.sessionIds;
  return Array.isArray(raw) ? raw : (Array.isArray(ws?.sessionIds) ? ws.sessionIds : []);
}

/**
 * Locate the byte boundary of the first zstd frame (header frame) in a
 * multi-frame zstd session log so subsequent event frames remain untouched.
 */
export function scanFirstZstdFrame(buf) {
  if (buf.length < 4) throw new Error('Session artifact is too short to contain a zstd header.');
  if (buf.readUInt32LE(0) !== ZSTD_MAGIC) throw new Error('Session artifact is not a valid zstd stream.');
  let offset = 4;
  if (offset >= buf.length) throw new Error('Incomplete zstd frame header.');
  const descriptor = buf.readUInt8(offset++);
  if ((descriptor & 0x18) !== 0) throw new Error('zstd frame has reserved bits set.');
  const contentSizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const checksum = (descriptor & 0x04) !== 0;
  const dictionaryFlag = descriptor & 0x03;
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
  const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
  if (buf.length - offset < remainingHeaderBytes) throw new Error('Truncated zstd header.');
  offset += remainingHeaderBytes;

  for (;;) {
    if (buf.length - offset < 3) throw new Error('Truncated zstd block header.');
    const blockHeader = buf.readUIntLE(offset, 3);
    offset += 3;
    const lastBlock = (blockHeader & 1) !== 0;
    const blockType = (blockHeader >>> 1) & 0x03;
    const blockSize = blockHeader >>> 3;
    if (blockType === 0x03) throw new Error('Unknown reserved zstd block type.');
    const payloadBytes = blockType === 0x01 ? 1 : blockSize;
    if (buf.length - offset < payloadBytes) throw new Error('Truncated zstd block payload.');
    offset += payloadBytes;
    if (lastBlock) break;
  }
  if (checksum) {
    if (buf.length - offset < 4) throw new Error('Truncated zstd checksum.');
    offset += 4;
  }
  return { start: 0, end: offset };
}

/**
 * Rewrite only the header `cwd` of a session artifact (.jsonl or .jsonl.zstd),
 * keeping all historical event bytes untouched.
 */
export function rewriteSessionArtifactCwd(sourceBuffer, targetCwd, isZstd) {
  if (isZstd) {
    const checksumFlag = zlib.constants?.ZSTD_c_checksumFlag;
    const opts = checksumFlag !== undefined ? { params: { [checksumFlag]: 1 } } : undefined;
    const frame0 = scanFirstZstdFrame(sourceBuffer);
    const decompressed = zlib.zstdDecompressSync(sourceBuffer.subarray(0, frame0.end)).toString('utf8');
    const nl = decompressed.indexOf('\n');
    const headerLine = nl >= 0 ? decompressed.slice(0, nl) : decompressed;
    const headerObj = JSON.parse(headerLine);
    headerObj.cwd = targetCwd;
    const newFrame0 = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(headerObj)}\n`, 'utf8'), opts);
    return Buffer.concat([newFrame0, sourceBuffer.subarray(frame0.end)]);
  }
  const text = sourceBuffer.toString('utf8');
  const nl = text.indexOf('\n');
  const headerLine = nl >= 0 ? text.slice(0, nl) : text;
  const headerObj = JSON.parse(headerLine);
  headerObj.cwd = targetCwd;
  const rest = nl >= 0 ? text.slice(nl + 1) : '';
  return Buffer.from(`${JSON.stringify(headerObj)}\n${rest}`, 'utf8');
}

async function refreshColdSnapshot(ctx, sessionId, fallbackHeader) {
  const cache = ctx.sessionProjectionCache;
  if (!cache || typeof cache.coldSnapshot !== 'function') return;
  try {
    if (cache.coldSnapshot.length === 1) {
      await cache.coldSnapshot(sessionId);
    } else if (typeof ctx.sessionPersistence?.open === 'function') {
      const handle = await ctx.sessionPersistence.open(sessionId, 'read');
      try {
        const { events } = typeof handle.read === 'function' ? await handle.read(0) : { events: [] };
        await cache.coldSnapshot(handle.header ?? fallbackHeader, handle.inheritedEventCount ?? 0, events ?? []);
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    ctx.logger?.warn?.(`archive-manager: post-move coldSnapshot failed: ${String(error)}`);
  }
}

export async function moveSessionToWorkspace(ctx, sessionId, targetWorkspaceId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new TrashError('archive/bad-request', 'sessionId must be a non-empty string.');
  }
  if (typeof targetWorkspaceId !== 'string' || targetWorkspaceId.trim() === '') {
    throw new TrashError('archive/bad-request', 'targetWorkspaceId must be a non-empty string.');
  }
  const cleanId = sessionId.trim();
  const cleanWsId = targetWorkspaceId.trim();
  const registry = ctx.workspaceRegistry;
  if (!registry || typeof registry.list !== 'function') {
    throw new TrashError('archive/unavailable', 'Workspace registry is unavailable.');
  }

  const targetWorkspace = registry.list().find((w) => w.id === cleanWsId || w.path === cleanWsId);
  if (!targetWorkspace) {
    throw new TrashError('archive/not-found', `Target workspace "${cleanWsId}" was not found.`);
  }
  const targetPath = targetWorkspace.path ?? targetWorkspace.record?.path;
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    throw new TrashError('archive/unavailable', 'Target workspace has no valid directory path.');
  }

  const liveSession = ctx.sessions?.get?.(cleanId);
  const liveAgent = ctx.agents?.get?.(cleanId);
  const executing = liveSession?.running === true
    || liveSession?.status === 'running'
    || liveSession?.status === 'ongoing'
    || liveAgent?.busy === true
    || liveAgent?.status === 'running';
  if (executing) {
    throw new TrashError('archive/session-busy', 'This session is currently running; wait until it finishes before moving.');
  }

  const persistence = ctx.sessionPersistence;
  let header;
  if (typeof registry.readSessionHeader === 'function') {
    try { header = await registry.readSessionHeader(cleanId); } catch {}
  }
  if (!header && typeof persistence?.stat === 'function') {
    header = (await persistence.stat(cleanId))?.header;
  }
  if (!header && typeof persistence?.open === 'function') {
    try {
      const handle = await persistence.open(cleanId, 'read');
      header = handle.header;
      await handle.close();
    } catch {}
  }
  if (!header) {
    throw new TrashError('archive/not-found', `Could not read metadata for session "${cleanId}".`);
  }
  if (header.origin === 'subagent') {
    throw new TrashError('archive/unsupported-session', 'Subagent sessions cannot be moved across workspaces.');
  }
  if (header.origin === 'side') {
    throw new TrashError('archive/unsupported-session', 'Side sessions cannot be moved across workspaces.');
  }

  const currentNorm = normalizePath(header.cwd);
  const targetNorm = normalizePath(targetPath);
  const sourceWorkspaces = registry.list().filter((ws) => {
    const isOther = ws.id && targetWorkspace.id ? ws.id !== targetWorkspace.id : normalizePath(ws.path) !== targetNorm;
    return isOther && rawWorkspaceSessionIds(ws).includes(cleanId);
  });

  // Fast path: same cwd, only update workspace accounting.
  if (currentNorm && targetNorm && currentNorm === targetNorm) {
    const targetHad = rawWorkspaceSessionIds(targetWorkspace).includes(cleanId);
    const attemptedSources = [];
    try {
      await targetWorkspace.attachSession(cleanId);
      if (!rawWorkspaceSessionIds(targetWorkspace).includes(cleanId)) {
        throw new TrashError('archive/move-failed', 'Target workspace did not retain the session.');
      }
      for (const ws of sourceWorkspaces) {
        attemptedSources.push(ws);
        await ws.detachSession(cleanId);
      }
    } catch (error) {
      for (const ws of attemptedSources) {
        if (!rawWorkspaceSessionIds(ws).includes(cleanId)) {
          try { await ws.attachSession(cleanId); } catch {}
        }
      }
      if (!targetHad && rawWorkspaceSessionIds(targetWorkspace).includes(cleanId)) {
        try { await targetWorkspace.detachSession(cleanId); } catch {}
      }
      throw error;
    }
    registry.sessionPaths?.set?.(cleanId, targetPath);
    await refreshColdSnapshot(ctx, cleanId, header);
    return {
      moved: true,
      alreadyCwd: true,
      sessionId: cleanId,
      toWorkspaceId: targetWorkspace.id,
      toWorkspaceTitle: targetWorkspace.title || targetWorkspace.id,
      toWorkspacePath: targetPath,
    };
  }

  // Cross-directory physical migration with backup and full rollback.
  return withReleasedSession(ctx, cleanId, async () => {
    const ensureReleased = () => {
      if (ctx.sessions?.get?.(cleanId) || ctx.agents?.get?.(cleanId)) {
        throw new TrashError('archive/session-busy', 'This session is still open in the host; close it before moving across workspaces.');
      }
    };
    ensureReleased();

    if (!persistence || typeof persistence.locate !== 'function') {
      throw new TrashError('archive/unavailable', 'Session persistence does not support locating artifacts for cross-workspace move.');
    }
    const sourceLoc = persistence.locate({ id: cleanId, cwd: header.cwd });
    const targetLoc = persistence.locate({ id: cleanId, cwd: targetPath });
    if (!sourceLoc?.path || !targetLoc?.path) {
      throw new TrashError('archive/move-failed', 'Could not resolve source or target artifact path.');
    }

    let occupied = false;
    try { await stat(targetLoc.path); occupied = true; } catch {}
    if (occupied) {
      throw new TrashError('archive/conflict', 'Target workspace already contains a session artifact with the same ID.');
    }

    const sourceDir = dirname(sourceLoc.path);
    const targetDir = dirname(targetLoc.path);
    const persistenceRoot = persistence.root ?? persistence.config?.root;
    const backupRoot = persistenceRoot
      ? join(dirname(resolve(persistenceRoot)), 'spig-am-move-backup')
      : join(dirname(sourceDir), '.spig-am-move-backup');
    await mkdir(backupRoot, { recursive: true });
    const safeName = encodeURIComponent(cleanId).replace(/%/g, '~');
    const backupDir = join(backupRoot, `${safeName}-${process.pid}-${Date.now()}`);

    const isZstd = sourceLoc.path.endsWith('.zstd');
    const sourceBytes = await readFile(sourceLoc.path);
    const newBytes = rewriteSessionArtifactCwd(sourceBytes, targetPath, isZstd);

    ensureReleased();

    const targetHad = rawWorkspaceSessionIds(targetWorkspace).includes(cleanId);
    const prevPath = registry.sessionPaths?.get?.(cleanId);
    const attemptedSources = [];
    let targetAttached = false;
    let stageFile = null;
    let sourceMoved = false;

    try {
      await rename(sourceDir, backupDir);
      sourceMoved = true;

      await mkdir(targetDir, { recursive: true });
      stageFile = join(targetDir, `.stage-${process.pid}-${Date.now()}`);
      await writeFile(stageFile, newBytes);
      await rename(stageFile, targetLoc.path);
      stageFile = null;

      const readback = await readFile(targetLoc.path);
      if (readback.length === 0) throw new Error('Written target artifact is empty.');

      const targetHeader = { ...header, cwd: targetPath };
      registry.sessionPaths?.set?.(cleanId, targetPath);
      registry.headers?.set?.(cleanId, targetHeader);
      registry.invalidSessionPaths?.delete?.(cleanId);

      await targetWorkspace.attachSession(cleanId);
      if (!rawWorkspaceSessionIds(targetWorkspace).includes(cleanId)) {
        throw new TrashError('archive/move-failed', 'Target workspace did not retain the session.');
      }
      targetAttached = true;

      for (const ws of sourceWorkspaces) {
        attemptedSources.push(ws);
        await ws.detachSession(cleanId);
      }
      await refreshColdSnapshot(ctx, cleanId, targetHeader);
    } catch (error) {
      if (stageFile) await rm(stageFile, { force: true }).catch(() => {});
      await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      if (sourceMoved) {
        try {
          await mkdir(dirname(sourceDir), { recursive: true });
          await rename(backupDir, sourceDir);
        } catch {}
      }
      registry.headers?.set?.(cleanId, header);
      if (prevPath === undefined) registry.sessionPaths?.delete?.(cleanId);
      else registry.sessionPaths?.set?.(cleanId, prevPath);
      for (const ws of attemptedSources) {
        if (!rawWorkspaceSessionIds(ws).includes(cleanId)) {
          try { await ws.attachSession(cleanId); } catch {}
        }
      }
      if (targetAttached && !targetHad && rawWorkspaceSessionIds(targetWorkspace).includes(cleanId)) {
        try { await targetWorkspace.detachSession(cleanId); } catch {}
      }
      throw error;
    }

    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    return {
      moved: true,
      alreadyCwd: false,
      sessionId: cleanId,
      toWorkspaceId: targetWorkspace.id,
      toWorkspaceTitle: targetWorkspace.title || targetWorkspace.id,
      toWorkspacePath: targetPath,
    };
  }, { targetPath });
}
