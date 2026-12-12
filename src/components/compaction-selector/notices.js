/**
 * Ephemeral per-session compaction notices for the client.
 *
 * Keeps only allowlisted outcome metadata (route and effort, reason, bounded
 * candidate count, session-match flag, turn anchor, timestamp, and the
 * nested recovery detail `{ routes, blocks, calls }`). Never stores prompts,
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

export function createNoticeBoard({ limit = DEFAULT_LIMIT, maxSessions = DEFAULT_MAX_SESSIONS } = {}) {
  const rows = new Map();
  return {
    push(sessionId, notice) {
      if (typeof sessionId !== "string" || !sessionId || !notice || typeof notice !== "object") return;
      const { outcome, reasonCode } = notice;
      const model = cleanModel(notice.model);
      const recovery = cleanRecovery(notice.recovery);
      const entry = {
        at: new Date().toISOString(),
        outcome: typeof outcome === "string" ? outcome : "unknown",
        ...(typeof reasonCode === "string" ? { reasonCode } : {}),
        ...(model === undefined ? {} : { model }),
        ...(recovery === undefined ? {} : { recovery }),
        ...(Number.isInteger(notice.failedAttempts) && notice.failedAttempts >= 0 && notice.failedAttempts <= 2
          ? { failedAttempts: notice.failedAttempts } : {}),
        ...(typeof notice.sessionEqualsPrimary === "boolean" ? { sessionEqualsPrimary: notice.sessionEqualsPrimary } : {}),
        // Turn anchor: the client shows the line only on this turn's tail.
        ...(Number.isSafeInteger(notice.turn) && notice.turn >= 0 ? { turn: notice.turn } : {}),
      };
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
