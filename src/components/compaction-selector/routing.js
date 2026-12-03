import { isSwitchSummaryMessages, markSwitchSummaryMessages, switchSummaryHint } from '../../../components/subscriptions/lib/compaction-switch-wire.js';
import { AGY_PROMPT_OVERHEAD_BYTES, MAX_AGY_PROMPT_BYTES, estimateMessageBytes } from '../../../components/subscriptions/lib/antigravity-cli-local.js';
import { COMPACTION_EFFORTS } from './store.js';

/** Per-candidate resolve deadline: hanging discovery never stalls the turn. */
export const RESOLVE_TIMEOUT_MS = 8000;
/** Per-candidate summary stream deadline: a stuck summarizer falls through. */
export const STREAM_TIMEOUT_MS = 120_000;
/** Bound for one buffered summary attempt, counting every chunk byte. */
export const MAX_ATTEMPT_BYTES = 4_000_000;
/** Conservative last-resort budget for an Antigravity summarizer: CLI ceiling minus route framing. */
export const AGY_RESERVE_BUDGET_BYTES = MAX_AGY_PROMPT_BYTES - AGY_PROMPT_OVERHEAD_BYTES;

/** Size only the stock DSH summary envelope (ported from general-configs/compaction-model.js).
 * Applied to every routed candidate so a switch summary keeps its span budget
 * without regressing dense checkpoints (the 900-fact same-model gate). */
function withSummaryBudget(options, meter) {
	const messages = options.messages;
	if (!meter || !Array.isArray(messages)) return options;
	const tail = messages.at(-1);
	const block = tail?.content?.[0];
	if (tail?.role !== 'user' || tail.source || tail.content?.length !== 1 || block?.type !== 'text'
		|| !block.text.startsWith('You are now acting as a compaction engine for this AI coding assistant.')) return options;
	let span = 0;
	for (const message of messages.slice(messages[0]?.role === 'system' ? 1 : 0, -1)) {
		if (!Array.isArray(message.content) || message.content.some(item => item.type === 'image')) return options;
		span += meter.estimateMessage(message);
	}
	const cap = Math.floor((span - 128) / 2);
	if (!Number.isSafeInteger(cap) || cap < 512) return options;
	if (options.provider === 'antigravity') {
		return { ...options, maxTokens: Math.min(cap, options.maxTokens ?? cap), messages: markSwitchSummaryMessages(messages) };
	}
	if (cap >= (options.maxTokens ?? Infinity)) return options;
	const note = switchSummaryHint(cap);
	return { ...options, maxTokens: cap, messages: [...messages.slice(0, -1), { ...tail, content: [{ ...block, text: block.text + note }] }] };
}

/** Token span of the selected summary region; undefined when unmeasurable. */
function spanTokensOf(messages, meter) {
	if (!meter || !Array.isArray(messages)) return undefined;
	try {
		let span = 0;
		for (const message of messages.slice(messages[0]?.role === 'system' ? 1 : 0, -1)) {
			if (!Array.isArray(message.content) || message.content.some(item => item.type === 'image')) return undefined;
			span += meter.estimateMessage(message);
		}
		return Number.isSafeInteger(span) && span > 0 ? span : undefined;
	} catch {
		return undefined;
	}
}

/** Faithful output pricing mirroring DSH rc.5: the framed checkpoint is priced
 * with the same meter that priced the span, never with bytes/4. Without a
 * meter there is no faithful comparison, so the check is skipped and the DSH
 * shrink guard stays the final authority. */
function outputTokensOf(text, meter) {
	if (!meter || typeof text !== 'string' || text.length === 0) return undefined;
	try {
		const priced = meter.estimateMessage({ role: 'user', content: [{ type: 'text', text }] });
		return Number.isSafeInteger(priced) && priced > 0 ? priced : undefined;
	} catch {
		return undefined;
	}
}

function isRoute(value) {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		typeof value.provider === 'string' &&
		value.provider.trim().length > 0 &&
		typeof value.model === 'string' &&
		value.model.trim().length > 0
	);
}

function normalizeRoute(value) {
	if (value === null || value === undefined) return undefined;
	if (!isRoute(value)) throw new Error('compaction route needs {provider, model}');
	const effort = value.effort ?? 'default';
	if (!COMPACTION_EFFORTS.includes(effort)) throw new Error(`compaction effort must be one of ${COMPACTION_EFFORTS.join(', ')}`);
	return { provider: value.provider.trim(), model: value.model.trim(), effort };
}

function normalizeConfig(raw) {
	if (raw === null || raw === undefined) return undefined;
	if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('compaction selector must be an object');
	const primary = normalizeRoute(raw.primary);
	if (primary === undefined) throw new Error('compaction selector needs primary {provider, model}');
	const fallback = raw.fallback === undefined || raw.fallback === null ? undefined : normalizeRoute(raw.fallback);
	const scope = raw.scope ?? 'all';
	if (scope !== 'all' && scope !== 'antigravity') throw new Error("compaction scope must be 'all' or 'antigravity'");
	const useAntigravity = raw.useAntigravity ?? false;
	return { primary, fallback, scope, useAntigravity: useAntigravity === true };
}

function readsConfig(store) {
	try {
		return normalizeConfig(store?.get?.());
	} catch {
		return undefined;
	}
}

function shouldRouteTo(route, options) {
	if (route === undefined || options?.purpose !== 'compaction') return false;
	if (typeof options.provider !== 'string') return false;
	return !(options.provider === route.provider && options.model === route.model);
}

function scopeAllows(config, options) {
	if (config.scope === 'antigravity' && options?.provider !== 'antigravity') return false;
	return true;
}

/** `useAntigravity` is an opt-out for Antigravity *sessions*, not a block on the
 * summarizer route: an agy conversation keeps the CLI ceiling unless opted in. */
function sessionAllows(config, options) {
	if (options?.provider === 'antigravity' && config.useAntigravity !== true) return false;
	return true;
}

function abortError(userSignal) {
	const reason = userSignal?.reason ?? new Error('aborted');
	return reason instanceof Error ? reason : new Error(String(reason ?? 'aborted'));
}

function linkedController(userSignal, ms) {
	const linked = new AbortController();
	const timer = setTimeout(() => {
		try { linked.abort(new Error('timeout')); } catch { /* never throws */ }
	}, ms);
	const onUserAbort = () => {
		clearTimeout(timer);
		try { linked.abort(userSignal?.reason); } catch { /* never throws */ }
	};
	if (userSignal?.aborted) {
		clearTimeout(timer);
		try { linked.abort(userSignal.reason); } catch { /* never throws */ }
	} else {
		userSignal?.addEventListener?.('abort', onUserAbort, { once: true });
	}
	return {
		signal: linked.signal,
		dispose: () => {
			clearTimeout(timer);
			userSignal?.removeEventListener?.('abort', onUserAbort);
		}
	};
}

/** Await a promise while honoring abort: a provider that ignores the signal can
 * neither hang the turn nor leak an unhandled rejection. */
async function awaitWithAbort(promise, abortSignal, userSignal) {
	if (userSignal?.aborted) throw { code: 'user-abort' };
	if (!abortSignal) return promise;
	if (abortSignal.aborted) {
		if (userSignal?.aborted) throw { code: 'user-abort' };
		throw { code: 'timeout' };
	}
	let onAbort;
	const guard = new Promise((_, reject) => {
		onAbort = () => {
			if (userSignal?.aborted) reject({ code: 'user-abort' });
			else reject({ code: 'timeout' });
		};
		abortSignal.addEventListener('abort', onAbort, { once: true });
	});
	const tracked = Promise.resolve(promise).then(
		(value) => ({ settled: 'value', value }),
		(error) => ({ settled: 'error', error })
	);
	tracked.then(() => {}, () => {});
	try {
		const raced = await Promise.race([tracked, guard.then(() => ({ settled: 'abort' }))]);
		if (raced?.settled === 'abort') {
			if (userSignal?.aborted) throw { code: 'user-abort' };
			throw { code: 'timeout' };
		}
		if (raced.settled === 'error') throw raced.error;
		return raced.value;
	} finally {
		abortSignal.removeEventListener('abort', onAbort);
	}
}

function chunkBytes(chunk) {
	try {
		return Buffer.byteLength(JSON.stringify(chunk) ?? '', 'utf8');
	} catch {
		return 512;
	}
}

function failureError(failure) {
	const error = new Error(`compaction summary attempt failed (${typeof failure?.code === 'string' ? failure.code : 'unknown'})`);
	if (typeof failure?.code === 'string') error.code = failure.code;
	if (failure?.cause !== undefined) error.cause = failure.cause;
	return error;
}

/**
 * Re-route only `purpose:'compaction'` to primary (fallback on any primary
 * failure). `onOutcome` fires exactly once per checkpoint the DSH confirms
 * via `compaction/summary` (or a successful `compaction/end`) — never on a
 * bare stream drain, partial replay, timeout, or user abort. The last resort
 * (the session's own summary) propagates its native error so the DSH
 * preserves history and stops with the native failure.
 */
export function installCompactionRouting(ctx, { store, onWarn = () => {}, onOutcome = () => {} } = {}) {
	const pendingSwitch = new WeakMap();
	const activeSwitch = new WeakMap();
	/** sessionId -> queue of confirmed-pending outcomes (bounded; leaks closed by cap). */
	const confirmQueue = new Map();
	const MAX_QUEUE = 10;
	/** Re-entrant routed calls (same object or linked signal, or in-flight key)
	 * pass through untouched: no second budget, no second pending. */
	const forwardedOptions = new WeakSet();
	const forwardedSignals = new WeakSet();
	const inflightKeys = new Set();
	const inflightKeyOf = (sessionId, provider, model) => `${sessionId ?? ''}|${provider ?? ''}|${model ?? ''}`;

	const queuePending = (entry) => {
		if (typeof entry?.sessionId !== 'string' || !entry.sessionId) return;
		const list = confirmQueue.get(entry.sessionId) ?? [];
		list.push(entry);
		while (list.length > MAX_QUEUE) list.shift();
		confirmQueue.set(entry.sessionId, list);
	};
	const confirmOldest = (sessionId) => {
		const list = confirmQueue.get(sessionId);
		if (!list || list.length === 0) return;
		const entry = list.shift();
		if (list.length === 0) confirmQueue.delete(sessionId);
		try {
			onOutcome({ sessionId: entry.sessionId, outcome: entry.outcome, reasonCode: entry.reasonCode, model: entry.model, failedAttempts: entry.failedAttempts ?? 0, sessionEqualsPrimary: entry.sessionEqualsPrimary ?? false });
		} catch { /* host must never break on a notice */ }
	};
	const dropPending = (sessionId) => {
		confirmQueue.delete(sessionId);
	};

	const offStep = ctx.on('agent/pre-step', async ({ agent, modelSelection, signal, turn, step }, next) => {
		const session = agent?.session;
		if (session) {
			const prior = pendingSwitch.get(session);
			if (prior) { activeSwitch.delete(prior.signal); pendingSwitch.delete(session); }
		}
		const decision = await next();
		const previous = agent?.session?.requestHeader?.()?.config;
		if (decision?.kind === 'enter' && !signal?.aborted && previous && modelSelection?.provider && modelSelection.model
			&& (previous.provider !== modelSelection.provider || previous.model !== modelSelection.model)) {
			if (session) pendingSwitch.set(session, { signal, turn, step, sessionId: session.id, admitted: false });
		}
		return decision;
	});
	const offEvents = ctx.on('session/event', (session, { type, data } = {}) => {
		const state = pendingSwitch.get(session);
		if (state) {
			if (type === 'step/start' && data?.turn === state.turn && data?.step === state.step) state.admitted = true;
			if (type === 'compaction/start' && data?.turn === state.turn && state.admitted) activeSwitch.set(state.signal, state);
			if (type === 'compaction/end') activeSwitch.delete(state.signal);
			if (type === 'request/header' || type === 'step/end' || type === 'turn/end') {
				activeSwitch.delete(state.signal);
				pendingSwitch.delete(session);
			}
		}
		const sid = session?.id;
		if (typeof sid !== 'string' || !sid) return;
		if (type === 'compaction/summary') {
			confirmOldest(sid);
		} else if (type === 'compaction/end') {
			if (data?.error !== undefined && data?.error !== null) dropPending(sid);
			else if (data !== undefined) confirmOldest(sid);
		}
	});

	const meterOf = () => ctx.get?.('tokenMeter');

	/** Collect one summary attempt with a bound on every chunk byte; a stuck or
	 * abort-ignoring provider is raced out and its iterator is returned. */
	async function collectAttempt(runtime, callOptions, userSignal, span) {
		const attempt = linkedController(userSignal, STREAM_TIMEOUT_MS);
		const chunks = [];
		let finishKind;
		let finishFailure;
		let totalBytes = 0;
		const deltaParts = [];
		const tailParts = [];
		let iterator;
		try {
			if (userSignal?.aborted) throw { code: 'user-abort' };
			forwardedOptions.add(callOptions);
			forwardedSignals.add(attempt.signal);
			const source = runtime.stream({ ...callOptions, signal: attempt.signal });
			iterator = source?.[Symbol.asyncIterator]?.() ?? source;
			for (;;) {
				const res = await awaitWithAbort(iterator.next(), attempt.signal, userSignal);
				if (res?.done) break;
				const chunk = res.value;
				chunks.push(chunk);
				totalBytes += chunkBytes(chunk);
				if (totalBytes > MAX_ATTEMPT_BYTES) throw { code: 'oversized' };
				if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') deltaParts.push(chunk.text);
				else if (chunk?.type === 'block-end' && chunk?.block?.type === 'text' && typeof chunk.block.text === 'string') tailParts.push(chunk.block.text);
				else if (chunk?.type === 'finish') {
					finishKind = chunk?.reason?.kind ?? 'unknown';
					finishFailure = chunk?.reason?.failure;
				}
			}
		} catch (error) {
			if (userSignal?.aborted || error?.code === 'user-abort') throw { code: 'user-abort' };
			if (error?.code === 'timeout' || attempt.signal.aborted) throw { code: 'timeout' };
			throw { code: 'finish-error', cause: error instanceof Error ? error : undefined };
		} finally {
			// Never await return(): when next() is still queued behind a stuck
			// provider, return() waits its turn forever. Fire-and-forget asks a
			// cooperative iterator to unwind without stalling the turn.
			try { iterator?.return?.()?.catch?.(() => {}); } catch { /* best effort */ }
			attempt.dispose();
		}
		if (userSignal?.aborted) throw { code: 'user-abort' };
		if (finishKind === undefined) throw { code: 'partial' };
		// A provider-local `finish:aborted` is an attempt outcome, not a turn
		// cancellation: with a live user signal the router discards the buffered
		// prefix and tries the next candidate. Only an aborted user signal
		// propagates as `user-abort` (no further route, no outcome).
		if (finishKind === 'aborted') throw { code: 'finish-aborted' };
		if (finishKind === 'error') throw { code: 'finish-error', cause: finishFailure };
		if (finishKind !== 'stop') throw { code: `finish-${finishKind}` };
		const outputText = deltaParts.length > 0 ? deltaParts.join('') : tailParts.join('');
		if (outputText.length === 0) throw { code: 'empty-summary' };
	 if (span !== undefined) {
			const outputTokens = outputTokensOf(outputText, meterOf());
			if (outputTokens !== undefined && !(outputTokens < span)) {
				throw { code: 'non-shrinking', span, outputTokens };
			}
		}
		return { chunks };
	}

	async function resolveCandidate(runtime, provider, model, userSignal) {
		const attempt = linkedController(userSignal, RESOLVE_TIMEOUT_MS);
		try {
			if (userSignal?.aborted) throw { code: 'user-abort' };
			return await awaitWithAbort(runtime.resolveModelInfo(provider, model, attempt.signal), attempt.signal, userSignal);
		} catch (error) {
			if (userSignal?.aborted || error?.code === 'user-abort') throw { code: 'user-abort' };
			if (error?.code === 'timeout') throw error;
			throw { code: 'resolve-failed', cause: error };
		} finally {
			attempt.dispose();
		}
	}

	async function prepareCandidate(runtime, route, options, rest, userSignal, what, switched) {
		if (!isRoute(route)) return { skip: 'invalid-route' };
		const effort = route.effort ?? 'default';
		if (effort !== 'default' && !COMPACTION_EFFORTS.includes(effort)) {
			onWarn(`compaction model ${route.provider}/${route.model} has invalid effort "${effort}"; skipping candidate`);
			return { skip: 'invalid-effort' };
		}
		let info;
		try {
			info = await resolveCandidate(runtime, route.provider, route.model, userSignal);
		} catch (failure) {
			if (failure?.code === 'user-abort') throw failure;
			onWarn(`${what} ${route.provider}/${route.model} could not be resolved; skipping candidate`);
			return { skip: 'resolve-failed' };
		}
		if (userSignal?.aborted) throw { code: 'user-abort' };
		const requested = effort === 'default' ? undefined : effort;
		let chosen = requested;
		if (chosen !== undefined && info?.reasoning !== undefined) {
			const declared = (info.reasoning.efforts ?? []).map((entry) => entry.id);
			if (!declared.includes(chosen)) {
				onWarn(`compaction model ${route.provider}/${route.model} does not declare reasoning effort "${chosen}"; retrying with the default effort before falling back`);
				chosen = undefined;
			}
		}
		let maxTokens = options.maxTokens;
		if (info?.defaultMaxTokens !== undefined) {
			if (!Number.isSafeInteger(info.defaultMaxTokens) || info.defaultMaxTokens <= 0) {
				onWarn(`compaction model ${route.provider}/${route.model} declares invalid maxTokens; skipping candidate`);
				return { skip: 'invalid-max-tokens' };
			}
			if (maxTokens === undefined || maxTokens > info.defaultMaxTokens) maxTokens = info.defaultMaxTokens;
		}
		const { reasoningEffort: _dropped, ...base } = rest;
		const routed = {
			...base,
			provider: route.provider,
			model: route.model,
			...(chosen === undefined ? {} : { reasoningEffort: chosen }),
			...(maxTokens === undefined ? {} : { maxTokens })
		};
		if (route.provider === 'antigravity') {
			let estimate;
			try {
				estimate = AGY_PROMPT_OVERHEAD_BYTES + estimateMessageBytes(routed.messages);
			} catch {
				estimate = undefined;
			}
			if (estimate !== undefined && estimate > MAX_AGY_PROMPT_BYTES) {
				onWarn(`compaction model ${route.provider}/${route.model} prompt is oversized for the CLI wire; skipping candidate`);
				return { skip: 'oversized-wire' };
			}
		}
		// Span budget only inside a confirmed model switch: ordinary reroutes keep
		// the chosen model's own cap (the acceptance overflow fixture asserts the
		// declaration value on the wire).
		const sized = switched ? withSummaryBudget(routed, meterOf()) : routed;
		return { callOptions: sized, effortUsed: chosen ?? 'default' };
	}

	const offStream = ctx.on('llm/stream', function (options, next) {
		// Already-routed re-entry (or an in-flight twin): pure passthrough, no
		// second budget, no second pending — the outer attempt owns the outcome.
		if (forwardedOptions.has(options) || (options?.signal && forwardedSignals.has(options.signal))) return next();
		if (options?.sessionId && inflightKeys.has(inflightKeyOf(options.sessionId, options.provider, options.model))
			&& !shouldRouteTo(readsConfig(store)?.primary, options) && !shouldRouteTo(readsConfig(store)?.fallback, options)) return next();
		if (options?.purpose !== 'compaction') return next();
		if (options?.signal?.aborted) return next();
		const userSignal = options.signal;
		const runtime = this;

		/** Session-default passthrough: observed live, confirmed only by checkpoint.
		 * A last-resort failure propagates natively so the DSH preserves history. */
		const sessionPass = (reasonCode, failedAttempts = 0, sessionEqualsPrimary = false) => (async function* () {
			if (userSignal?.aborted) throw abortError(userSignal);
			let finishKind;
			for await (const chunk of next()) {
				if (userSignal?.aborted) throw abortError(userSignal);
				if (chunk?.type === 'finish') finishKind = chunk?.reason?.kind ?? 'unknown';
				yield chunk;
			}
			if (userSignal?.aborted) throw abortError(userSignal);
			if (finishKind !== 'stop') return;
			queuePending({ sessionId: options.sessionId, outcome: 'session', reasonCode, model: { provider: options.provider, model: options.model, effort: options.reasoningEffort ?? 'default' }, failedAttempts, sessionEqualsPrimary });
		})();

		const config = readsConfig(store);
		const switchArmed = () => {
			const state = activeSwitch.get(options?.signal);
			return !!(state && state.sessionId === options?.sessionId && !options?.signal?.aborted && !isSwitchSummaryMessages(options?.messages));
		};
		const switchBudgeted = () => {
			if (!switchArmed()) return null;
			const budgeted = withSummaryBudget(options, meterOf());
			return budgeted !== options ? budgeted : null;
		};
		// Single-attempt last resort: seed + 1 summary is the historic contract,
		// so a failure must never call next() again — the native error preserves
		// history and stops the turn. The caller's reason is preserved, and a
		// switch window still applies its span ceiling to the session attempt.
		const noRoute = (reasonCode, failedAttempts = 0, sessionEqualsPrimary = false) => {
			const budgeted = switchBudgeted();
			if (!budgeted) return sessionPass(reasonCode, failedAttempts, sessionEqualsPrimary);
			return (async function* () {
				let span;
				try {
					span = spanTokensOf(budgeted.messages, meterOf());
					const got = await collectAttempt(runtime, budgeted, userSignal, span);
					for (const chunk of got.chunks) {
						if (userSignal?.aborted) throw abortError(userSignal);
						yield chunk;
					}
					if (userSignal?.aborted) throw abortError(userSignal);
					queuePending({ sessionId: options.sessionId, outcome: 'session', reasonCode, model: { provider: options.provider, model: options.model, effort: options.reasoningEffort ?? 'default' }, failedAttempts, sessionEqualsPrimary });
				} catch (failure) {
					if (failure?.code === 'user-abort' || userSignal?.aborted) throw abortError(userSignal);
					throw failureError(failure);
				}
			})();
		};
		if (config === undefined) return noRoute('no-route');
		if (!scopeAllows(config, options)) return noRoute('scope-mismatch');
		if (!sessionAllows(config, options)) return noRoute('session-agy-opt-out');
		// The session already runs the primary summarizer: rerouting would be a
		// no-op cycle and the fallback must stay untouched.
		if (options?.provider === config.primary.provider && options?.model === config.primary.model) return noRoute('no-route', 0, true);
		const ordered = [config.primary, config.fallback].filter((r) => r !== undefined);
		const target = ordered.find((r) => shouldRouteTo(r, options));
		if (target === undefined) return noRoute('no-route');

		return (async function* () {
			const { reasoningEffort: _dropped, ...rest } = options;
			const span = spanTokensOf(options.messages, meterOf());
			const switched = switchArmed();
			let skippedAll = true;
			let attempted = false;
			let failedAttempts = 0;
			for (const candidate of ordered) {
				if (!shouldRouteTo(candidate, options)) continue;
				if (userSignal?.aborted) throw abortError(userSignal);
				const isFallback = candidate !== config.primary;
				const key = inflightKeyOf(options.sessionId, candidate.provider, candidate.model);
				let prepared;
				try {
					prepared = await prepareCandidate(runtime, candidate, options, { ...rest, sessionId: options.sessionId, purpose: options.purpose, signal: userSignal, messages: options.messages }, userSignal, isFallback ? 'fallback compaction model' : 'primary compaction model', switched);
				} catch (failure) {
					if (failure?.code === 'user-abort' || userSignal?.aborted) throw abortError(userSignal);
					failedAttempts++;
					continue;
				}
				if (prepared.skip) {
					onWarn(`compaction ${isFallback ? 'fallback' : 'primary'} candidate skipped (${prepared.skip}); trying next`);
					failedAttempts++;
					continue;
				}
				skippedAll = false;
				attempted = true;
				inflightKeys.add(key);
				try {
					const got = await collectAttempt(runtime, prepared.callOptions, userSignal, span);
					try {
						for (const chunk of got.chunks) {
							if (userSignal?.aborted) throw abortError(userSignal);
							yield chunk;
						}
					} catch {
						if (userSignal?.aborted) throw abortError(userSignal);
						return;
					}
					if (userSignal?.aborted) throw abortError(userSignal);
					queuePending({
						sessionId: options.sessionId,
						outcome: isFallback ? 'fallback' : 'primary',
						reasonCode: 'ok',
						model: { provider: candidate.provider, model: candidate.model, effort: prepared.effortUsed },
						failedAttempts,
					});
					return;
				} catch (failure) {
					if (failure?.code === 'user-abort' || userSignal?.aborted) throw abortError(userSignal);
					onWarn(`compaction ${isFallback ? 'fallback' : 'primary'} attempt failed (${failure?.code ?? 'error'}); trying next`);
					failedAttempts++;
					continue;
				} finally {
					inflightKeys.delete(key);
				}
			}
			if (userSignal?.aborted) throw abortError(userSignal);
			// Both attempts exhausted: the last resort goes through noRoute so a
			// switch window still applies its span ceiling; failures propagate.
			if (!attempted) return yield* noRoute('all-skipped', failedAttempts);
			return yield* noRoute('fallback-failed', failedAttempts);
		})();
	});
	return () => {
		offStream();
		offEvents();
		offStep();
	};
}

/** Byte budget for one summary prompt via the selected summarizer.
 * Opt-out (`useAntigravity` unset): the CLI default owns sizing — return
 * `undefined` with no external probing at all. Opt-in: the smallest endpoint
 * among primary, fallback and the session's own CLI wire bounds the recovery
 * at the origin, so a window share can never size a prompt the CLI cannot
 * carry. An Antigravity route is the last resort with the conservative
 * CLI-wire reserve. */
const BYTES_PER_TOKEN = 2.5;
const WINDOW_SHARE = 0.6;
const MAX_CHUNK_BYTES = 4_000_000;

export async function summaryChunkBudget({ store, llm, signal }) {
	if (signal?.aborted) return undefined;
	let config;
	try {
		config = normalizeConfig(store?.get?.());
	} catch {
		return undefined;
	}
	if (config === undefined) return undefined;
	// Opt-out: the CLI default owns sizing — no external probing at all.
	if (config.useAntigravity !== true) return undefined;
	// Opt-in: the smallest endpoint among primary, fallback and the session's
	// own CLI wire bounds the recovery at the origin.
	let best = AGY_RESERVE_BUDGET_BYTES > 0 ? AGY_RESERVE_BUDGET_BYTES : undefined;
	const ordered = [config.primary, config.fallback].filter((r) => r !== undefined);
	for (const route of ordered) {
		if (signal?.aborted) return undefined;
		if (route.provider === 'antigravity') continue;
		const attempt = linkedController(signal, RESOLVE_TIMEOUT_MS);
		try {
			const info = await awaitWithAbort(llm.resolveModelInfo(route.provider, route.model, attempt.signal), attempt.signal, signal);
			if (signal?.aborted) return undefined;
			const window = info?.context?.contextWindow;
			if (typeof window !== 'number' || !(window > 0)) continue;
			const share = Math.min(Math.floor(window * BYTES_PER_TOKEN * WINDOW_SHARE), MAX_CHUNK_BYTES);
			if (best === undefined || share < best) best = share;
		} catch {
			if (signal?.aborted) return undefined;
			continue;
		} finally {
			attempt.dispose();
		}
	}
	return best;
}
