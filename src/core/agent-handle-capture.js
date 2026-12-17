/**
 * Centralized public-AgentHandle capture for the Toolkit (doc-mestre §5.1).
 *
 * Why interception at all: the public Host `agents` service exposes
 * `create`/`resume` returning an `AgentHandle` (the public `dispose()`
 * capability Mobile deletion relies on, M3), but `agents.get(id)` returns
 * only the `Agent`, and the `agent/created` event payload carries no
 * handle. There is therefore no public way to obtain the handle of an
 * already-live agent, so §5.1.1 allows the fallback applied here: the
 * minimal interception of the public factory boundary, centralized in a
 * single runtime per *real* service instance — never per Cordis proxy and
 * never per component. No private registry is read or modified.
 *
 * Guarantees:
 * - Original property descriptors are recorded at install time, keeping
 *   own properties distinct from inherited ones. When the last consumer
 *   releases (and no creation is in flight), restoration is exact: the
 *   original own descriptor is put back, or the created own shadow is
 *   deleted so the inherited method shows through again. A third-party
 *   replacement installed after the capture is never overwritten.
 * - Each consumer acquires/releases independently (reference counted);
 *   an in-flight create/resume also pins the capture until it settles.
 * - Handles are indexed weakly by agent identity, plus an explicit
 *   session-id index carrying a generation that advances on reuse and on
 *   eviction. Lookups revalidate against `agents.get(id)` and evict
 *   stale entries instead of trusting them.
 * - `withSessionOperation(s)` serializes Toolkit operations per session
 *   (same-context nesting is reentrant). This lock orders Toolkit work
 *   only; it cannot stop Host-side actions, so callers must revalidate
 *   generation/activity/protection/handle ownership inside the section.
 *
 * Multi-key contract (verified in test/agent-safe-protection.test.mjs and
 * test/agent-handle-capture.test.mjs): `withSessionOperations` always
 * acquires in sorted order, so concurrent multi-key operations cannot
 * deadlock each other. Locking a root key first and only then acquiring
 * the closure could deadlock against another overlapping operation, so
 * acquisition must be in globally ascending order: consumers acquire
 * their full ordered closure once, from empty (physical-delete does
 * exactly this), and this module REFUSES an out-of-order nested
 * acquisition (held max key greater than the requested key) instead of
 * deadlocking. Same-key nesting in the same async context remains
 * reentrant, tracked by ACTIVE tokens: a stale async context inherited
 * from a released holder is NOT reentrant (its token is gone) and queues
 * normally. A detached same-key promise created inside a holder is part
 * of that holder — the holder's release waits for it — so it can never
 * run concurrently past the release and bypass the queue.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const FACTORY_METHODS = ['create', 'resume'];

const runtimes = new WeakMap();

/** Unwrap Cordis service/agent proxies to the real object behind them. */
export function unwrapCordisOriginal(value) {
  let current = value;
  const seen = new Set();
  for (let i = 0; i < 16; i += 1) {
    if (!current || (typeof current !== 'object' && typeof current !== 'function')) return current;
    if (seen.has(current)) return current;
    seen.add(current);
    let original;
    try {
      original = current[CORDIS_ORIGINAL];
    } catch {
      return current;
    }
    if (!original || (typeof original !== 'object' && typeof original !== 'function') || original === current) {
      return current;
    }
    current = original;
  }
  return current;
}

function looksLikeAgentsService(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof value.create === 'function' || typeof value.resume === 'function';
  } catch {
    return false;
  }
}

/**
 * Resolve the real `agents` service from any of the shapes callers hold:
 * the service itself (possibly a Cordis proxy), a scoped context exposing
 * `.agents`, or a context-like owner exposing `.get('agents')`.
 */
export function resolveRealAgentsService(owner) {
  if (owner === undefined || owner === null) return undefined;
  const direct = unwrapCordisOriginal(owner);
  if (looksLikeAgentsService(direct)) return direct;

  try {
    const nested = owner?.agents ?? (direct !== owner ? direct?.agents : undefined);
    const unwrapped = unwrapCordisOriginal(nested);
    if (looksLikeAgentsService(unwrapped)) return unwrapped;
    if (nested && unwrapped && typeof unwrapped === 'object') return unwrapped;
  } catch {
    // fall through to the get('agents') shape
  }

  if (typeof owner?.get === 'function') {
    try {
      const got = unwrapCordisOriginal(owner.get('agents'));
      if (looksLikeAgentsService(got)) return got;
      if (got && typeof got === 'object') return got;
    } catch {
      // not a context-like owner
    }
  }

  return direct && typeof direct === 'object' ? direct : undefined;
}

function isCreating(runtime, sessionId) {
  if (!runtime || typeof sessionId !== 'string') return false;
  return (runtime.creating.get(sessionId) ?? 0) > 0;
}

function evictEntry(runtime, entry, { advanceGeneration = true } = {}) {
  if (!entry) return false;
  let removed = false;
  if (runtime.bySession.get(entry.sessionId) === entry) {
    runtime.bySession.delete(entry.sessionId);
    removed = true;
  }
  try {
    if (runtime.byAgent.get(entry.agent) === entry) runtime.byAgent.delete(entry.agent);
    if (entry.handleAgent && entry.handleAgent !== entry.agent
      && runtime.byAgent.get(entry.handleAgent) === entry) {
      runtime.byAgent.delete(entry.handleAgent);
    }
  } catch {
    // WeakMap cleanup is best-effort by construction
  }
  if (advanceGeneration) {
    runtime.generations.set(
      entry.sessionId,
      Math.max(runtime.generations.get(entry.sessionId) ?? entry.generation, entry.generation) + 1,
    );
  }
  const cleanups = [...entry.cleanups.values()];
  entry.cleanups.clear();
  for (const cleanup of cleanups.reverse()) {
    try { cleanup(); } catch { /* consumer cleanup must not break eviction */ }
  }
  return removed;
}

function runConsumerCleanups(runtime, token) {
  for (const entry of [...runtime.bySession.values()]) {
    const cleanup = entry.cleanups.get(token);
    if (cleanup === undefined) continue;
    entry.cleanups.delete(token);
    try { cleanup(); } catch { /* see evictEntry */ }
  }
}

function validatedEntry(runtime, entry) {
  if (!entry || runtime.restored) return undefined;
  if (runtime.generations.get(entry.sessionId) !== entry.generation) {
    if (runtime.bySession.get(entry.sessionId) === entry) {
      evictEntry(runtime, entry, { advanceGeneration: false });
    }
    return undefined;
  }
  let getFn;
  try {
    getFn = runtime.raw.get;
  } catch {
    return entry;
  }
  if (typeof getFn === 'function') {
    let current;
    try {
      current = runtime.raw.get(entry.sessionId);
    } catch {
      return undefined; // fail closed: no trustworthy handle right now
    }
    if (current === undefined || unwrapCordisOriginal(current) !== entry.agent) {
      evictEntry(runtime, entry);
      return undefined;
    }
  }
  return entry;
}

function captureForSession(runtime, sessionId) {
  if (!runtime || typeof sessionId !== 'string') return undefined;
  return validatedEntry(runtime, runtime.bySession.get(sessionId));
}

function captureForAgent(runtime, agent) {
  if (!runtime || !agent || (typeof agent !== 'object' && typeof agent !== 'function')) return undefined;
  let entry;
  try {
    entry = runtime.byAgent.get(agent) ?? runtime.byAgent.get(unwrapCordisOriginal(agent));
  } catch {
    return undefined;
  }
  if (!entry) return undefined;
  return validatedEntry(runtime, entry);
}

function forgetAgent(runtime, agent) {
  const entry = captureForAgent(runtime, agent)
    ?? (() => {
      try {
        return runtime.byAgent.get(agent) ?? runtime.byAgent.get(unwrapCordisOriginal(agent));
      } catch {
        return undefined;
      }
    })();
  if (!entry) return false;
  return evictEntry(runtime, entry);
}

function forgetSession(runtime, sessionId, expectedAgent) {
  if (!runtime || typeof sessionId !== 'string') return false;
  const entry = runtime.bySession.get(sessionId);
  if (!entry) return false;
  if (expectedAgent !== undefined && unwrapCordisOriginal(expectedAgent) !== entry.agent) return false;
  return evictEntry(runtime, entry);
}

const disposeAttemptedHandles = new WeakSet();

function handleOf(entryOrHandle) {
  if (entryOrHandle && typeof entryOrHandle === 'object' && 'handle' in entryOrHandle) {
    return entryOrHandle.handle;
  }
  return entryOrHandle;
}

/** True once `dispose()` has been invoked on this exact AgentHandle, however it ended. */
export function hasDisposeBeenAttempted(entryOrHandle) {
  const handle = handleOf(entryOrHandle);
  return !!handle
    && (typeof handle === 'object' || typeof handle === 'function')
    && disposeAttemptedHandles.has(handle);
}

/**
 * Call `handle.dispose()` exactly once per AgentHandle object. The
 * attempt is consumed *before* invoking (including failure, expiry or a
 * dispose that leaves the agent registered), so a retry can never call
 * dispose again on the same handle: it rejects with "already attempted"
 * without touching the handle, and callers must refuse further
 * lifecycle actions (cancel/dispose) for that session first.
 */
export async function disposeCapturedHandleOnce(entryOrHandle) {
  const handle = handleOf(entryOrHandle);
  if (!handle || typeof handle.dispose !== 'function') {
    throw new Error('captured AgentHandle has no public dispose capability');
  }
  if (disposeAttemptedHandles.has(handle)) {
    throw new Error('dispose() was already attempted for this AgentHandle; refusing a second call');
  }
  disposeAttemptedHandles.add(handle);
  if (entryOrHandle && typeof entryOrHandle === 'object' && 'handle' in entryOrHandle) {
    entryOrHandle.disposeAttempted = true;
  }
  return handle.dispose();
}

function registerCapturedHandle(runtime, requestedId, handle) {
  const handleAgent = handle?.agent;
  if (!handleAgent || (typeof handleAgent !== 'object' && typeof handleAgent !== 'function')) return;
  if (typeof handle?.dispose !== 'function') return;
  const rawAgent = unwrapCordisOriginal(handleAgent);
  if (!rawAgent || (typeof rawAgent !== 'object' && typeof rawAgent !== 'function')) return;
  const sessionId = requestedId ?? rawAgent.id ?? handleAgent.id;
  if (typeof sessionId !== 'string' || sessionId === '') return;

  const generation = (runtime.generations.get(sessionId) ?? 0) + 1;
  runtime.generations.set(sessionId, generation);
  const entry = {
    handle,
    agent: rawAgent,
    rawAgent,
    handleAgent,
    sessionId,
    generation,
    disposeAttempted: false,
    cleanups: new Map(),
  };
  const previous = runtime.bySession.get(sessionId);
  if (previous) evictEntry(runtime, previous, { advanceGeneration: false });

  runtime.bySession.set(sessionId, entry);
  runtime.byAgent.set(rawAgent, entry);
  if (handleAgent !== rawAgent) runtime.byAgent.set(handleAgent, entry);

  for (const [token, listener] of [...runtime.listeners.entries()]) {
    try {
      const cleanup = listener(entry);
      if (typeof cleanup === 'function') entry.cleanups.set(token, cleanup);
    } catch {
      // A consumer observer must never break the host factory call.
    }
  }
}

async function invokeFactory(runtime, record, method, thisArg, args) {
  const opts = args[0];
  const requestedId = method === 'resume'
    ? (opts?.resumeSessionId ?? opts?.sessionId)
    : (opts?.sessionId ?? opts?.resumeSessionId ?? opts?.id);
  const sessionId = typeof requestedId === 'string' && requestedId !== '' ? requestedId : undefined;

  for (const blocker of [...runtime.blockers.values()]) {
    const verdict = blocker(sessionId, method);
    if (verdict) throw verdict instanceof Error ? verdict : new Error(String(verdict));
  }

  if (sessionId) runtime.creating.set(sessionId, (runtime.creating.get(sessionId) ?? 0) + 1);
  runtime.inFlight += 1;
  try {
    const handle = await Reflect.apply(record.original, thisArg, args);
    registerCapturedHandle(runtime, sessionId, handle);
    return handle;
  } finally {
    runtime.inFlight -= 1;
    if (sessionId) {
      const next = (runtime.creating.get(sessionId) ?? 1) - 1;
      if (next > 0) runtime.creating.set(sessionId, next);
      else runtime.creating.delete(sessionId);
    }
    maybeRestore(runtime);
  }
}

function installPatched(raw, record) {
  try {
    Object.defineProperty(raw, record.method, {
      value: record.patched,
      writable: true,
      configurable: true,
      enumerable: record.descriptor?.enumerable ?? false,
    });
  } catch {
    raw[record.method] = record.patched;
  }
}

function restoreRecord(runtime, record) {
  const raw = runtime.raw;
  try {
    let current;
    try {
      const own = Object.getOwnPropertyDescriptor(raw, record.method);
      current = own && 'value' in own ? own.value : raw[record.method];
    } catch {
      current = raw[record.method];
    }
    if (current !== record.patched) return; // a third party replaced it; never clobber
    if (record.hadOwn) {
      try {
        Object.defineProperty(raw, record.method, record.descriptor);
      } catch {
        raw[record.method] = record.original;
      }
    } else {
      delete raw[record.method];
    }
  } catch {
    // Restoration is best-effort per method; other methods still restore.
  }
}

function restoreRuntime(runtime) {
  if (runtime.restored) return;
  runtime.restored = true;
  for (const entry of [...runtime.bySession.values()]) evictEntry(runtime, entry);
  runtime.bySession.clear();
  runtime.listeners.clear();
  runtime.blockers.clear();
  runtime.consumers.clear();
  for (const record of [...runtime.records].reverse()) restoreRecord(runtime, record);
  if (runtimes.get(runtime.raw) === runtime) runtimes.delete(runtime.raw);
}

function maybeRestore(runtime) {
  if (runtime.restored || runtime.consumers.size > 0 || runtime.inFlight > 0) return;
  restoreRuntime(runtime);
}

function createRuntime(raw, methods) {
  const runtime = {
    raw,
    consumers: new Set(),
    blockers: new Map(),
    listeners: new Map(),
    bySession: new Map(),
    byAgent: new WeakMap(),
    generations: new Map(),
    creating: new Map(),
    inFlight: 0,
    records: [],
    restored: false,
  };
  try {
    for (const method of methods) {
      const descriptor = Object.getOwnPropertyDescriptor(raw, method) ?? null;
      const record = {
        method,
        descriptor,
        hadOwn: descriptor !== null,
        original: raw[method],
        patched: null,
      };
      record.patched = async function captureWrapped(...args) {
        return invokeFactory(runtime, record, method, this, args);
      };
      runtime.records.push(record);
      installPatched(raw, record);
    }
  } catch (error) {
    for (const record of [...runtime.records].reverse()) restoreRecord(runtime, record);
    throw error;
  }
  return runtime;
}

function makeInertController() {
  const released = () => {};
  return {
    released: true,
    release: released,
    onCapture: () => () => {},
    captureForSession: () => undefined,
    captureForAgent: () => undefined,
    forgetAgent: () => false,
    forgetSession: () => false,
    entries: () => [],
    isCreating: () => false,
    generationFor: () => 0,
  };
}

function makeController(runtime, token) {
  let released = false;
  const controller = {
    get released() { return released; },
    release() {
      if (released) return;
      released = true;
      runtime.consumers.delete(token);
      runtime.blockers.delete(token);
      runtime.listeners.delete(token);
      runConsumerCleanups(runtime, token);
      maybeRestore(runtime);
    },
    onCapture(listener) {
      if (released || runtime.restored || typeof listener !== 'function') return () => {};
      runtime.listeners.set(token, listener);
      for (const entry of controller.entries()) {
        try {
          const cleanup = listener(entry);
          if (typeof cleanup === 'function') entry.cleanups.set(token, cleanup);
        } catch {
          // observer errors must not break capture registration
        }
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (runtime.listeners.get(token) === listener) runtime.listeners.delete(token);
        runConsumerCleanups(runtime, token);
      };
    },
    captureForSession(sessionId) {
      return captureForSession(runtime, sessionId);
    },
    captureForAgent(agent) {
      return captureForAgent(runtime, agent);
    },
    forgetAgent(agent) {
      return forgetAgent(runtime, agent);
    },
    forgetSession(sessionId, expectedAgent) {
      return forgetSession(runtime, sessionId, expectedAgent);
    },
    entries() {
      return [...runtime.bySession.values()]
        .map((entry) => validatedEntry(runtime, entry))
        .filter(Boolean);
    },
    isCreating(sessionId) {
      return isCreating(runtime, sessionId);
    },
    generationFor(sessionId) {
      return runtime.generations.get(sessionId) ?? 0;
    },
  };
  return controller;
}

/**
 * Acquire the shared capture for the real `agents` service behind
 * `owner` (service, proxy, scoped context, or context-like owner).
 * Returns a controller; call `release()` (idempotent) when done.
 * `options.shouldBlockCreate(sessionId, method)` may return/throw an
 * error to refuse a creation before the host factory runs.
 * `options.onCapture(entry)` observes every captured handle, including
 * entries captured before this consumer acquired.
 */
export function acquireAgentHandleCapture(owner, options = {}) {
  const raw = resolveRealAgentsService(owner);
  if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) return makeInertController();

  let runtime = runtimes.get(raw);
  if (!runtime) {
    const methods = FACTORY_METHODS.filter((method) => {
      try { return typeof raw[method] === 'function'; } catch { return false; }
    });
    if (!methods.length) return makeInertController();
    runtime = createRuntime(raw, methods);
    runtimes.set(raw, runtime);
  }

  const token = {};
  runtime.consumers.add(token);
  if (typeof options?.shouldBlockCreate === 'function') {
    runtime.blockers.set(token, options.shouldBlockCreate);
  }
  const controller = makeController(runtime, token);
  if (typeof options?.onCapture === 'function') controller.onCapture(options.onCapture);
  return controller;
}

function runtimeFor(owner) {
  const raw = resolveRealAgentsService(owner);
  if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) return undefined;
  return runtimes.get(raw);
}

/** Captured public-handle entry for a live session, or undefined. */
export function capturedHandleForSession(owner, sessionId) {
  return captureForSession(runtimeFor(owner), sessionId);
}

/** Captured public-handle entry for an exact agent object, or undefined. */
export function capturedHandleForAgent(owner, agent) {
  return captureForAgent(runtimeFor(owner), agent);
}

/** Evict the captured entry for an exact agent (e.g. after disposal). */
export function forgetCapturedHandle(owner, agent) {
  const runtime = runtimeFor(owner);
  return runtime ? forgetAgent(runtime, agent) : false;
}

/** Evict the captured entry for a session id, optionally only for an expected agent. */
export function forgetCapturedSession(owner, sessionId, expectedAgent) {
  const runtime = runtimeFor(owner);
  return runtime ? forgetSession(runtime, sessionId, expectedAgent) : false;
}

/** True while a wrapped create/resume for this session is in flight. */
export function isAgentCreationInProgress(owner, sessionId) {
  return isCreating(runtimeFor(owner), sessionId);
}

// --- Per-session operation serialization (Toolkit-internal) ---

const operationTails = new Map();
const operationContext = new AsyncLocalStorage();
// Tokens currently holding a session lock. The ALS store carries token
// objects (not bare ids) so a stale inherited context — detached work
// outliving its released holder — is distinguishable from a live holder:
// only tokens still present here count as held.
const operationActiveTokens = new Set();

/**
 * Run `operation` serialized against other Toolkit operations for the
 * same session. Same-async-context nesting for the same session is
 * reentrant while its holder token is active. The queue entry is
 * installed synchronously so call order is lock order. This does not
 * block Host-side actions.
 */
export async function withSessionOperation(sessionId, operation) {
  if (typeof sessionId !== 'string' || sessionId === '') return operation();
  const held = operationContext.getStore();

  let reentrantParent;
  if (held) {
    for (const token of held) {
      if (token?.sessionId === sessionId && operationActiveTokens.has(token)) {
        reentrantParent = token;
        break;
      }
    }
  }
  if (reentrantParent) {
    // Part of the holder: track it so the holder's release waits for
    // detached same-key work instead of letting it bypass the queue.
    let childPromise;
    try {
      childPromise = Promise.resolve(operation());
    } catch (error) {
      throw error;
    }
    reentrantParent.children.add(childPromise);
    void childPromise.then(
      () => { reentrantParent.children.delete(childPromise); },
      () => { reentrantParent.children.delete(childPromise); },
    );
    return await childPromise;
  }

  if (held) {
    let maxHeld;
    for (const token of held) {
      if (!operationActiveTokens.has(token)) continue;
      const key = token?.sessionId;
      if (typeof key !== 'string' || key === '') continue;
      if (maxHeld === undefined || key > maxHeld) maxHeld = key;
    }
    if (maxHeld !== undefined && sessionId < maxHeld) {
      const error = new Error(
        `session lock order violation: cannot acquire '${sessionId}' while holding '${maxHeld}'; acquire the ordered closure once instead`,
      );
      error.code = 'session-lock-order';
      throw error;
    }
  }

  const previous = operationTails.get(sessionId) ?? Promise.resolve();
  let releaseCurrent;
  const current = new Promise((resolve) => { releaseCurrent = resolve; });
  const tail = previous.then(() => current, () => current);
  operationTails.set(sessionId, tail);

  await previous.catch(() => {});
  const token = { sessionId, children: new Set() };
  operationActiveTokens.add(token);
  const nextHeld = new Set();
  if (held) {
    for (const parent of held) {
      if (operationActiveTokens.has(parent)) nextHeld.add(parent);
    }
  }
  nextHeld.add(token);
  try {
    return await operationContext.run(nextHeld, operation);
  } finally {
    while (token.children.size > 0) {
      const pending = [...token.children];
      token.children.clear();
      await Promise.allSettled(pending);
    }
    operationActiveTokens.delete(token);
    releaseCurrent();
    void tail.then(() => {
      if (operationTails.get(sessionId) === tail) operationTails.delete(sessionId);
    });
  }
}

/** Serialize against several sessions, always acquired in sorted order. */
export async function withSessionOperations(sessionIds, operation) {
  const keys = [...new Set(
    (sessionIds ?? []).filter((id) => typeof id === 'string' && id !== ''),
  )].sort();
  const run = (index) => (index >= keys.length
    ? operation()
    : withSessionOperation(keys[index], () => run(index + 1)));
  return run(0);
}
