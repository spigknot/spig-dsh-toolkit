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

/** Single Host owner for durable, per-root selections. Only committed values are observable. */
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
      if (error.code === "ENOENT") return new Map();
      throw error;
    }
    const document = JSON.parse(text);
    if (document?.version !== VERSION || !Array.isArray(document.sessions)) {
      throw new Error("Unsupported subagent selection document.");
    }
    const rows = new Map();
    for (const entry of document.sessions) {
      if (!Array.isArray(entry) || entry.length !== 2 || !nonBlank(entry[0])
        || rows.has(entry[0]) || entry[1] === null) {
        throw new Error("Invalid subagent selection record.");
      }
      rows.set(entry[0], normalizeSelection(entry[1]));
    }
    return rows;
  }

  get(sessionId) {
    const recorded = this.#rows.get(sessionId);
    return recorded === undefined ? null : { ...recorded };
  }

  async set(sessionId, value, signal) {
    if (!nonBlank(sessionId)) throw new TypeError("Expected a Session id.");
    const selection = normalizeSelection(value);
    const run = this.#writes.then(async () => {
      signal?.throwIfAborted();
      const rows = new Map(this.#rows);
      if (selection === null) {
        if (!rows.delete(sessionId)) return null;
      } else {
        rows.set(sessionId, selection);
      }
      await this.#persist(rows, signal);
      this.#rows = rows;
      return this.get(sessionId);
    });
    this.#writes = run.catch(() => undefined);
    return run;
  }

  async #persist(rows, signal) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ version: VERSION, sessions: [...rows] }) + "\n", { mode: 0o600, flag: "wx" });
      signal?.throwIfAborted();
      await rename(temp, this.filePath);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
