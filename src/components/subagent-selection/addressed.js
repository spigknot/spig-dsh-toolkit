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
    if (document?.version !== 1 || !Array.isArray(document.pending)) {
      throw new Error("Unsupported addressed subagent selection document.");
    }
    const rows = new Map();
    for (const entry of document.pending) {
      if (!Array.isArray(entry) || entry.length !== 3) throw new Error("Invalid addressed pending record.");
      const [sessionId, createdAt, raw] = entry;
      if (!nonBlank(sessionId) || !validCreatedAt(createdAt)) throw new Error("Invalid addressed pending record.");
      const key = headerKey(sessionId, createdAt);
      if (rows.has(key)) throw new Error("Duplicate addressed pending record.");
      rows.set(key, normalizeExplicitSelection(raw));
    }
    return rows;
  }

  getPending(sessionId, createdAt) {
    if (!nonBlank(sessionId) || !validCreatedAt(createdAt)) return null;
    const recorded = this.#rows.get(headerKey(sessionId, createdAt));
    return recorded === undefined ? null : { ...recorded };
  }

  async setPending(target, value, signal) {
    const { sessionId, createdAt } = normalizeTarget(target);
    const selection = normalizeExplicitSelection(value);
    const key = headerKey(sessionId, createdAt);
    return this.#enqueue(async () => {
      signal?.throwIfAborted();
      const previous = this.#rows.get(key);
      if (previous && sameSelection(previous, selection)) return { ...previous };
      const rows = new Map(this.#rows);
      rows.set(key, selection);
      await this.#persist(rows, signal);
      this.#rows = rows;
      return { ...selection };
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
      const pending = [...rows.entries()].map(([key, selection]) => {
        const sep = key.indexOf("\0");
        return [key.slice(0, sep), Number(key.slice(sep + 1)), selection];
      });
      await writeFile(temp, JSON.stringify({ version: 1, pending }) + "\n", { mode: 0o600, flag: "wx" });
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
      const models = await llm.listModels(selection.provider);
      signal?.throwIfAborted();
      if (!Array.isArray(models) || !models.some((model) => model?.id === selection.model)) {
        throw new AddressedModelError("model-unavailable", "The selected model is not advertised by its provider. Choose another model.");
      }
    }
    if (typeof llm?.resolveCallConfig !== "function") {
      throw new AddressedModelError("route-invalid", "Model validation is unavailable. Retry or choose another model.");
    }
    await llm.resolveCallConfig({ ...selection }, signal);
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
  const { llm, agents, pending, readHeader } = deps ?? {};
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
  await pending.setPending({ sessionId, createdAt }, selection, signal);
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
  let selection;
  try {
    selection = pending.getPending(sessionId, createdAt);
  } catch {
    return { applied: false, reason: "pending-unreadable" };
  }
  if (!selection) return { applied: false, reason: "none" };
  let previous = null;
  try {
    previous = detach(typeof agent.model.current === "function" ? agent.model.current() : null);
  } catch {
    previous = null;
  }
  try {
    agent.model.select({ ...selection });
  } catch {
    return { applied: false, reason: "select-failed" };
  }
  const pendingCleared = await clearPendingBestEffort(pending, { sessionId, createdAt }, signal);
  return { applied: true, sessionId, createdAt, selection: { ...selection }, previous, pendingCleared };
}

async function clearPendingBestEffort(pending, target, signal) {
  try {
    if (await pending.clearPending(target, signal) === true) return true;
  } catch {
    // Fall through: the durable model.selection already landed, so a stuck
    // sidecar entry is harmless (reapplying it later is a select() no-op).
  }
  try {
    return pending.getPending(target.sessionId, target.createdAt) === null;
  } catch {
    return false;
  }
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
  // No await between resolving the live Agent and this synchronous select:
  // the Agent appends the durable event and folds it before returning.
  deps.checkLive?.(live);
  live.model.select({ ...selection });
  // No throwIfAborted after this point: the durable event already landed, so an
  // abort that arrives during the synchronous select cannot undo it. A stuck
  // sidecar entry is reported through pendingCleared instead.
  const pendingCleared = pending && createdAt !== null
    ? await clearPendingBestEffort(pending, { sessionId, createdAt }, signal)
    : true;
  return { sessionId, createdAt, selection: { ...selection }, previous, applied: "live", pendingCleared };
}
