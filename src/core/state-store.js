import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const STATE_VERSION = 1;

export function defaultStatePath(dshHomePathFn) {
  if (typeof dshHomePathFn === "function") {
    try {
      return dshHomePathFn("plugins", "spig-dsh-toolkit", "components.json");
    } catch {}
  }
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : join(homedir(), ".dsh");
  return join(base, "plugins", "spig-dsh-toolkit", "components.json");
}

function isValidProviderIdList(ids) {
  return Array.isArray(ids) && ids.length <= 4096 &&
    !ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 512) &&
    new Set(ids).size === ids.length;
}

function parseProviderOrder(value) {
  const { enabled, ids, hidden } = value ?? {};
  if (typeof enabled !== 'boolean' || !isValidProviderIdList(ids) ||
      (hidden !== undefined && !isValidProviderIdList(hidden))) {
    throw new Error('Invalid provider order');
  }
  return hidden?.length ? { enabled, ids: [...ids], hidden: [...hidden] } : { enabled, ids: [...ids] };
}

export class ComponentStateStore {
  constructor({ filePath, defaults = {}, onWarn } = {}) {
    this.filePath = filePath ?? defaultStatePath();
    this.defaults = { ...defaults };
    this.onWarn = onWarn ?? ((msg) => console.warn("[spig-dsh-toolkit]", msg));
    this.state = this._loadSync();
  }

  _loadSync() {
    const merged = { ...this.defaults };
    let raw;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return merged;
      this.readOnly = true;
      this.onWarn(`failed to read component state at ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`);
      return merged;
    }
    try {
      const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = JSON.parse(clean);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && typeof parsed.version === "number" && parsed.version > STATE_VERSION) {
        this.readOnly = true;
        this.onWarn(`ignoring newer component state (version ${parsed.version}) at ${this.filePath}; keeping defaults without overwriting the file`);
        return merged;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid state document');
      if (Object.hasOwn(parsed, 'components') && Object.hasOwn(parsed, 'providerOrder')) {
        this.providerOrder = parseProviderOrder(parsed.providerOrder);
      }
      const map = Object.hasOwn(parsed, 'components') ? parsed.components : parsed;
      if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('invalid component map');
      for (const [id, value] of Object.entries(map)) {
        if (typeof value === "boolean") {
          merged[id] = value;
        }
      }
    } catch (error) {
      this.readOnly = true;
      this.onWarn(`corrupted component state at ${this.filePath}; falling back to defaults: ${error instanceof Error ? error.message : String(error)}`);
    }
    return merged;
  }

  isEnabled(id) {
    if (Object.prototype.hasOwnProperty.call(this.state, id)) {
      return this.state[id] === true;
    }
    return this.defaults[id] === true;
  }

  snapshot() {
    return { ...this.state };
  }

  async setEnabled(id, enabled) {
    if (typeof enabled !== "boolean") {
      throw new Error(`component "${id}" enabled flag must be a boolean`);
    }
    if (this.readOnly) throw new Error('Component state is read-only until a successful reload.');
    // Persist-then-publish: the file must confirm before memory changes, so
    // a refused write leaves the last confirmed value, the disk and the
    // mounted fork in agreement.
    const candidate = { ...this.state, [id]: enabled };
    await this._persistState(candidate);
    this.state = candidate;
    return enabled;
  }

  async setProviderOrder(value) {
    if (this.readOnly) throw new Error('Component state is read-only until a successful reload.');
    // Merge discoveries inside the same queue as Apply. A late catalogue
    // must never restore an old order or re-enable a disabled preference.
    const previous = this.providerOrder?.ids ?? [];
    const previousHidden = this.providerOrder?.hidden ?? [];
    const append = value?.append === true;
    if (append && !this.providerOrder?.enabled) return;
    const next = parseProviderOrder(append ? { enabled: true, ids: value.ids } : value);
    const available = new Set(next.ids);
    // Apply only permutes visible slots: unavailable providers keep their rank.
    let cursor = 0;
    const ids = append ? [...new Set([...previous, ...next.ids])]
      : previous.map(id => available.has(id) ? next.ids[cursor++] : id).concat(next.ids.slice(cursor));
    if (append && ids.length === previous.length) return;
    let hidden;
    if (append || value?.hidden === undefined) {
      hidden = previousHidden;
    } else {
      // Unavailable providers keep their hidden flag; visible rows reflect the submitted checkboxes.
      hidden = [...new Set([
        ...previousHidden.filter(id => !available.has(id)),
        ...(next.hidden ?? []),
      ])];
    }
    const order = parseProviderOrder({ enabled: next.enabled, ids, hidden });
    await this._persistState(this.state, order);
    this.providerOrder = order;
  }

  async _persistState(state, providerOrder = this.providerOrder) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify({
      version: STATE_VERSION,
      components: state,
      providerOrder,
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
