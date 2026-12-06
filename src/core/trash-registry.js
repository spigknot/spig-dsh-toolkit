import { readFileSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

/**
 * Simulated trash for archived sessions (owned by Archive Manager).
 *
 * The DSH 0.2.2 session store is append-only and exposes no delete or
 * index-removal contract, so the trash never touches session bytes. It is a
 * durable, profile-local list of hidden session ids that Toolkit search
 * paths drop BEFORE opening any session body. This module is dependency-free
 * so Session Search can read the list without Archive Manager being mounted;
 * the list survives OFF, uninstall and downgrade (files are never emptied).
 *
 * The same store backs the Safe (`kind: 'safe'`): sessions the user must never
 * lose are hidden from every search like trashed ones, but a Safe store has no
 * delete path at all — preparePurge/confirmPurge always refuse.
 */
export const TRASH_FORMAT = 1;
export const PURGE_TOKEN_TTL_MS = 2 * 60_000;

export class TrashError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TrashError';
    this.code = code;
  }
}

function defaultStorePath(file, dshHomePathFn) {
  if (typeof dshHomePathFn === 'function') {
    try { return dshHomePathFn('plugins', 'spig-dsh-toolkit', file); } catch {}
  }
  const base = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(base, 'plugins', 'spig-dsh-toolkit', file);
}

export function defaultTrashPath(dshHomePathFn) { return defaultStorePath('archive-trash.json', dshHomePathFn); }
export function defaultSafePath(dshHomePathFn) { return defaultStorePath('archive-safe.json', dshHomePathFn); }

function validEntry(e) {
  return e && typeof e === 'object'
    && typeof e.entryId === 'string' && e.entryId.length > 0
    && typeof e.sessionId === 'string' && e.sessionId.length > 0
    && (e.state === 'trash' || e.state === 'purged' || e.state === 'safe')
    && Number.isSafeInteger(e.revision);
}

function parse(raw) {
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const parsed = JSON.parse(clean);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('trash file must be an object');
  const version = typeof parsed.version === 'number' ? parsed.version : 0;
  const entries = Array.isArray(parsed.entries) ? parsed.entries.filter(validEntry) : [];
  return { version, entries };
}

const hiddenCache = new Map();

/** Hidden ids (trash + purged). Never throws; a broken file hides nothing. */
export function readHiddenSessionIds(filePath) {
  let st;
  try { st = statSync(filePath); } catch { hiddenCache.delete(filePath); return new Set(); }
  const key = `${st.mtimeMs}:${st.size}`;
  const cached = hiddenCache.get(filePath);
  if (cached?.key === key) return cached.ids;
  let ids;
  try {
    ids = new Set(parse(readFileSync(filePath, 'utf8')).entries.map((e) => e.sessionId));
  } catch {
    ids = new Set();
  }
  hiddenCache.set(filePath, { key, ids });
  return ids;
}

export class TrashStore {
  constructor({ filePath, kind = 'trash', now = () => Date.now(), onWarn } = {}) {
    if (kind !== 'trash' && kind !== 'safe') throw new TypeError('kind must be trash or safe');
    this.kind = kind;
    this.label = kind === 'safe' ? 'Safe' : 'trash';
    this.filePath = filePath ?? (kind === 'safe' ? defaultSafePath() : defaultTrashPath());
    this.now = now;
    this.onWarn = onWarn ?? ((m) => console.warn('[spig-dsh-toolkit:archive-manager]', m));
    this.tokens = new Map();
    this._writes = Promise.resolve();
    this._load();
  }

  _load() {
    this.newer = false;
    this.entries = [];
    let raw;
    try { raw = readFileSync(this.filePath, 'utf8'); } catch (error) {
      if (error?.code !== 'ENOENT') this.onWarn(`${this.label} unreadable: ${error?.code ?? 'error'}`);
      return;
    }
    try {
      const { version, entries } = parse(raw);
      if (version > TRASH_FORMAT) this.newer = true;
      this.entries = entries;
    } catch {
      this.corrupt = true;
      this.onWarn(`${this.label} file is corrupt; listing nothing and refusing to overwrite it`);
    }
  }

  list() { return this.entries.map((e) => ({ ...e })); }
  hiddenIds() { return new Set(this.entries.map((e) => e.sessionId)); }
  bySession(sessionId) { return this.entries.find((e) => e.sessionId === sessionId); }

  _mutate(fn) {
    const run = this._writes.then(async () => {
      if (this.newer) throw new TrashError('archive/format-newer', `The ${this.label} was written by a newer version; it is preserved read-only.`);
      if (this.corrupt) throw new TrashError('archive/corrupt', `The ${this.label} file is corrupt and needs review; it was not modified.`);
      const next = this.entries.map((e) => ({ ...e }));
      const result = fn(next);
      await this._persist(next);
      this.entries = next;
      return result;
    });
    this._writes = run.catch(() => undefined);
    return run;
  }

  async _persist(entries) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const payload = JSON.stringify({ version: TRASH_FORMAT, entries }, null, 2) + '\n';
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, this.filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw new TrashError('archive/write-failed', `The ${this.label} could not be saved (${error?.code ?? 'error'}).`);
    }
  }

  trash({ sessionId, workspaceId, title }) {
    return this._mutate((entries) => {
      const existing = entries.find((e) => e.sessionId === sessionId);
      if (existing) return { ...existing };
      const entry = {
        entryId: randomBytes(12).toString('hex'),
        sessionId,
        workspaceId: typeof workspaceId === 'string' ? workspaceId : null,
        title: typeof title === 'string' ? title.slice(0, 300) : '',
        state: this.kind,
        trashedAt: this.now(),
        revision: 1,
      };
      entries.push(entry);
      return { ...entry };
    });
  }

  trashMany(items) {
    return this._mutate((entries) => {
      const bySession = new Map(entries.map((e) => [e.sessionId, e]));
      const added = [];
      const ts = this.now();
      for (const item of items) {
        if (!item?.sessionId || bySession.has(item.sessionId)) continue;
        const entry = {
          entryId: randomBytes(12).toString('hex'),
          sessionId: item.sessionId,
          workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : null,
          title: typeof item.title === 'string' ? item.title.slice(0, 300) : '',
          state: this.kind,
          trashedAt: ts,
          revision: 1,
        };
        entries.push(entry);
        bySession.set(entry.sessionId, entry);
        added.push({ ...entry });
      }
      return added;
    });
  }

  _find(entries, entryId, revision) {
    const entry = entries.find((e) => e.entryId === entryId);
    if (!entry) throw new TrashError('archive/not-found', `This ${this.label} entry no longer exists.`);
    if (entry.state === 'purged') throw new TrashError('archive/purged', 'This entry was removed permanently.');
    if (entry.revision !== revision) throw new TrashError('archive/stale', 'This entry changed; reload the list.');
    return entry;
  }

  restore({ entryId, revision }) {
    return this._mutate((entries) => {
      const entry = this._find(entries, entryId, revision);
      entries.splice(entries.indexOf(entry), 1);
      return { ...entry, state: 'restored' };
    });
  }

  preparePurge({ entryId, revision, ttlMs = PURGE_TOKEN_TTL_MS }) {
    if (this.kind === 'safe') throw new TrashError('archive/safe-no-delete', 'Sessions in the Safe cannot be deleted.');
    const entry = this._find(this.entries, entryId, revision);
    const token = randomBytes(18).toString('base64url');
    this.tokens.set(token, { entryId: entry.entryId, revision: entry.revision, expires: this.now() + ttlMs });
    return { token, entryId: entry.entryId, title: entry.title, workspaceId: entry.workspaceId };
  }

  peekPurgeToken(token) {
    if (this.kind === 'safe') throw new TrashError('archive/safe-no-delete', 'Sessions in the Safe cannot be deleted.');
    const grant = typeof token === 'string' ? this.tokens.get(token) : undefined;
    if (!grant || grant.expires < this.now()) {
      if (typeof token === 'string') this.tokens.delete(token);
      throw new TrashError('archive/bad-token', 'The confirmation expired or was already used.');
    }
    const entry = this._find(this.entries, grant.entryId, grant.revision);
    return { entry: { ...entry }, grant };
  }

  confirmPurge({ token }) {
    if (this.kind === 'safe') return Promise.reject(new TrashError('archive/safe-no-delete', 'Sessions in the Safe cannot be deleted.'));
    const grant = typeof token === 'string' ? this.tokens.get(token) : undefined;
    if (typeof token === 'string') this.tokens.delete(token);
    if (!grant || grant.expires < this.now()) {
      return Promise.reject(new TrashError('archive/bad-token', 'The confirmation expired or was already used.'));
    }
    return this._mutate((entries) => {
      const entry = this._find(entries, grant.entryId, grant.revision);
      entry.state = 'purged';
      entry.purgedAt = this.now();
      entry.revision += 1;
      entry.title = '';
      return { ...entry };
    });
  }
}
