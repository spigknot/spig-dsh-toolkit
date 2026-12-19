import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { TrashError, withRegistryLock } from '../../core/trash-registry.js';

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

async function saveRegistry(filePath, data, label) {
  await mkdir(dirname(filePath), { recursive: true });
  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmp, payload, 'utf8');
    await rename(tmp, filePath);
    return payload;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw new TrashError('archive/write-failed', `${label} could not be saved (${error?.code ?? 'error'}).`);
  }
}

export const SAFE_ID = 'safe';
const defaultFolder = Object.freeze({ id: SAFE_ID, name: 'Safe' });
const folderKey = (name) => name.trim().normalize('NFC').toLowerCase();

// The Safe registry remains the sole membership/visibility authority. This
// sidecar keeps empty folders and user metadata independent of session logs.
// All writes are serialized across hosts/processes via the shared directory lock.
export class ArchiveFolders {
  constructor(safeStore) {
    this.store = safeStore;
    this.folders = new Map([[SAFE_ID, defaultFolder]]);
    this.descriptions = new Map();
    this.unreadable = false;
    this._lastRaw = undefined;
    if (!safeStore.filePath) return;
    this.filePath = join(dirname(safeStore.filePath), 'archive-folders.json');
    this.sync(true);
  }

  sync(force = false) {
    if (!this.filePath) return;
    let raw;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (force || this._lastRaw !== null) {
          this.folders = new Map([[SAFE_ID, defaultFolder]]);
          this.descriptions = new Map();
          this.unreadable = false;
          this._lastRaw = null;
        }
        return;
      }
      this.unreadable = true;
      this._lastRaw = undefined;
      return;
    }
    if (!force && raw === this._lastRaw) return;
    try {
      const data = JSON.parse(raw.replace(/^\uFEFF/u, ''));
      if (![1, 2].includes(data?.version) || !Array.isArray(data.folders)) throw new Error('Invalid folder registry');
      const folders = data.version === 2 ? new Map() : new Map([[SAFE_ID, defaultFolder]]);
      if (!data.descriptions || typeof data.descriptions !== 'object' || Array.isArray(data.descriptions)) throw new Error('Invalid descriptions');
      const descriptions = new Map(Object.entries(data.descriptions));
      for (const [id, text] of descriptions) {
        if (!id || typeof text !== 'string') throw new Error('Invalid description');
      }
      const names = new Set([...folders.values()].map(f => folderKey(f.name)));
      for (const folder of data.folders) {
        if (!folder || typeof folder.id !== 'string' || !folder.id || folders.has(folder.id)
          || typeof folder.name !== 'string' || !folder.name.trim() || names.has(folderKey(folder.name))) {
          throw new Error('Invalid folder');
        }
        names.add(folderKey(folder.name));
        folders.set(folder.id, { id: folder.id, name: folder.name });
      }
      this.folders = folders;
      this.descriptions = descriptions;
      this.unreadable = false;
      this._lastRaw = raw;
    } catch {
      this.unreadable = true;
      this._lastRaw = raw;
    }
  }

  check() {
    this.sync();
    if (this.unreadable) throw new TrashError('archive/corrupt', 'The folder registry is unreadable. It has not been modified.');
  }

  require(id) {
    this.check();
    if (!this.folders.has(id)) throw new TrashError('archive/not-found', 'Folder not found. Reload the list.');
  }

  list() {
    this.check();
    const counts = new Map();
    for (const entry of this.store.list()) {
      if (entry.state !== 'safe') continue;
      const id = entry.folderId ?? SAFE_ID;
      this.require(id);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return [...this.folders.values()].map(folder => ({ ...folder, count: counts.get(folder.id) ?? 0 }));
  }

  // Use the Safe's copy-on-write transaction: a move must never remove the
  // session from the hidden set, even transiently or after a failed write.
  move(items, folderId, titles, now) {
    return withRegistryLock(this.filePath ?? this.store.filePath, async () => {
      this.sync(true);
      this.require(folderId);
      return this.store._mutate(entries => {
        const bySession = new Map(entries.map(entry => [entry.sessionId, entry]));
        for (const { sessionId, workspaceId, entryId, revision } of items) {
          const current = bySession.get(sessionId);
          if (current || entryId !== undefined) {
            if (!current || current.state !== 'safe' || current.entryId !== entryId || current.revision !== revision) {
              throw new TrashError('archive/stale', 'This session moved. Reload the list.');
            }
            current.folderId = folderId;
            current.revision += 1;
            current.trashedAt = now;
          } else {
            const entry = {
              entryId: randomBytes(12).toString('hex'), sessionId, workspaceId, folderId,
              state: 'safe', title: (titles.get(sessionId)?.title ?? '').slice(0, 300), trashedAt: now, revision: 1,
            };
            entries.push(entry);
            bySession.set(sessionId, entry);
          }
        }
        return { count: items.length };
      });
    });
  }

  update({ folderId, previous, action, name }) {
    return withRegistryLock(this.filePath ?? this.store.filePath, async () => {
      this.sync(true);
      this.require(folderId);
      if (this.folders.get(folderId).name !== previous) throw new TrashError('archive/stale', 'Folder changed. Reload the list.');
      if (action === 'rename') return this.saveName(name, folderId);
      if (action !== 'delete') throw new TrashError('archive/bad-request', 'Invalid folder action.');
      this.store.sync?.(true);
      if (this.store.list().some(e => (e.folderId ?? SAFE_ID) === folderId)) {
        throw new TrashError('archive/folder-not-empty', 'Move the sessions out before deleting this folder.');
      }
      const next = new Map(this.folders);
      next.delete(folderId);
      const raw = await this.persist(next, this.descriptions);
      this.folders = next;
      if (raw !== undefined) this._lastRaw = raw;
      return { id: folderId, deleted: true };
    });
  }

  saveName(name, id = randomBytes(12).toString('hex')) {
    return withRegistryLock(this.filePath ?? this.store.filePath, async () => {
      this.sync(true);
      this.check();
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
        throw new TrashError('archive/bad-request', 'Use a folder name of 1–120 characters.');
      }
      if ([...this.folders.values()].some(f => f.id !== id && folderKey(f.name) === folderKey(name))) {
        throw new TrashError('archive/duplicate-folder', 'A folder with that name already exists.');
      }
      const folder = { id, name: name.trim() };
      const next = new Map(this.folders).set(folder.id, folder);
      const raw = await this.persist(next, this.descriptions);
      this.folders = next;
      if (raw !== undefined) this._lastRaw = raw;
      return { ...folder };
    });
  }

  description(sessionId) {
    this.sync();
    return this.descriptions.get(sessionId) ?? '';
  }

  setDescription(sessionId, text) {
    return withRegistryLock(this.filePath ?? this.store.filePath, async () => {
      this.sync(true);
      this.check();
      if (text === (this.descriptions.get(sessionId) ?? '')) return;
      const next = new Map(this.descriptions);
      if (text) next.set(sessionId, text); else next.delete(sessionId);
      const raw = await this.persist(this.folders, next);
      this.descriptions = next;
      if (raw !== undefined) this._lastRaw = raw;
    });
  }

  clearDescriptions(sessionIds) {
    const ids = [...new Set(sessionIds ?? [])].filter(Boolean);
    if (ids.length === 0) return Promise.resolve();
    return withRegistryLock(this.filePath ?? this.store.filePath, async () => {
      this.sync(true);
      this.check();
      let changed = false;
      const next = new Map(this.descriptions);
      for (const id of ids) {
        if (next.delete(id)) changed = true;
      }
      if (!changed) return;
      const raw = await this.persist(this.folders, next);
      this.descriptions = next;
      if (raw !== undefined) this._lastRaw = raw;
    });
  }

  persist(folderMap, descriptions) {
    if (!this.filePath) return;
    const folders = [...folderMap.values()];
    return saveRegistry(this.filePath, { version: 2, folders, descriptions: Object.fromEntries(descriptions) }, 'Archive folders');
  }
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

  _persist(settings) {
    return saveRegistry(this.filePath, { version: ARCHIVE_SETTINGS_FORMAT, settings }, 'Archive settings');
  }
}
