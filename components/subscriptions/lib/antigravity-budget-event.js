import { AGY_BUDGET_REASON_CODES, AGY_BUDGET_STAGES, AGY_BUDGET_OUTCOMES } from './antigravity-budget-metrics.js';

const numberFields = ['fastSavedBytes', 'limitBytes', 'fullTextBytes', 'essentialBytes', 'policyBytes', 'pagedCandidateBytes', 'deliveredTextBytes', 'archiveBytes', 'archivesCreated', 'retryAttempt', 'elapsedMs'];
const bucketFields = ['system', 'bridge', 'user', 'assistantText', 'callRecords', 'toolResults', 'injected', 'framing'];
const countFields = ['turns', 'items', 'toolResults'];
const nonnegative = (value) => Number.isSafeInteger(value) && value >= 0;

function pickNumbers(input, keys, unknown = false) {
	const result = {};
	for (const key of keys) {
		const value = input?.[key];
		if (nonnegative(value) || (unknown && value === 'unknown')) result[key] = value;
	}
	return result;
}

/** Shared write/read boundary: no free-form strings or opaque payloads. */
export function safeBudgetEvent(record) {
	if (record?.event !== 'agy-budget' || !['acp', 'stream-json'].includes(record.transport)
		|| !AGY_BUDGET_STAGES.includes(record.stage) || !AGY_BUDGET_OUTCOMES.includes(record.outcome)
		|| !AGY_BUDGET_REASON_CODES.includes(record.reasonCode)) return undefined;
	const safe = {
		event: 'agy-budget', transport: record.transport, stage: record.stage, outcome: record.outcome, reasonCode: record.reasonCode,
		...pickNumbers(record, numberFields, true),
		utf8Buckets: record.utf8Buckets && typeof record.utf8Buckets === 'object'
			? pickNumbers(record.utf8Buckets, bucketFields, true) : 'unknown',
		...(record.trimmedCounts && typeof record.trimmedCounts === 'object' ? { trimmedCounts: pickNumbers(record.trimmedCounts, countFields) } : {}),
		...(typeof record.incremental === 'boolean' ? { incremental: record.incremental } : {}),
	};
	if (typeof record.requestCorrelation === 'string' && /^[a-f\d]{12}$/u.test(record.requestCorrelation)) {
		safe.requestCorrelation = record.requestCorrelation;
	}
	return safe;
}
