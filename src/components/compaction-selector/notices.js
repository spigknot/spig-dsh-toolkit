/**
 * Ephemeral per-session compaction notices for the client.
 *
 * Keeps only allowlisted outcome metadata (route and effort, reason, bounded
 * candidate count, session-match flag, turn anchor, timestamp, the nested
 * recovery detail `{ routes, blocks, calls }`, and health diagnostics
 * `{ bytes?, limit: 16, calls?, rejected? }`). Never stores prompts,
 * messages, stacks, or raw errors. Entries are in-memory only: a host restart
 * clears them, and the lifecycle journal never receives the session id.
 * Bounded per session (`limit`) and across sessions (`maxSessions`, stalest
 * evicted first).
 */
import { isCompactionEffortId } from "./store.js";

const DEFAULT_LIMIT = 10;
const DEFAULT_MAX_SESSIONS = 50;
const MAX_RECOVERY_ROUTES = 4;
const MAX_ROUTE_BLOCKS = 64;
const MAX_RECOVERY_TOTAL = 256;
// Health diagnostics (onHealth): fixed contract, fail-closed allowlists.
// `bytes` is the estimated size of the eligible history region, never a
// prompt; `limit` is the per-operation summary/recovery call budget.
const HEALTH_LIMIT = 16;
const MAX_HEALTH_BYTES = 1_000_000_000;
const MAX_HEALTH_CALLS = HEALTH_LIMIT;
const MAX_HEALTH_REJECTED = 8;
const HEALTH_REASON_CODES = new Set([
  "over-budget", "unplannable", "deadline", "no-safe-range",
  "recovery-failed", "pressure", "unchanged",
]);
const HEALTH_STAGES = new Set(["primary", "fallback", "hydrogen", "session"]);
const HEALTH_REJECTED_CODES = new Set([
  "single-only", "over-budget", "unplannable", "unsupported-effort",
  "provider-unavailable", "oversized-blocks", "non-shrinking",
  "empty-summary", "finish-error", "resolve-failed", "no-planner",
  "plan-failed", "timeout", "failed",
]);

function nonEmptyId(value) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 200 && !value.includes("\0")
    ? value.trim()
    : undefined;
}

function cleanModel(model) {
  if (typeof model === "string" && model) return model;
  if (model && typeof model === "object" && !Array.isArray(model)
    && typeof model.provider === "string" && typeof model.model === "string") {
    return { provider: model.provider, model: model.model, ...(isCompactionEffortId(model.effort) ? { effort: model.effort } : {}) };
  }
  return undefined;
}

function cleanRecoveryRoute(route) {
  if (route === null || route === undefined || typeof route !== "object" || Array.isArray(route)) return undefined;
  const provider = nonEmptyId(route.provider);
  const model = nonEmptyId(route.model);
  if (provider === undefined || model === undefined) return undefined;
  const effort = typeof route.effort === "string" && isCompactionEffortId(route.effort.trim()) ? route.effort.trim() : "default";
  const out = { provider, model, effort };
  if (Number.isSafeInteger(route.blocks) && route.blocks >= 0 && route.blocks <= MAX_ROUTE_BLOCKS) {
    out.blocks = route.blocks;
  }
  return out;
}

export function cleanRecovery(recovery) {
  if (recovery === null || recovery === undefined || typeof recovery !== "object" || Array.isArray(recovery)) return undefined;
  const rawRoutes = Array.isArray(recovery.routes) ? recovery.routes : [];
  const routes = [];
  for (const route of rawRoutes) {
    const cleaned = cleanRecoveryRoute(route);
    if (cleaned !== undefined) routes.push(cleaned);
    if (routes.length >= MAX_RECOVERY_ROUTES) break;
  }
  if (routes.length === 0) return undefined;
  const out = { routes };
  if (Number.isSafeInteger(recovery.blocks) && recovery.blocks >= 0 && recovery.blocks <= MAX_RECOVERY_TOTAL) {
    out.blocks = recovery.blocks;
  }
  if (Number.isSafeInteger(recovery.calls) && recovery.calls >= 0 && recovery.calls <= MAX_RECOVERY_TOTAL) {
    out.calls = recovery.calls;
  }
  return out;
}

function cleanHealthRejected(entry) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  if (!HEALTH_STAGES.has(entry.stage) || !HEALTH_REJECTED_CODES.has(entry.code)) return undefined;
  return { stage: entry.stage, code: entry.code };
}

/**
 * Allowlist one `onHealth` diagnostic. Returns `undefined` (drop the whole
 * notice) when nothing substantive survives: a malformed limit, byte count,
 * or call count is omitted per-field, invalid rejected entries one by one.
 */
export function cleanHealth(health) {
  if (health === null || typeof health !== "object" || Array.isArray(health)) return undefined;
  const out = {};
  if (Number.isSafeInteger(health.bytes) && health.bytes > 0 && health.bytes <= MAX_HEALTH_BYTES) {
    out.bytes = health.bytes;
  }
  if (health.limit === HEALTH_LIMIT) out.limit = HEALTH_LIMIT;
  if (Number.isSafeInteger(health.calls) && health.calls >= 0 && health.calls <= MAX_HEALTH_CALLS) {
    out.calls = health.calls;
  }
  if (Array.isArray(health.rejected)) {
    const rejected = [];
    for (const entry of health.rejected) {
      const cleaned = cleanHealthRejected(entry);
      if (cleaned !== undefined) rejected.push(cleaned);
      if (rejected.length >= MAX_HEALTH_REJECTED) break;
    }
    if (rejected.length > 0) out.rejected = rejected;
  }
  return out.bytes === undefined && out.calls === undefined && out.rejected === undefined ? undefined : out;
}

export function createNoticeBoard({ limit = DEFAULT_LIMIT, maxSessions = DEFAULT_MAX_SESSIONS } = {}) {
  const rows = new Map();
  return {
    push(sessionId, notice) {
      if (typeof sessionId !== "string" || !sessionId || !notice || typeof notice !== "object") return;
      const { outcome, reasonCode } = notice;
      const turn = Number.isSafeInteger(notice.turn) && notice.turn >= 0 ? { turn: notice.turn } : {};
      let entry;
      if (outcome === "health") {
        // Diagnostics fail closed: an unknown reason or an empty cleaned
        // health payload stores nothing (never an invented diagnosis).
        if (!HEALTH_REASON_CODES.has(reasonCode)) return;
        const health = cleanHealth(notice.health);
        if (health === undefined) return;
        entry = {
          at: new Date().toISOString(),
          outcome: "health",
          reasonCode,
          health,
          ...turn,
        };
      } else {
        const model = cleanModel(notice.model);
        const recovery = cleanRecovery(notice.recovery);
        entry = {
          at: new Date().toISOString(),
          outcome: typeof outcome === "string" ? outcome : "unknown",
          ...(typeof reasonCode === "string" ? { reasonCode } : {}),
          ...(model === undefined ? {} : { model }),
          ...(recovery === undefined ? {} : { recovery }),
          ...(Number.isInteger(notice.failedAttempts) && notice.failedAttempts >= 0 && notice.failedAttempts <= 2
            ? { failedAttempts: notice.failedAttempts } : {}),
          ...(typeof notice.sessionEqualsPrimary === "boolean" ? { sessionEqualsPrimary: notice.sessionEqualsPrimary } : {}),
          // Turn anchor: the client shows the line only on this turn's tail.
          ...turn,
        };
      }
      // Refresh recency so eviction below drops the stalest session.
      const list = rows.get(sessionId) ?? [];
      rows.delete(sessionId);
      list.push(entry);
      while (list.length > limit) list.shift();
      rows.set(sessionId, list);
      while (rows.size > maxSessions) {
        const oldest = rows.keys().next();
        if (oldest.done) break;
        rows.delete(oldest.value);
      }
    },
    forSession(sessionId) {
      return [...(rows.get(sessionId) ?? [])];
    },
    clear(sessionId) {
      if (sessionId === undefined) rows.clear();
      else rows.delete(sessionId);
    },
  };
}
