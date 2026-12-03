import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const STORE_VERSION = 1;

/** Effort ids the DSH routes accept on a summary call. */
export const COMPACTION_EFFORTS = Object.freeze([
  "default",
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const COMPACTION_SCOPES = Object.freeze(["all", "antigravity"]);

export function defaultCompactionSelectorPath(dshHomePathFn) {
  if (typeof dshHomePathFn === "function") {
    try {
      return dshHomePathFn("plugins", "spig-dsh-toolkit", "compaction-selector.json");
    } catch {}
  }
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : join(homedir(), ".dsh");
  return join(base, "plugins", "spig-dsh-toolkit", "compaction-selector.json");
}

/** Legacy single-route file owned by the Toolkit (pre-selector shape). */
export function legacyToolkitCompactionPath(dshHomePathFn) {
  if (typeof dshHomePathFn === "function") {
    try {
      return dshHomePathFn("plugins", "spig-dsh-toolkit", "compaction-model.json");
    } catch {}
  }
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : join(homedir(), ".dsh");
  return join(base, "plugins", "spig-dsh-toolkit", "compaction-model.json");
}

/** Legacy store owned by Subscriptions (pre-Toolkit shape). */
export function legacySubscriptionsCompactionPath(dshHomePathFn) {
  if (typeof dshHomePathFn === "function") {
    try {
      return dshHomePathFn("plugins", "subscriptions", "compaction-model.json");
    } catch {}
  }
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : join(homedir(), ".dsh");
  return join(base, "plugins", "subscriptions", "compaction-model.json");
}

function nonBlank(value) {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function validateRoute(value, what) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`compaction selection ${what} must be an object`);
  }
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!provider) throw new Error(`compaction selection ${what} needs a provider`);
  if (!model) throw new Error(`compaction selection ${what} needs a model id`);
  const effort = value.effort ?? "default";
  if (!COMPACTION_EFFORTS.includes(effort)) {
    throw new Error(`compaction selection ${what} effort must be one of ${COMPACTION_EFFORTS.join(", ")}`);
  }
  return effort === "default" ? { provider, model } : { provider, model, effort };
}

/**
 * Validate a full selection. `null`/`undefined` means "same model as the
 * conversation" (DSH default). Shape:
 * `{ primary: {provider, model, effort?}, fallback?: {...}, scope: 'all'|'antigravity', useAntigravity?: boolean }`.
 *
 * `useAntigravity` is an explicit per-selection opt-out for Antigravity
 * *sessions*, not a block on the summarizer route: an `antigravity`
 * conversation keeps the CLI ceiling unless the selection opts in.
 * When absent (the default), no per-selection override applies and `scope`
 * alone decides which conversations the choice covers; `false` keeps agy
 * sessions on the CLI path, `true` lets them use the selected summarizer.
 */
export function validateSelection(value) {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("compaction selection must be an object or null");
  }
  const scope = value.scope ?? "all";
  if (!COMPACTION_SCOPES.includes(scope)) {
    throw new Error(`compaction scope must be one of ${COMPACTION_SCOPES.join(", ")}`);
  }
  const primary = validateRoute(value.primary, "primary");
  let fallback;
  if (value.fallback !== undefined && value.fallback !== null) {
    fallback = validateRoute(value.fallback, "fallback");
  }
  const out = { primary, scope };
  if (fallback !== undefined) out.fallback = fallback;
  if (typeof value.useAntigravity === "boolean") out.useAntigravity = value.useAntigravity;
  return out;
}

/**
 * Convert the legacy single-route shape
 * `{provider, model, scope?, effort?}` into the selector shape.
 * Returns `undefined` for anything unrecognized (never throws).
 */
export function migrateLegacySelection(raw) {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    if (raw.primary !== undefined) return validateSelection(raw);
    if (typeof raw.provider !== "string" || typeof raw.model !== "string") return undefined;
    const next = {
      primary: {
        provider: raw.provider,
        model: raw.model,
        ...(typeof raw.effort === "string" && raw.effort !== "default" ? { effort: raw.effort } : {}),
      },
      scope: typeof raw.scope === "string" ? raw.scope : "all",
    };
    return validateSelection(next);
  } catch {
    return undefined;
  }
}

function cleanJson(text) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return JSON.parse(clean);
}

function readJsonFile(path) {
  return cleanJson(readFileSync(path, "utf8"));
}

/**
 * One-time migration from both legacy files. Skips (returns `false`) when any
 * state — selection or cleared tombstone — was already persisted, so an
 * explicit clear is never mistaken for "never migrated". Persists a tombstone
 * when nothing legacy exists, so the import runs exactly once. Never rejects;
 * reports through `onWarn` and returns whether a write happened.
 */
export async function migrateOnce(store, { toolkitPath, subscriptionsPath, onWarn = () => {} } = {}) {
  try {
    if (store.exists()) return false;
    let found;
    for (const path of [toolkitPath, subscriptionsPath]) {
      if (typeof path !== "string" || !path) continue;
      try {
        found = migrateLegacySelection(cleanJson(readFileSync(path, "utf8")));
      } catch {
        found = undefined;
      }
      if (found !== undefined) break;
    }
    await store.set(found ?? null);
    return true;
  } catch (error) {
    onWarn(`compaction selector migration failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Read-only view of the effective selection. Returns the validated selection
 * or `undefined` (no choice). Never throws, never writes, never migrates:
 * recovery wiring uses this so the toggle/file state is observed without
 * taking ownership of the store.
 */
export function readEffectiveSelection(dshHomePathFn) {
  try {
    const parsed = readJsonFile(defaultCompactionSelectorPath(dshHomePathFn));
    const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && parsed.selection !== undefined ? parsed.selection : parsed;
    return validateSelection(payload);
  } catch {
    return undefined;
  }
}

/**
 * Process-wide published selection source. The mounted
 * `compaction-selector` component publishes a read-only `{ get }` facade over
 * its live store; recovery reads it without disk access or store instances.
 * Toggle off (or unmount) releases the facade, so readers observe no choice.
 * Single-host-process scope; disposers must release (tested cleanup).
 */
let publishedSource;
export function publishSelectionSource(facade) {
  publishedSource = facade;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (publishedSource === facade) publishedSource = undefined;
  };
}

/** Read the published selection without touching disk. Never throws. */
export function readPublishedSelection() {
  try {
    return publishedSource?.get?.();
  } catch {
    return undefined;
  }
}

/** The persisted choice; absent means DSH's default (the conversation's own model). */
export class CompactionSelectorStore {
  current;
  writes = Promise.resolve();

  constructor(path) {
    this.path = path;
    try {
      const parsed = readJsonFile(path);
      const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && parsed.selection !== undefined ? parsed.selection : parsed;
      this.current = validateSelection(payload);
    } catch (error) {
      if (error?.code !== "ENOENT") this.current = undefined;
    }
  }

  /** Whether any state (selection or cleared tombstone) was ever persisted. */
  exists() {
    try {
      return existsSync(this.path);
    } catch {
      return false;
    }
  }

  get() {
    if (this.current === undefined) return undefined;
    return JSON.parse(JSON.stringify(this.current));
  }

  /**
   * Save a choice, or `null` to go back to the conversation's own model.
   * Clearing persists a tombstone (`{version, selection: null}`) instead of
   * deleting the file, so a later mount does not mistake an explicit clear
   * for "never migrated" and reimport a legacy file.
   */
  set(value) {
    let next;
    try {
      next = validateSelection(value);
    } catch (error) {
      return Promise.reject(error);
    }
    const run = this.writes.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const payload = JSON.stringify(
        { version: STORE_VERSION, selection: next === undefined ? null : next },
        null,
        2,
      ) + "\n";
      const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        await writeFile(temporary, payload, { mode: 0o600 });
        await rename(temporary, this.path);
      } finally {
        await rm(temporary, { force: true });
      }
      this.current = next;
    });
    this.writes = run.catch(() => undefined);
    return run;
  }
}
