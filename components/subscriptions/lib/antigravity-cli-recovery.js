/**
 * History recovery for the `antigravity` CLI route.
 *
 * The transport refuses any prompt above {@link MAX_AGY_PROMPT_BYTES} with
 * {@link AGY_PROMPT_TOO_LARGE}, before anything is sent: agy keeps only the
 * first ~192 kB of a message and drops the rest silently, and the dropped tail
 * is where the current request lives. This listener turns that refusal into a
 * compaction of the session history and one retry of the same step.
 *
 * It does not use DSH's stock overflow recovery, for two reasons:
 *
 * 1. The stock `context-overflow` path compacts every surface node but the
 *    last. DSH admits runtime/time context AFTER the person's message, so the
 *    last node is often that context and the person's request would be folded
 *    into the summary — the retry would then answer the checkpoint, the very
 *    "answers an older topic" failure this route had.
 * 2. The summarization call itself goes through this route by default, so a
 *    300–450 kB history cannot be summarized in one call either.
 *
 * Here the active tail — everything after the last assistant answer, i.e. the
 * request and the context admitted with it — is never inside a compacted range,
 * and the history is summarized oldest-first in spans whose summarization
 * prompt fits the route. Only this route's own failure code is handled; every
 * other failure, and every other provider, goes to `next()` untouched.
 */
import { AGY_PROMPT_OVERHEAD_BYTES, AGY_PROMPT_TOO_LARGE, AgyCliError, activeRequestStart, agyBridgeReserveBytes, isExplicitUserRequest, MAX_AGY_PROMPT_BYTES, estimateMessageBytes, noteRecoveryFailure, safeToolCuts } from './antigravity-cli-local.js';
import { agyBudgetLog, lifecycleLog, newMountId } from './lifecycle-journal.js';
import { armBudgetRetry, emitAgyBudget, takeBudgetOverflow } from './antigravity-budget-metrics.js';

/** DSH's compaction instruction (~2.6 kB) plus labels and checkpoint framing. */
const SUMMARY_RESERVE_BYTES = 8_000;
/** Estimates count attachments as placeholders; stay a little under the ceiling. */
const ESTIMATE_MARGIN_BYTES = 4_000;
/** Upper bound on summarization calls per recovery. */
const MAX_ROUNDS = 8;

/** Surface nodes with their event and derived model message. */
function surfaceEntries(session) {
	return session.surface.nodes.map((seq) => {
		const event = session.eventAt(seq);
		return { seq, event, message: event === undefined ? null : session.deriveEventMessage(event) };
	});
}

/** Protect the whole admitted turn when it maps to the surface, otherwise use the shared message anchor. */
export function activeTailStart(entries, turnStartSeq) {
	const fallback = activeRequestStart(entries.map((entry) => entry.message));
	if (!Number.isSafeInteger(turnStartSeq)) return fallback;
	// Replacement checkpoint seqs are newer than the turn but occupy the old
	// history's position. Only a new admitted request proves the association.
	const admitted = entries.findIndex(({ seq, event, message }) => seq > turnStartSeq
		&& event?.type !== 'turn/start' && isExplicitUserRequest(message));
	if (admitted < 0) return fallback;
	let start = admitted;
	while (start > 0 && entries[start - 1].seq > turnStartSeq
		&& entries[start - 1].message?.source?.kind !== 'compact-checkpoint') start -= 1;
	return Math.min(start, fallback);
}

function currentTurnStart(session, turn) {
	if (!Number.isSafeInteger(turn)) return undefined;
	const boundary = session.snapshotEvents?.(0).findLast((event) => event.type === 'turn/start' || event.type === 'turn/end');
	return boundary?.type === 'turn/start' && boundary.data?.turn === turn ? boundary.seq : undefined;
}

/** Estimated CLI prompt bytes for the whole surface. */
export function surfaceBytes(entries) {
	return AGY_PROMPT_OVERHEAD_BYTES + estimateMessageBytes(entries.map((entry) => entry.message));
}

/**
 * The oldest history span whose summarization prompt — system head, the span,
 * and DSH's instruction — fits `budget`. The span never reaches the active
 * tail and never ends between a tool call and its results.
 * @returns inclusive surface seqs, or `null` when not even one node fits.
 */
export function chooseCompactionRange(entries, budget = MAX_AGY_PROMPT_BYTES, turnStartSeq) {
	const messages = entries.map((entry) => entry.message);
	const cuts = safeToolCuts(messages);
	const tail = activeTailStart(entries, turnStartSeq);
	const head = messages[0]?.role === 'system' ? estimateMessageBytes([messages[0]]) : 0;
	const room = budget - AGY_PROMPT_OVERHEAD_BYTES - SUMMARY_RESERVE_BYTES - head;
	let first = 0;
	while (first < tail) {
		if (messages[first]?.role === 'system' || !cuts[first]) {
			first += 1;
			continue;
		}
		// A summarized island separated by a system message cannot grow into
		// the next span. Leave its checkpoint intact rather than summarizing it again.
		if (messages[first]?.source?.kind === 'compact-checkpoint' && first + 1 < tail
			&& messages[first + 1]?.role === 'system' && cuts[first + 1]) {
			first += 2;
			continue;
		}
		let end = -1;
		let used = 0;
		for (let index = first; index < tail; index += 1) {
			if (messages[index]?.role === 'system') break;
			used += estimateMessageBytes([messages[index]]);
			if (used > room) break;
			if (cuts[index + 1]) end = index;
		}
		return end < first ? null : { start: entries[first].seq, end: entries[end].seq };
	}
	return null;
}

/**
 * Compact the history until the whole surface fits the route, keeping the
 * active tail verbatim.
 * @returns the number of compactions performed.
 * @throws when the history cannot be brought under the ceiling.
 */
export async function compactHistoryForAgy({ agent, compaction, signal, turn, budget = MAX_AGY_PROMPT_BYTES, chunkBudget, reserveBytes = 0 }) {
	// `budget` is what the conversation prompt must fit (the CLI ceiling);
	// `chunkBudget` is what one summarization prompt may take — larger when the
	// summary is made by a model outside the CLI route (see compaction-model.js).
	const summaryBudget = typeof chunkBudget === 'number' && chunkBudget > 0 ? chunkBudget : budget;
	const session = agent.session;
	// `reserveBytes` is what the session's prompt carries besides the surface —
	// the DSH tool bridge header — so the surface must leave room for it.
	const reserve = Number.isFinite(reserveBytes) && reserveBytes > 0 ? reserveBytes : 0;
	const target = budget - ESTIMATE_MARGIN_BYTES - reserve;
	const initial = surfaceEntries(session);
	const turnStartSeq = currentTurnStart(session, turn);
	const activeStart = activeTailStart(initial, turnStartSeq);
	const protectedEntries = initial.filter((entry, index) => index >= activeStart || entry.message?.role === 'system');
	const protectedSeqs = protectedEntries.map((entry) => entry.seq);
	const protectedBytes = surfaceBytes(protectedEntries) + reserve;
	if (protectedBytes > budget) {
		throw new AgyCliError(`The protected Antigravity CLI turn and instructions need an estimated ${protectedBytes} UTF-8 bytes (limit ${budget}); summarizing earlier history cannot help.`, 'INVALID_REQUEST');
	}
	let rounds = 0;
	for (let entries = initial; surfaceBytes(entries) > target; entries = surfaceEntries(session)) {
		if (rounds >= MAX_ROUNDS) throw new Error(`history still above ${target} bytes after ${MAX_ROUNDS} compactions`);
		signal?.throwIfAborted();
		const range = chooseCompactionRange(entries, summaryBudget, turnStartSeq);
		if (range === null) throw new Error('no history span small enough to summarize through this route (a single message is larger than the route allows)');
		const before = { generation: session.surface.replaceGeneration, bytes: surfaceBytes(entries) };
		await compaction.compactRegion(range.start, range.end, agent, signal);
		signal?.throwIfAborted();
		rounds += 1;
		const nodes = session.surface.nodes;
		// The request being answered must survive verbatim, in place, or the retry
		// would answer something else: fail rather than retry on a mutilated surface.
		if (!protectedSeqs.every((seq) => nodes.includes(seq))) throw new Error('compaction removed part of the current request');
		if (session.surface.replaceGeneration <= before.generation) throw new Error('compaction did not change the history');
		if (session.surface.replaceGeneration !== before.generation + 1) throw new AgyCliError('another replacement occurred during CLI history compaction', 'INVALID_REQUEST');
		if (surfaceBytes(surfaceEntries(session)) >= before.bytes) throw new Error('compaction did not reduce the history');
	}
	return rounds;
}

/**
 * Handle {@link AGY_PROMPT_TOO_LARGE} for `provider`: compact, then retry the
 * step once. Registered with `prepend` and on a code no stock listener knows,
 * so no other recovery acts on this failure.
 * @returns the listener disposer.
 */
export function installAgyOverflowRecovery(ctx, { provider = 'antigravity', budget = MAX_AGY_PROMPT_BYTES, onWarn = () => {}, onBudget, chunkBudgetFor = async () => undefined, reserveFor = (agent) => agyBridgeReserveBytes(agent?.session?.id) } = {}) {
	const tried = new WeakMap();
	return ctx.on('agent/request-error', async (payload, next) => {
		const { agent, turn, step, failure, signal } = payload;
		if (payload.provider !== provider || failure?.code !== AGY_PROMPT_TOO_LARGE) return next();
		const scope = { signal, sessionId: agent?.session?.id };
		const operation = takeBudgetOverflow(scope);
		const attempt = `${turn}:${step}`;
		// One recovery per step: a second refusal after compacting is terminal.
		if (tried.get(agent) === attempt) return undefined;
		tried.set(agent, attempt);
		const started = Date.now();
		const retry = () => {
			armBudgetRetry(scope, operation);
			return { kind: 'retry' };
		};
		const report = (outcome, reasonCode) => {
			emitAgyBudget(onBudget, { transport: 'stream-json', stage: 'cli-recovery', outcome, reasonCode,
				limitBytes: budget, startedAt: started, ...operation });
		};
		// A failure is reported through one more attempt: the adapter finds the
		// note and ends the turn with the real cause (e.g. a 429 with its reset
		// time) without starting agy. That attempt's error is not ours, so the
		// step cannot loop.
		const fail = (error) => {
			const reason = error?.code === 'RATE_LIMIT' || error?.status === 429 ? 'compaction-quota' : 'compaction-failed';
			report('rejected', reason);
			onWarn(`Antigravity CLI history compaction failed (${reason}); the request was not sent`);
			return noteRecoveryFailure(agent?.session?.id, error, signal) ? retry() : undefined;
		};
		const compaction = ctx.get('agentPresets')?.serviceFor?.(agent, 'compaction') ?? ctx.get('compaction');
		if (compaction === undefined) return fail(new Error('no compaction service is available for this agent'));
		try {
			const chunkBudget = await chunkBudgetFor(agent, signal).catch(() => undefined);
			let reserveBytes = 0;
			try { reserveBytes = Number(reserveFor(agent)) || 0; } catch {}
			const rounds = await compactHistoryForAgy({ agent, compaction, signal, turn, budget, chunkBudget, reserveBytes });
			if (rounds === 0) return undefined;
			report('retry', 'compaction-complete');
			return retry();
		} catch (error) {
			if (signal?.aborted) throw error;
			return fail(error);
		}
	}, { prepend: true });
}

/** Same owner as the registered Antigravity adapter, not the optional summarizer. */
export function installAdapterRecovery(ctx, onWarn) {
	ctx.effect(() => {
		const owner = { component: 'subscriptions', provider: 'antigravity', mountId: newMountId() };
		const dispose = installAgyOverflowRecovery(ctx, {
			onWarn, onBudget: agyBudgetLog,
			chunkBudgetFor: async (_agent, signal) => ctx.get('spigCompactionBudget')?.forSummary(signal),
		});
		void lifecycleLog({ event: 'recovery:installed', ...owner });
		return () => {
			dispose();
			void lifecycleLog({ event: 'recovery:disposed', ...owner });
		};
	}, 'spig-dsh-toolkit:subscriptions antigravity overflow recovery');
}
