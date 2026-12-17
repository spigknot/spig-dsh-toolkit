import { link, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import zlib from 'node:zlib';
import { withSessionOperation } from '../../core/agent-handle-capture.js';
import { TrashError } from '../../core/trash-registry.js';
import { withReleasedSession } from './session-lifecycle.js';

const ZSTD_MAGIC = 0xfd2fb528;

const defaultFsOps = { link, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, unlink, writeFile };

/** Injectable fs surface (tests simulate EXDEV/ENOSPC/EACCES); production uses node:fs/promises. */
function fsOf(overrides) {
  return { ...defaultFsOps, ...((overrides && overrides.fs) || {}) };
}

function describeError(error) {
  const code = error && error.code ? ` [${error.code}]` : '';
  const message = error instanceof Error ? error.message : String(error);
  return `${message}${code}`;
}

function splitHeaderBytes(buf) {
  const nl = buf.indexOf(0x0a);
  if (nl < 0) return { headerBytes: buf, restBytes: Buffer.alloc(0) };
  return { headerBytes: buf.subarray(0, nl), restBytes: buf.subarray(nl + 1) };
}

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
    const tailBytes = sourceBuffer.subarray(frame0.end);
    // Frame 0 may pack the header AND subsequent events. Split the
    // decompressed bytes (never re-encode the events): only the header line
    // is decoded, the remaining frame bytes travel untouched.
    const frame0Bytes = zlib.zstdDecompressSync(sourceBuffer.subarray(0, frame0.end));
    const { headerBytes, restBytes } = splitHeaderBytes(frame0Bytes);
    const headerObj = JSON.parse(headerBytes.toString('utf8'));
    headerObj.cwd = targetCwd;
    const newFrame0 = zlib.zstdCompressSync(
      Buffer.concat([Buffer.from(`${JSON.stringify(headerObj)}\n`, 'utf8'), restBytes]),
      opts,
    );
    return Buffer.concat([newFrame0, tailBytes]);
  }
  // Byte-level rewrite: only the header line is decoded/re-encoded, so event
  // bytes (unicode, escaping, or non-utf8 payloads) stay bit-identical.
  const { headerBytes, restBytes } = splitHeaderBytes(sourceBuffer);
  const headerObj = JSON.parse(headerBytes.toString('utf8'));
  headerObj.cwd = targetCwd;
  return Buffer.concat([Buffer.from(`${JSON.stringify(headerObj)}\n`, 'utf8'), restBytes]);
}

/**
 * Readback integrity gate for a staged move: the target must carry the new
 * cwd while every event byte/line of the source survives. Throws instead of
 * keeping a truncated or tampered artifact.
 */
function verifyMovedArtifact({ sourceBytes, targetBytes, isZstd, targetCwd, sessionId }) {
  const fail = (detail) => {
    throw new TrashError('archive/move-failed', `Moved artifact failed readback integrity verification (${detail}); refusing to keep it.`);
  };
  if (isZstd) {
    const sourceFrame = scanFirstZstdFrame(sourceBytes);
    const sourceTail = sourceBytes.subarray(sourceFrame.end);
    const targetFrame = scanFirstZstdFrame(targetBytes);
    const targetTail = targetBytes.subarray(targetBytes.length - sourceTail.length);
    if (!targetTail.equals(sourceTail)) fail('event tail bytes changed');
    const sourceSplit = splitHeaderBytes(zlib.zstdDecompressSync(sourceBytes.subarray(0, sourceFrame.end)));
    const targetSplit = splitHeaderBytes(zlib.zstdDecompressSync(targetBytes.subarray(0, targetFrame.end)));
    const sourceHeader = JSON.parse(sourceSplit.headerBytes.toString('utf8'));
    const targetHeader = JSON.parse(targetSplit.headerBytes.toString('utf8'));
    if (sourceHeader.id !== sessionId || targetHeader.id !== sessionId) fail('session id changed');
    if (targetHeader.cwd !== targetCwd) fail('target header cwd mismatch');
    if (!targetSplit.restBytes.equals(sourceSplit.restBytes)) fail('first-frame events changed');
    return;
  }
  const source = splitHeaderBytes(sourceBytes);
  const target = splitHeaderBytes(targetBytes);
  const sourceHeader = JSON.parse(source.headerBytes.toString('utf8'));
  const targetHeader = JSON.parse(target.headerBytes.toString('utf8'));
  if (sourceHeader.id !== sessionId || targetHeader.id !== sessionId) fail('session id changed');
  if (targetHeader.cwd !== targetCwd) fail('target header cwd mismatch');
  if (!target.restBytes.equals(source.restBytes)) fail('event bytes changed');
}

/**
 * Refuse anything preexisting at the target (file OR directory — even an
 * empty foreign dir) and fail closed when the target cannot be proven free.
 */
async function assertTargetFree(fs, targetLoc) {
  let targetStat = null;
  try {
    targetStat = await fs.lstat(targetLoc.path);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new TrashError('archive/unavailable', `Could not verify the move target is free ("${targetLoc.path}": ${describeError(error)}).`);
    }
  }
  if (targetStat) {
    throw new TrashError('archive/conflict', 'Target workspace already contains a session artifact with the same ID.');
  }
  const targetDir = dirname(targetLoc.path);
  let dirStat = null;
  try {
    dirStat = await fs.lstat(targetDir);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new TrashError('archive/unavailable', `Could not verify the move target directory is free (${describeError(error)}).`);
    }
  }
  if (dirStat) {
    throw new TrashError('archive/conflict', `Target session directory "${targetDir}" already exists; refusing to use a directory this move did not create.`);
  }
}

/**
 * Refuse source directories carrying anything beyond the plain artifact file
 * (auxiliary files, attachments, subdirs, symlinks). The move migrates a
 * single artifact and must never silently drop sibling material.
 */
async function assertMovableSourceDir(fs, sourceDir, artifactName) {
  let self;
  try {
    self = await fs.lstat(sourceDir);
  } catch (error) {
    throw new TrashError('archive/move-failed', `Could not inspect source session directory "${sourceDir}" (${describeError(error)}).`);
  }
  if (!self.isDirectory() || self.isSymbolicLink()) {
    throw new TrashError('archive/unsupported-entries', `Refusing to move "${sourceDir}": it is not a plain session directory.`);
  }
  let entries;
  try {
    entries = await fs.readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    throw new TrashError('archive/move-failed', `Could not list source session directory "${sourceDir}" (${describeError(error)}).`);
  }
  const names = entries.map((entry) => entry.name);
  const extras = names.filter((name) => name !== artifactName);
  const badLinks = entries.filter(
    (entry) =>
      (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) ||
      (entry.name === artifactName && typeof entry.isDirectory === 'function' && entry.isDirectory()),
  );
  if (badLinks.length > 0 || extras.length > 0) {
    const listed = [...new Set([...extras, ...badLinks.map((entry) => entry.name)])].slice(0, 8).join(', ');
    throw new TrashError(
      'archive/unsupported-entries',
      `Refusing to move "${sourceDir}": it contains auxiliary files or links this move does not migrate (${listed}). Relocate them before moving.`,
    );
  }
  let artifactStat;
  try {
    artifactStat = await fs.lstat(join(sourceDir, artifactName));
  } catch (error) {
    throw new TrashError('archive/move-failed', `Could not inspect source artifact "${artifactName}" (${describeError(error)}).`);
  }
  if (!artifactStat.isFile() || artifactStat.isSymbolicLink()) {
    throw new TrashError('archive/unsupported-entries', `Refusing to move "${sourceDir}": the session artifact is not a plain file.`);
  }
}

/**
 * Create the target chain, returning ONLY the directories this call created
 * (nearest ancestor first) so rollback can rmdir exactly those when empty.
 */
async function ensureCreatedChain(fs, dir) {
  const missing = [];
  let cur = dir;
  for (;;) {
    let st = null;
    try {
      st = await fs.lstat(cur);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new TrashError('archive/unavailable', `Could not inspect directory "${cur}" (${describeError(error)}).`);
      }
    }
    if (st) {
      if (!st.isDirectory() || st.isSymbolicLink()) {
        throw new TrashError('archive/conflict', `Refusing to move into "${cur}": a non-directory entry already exists there.`);
      }
      break;
    }
    missing.unshift(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (missing.length > 0) await fs.mkdir(dir, { recursive: true });
  for (const created of missing) {
    const st = await fs.lstat(created);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new TrashError('archive/move-failed', `Refusing to use "${created}": it is not a directory created by this move.`);
    }
  }
  return missing;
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

export async function moveSessionToWorkspace(ctx, sessionId, targetWorkspaceId, overrides) {
  // Serialize Toolkit operations per session (doc-mestre §5.1.4): a
  // concurrent Mobile/physical delete of the same session waits, then
  // revalidates against the post-move state inside its own section. The
  // lock is installed synchronously so concurrent call order is lock order.
  const lockKey = typeof sessionId === 'string' ? sessionId.trim() : '';
  return withSessionOperation(lockKey, () => moveSessionToWorkspaceUnlocked(ctx, sessionId, targetWorkspaceId, overrides));
}

async function moveSessionToWorkspaceUnlocked(ctx, sessionId, targetWorkspaceId, overrides) {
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

    const fs = fsOf(overrides);

    // Exclusive target first: refuse preexisting files AND directories
    // (even an empty foreign dir), fail closed on non-ENOENT stat errors.
    await assertTargetFree(fs, targetLoc);

    const sourceDir = dirname(sourceLoc.path);
    const targetDir = dirname(targetLoc.path);

    // Refuse auxiliary data / links BEFORE touching anything: this move
    // migrates exactly one artifact file and must never drop sibling bytes.
    await assertMovableSourceDir(fs, sourceDir, basename(sourceLoc.path));

    const isZstd = sourceLoc.path.endsWith('.zstd');
    const sourceBytes = await fs.readFile(sourceLoc.path);
    const newBytes = rewriteSessionArtifactCwd(sourceBytes, targetPath, isZstd);

    const persistenceRoot = persistence.root ?? persistence.config?.root;
    const backupRoot = persistenceRoot
      ? join(dirname(resolve(persistenceRoot)), 'spig-am-move-backup')
      : join(dirname(sourceDir), '.spig-am-move-backup');
    const safeName = encodeURIComponent(cleanId).replace(/%/g, '~');
    const backupDir = join(backupRoot, `${safeName}-${process.pid}-${Date.now()}`);

    ensureReleased();

    const targetHad = rawWorkspaceSessionIds(targetWorkspace).includes(cleanId);
    const prevPath = registry.sessionPaths?.get?.(cleanId);
    const attemptedSources = [];
    let targetAttached = false;
    let stageFile = null;
    let stageReady = false;
    let sourceMoved = false;
    let targetWritten = false;
    let publishedStat;
    let createdDirs = [];

    try {
      // No copy+delete fallback anywhere: an EXDEV here surfaces with the
      // source untouched.
      await fs.mkdir(backupRoot, { recursive: true });
      await fs.rename(sourceDir, backupDir);
      sourceMoved = true;

      createdDirs = await ensureCreatedChain(fs, targetDir);
      stageFile = join(targetDir, `.stage-${process.pid}-${Date.now()}`);
      // Exclusive creation: never overwrite a racing stage file. An EEXIST
      // here means the name collided (not our file) — fail without deleting
      // anything foreign.
      const stage = await fs.open(stageFile, 'wx', 0o600);
      stageReady = true;
      try {
        await fs.writeFile(stage, newBytes);
        await stage.sync();
        publishedStat = await stage.stat({ bigint: true });
      } finally { await stage.close(); }
      if (!(await fs.readFile(stageFile)).equals(newBytes)) {
        throw new TrashError('archive/move-failed', 'Staged artifact failed readback integrity verification.');
      }
      // No-clobber publication: link() fails with EEXIST instead of
      // overwriting a target that appeared after our pre-check (rename()
      // would silently replace it on POSIX). Our stage is removed on
      // failure; the foreign target is never touched.
      try {
        await fs.link(stageFile, targetLoc.path);
      } catch (error) {
        if (error?.code === 'EEXIST') {
          throw new TrashError('archive/conflict', 'Target artifact appeared during the move (concurrent writer); refusing to overwrite it.');
        }
        throw error;
      }
      try {
        await fs.unlink(stageFile);
        stageFile = null;
        stageReady = false;
      } catch {
        // Keep stageFile/stageReady so a later failure still removes our own
        // residue; if everything else succeeds it stays as an owned,
        // uniquely-named leftover inside a directory this move created.
      }
      targetWritten = true;

      const readback = await fs.readFile(targetLoc.path);
      verifyMovedArtifact({ sourceBytes, targetBytes: readback, isZstd, targetCwd: targetPath, sessionId: cleanId });

      const targetHeader = { ...header, cwd: targetPath };
      registry.sessionPaths?.set?.(cleanId, targetPath);
      registry.headers?.set?.(cleanId, targetHeader);
      registry.invalidSessionPaths?.delete?.(cleanId);

      // The workspace can change its membership before rejecting the write.
      targetAttached = true;
      await targetWorkspace.attachSession(cleanId);
      if (!rawWorkspaceSessionIds(targetWorkspace).includes(cleanId)) {
        throw new TrashError('archive/move-failed', 'Target workspace did not retain the session.');
      }

      for (const ws of sourceWorkspaces) {
        attemptedSources.push(ws);
        await ws.detachSession(cleanId);
      }
      await refreshColdSnapshot(ctx, cleanId, targetHeader);
    } catch (error) {
      const original = error;
      let recoveryError;
      // stageReady proves WE created it: on a staging EEXIST the name was
      // foreign, so it must never be deleted here.
      if (stageFile && stageReady) {
        try { await fs.rm(stageFile, { force: true }); } catch (stageErr) { recoveryError ??= stageErr; }
      }
      // Rollback removes ONLY what this move created: the staged/target file
      // it wrote and the directories it created (rmdir = only when empty).
      // Never rm -rf the target tree: foreign data must survive our failure.
      if (targetWritten) {
        try {
          const current = await fs.lstat(targetLoc.path, { bigint: true });
          if (!current.isFile() || current.ino !== publishedStat.ino || current.dev !== publishedStat.dev
              || !(await fs.readFile(targetLoc.path)).equals(newBytes)) {
            throw new Error('Target changed during the move; retained for manual recovery.');
          }
          await fs.unlink(targetLoc.path);
        } catch (targetErr) { recoveryError ??= targetErr; }
      }
      for (let i = createdDirs.length - 1; i >= 0; i--) {
        try { await fs.rmdir(createdDirs[i]); } catch {}
      }
      if (sourceMoved) {
        try {
          await fs.mkdir(dirname(sourceDir), { recursive: true });
          await fs.rename(backupDir, sourceDir);
          sourceMoved = false;
        } catch (restoreErr) { recoveryError ??= restoreErr; }
      }
      registry.headers?.set?.(cleanId, header);
      if (prevPath === undefined) registry.sessionPaths?.delete?.(cleanId);
      else registry.sessionPaths?.set?.(cleanId, prevPath);
      // A partial accounting reattach must be signaled, not swallowed: the
      // caller needs to know the session may be attached in two places.
      let accountingError;
      for (const ws of attemptedSources) {
        if (!rawWorkspaceSessionIds(ws).includes(cleanId)) {
          try { await ws.attachSession(cleanId); } catch (attachErr) { accountingError ??= attachErr; }
        }
      }
      if (targetAttached && !targetHad && rawWorkspaceSessionIds(targetWorkspace).includes(cleanId)) {
        try { await targetWorkspace.detachSession(cleanId); } catch (detachErr) { accountingError ??= detachErr; }
      }
      if (recoveryError || accountingError) {
        const parts = [`Move failed (${describeError(original)})`];
        if (recoveryError) {
          parts.push(`rollback was incomplete (${describeError(recoveryError)}).`);
          parts.push(sourceMoved ? `Source backup retained at "${backupDir}".` : 'Source was restored.');
        }
        if (accountingError) {
          parts.push(`Workspace accounting may be partial (${describeError(accountingError)}); verify the session is attached in exactly one workspace.`);
        }
        throw new TrashError('archive/restore-failed', parts.join(' '));
      }
      throw original;
    }

    // Never rm -rf a backup that changed after pre-verification: if it holds
    // anything beyond the moved artifact (extras planted mid-move, symlinks,
    // unreadable entries), retain it and report the path in the result.
    let backupRetained = null;
    try {
      const kept = await fs.readdir(backupDir, { withFileTypes: true });
      const keptNames = kept.map((entry) => entry.name);
      const artifactName = basename(sourceLoc.path);
      const suspicious =
        keptNames.length !== 1 ||
        keptNames[0] !== artifactName ||
        kept.some((entry) => typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink());
      if (!suspicious) {
        const keptPath = join(backupDir, artifactName);
        const keptStat = await fs.lstat(keptPath);
        if (keptStat.isFile() && !keptStat.isSymbolicLink() && keptStat.size === sourceBytes.length
            && (await fs.readFile(keptPath)).equals(sourceBytes)) {
          // A writer may still hold the old inode. Never recursively remove
          // files that appeared after enumerating the backup directory.
          await fs.unlink(keptPath);
          await fs.rmdir(backupDir);
        } else {
          backupRetained = backupDir;
        }
      } else {
        backupRetained = backupDir;
      }
    } catch {
      backupRetained = backupDir;
    }
    // A stage unlink that failed earlier leaves our own uniquely-named file.
    if (stageFile) {
      try { await fs.rm(stageFile, { force: true }); } catch {}
    }
    return {
      moved: true,
      alreadyCwd: false,
      sessionId: cleanId,
      toWorkspaceId: targetWorkspace.id,
      toWorkspaceTitle: targetWorkspace.title || targetWorkspace.id,
      toWorkspacePath: targetPath,
      // Null on the normal path; set when the pre-move backup could not be
      // proven pristine and was therefore retained for manual review.
      backupRetained,
    };
  }, { targetPath });
}
