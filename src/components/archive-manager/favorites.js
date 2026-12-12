import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { TrashError } from '../../core/trash-registry.js';

export const FAVORITES_FORMAT = 1;
export const FAVORITES_MAX_IDS = 100_000;

export function defaultFavoritesPath(dshHomePathFn) {
  if (typeof dshHomePathFn === 'function') {
    try { return dshHomePathFn('plugins', 'spig-dsh-toolkit', 'archive-favorites.json'); } catch {}
  }
  const base = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(base, 'plugins', 'spig-dsh-toolkit', 'archive-favorites.json');
}

function validId(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 1024;
}

function parse(raw) {
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const parsed = JSON.parse(clean);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('favorites file must be an object');
  }
  const version = typeof parsed.version === 'number' ? parsed.version : 0;
  if (!Array.isArray(parsed.favoriteSessionIds)) throw new Error('invalid favorites list');
  const ids = [...new Set(parsed.favoriteSessionIds.filter(validId))].slice(0, FAVORITES_MAX_IDS);
  return { version, ids };
}

export class FavoritesStore {
  constructor({ filePath, onWarn } = {}) {
    this.filePath = filePath ?? defaultFavoritesPath();
    this.onWarn = onWarn ?? ((m) => console.warn('[spig-dsh-toolkit:archive-manager]', m));
    this._writes = Promise.resolve();
    this._load();
  }

  _load() {
    this.newer = false;
    this.corrupt = false;
    this.ids = new Set();
    let raw;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.corrupt = true;
        this.onWarn(`favorites unreadable: ${error?.code ?? 'error'}; refusing to overwrite`);
      }
      return;
    }
    try {
      const { version, ids } = parse(raw);
      if (version > FAVORITES_FORMAT) this.newer = true;
      this.ids = new Set(ids);
    } catch {
      this.corrupt = true;
      this.onWarn('favorites file is corrupt; listing nothing and refusing to overwrite it');
    }
  }

  list() { return [...this.ids]; }
  idSet() { return new Set(this.ids); }
  has(sessionId) { return this.ids.has(sessionId); }

  _mutate(fn) {
    const run = this._writes.then(async () => {
      if (this.newer) {
        throw new TrashError('archive/format-newer', 'Favorites were written by a newer version and are preserved read-only.');
      }
      if (this.corrupt) {
        throw new TrashError('archive/corrupt', 'Favorites file is corrupt and was not modified.');
      }
      const next = new Set(this.ids);
      const changed = fn(next);
      if (changed) {
        await this._persist([...next]);
        this.ids = next;
      }
      return { favoriteSessionIds: [...this.ids] };
    });
    this._writes = run.catch(() => undefined);
    return run;
  }

  async _persist(ids) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify({ version: FAVORITES_FORMAT, favoriteSessionIds: ids }, null, 2) + '\n';
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, this.filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw new TrashError('archive/write-failed', `Favorites could not be saved (${error?.code ?? 'error'}).`);
    }
  }

  set(sessionId, favorite) {
    if (!validId(sessionId)) {
      return Promise.reject(new TrashError('archive/bad-request', 'sessionId must be a non-empty string.'));
    }
    if (typeof favorite !== 'boolean') {
      return Promise.reject(new TrashError('archive/bad-request', 'favorite must be a boolean.'));
    }
    return this._mutate((next) => {
      if (favorite) {
        if (next.has(sessionId)) return false;
        if (next.size >= FAVORITES_MAX_IDS) {
          throw new TrashError('archive/bad-request', 'Maximum favorites limit reached.');
        }
        next.add(sessionId);
        return true;
      }
      return next.delete(sessionId);
    });
  }

  remove(sessionId) {
    if (!validId(sessionId) || !this.ids.has(sessionId)) {
      return Promise.resolve({ favoriteSessionIds: [...this.ids] });
    }
    return this.set(sessionId, false);
  }
}
