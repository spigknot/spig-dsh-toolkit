import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withFileLock } from './lock.js';
import { createCacheWatch, mergeDays, readDays, toDay } from './samples.js';

const VERSION = 1;
const MAX_BYTES = 512 * 1024;
/** How long a paused instance waits before noticing that another one resumed. */
const REFRESH_MS = 30_000;

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v) => Number.isSafeInteger(v) && v >= 0;

export class SeriesError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function readJson(path) {
  const raw = readFileSync(path, 'utf8');
  if (raw.length > MAX_BYTES) throw new Error('too large');
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}

/**
 * Daily efficiency totals shared by every DSH process of this home.
 *
 * Samples wait in memory and are added to the file under an interprocess lock,
 * so two instances never overwrite each other. Pausing, resuming and clearing
 * start a new generation; samples collected under an older one are dropped, so
 * a late write cannot bring erased data back.
 *
 * The totals Subscriptions used to keep are copied once, when this file does
 * not exist yet. That copy is never written here; only `forgetLegacy` deletes it.
 */
export class EfficiencySeries {
  #state;
  #broken; // 'newer' or 'invalid': the file is kept as it is.
  #storageError = false;
  #pending = new Map();
  #queue = Promise.resolve();
  #scheduled = false;
  #closed = false;
  #readAt = 0;
  #watch = createCacheWatch();

  constructor({ filePath, legacyPath, now = Date.now, onWarn = () => {} }) {
    this.filePath = filePath;
    this.legacyPath = legacyPath;
    this.now = now;
    this.onWarn = onWarn;
    this.#load();
    if (this.#broken) this.onWarn('SPIG Ops metrics could not be read; collection stays paused and the file is kept.');
  }

  /** A new installation starts paused; an update keeps the previous choice. */
  #initial() {
    const state = { generation: 0, paused: true, clearedAt: null, legacyDays: [], days: [] };
    try {
      const old = readJson(this.legacyPath);
      if (typeof old.paused === 'boolean' && Array.isArray(old.days)) {
        return { ...state, paused: old.paused, legacyDays: readDays(old.days, this.now()) };
      }
    } catch { /* Absent or unreadable: nothing to copy, stay paused. */ }
    return state;
  }

  #load() {
    this.#readAt = this.now();
    this.#broken = undefined;
    let doc;
    try {
      doc = readJson(this.filePath);
      if (record(doc) && integer(doc.version) && doc.version > VERSION) this.#broken = 'newer';
      else if (!record(doc) || doc.version !== VERSION || !integer(doc.generation) || typeof doc.paused !== 'boolean'
        || !(doc.clearedAt === null || typeof doc.clearedAt === 'string')
        || !Array.isArray(doc.legacyDays) || !Array.isArray(doc.days)) this.#broken = 'invalid';
    } catch (error) {
      if (error?.code === 'ENOENT') return (this.#state = this.#initial());
      this.#broken = 'invalid';
    }
    this.#state = this.#broken
      ? { generation: 0, paused: true, clearedAt: null, legacyDays: [], days: [] }
      : { generation: doc.generation, paused: doc.paused, clearedAt: doc.clearedAt,
        legacyDays: readDays(doc.legacyDays, this.now()), days: readDays(doc.days, this.now()) };
    return this.#state;
  }

  /** Copies the old totals, once. Later calls find the file and do nothing. */
  start() {
    if (this.#broken || existsSync(this.filePath) || !existsSync(this.legacyPath ?? '')) return Promise.resolve();
    return this.#run(() => this.#commit((state) => ({ ...state }))).catch(() => {});
  }

  /** Never throws and never waits. False means the sample was not kept. */
  record = (sample) => {
    try {
      if (this.#closed) return false;
      if (this.#state.paused && this.now() - this.#readAt > REFRESH_MS) this.#load();
      if (this.#state.paused) return false;
      const day = toDay(sample, this.now(), this.#watch);
      if (!day) return false;
      mergeDays(this.#pending, [day]);
      this.#schedule();
      return true;
    } catch { return false; }
  };

  async status() {
    await this.#run(() => this.#drain());
    if (!this.#storageError) this.#load();
    const { paused, clearedAt, legacyDays, days } = this.#state;
    return {
      paused, clearedAt, days: [...legacyDays, ...days], storageError: this.#storageError,
      problem: this.#broken ?? null, legacyCopy: existsSync(this.legacyPath ?? ''),
    };
  }

  setPaused(paused) {
    return this.#control((state) => ({ ...state, paused }));
  }

  /** Erases both series and keeps the pause. Also replaces an invalid file, never a newer one. */
  clear() {
    this.#pending.clear();
    return this.#control((state) => ({ ...state, clearedAt: new Date(this.now()).toISOString(), legacyDays: [], days: [] }), true);
  }

  /** Deletes the frozen file an older Toolkit would show again after a downgrade. */
  async forgetLegacy() {
    try { await rm(this.legacyPath, { force: true }); } catch {
      throw new SeriesError('operations/unavailable', 'The old copy could not be deleted.');
    }
    return this.status();
  }

  close() {
    this.#closed = true;
    return this.#run(() => this.#drain());
  }

  async #control(update, replaceInvalid = false) {
    await this.#run(async () => {
      await this.#drain();
      await this.#commit((state) => ({ ...update(state), generation: state.generation + 1 }), replaceInvalid);
    });
    return this.status();
  }

  #run(work) {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => {});
    return run;
  }

  #schedule() {
    if (this.#scheduled) return;
    this.#scheduled = true;
    void this.#run(() => { this.#scheduled = false; return this.#drain(); });
  }

  /** Adds waiting samples to the file. On failure they wait for the next attempt. */
  async #drain() {
    if (this.#pending.size === 0) return;
    const batch = this.#pending;
    const { generation } = this.#state;
    this.#pending = new Map();
    try {
      await this.#commit((state) => (state.generation !== generation || state.paused ? state
        : { ...state, days: [...mergeDays(new Map(), [...state.days, ...batch.values()]).values()] }));
    } catch {
      if (this.#state.generation === generation && !this.#broken) this.#pending = mergeDays(batch, this.#pending.values());
    }
  }

  /** Reads, changes and publishes the file under the lock. The same object back means no write. */
  async #commit(update, replaceInvalid = false) {
    const { generation } = this.#state;
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await withFileLock(`${this.filePath}.lock`, async (owns) => {
        const state = this.#load();
        if (this.#broken && !(replaceInvalid && this.#broken === 'invalid')) {
          throw new SeriesError('operations/read-only', 'The metrics file cannot be changed by this version.');
        }
        const next = update(state);
        if (next !== state) await this.#publish(next, owns);
        this.#broken = undefined;
        this.#state = next;
      });
      this.#storageError = false;
    } catch (error) {
      if (error instanceof SeriesError) throw error;
      this.#storageError = true;
      throw new SeriesError('operations/unavailable', 'The metrics could not be saved.');
    } finally {
      if (this.#state.generation !== generation) this.#pending.clear();
    }
  }

  async #publish(state, owns) {
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const file = await open(tmp, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify({ version: VERSION, ...state }), 'utf8');
        await file.sync();
      } finally { await file.close(); }
      for (let attempt = 0; ; attempt += 1) {
        if (!await owns()) throw new Error('lock lost');
        // Windows refuses to replace a file while another process reads it.
        try { await rename(tmp, this.filePath); return; } catch (error) {
          if (attempt === 9) throw error;
          await sleep(10);
        }
      }
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
}
