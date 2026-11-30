// Shared producer vocabulary; the journal owns persistence and its own allowlist.
import { createHmac, randomBytes } from 'node:crypto';

const processSalt = randomBytes(16);

/** Ephemeral per-process correlation id: HMAC of the session id, never the raw id. */
export function createRequestCorrelation(sessionId) {
	if (typeof sessionId !== 'string' || sessionId.length === 0) return randomBytes(6).toString('hex');
	return createHmac('sha256', processSalt).update(sessionId).digest('hex').slice(0, 12);
}

export const AGY_BUDGET_STAGES = Object.freeze([
	'context-delivery', 'cli-prompt', 'cli-recovery', 'routing', 'session/load', 'session/new', 'session/prompt',
	'initialize', 'session-setup', 'binding-store',
]);
export const AGY_BUDGET_OUTCOMES = Object.freeze(['normal', 'adapted', 'rejected', 'retry', 'fallback', 'bypass']);
export const AGY_BUDGET_REASON_CODES = Object.freeze([
	'fits', 'archive-created', 'history-trimmed', 'archive-unavailable', 'archive-byte-limit', 'archive-file-quota', 'archive-cap',
	'essential-over-limit', 'paging-reference-over-limit', 'compaction-input-over-limit', 'compaction-required', 'compaction-quota', 'compaction-failed', 'compaction-complete',
	'active-trajectory-over-limit', 'guard-disabled', 'acp-reload-rejected', 'acp-transport', 'acp-timeout', 'acp-unavailable',
	'fallback-unmeasurable', 'fallback-over-limit', 'fallback-retry', 'auxiliary', 'route-disabled', 'budget-over-limit',
]);

export const noopBudget = () => {};

// Observability must neither depend on the sink completing nor fail a turn.
export function emitAgyBudget(onBudget, { transport, stage, outcome, reasonCode, limitBytes, fullTextBytes, essentialBytes, policyBytes, pagedCandidateBytes,
	deliveredTextBytes, trimmedCounts, archiveBytes = 0, archivesCreated = 0, incremental = false, retryAttempt = 0, startedAt, utf8Buckets = 'unknown', requestCorrelation }) {
	if (onBudget === noopBudget) return;
	const event = { event: 'agy-budget', transport, stage, outcome, reasonCode, limitBytes, utf8Buckets,
		archiveBytes, archivesCreated, incremental, retryAttempt, elapsedMs: Math.max(0, Date.now() - startedAt),
		...(fullTextBytes === undefined ? {} : { fullTextBytes }),
		...(essentialBytes === undefined ? {} : { essentialBytes }),
		...(policyBytes === undefined ? {} : { policyBytes }),
		...(pagedCandidateBytes === undefined ? {} : { pagedCandidateBytes }),
		...(deliveredTextBytes === undefined ? {} : { deliveredTextBytes }),
		...(trimmedCounts === undefined ? {} : { trimmedCounts }),
		...(requestCorrelation === undefined ? {} : { requestCorrelation }) };
	try { void Promise.resolve(onBudget(event)).catch(() => {}); } catch {}
}
