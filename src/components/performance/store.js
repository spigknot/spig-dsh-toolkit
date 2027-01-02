import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export const STORE_VERSION = 1;

export const UI_SETTING_KEYS = Object.freeze([
  'masterEnabled',
  'chatContentVisibility',
  'sidebarContentVisibility',
  'containToolBlocks',
]);

/**
 * Default browser-side UI performance settings.
 *
 * All optimization switches start OFF so enabling the component in Plugins
 * never mutates rendering behavior silently; `masterEnabled` starts true so
 * toggling any individual switch works immediately, while still allowing a
 * 1-click A/B pause/resume of all selected UI switches.
 */
export const DEFAULT_PERFORMANCE_UI = Object.freeze({
  masterEnabled: true,
  chatContentVisibility: false,
  sidebarContentVisibility: false,
  containToolBlocks: false,
});

/**
 * Empirically backed recommended browser UI preset (Phase 0 benchmarks).
 */
export const RECOMMENDED_PERFORMANCE_UI = Object.freeze({
  masterEnabled: true,
  chatContentVisibility: true,
  sidebarContentVisibility: true,
  containToolBlocks: false,
});

export function defaultPerformancePath(dshHomePathFn) {
  if (typeof dshHomePathFn === 'function') {
    try {
      return dshHomePathFn('plugins', 'spig-dsh-toolkit', 'performance-settings.json');
    } catch {}
  }
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh');
  return join(base, 'plugins', 'spig-dsh-toolkit', 'performance-settings.json');
}

export function normalizeUiSettings(raw, base = DEFAULT_PERFORMANCE_UI) {
  const out = {};
  for (const key of UI_SETTING_KEYS) {
    const value = raw?.[key];
    out[key] = typeof value === 'boolean' ? value : base[key];
  }
  return out;
}

export function validateUiPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
  const keys = Object.keys(patch);
  if (keys.length === 0) return false;
  return keys.every((key) => UI_SETTING_KEYS.includes(key) && typeof patch[key] === 'boolean');
}

export class PerformanceStore {
  constructor({ filePath, onWarn } = {}) {
    this.filePath = filePath ?? defaultPerformancePath();
    this.onWarn = onWarn ?? ((msg) => console.warn('[spig-dsh-toolkit:performance]', msg));
    this.readOnly = false;
    this.problem = null;
    this.state = this._loadSync();
    this._writes = Promise.resolve();
  }

  _loadSync() {
    let raw;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return normalizeUiSettings(null);
      this.readOnly = true;
      this.problem = 'read-error';
      this.onWarn(`failed to read performance settings: ${error instanceof Error ? error.message : String(error)}`);
      return normalizeUiSettings(null);
    }
    try {
      const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = JSON.parse(clean);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('invalid performance settings document');
      }
      if (Object.hasOwn(parsed, 'version') && parsed.version !== undefined) {
        if (typeof parsed.version === 'number' && Number.isInteger(parsed.version) && parsed.version > STORE_VERSION) {
          this.readOnly = true;
          this.problem = 'newer-version';
          this.onWarn(`ignoring newer performance settings (version ${parsed.version}); keeping defaults without overwriting`);
          return normalizeUiSettings(null);
        }
        if (parsed.version !== STORE_VERSION) {
          throw new Error(`unsupported performance settings version: ${String(parsed.version)}`);
        }
      }
      const payload = Object.hasOwn(parsed, 'ui') ? parsed.ui : parsed.settings?.ui;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('missing ui settings object');
      }
      return normalizeUiSettings(payload);
    } catch (error) {
      this.readOnly = true;
      this.problem = 'corrupt';
      this.onWarn(`corrupted performance settings; falling back to defaults: ${error instanceof Error ? error.message : String(error)}`);
      return normalizeUiSettings(null);
    }
  }

  snapshot() {
    return {
      ui: normalizeUiSettings(this.state),
      readOnly: Boolean(this.readOnly),
      problem: this.problem,
    };
  }

  updateUi(patch) {
    if (!validateUiPatch(patch)) {
      return Promise.reject(Object.assign(new Error('Invalid performance UI settings patch.'), { code: 'performance/bad-request' }));
    }
    if (this.readOnly) {
      return Promise.reject(Object.assign(new Error('Performance settings are read-only until a clean reload.'), { code: 'performance/read-only' }));
    }
    const copy = {};
    for (const key of Object.keys(patch)) copy[key] = patch[key];
    const run = this._writes.then(async () => {
      const merged = normalizeUiSettings(copy, this.state);
      await this._persistState(merged);
      this.state = merged;
      return this.snapshot();
    });
    this._writes = run.catch(() => undefined);
    return run;
  }

  applyRecommendedUi() {
    return this.updateUi({ ...RECOMMENDED_PERFORMANCE_UI });
  }

  resetUi() {
    return this.updateUi({ ...DEFAULT_PERFORMANCE_UI });
  }

  async _persistState(ui) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify({
      version: STORE_VERSION,
      ui,
    }, null, 2) + '\n';
    const tmp = `${this.filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, this.filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
}
