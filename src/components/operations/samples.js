/** Numeric daily totals. Nothing here can hold text, a path, a model or an id. */
const TRANSPORTS = {
  antigravity: ['acp', 'cli'],
  codex: ['http'],
  claude: ['http'],
  grok: ['http'],
  copilot: ['http'],
  muse: ['http'],
  aistudio: ['http'],
  opencode: ['http'],
  commandcode: ['http'],
  opengateway: ['http'],
  liquid: ['http'],
};
const LOSS = { pause: 'cacheLostPause', model: 'cacheLostModel', effort: 'cacheLostEffort', other: 'cacheLostOther' };
const COUNTERS = [
  'requests', 'measured', 'inputTokens', 'outputTokens',
  // A provider that does not report cache is unknown, not zero: the coverage tells them apart.
  'cacheReadTokens', 'cacheReadMeasured', 'cacheWriteTokens', 'cacheWriteMeasured',
  // `savedBytes` repeats on every resend of a history; `newSavedBytes` counts each result once.
  'promptBytes', 'savedBytes', 'newSavedBytes', 'newSavedMeasured', 'optimizations', 'rereads', 'durationMs', 'delegated',
  ...Object.values(LOSS).flatMap((field) => [field, `${field}Tokens`]),
];
const DAY_MS = 86_400_000;
const RETENTION_DAYS = 30;

/** Providers drop an idle prompt cache after about five minutes by default. */
const CACHE_IDLE_MS = 5 * 60_000;
/** Smaller prompts are cheap to resend and often below the provider's cache minimum. */
const CACHE_LOSS_MIN_TOKENS = 20_000;
const CONVERSATIONS = 256;

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const reported = (v) => typeof v === 'number' && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const count = (v) => (reported(v) ? Math.trunc(v) : 0);
const add = (a, b) => Math.min(Number.MAX_SAFE_INTEGER, a + b);
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

function identity(raw) {
  if (!record(raw)) return undefined;
  const provider = raw.provider ?? 'antigravity';
  if (!Object.hasOwn(TRANSPORTS, provider) || !TRANSPORTS[provider].includes(raw.transport)) return undefined;
  return { provider, transport: raw.transport, fast: provider === 'antigravity' && raw.fast === true };
}

const keyOf = (day) => `${day.date}|${day.provider}|${day.transport}|${day.fast}`;

/** Adds rows into a map of daily totals. */
export function mergeDays(target, rows) {
  for (const row of rows) {
    const day = target.get(keyOf(row));
    if (!day) target.set(keyOf(row), { ...row });
    else for (const field of COUNTERS) day[field] = add(day[field], row[field]);
  }
  return target;
}

/** Reads stored rows, dropping what is malformed, expired or in the future. */
export function readDays(rows, now) {
  const today = utcDate(now);
  const cutoff = utcDate(Date.parse(today) - (RETENTION_DAYS - 1) * DAY_MS);
  const days = new Map();
  for (const raw of Array.isArray(rows) ? rows : []) {
    const id = identity(raw);
    if (!id || !/^\d{4}-\d{2}-\d{2}$/u.test(raw.date) || raw.date < cutoff || raw.date > today) continue;
    const ms = Date.parse(raw.date);
    if (!Number.isFinite(ms) || utcDate(ms) !== raw.date) continue;
    mergeDays(days, [{ date: raw.date, ...id, ...Object.fromEntries(COUNTERS.map((f) => [f, count(raw[f])])) }]);
  }
  return [...days.values()].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
}

/**
 * Compares a request with the previous one of its conversation. A loss means
 * the prompt did not shrink (a shorter one is a compaction or rewind) and less
 * than half of the previous prompt came from the cache. Memory only.
 */
export function createCacheWatch() {
  const seen = new Map();
  return ({ provider, trace, requestedAt, inputTokens, cacheReadTokens, cacheWriteTokens }) => {
    if (!record(trace) || typeof trace.conversation !== 'string' || !reported(requestedAt)) return undefined;
    const total = inputTokens + count(cacheReadTokens) + count(cacheWriteTokens);
    const key = `${provider}|${trace.conversation}`;
    const last = seen.get(key);
    seen.delete(key); // Re-insert, so the map stays ordered by last use.
    seen.set(key, { at: requestedAt, total, model: trace.model, effort: trace.effort });
    if (seen.size > CONVERSATIONS) seen.delete(seen.keys().next().value);
    if (!last || !reported(cacheReadTokens) || last.total < CACHE_LOSS_MIN_TOKENS
      || total < last.total || cacheReadTokens >= last.total / 2) return undefined;
    // After a long wait the cache is gone whatever else changed.
    const cause = requestedAt - last.at > CACHE_IDLE_MS ? 'pause'
      : trace.model !== last.model ? 'model' : trace.effort !== last.effort ? 'effort' : 'other';
    return { cause, tokens: last.total - cacheReadTokens };
  };
}

/** Turns one adapter sample into a daily row, or undefined when it is not valid. */
export function toDay(sample, now, watch) {
  const id = identity(sample);
  if (!id) return undefined;
  const day = { date: utcDate(now), ...id, ...Object.fromEntries(COUNTERS.map((f) => [f, 0])) };
  for (const f of ['promptBytes', 'savedBytes', 'optimizations', 'rereads', 'durationMs']) day[f] = count(sample[f]);
  if (reported(sample.newSavedBytes)) { day.newSavedBytes = count(sample.newSavedBytes); day.newSavedMeasured = 1; }
  day.requests = 1;
  day.delegated = sample.delegated === true ? 1 : 0;
  if (!reported(sample.inputTokens) || !reported(sample.outputTokens)) return day;
  day.measured = 1;
  day.inputTokens = count(sample.inputTokens);
  day.outputTokens = count(sample.outputTokens);
  for (const kind of ['cacheRead', 'cacheWrite']) {
    if (!reported(sample[`${kind}Tokens`])) continue;
    day[`${kind}Tokens`] = count(sample[`${kind}Tokens`]);
    day[`${kind}Measured`] = 1;
  }
  const loss = watch({ ...sample, provider: id.provider, inputTokens: day.inputTokens });
  if (loss) { day[LOSS[loss.cause]] = 1; day[`${LOSS[loss.cause]}Tokens`] = loss.tokens; }
  return day;
}
