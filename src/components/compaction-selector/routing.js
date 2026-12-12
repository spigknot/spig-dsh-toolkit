import { declaresReasoningEffort, linkedController, awaitWithAbort, RESOLVE_TIMEOUT_MS } from '../route-attempt.js';
import { isSwitchSummaryMessages, markSwitchSummaryMessages, switchSummaryHint } from '../../../components/subscriptions/lib/compaction-switch-wire.js';
import { AGY_PROMPT_OVERHEAD_BYTES, MAX_AGY_PROMPT_BYTES, estimateMessageBytes, buildPrompt, finalPrompt } from '../../../components/subscriptions/lib/antigravity-cli-local.js';
import { planRecoveryBlocks as recoveryPlanBlocks } from './recovery-plan.js';
import { isCompactionEffortId } from './store.js';

export { RESOLVE_TIMEOUT_MS } from '../route-attempt.js';
/** Per-candidate summary stream deadline: a stuck summarizer falls through. */
export const STREAM_TIMEOUT_MS = 120_000;
/** Bound for one buffered summary attempt, counting every chunk byte. */
export const MAX_ATTEMPT_BYTES = 4_000_000;
/** Conservative last-resort budget for an Antigravity summarizer: CLI ceiling minus route framing. */
export const AGY_RESERVE_BUDGET_BYTES = MAX_AGY_PROMPT_BYTES - AGY_PROMPT_OVERHEAD_BYTES;
/** Opt-in block summarization: window share per chunk and hard chunk cap.
 * Chunking multiplies billed calls, so it stays off unless the selection
 * sets `chunking: true`; the cap bounds total spend per compaction. */
export const CHUNK_WINDOW_SHARE = 0.6;
export const MAX_CHUNKS = 16;

/** Recovery chain for opt-in Antigravity sessions (`useAntigravity: true`):
 * primary → fallback → Antigravity hydrogen (medium, when supported) →
 * the conversation's own model and effort. Each route runs one call when it
 * fits, else blocks planned by the sibling `./recovery-plan.js` module (same
 * bundle) on the ORIGINAL span messages (never the sanitized text:
 * sanitizing truncates tool arguments). This file only consumes
 * `planRecoveryBlocks(messages, fits)`. */
export const RECOVERY_AGY_PROVIDER = 'antigravity';
export const RECOVERY_AGY_MODEL = 'gemini-4-hydrogen';
export const RECOVERY_AGY_EFFORT = 'medium';
/** Joint ceiling on hydrogen + session-route calls for one recovery run
 * (primary/fallback singles are independent of it): a step needing more
 * than the remaining budget is skipped with zero billing. */
export const RECOVERY_MAX_CALLS = MAX_CHUNKS;
/** Wire margin below the CLI ceiling: a fit must leave room for framing. */
export const RECOVERY_WIRE_MARGIN_BYTES = 4096;

/** Block types carrying private model scaffolding: real histories always
 * carry them, so recovery never skips a route for them. Instead every
 * dispatch runs on an in-memory copy without them (see below). */
const PRIVATE_REASONING_TYPES = new Set(['reasoning', 'thinking', 'redacted_thinking']);
/** Signature payloads that must not travel even on public blocks. */
const PRIVATE_BLOCK_FIELDS = new Set(['signature', 'redactedData']);

/** Copy of the span without private reasoning, for dispatch only: drops
 * private-reasoning blocks and signature fields, preserves message order,
 * roles, `source` and the order of public blocks, and never mutates the
 * history (messages without private content keep their identity). Messages
 * left content-empty are dropped from the copy. Never throws: an
 * unscannable shape passes through untouched and fails closed later. */
function stripPrivateReasoning(messages) {
	if (!Array.isArray(messages)) return [];
	try {
		const out = [];
		for (const message of messages) {
			if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) {
				out.push(message);
				continue;
			}
			const content = [];
			let dropped = false;
			for (const block of message.content) {
				if (block && PRIVATE_REASONING_TYPES.has(block?.type)) { dropped = true; continue; }
				if (block !== null && typeof block === 'object' && !Array.isArray(block)
					&& (Object.hasOwn(block, 'signature') || Object.hasOwn(block, 'redactedData'))) {
					const { signature: _droppedSignature, redactedData: _droppedRedacted, ...kept } = block;
					content.push(kept);
					dropped = true;
				} else content.push(block);
			}
			out.push(dropped ? { ...message, content } : message);
		}
		return out.filter((m) => m === null || typeof m !== 'object' || !Array.isArray(m.content) || m.content.length > 0);
	} catch {
		return Array.isArray(messages) ? [...messages] : [];
	}
}

/** Real wire fit for one recovery envelope on one route. Antigravity checks
 * the estimate AND the real prompt (`buildPrompt` + `finalPrompt` with the
 * summarizer framing, no tools): the estimate is explicitly approximate and
 * skips scaffolding, so only the rendered wire proves the CLI ceiling, with
 * margin. Other providers use the token window share minus the output
 * reservation when the window is known, else an honest small-prompt byte
 * fallback. Never throws: an unmeasurable (opaque) envelope honestly does
 * not fit. */
function recoveryFitsFor(route, info, maxTokens, meter) {
	return async (messages) => {
		try {
			if (!Array.isArray(messages)) return false;
			if (route?.provider === 'antigravity') {
				const bytes = AGY_PROMPT_OVERHEAD_BYTES + estimateMessageBytes(messages);
				if (bytes > MAX_AGY_PROMPT_BYTES - RECOVERY_WIRE_MARGIN_BYTES) return false;
				const wire = finalPrompt(buildPrompt({ messages }, undefined), true, undefined);
				return Buffer.byteLength(wire, 'utf8') <= MAX_AGY_PROMPT_BYTES - RECOVERY_WIRE_MARGIN_BYTES;
			}
			const window = info?.context?.contextWindow;
			if (typeof window === 'number' && window > 0 && meter) {
				let total = 0;
				for (const m of messages) total += meter.estimateMessage(m);
				return total + (maxTokens ?? 0) <= Math.floor(window * CHUNK_WINDOW_SHARE);
			}
			return estimateMessageBytes(messages) <= AGY_RESERVE_BUDGET_BYTES;
		} catch {
			return false;
		}
	};
}

/** Stock DSH compaction-instruction tail: only this shape is chunkable
 * (system head + region + instruction are replayed per block). */
function isStockSummaryTail(messages) {
	const tail = messages?.at?.(-1);
	const block = tail?.content?.[0];
	return tail?.role === 'user' && !tail.source && tail?.content?.length === 1 && block?.type === 'text'
		&& block.text.startsWith('You are now acting as a compaction engine for this AI coding assistant.');
}

/** Size only the stock DSH summary envelope (ported from general-configs/compaction-model.js).
 * Applied to every routed candidate so a switch summary keeps its span budget
 * without regressing dense checkpoints (the 900-fact same-model gate). */
function withSummaryBudget(options, meter) {
	const messages = options.messages;
	if (!meter || !Array.isArray(messages)) return options;
	if (!isStockSummaryTail(messages)) return options;
	const tail = messages.at(-1);
	const block = tail?.content?.[0];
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

/** Plain-text output of one collected summary attempt (mirrors collectAttempt). */
function summaryTextOf(chunks) {
	const deltaParts = [];
	const tailParts = [];
	for (const chunk of chunks ?? []) {
		if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') deltaParts.push(chunk.text);
		else if (chunk?.type === 'block-end' && chunk?.block?.type === 'text' && typeof chunk.block.text === 'string') tailParts.push(chunk.block.text);
	}
	return deltaParts.length > 0 ? deltaParts.join('') : tailParts.join('');
}

/**
 * Render one summary prompt as text-only messages ("resumo textual
 * sanitizado"). Every non-text block becomes a labeled marker line, so a
 * block boundary can never split tool-call/result structure: each chunk
 * message is self-contained text. Roles and order are preserved; text blocks
 * pass through verbatim. Never throws: an unreadable block becomes a marker.
 */
export function sanitizeBlockMessages(messages) {
	if (!Array.isArray(messages)) return null;
	const clipField = (value, cap) => {
		const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '[unserializable]';
		return text.length <= cap ? text : text.slice(0, cap) + `…[+${text.length - cap} chars]`;
	};
	const blockLine = (block) => {
		if (block === null || typeof block !== 'object') return '[bloco inválido omitido]';
		if (block.type === 'text' && typeof block.text === 'string') return block.text;
		if (block.type === 'image') {
			const ref = block.attachment;
			const id = ref && (ref.name ?? ref.attachmentId);
			return `[imagem omitida${id !== undefined ? `: ${clipField(String(id), 120)}` : ''}]`;
		}
		if (block.type === 'file') {
			const name = block.attachment?.name ?? block.attachment?.attachmentId;
			return `[arquivo omitido${name !== undefined ? `: ${clipField(String(name), 160)}` : ''}]`;
		}
		const parts = [];
		for (const key of ['toolName', 'name', 'id', 'callId', 'toolCallId']) {
			if (typeof block[key] === 'string' && block[key].length > 0) parts.push(`${key}=${clipField(block[key], 160)}`);
		}
		for (const key of ['text', 'output', 'result', 'arguments', 'input', 'content']) {
			if (typeof block[key] === 'string' && block[key].length > 0) parts.push(`${key}=${clipField(block[key], 2000)}`);
		}
		return `[${block.type ?? 'bloco'} ${parts.length > 0 ? parts.join(' ') : 'omitido'}]`;
	};
	const out = [];
	for (const message of messages) {
		if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return null;
		const lines = [];
		for (const block of message.content) {
			if (block?.type === 'text' && typeof block.text === 'string') lines.push(block.text);
			else lines.push(blockLine(block));
		}
		out.push({ ...message, content: [{ type: 'text', text: lines.join('\n') }] });
	}
	return out;
}

/**
 * Split a stock summary prompt into consecutive blocks sharing the system
 * head and the instruction tail, each with middle-region size <= budget.
 * Pure: no I/O, no provider calls. Returns `null` when the shape is not
 * chunkable (indivisible message, over-cap block count, unmeasurable part).
 */
export function splitSummaryChunks(messages, sizeOf, budget, maxChunks = MAX_CHUNKS) {
	if (!Array.isArray(messages) || messages.length < 2) return null;
	if (!(budget > 0) || !(maxChunks > 0)) return null;
	if (!isStockSummaryTail(messages)) return null;
	const sizes = [];
	try {
		for (const m of messages) {
			const s = sizeOf(m);
			if (!Number.isSafeInteger(s) || s < 0) return null;
			sizes.push(s);
		}
	} catch {
		return null;
	}
	const headCount = messages[0]?.role === 'system' ? 1 : 0;
	const headSize = sizes.slice(0, headCount).reduce((a, b) => a + b, 0);
	const tailSize = sizes[sizes.length - 1];
	const binBudget = budget - headSize - tailSize;
	if (!(binBudget > 0)) return null;
	const middle = messages.map((m, i) => ({ m, s: sizes[i] })).slice(headCount, -1);
	const bins = [];
	let current = [];
	let currentSize = 0;
	for (const item of middle) {
		if (item.s > binBudget) return null;
		if (currentSize + item.s > binBudget && current.length > 0) {
			bins.push(current);
			current = [];
			currentSize = 0;
		}
		current.push(item.m);
		currentSize += item.s;
	}
	if (current.length > 0) bins.push(current);
	if (bins.length === 0 || bins.length > maxChunks) return null;
	const head = messages.slice(0, headCount);
	const tail = messages[messages.length - 1];
	return bins.map((bin) => [...head, ...bin, tail]);
}

/**
 * Token fit for one summary block on a non-Antigravity candidate: window
 * share minus the call's output reservation. `null` means "no block ceiling
 * known" (single attempt, current behavior). Antigravity candidates are sized
 * in bytes at the call site via AGY_RESERVE_BUDGET_BYTES.
 */
function candidateTokenFit(info, maxTokens) {
	const window = info?.context?.contextWindow;
	if (typeof window !== 'number' || !(window > 0)) return null;
	const fit = Math.floor(window * CHUNK_WINDOW_SHARE) - (maxTokens ?? 0);
	return fit >= 512 ? fit : null;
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
	if (!isCompactionEffortId(effort)) throw new Error('compaction route needs a valid effort id');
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
	// Block summarization is strictly opt-in: each block is a billed call, so
	// the default preserves single-attempt behavior bit for bit.
	const chunking = raw.chunking === true;
	return { primary, fallback, scope, useAntigravity: useAntigravity === true, ...(chunking ? { chunking } : {}) };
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
export function installCompactionRouting(ctx, { store, onWarn = () => {}, onOutcome = () => {}, recoveryPlan = recoveryPlanBlocks } = {}) {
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
	/** Turn anchor of the chat line: the turn the compaction ran in, or (manual
	 * compaction, `turn: null`) the last turn seen before it. Without an anchor
	 * the client renders no line rather than repeating it on every turn. */
	const lastTurn = new WeakMap();
	const compactionTurn = new WeakMap();
	const isTurn = (value) => Number.isSafeInteger(value) && value >= 0;
	const confirmOldest = (sessionId, turn) => {
		const list = confirmQueue.get(sessionId);
		if (!list || list.length === 0) return;
		const entry = list.shift();
		if (list.length === 0) confirmQueue.delete(sessionId);
		try {
			onOutcome({ sessionId: entry.sessionId, outcome: entry.outcome, reasonCode: entry.reasonCode, model: entry.model, failedAttempts: entry.failedAttempts ?? 0, sessionEqualsPrimary: entry.sessionEqualsPrimary ?? false, ...(isTurn(turn) ? { turn } : {}), ...(entry.recovery !== undefined ? { recovery: entry.recovery } : {}) });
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
		const trackable = session !== null && typeof session === 'object';
		if (trackable && type === 'compaction/start') {
			compactionTurn.set(session, isTurn(data?.turn) ? data.turn : lastTurn.get(session));
		}
		if (trackable && isTurn(data?.turn)) lastTurn.set(session, data.turn);
		const anchor = trackable && compactionTurn.has(session)
			? compactionTurn.get(session)
			: (isTurn(data?.turn) ? data.turn : (trackable ? lastTurn.get(session) : undefined));
		if (trackable && type === 'compaction/end') compactionTurn.delete(session);
		if (typeof sid !== 'string' || !sid) return;
		if (type === 'compaction/summary') {
			confirmOldest(sid, anchor);
		} else if (type === 'compaction/end') {
			if (data?.error !== undefined && data?.error !== null) dropPending(sid);
			else if (data !== undefined) confirmOldest(sid, anchor);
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

	async function prepareCandidate(runtime, route, options, rest, userSignal, what, switched, allowOversizedWire = false, keepEffort = false) {
		if (!isRoute(route)) return { skip: 'invalid-route' };
		const effort = route.effort ?? 'default';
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
		// The session route carries the conversation's live effort: the model
		// demonstrably runs with it, so no declaration downgrade applies.
		if (chosen !== undefined && !keepEffort && !declaresReasoningEffort(info, chosen)) {
			onWarn(`compaction model ${route.provider}/${route.model} does not declare reasoning effort "${chosen}"; retrying with the default effort before falling back`);
			chosen = undefined;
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
		if (route.provider === 'antigravity' && !allowOversizedWire) {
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
		return { callOptions: sized, effortUsed: chosen ?? 'default', info };
	}

	/**
	 * Opt-in block plan for one prepared candidate. Returns `null` for a single
	 * attempt (chunking off, unfittable-shape absent, span fits, or no ceiling
	 * known), `{ skip }` when blocks cannot cover the span inside the caps
	 * (bounded spend: the candidate is skipped, never partially billed), or
	 * `{ chunks }` with consecutive blocks sharing head and instruction tail.
	 */
	function planBlockedSummary({ candidate, prepared, span, config }) {
		if (config?.chunking !== true) return null;
		const sized = prepared?.callOptions;
		if (!sized || !isStockSummaryTail(sized.messages)) return null;
		// Sanitiza antes de dividir: blocos viram texto autocontido, de modo
		// que nenhuma fronteira parte estrutura tool-call/result.
		const clean = sanitizeBlockMessages(sized.messages);
		if (clean === null || !isStockSummaryTail(clean)) return null;
		const cleanSized = { ...sized, messages: clean };
		if (candidate.provider === 'antigravity') {
			let full;
			try {
				full = AGY_PROMPT_OVERHEAD_BYTES + estimateMessageBytes(clean);
			} catch {
				return null;
			}
			if (full <= MAX_AGY_PROMPT_BYTES) return null;
			const chunks = splitSummaryChunks(clean, (m) => estimateMessageBytes([m]), AGY_RESERVE_BUDGET_BYTES);
			if (chunks === null || chunks.length < 2) return chunks === null ? { skip: 'oversized-blocks' } : null;
			for (const block of chunks) {
				let estimate;
				try {
					estimate = AGY_PROMPT_OVERHEAD_BYTES + estimateMessageBytes(block);
				} catch {
					return { skip: 'oversized-blocks' };
				}
				if (estimate > MAX_AGY_PROMPT_BYTES) return { skip: 'oversized-blocks' };
			}
			return { chunks, sized: cleanSized };
		}
		const fit = candidateTokenFit(prepared.info, sized.maxTokens);
		if (fit === null) return null;
		const meter = meterOf();
		let cleanSpan;
		try {
			cleanSpan = spanTokensOf(clean, meter);
		} catch {
			return null;
		}
		if (!(cleanSpan > fit)) return null;
		const chunks = splitSummaryChunks(clean, (m) => meter?.estimateMessage(m), fit);
		if (chunks === null || chunks.length < 2) return chunks === null ? { skip: 'oversized-blocks' } : null;
		return { chunks, sized: cleanSized, span: cleanSpan };
	}

	/** Run the planned blocks sequentially and synthesize one summary result.
	 * Per-block failures fall through exactly like a single-attempt failure;
	 * the concatenated text keeps the DSH shrink guard (total < span). */
	async function runBlockedSummary({ runtime, sized, plan, userSignal, span }) {
		const sizedClean = plan.sized ?? sized;
		const totalSpan = plan.span ?? span;
		const texts = [];
		for (const messages of plan.chunks) {
			if (userSignal?.aborted) throw { code: 'user-abort' };
			const chunkSpan = spanTokensOf(messages, meterOf());
			const got = await collectAttempt(runtime, { ...sizedClean, messages }, userSignal, chunkSpan);
			const text = summaryTextOf(got.chunks);
			if (text.length === 0) throw { code: 'empty-summary' };
			texts.push(text);
		}
		const joined = texts.join('\n\n');
		const total = outputTokensOf(joined, meterOf());
		if (total !== undefined && totalSpan !== undefined && !(total < totalSpan)) {
			throw { code: 'non-shrinking', span: totalSpan, outputTokens: total };
		}
		return {
			chunks: [
				{ type: 'block-end', index: 0, block: { type: 'text', text: joined } },
				{ type: 'finish', reason: { kind: 'stop' } },
			],
		};
	}

	/** Recovery chain for one opt-in Antigravity compaction. Order: primary
	 * and fallback single-only (no blocks, regardless of `chunking`), then
	 * Antigravity hydrogen with medium effort when the model supports it,
	 * then the conversation's own model and effort; the last two run one
	 * call when they fit, else blocks planned by the sibling planner on the
	 * ORIGINAL span messages. Rules: every dispatch runs on an in-memory
	 * copy without private reasoning (order, roles, `source` and public
	 * blocks preserved; the history is never mutated); the plan is
	 * pre-validated envelope by envelope before the first paid call; a
	 * joint call cap (RECOVERY_MAX_CALLS over hydrogen + session only)
	 * bounds billed calls and skips with zero billing when exceeded —
	 * every dispatch counts before it runs, failures included; a
	 * provider-wide failure blocks later routes of the same provider (a
	 * generic 429 does not); the first blocks plan is frozen and later
	 * routes revalidate the SAME envelopes (never mixed plans); per-route
	 * block counts include partial failures (the winner only owns what it
	 * produced); duplicate routes run once; user abort throws immediately;
	 * total exhaustion throws ONE shared error carrying per-route evidence
	 * (codes only, never prompt text; quota is only claimed with structured
	 * provider-wide evidence) and never touches `next()`. Returns the
	 * winning synthesis; throws on abort or exhaustion. */
	async function runRecoveryChain(runtime, { config, options, rest, span, switched, userSignal, planner }) {
		const shared = new Error('compaction recovery failed on every route');
		shared.code = 'recovery-failed';
		const routeFailures = [];
		const attempted = [];
		let failedAttempts = 0;
		let calls = 0;
		let capped = 0;
		let frozen = null;
		const seen = new Set();
		const providerBlocked = new Set();
		const clean = stripPrivateReasoning(options.messages);
		const candidates = [
			{ kind: 'primary', route: config.primary, allowBlocks: false },
			...(config.fallback ? [{ kind: 'fallback', route: config.fallback, allowBlocks: false }] : []),
			{ kind: 'hydrogen', route: { provider: RECOVERY_AGY_PROVIDER, model: RECOVERY_AGY_MODEL, effort: RECOVERY_AGY_EFFORT }, allowBlocks: true, needsSupport: true },
			{ kind: 'session', route: { provider: options.provider, model: options.model, effort: options.reasoningEffort ?? 'default' }, allowBlocks: true },
		];
		const cappedRoute = (step) => step.kind === 'hydrogen' || step.kind === 'session';
		const evidenceOf = (failure) => {
			const cause = failure?.cause;
			const causeCode = cause && typeof cause === 'object' && typeof cause.code === 'string' ? cause.code : undefined;
			const quotaScope = failure?.quotaScope === 'provider' || cause?.quotaScope === 'provider' ? 'provider' : undefined;
			return { causeCode, quotaScope };
		};
		const failRoute = (route, effort, code, produced = 0, failure = undefined) => {
			failedAttempts++;
			attempted.push({ provider: route.provider, model: route.model, effort, blocks: produced });
			const entry = { provider: route.provider, model: route.model, effort, code };
			if (failure !== undefined) {
				const { causeCode, quotaScope } = evidenceOf(failure);
				if (causeCode !== undefined) entry.causeCode = causeCode;
				if (quotaScope !== undefined) entry.quotaScope = quotaScope;
			}
			if (entry.quotaScope === 'provider') providerBlocked.add(route.provider);
			routeFailures.push(entry);
		};
		for (const step of candidates) {
			const route = step.route;
			const effort = route.effort ?? 'default';
			const key = `${route.provider}|${route.model}|${effort}`;
			if (seen.has(key)) continue;
			if (userSignal?.aborted) throw abortError(userSignal);
			const label = `compaction recovery ${step.kind} candidate`;
			if (providerBlocked.has(route.provider)) {
				onWarn(`${label} provider ${route.provider} already failed provider-wide; skipping candidate`);
				seen.add(key);
				failRoute(route, effort, 'provider-unavailable');
				continue;
			}
			if (step.needsSupport) {
				let support;
				try {
					support = await resolveCandidate(runtime, route.provider, route.model, userSignal);
				} catch (failure) {
					if (failure?.code === 'user-abort' || userSignal?.aborted) throw abortError(userSignal);
					onWarn(`${label} ${route.provider}/${route.model} could not be resolved; skipping candidate`);
					seen.add(key);
					failRoute(route, effort, failure?.code ?? 'resolve-failed', 0, failure);
					continue;
				}
				if (!declaresReasoningEffort(support, RECOVERY_AGY_EFFORT)) {
					onWarn(`${label} ${route.provider}/${route.model} does not declare reasoning effort "${RECOVERY_AGY_EFFORT}"; skipping candidate`);
					seen.add(key);
					failRoute(route, effort, 'unsupported-effort');
					continue;
				}
			}
			let prepared;
			try {
				prepared = await prepareCandidate(runtime, { provider: route.provider, model: route.model, effort }, options, { ...rest, sessionId: options.sessionId, purpose: options.purpose, signal: userSignal, messages: clean }, userSignal, label, switched, true, step.kind === 'session');
			} catch (failure) {
				if (failure?.code === 'user-abort' || userSignal?.aborted) throw abortError(userSignal);
				seen.add(key);
				failRoute(route, effort, failure?.code ?? 'resolve-failed', 0, failure);
				continue;
			}
			if (prepared.skip) {
				onWarn(`${label} skipped (${prepared.skip}); trying next`);
				seen.add(key);
				failRoute(route, effort, prepared.skip);
				continue;
			}
			seen.add(key);
			const effortUsed = prepared.effortUsed;
			const fits = recoveryFitsFor({ provider: route.provider, model: route.model }, prepared.info, prepared.callOptions.maxTokens, meterOf());
			let singleChunks = null;
			let produced = 0;
			if (await fits(prepared.callOptions.messages)) {
				if (cappedRoute(step) && capped >= RECOVERY_MAX_CALLS) {
					onWarn(`${label} is over the joint hydrogen+session call cap; skipping candidate`);
					failRoute(route, effortUsed, 'over-budget');
					continue;
				}
				const callKey = inflightKeyOf(options.sessionId, route.provider, route.model);
				inflightKeys.add(callKey);
				try {
					if (cappedRoute(step)) capped += 1;
					calls += 1;
					const got = await collectAttempt(runtime, prepared.callOptions, userSignal, span);
					const text = summaryTextOf(got.chunks);
					if (text.length === 0) throw { code: 'empty-summary' };
					singleChunks = got.chunks;
					produced = 1;
				} catch (failure) {
					if (failure?.code === 'user-abort' || userSignal?.aborted) throw abortError(userSignal);
					onWarn(`${label} attempt failed (${failure?.code ?? 'error'}); trying next`);
					failRoute(route, effortUsed, failure?.code ?? 'error', 0, failure);
					continue;
				} finally {
					inflightKeys.delete(callKey);
				}
			} else if (!step.allowBlocks) {
				onWarn(`${label} does not fit in one call and runs single-only; skipping candidate`);
				failRoute(route, effortUsed, 'single-only');
				continue;
			} else {
				if (typeof planner !== 'function') {
					onWarn(`${label} does not fit in one call and no recovery planner is available; skipping candidate`);
					failRoute(route, effortUsed, 'no-planner');
					continue;
				}
				let envelopes;
				if (frozen) {
					let ok = true;
					for (const envelope of frozen.envelopes) {
						if (!(await fits(envelope))) { ok = false; break; }
					}
					if (!ok) {
						onWarn(`${label} frozen plan does not fit this route; failing without mixing`);
						frozen = null;
						failRoute(route, effortUsed, 'oversized-blocks');
						continue;
					}
					envelopes = frozen.envelopes;
				} else {
					let plan;
					try {
						plan = await planner(prepared.callOptions.messages, fits);
					} catch (error) {
						if (error?.code === 'over-budget') {
							onWarn(`${label} needs more than ${RECOVERY_MAX_CALLS} blocks; skipping candidate`);
							failRoute(route, effortUsed, 'over-budget');
						} else {
							onWarn(`${label} plan failed (${error instanceof Error ? error.message : 'error'}); trying next`);
							failRoute(route, effortUsed, 'plan-failed');
						}
						continue;
					}
					if (!Array.isArray(plan) || plan.length === 0) {
						onWarn(`${label} cannot be split into blocks (indivisible or over cap); skipping candidate`);
						failRoute(route, effortUsed, 'unplannable');
						continue;
					}
					let valid = true;
					for (const envelope of plan) {
						if (!Array.isArray(envelope) || !(await fits(envelope))) { valid = false; break; }
					}
					if (!valid) {
						onWarn(`${label} plan failed pre-validation; skipping candidate`);
						failRoute(route, effortUsed, 'oversized-blocks');
						continue;
					}
					frozen = { envelopes: plan, texts: new Array(plan.length) };
					envelopes = plan;
				}
				const missing = [];
				for (let i = 0; i < envelopes.length; i++) if (frozen.texts[i] === undefined) missing.push(i);
				if (capped + missing.length > RECOVERY_MAX_CALLS) {
					onWarn(`${label} needs ${missing.length} calls over the joint hydrogen+session cap; skipping candidate`);
					failRoute(route, effortUsed, 'over-budget');
					continue;
				}
				const callKey = inflightKeyOf(options.sessionId, route.provider, route.model);
				inflightKeys.add(callKey);
				try {
					for (const i of missing) {
						if (userSignal?.aborted) throw { code: 'user-abort' };
						const envelopeSpan = spanTokensOf(frozen.envelopes[i], meterOf());
						capped += 1;
						calls += 1;
						const got = await collectAttempt(runtime, { ...prepared.callOptions, messages: frozen.envelopes[i] }, userSignal, envelopeSpan);
						const text = summaryTextOf(got.chunks);
						if (text.length === 0) throw { code: 'empty-summary' };
						frozen.texts[i] = text;
						produced += 1;
					}
				} catch (failure) {
					if (failure?.code === 'user-abort' || userSignal?.aborted) throw abortError(userSignal);
					onWarn(`${label} attempt failed (${failure?.code ?? 'error'}); trying next`);
					failRoute(route, effortUsed, failure?.code ?? 'error', produced, failure);
					continue;
				} finally {
					inflightKeys.delete(callKey);
				}
				const joined = frozen.texts.join('\n\n');
				const total = outputTokensOf(joined, meterOf());
				if (total !== undefined && span !== undefined && !(total < span)) {
					frozen = null;
					onWarn(`${label} summary is not smaller than the span; trying next`);
					failRoute(route, effortUsed, 'non-shrinking', produced);
					continue;
				}
			}
			attempted.push({ provider: route.provider, model: route.model, effort: effortUsed, blocks: produced });
			const chunks = singleChunks ?? [
				{ type: 'block-end', index: 0, block: { type: 'text', text: frozen.texts.join('\n\n') } },
				{ type: 'finish', reason: { kind: 'stop' } },
			];
			return {
				chunks,
				outcome: step.kind === 'primary' ? 'primary' : step.kind === 'session' ? 'session' : 'fallback',
				model: { provider: route.provider, model: route.model, effort: effortUsed },
				failedAttempts,
				sessionEqualsPrimary: step.kind === 'session'
					&& options.provider === config.primary.provider
					&& options.model === config.primary.model,
				recovery: { routes: attempted, blocks: singleChunks ? 1 : frozen.texts.length, calls },
			};
		}
		if (userSignal?.aborted) throw abortError(userSignal);
		shared.routeFailures = routeFailures;
		shared.recovery = { routes: attempted, blocks: frozen ? frozen.texts.filter((t) => t !== undefined).length : 0, calls };
		const quota = routeFailures
			.filter((entry) => entry.quotaScope === 'provider')
			.map(({ provider, model, effort, code }) => ({ provider, model, effort, code }));
		if (quota.length > 0) shared.quota = quota;
		// DSH persists Error.message, not the structured per-route evidence. Use
		// only fixed stage labels and known codes (never raw provider errors).
		const safeCodes = new Set(['single-only','unplannable','over-budget','unsupported-effort','provider-unavailable','oversized-blocks','non-shrinking','empty-summary','finish-error','resolve-failed','no-planner','plan-failed','error','timeout']);
		const detail = routeFailures.map(f => {
			const stage = candidates.find(s => s.route.provider === f.provider && s.route.model === f.model && (s.route.effort ?? 'default') === f.effort)?.kind ?? 'route';
			return `${stage}=${safeCodes.has(f.code) ? f.code : 'failed'}`;
		});
		shared.message += ` (${detail.join(', ')}; dispatches=${calls})`;
		throw shared;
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

		// Recovery chain: opt-in Antigravity sessions only. It replaces the
		// normal loop (primary/fallback single-only, then hydrogen and the
		// session route single-or-blocks); total failure throws the shared
		// error and never falls through to an extra native call.
		if (options.provider === 'antigravity' && config.useAntigravity === true) {
			return (async function* () {
				const { reasoningEffort: _dropped, ...rest } = options;
				const span = spanTokensOf(options.messages, meterOf());
				const switched = switchArmed();
				const planner = recoveryPlan ?? recoveryPlanBlocks;
				const won = await runRecoveryChain(runtime, { config, options, rest, span, switched, userSignal, planner });
				try {
					for (const chunk of won.chunks) {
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
					outcome: won.outcome,
					reasonCode: 'ok',
					model: won.model,
					failedAttempts: won.failedAttempts,
					sessionEqualsPrimary: won.sessionEqualsPrimary,
					recovery: won.recovery,
				});
				return;
			})();
		}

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
					prepared = await prepareCandidate(runtime, candidate, options, { ...rest, sessionId: options.sessionId, purpose: options.purpose, signal: userSignal, messages: options.messages }, userSignal, isFallback ? 'fallback compaction model' : 'primary compaction model', switched, config?.chunking === true && candidate.provider === 'antigravity');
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
				// Planned before any attempt accounting: a skip bills nothing,
				// so it reports like an unprepared candidate, not a failure.
				const plan = planBlockedSummary({ candidate, prepared, span, config });
				if (plan?.skip) {
					onWarn(`compaction ${isFallback ? 'fallback' : 'primary'} candidate skipped (${plan.skip}); trying next`);
					failedAttempts++;
					continue;
				}
				attempted = true;
				inflightKeys.add(key);
				try {
					const got = plan === null
						? await collectAttempt(runtime, prepared.callOptions, userSignal, span)
						: await runBlockedSummary({ runtime, sized: prepared.callOptions, plan, userSignal, span });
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
