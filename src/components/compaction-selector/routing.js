import { declaresReasoningEffort, linkedController, awaitWithAbort, RESOLVE_TIMEOUT_MS } from '../route-attempt.js';
import { isSwitchSummaryMessages, markSwitchSummaryMessages, switchSummaryHint } from '../../core/compaction-switch-wire.js';
import { AGY_PROMPT_OVERHEAD_BYTES, MAX_AGY_PROMPT_BYTES, estimateMessageBytes, buildPrompt, finalPrompt, publicHistoryBytes } from '../../core/compaction-prompt.js';
import { compatibleSummaryMessages, planRecoveryBlocks as recoveryPlanBlocks } from './recovery-plan.js';
import { planSummaryRegions } from './regional-plan.js';
import { isCompactionEffortId } from './store.js';

export { RESOLVE_TIMEOUT_MS } from '../route-attempt.js';
/** Per-candidate summary stream deadline: a stuck summarizer falls through. */
export const STREAM_TIMEOUT_MS = 120_000;
/** Bound for one buffered summary attempt, counting every chunk byte. */
export const MAX_ATTEMPT_BYTES = 4_000_000;
/** Conservative last-resort budget for an Antigravity summarizer: CLI ceiling minus route framing. */
export const AGY_RESERVE_BUDGET_BYTES = MAX_AGY_PROMPT_BYTES - AGY_PROMPT_OVERHEAD_BYTES;
/** Window share and dispatch cap. Ordinary routing still requires legacy
 * `chunking: true` to split; Antigravity recovery has its own explicit opt-in. */
export const CHUNK_WINDOW_SHARE = 0.6;
export const MAX_CHUNKS = 16;

/** Recovery chain for opt-in Antigravity sessions (`useAntigravity: true`):
 * primary → fallback → Antigravity hydrogen (medium, when supported) →
 * the conversation's own model and effort. Prefer one call; otherwise plan
 * token-priced external regions or wire-priced CLI transcript pages. Both
 * preserve public data, unlike legacy chunking which can shorten arguments. */
export const RECOVERY_AGY_PROVIDER = 'antigravity';
export const RECOVERY_AGY_MODEL = 'gemini-4-hydrogen';
export const RECOVERY_AGY_EFFORT = 'medium';
/** One budget across ALL routes, retries and regional pages. */
export const RECOVERY_MAX_CALLS = MAX_CHUNKS;
export const RECOVERY_DEADLINE_MS = 300_000;
/** Wire margin below the CLI ceiling: a fit must leave room for framing. */
export const RECOVERY_WIRE_MARGIN_BYTES = 4096;
/** Early warning only: half the aggregate wire leaves room for repeated
 * instructions, transcripts and retries. Not a fit guarantee. */
export const RECOVERY_PRESSURE_BYTES = (MAX_AGY_PROMPT_BYTES - RECOVERY_WIRE_MARGIN_BYTES) * (RECOVERY_MAX_CALLS / 2);

/** Block types carrying private model scaffolding: real histories always
 * carry them, so recovery never skips a route for them. Instead every
 * dispatch runs on an in-memory copy without them (see below). */
const PRIVATE_REASONING_TYPES = new Set(['reasoning', 'thinking', 'redacted_thinking']);
/** Compatibility ceiling for a small single call with no declared window. */
const SMALL_UNPRICED_BYTES = 8_192;

/** Copy of the span without private reasoning, for dispatch only: drops
 * private-reasoning blocks and signature fields, preserves message order,
 * roles, `source` and the order of public blocks, and never mutates the
 * history (messages without private content keep their identity). Messages
 * left content-empty are dropped from the copy. The caller rejects any
 * unscannable history before planning a route. */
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
					&& (Object.hasOwn(block, 'signature') || Object.hasOwn(block, 'redactedData') || Object.hasOwn(block, 'replayState'))) {
					const { signature: _droppedSignature, redactedData: _droppedRedacted, replayState: _replay, ...kept } = block;
					content.push(kept);
					dropped = true;
				} else content.push(block);
			}
			let clean = dropped ? { ...message, content } : message;
			if (message.source && Object.hasOwn(message.source, 'replayState')) {
				const { replayState: _privateState, ...source } = message.source;
				clean = { ...clean, source };
			}
			out.push(clean);
		}
		return out.filter((m) => m === null || typeof m !== 'object' || !Array.isArray(m.content) || m.content.length > 0);
	} catch {
		throw new Error('unreadable historical message');
	}
}

/** No tool catalog/bridge on recovery calls. The CLI auxiliary renderer
 * normally drops historical tool calls, so require inert transcript pages
 * even for short tool runs. Never treat attachment placeholders as data. */
function recoveryBudget({ provider, maxTokens, system }, info, meter, check) {
	const window = info?.context?.contextWindow;
	const agy = provider === RECOVERY_AGY_PROVIDER;
	let inputBudget;
	if (Number.isSafeInteger(window) && window > 0 && meter) {
		try {
			const extra = system ? meter.estimateMessage({ role: 'system', content: [{type:'text', text:system}] }) : 0;
			inputBudget = Math.floor(window * CHUNK_WINDOW_SHARE) - (maxTokens ?? 8192) - extra;
		} catch { inputBudget = 0; }
	}
	async function fits(messages) {
		check();
		try {
			if (!Array.isArray(messages)) return false;
			for (const m of messages) {
				if (!Array.isArray(m?.content) || (agy && m.role === 'tool')) return false;
				if (m.isError !== undefined && typeof m.isError !== 'boolean') return false;
				for (const b of m.content) {
					if (b?.type === 'text' && typeof b.text === 'string') continue;
					if (!agy && b?.type === 'tool-call' && typeof b.arguments === 'string') continue;
					return false;
				}
			}
			if (agy) {
				const wire = finalPrompt(buildPrompt({ messages, system }, undefined), true, undefined);
				const hint = isSwitchSummaryMessages(messages) && maxTokens ? switchSummaryHint(maxTokens) : '';
				if (Buffer.byteLength(wire) + Buffer.byteLength(hint) > MAX_AGY_PROMPT_BYTES - RECOVERY_WIRE_MARGIN_BYTES) return false;
			}
			if (inputBudget === undefined) {
				// Compatibility for small, legacy single calls only. Never infer
				// another provider's capacity from the CLI or plan pages on it.
				return agy || (window == null && Buffer.byteLength(JSON.stringify({ messages, system })) <= SMALL_UNPRICED_BYTES);
			}
			let total = 0;
			for (const m of messages) {
				const price = meter.estimateMessage(m);
				if (!Number.isSafeInteger(price) || price < 0) return false;
				total += price;
			}
			return total <= inputBudget;
		} catch { return false; }
	}
	return { fits, inputBudget };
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

function readsConfig(store, onWarn) {
	try {
		return normalizeConfig(store?.get?.());
	} catch {
		try { onWarn?.('Could not read compaction routing preferences; using the conversation model.'); } catch {}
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
export function installCompactionRouting(ctx, { store, onWarn = () => {}, onOutcome = () => {}, onHealth = () => {}, recoveryPlan = recoveryPlanBlocks, recoveryDeadlineMs = RECOVERY_DEADLINE_MS } = {}) {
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

	/** Only the CLI may share a frozen transcript across routes. Each external
	 * regional plan uses its own window, so discard its provisional output on
	 * failure. Nothing reaches the outer DSH assembler until all pages pass. */
	async function runRecoveryChain(runtime, { config, options, rest, span, switched, userSignal, planner, operation }) {
		const shared = new Error('compaction recovery failed on every route');
		shared.code = 'recovery-failed';
		const routeFailures = [];
		const attempted = [];
		let failedAttempts = 0;
		const { check } = operation;
		let frozen = null;
		const seen = new Set();
		const providerBlocked = new Set();
		let clean;
		try {
			clean = compatibleSummaryMessages(stripPrivateReasoning(options.messages));
		} catch {
			// Abandon the whole plan rather than falling back to unfiltered
			// source records or forwarding an exception with private content.
			shared.message += ' (unrepresentable history; dispatches=0)';
			throw shared;
		}
		const candidates = [
			{ kind: 'primary', route: config.primary, allowBlocks: false },
			...(config.fallback ? [{ kind: 'fallback', route: config.fallback, allowBlocks: false }] : []),
			{ kind: 'hydrogen', route: { provider: RECOVERY_AGY_PROVIDER, model: RECOVERY_AGY_MODEL, effort: RECOVERY_AGY_EFFORT }, allowBlocks: true, needsSupport: true },
			{ kind: 'session', route: { provider: options.provider, model: options.model, effort: options.reasoningEffort ?? 'default' }, allowBlocks: true },
		];
		let stage;
		const rejected = [];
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
			rejected.push({ stage, code });
		};
		for (const step of candidates) {
			check();
			stage = step.kind;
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
			const effortUsed = prepared.effortUsed;
			const { fits, inputBudget } = recoveryBudget(prepared.callOptions, prepared.info, meterOf(), check);
			const messages = prepared.callOptions.messages;
			const single = await fits(messages);
			let plan;
			if (single) {
				plan = { envelopes: [messages], texts: [] };
			} else if (step.allowBlocks && frozen) {
				plan = frozen;
			} else {
				let envelopes;
				try {
					if (step.allowBlocks) {
						envelopes = await awaitWithAbort(planner(messages, fits), userSignal, userSignal);
					} else if (route.provider !== RECOVERY_AGY_PROVIDER && isStockSummaryTail(messages) && inputBudget > 0) {
						envelopes = planSummaryRegions(messages, meterOf(), inputBudget, RECOVERY_MAX_CALLS - operation.calls);
					}
				} catch (failure) {
					check();
					const code = failure?.code === 'over-budget' ? 'over-budget' : 'plan-failed';
					onWarn(label + ' skipped (' + code + ')');
					failRoute(route, effortUsed, code);
					continue;
				}
				if (!Array.isArray(envelopes) || envelopes.length === 0) {
					const code = step.allowBlocks ? 'unplannable' : 'single-only';
					onWarn(label + ' skipped (' + code + ')');
					failRoute(route, effortUsed, code);
					// Do not mark an oversized single as dispatched: the same
					// model may be eligible for pages later in the chain.
					continue;
				}
				plan = { envelopes, texts: [] };
			}
			const { envelopes, texts } = plan;
			if (operation.calls + envelopes.length - texts.length > RECOVERY_MAX_CALLS) {
				failRoute(route, effortUsed, 'over-budget');
				continue;
			}
			if (!single) {
				let valid = true;
				for (const envelope of envelopes) {
					if (!(await fits(envelope))) { valid = false; break; }
				}
				if (!valid) {
					failRoute(route, effortUsed, 'oversized-blocks');
					continue;
				}
				if (step.allowBlocks) frozen = plan;
			}
			seen.add(key);
			const callKey = inflightKeyOf(options.sessionId, route.provider, route.model);
			inflightKeys.add(callKey);
			let produced = 0;
			let chunks;
			try {
				for (let i = texts.length; i < envelopes.length; i++) {
					check();
					const envelope = envelopes[i];
					const price = single ? span : spanTokensOf(envelope, meterOf());
					operation.calls++;
					const got = await collectAttempt(runtime, { ...prepared.callOptions, messages: envelope }, userSignal, price);
					check();
					const text = summaryTextOf(got.chunks);
					if (!text.trim()) throw { code: 'empty-summary' };
					texts.push(text);
					produced++;
				}
				const joined = texts.join('\n\n');
				if (!single) {
					const total = outputTokensOf(joined, meterOf());
					if (Buffer.byteLength(joined) > MAX_ATTEMPT_BYTES || (span !== undefined && !(total < span))) {
						if (plan === frozen) frozen = null;
						throw { code: 'non-shrinking' };
					}
				}
				// Never forward provider reasoning, signatures or replay state to
				// the checkpoint assembler, even when just one call was needed.
				chunks = [
					{ type: 'block-end', index: 0, block: { type: 'text', text: joined } },
					{ type: 'finish', reason: { kind: 'stop' } },
				];
			} catch (failure) {
				check();
				onWarn(label + ' attempt failed; trying next');
				// Only a frozen CLI prefix can contribute to the accepted synthesis.
				failRoute(route, effortUsed, failure?.code ?? 'error', plan === frozen ? produced : 0, failure);
				continue;
			} finally {
				inflightKeys.delete(callKey);
			}
			attempted.push({ provider: route.provider, model: route.model, effort: effortUsed, blocks: produced });
			return {
				chunks,
				outcome: step.kind === 'primary' ? 'primary' : step.kind === 'session' ? 'session' : 'fallback',
				model: { provider: route.provider, model: route.model, effort: effortUsed },
				failedAttempts,
				sessionEqualsPrimary: step.kind === 'session'
					&& options.provider === config.primary.provider
					&& options.model === config.primary.model,
				recovery: { routes: attempted, blocks: texts.length, calls: operation.calls },
			};
		}
		if (userSignal?.aborted) throw abortError(userSignal);
		const calls = operation.calls;
		shared.routeFailures = routeFailures;
		shared.recovery = { routes: attempted, blocks: frozen ? frozen.texts.filter((t) => t !== undefined).length : 0, calls };
		const quota = routeFailures
			.filter((entry) => entry.quotaScope === 'provider')
			.map(({ provider, model, effort, code }) => ({ provider, model, effort, code }));
		if (quota.length > 0) shared.quota = quota;
		// DSH persists Error.message, not the structured per-route evidence. Use
		// only fixed stage labels and known codes (never raw provider errors).
		const safeCodes = new Set(['single-only','unplannable','over-budget','unsupported-effort','provider-unavailable','oversized-blocks','non-shrinking','empty-summary','finish-error','resolve-failed','no-planner','plan-failed','error','timeout']);
		shared.rejected = rejected.map(({stage, code}) => ({stage, code: safeCodes.has(code) ? code : 'failed'}));
		const detail = shared.rejected.map(({stage, code}) => stage + '=' + code);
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

		const config = readsConfig(store, onWarn);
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
		// Apply the opt-in recovery contract even for primary === session.
		if (options.provider === 'antigravity' && config.useAntigravity === true) {
			return (async function* () {
				const { reasoningEffort: _dropped, tools: _catalog, toolHistory: _history, ...rest } = options;
				const deadline = linkedController(userSignal, recoveryDeadlineMs);
				const until = performance.now() + recoveryDeadlineMs;
				const check = () => {
					if (userSignal?.aborted) throw abortError(userSignal);
					if (deadline.signal.aborted || performance.now() >= until) throw failureError({code:'recovery-deadline'});
				};
				const operation = { calls: 0, check };
				let won;
				try {
					const span = spanTokensOf(options.messages, meterOf());
					won = await runRecoveryChain(runtime, { config, options, rest, span, switched: switchArmed(), userSignal: deadline.signal, planner: recoveryPlan ?? recoveryPlanBlocks, operation });
					check();
				} catch (error) {
					if (userSignal?.aborted) throw abortError(userSignal);
					const expired = deadline.signal.aborted || error?.code === 'recovery-deadline';
					const rejected = error?.rejected ?? [];
					const reasonCode = expired ? 'deadline' : rejected.some(r => r.code === 'over-budget') ? 'over-budget'
						: rejected.some(r => r.code === 'unplannable') ? 'unplannable' : 'recovery-failed';
					try {
						const messages = options.messages ?? [];
						const bytes = publicHistoryBytes(messages.slice(messages[0]?.role === 'system' ? 1 : 0, -1));
						onHealth({ sessionId: options.sessionId, outcome: 'health', reasonCode,
							health: { bytes, calls: operation.calls, limit: RECOVERY_MAX_CALLS, rejected } });
					} catch { /* diagnostics never change the result */ }
					if (expired) throw failureError({code:'recovery-deadline'});
					throw error;
				} finally { deadline.dispose(); }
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

		if (options.provider === config.primary.provider && options.model === config.primary.model) return noRoute('no-route', 0, true);
		const ordered = [config.primary, config.fallback].filter(r => r !== undefined);
		if (!ordered.some(r => shouldRouteTo(r, options))) return noRoute('no-route');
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
