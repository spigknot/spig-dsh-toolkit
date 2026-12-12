import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { TrashError } from '../../core/trash-registry.js';

export const ARCHIVE_SETTINGS_FORMAT = 1;
export const DEFAULT_ARCHIVE_SETTINGS = Object.freeze({
  sidebarEntry: false,
});

export function defaultArchiveSettingsPath(dshHomePathFn) {
  if (typeof dshHomePathFn === 'function') {
    try { return dshHomePathFn('plugins', 'spig-dsh-toolkit', 'archive-settings.json'); } catch {}
  }
  const base = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(base, 'plugins', 'spig-dsh-toolkit', 'archive-settings.json');
}

function normalize(raw) {
  return {
    sidebarEntry: raw?.sidebarEntry === true,
  };
}

export class ArchiveSettingsStore {
  constructor({ filePath, onWarn } = {}) {
    this.filePath = filePath ?? defaultArchiveSettingsPath();
    this.onWarn = onWarn ?? ((m) => console.warn('[spig-dsh-toolkit:archive-manager]', m));
    this._writes = Promise.resolve();
    this._load();
  }

  _load() {
    this.newer = false;
    this.corrupt = false;
    this.settings = { ...DEFAULT_ARCHIVE_SETTINGS };
    let raw;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.corrupt = true;
        this.onWarn(`settings unreadable: ${error?.code ?? 'error'}; refusing to overwrite`);
      }
      return;
    }
    try {
      const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = JSON.parse(clean);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings must be an object');
      const version = typeof parsed.version === 'number' ? parsed.version : 0;
      if (version > ARCHIVE_SETTINGS_FORMAT) this.newer = true;
      const payload = Object.hasOwn(parsed, 'settings') ? parsed.settings : parsed;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid archive settings');
      this.settings = normalize(payload);
    } catch {
      this.corrupt = true;
      this.onWarn('archive-settings.json is corrupt; using defaults and refusing to overwrite');
    }
  }

  get() { return { ...this.settings }; }

  update(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return Promise.reject(new TrashError('archive/bad-request', 'settings patch must be an object.'));
    }
    const run = this._writes.then(async () => {
      if (this.newer) {
        throw new TrashError('archive/format-newer', 'Archive settings were written by a newer version and are preserved read-only.');
      }
      if (this.corrupt) {
        throw new TrashError('archive/corrupt', 'Archive settings file is corrupt and was not modified.');
      }
      const next = { ...this.settings };
      if ('sidebarEntry' in patch) {
        if (typeof patch.sidebarEntry !== 'boolean') {
          throw new TrashError('archive/bad-request', 'sidebarEntry must be a boolean.');
        }
        next.sidebarEntry = patch.sidebarEntry;
      }
      await this._persist(next);
      this.settings = next;
      return { ...this.settings };
    });
    this._writes = run.catch(() => undefined);
    return run;
  }

  async _persist(settings) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify({ version: ARCHIVE_SETTINGS_FORMAT, settings }, null, 2) + '\n';
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, this.filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw new TrashError('archive/write-failed', `Archive settings could not be saved (${error?.code ?? 'error'}).`);
    }
  }
}
