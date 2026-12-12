import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { normalizeSelection } from "./store.js";

// Backend for changing the model of one addressed Session (a subagent child or a
// root) without editing the installed DSH. The native client model picker refuses
// addressed subagent sessions, but the Host path has no such gate: a live Agent's
// model.select() appends a durable "model/selection" session event, and the
// modelSelection projection folds it back as `pending` on resume. Cold sessions
// are never activated here: the choice is parked in a sidecar keyed by
// session id + header createdAt and applied by applyPendingOnCreated() when a
// later resume announces agent/created with source "resume".

export class AddressedModelError extends Error {
  constructor(code, message) {
    super(message);
    this.code = `spig-subagent/${code}`;
  }
}

function nonBlank(value) {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function validCreatedAt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function sameSelection(a, b) {
  return a !== null && b !== null
    && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

function detach(selection) {
  return selection === null || selection === undefined ? null : { ...selection };
}

function headerKey(sessionId, createdAt) {
  return `${sessionId}\0${createdAt}`;
}

/** Race a promise against an AbortSignal: a callee that ignores the signal can neither hang the caller nor write late. */
async function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  let onAbort;
  const guard = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const tracked = Promise.resolve(promise).then(
    (value) => ({ settled: "value", value }),
    (error) => ({ settled: "error", error }),
  );
  try {
    const raced = await Promise.race([tracked, guard.then(() => ({ settled: "aborted" }))]);
    if (raced.settled === "aborted") {
      signal.throwIfAborted();
      throw signal.reason ?? new Error("Aborted.");
    }
    if (raced.settled === "error") throw raced.error;
    return raced.value;
  } finally {
    signal.removeEventListener?.("abort", onAbort);
  }
}

function normalizeTarget(target) {
  if (!target || typeof target !== "object" || !nonBlank(target.sessionId) || !validCreatedAt(target.createdAt)) {
    throw new AddressedModelError("bad-request", "Expected a session id and its header createdAt.");
  }
  return { sessionId: target.sessionId, createdAt: target.createdAt };
}

// Strictly detach one explicit selection for a target Session; pending choices
// must be concrete routes, never null/inherit.
function normalizeExplicitSelection(value) {
  let selection;
  try {
    selection = normalizeSelection(value);
  } catch {
    throw new AddressedModelError("bad-request", "Expected null or an exact provider and model with optional reasoning effort.");
  }
  if (selection === null) {
    throw new AddressedModelError("bad-request", "An explicit provider and model selection is required; inheriting is not supported for an addressed change.");
  }
  return selection;
}

function sameNullableSelection(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined;
  return sameSelection(a, b);
}

/** Parse one stored row: a v1 plain selection or a v2 envelope. */
function parsePendingRow(raw) {
  const isEnvelope = raw !== null && typeof raw === "object" && !Array.isArray(raw)
    && Object.hasOwn(raw, "selection");
  if (!isEnvelope) {
    return { selection: normalizeExplicitSelection(raw), base: null, baseKnown: false, superseded: false };
  }
  const allowed = new Set(["selection", "base", "baseKnown", "superseded"]);
  if (Object.keys(raw).some((field) => !allowed.has(field))) {
    throw new Error("Invalid addressed pending record.");
  }
  const baseKnown = raw.baseKnown === true;
  const base = baseKnown && raw.base !== null && raw.base !== undefined
    ? normalizeExplicitSelection(raw.base)
    : null;
  return {
    selection: normalizeExplicitSelection(raw.selection),
    base,
    baseKnown,
    superseded: raw.superseded === true,
  };
}

/**
 * Read the full pending row through the narrowest store surface available.
 * Real stores expose `getPendingEntry`; plain fakes only get `getPending`,
 * which maps to a baseline-less live row. Throws when the store is
 * unreadable so callers can refuse rather than guess.
 */
function readPendingEntry(pending, target) {
  if (typeof pending?.getPendingEntry === "function") {
    const entry = pending.getPendingEntry(target.sessionId, target.createdAt);
    if (entry) return entry;
  }
  const selection = typeof pending?.getPending === "function"
    ? pending.getPending(target.sessionId, target.createdAt)
    : null;
  return selection
    ? { selection: { ...selection }, base: null, baseKnown: false, superseded: false }
    : null;
}

/** Remove the row; true only when no row remains afterwards (a tombstone still counts as a remaining row). */
async function clearPendingRow(pending, target, signal) {
  let removed = false;
  try {
    removed = await pending.clearPending(target, signal) === true;
  } catch {
    removed = false;
  }
  if (removed) return true;
  try {
    return readPendingEntry(pending, target) === null;
  } catch {
    return false;
  }
}

/**
 * Durably neutralize any live pending row for this target: delete it, or —
 * when deletion keeps failing — write the superseded tombstone. Returns true
 * only when no live (applicable) row remains. This is the write the live
 * apply path requires before selecting (BUG-15): without it across process
 * restarts, a leftover parked choice could be re-applied over newer picks.
 */
async function neutralizePending(pending, target, signal) {
  const entry = readPendingEntry(pending, target);
  if (!entry || entry.superseded) return true;
  if (await clearPendingRow(pending, target, signal)) return true;
  let current = null;
  try {
    current = readPendingEntry(pending, target);
  } catch {
    return false;
  }
  if (!current || current.superseded) return true;
  if (typeof pending.supersedePending === "function") {
    let done = false;
    try {
      done = await pending.supersedePending(target, current.selection, signal) === true;
    } catch {
      done = false;
    }
    if (done) {
      try {
        const final = readPendingEntry(pending, target);
        if (!final || final.superseded) return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

/** Best-effort durable retirement of a stale row on resume; returns true only when no row remains. */
async function retireStalePending(pending, target, signal) {
  if (await clearPendingRow(pending, target, signal)) return true;
  let entry = null;
  try {
    entry = readPendingEntry(pending, target);
  } catch {
    return false;
  }
  if (!entry) return true;
  if (!entry.superseded && typeof pending.supersedePending === "function") {
    try {
      await pending.supersedePending(target, entry.selection, signal);
    } catch {
      // Baseline/tombstone checks on the next resume still protect the model.
    }
  }
  return false;
}

/*
 * Durable sidecar of model choices parked for cold Sessions, keyed by
 * id+createdAt. Only committed values are observable.
 *
 * On-disk format: document version 2; each row is
 * `[sessionId, createdAt, { selection, base, baseKnown, superseded }]`.
 * `base` is the durable recorded selection observed when the choice was
 * parked (the baseline): on resume the parked choice may only land while the
 * recorded selection still equals that baseline (or already equals the parked
 * selection). `superseded` is a durable tombstone: the row is a leftover of a
 * choice that already landed (or was replaced) and must never be applied.
 * Version 1 rows (`[sessionId, createdAt, selection]`) still load, with
 * `baseKnown: false` and `superseded: false`.
 */

/** Durable sidecar of model choices parked for cold Sessions, keyed by id+createdAt. Only committed values are observable. */
export class AddressedPendingStore {
  #rows;
  #writes = Promise.resolve();

  constructor(filePath) {
    this.filePath = filePath;
    this.#rows = this.#load();
  }

  #load() {
    let text;
    try {
      text = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return new Map();
      throw error;
    }
    const document = JSON.parse(text.replace(/^\uFEFF/, ""));
    if ((document?.version !== 1 && document?.version !== 2) || !Array.isArray(document.pending)) {
      throw new Error("Unsupported addressed subagent selection document.");
    }
    const rows = new Map();
    for (const entry of document.pending) {
      if (!Array.isArray(entry) || entry.length !== 3) throw new Error("Invalid addressed pending record.");
      const [sessionId, createdAt, raw] = entry;
      if (!nonBlank(sessionId) || !validCreatedAt(createdAt)) throw new Error("Invalid addressed pending record.");
      const key = headerKey(sessionId, createdAt);
      if (rows.has(key)) throw new Error("Duplicate addressed pending record.");
      rows.set(key, parsePendingRow(raw));
    }
    return rows;
  }

  getPending(sessionId, createdAt) {
    if (!nonBlank(sessionId) || !validCreatedAt(createdAt)) return null;
    const row = this.#rows.get(headerKey(sessionId, createdAt));
    return row === undefined || row.superseded ? null : { ...row.selection };
  }

  /** Detached full row (including tombstone/baseline metadata), or null when absent. */
  getPendingEntry(sessionId, createdAt) {
    if (!nonBlank(sessionId) || !validCreatedAt(createdAt)) return null;
    const row = this.#rows.get(headerKey(sessionId, createdAt));
    if (row === undefined) return null;
    return {
      selection: { ...row.selection },
      base: row.base === null ? null : { ...row.base },
      baseKnown: row.baseKnown,
      superseded: row.superseded,
    };
  }

  /**
   * Park a choice. `baseSelection` (4th argument) records the durable
   * recorded selection observed at park time: pass a selection, explicit
   * `null` for "known to have none", or omit it (`undefined`) for "unknown"
   * (legacy rows). A re-park overwrites any previous row, including a
   * superseded tombstone: it is a fresh explicit intent.
   */
  async setPending(target, value, signal, baseSelection) {
    const { sessionId, createdAt } = normalizeTarget(target);
    const selection = normalizeExplicitSelection(value);
    const baseKnown = baseSelection !== undefined;
    const base = baseKnown && baseSelection !== null ? normalizeExplicitSelection(baseSelection) : null;
    const key = headerKey(sessionId, createdAt);
    return this.#enqueue(async () => {
      signal?.throwIfAborted();
      const row = { selection, base, baseKnown, superseded: false };
      const previous = this.#rows.get(key);
      if (previous && !previous.superseded && sameSelection(previous.selection, selection)
        && previous.baseKnown === baseKnown && sameNullableSelection(previous.base, base)) {
        return { ...previous.selection };
      }
      const rows = new Map(this.#rows);
      rows.set(key, row);
      await this.#persist(rows, signal);
      this.#rows = rows;
      return { ...selection };
    });
  }

  /**
   * Durably tombstone the parked row for this target (optionally only when it
   * still holds `expectedSelection`). A superseded row is never applied
   * again, including after a process restart or a later external model
   * change. Returns true when the row is superseded afterwards.
   */
  async supersedePending(target, expectedSelection, signal) {
    const { sessionId, createdAt } = normalizeTarget(target);
    const expected = expectedSelection === undefined || expectedSelection === null
      ? null
      : normalizeExplicitSelection(expectedSelection);
    const key = headerKey(sessionId, createdAt);
    return this.#enqueue(async () => {
      signal?.throwIfAborted();
      const previous = this.#rows.get(key);
      if (previous === undefined) return false;
      if (expected !== null && !sameSelection(previous.selection, expected)) return false;
      if (previous.superseded) return true;
      const rows = new Map(this.#rows);
      rows.set(key, { ...previous, superseded: true });
      await this.#persist(rows, signal);
      this.#rows = rows;
      return true;
    });
  }

  async clearPending(target, signal) {
    const { sessionId, createdAt } = normalizeTarget(target);
    const key = headerKey(sessionId, createdAt);
    return this.#enqueue(async () => {
      signal?.throwIfAborted();
      if (!this.#rows.has(key)) return false;
      const rows = new Map(this.#rows);
      rows.delete(key);
      await this.#persist(rows, signal);
      this.#rows = rows;
      return true;
    });
  }

  #enqueue(operation) {
    const run = this.#writes.then(operation);
    this.#writes = run.catch(() => undefined);
    return run;
  }

  async #persist(rows, signal) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const pending = [...rows.entries()].map(([key, row]) => {
        const sep = key.indexOf("\0");
        return [key.slice(0, sep), Number(key.slice(sep + 1)), {
          selection: row.selection,
          base: row.base,
          baseKnown: row.baseKnown,
          superseded: row.superseded,
        }];
      });
      await writeFile(temp, JSON.stringify({ version: 2, pending }) + "\n", { mode: 0o600, flag: "wx" });
      signal?.throwIfAborted();
      await rename(temp, this.filePath);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

async function validateRoute(llm, selection, signal) {
  signal?.throwIfAborted();
  try {
    if (typeof llm?.listModels === "function") {
      const models = await awaitWithSignal(Promise.resolve().then(() => llm.listModels(selection.provider)), signal);
      signal?.throwIfAborted();
      if (!Array.isArray(models) || !models.some((model) => model?.id === selection.model)) {
        throw new AddressedModelError("model-unavailable", "The selected model is not advertised by its provider. Choose another model.");
      }
    }
    if (typeof llm?.resolveCallConfig !== "function") {
      throw new AddressedModelError("route-invalid", "Model validation is unavailable. Retry or choose another model.");
    }
    await awaitWithSignal(Promise.resolve().then(() => llm.resolveCallConfig({ ...selection }, signal)), signal);
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AddressedModelError) throw error;
    // Adapter errors can contain data about the current connection. Do not expose them.
    throw new AddressedModelError("route-invalid", "The model route or reasoning effort cannot be used. Review the selection.");
  }
}

/**
 * Change one Session's model for real: a live Agent records it durably through
 * model.select() (session log + in-memory projection); a cold Session is never
 * activated, its choice is parked in the pending sidecar for its next resume.
 * The Session's own global default is never touched here.
 */
export async function changeAddressedModel(deps, sessionId, selectionInput, signal) {
  signal?.throwIfAborted();
  if (!nonBlank(sessionId)) {
    throw new AddressedModelError("bad-request", "Expected a session id.");
  }
  const selection = normalizeExplicitSelection(selectionInput);
  const { llm, agents, pending, readHeader, readSelection } = deps ?? {};
  if (!deps.validated) await validateRoute(llm, selection, signal);
  signal?.throwIfAborted();

  const live = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
  if (live) {
    return applyLive(deps, live, selection, signal);
  }

  // Cold Session: never activate it. Park the choice keyed by id+createdAt;
  // applyPendingOnCreated() records it through model.select() on its next resume.
  if (typeof readHeader !== "function" || typeof pending?.setPending !== "function") {
    throw new AddressedModelError("session-cold-unavailable", "The session is not live and no cold header reader is available.");
  }
  let header;
  try {
    header = await readHeader(sessionId, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new AddressedModelError("session-cold-unavailable", "The cold session header could not be read.");
  }
  signal?.throwIfAborted();
  // A resume may have won the race while the header was read.
  const raced = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
  if (raced) return applyLive(deps, raced, selection, signal);
  if (!header || header.id !== sessionId) {
    throw new AddressedModelError("session-not-found", "Session not found.");
  }
  if (!validCreatedAt(header.createdAt)) {
    throw new AddressedModelError("session-invalid", "The session header has no valid createdAt.");
  }
  const createdAt = header.createdAt;
  // Capture the durable baseline as late as possible: the selection the
  // session log currently records, excluding any parked sidecar choice. On
  // resume the parked intent may only land while the recorded selection
  // still equals this baseline (BUG-15). Without a reader the parked row is
  // baseline-less (legacy semantics).
  let baseSelection;
  if (typeof readSelection === "function") {
    try {
      const observed = await readSelection(sessionId, signal);
      if (observed === null) {
        baseSelection = null;
      } else if (observed !== undefined) {
        try {
          baseSelection = normalizeSelection(observed);
        } catch {
          baseSelection = undefined;
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      baseSelection = undefined;
    }
  }
  signal?.throwIfAborted();
  await pending.setPending({ sessionId, createdAt }, selection, signal, baseSelection);
  // A resume can also run after the header check but before rename publishes the row.
  const resumed = agents?.get?.(sessionId);
  if (resumed?.session.header.createdAt === createdAt && pending.getPending(sessionId, createdAt)) {
    return applyLive(deps, resumed, selection, signal);
  }
  return { sessionId, createdAt, selection: { ...selection }, previous: null, applied: "pending", pendingCleared: false };
}

/**
 * Record a parked cold choice through model.select() when a resume announces
 * agent/created. Startup creations are left to their existing runtime path.
 * Never throws for a missing or unreadable pending choice: a serial
 * agent/created listener failure would otherwise block the resume itself.
 */
export async function applyPendingOnCreated(deps, event) {
  const { agent, source, signal } = event ?? {};
  if (source !== "resume") return { applied: false, reason: "source" };
  if (signal?.aborted) return { applied: false, reason: "aborted" };
  const header = agent?.session?.header;
  const sessionId = header?.id;
  const createdAt = header?.createdAt;
  if (!nonBlank(sessionId) || !validCreatedAt(createdAt) || agent.id !== sessionId) {
    return { applied: false, reason: "invalid-header" };
  }
  if (typeof agent.model?.select !== "function") return { applied: false, reason: "no-model" };
  const pending = deps?.pending;
  if (!pending || typeof pending.getPending !== "function") return { applied: false, reason: "no-pending-store" };
  const target = { sessionId, createdAt };
  let entry;
  try {
    entry = readPendingEntry(pending, target);
  } catch {
    return { applied: false, reason: "pending-unreadable" };
  }
  if (!entry) return { applied: false, reason: "none" };
  if (entry.superseded) {
    // Durable tombstone: a leftover whose intent already landed or was
    // replaced. Never apply it; retire the row and leave the model alone.
    const pendingCleared = await retireStalePending(pending, target, signal);
    return { applied: false, reason: "superseded", pendingCleared };
  }
  const selection = entry.selection;
  let previous = null;
  // The baseline check is only meaningful when the recorded selection can
  // actually be read; without a readable current() there is no proof of
  // staleness and the parked intent applies (legacy fallback).
  let currentKnown = typeof agent.model.current === "function";
  if (currentKnown) {
    try {
      previous = detach(agent.model.current() ?? null);
    } catch {
      currentKnown = false;
      previous = null;
    }
  }
  if (entry.baseKnown && currentKnown
    && !sameNullableSelection(previous, entry.base)
    && !sameNullableSelection(previous, selection)) {
    // The recorded selection moved after this choice was parked (an external
    // pick or a live apply landed since): the parked intent is stale. This
    // baseline check is itself restart-safe — the baseline lives in the
    // sidecar and the current selection in the durable session log — even
    // if retiring the row below cannot write right now.
    const pendingCleared = await retireStalePending(pending, target, signal);
    return { applied: false, reason: "superseded", pendingCleared };
  }
  try {
    agent.model.select({ ...selection });
  } catch {
    return { applied: false, reason: "select-failed" };
  }
  const pendingCleared = await clearPendingRow(pending, target, signal);
  return { applied: true, sessionId, createdAt, selection: { ...selection }, previous, pendingCleared };
}

async function applyLive(deps, live, selection, signal) {
  const { pending } = deps;
  const header = live.session?.header ?? {};
  const sessionId = header.id;
  const createdAt = validCreatedAt(header.createdAt) ? header.createdAt : null;
  const previous = detach(typeof live.model?.current === "function" ? live.model.current() : null);
  if (typeof live.model?.select !== "function") {
    throw new AddressedModelError("session-unsupported", "This session has no live model selection.");
  }
  deps.checkLive?.(live);
  // BUG-15: a real parked intent for this session must be durably retired
  // (deleted or tombstoned) BEFORE the live selection lands. If that write
  // cannot be made durable, refuse the operation instead of selecting: a
  // leftover row would otherwise survive a restart and be re-applied over
  // this newer choice on a later resume. The baseline stored in the row is
  // the second line of defense if a newer park races in afterwards.
  if (pending && createdAt !== null) {
    let neutralized;
    try {
      neutralized = await neutralizePending(pending, { sessionId, createdAt }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new AddressedModelError(
        "pending-invalidation-failed",
        "A previous parked model choice could not be retired durably; the live selection was not changed. Retry the change.",
      );
    }
    if (!neutralized) {
      throw new AddressedModelError(
        "pending-invalidation-failed",
        "A previous parked model choice could not be retired durably; the live selection was not changed. Retry the change.",
      );
    }
  }
  // Re-check synchronously right before selecting: the durable retire above
  // awaited, and the Agent appends the durable event and folds it before
  // returning, so no await may separate this check from the select.
  deps.checkLive?.(live);
  live.model.select({ ...selection });
  // No throwIfAborted after this point: the durable event already landed, so an
  // abort that arrives during the synchronous select cannot undo it.
  const pendingCleared = pending && createdAt !== null
    ? await clearPendingRow(pending, { sessionId, createdAt }, signal)
    : true;
  return { sessionId, createdAt, selection: { ...selection }, previous, applied: "live", pendingCleared };
}
