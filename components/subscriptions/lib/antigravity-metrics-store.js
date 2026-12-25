import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 30;
const MAX_FILE_BYTES = 256 * 1024;
const VALID_PROVIDERS = new Set(['antigravity', 'codex', 'claude', 'muse']);
const PROVIDER_TRANSPORTS = {
  antigravity: new Set(['acp', 'cli']),
  codex: new Set(['http']),
  claude: new Set(['http']),
  muse: new Set(['http']),
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Cause of a lost prompt cache -> its daily counter; tokens add the `Tokens` suffix. */
const CACHE_LOSS_FIELDS = new Map([
  ['pause', 'cacheLostPause'],
  ['model', 'cacheLostModel'],
  ['effort', 'cacheLostEffort'],
  ['other', 'cacheLostOther'],
]);
const CACHE_LOSS_COUNTERS = [...CACHE_LOSS_FIELDS.values()].flatMap((field) => [field, `${field}Tokens`]);
/** Providers drop an idle prompt cache after about five minutes by default. */
const CACHE_IDLE_MS = 5 * 60_000;
/** Smaller prompts are cheap to resend and often below the provider's cache minimum. */
const CACHE_LOSS_MIN_TOKENS = 20_000;
const CACHE_STATE_LIMIT = 256;
/** Last request per provider and session. In memory only: it holds session ids. */
const sharedCacheState = new Map();

/**
 * Compares a request with the previous one of the same session. A loss means
 * the prompt did not shrink (a shorter one is a compaction or rewind) and less
 * than half of the previous prompt came from the cache.
 */
function noteCacheUse(state, { provider, options, usage, at }) {
  if (options?.sessionId === undefined) return undefined;
  const total = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  const next = { at, total, model: String(options.model ?? ''), effort: String(options.reasoningEffort ?? '') };
  const key = `${provider}|${options.sessionId}`;
  const last = state.get(key);
  state.delete(key); // Re-insert, so the map stays ordered by last use.
  state.set(key, next);
  if (state.size > CACHE_STATE_LIMIT) state.delete(state.keys().next().value);
  if (!last || usage.cacheReadTokens === undefined || last.total < CACHE_LOSS_MIN_TOKENS
    || total < last.total || usage.cacheReadTokens >= last.total / 2) return undefined;
  // After a long wait the cache is gone whatever else changed.
  const cause = at - last.at > CACHE_IDLE_MS ? 'pause'
    : next.model !== last.model ? 'model'
      : next.effort !== last.effort ? 'effort' : 'other';
  return { cause, tokens: last.total - usage.cacheReadTokens };
}

function resolveProviderAndTransport(rawProvider, rawTransport) {
  const provider = rawProvider === undefined ? 'antigravity' : rawProvider;
  if (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider)) return null;
  if (typeof rawTransport !== 'string' || !PROVIDER_TRANSPORTS[provider].has(rawTransport)) return null;
  return {
    provider: /** @type {'antigravity' | 'codex' | 'claude' | 'muse'} */ (provider),
    transport: /** @type {'acp' | 'cli' | 'http'} */ (rawTransport),
  };
}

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
  const identity = resolveProviderAndTransport(r.provider, r.transport);
  if (!identity) return null;
  if (identity.provider !== 'antigravity' && r.fast) return null;
  return {
    date: r.date,
    provider: identity.provider,
    fast: r.fast === true,
    transport: identity.transport,
    requests: toNonNegInt(r.requests),
    measured: toNonNegInt(r.measured),
    inputTokens: toNonNegInt(r.inputTokens),
    cacheReadTokens: toNonNegInt(r.cacheReadTokens),
    cacheWriteTokens: toNonNegInt(r.cacheWriteTokens),
    outputTokens: toNonNegInt(r.outputTokens),
    promptBytes: toNonNegInt(r.promptBytes),
    savedBytes: toNonNegInt(r.savedBytes),
    optimizations: toNonNegInt(r.optimizations),
    rereads: toNonNegInt(r.rereads),
    durationMs: toNonNegInt(r.durationMs),
    delegated: toNonNegInt(r.delegated),
    ...Object.fromEntries(CACHE_LOSS_COUNTERS.map((field) => [field, toNonNegInt(r[field])])),
  };
}

function cloneDays(days) {
  return days
    .map((d) => ({ ...d }))
    .sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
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

  function bucketKey(date, provider, fast, transport) {
    return `${date}|${provider}|${fast ? '1' : '0'}|${transport}`;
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
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('Invalid metrics file');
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
          buckets.set(bucketKey(day.date, day.provider, day.fast, day.transport), day);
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
      const identity = resolveProviderAndTransport(s.provider, s.transport);
      if (!identity) return;

      const date = toUtcDateString(now());
      const { provider, transport } = identity;
      const fast = provider === 'antigravity' && s.fast === true;
      const key = bucketKey(date, provider, fast, transport);

      let day = buckets.get(key);
      if (!day) {
        day = {
          date,
          provider,
          fast,
          transport,
          requests: 0,
          measured: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          promptBytes: 0,
          savedBytes: 0,
          optimizations: 0,
          rereads: 0,
          durationMs: 0,
          delegated: 0,
          ...Object.fromEntries(CACHE_LOSS_COUNTERS.map((field) => [field, 0])),
        };
        buckets.set(key, day);
      }

      day.requests += 1;
      if (isReportedTokenCount(s.inputTokens) && isReportedTokenCount(s.outputTokens)) {
        day.measured += 1;
        day.inputTokens += toNonNegInt(s.inputTokens);
        day.outputTokens += toNonNegInt(s.outputTokens);
        day.cacheReadTokens += toNonNegInt(s.cacheReadTokens);
        day.cacheWriteTokens += toNonNegInt(s.cacheWriteTokens);
      }
      day.promptBytes += toNonNegInt(s.promptBytes);
      day.savedBytes += toNonNegInt(s.savedBytes);
      day.optimizations += toNonNegInt(s.optimizations);
      day.rereads += toNonNegInt(s.rereads);
      day.durationMs += toNonNegInt(s.durationMs);
      if (s.delegated === true) {
        day.delegated += 1;
      }
      const loss = /** @type {Record<string, unknown> | undefined} */ (s.cacheLoss);
      const lossField = CACHE_LOSS_FIELDS.get(loss?.cause);
      const lostTokens = toNonNegInt(loss?.tokens);
      if (lossField && lostTokens > 0) {
        day[lossField] += 1;
        day[`${lossField}Tokens`] += lostTokens;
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

/**
 * Wraps a stateless HTTP provider stream and records aggregate-only local
 * counts on successful completion. Never logs or forwards prompts, messages,
 * tool arguments, model names, account keys, or session/request IDs, and
 * never interrupts the stream.
 * @template T
 * @param {AsyncIterable<T>} stream
 * @param {import('./antigravity-metrics-store.d.ts').ObserveProviderMetricsOptions} config
 * @returns {AsyncGenerator<T>}
 */
export async function* observeProviderMetrics(stream, { sink, provider, options, delegated = false, startedAt = performance.now(), cacheState = sharedCacheState, now = Date.now }) {
  if (typeof sink !== 'function' || options?.purpose !== undefined) {
    yield* stream;
    return;
  }
  const requestedAt = now() - (performance.now() - startedAt);
  let usage;
  let succeeded = false;
  let recorded = false;
  try {
    for await (const chunk of stream) {
      if (chunk && typeof chunk === 'object') {
        const entry = /** @type {Record<string, unknown>} */ (chunk);
        if (entry.type === 'usage' && entry.usage && typeof entry.usage === 'object') {
          usage = /** @type {Record<string, unknown>} */ (entry.usage);
        } else if (entry.type === 'finish') {
          const reason = /** @type {Record<string, unknown> | undefined} */ (entry.reason);
          if (reason?.kind !== 'error' && reason?.kind !== 'aborted') {
            succeeded = true;
          }
        }
      }
      yield chunk;
    }
  } finally {
    if (succeeded && !recorded && !options?.signal?.aborted) {
      recorded = true;
      try {
        const count = (n) => Number.isSafeInteger(n) && n >= 0;
        const sample = {
          provider,
          transport: /** @type {'http'} */ ('http'),
          fast: false,
          delegated: delegated === true,
          promptBytes: 0,
          savedBytes: 0,
          optimizations: 0,
          rereads: 0,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        };
        if (count(usage?.inputTokens) && count(usage?.outputTokens)) {
          sample.inputTokens = /** @type {number} */ (usage.inputTokens);
          sample.outputTokens = /** @type {number} */ (usage.outputTokens);
          sample.cacheReadTokens = count(usage.cacheReadTokens) ? /** @type {number} */ (usage.cacheReadTokens) : 0;
          if (provider === 'claude' || count(usage.cacheWriteTokens)) {
            sample.cacheWriteTokens = count(usage.cacheWriteTokens) ? /** @type {number} */ (usage.cacheWriteTokens) : 0;
          }
          const known = (n) => count(n) ? n : undefined;
          const cacheLoss = noteCacheUse(cacheState, {
            provider,
            options,
            at: requestedAt,
            usage: { inputTokens: usage.inputTokens, cacheReadTokens: known(usage.cacheReadTokens), cacheWriteTokens: known(usage.cacheWriteTokens) },
          });
          if (cacheLoss) sample.cacheLoss = cacheLoss;
        }
        void Promise.resolve(sink(sample)).catch(() => {});
      } catch {
        // Observability cannot fail the turn.
      }
    }
  }
}
