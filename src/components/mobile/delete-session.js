/**
 * Safe session deletion using public AgentHandle lifecycle capture.
 * A live Agent is deleted only through the exact AgentHandle returned by
 * agents.create/resume. No private registry maps are read or modified.
 * Capture is centralized in `core/agent-handle-capture.js` — one
 * interception per real `agents` service, shared with the Archive
 * Manager lifecycle in any mount/unmount order (doc-mestre §5.1).
 * Original log directories are moved to .sessions-trash with payloads renamed
 * to *.trash so the JSONL scanner does not resurrect them.
 */
import { link, mkdir, open, readdir, rename, rm, lstat, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  acquireAgentHandleCapture,
  capturedHandleForSession,
  disposeCapturedHandleOnce,
  forgetCapturedHandle,
  hasDisposeBeenAttempted,
  isAgentCreationInProgress,
  resolveRealAgentsService,
  unwrapCordisOriginal,
  withSessionOperations,
} from '../../core/agent-handle-capture.js';
import { safeProtectionForDeps } from '../../core/agent-safe-protection.js';

const DEFAULT_IDLE_TIMEOUT_MS = 20_000;
const PAYLOAD_NAME = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/;
const deleting = new Set();

/**
 * Capture AgentHandle capabilities at the public factory boundary (create/resume).
 * Returning the original handle preserves owner teardown. The shared
 * capture refuses recreation of a session whose deletion is in flight.
 */
export function installSessionDeletionLifecycle(agents) {
  if (agents === undefined || agents === null) return () => {};
  const rawAgents = resolveRealAgentsService(agents);
  if (!rawAgents) return () => {};
  const capture = acquireAgentHandleCapture(rawAgents, {
    shouldBlockCreate: (sessionId) => (sessionId && deleting.has(sessionId)
      ? new Error(`session '${sessionId}' is being deleted`)
      : undefined),
  });
  return () => capture.release();
}

export function encodeSegment(raw) {
  if (!raw) throw new Error('cannot encode an empty path segment');
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    out += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)
      ? ch
      : '~' + raw.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

export function projectKey(cwd) {
  if (!cwd) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i];
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else {
      readable += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)
        ? ch
        : '~' + cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function failure(status, code, message) {
  return { status, ok: false, error: { code, message } };
}

function withTimeout(promise, message, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolvePromise(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

class RecoveryRequiredError extends Error {}

async function sourceEvidence(dir) {
  await plainDirectory(dir);
  const names = await readdir(dir);
  return names.some(name => name === 'manifest.json' || (name.endsWith('.trash') && PAYLOAD_NAME.test(name.slice(0, -6))));
}

// Renaming the last canonical payload can remove the session from the index
// before its directory moves. Only probe this id in known project layouts.
async function interruptedSource(root, id) {
  let projects;
  try { projects = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const segment = encodeSegment(id);
  for (const item of projects) {
    if (item.name !== '_no-cwd' && !(item.name.startsWith('--') && item.name.endsWith('--'))) continue;
    if (!item.isDirectory() || item.isSymbolicLink()) continue;
    try {
      if (await sourceEvidence(join(root, item.name, segment))) return true;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return false;
}

// A missing header does not prove the move and workspace cleanup both finished.
// Inspect only manifests, never follow their payload paths or replay a detach.
function retentionKey(id) {
  return createHash('sha256').update(encodeSegment(id)).digest('hex');
}

async function retainedPlan(root, id) {
  const key = retentionKey(id);
  const cascadeKey = key.slice(0, 12);
  const trash = join(root, '.sessions-trash');
  try { await plainDirectory(trash); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  for (const item of await readdir(trash, { withFileTypes: true })) {
    // Only skip records with a complete v2 name for a different session
    // (and not tagged as a cascade descendant of this root).
    // Legacy names have no independent owner evidence and still need inspection.
    const match = /^v2-([a-f0-9]{64})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?:-c([a-f0-9]{12}))?$/u.exec(item.name);
    const owner = match?.[1];
    const cascadeTag = match?.[2];
    const ownerMatch = owner === key;
    const cascadeMatch = cascadeTag !== undefined && cascadeTag === cascadeKey;
    if (owner && !ownerMatch && !cascadeMatch) continue;
    if (!item.isDirectory() || item.isSymbolicLink()) {
      if (ownerMatch || cascadeMatch) throw new RecoveryRequiredError();
      continue;
    }
    const file = join(trash, item.name, 'manifest.json');
    let stat;
    try { stat = await lstat(file); }
    catch (error) { if (!owner && error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || stat.size > 1048576) throw new RecoveryRequiredError();
    const handle = await open(file, 'r');
    try {
      const plan = JSON.parse(await handle.readFile('utf8'));
      if (typeof plan?.id !== 'string' || !plan.id) throw new RecoveryRequiredError();
      if (ownerMatch && plan.id !== id) throw new RecoveryRequiredError();
      if (plan.id === id && plan.detached !== true) return true;
      if (cascadeMatch && plan.cascadeRoot === id && plan.detached !== true) return true;
    } finally { await handle.close(); }
  }
  return false;
}

async function plainDirectory(dir) {
  const entry = await lstat(dir);
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw new Error(`not an owned session directory: '${dir}'`);
  }
}

/**
 * Rename canonical logs before moving: the backend scans descendants and
 * would otherwise mistake trash logs for a second canonical session. On a
 * failed move, restore every renamed log; report any rollback failure.
 */
async function moveToTrash(root, dir, cwd, sessionId, renameFn = rename, cascadeRootId = undefined) {
  await plainDirectory(join(root, cwd === undefined ? '_no-cwd' : projectKey(cwd)));
  await plainDirectory(dir);
  const trashRoot = join(root, '.sessions-trash');
  await mkdir(trashRoot, { recursive: true });
  await plainDirectory(trashRoot);
  const isCascadeChild = typeof cascadeRootId === 'string' && cascadeRootId !== '' && cascadeRootId !== sessionId;
  const trashDir = join(
    trashRoot,
    isCascadeChild
      ? `v2-${retentionKey(sessionId)}-${randomUUID()}-c${retentionKey(cascadeRootId).slice(0, 12)}`
      : `v2-${retentionKey(sessionId)}-${randomUUID()}`,
  );
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Session contains a link; move refused.');
    if (!PAYLOAD_NAME.test(entry.name)) continue;
    if (!entry.isFile()) throw new Error('Unexpected log type; move refused.');
    const to = `${entry.name}.trash`;
    try {
      await lstat(join(dir, to));
      throw new Error('Retained payload already exists; move refused.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    files.push({ from: entry.name, to });
  }
  if (!files.length) throw new Error('No canonical log payload.');

  // Persist the recovery plan BEFORE the first rename. A crash leaves the
  // plan next to the payloads, whether or not the directory move committed.
  const plan = isCascadeChild
    ? { id: sessionId, cwd, deletedAt: new Date().toISOString(), files, cascadeRoot: cascadeRootId }
    : { id: sessionId, cwd, deletedAt: new Date().toISOString(), files };
  const manifestPath = join(dir, 'manifest.json');
  const manifest = await open(manifestPath, 'wx', 0o600);
  const renamed = [];
  try {
    try {
      await manifest.writeFile(JSON.stringify(plan, null, 2) + '\n');
      await manifest.sync();
    } finally { await manifest.close(); }
    for (const row of files) {
      await renameFn(join(dir, row.from), join(dir, row.to));
      renamed.push(row);
    }
    await renameFn(dir, trashDir);
    return async () => {
      await plainDirectory(trashRoot);
      await plainDirectory(trashDir);
      const temporary = join(trashDir, `manifest-${randomUUID()}.tmp`);
      const completed = await open(temporary, 'wx', 0o600);
      try {
        await completed.writeFile(JSON.stringify({ ...plan, detached: true }, null, 2) + '\n');
        await completed.sync();
      } finally { await completed.close(); }
      await renameFn(temporary, join(trashDir, 'manifest.json'));
    };
  } catch {
    let incomplete = false;
    for (const row of renamed.reverse()) {
      try {
        // Do not use rename for rollback: on POSIX it replaces an occupied
        // name. Link exclusively first; keep both sides on uncertain state.
        await link(join(dir, row.to), join(dir, row.from));
        await unlink(join(dir, row.to));
      } catch { incomplete = true; }
    }
    if (!incomplete) {
      try { await unlink(manifestPath); } catch { incomplete = true; }
    }
    if (incomplete) throw new RecoveryRequiredError();
    throw new Error('Move failed; original payload names retained.');
  }
}

async function safeProtectionFailure(deps, sessionId) {
  let verdict;
  try {
    verdict = await safeProtectionForDeps(deps, sessionId);
  } catch {
    return failure(503, 'protection-unknown', 'Cannot verify Safe protection; original logs retained.');
  }
  if (verdict.status === 'protected') {
    return failure(409, 'session-protected', `session '${sessionId}' is protected in the Archive Safe and cannot be deleted`);
  }
  if (verdict.status === 'unknown') {
    return failure(503, 'protection-unknown', `cannot verify Safe protection for session '${sessionId}' (${verdict.reason}); original logs retained`);
  }
  return null;
}

function isSubagentHeader(header) {
  return header?.origin === 'subagent' || (Number(header?.delegationDepth) || 0) > 0;
}

function deletionClosure(rootId, headers, sessionsService) {
  const byParent = new Map();
  const add = (h) => {
    if (!isSubagentHeader(h) || typeof h.id !== 'string' || typeof h.parentSession !== 'string') return;
    if (!byParent.has(h.parentSession)) byParent.set(h.parentSession, []);
    byParent.get(h.parentSession).push(h.id);
  };
  for (const h of headers ?? []) add(h);
  for (const s of sessionsService?.list?.() ?? []) add(s?.header);
  const visited = new Set();
  const postOrder = [];
  const visit = (id) => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const childId of byParent.get(id) ?? []) visit(childId);
    postOrder.push(id);
  };
  visit(rootId);
  return postOrder;
}

function defaultSpillSessionDir(spillRoot, sessionId) {
  // Matches @deepseek-ai/dsh-spill-local's `sessionDir(root, sessionId)`.
  return join(spillRoot, `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`);
}

async function cleanSpill(deps, sessionId) {
  try {
    const spillRoot = deps.spillStore?.root;
    if (typeof spillRoot !== 'string' || !isAbsolute(spillRoot)) return;
    let dir;
    if (typeof deps.spillSessionDir === 'function') {
      dir = deps.spillSessionDir(spillRoot, sessionId);
    } else if (typeof deps.spillStore?.sessionDir === 'function') {
      dir = deps.spillStore.sessionDir(sessionId);
    } else {
      const spillMod = await import('@deepseek-ai/dsh-spill-local').catch(() => null);
      dir = typeof spillMod?.sessionDir === 'function'
        ? spillMod.sessionDir(spillRoot, sessionId)
        : defaultSpillSessionDir(spillRoot, sessionId);
    }
    if (typeof dir !== 'string' || !inside(resolve(spillRoot), resolve(dir))) {
      deps.logger?.warn?.(`spig-dsh-toolkit:mobile spill cleanup refused escaping path for '${sessionId}'`);
      return;
    }
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    deps.logger?.warn?.(`spig-dsh-toolkit:mobile spill cleanup failed for '${sessionId}': ${String(error)}`);
  }
}

function inspectLiveTeardown(deps, targetId) {
  if (isAgentCreationInProgress(deps.agents, targetId)) {
    return {
      error: failure(409, 'session-busy', `session '${targetId}' has another lifecycle operation in progress`),
    };
  }
  const live = deps.sessions?.get(targetId);
  const agent = deps.agents?.get(targetId);
  if (live === undefined && agent === undefined) return { live: false };
  const entry = agent === undefined ? undefined : capturedHandleForSession(deps.agents, targetId);
  const handle = entry?.handle;
  // A previous disposal attempt left this handle's state uncertain
  // (failed, expired, or agent still registered): refuse before
  // cancelling again — dispose() may be called only once per handle.
  if (entry && hasDisposeBeenAttempted(entry.handle)) {
    return {
      error: failure(
        409,
        'session-busy',
        `session '${targetId}' cannot be safely closed: disposal was already attempted for its handle and the outcome is uncertain; original logs retained`,
      ),
    };
  }
  if (handle === undefined || unwrapCordisOriginal(agent.session) !== unwrapCordisOriginal(live) || typeof agent.cancel !== 'function'
    || typeof agent.whenIdle !== 'function' || typeof deps.sessions?.flush !== 'function') {
    return {
      error: failure(
        409,
        'session-busy',
        `session '${targetId}' has no captured public lifecycle capability; stop it through its owner before deleting`,
      ),
    };
  }
  return { live: true, session: live, agent, entry };
}

async function teardownLiveSession(deps, targetId, idleTimeoutMs) {
  const inspected = inspectLiveTeardown(deps, targetId);
  if (inspected.error) return inspected.error;
  if (!inspected.live) return null;
  const { session: live, agent, entry } = inspected;
  try {
    const assertCurrent = () => {
      if (capturedHandleForSession(deps.agents, targetId) !== entry
        || unwrapCordisOriginal(deps.sessions.get(targetId)) !== unwrapCordisOriginal(live)) {
        throw new Error('Session generation changed during teardown');
      }
    };
    assertCurrent();
    agent.cancel({ kind: 'disposed' });
    await withTimeout(agent.whenIdle(), `agent '${targetId}' did not reach idle`, idleTimeoutMs);
    assertCurrent();
    if (await withTimeout(deps.sessions.flush(live), 'Session flush timed out', idleTimeoutMs) !== true) {
      throw new Error('no durability listener confirmed the session flush');
    }
    assertCurrent();
    await withTimeout(disposeCapturedHandleOnce(entry), `agent '${targetId}' disposal did not complete`, idleTimeoutMs);
    if (deps.agents.get(targetId) !== undefined || deps.sessions.get(targetId) !== undefined) {
      throw new Error('public lifecycle disposal left a live agent or session');
    }
    forgetCapturedHandle(deps.agents, entry.agent);
    return null;
  } catch {
    return failure(409, 'session-busy', 'Cannot safely close the session; original logs retained.');
  }
}

export async function deleteSession(deps, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    return failure(400, 'invalid-session-id', 'sessionId must be a non-empty string');
  }
  const root = deps.persistence?.config?.root;
  if (typeof root !== 'string' || root === '') {
    return failure(503, 'persistence-unavailable', 'session persistence has no storage root');
  }
  // Serialize Toolkit operations per session closure (doc-mestre §5.1.4):
  // acquire the full sorted closure (root + subagent descendants) once so
  // concurrent Archive or Mobile deletions never deadlock or interleave.
  const release = installSessionDeletionLifecycle(deps.agents);
  try {
    let initialClosure = [sessionId];
    try {
      const raw = await deps.persistence.list();
      const headers = raw.map((entry) => entry.header ?? entry);
      initialClosure = deletionClosure(sessionId, headers, deps.sessions);
    } catch {
      initialClosure = [sessionId];
    }
    return await withSessionOperations(initialClosure, () => deleteSessionLocked(deps, sessionId, root, initialClosure));
  } finally { release(); }
}

async function deleteSessionLocked(deps, sessionId, root, lockedIds) {
  const lockedSet = new Set(lockedIds);
  for (const id of lockedIds) {
    if (deleting.has(id) || isAgentCreationInProgress(deps.agents, id)) {
      return failure(409, 'session-busy', `session '${id}' has another lifecycle operation in progress`);
    }
  }
  const idleTimeoutMs = typeof deps.idleTimeoutMs === 'number' && deps.idleTimeoutMs > 0
    ? deps.idleTimeoutMs
    : DEFAULT_IDLE_TIMEOUT_MS;
  for (const id of lockedIds) deleting.add(id);
  try {
    let allHeaders;
    let byId;
    let workspaces;
    try {
      allHeaders = (await deps.persistence.list()).map((entry) => entry.header ?? entry);
      byId = new Map(allHeaders.map((header) => [header.id, header]));
      workspaces = deps.workspaceRegistry === undefined ? [] : deps.workspaceRegistry.list();
      if (!Array.isArray(workspaces) || workspaces.some((row) => typeof row.detachSession !== 'function')) {
        throw new Error('workspace public detachSession API is unavailable');
      }
    } catch {
      return failure(500, 'delete-lookup-failed', 'Cannot inspect session deletion.');
    }
    const closure = deletionClosure(sessionId, allHeaders, deps.sessions);
    for (const id of closure) {
      if (!lockedSet.has(id)) {
        return failure(409, 'session-busy', `session '${sessionId}' changed while deletion was being prepared; try again`);
      }
    }
    // An unresolved move also fences a newly created session with the same id.
    try {
      for (const id of closure) {
        if (await retainedPlan(root, id)) {
          return failure(500, 'recovery-required', 'Logs already retained. Inspect workspace references before retrying.');
        }
      }
    } catch {
      return failure(500, 'recovery-required', 'Cannot verify retained recovery records.');
    }
    const snapshot = byId.get(sessionId);
    if (snapshot === undefined) {
      try {
        if (await interruptedSource(root, sessionId)) {
          return failure(500, 'recovery-required', 'Interrupted move found in session storage. Inspect recovery artifacts.');
        }
      } catch {
        return failure(500, 'recovery-required', 'Cannot verify the original session directory.');
      }
      return failure(404, 'session-not-found', `no such session '${sessionId}'`);
    }
    // T5 (§5.2 / UNIVERSAL-LAB): persisted Safe protection survives the
    // owning component being unmounted. Check root AND all subagent
    // descendants up front before any teardown or log movement.
    for (const id of closure) {
      const protectionFailure = await safeProtectionFailure(deps, id);
      if (protectionFailure) return protectionFailure;
    }
    const liveHeaderById = new Map();
    for (const s of deps.sessions?.list?.() ?? []) {
      if (typeof s?.id === 'string' && s?.header) liveHeaderById.set(s.id, s.header);
    }
    const resolvedRoot = resolve(root);
    const targets = [];
    for (const id of closure) {
      let snap = byId.get(id);
      let fromLiveOnly = false;
      if (snap === undefined) {
        try {
          if (await interruptedSource(root, id)) {
            return failure(500, 'recovery-required', 'Interrupted move found in session storage. Inspect recovery artifacts.');
          }
        } catch {
          return failure(500, 'recovery-required', 'Cannot verify the original session directory.');
        }
        snap = liveHeaderById.get(id) ?? deps.sessions?.get?.(id)?.header;
        if (snap === undefined) continue;
        fromLiveOnly = true;
      }
      const project = join(resolvedRoot, snap.cwd === undefined ? '_no-cwd' : projectKey(snap.cwd));
      const dir = join(project, encodeSegment(id));
      if (!inside(resolvedRoot, dir)) {
        return failure(500, 'delete-failed', 'session directory escapes its storage root');
      }
      // A previous move or rollback may have stopped between filesystem steps.
      // Do not infer ownership from a surviving header or repeat teardown.
      try {
        await plainDirectory(project);
        if (await sourceEvidence(dir)) {
          return failure(500, 'recovery-required', 'Existing recovery artifacts require inspection before deletion.');
        }
      } catch (error) {
        if (error.code === 'ENOENT') {
          if (fromLiveOnly) continue;
        } else {
          return failure(500, 'delete-failed', 'Cannot inspect session directory.');
        }
      }
      if (fromLiveOnly) {
        let names;
        try { names = await readdir(dir); }
        catch (error) {
          if (error.code === 'ENOENT') continue;
          return failure(500, 'delete-failed', 'Cannot inspect session directory.');
        }
        if (!names.some((name) => PAYLOAD_NAME.test(name))) continue;
      }
      targets.push({ id, snap, dir });
    }
    // Pre-validate every live session in the closure before cancelling or
    // disposing any subagent, so an uncaptured root/sibling handle aborts
    // cleanly without collateral teardown.
    for (const id of closure) {
      const inspected = inspectLiveTeardown(deps, id);
      if (inspected.error) return inspected.error;
    }
    for (const id of closure) {
      const teardownFailure = await teardownLiveSession(deps, id, idleTimeoutMs);
      if (teardownFailure) return teardownFailure;
    }
    // Revalidate inside the critical section (§5.1.4): the internal lock
    // cannot stop Host actions, so a session (re)created outside the
    // Toolkit after the lookup above must abort before any log is moved.
    for (const id of closure) {
      if (deps.agents?.get?.(id) !== undefined || deps.sessions?.get?.(id) !== undefined) {
        return failure(409, 'session-busy', `session '${id}' changed during deletion; original logs retained`);
      }
    }
    // Protection may have been recorded while teardown was running;
    // revalidate immediately before moving any log.
    for (const id of closure) {
      const lateProtectionFailure = await safeProtectionFailure(deps, id);
      if (lateProtectionFailure) return lateProtectionFailure;
    }
    const markDetachedList = [];
    try {
      for (const target of targets) {
        const markDetached = await moveToTrash(
          resolvedRoot,
          target.dir,
          target.snap.cwd,
          target.id,
          deps.trashRename ?? rename,
          sessionId,
        );
        markDetachedList.push(markDetached);
      }
    } catch (error) {
      if (error instanceof RecoveryRequiredError || markDetachedList.length > 0) {
        return failure(
          500,
          'recovery-required',
          markDetachedList.length > 0 && !(error instanceof RecoveryRequiredError)
            ? 'Cascade move partially completed; prior sessions are retained in .sessions-trash. Check workspace references and recovery manifests before retrying.'
            : 'Move interrupted. Check the session directory and its recovery manifest before retrying.',
        );
      }
      return failure(500, 'delete-failed', 'Session move failed; original payload names retained.');
    }
    let inconsistent = false;
    for (const id of closure) {
      for (const workspace of workspaces) {
        try {
          await workspace.detachSession(id);
        } catch { inconsistent = true; }
      }
      await cleanSpill(deps, id);
      if (typeof deps.sessionProjectionCache?.requireTable === 'function') {
        try { await deps.sessionProjectionCache.requireTable().delete(id); } catch {}
      }
      deps.workspaceRegistry?.headers?.delete?.(id);
      deps.workspaceRegistry?.sessionPaths?.delete?.(id);
      deps.workspaceRegistry?.invalidSessionPaths?.delete?.(id);
      deps.workspaceRegistry?.missingSessionPaths?.delete?.(id);
    }
    if (!inconsistent) {
      for (const markDetached of markDetachedList) {
        try { await markDetached(); } catch { inconsistent = true; }
      }
    }
    if (inconsistent) {
      return failure(500, 'recovery-required', 'Logs retained in .sessions-trash. Check workspace references on the Host before retrying.');
    }
    for (const id of closure) {
      try { deps.emitRemoved?.(id); } catch {}
    }
    return { status: 200, ok: true, deleted: sessionId };
  } finally {
    for (const id of lockedIds) deleting.delete(id);
  }
}
