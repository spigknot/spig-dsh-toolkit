/**
 * User-chosen model for context compaction.
 *
 * DSH summarizes history with the conversation's own model unless the
 * compaction plugin is configured otherwise. That spends the most expensive
 * quota on the most mechanical task, and on the Antigravity CLI route it also
 * forces the history to be summarized in ≤180 kB slices. This lets the user
 * pick any registered provider/model (e.g. DeepSeek) for that job.
 *
 * Mechanism: an `llm/stream` listener re-routes only calls whose `purpose` is
 * `'compaction'` — the summarization call DSH's compaction issues — to the
 * chosen route. Conversation requests are never touched, and the re-routed call
 * goes through the full LLM runtime (projection, retries, other listeners).
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { isSwitchSummaryMessages, markSwitchSummaryMessages, switchSummaryHint } from '../../../components/subscriptions/lib/compaction-switch-wire.js';

export const COMPACTION_SCOPES = ['all', 'antigravity'];

/**
 * Reasoning effort for the summary call. `'default'` leaves the choice to the
 * model (its configured default, or the provider's own); the rest are the
 * effort ids DSH routes use. The conversation's own effort is never inherited:
 * it belongs to a different model.
 */
export const COMPACTION_EFFORTS = ['default', 'off', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Bytes per token assumed when turning a context window into a byte budget (conservative). */
const BYTES_PER_TOKEN = 2.5;
/** Share of the summarizer's window one summarization prompt may take. */
const WINDOW_SHARE = 0.6;
/** Upper bound for one summarization prompt, whatever the window. */
const MAX_CHUNK_BYTES = 4_000_000;

function validate(value) {
	if (value === null || value === undefined) return undefined;
	if (typeof value !== 'object' || Array.isArray(value)) throw new Error('compaction model must be an object');
	const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
	const model = typeof value.model === 'string' ? value.model.trim() : '';
	const scope = value.scope ?? 'all';
	const effort = value.effort ?? 'default';
	if (provider.length === 0) throw new Error('compaction model needs a provider');
	if (model.length === 0) throw new Error('compaction model needs a model id');
	if (!COMPACTION_SCOPES.includes(scope)) throw new Error(`compaction scope must be one of ${COMPACTION_SCOPES.join(', ')}`);
	if (!COMPACTION_EFFORTS.includes(effort)) throw new Error(`compaction effort must be one of ${COMPACTION_EFFORTS.join(', ')}`);
	return { provider, model, scope, effort };
}

/** The persisted choice; absent means DSH's default (the conversation's own model). */
export class CompactionModelStore {
	current;
	writes = Promise.resolve();

	constructor(path) {
		this.path = path;
		try {
			this.current = validate(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')));
		} catch (error) {
			if (error?.code !== 'ENOENT') this.current = undefined;
		}
	}

	get() {
		return this.current === undefined ? undefined : { ...this.current };
	}

	/** Save a choice, or `null` to go back to the conversation's own model. */
	set(value) {
		let next;
		try {
			next = validate(value);
		} catch (error) {
			return Promise.reject(error);
		}
		const run = this.writes.then(async () => {
			await mkdir(dirname(this.path), { recursive: true });
			const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
			try {
				// JSON null marks an explicit reset, distinct from a never-migrated file.
				await writeFile(temporary, JSON.stringify(next ?? null, null, 2), { mode: 0o600 });
				await rename(temporary, this.path);
			} finally {
				await rm(temporary, { force: true });
			}
			this.current = next;
		});
		this.writes = run.catch(() => undefined);
		return run;
	}
}

/** Size only the stock DSH summary envelope: optional system head, selected span,
 * then an anonymous instruction. Unknown envelopes or tiny spans keep DSH's cap.
 * This is a generation target, not the convergence check: DSH still prices the
 * actual framed checkpoint, including for adapters that ignore maxTokens.
 */
function withSummaryBudget(options, meter) {
	const messages = options.messages;
	if (!meter || !Array.isArray(messages)) return options;
	const tail = messages.at(-1);
	const block = tail?.content?.[0];
	if (tail?.role !== 'user' || tail.source || tail.content?.length !== 1 || block?.type !== 'text'
		|| !block.text.startsWith('You are now acting as a compaction engine for this AI coding assistant.')) return options;
	let span = 0;
	for (const message of messages.slice(messages[0]?.role === 'system' ? 1 : 0, -1)) {
		// Image pricing is route-dependent; the fixed estimate is not the span price.
		if (!Array.isArray(message.content) || message.content.some(item => item.type === 'image')) return options;
		span += meter.estimateMessage(message);
	}
	// Leave room for checkpoint framing and tokenizer differences. Don't force a
	// tiny output cap on the structured checkpoint (DSH rejects truncated output).
	const cap = Math.floor((span - 128) / 2);
	if (!Number.isSafeInteger(cap) || cap < 512) return options;
	if (options.provider === 'antigravity') {
		// Only the CLI knows the final byte cost after runtime projection and framing.
		return { ...options, maxTokens: Math.min(cap, options.maxTokens ?? cap), messages: markSwitchSummaryMessages(messages) };
	}
	if (cap >= (options.maxTokens ?? Infinity)) return options;
	const note = switchSummaryHint(cap);
	return { ...options, maxTokens: cap, messages: [...messages.slice(0, -1), { ...tail, content: [{ ...block, text: block.text + note }] }] };
}

/** Whether a compaction call from `provider` should go to `target`. */
function routes(target, options) {
	if (target === undefined || options?.purpose !== 'compaction') return false;
	if (target.scope === 'antigravity' && options.provider !== 'antigravity') return false;
	const desiredEffort = target.effort === undefined || target.effort === 'default' ? undefined : target.effort;
	// The re-routed call passes through this listener again: let it through.
	return !(options.provider === target.provider
		&& options.model === target.model
		&& options.reasoningEffort === desiredEffort);
}

/**
 * Re-route compaction calls to the stored choice.
 * @returns the listener disposer.
 */
export function installCompactionRouting(ctx, { store, onWarn = () => {} }) {
	// rc.5 exposes no trigger on the summary stream. Observe the step's frozen route
	// and the native switch window: after step/start, before header admission. This
	// deliberately excludes pre-step pressure, idle manual compaction and CLI recovery.
	const pending = new WeakMap();
	const active = new WeakMap();
	const inFlightRerouted = new WeakSet();
	const offStep = ctx.on('agent/pre-step', async ({ agent, modelSelection, signal, turn, step }, next) => {
		const session = agent.session;
		const prior = pending.get(session);
		if (prior) { active.delete(prior.signal); pending.delete(session); }
		const decision = await next();
		const previous = session.requestHeader()?.config;
		if (decision.kind === 'enter' && !signal.aborted && previous && modelSelection?.provider && modelSelection.model
			&& (previous.provider !== modelSelection.provider || previous.model !== modelSelection.model)) {
			pending.set(session, { signal, turn, step, sessionId: session.id, admitted: false });
		}
		return decision;
	});
	const offEvents = ctx.on('session/event', (session, { type, data }) => {
		const state = pending.get(session);
		if (!state) return;
		if (type === 'step/start' && data.turn === state.turn && data.step === state.step) state.admitted = true;
		if (type === 'compaction/start' && data.turn === state.turn && state.admitted) active.set(state.signal, state);
		if (type === 'compaction/end') active.delete(state.signal);
		if (type === 'request/header' || type === 'step/end' || type === 'turn/end') {
			active.delete(state.signal);
			pending.delete(session);
		}
	});
	const offStream = ctx.on('llm/stream', function (options, next) {
		if (options.purpose !== 'compaction') return next();
		const target = store.get();
		if ((Array.isArray(options.messages) && inFlightRerouted.has(options.messages)) || !routes(target, options)) {
			const state = active.get(options.signal);
			if (!state || state.sessionId !== options.sessionId || options.signal.aborted || isSwitchSummaryMessages(options.messages)) return next();
			const budgeted = withSummaryBudget(options, ctx.get?.('tokenMeter'));
			// next() cannot take replacement options. For the nested stream the cap
			// is already bounded (or its final CLI instruction is already marked).
			return budgeted === options ? next() : this.stream(budgeted);
		}
		const runtime = this;
		return (async function* () {
			let maxTokens = options.maxTokens;
			const chosen = target.effort === undefined || target.effort === 'default' ? undefined : target.effort;
			// Whether the chosen effort is unusable for this model; unknown (`undefined`)
			// means the model could not be inspected, so the effort is left as chosen.
			let supported;
			try {
				const info = await runtime.resolveModelInfo(target.provider, target.model, options.signal);
				// The compaction cap is sized for the conversation model; never ask the
				// chosen model for more than it declares.
				if (typeof info?.defaultMaxTokens === 'number' && (maxTokens === undefined || maxTokens > info.defaultMaxTokens)) maxTokens = info.defaultMaxTokens;
				if (chosen !== undefined) {
					const declared = (info?.reasoning?.efforts ?? []).map((entry) => entry.id);
					supported = info?.reasoning !== undefined && declared.includes(chosen);
				}
			} catch (error) {
				onWarn(`compaction model ${target.provider}/${target.model} could not be resolved: ${error instanceof Error ? error.message : String(error)}`);
			}
			// The conversation's reasoning effort belongs to its own model; the
			// summary uses the chosen one, or none at all ("default").
			const { reasoningEffort: _effort, ...rest } = options;
			let effort = chosen;
			if (chosen !== undefined && supported === false) {
				// DSH rejects an effort the model does not declare, which would fail the
				// whole compaction: fall back to the model's own default instead.
				onWarn(`compaction model ${target.provider}/${target.model} does not declare reasoning effort "${chosen}"; the summary uses its default`);
				effort = undefined;
			}
			const track = Array.isArray(rest.messages);
			if (track) inFlightRerouted.add(rest.messages);
			try {
				yield* runtime.stream({
					...rest,
					provider: target.provider,
					model: target.model,
					...(effort === undefined ? {} : { reasoningEffort: effort }),
					...(maxTokens === undefined ? {} : { maxTokens })
				});
			} finally {
				if (track) inFlightRerouted.delete(rest.messages);
			}
		})();
	});
	return () => { offStream(); offEvents(); offStep(); };
}

/**
 * Byte budget for one summarization prompt when the chosen summarizer is not
 * the Antigravity CLI, derived from its context window. `undefined` keeps the
 * CLI ceiling (no choice, a CLI summarizer, or an unknown window).
 */
export async function summaryChunkBudget({ store, llm, signal }) {
	const target = store.get();
	if (target === undefined || target.provider === 'antigravity') return undefined;
	let window;
	try {
		window = (await llm.resolveModelInfo(target.provider, target.model, signal))?.context?.contextWindow;
	} catch {
		return undefined;
	}
	if (typeof window !== 'number' || !(window > 0)) return undefined;
	return Math.min(Math.floor(window * BYTES_PER_TOKEN * WINDOW_SHARE), MAX_CHUNK_BYTES);
}
