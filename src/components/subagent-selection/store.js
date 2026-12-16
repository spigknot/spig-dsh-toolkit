import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const VERSION = 1;
const FIELDS = new Set(["provider", "model", "reasoningEffort"]);

function nonBlank(value) {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

/** Strictly detach an explicit route. Omitted effort is the adapter default. */
export function normalizeSelection(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some((field) => !FIELDS.has(field))
    || !Object.hasOwn(value, "provider") || !nonBlank(value.provider)
    || !Object.hasOwn(value, "model") || !nonBlank(value.model)
    || (Object.hasOwn(value, "reasoningEffort") && !nonBlank(value.reasoningEffort))) {
    throw new TypeError("Expected null or an exact provider and model with optional reasoning effort.");
  }
  return {
    provider: value.provider,
    model: value.model,
    ...(Object.hasOwn(value, "reasoningEffort") ? { reasoningEffort: value.reasoningEffort } : {}),
  };
}

function parseRows(entries) {
  if (!Array.isArray(entries)) throw new Error("Invalid subagent selection records.");
  const rows = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || !nonBlank(entry[0])
      || rows.has(entry[0]) || entry[1] === null) {
      throw new Error("Invalid subagent selection record.");
    }
    rows.set(entry[0], normalizeSelection(entry[1]));
  }
  return rows;
}

/** Single Host owner for durable profile-default and per-root selections. Only committed values are observable. */
export class SubagentSelectionStore {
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
      if (error.code === "ENOENT") return { sessions: new Map(), fallbacks: new Map(), global: null, globalFallback: null };
      throw error;
    }
    const document = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (document?.version !== VERSION || !Array.isArray(document.sessions)) {
      throw new Error("Unsupported subagent selection document.");
    }
    return {
      sessions: parseRows(document.sessions),
      fallbacks: parseRows(document.fallbacks === undefined ? [] : document.fallbacks),
      global: document.global === undefined ? null : normalizeSelection(document.global),
      globalFallback: document.globalFallback === undefined ? null : normalizeSelection(document.globalFallback),
    };
  }

  #get(table, sessionId) {
    const recorded = this.#rows[table].get(sessionId);
    return recorded === undefined ? null : { ...recorded };
  }

  #getGlobal(field) {
    const recorded = this.#rows[field];
    return recorded === null ? null : { ...recorded };
  }

  get(sessionId) { return this.#get("sessions", sessionId); }
  getFallback(sessionId) { return this.#get("fallbacks", sessionId); }
  getGlobal() { return this.#getGlobal("global"); }
  getGlobalFallback() { return this.#getGlobal("globalFallback"); }
  set(sessionId, value, signal, checkRoot) { return this.#set("sessions", sessionId, value, signal, checkRoot); }
  setFallback(sessionId, value, signal, checkRoot) { return this.#set("fallbacks", sessionId, value, signal, checkRoot); }
  setGlobal(value, signal) { return this.#setGlobal("global", value, signal); }
  setGlobalFallback(value, signal) { return this.#setGlobal("globalFallback", value, signal); }

  async #setGlobal(field, value, signal) {
    const selection = normalizeSelection(value);
    const run = this.#writes.then(async () => {
      signal?.throwIfAborted();
      const previous = this.#rows[field];
      if (selection === null && previous === null) return null;
      if (selection && previous?.provider === selection.provider && previous.model === selection.model
        && previous.reasoningEffort === selection.reasoningEffort) return { ...previous };
      const rows = { ...this.#rows, [field]: selection };
      await this.#persist(rows, signal);
      this.#rows = rows;
      return this.#getGlobal(field);
    });
    this.#writes = run.catch(() => undefined);
    return run;
  }

  async #set(table, sessionId, value, signal, checkRoot) {
    if (!nonBlank(sessionId)) throw new TypeError("Expected a Session id.");
    const selection = normalizeSelection(value);
    const run = this.#writes.then(async () => {
      signal?.throwIfAborted();
      checkRoot?.();
      const previous = this.#rows[table].get(sessionId);
      if (selection && previous?.provider === selection.provider && previous.model === selection.model
        && previous.reasoningEffort === selection.reasoningEffort) return { ...previous };
      const updated = new Map(this.#rows[table]);
      if (selection === null) {
        if (!updated.delete(sessionId)) return null;
      } else {
        updated.set(sessionId, selection);
      }
      const rows = { ...this.#rows, [table]: updated };
      await this.#persist(rows, signal, checkRoot);
      this.#rows = rows;
      return this.#get(table, sessionId);
    });
    this.#writes = run.catch(() => undefined);
    return run;
  }

  async #persist(rows, signal, checkRoot) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const document = { version: VERSION, sessions: [...rows.sessions] };
      if (rows.fallbacks.size) document.fallbacks = [...rows.fallbacks];
      if (rows.global !== null) document.global = rows.global;
      if (rows.globalFallback !== null) document.globalFallback = rows.globalFallback;
      await writeFile(temp, JSON.stringify(document) + "\n", { mode: 0o600, flag: "wx" });
      signal?.throwIfAborted();
      checkRoot?.();
      await rename(temp, this.filePath);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
