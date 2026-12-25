import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 30;
const VALID_TRANSPORTS = new Set(['acp', 'cli']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toNonNegInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
    return 0;
  }
  return Math.trunc(value);
}

function isReportedTokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function toUtcDateString(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function getDateWindow(now) {
  const today = toUtcDateString(now());
  const todayMs = Date.parse(`${today}T00:00:00.000Z`);
  const cutoff = toUtcDateString(todayMs - (RETENTION_DAYS - 1) * DAY_MS);
  return { cutoff, today };
}

function sanitizeDay(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const r = /** @type {Record<string, unknown>} */ (raw);
  if (typeof r.date !== 'string' || !DATE_RE.test(r.date) || typeof r.fast !== 'boolean') return null;
  const ms = Date.parse(`${r.date}T00:00:00Z`);
  if (!Number.isFinite(ms) || toUtcDateString(ms) !== r.date) return null;
  if (typeof r.transport !== 'string' || !VALID_TRANSPORTS.has(r.transport)) return null;
  return {
    date: r.date,
    fast: r.fast === true,
    transport: /** @type {'acp' | 'cli'} */ (r.transport),
    requests: toNonNegInt(r.requests),
    measured: toNonNegInt(r.measured),
    inputTokens: toNonNegInt(r.inputTokens),
    cacheReadTokens: toNonNegInt(r.cacheReadTokens),
    outputTokens: toNonNegInt(r.outputTokens),
    promptBytes: toNonNegInt(r.promptBytes),
    savedBytes: toNonNegInt(r.savedBytes),
    optimizations: toNonNegInt(r.optimizations),
    rereads: toNonNegInt(r.rereads),
    durationMs: toNonNegInt(r.durationMs),
    delegated: toNonNegInt(r.delegated),
  };
}

function cloneDays(days) {
  return days
    .map((d) => ({ ...d }))
    .sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (a.transport !== b.transport) return a.transport < b.transport ? -1 : 1;
      return Number(a.fast) - Number(b.fast);
    });
}

/**
 * Creates a local metrics store for Antigravity prompt telemetry.
 * @param {{ file: string, now?: () => number }} options
 * @returns {import('./antigravity-metrics-store.d.ts').AgyMetricsStore}
 */
export function createAgyMetricsStore({ file, now = Date.now }) {
  let paused = false;
  let storageError = false;
  /** @type {Map<string, import('./antigravity-metrics-store.d.ts').AgyMetricsDay>} */
  const buckets = new Map();

  function bucketKey(date, fast, transport) {
    return `${date}|${fast ? '1' : '0'}|${transport}`;
  }

  function pruneDays() {
    const { cutoff, today } = getDateWindow(now);
    for (const [key, day] of buckets.entries()) {
      if (day.date < cutoff || day.date > today) {
        buckets.delete(key);
      }
    }
  }

  let needsPrune = false;
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 128 * 1024) throw new Error('Invalid metrics file');
    const rawText = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(rawText);
    if (typeof parsed?.paused !== 'boolean' || !Array.isArray(parsed.days)) {
      throw new Error('Invalid metrics store payload');
    }
    paused = parsed.paused === true;
    if (Array.isArray(parsed.days)) {
      for (const item of parsed.days) {
        const day = sanitizeDay(item);
        if (day) {
          buckets.set(bucketKey(day.date, day.fast, day.transport), day);
        }
      }
    }
    pruneDays();
    needsPrune = buckets.size !== parsed.days.length;
    storageError = false;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      storageError = false;
    } else {
      paused = true;
      storageError = true;
    }
  }

  let dirty = false;
  let writing = false;
  /** @type {Promise<void> | null} */
  let activeFlushPromise = null;

  function buildDiskPayload() {
    pruneDays();
    return JSON.stringify({
      paused,
      days: cloneDays(Array.from(buckets.values())),
    });
  }

  async function runWriteLoop() {
    if (writing) return;
    writing = true;
    try {
      while (dirty) {
        dirty = false;
        const payload = buildDiskPayload();
        const tmpFile = `${file}.${crypto.randomUUID()}.tmp`;
        let createdTmp = false;
        let handle;
        try {
          await fsp.mkdir(path.dirname(file), { recursive: true });
          handle = await fsp.open(tmpFile, 'wx', 0o600);
          createdTmp = true;
          await handle.writeFile(payload, 'utf8');
          await handle.close();
          handle = undefined;
          await fsp.rename(tmpFile, file);
          createdTmp = false;
          storageError = false;
        } catch {
          storageError = true;
          if (handle) {
            try {
              await handle.close();
            } catch {
              // Ignore close failure
            }
          }
          if (createdTmp) {
            try {
              await fsp.rm(tmpFile, { force: true });
            } catch {
              // Ignore cleanup failure
            }
          }
        }
      }
    } finally {
      writing = false;
      activeFlushPromise = null;
      if (dirty) {
        schedulePersist();
      }
    }
  }

  function schedulePersist() {
    dirty = true;
    if (!activeFlushPromise) {
      activeFlushPromise = runWriteLoop();
    }
    return activeFlushPromise;
  }

  function snapshot() {
    const previous = buckets.size;
    pruneDays();
    if (previous !== buckets.size) schedulePersist();
    return {
      paused,
      storageError,
      days: cloneDays(Array.from(buckets.values())),
    };
  }

  function record(sample) {
    try {
      if (paused || !sample || typeof sample !== 'object') return;
      const s = /** @type {Record<string, unknown>} */ (sample);
      if (typeof s.transport !== 'string' || !VALID_TRANSPORTS.has(s.transport)) return;

      const date = toUtcDateString(now());
      const fast = s.fast === true;
      const transport = /** @type {'acp' | 'cli'} */ (s.transport);
      const key = bucketKey(date, fast, transport);

      let day = buckets.get(key);
      if (!day) {
        day = {
          date,
          fast,
          transport,
          requests: 0,
          measured: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          promptBytes: 0,
          savedBytes: 0,
          optimizations: 0,
          rereads: 0,
          durationMs: 0,
          delegated: 0,
        };
        buckets.set(key, day);
      }

      day.requests += 1;
      if (isReportedTokenCount(s.inputTokens) && isReportedTokenCount(s.outputTokens)) {
        day.measured += 1;
        day.inputTokens += toNonNegInt(s.inputTokens);
        day.outputTokens += toNonNegInt(s.outputTokens);
        day.cacheReadTokens += toNonNegInt(s.cacheReadTokens);
      }
      day.promptBytes += toNonNegInt(s.promptBytes);
      day.savedBytes += toNonNegInt(s.savedBytes);
      day.optimizations += toNonNegInt(s.optimizations);
      day.rereads += toNonNegInt(s.rereads);
      day.durationMs += toNonNegInt(s.durationMs);
      if (s.delegated === true) {
        day.delegated += 1;
      }

      pruneDays();
      schedulePersist();
    } catch {
      // Never break turns
    }
  }

  async function flush() {
    while (activeFlushPromise || dirty) {
      if (activeFlushPromise) {
        await activeFlushPromise;
      } else if (dirty) {
        await schedulePersist();
      }
    }
  }

  async function setPaused(value) {
    paused = value === true;
    schedulePersist();
    await flush();
    return snapshot();
  }

  async function clear() {
    buckets.clear();
    schedulePersist();
    await flush();
    return snapshot();
  }

  if (needsPrune) schedulePersist();
  return {
    record,
    snapshot,
    setPaused,
    clear,
    flush,
  };
}
