import { createHash } from 'node:crypto';

/**
 * Pure, dependency-free occurrence scanner for session-search.
 *
 * The scanner never touches services, storage, or the DOM: it walks caller
 * supplied message records in order and emits literal occurrences with
 * stable per-message ordinals. Pagination resumes from an opaque cursor, so
 * no server state, TTL, or disposal protocol is needed.
 *
 * Cost model: one pass over the scanned window; matches stream out up to
 * `limit` and scanning stops at the page edge. Resuming mid-message jumps
 * straight to the stored coordinates — no re-scan of consumed matches, so
 * paging a long message stays linear overall.
 */

export const SCAN_SESSION_DEFAULT_LIMIT = 20;
export const SCAN_SESSION_MAX_LIMIT = 100;
export const SCAN_GLOBAL_DEFAULT_LIMIT = 20;
export const SCAN_GLOBAL_MAX_LIMIT = 50;
export const SCAN_GLOBAL_MAX_IDS = 200;
export const SCAN_SNIPPET_CHARS = 240;
/** Cooperative checkpoint cadence: event-loop breath + abort/deadline check. */
export const SCAN_YIELD_EVERY_BLOCKS = 1024;

const ELIGIBLE_TYPES = new Set(['user/message', 'assistant/message']);
const ELIGIBLE_SURFACES = new Set(['current', 'shadowed']);

export class SearchError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** Trim and validate caller text; throws search/bad-request. */
export function normalizeTerm(term) {
  const text = typeof term === 'string' ? term.trim() : '';
  if (text.length === 0) {
    throw new SearchError('search/bad-request', 'search requires a non-empty term');
  }
  return text;
}

function literalUnitSource(unit) {
  return unit
    .split(/\s+/u)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('\\s+');
}

/**
 * Split a search term into literal AND units, respecting quoted phrases.
 *
 * - Unquoted whitespace separates independent AND units: `lupa sessão` -> `['lupa', 'sessão']`.
 * - Balanced double quotes at a token boundary keep an exact phrase as one unit:
 *   `"lupa sessão"` -> `['lupa sessão']`, `"foo bar" baz` -> `['foo bar', 'baz']`.
 * - An unbalanced quote (no closing `"`) is treated as a literal character.
 * - Empty quoted phrases (`""` or `"   "`) are ignored; if no non-empty unit
 *   remains, throws `search/bad-request`.
 */
export function parseSearchUnits(term) {
  const text = normalizeTerm(term);
  const units = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/u.test(text[i])) i += 1;
    if (i >= text.length) break;
    if (text[i] === '"') {
      const close = text.indexOf('"', i + 1);
      if (close !== -1) {
        const phrase = text.slice(i + 1, close).trim();
        if (phrase.length > 0) units.push(phrase);
        i = close + 1;
        continue;
      }
    }
    const start = i;
    while (i < text.length && !/\s/u.test(text[i])) i += 1;
    units.push(text.slice(start, i));
  }
  if (units.length === 0) {
    throw new SearchError('search/bad-request', 'search requires a non-empty term');
  }
  return units;
}

/**
 * Compile a literal, case-insensitive, whitespace-flexible pattern — the
 * same semantics as the native session-query text filter: the term is data,
 * never regex syntax.
 */
export function compileTermPattern(term) {
  return new RegExp(literalUnitSource(normalizeTerm(term)), 'igu');
}

/**
 * Compile a search term into a block-level AND query.
 *
 * - `primary`: global case-insensitive pattern for the first unit (used to
 *   enumerate occurrences and produce stable UTF-16 offsets/snippets).
 * - `filters`: non-global case-insensitive patterns for all unique units,
 *   sorted longest-first for fast early-exit on non-matching blocks. Empty
 *   when there is only one unique unit so single-term and single-phrase
 *   queries do a single pass with zero extra filter overhead.
 */
export function compileSearchQuery(term) {
  const units = parseSearchUnits(term);
  const primary = new RegExp(literalUnitSource(units[0]), 'igu');
  const seen = new Set();
  const unique = [];
  for (const unit of units) {
    const key = unit.replace(/\s+/gu, ' ').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(unit);
  }
  const filters = unique.length > 1
    ? [...unique]
      .sort((a, b) => b.length - a.length)
      .map((unit) => new RegExp(literalUnitSource(unit), 'iu'))
    : [];
  return { primary, filters, units };
}

/** Stable hex fingerprint binding a cursor to its exact normalized request. */
export function requestFingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function toBase64Url(bytes) {
  return Buffer.from(bytes, 'utf8').toString('base64url');
}

function fromBase64Url(token) {
  return Buffer.from(token, 'base64url').toString('utf8');
}

/** Opaque cursor codec; callers bind the payload to a request fingerprint. */
export function encodeCursor(payload) {
  return toBase64Url(JSON.stringify(payload));
}

export function decodeCursor(token, fingerprint) {
  let payload;
  try {
    payload = JSON.parse(fromBase64Url(typeof token === 'string' ? token : ''));
  } catch {
    throw new SearchError('search/invalid-cursor', 'the search cursor is malformed');
  }
  if (!payload || typeof payload !== 'object' || payload.fp !== fingerprint) {
    throw new SearchError('search/stale-cursor', 'the search cursor belongs to another request');
  }
  for (const field of ['seq', 'block', 'index', 'ordinal']) {
    if (payload[field] !== undefined
      && (!Number.isSafeInteger(payload[field]) || payload[field] < 0)) {
      throw new SearchError('search/invalid-cursor', 'the search cursor carries invalid coordinates');
    }
  }
  return payload;
}

/**
 * Bounded plain-text excerpt around a match. Offsets use UTF-16 code units
 * (JavaScript string indexes), matching the reported offset/length units.
 */
export function excerpt(text, offset, length, budget = SCAN_SNIPPET_CHARS) {
  const safe = String(text ?? '');
  const start = Math.max(0, Math.min(safe.length, offset));
  const end = Math.max(start, Math.min(safe.length, start + Math.max(0, length)));
  if (safe.length <= budget) return safe;
  const half = Math.floor(budget / 2);
  let from = Math.max(0, start - half);
  const to = Math.min(safe.length, from + budget);
  from = Math.max(0, to - budget);
  return safe.slice(from, to);
}

function throwIfCancelled(signal) {
  if (signal?.aborted === true) {
    throw new SearchError('search/cancelled', 'the search was cancelled', { reason: signal.reason });
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Scan one session's message records in order.
 *
 * Records carry `{ seq, type, surface, sourceKind, content }`; only text
 * blocks of human user messages (`sourceKind === 'user'`) and assistant
 * messages on the current or shadowed surface are scanned. Synthetic,
 * system, tool, and log-only entries never match.
 *
 * @returns `{ items, nextResume }`; `nextResume` is null when exhausted.
 * A passed `deadlineMs` stops the scan with a partial page plus resume, so
 * even a match-free giant session reports progress instead of blocking.
 */
export async function scanSessionRecords(records, {
  pattern,
  resume = null,
  limit = SCAN_SESSION_DEFAULT_LIMIT,
  signal,
  deadlineMs = Number.POSITIVE_INFINITY,
} = {}) {
  let primary;
  let filters;
  if (pattern instanceof RegExp) {
    primary = pattern;
    filters = [];
  } else if (pattern && typeof pattern === 'object' && pattern.primary instanceof RegExp && Array.isArray(pattern.filters)) {
    primary = pattern.primary;
    filters = pattern.filters;
  } else {
    throw new SearchError('search/bad-request', 'scan requires a compiled term pattern');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SCAN_SESSION_MAX_LIMIT) {
    throw new SearchError('search/bad-request', `limit must be an integer between 1 and ${SCAN_SESSION_MAX_LIMIT}`);
  }
  const start = resume ?? { seq: 0, block: 0, index: 0, ordinal: 0 };
  const items = [];
  let blocksSinceYield = 0;
  let matchesSinceDeadlineCheck = 0;
  let ordinal = 0;

  const deadlineHit = () => Date.now() >= deadlineMs;

  for (const record of records ?? []) {
    throwIfCancelled(signal);
    if (record == null || typeof record.seq !== 'number') continue;
    if (record.seq < start.seq) continue;
    if (!ELIGIBLE_TYPES.has(record.type) || !ELIGIBLE_SURFACES.has(record.surface)) continue;
    if (record.type === 'user/message' && record.sourceKind !== 'user') continue;

    const sameEvent = record.seq === start.seq;
    ordinal = sameEvent ? start.ordinal : 0;
    const blocks = Array.isArray(record.content) ? record.content : [];
    for (let block = 0; block < blocks.length; block++) {
      const entry = blocks[block];
      if (entry == null || entry.type !== 'text' || typeof entry.text !== 'string' || entry.text.length === 0) continue;
      if (sameEvent && block < start.block) continue;
      let matchedAll = true;
      for (let f = 0; f < filters.length; f++) {
        if (!filters[f].test(entry.text)) {
          matchedAll = false;
          break;
        }
      }
      if (matchedAll) {
        // The continuation is a UTF-16 position, not a count of old matches.
        primary.lastIndex = sameEvent && block === start.block ? start.index : 0;
        let match;
        // eslint-disable-next-line no-cond-assign
        while ((match = primary.exec(entry.text)) !== null) {
          if (match[0].length === 0) {
            primary.lastIndex += 1;
            continue;
          }
          items.push({
            seq: record.seq, block, offset: match.index, length: match[0].length,
            ordinal, snippet: excerpt(entry.text, match.index, match[0].length),
          });
          ordinal += 1;
          if (items.length >= limit) {
            return { items, nextResume: {seq: record.seq, block, index: primary.lastIndex, ordinal} };
          }
          if (match.index === primary.lastIndex) primary.lastIndex += 1;
          matchesSinceDeadlineCheck += 1;
          if (matchesSinceDeadlineCheck >= 64) {
            matchesSinceDeadlineCheck = 0;
            throwIfCancelled(signal);
            if (deadlineHit()) {
              return {
                items,
                nextResume: { seq: record.seq, block, index: primary.lastIndex, ordinal },
              };
            }
          }
        }
      }

      blocksSinceYield += 1;
      if (blocksSinceYield >= SCAN_YIELD_EVERY_BLOCKS) {
        blocksSinceYield = 0;
        await tick();
        throwIfCancelled(signal);
        if (Date.now() >= deadlineMs) {
          return {
            items,
            nextResume: { seq: record.seq, block: block + 1, index: 0, ordinal },
          };
        }
      }
    }
    if (deadlineHit()) {
      return { items, nextResume: { seq: record.seq + 1, block: 0, index: 0, ordinal: 0 } };
    }
  }
  return { items, nextResume: null };
}
