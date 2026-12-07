/**
 * Ephemeral per-session compaction notices for the client.
 *
 * Keeps only allowlisted outcome metadata (route and effort, reason, bounded
 * candidate count, session-match flag and timestamp). Never stores prompts, messages, stacks, or raw errors. Entries are
 * in-memory only: a host restart clears them, and the lifecycle journal never
 * receives the session id. Bounded per session (`limit`) and across sessions
 * (`maxSessions`, stalest evicted first).
 */
import { isCompactionEffortId } from "./store.js";

const DEFAULT_LIMIT = 10;
const DEFAULT_MAX_SESSIONS = 50;

function cleanModel(model) {
  if (typeof model === "string" && model) return model;
  if (model && typeof model === "object" && !Array.isArray(model)
    && typeof model.provider === "string" && typeof model.model === "string") {
    return { provider: model.provider, model: model.model, ...(isCompactionEffortId(model.effort) ? { effort: model.effort } : {}) };
  }
  return undefined;
}

export function createNoticeBoard({ limit = DEFAULT_LIMIT, maxSessions = DEFAULT_MAX_SESSIONS } = {}) {
  const rows = new Map();
  return {
    push(sessionId, notice) {
      if (typeof sessionId !== "string" || !sessionId || !notice || typeof notice !== "object") return;
      const { outcome, reasonCode } = notice;
      const model = cleanModel(notice.model);
      const entry = {
        at: new Date().toISOString(),
        outcome: typeof outcome === "string" ? outcome : "unknown",
        ...(typeof reasonCode === "string" ? { reasonCode } : {}),
        ...(model === undefined ? {} : { model }),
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
