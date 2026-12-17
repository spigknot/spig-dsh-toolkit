/**
 * Allowlisted sanitizer for `compaction-outcome` journal events.
 *
 * Only `outcome` (fixed enum) and `reasonCode` (fixed enum of the codes the
 * routing actually emits) are journaled. Everything else a caller might
 * attach — `model`, `sessionId`, `component`, `mountId`, errors, prompts,
 * paths, stacks — is discarded even if the caller changed, so the always-on
 * lifecycle log can never carry session-bound, prompt-shaped, or
 * spoofable-owner data. Unknown codes are omitted, never passed through.
 */

const OUTCOMES = new Set(["primary", "fallback", "session", "unknown"]);

// Every reasonCode installCompactionRouting can queue. Anything else
// (including a future routing code this sanitizer does not know yet)
// is omitted until explicitly allowlisted here.
const REASON_CODES = new Set([
  "ok",
  "no-route",
  "scope-mismatch",
  "session-agy-opt-out",
  "switch-budget",
  "all-skipped",
  "fallback-failed",
]);

export function safeCompactionOutcomeEvent(record) {
  if (!record || typeof record !== "object" || record.event !== "compaction-outcome") return undefined;
  const outcome = typeof record.outcome === "string" && OUTCOMES.has(record.outcome) ? record.outcome : "unknown";
  const event = { event: "compaction-outcome", outcome };
  if (typeof record.reasonCode === "string" && REASON_CODES.has(record.reasonCode)) {
    event.reasonCode = record.reasonCode;
  }
  return event;
}
