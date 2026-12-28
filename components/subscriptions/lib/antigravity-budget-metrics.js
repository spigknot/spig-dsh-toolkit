// Shared producer vocabulary; the journal owns persistence and its own allowlist.
import { randomBytes } from 'node:crypto';

/** Independent operation keys: never derived from the session, request, or prompt. */
export function createRequestCorrelation() {
	return randomBytes(6).toString('hex');
}

const fresh = () => ({ requestCorrelation: createRequestCorrelation(), retryAttempt: 0 });
// GenerateOptions has no turn/step id. The request-error listener and the next
// main adapter call share the turn signal. An overflow alone is NOT a retry.
const handoffs = new WeakMap();
const ttlMs = 10 * 60_000;

function take({ signal, sessionId, purpose }, phase) {
	if (!signal || purpose !== undefined) return;
	const note = handoffs.get(signal);
	if (!note || note.sessionId !== sessionId) return;
	note.clear();
	if (!signal.aborted && Date.now() < note.expires && note.phase === phase) return note.operation;
}

function put({ signal, sessionId, purpose }, phase, operation) {
	if (!signal || signal.aborted || sessionId == null || purpose !== undefined) return false;
	handoffs.get(signal)?.clear();
	const clear = () => {
		clearTimeout(timer);
		signal.removeEventListener('abort', clear);
		handoffs.delete(signal);
	};
	const timer = setTimeout(clear, ttlMs);
	timer.unref?.();
	signal.addEventListener('abort', clear, { once: true });
	handoffs.set(signal, { sessionId, phase, operation, expires: Date.now() + ttlMs, clear });
	return true;
}

export function beginBudgetOperation(options = {}) {
	return take(options, 'retry') ?? fresh();
}
export function noteBudgetOverflow(options, operation) {
	return put(options, 'overflow', operation);
}
export function takeBudgetOverflow(options) {
	return take(options, 'overflow') ?? fresh();
}
export function armBudgetRetry(options, operation) {
	return put(options, 'retry', { requestCorrelation: operation.requestCorrelation, retryAttempt: operation.retryAttempt + 1 });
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
	'fallback-unmeasurable', 'fallback-over-limit', 'fallback-retry', 'bridge-correction', 'auxiliary', 'route-disabled', 'budget-over-limit',
]);

export const noopBudget = () => {};

// ACP normalizes missing counts to zero for DSH. Track that distinction
// without mutating the public usage object or retaining it after consumption.
export const incompleteAgyUsage = new WeakSet();

// The panel counts successful physical prompts (not adapter turns or budget
// plans). Never pass through options, messages, usage objects or receipts.
export function recordAgyPrompt(sink, transport, options, bridge, promptBytes, started, usage, projection) {
	if (!sink || options.purpose !== undefined || options.signal?.aborted) return;
	try {
		const count = n => Number.isSafeInteger(n) && n >= 0;
		const sample = { provider: 'antigravity', transport, fast: Boolean(bridge?.fast), delegated: options.agySubagent === true,
			promptBytes, durationMs: Math.max(0, Math.round(performance.now() - started)),
			savedBytes: projection?.fastSavedBytes ?? 0, newSavedBytes: projection?.newSavedBytes ?? 0, optimizations: projection?.optimizations ?? 0, rereads: projection?.rereads ?? 0 };
		if (!incompleteAgyUsage.has(usage) && count(usage?.inputTokens) && count(usage.outputTokens)) {
			sample.inputTokens = usage.inputTokens;
			sample.outputTokens = usage.outputTokens;
			// Not reported is unknown, never zero.
			if (count(usage.cacheReadTokens)) sample.cacheReadTokens = usage.cacheReadTokens;
		}
		void Promise.resolve(sink(sample)).catch(() => {});
	} catch { /* Observability cannot fail the turn. */ }
}

// Observability must neither depend on the sink completing nor fail a turn.
export function emitAgyBudget(onBudget, { transport, stage, outcome, reasonCode, limitBytes, fullTextBytes, essentialBytes, policyBytes, pagedCandidateBytes,
	deliveredTextBytes, fastSavedBytes, trimmedCounts, archiveBytes = 0, archivesCreated = 0, incremental = false, retryAttempt = 0, startedAt, utf8Buckets = 'unknown', requestCorrelation }) {
	if (onBudget === noopBudget) return;
	const event = { event: 'agy-budget', transport, stage, outcome, reasonCode, limitBytes, utf8Buckets,
		archiveBytes, archivesCreated, incremental, retryAttempt, elapsedMs: Math.max(0, Date.now() - startedAt),
		...(Number.isSafeInteger(fastSavedBytes) && fastSavedBytes >= 0 ? { fastSavedBytes } : {}),
		...(fullTextBytes === undefined ? {} : { fullTextBytes }),
		...(essentialBytes === undefined ? {} : { essentialBytes }),
		...(policyBytes === undefined ? {} : { policyBytes }),
		...(pagedCandidateBytes === undefined ? {} : { pagedCandidateBytes }),
		...(deliveredTextBytes === undefined ? {} : { deliveredTextBytes }),
		...(trimmedCounts === undefined ? {} : { trimmedCounts }),
		...(requestCorrelation === undefined ? {} : { requestCorrelation }) };
	try { void Promise.resolve(onBudget(event)).catch(() => {}); } catch {}
}
