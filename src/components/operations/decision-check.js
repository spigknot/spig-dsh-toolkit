/**
 * What the optional checks answered by a decision model have in common: an own
 * switch, off by default, the counters shown in the settings page and one
 * question to the provider set up in Subscriptions, with a short time limit.
 */
import { replaceFile } from './lock.js';
import { readJson, refused, SeriesError } from './series.js';

/** Provided by Subscriptions when it is on. Looked up at each use, never injected. */
const DECISION_SERVICE = 'spigDecisionV1';
const VERSION = 1;
/** An agent waits this long at most. */
const TIMEOUT_MS = 3000;
const STATUS_TIMEOUT_MS = 1000;

/** Rejects after `ms`, for a service that may never answer. */
async function within(work, ms) {
	let timer;
	const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The decision provider did not answer in time.')), ms); });
	try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

function loadPreference(filePath) {
	try {
		const doc = readJson(filePath);
		if (doc?.version === VERSION && typeof doc.enabled === 'boolean') return { enabled: doc.enabled, problem: null };
		if (Number.isSafeInteger(doc?.version) && doc.version > VERSION) return { enabled: false, problem: 'newer' };
	} catch (error) {
		if (error?.code === 'ENOENT') return { enabled: false, problem: null };
		if (refused(error)) return { enabled: false, problem: 'unavailable' };
	}
	return { enabled: false, problem: 'invalid' };
}

export class DecisionCheck {
	#preference;
	#timeoutMs;
	/** Texts with claims since DSH started, so silence can be told from "not checked". */
	#counts = { checked: 0, flagged: 0, unanswered: 0 };

	constructor(ctx, filePath, { timeoutMs = TIMEOUT_MS } = {}) {
		this.ctx = ctx;
		this.filePath = filePath;
		this.#timeoutMs = timeoutMs;
		this.#preference = loadPreference(filePath);
	}

	get enabled() { return this.#preference.enabled; }

	/** For a check that keeps something only while it is on. */
	onSwitch() {}

	/** The answers of the provider. Throws when nobody answers in time. */
	async decide(request, { signal, createdAt }) {
		let answers;
		try {
			const service = this.ctx.get(DECISION_SERVICE);
			if (!service?.live) throw new Error('Subscriptions is off, so no decision provider can answer.');
			({ answers } = await within(service.decide(request, { signal, createdAt, timeoutMs: this.#timeoutMs }), this.#timeoutMs));
		} catch (error) {
			if (!signal?.aborted) this.#counts.unanswered += 1;
			throw error;
		}
		this.#counts.checked += 1;
		return answers;
	}

	/** The findings `judge` draws from the answers, or none when nobody answers in time. */
	async ask(request, scope, judge) {
		let answers;
		try { answers = await this.decide(request, scope); } catch { return []; }
		const findings = judge(answers);
		if (findings.length > 0) this.#counts.flagged += 1;
		return findings;
	}

	async status() {
		const saved = loadPreference(this.filePath);
		// A refused read says nothing about the choice, so the current one stays.
		if (saved.problem === 'unavailable') this.#preference = { ...this.#preference, problem: saved.problem };
		else this.#apply(saved);
		let first;
		try { first = await within(this.ctx.get(DECISION_SERVICE)?.first?.(), STATUS_TIMEOUT_MS); } catch { /* same as none */ }
		return { ...this.#preference, ...this.#counts, provider: first?.provider ?? null, model: first?.model ?? null };
	}

	#apply(preference) {
		const before = this.enabled;
		this.#preference = preference;
		if (before !== preference.enabled) this.onSwitch(preference.enabled);
	}

	async setEnabled(enabled) {
		try {
			await replaceFile(this.filePath, () => {
				const { problem } = loadPreference(this.filePath);
				if (problem === 'newer' || problem === 'unavailable') throw new SeriesError('operations/read-only', 'This setting cannot be changed by this version.');
				return JSON.stringify({ version: VERSION, enabled });
			});
		} catch (error) {
			if (error instanceof SeriesError) throw error;
			throw new SeriesError('operations/unavailable', 'The setting could not be saved.');
		}
		this.#apply({ enabled, problem: null });
	}
}
