import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const STORE_VERSION = 1;

// One boolean per small feature, plus its options, grouped by where it lives in
// the UI. This is also the allowlist, types included: a new feature only needs
// its keys here and its client file in src/client/general-configs/.
export const DEFAULT_GENERAL_CONFIGS = Object.freeze({
  sidebarBottom: Object.freeze({
    settingsGear: true,
  }),
  conversationHeader: Object.freeze({
    todoReminder: true,
    // Empty: the client sends its default message.
    todoReminderMessage: "",
  }),
});

export function defaultGeneralConfigsPath(dshHomePathFn) {
  if (typeof dshHomePathFn === "function") {
    try {
      return dshHomePathFn("plugins", "spig-dsh-toolkit", "general-configs.json");
    } catch {}
  }
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : join(homedir(), ".dsh");
  return join(base, "plugins", "spig-dsh-toolkit", "general-configs.json");
}

// Allowlist: unknown keys from older files are ignored on load and dropped on
// the next save; they never throw. Missing or mistyped values keep `base`.
function normalizeSettings(raw, base = DEFAULT_GENERAL_CONFIGS) {
  const settings = {};
  for (const [section, defaults] of Object.entries(DEFAULT_GENERAL_CONFIGS)) {
    settings[section] = {};
    for (const key of Object.keys(defaults)) {
      const value = raw?.[section]?.[key];
      settings[section][key] = typeof value === typeof defaults[key] ? value : base[section][key];
    }
  }
  return settings;
}

export class GeneralConfigsStore {
  constructor({ filePath, onWarn } = {}) {
    this.filePath = filePath ?? defaultGeneralConfigsPath();
    this.onWarn = onWarn ?? ((msg) => console.warn("[spig-dsh-toolkit:general-configs]", msg));
    this.state = this._loadSync();
    this._writes = Promise.resolve();
  }

  _loadSync() {
    let raw;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return normalizeSettings(null);
      this.readOnly = true;
      this.onWarn(`failed to read general configs at ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`);
      return normalizeSettings(null);
    }
    try {
      const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = JSON.parse(clean);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && typeof parsed.version === "number" && parsed.version > STORE_VERSION) {
        this.readOnly = true;
        this.onWarn(`ignoring newer general configs (version ${parsed.version}) at ${this.filePath}; keeping defaults without overwriting the file`);
        return normalizeSettings(null);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid configs document');
      const payload = Object.hasOwn(parsed, 'settings') ? parsed.settings : parsed;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid settings');
      return normalizeSettings(payload);
    } catch (error) {
      this.readOnly = true;
      this.onWarn(`corrupted general configs at ${this.filePath}; falling back to defaults: ${error instanceof Error ? error.message : String(error)}`);
      return normalizeSettings(null);
    }
  }

  snapshot() {
    return normalizeSettings(this.state);
  }

  update(patch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return Promise.reject(new Error("general configs patch must be an object"));
    }
    if (this.readOnly) return Promise.reject(new Error('General configs are read-only until a successful reload.'));
    // Merge INSIDE the queue, over the last committed state, then persist
    // before publishing: two overlapping updates can no longer compute from
    // the same stale snapshot, and a refused write never leaks into memory.
    const run = this._writes.then(async () => {
      const merged = normalizeSettings(patch, this.state);
      await this._persistState(merged);
      this.state = merged;
      return this.snapshot();
    });
    this._writes = run.catch(() => undefined);
    return run;
  }

  async _persistState(state) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify({
      version: STORE_VERSION,
      settings: state,
    }, null, 2) + "\n";
    const tmp = `${this.filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      await writeFile(tmp, payload, "utf8");
      await rename(tmp, this.filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
}
