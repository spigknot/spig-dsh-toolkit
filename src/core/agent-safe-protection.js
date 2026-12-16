/**
 * Read-only persisted Safe (cofre) protection evidence for destructive
 * Toolkit operations (doc-mestre §5.2; UNIVERSAL-LAB: "sem silenciar
 * proteção persistida do cofre; na dúvida, recusar mutações").
 *
 * The Safe belongs to the Archive Manager, but its protection must remain
 * readable when Archive is unmounted, so this module deliberately does
 * NOT import any sibling component. The on-disk format is parsed by the
 * shared pure parser from `core/trash-registry.js` (`parse`/`validEntry`,
 * exported there) — never duplicated here. Semantics mirror
 * `TrashStore._load` fail-closed rules and the Archive runtime guard:
 * ENOENT = clean; non-ENOENT read error / corrupt JSON / partial invalid
 * entries / newer-than-supported format = inconclusive (never "clean");
 * any valid entry whose sessionId matches protects (`hiddenIds`).
 *
 * Single origin, no ambient consultation: paths come from exactly one
 * configured source, in this precedence —
 *   1. explicit `safePath`/`safePaths`;
 *   2. the real `dshHomePath` (resolver fn from `@deepseek-ai/dsh-home-paths`
 *      as injected by the Mobile runtime, or a plain home directory),
 *      via the shared `defaultSafePath(fn)` derivation;
 *   3. the sibling of an explicit `trashPath` (the Archive override rule);
 *   4. an injected `isSessionProtected` predicate (only with no file source).
 * No other profile/home is consulted, and foreign roots (e.g. the session
 * persistence root) are never inferred. With no source configured the
 * verdict is `clean/no-source` — callers in production must inject the
 * real `dshHomePath`/`safePath` (the Mobile runtime does).
 *
 * This module only reads. It never writes preferences, never creates a
 * trash, and never mutates the Safe store. Callers must refuse the
 * destructive operation on BOTH `protected` and `unknown` verdicts.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { TRASH_FORMAT, defaultSafePath, parse } from './trash-registry.js';

export const SAFE_STORE_FILENAME = 'archive-safe.json';

function toAbsolute(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return undefined;
  try {
    return resolve(filePath);
  } catch {
    return undefined;
  }
}

/**
 * Validate the caller-provided `dshHomePath` WITHOUT the ambient fallback
 * hidden inside `defaultStorePath` (which catches a throwing resolver and
 * silently falls back to `DSH_HOME`/`~/.dsh`). A provided-but-invalid
 * resolver must never consult another profile: it is inconclusive.
 */
function resolveDshHomeCandidate(dshHomePath) {
  if (dshHomePath === undefined) return { provided: false };
  if (typeof dshHomePath === 'function') {
    let result;
    try {
      result = dshHomePath('plugins', 'spig-dsh-toolkit', SAFE_STORE_FILENAME);
    } catch {
      return { provided: true, valid: false, reason: 'dshHomePath-threw' };
    }
    if (typeof result !== 'string' || result.trim() === '') {
      return { provided: true, valid: false, reason: 'dshHomePath-invalid' };
    }
    const absolute = toAbsolute(result);
    if (!absolute) return { provided: true, valid: false, reason: 'dshHomePath-invalid' };
    return { provided: true, valid: true, path: absolute };
  }
  if (typeof dshHomePath === 'string') {
    if (dshHomePath.trim() === '') return { provided: true, valid: false, reason: 'dshHomePath-invalid' };
    let base;
    try {
      base = resolve(dshHomePath);
    } catch {
      return { provided: true, valid: false, reason: 'dshHomePath-invalid' };
    }
    return { provided: true, valid: true, path: join(base, 'plugins', 'spig-dsh-toolkit', SAFE_STORE_FILENAME) };
  }
  return { provided: true, valid: false, reason: 'dshHomePath-invalid' };
}

/**
 * The single-origin Safe-store path(s) for `options`:
 * `{ safePath, safePaths[], dshHomePath (string dir or resolver fn), trashPath }`.
 * An explicit path wins alone; otherwise the validated real dshHomePath
 * derivation (a provided-but-invalid resolver yields NO candidate — the
 * verdict path returns unknown before consulting anything else);
 * otherwise the trashPath sibling. Empty when no source is configured.
 */
export function safeStoreCandidates(options = {}) {
  const candidates = [];
  const add = (filePath) => {
    const absolute = toAbsolute(filePath);
    if (absolute && !candidates.includes(absolute)) candidates.push(absolute);
  };

  const explicit = [
    options.safePath,
    ...(Array.isArray(options.safePaths) ? options.safePaths : []),
  ].filter((filePath) => typeof filePath === 'string' && filePath.trim() !== '');
  if (explicit.length > 0) {
    for (const filePath of explicit) add(filePath);
    return candidates;
  }

  const dsh = resolveDshHomeCandidate(options.dshHomePath);
  if (dsh.provided) {
    if (dsh.valid) add(dsh.path);
    return candidates;
  }

  const trashAbsolute = toAbsolute(options.trashPath);
  if (trashAbsolute) add(join(dirname(trashAbsolute), SAFE_STORE_FILENAME));

  return candidates;
}

async function readSafeFileVerdict(filePath, sessionId) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent', reason: 'missing', path: filePath };
    return { status: 'unknown', reason: 'unreadable', path: filePath };
  }

  let parsed;
  try {
    parsed = parse(raw);
  } catch {
    return { status: 'unknown', reason: 'corrupt', path: filePath };
  }
  if (!Number.isSafeInteger(parsed.version) || parsed.version < 0 || parsed.version > TRASH_FORMAT) {
    return { status: 'unknown', reason: 'newer-format', path: filePath };
  }
  if (parsed.partial) {
    return { status: 'unknown', reason: 'partial', path: filePath };
  }
  if (parsed.entries.some((entry) => entry.sessionId === sessionId)) {
    return { status: 'protected', reason: 'entry-found', path: filePath };
  }
  return { status: 'clean', reason: 'no-entry', path: filePath };
}

/**
 * Verdict for one session: `{status:'protected'|'clean'|'unknown', reason, path?}`.
 * `protected` dominates, then `unknown` (inconclusive evidence), then
 * `clean`. The injected predicate is consulted only when no file source
 * is configured; with no source at all the verdict is `clean/no-source`.
 */
export async function readSafeProtection(sessionId, options = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') {
    return { status: 'unknown', reason: 'invalid-session-id' };
  }

  // A provided-but-invalid dshHomePath is inconclusive on its own: never
  // fall back to trashPath, ambient profiles, predicates or no-source.
  const dsh = resolveDshHomeCandidate(options.dshHomePath);
  if (dsh.provided && !dsh.valid) {
    return { status: 'unknown', reason: dsh.reason };
  }

  const candidates = safeStoreCandidates(options);
  if (candidates.length === 0 && typeof options.isSessionProtected !== 'function') {
    return { status: 'clean', reason: 'no-source' };
  }

  let sawUnknown;
  for (const filePath of candidates) {
    const verdict = await readSafeFileVerdict(filePath, sessionId);
    if (verdict.status === 'protected') return verdict;
    if (verdict.status === 'unknown' && !sawUnknown) sawUnknown = verdict;
  }

  if (candidates.length === 0 && typeof options.isSessionProtected === 'function') {
    try {
      const verdict = options.isSessionProtected(sessionId);
      if (verdict === true) return { status: 'protected', reason: 'predicate-protected' };
      if (verdict !== false && !sawUnknown) sawUnknown = { status: 'unknown', reason: 'predicate-inconclusive' };
    } catch {
      if (!sawUnknown) sawUnknown = { status: 'unknown', reason: 'predicate-error' };
    }
  }

  if (sawUnknown) return sawUnknown;
  return { status: 'clean', reason: 'no-entry' };
}

/**
 * Verdict from a Mobile `deleteSession` deps object. Supported optional
 * fields (all read-only): `safePaths`, `safePath`/`safeFilePath`/`safeStorePath`,
 * `dshHomePath` (the real resolver fn or a home dir), `trashPath`, and
 * `isSessionProtected(sessionId)`. The persistence root is never used
 * to infer a Safe location.
 */
export async function safeProtectionForDeps(deps, sessionId) {
  return readSafeProtection(sessionId, {
    safePath: deps?.safePath ?? deps?.safeFilePath ?? deps?.safeStorePath,
    safePaths: deps?.safePaths,
    dshHomePath: deps?.dshHomePath,
    trashPath: deps?.trashPath,
    isSessionProtected: deps?.isSessionProtected,
  });
}
