/**
 * Official Antigravity CLI transport for the `antigravity` route.
 *
 * Nothing here talks to `cloudcode-pa.googleapis.com`: every call runs the
 * user's installed `agy` binary with whatever Google account that binary is
 * already signed in to. No token is copied, refreshed or stored, and no second
 * account is tried when the account is rate limited — a quota error surfaces as
 * a quota error.
 *
 * The CLI's own tools run with full permission: the prompt goes in over
 * stdin and the session workspace is added to the CLI, so the model reads,
 * writes and executes there. This runs outside the DSH sandbox and audit
 * trail by design; use it only for workspaces you trust.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { bridgeHeader, bridgeTag, serializeToolsCompact, shouldBridge } from './antigravity-tool-bridge.js';
import { fastCapabilities, projectFastResults } from './antigravity-fast-mode.js';
import { ANTIGRAVITY_TIMEOUTS, formatTimeoutDiagnostic } from './antigravity-timeouts.js';
import { isSwitchSummaryMessages, switchSummaryHint } from './compaction-switch-wire.js';
import { AGY_TEXT_LIMITS, measureAgyText, utf8Bytes } from './antigravity-budget.js';
import { beginBudgetOperation, emitAgyBudget, noopBudget, noteBudgetOverflow, recordAgyPrompt } from './antigravity-budget-metrics.js';
import { AgyCliError, AGY_PROMPT_OVERHEAD_BYTES, MAX_AGY_PROMPT_BYTES, ROUTE_NOTE, activeRequestStart, buildPrompt, compactionPromptState, emptyBuckets, estimateMessageBytes, finalPrompt, isConclusiveAssistant, isExplicitUserRequest, publicHistoryBytes, renderPrompt, safeToolCuts, splitPrompt } from '../../../src/core/compaction-prompt.js';

export { AGY_PROMPT_OVERHEAD_BYTES, MAX_AGY_PROMPT_BYTES, AgyCliError, activeRequestStart, buildPrompt, estimateMessageBytes, finalPrompt, isConclusiveAssistant, isExplicitUserRequest, publicHistoryBytes, renderPrompt, safeToolCuts, splitPrompt };


/**
 * Permission resources granted to the Antigravity engine: file reads and web
 * reads. Both were verified working on this host.
 */
const ALLOWED_ACTIONS = ['read_file', 'read_url'];

/**
 * Everything else denied, spelled per action.
 *
 * `command` matters most: the CLI's own `run_command` fails on this host with
 * `0xC0000142` (STATUS_DLL_INIT_FAILED) no matter how `agy` is spawned — it
 * returns "No output from the command" every time. When the model needs the
 * shell it retries the broken tool until the turn ends with an empty response
 * (that is the "resposta vazia" bug). An explicit denial answers immediately,
 * so the model stops instead of looping.
 */
const DENIED_ACTIONS = ['write_file', 'command', 'execute_url', 'download_url', 'mcp'];

/** Deny beats ask, and ask beats allow. */
const ROUTE_RULES = {
	permissions: {
		allow: ALLOWED_ACTIONS.map((action) => `${action}(*)`),
		deny: DENIED_ACTIONS.map((action) => `${action}(*)`)
	}
};

/**
 * Policy while the DSH tool bridge is active: every CLI tool denied, reads
 * included. The harness runs the tools (antigravity-tool-bridge.js), so each
 * action shows up in DSH with its sandbox, approval and card; a CLI-side read
 * would be invisible there.
 */
const BRIDGE_RULES = {
	permissions: {
		allow: [],
		deny: [...ALLOWED_ACTIONS, ...DENIED_ACTIONS].map((action) => `${action}(*)`)
	}
};



/**
 * Failure code for "the history makes this prompt too large". Deliberately not
 * DSH's CONTEXT_WINDOW_EXCEEDED: the stock overflow recovery compacts all but
 * the last surface node, which can fold the current request into the summary.
 * The route's own recovery (antigravity-cli-recovery.js) owns this code.
 */
export const AGY_PROMPT_TOO_LARGE = 'ANTIGRAVITY_PROMPT_TOO_LARGE';

/**
 * Why the history compaction for a session failed, kept until the retry the
 * recovery requests reads it, so the turn ends with the real cause (a 429, an
 * oversized message) instead of a generic "must be compacted" refusal.
 */
const recoveryFailures = new WeakMap();
const RECOVERY_NOTE_TTL_MS = 10 * 60_000;

/** One report attempt in the same session and DSH turn; no note survives the turn signal. */
export function noteRecoveryFailure(sessionId, error, signal) {
	if (sessionId == null || signal == null || signal.aborted) return false;
	recoveryFailures.set(signal, {
		sessionId: String(sessionId),
		at: Date.now(),
		code: typeof error?.code === 'string' ? error.code : undefined,
		status: error?.status,
		providerRetryAfterMs: error?.providerRetryAfterMs,
		message: String(error?.message ?? error)
	});
	return true;
}

function takeRecoveryFailure(sessionId, signal) {
	const note = recoveryFailures.get(signal);
	if (note === undefined || note.sessionId !== String(sessionId)) return undefined;
	recoveryFailures.delete(signal);
	return Date.now() - note.at < RECOVERY_NOTE_TTL_MS ? note : undefined;
}

/** The pre-fix behaviour: every CLI tool granted, and no note in the prompt. */
const PERMISSIVE_RULES = { permissions: { allow: ['*'] } };

/**
 * Route-fix state, on by default.
 *
 * The host owns persistence (Settings → Subscriptions) and keeps this flag in
 * step through {@link setAgyRouteFix}; the transport only reads it per call so
 * flipping the switch applies to the next request without a restart.
 */
let agyFixEnabled = true;

/** Turn the shell-free route fix on or off; the host persists the user's choice. */
export function setAgyRouteFix(enabled) {
	agyFixEnabled = enabled !== false;
}

/** Whether the shell-free route fix is currently on. */
export function agyRouteFix() {
	return agyFixEnabled;
}

/**
 * Long-prompt guard state, on by default (Settings → Subscriptions →
 * Antigravity). On: a prompt above {@link MAX_AGY_PROMPT_BYTES} is never sent
 * and the history is compacted instead. Off: the pre-guard behaviour, where agy
 * may silently drop the tail of a long prompt. Read per call.
 */
let agyGuardEnabled = true;

/** Turn the long-prompt guard on or off; the host persists the user's choice. */
export function setAgyPromptGuard(enabled) {
	agyGuardEnabled = enabled !== false;
}

/** Whether the long-prompt guard is currently on. */
export function agyPromptGuard() {
	return agyGuardEnabled;
}

let agyTransportMode = 'compaction';
const agyTransportListeners = new Set();

export function agyTransport() {
	return agyTransportMode;
}

export function setAgyTransport(mode) {
	if (mode !== 'compaction' && mode !== 'acp') throw new TypeError('Unknown Antigravity transport');
	if (mode === agyTransportMode) return;
	agyTransportMode = mode;
	for (const listener of agyTransportListeners) listener(mode);
}

export function onAgyTransportChange(listener) {
	agyTransportListeners.add(listener);
	return () => {
		if (!agyTransportListeners.delete(listener) || agyTransportListeners.size) return;
		bridgeReserves.clear();
		promptReserves.clear();
		versionCache = {};
	};
}

/**
 * DSH tool bridge state, on by default (Settings → Subscriptions →
 * Antigravity). On: a call that carries DSH tools describes them in the prompt
 * and the adapter turns the model's bridge blocks into DSH tool calls. Off: the
 * read-only route. Read per call.
 */
let agyBridgeEnabled = true;

/** Turn the DSH tool bridge on or off; the host persists the user's choice. */
export function setAgyToolBridge(enabled) {
	agyBridgeEnabled = enabled !== false;
	compactionPromptState.bridgeEnabled = agyBridgeEnabled;
}

/** Whether the DSH tool bridge is currently on. */
export function agyToolBridge() {
	return agyBridgeEnabled;
}

// Preference belongs to Google, not to the model, account, or CLI profile.
let fastModeEnabled = false;
export function setAgyFastMode(enabled) { fastModeEnabled = enabled === true; }
export function agyFastMode() { return fastModeEnabled; }

// A chain of tool calls continues with the same header even if the preference
// changes meanwhile. The preceding bridge call is durable across ACP reloads;
// no prompt, session map, or transient agent ID has to be retained.
export function fastModeForRequest({ messages, purpose, fastMode }) {
	if (purpose !== undefined) return false;
	if (typeof fastMode === 'boolean') return fastMode; // pinned fallback / correction
	if (Array.isArray(messages)) {
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i];
			if (m?.role === 'user' && (m.source?.kind ?? 'user') === 'user') break;
			if (m?.role !== 'assistant') continue;
			const id = Array.isArray(m.content) && m.content.find(b => b?.type === 'tool-call')?.id;
			if (typeof id === 'string' && /^agy_(?:tc|fast_(?:call|read|grep|context_\d{1,2}_[0-9a-f]{16}))_[0-9a-f]{12}$/u.test(id)) return id.startsWith('agy_fast_');
			break;
		}
	}
	return agyFastMode();
}

/** Bytes of the last bridge header per session: the recovery reserves them when it compacts. */
const bridgeReserves = new Map();

/** Exact non-surface bytes (system prompt, bridge header, formatting delta) measured on the last CLI prompt per session. */
const promptReserves = new Map();

/** UTF-8 bytes outside the session surface (system prompt, bridge header) that recovery must reserve when compacting. */
export function agyBridgeReserveBytes(sessionId) {
	const key = String(sessionId);
	return Math.max(bridgeReserves.get(key) ?? 0, promptReserves.get(key) ?? 0);
}

/**
 * The bridge for one call, or undefined when the call is not bridged (switch
 * off, no tools, or a summarization). Shared by both transports.
 * @returns `{ tag, header, names, fast?, journal }`.
 */
export function agyBridgeFor(options, { enabled = agyBridgeEnabled, catalogMaxBytes, tag: preferredTag } = {}) {
	const { tools, purpose, sessionId } = options;
	const known = sessionId !== undefined && sessionId !== null;
	if (!shouldBridge({ enabled, tools, purpose })) {
		// A summarization says nothing about the session's own prompts.
		if (purpose !== 'compaction' && known) bridgeReserves.delete(String(sessionId));
		return undefined;
	}
	const catalog = serializeToolsCompact(tools, catalogMaxBytes === undefined ? undefined : { maxBytes: catalogMaxBytes });
	const tag = bridgeTag(sessionId, preferredTag);
	const fast = fastModeForRequest(options) ? fastCapabilities(tools, catalog.names) : undefined;
	const header = bridgeHeader(tag, catalog, fast, options.agySubagent === true);
	if (known) bridgeReserves.set(String(sessionId), Buffer.byteLength(`${header}\n\n`, 'utf8'));
	return { tag, header, names: catalog.names, ...(fast ? { fast } : {}), journal: { tools: catalog.names.length, catalogBytes: catalog.bytes, catalogLevel: catalog.level, overBudget: catalog.overBudget } };
}

const QUOTA = /RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|quota (?:exceeded|reached|exhausted)|rate[ -]?limit|"?code"?\s*[:=]\s*"?429|status"?\s*[:=]\s*"?429|too many requests/i;
const MODEL_ROW = /^([a-z0-9][a-z0-9._-]*)\t(.+)$/u;

/** Quota families the subscription meters, as the CLI names them. */
const QUOTA_SCOPES = ['Gemini Models', 'Claude and GPT models', 'Gemini 4 Argon'];

/**
 * Parse the `/usage` payload into the window shape the panel renders.
 *
 * The CLI reports what is *left*, so a bucket of 0.94 becomes 6% used.
 */
export function parseUsage(payload) {
	const groups = payload?.command?.data?.groups;
	if (!Array.isArray(groups)) return [];
	const windows = [];
	for (const group of groups) {
		const scope = QUOTA_SCOPES.find((name) => name === group?.name);
		if (scope === undefined || !Array.isArray(group?.buckets)) continue;
		for (const bucket of group.buckets) {
			const fraction = typeof bucket?.remaining_fraction === 'number' ? bucket.remaining_fraction : Number.NaN;
			if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
			const label = `${bucket.window ?? ''} ${bucket.name ?? ''}`.toLowerCase();
			const kind = bucket.window === 'weekly' || /week/.test(label) ? 'weekly' : bucket.window === '5h' || /(?:5|five)[ _-]?h/.test(label) ? 'session' : undefined;
			if (kind === undefined) continue;
			const resetsAt = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : Number.NaN;
			windows.push({ kind, scope, usedPercent: (1 - fraction) * 100, ...Number.isFinite(resetsAt) ? { resetsAt } : {} });
		}
	}
	return windows;
}


/** Parse `agy models` stdout; progress lines carry no tab and are skipped. */
export function parseModels(stdout) {
	const rows = [];
	for (const line of String(stdout ?? '').split(/\r?\n/u)) {
		const match = MODEL_ROW.exec(line.trim());
		if (match !== null) rows.push({ id: match[1], name: match[2].trim() });
	}
	return rows;
}




const isInstructionPart = (part) => part.role === 'system' || part.role === 'developer'
	|| part.sourceKind === 'agent-instructions' || part.sourceKind === 'skill-invocation';

function cliPromptFloors(parts, messages, fix, header) {
	const cuts = safeToolCuts(messages);
	let start = activeRequestStart(messages);
	while (start > 0 && !cuts[start]) start -= 1;
	const policy = { ...parts, history: parts.history.filter((part) => part.messageIndex >= start || isInstructionPart(part)) };
	const essential = {
		...policy,
		history: policy.history.filter((part) => isInstructionPart(part) || isExplicitUserRequest(messages[part.messageIndex])),
		context: parts.context.filter(isInstructionPart)
	};
	const size = (candidate) => utf8Bytes(finalPrompt(renderPrompt(candidate), fix, header));
	return { minimumBytes: size(essential), policyBytes: size(policy), hasPrefix: policy.history.length < parts.history.length };
}






export function renderMeasuredPrompt(parts, fix, header) {
	const buckets = emptyBuckets();
	const add = (kind, chunk, counts) => {
		if (counts === undefined) buckets[kind] += utf8Bytes(chunk);
		else for (const key in buckets) buckets[key] += counts[key];
	};
	const prompt = finalPrompt(renderPrompt(parts, add), fix, header, add);
	return { prompt, utf8Buckets: Object.values(buckets).reduce((a, b) => a + b, 0) === utf8Bytes(prompt) ? buckets : 'unknown' };
}

/** Map the CLI's own diagnostic onto the codes DSH already understands. */
export function classifyFailure(output) {
	const detail = String(output ?? '');
	let payload;
	const embedded = /AGY_ERROR:\s*(\{[\s\S]*\})/u.exec(detail)?.[1];
	if (embedded !== undefined) {
		try {
			payload = JSON.parse(embedded);
		} catch {}
	}
	const message = payload?.short_error ?? payload?.message ?? detail.trim().split(/\r?\n/u).filter(Boolean).slice(-3).join(' ');
	if (QUOTA.test(detail)) return new AgyCliError(`Antigravity CLI quota exhausted: ${message}`, 'RATE_LIMIT', { status: 429 });
	if (/UNAUTHENTICATED|PERMISSION_DENIED|"?status"?\s*[:=]\s*401/u.test(detail)) return new AgyCliError(`Antigravity CLI is not signed in: ${message}`, 'AUTH');
	return new AgyCliError(`Antigravity CLI failed: ${message.length > 0 ? message : 'no diagnostic output'}`, payload?.status ?? 'ANTIGRAVITY_CLI');
}

function defaultBin() {
	const configured = process.env.DSH_AGY_BIN?.trim();
	return configured !== undefined && configured.length > 0 ? configured : 'agy';
}

/** Whether a complete stdout line already carries the stream's final `result` event. */
function hasResultLine(stdout) {
	if (!stdout.includes('"result"')) return false;
	const lines = stdout.split('\n');
	lines.pop(); // the last element is an incomplete line (or empty)
	return lines.some((line) => {
		const trimmed = line.trim();
		if (!trimmed.startsWith('{') || !trimmed.includes('"result"')) return false;
		try {
			return JSON.parse(trimmed)?.event === 'result';
		} catch {
			return false;
		}
	});
}

/**
 * One bounded subprocess: it dies with the caller's signal and with a hard cap.
 * When `stdin` is given it is written to the child and the stream is closed.
 * When `doneWhen(stdout)` holds, the call settles at once and the child is
 * terminated: agy 1.5.16 keeps running ~10 minutes after its final result when
 * it works in a git workspace, and nothing it does after the result matters.
 */
function runProcess(spawn, args, { signal, cwd, timeoutMs, stdin, doneWhen }) {
	return new Promise((resolve, reject) => {
		const startedAt = Date.now();
		const child = spawn(args[0], args.slice(1), { cwd, shell: false, windowsHide: true, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		let chunks = 0;
		let lastActivityAt = startedAt;
		let settled = false;
		let timer;
		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', abort);
			fn(value);
		};
		const abort = () => {
			child.kill();
			finish(reject, new AgyCliError('Antigravity CLI call aborted', 'ABORTED'));
		};
		if (signal?.aborted === true) {
			abort();
			return;
		}
		signal?.addEventListener('abort', abort, { once: true });
		timer = setTimeout(() => {
			child.kill();
			const diagnostic = formatTimeoutDiagnostic({ method: 'stream-json', kind: 'total', updates: chunks, lastActivityAt, startedAt });
			finish(reject, new AgyCliError(`Antigravity CLI exceeded ${Math.round(timeoutMs / 1000)}s (${diagnostic})`, 'TIMEOUT', { acpDiagnostic: diagnostic }));
		}, timeoutMs);
		timer.unref?.();
		child.stdout?.setEncoding?.('utf8');
		child.stderr?.setEncoding?.('utf8');
		child.stdout?.on('data', (chunk) => {
			chunks += 1;
			lastActivityAt = Date.now();
			stdout += chunk;
			if (!settled && doneWhen?.(stdout)) {
				finish(resolve, { stdout, stderr });
				try {
					child.kill();
				} catch {}
			}
		});
		child.stderr?.on('data', (chunk) => { stderr += chunk; });
		if (stdin !== undefined) {
			child.stdin?.on('error', () => void 0);
			child.stdin?.end(stdin);
		}
		child.on('error', (error) => finish(reject, new AgyCliError(`Antigravity CLI could not start (${args[0]}): ${error.message}`, 'NO_ADAPTER')));
		child.on('close', (code) => {
			if (code === 0) finish(resolve, { stdout, stderr });
			else finish(reject, classifyFailure(`${stderr}\n${stdout}`));
		});
	});
}

/** One NDJSON turn for `--input-format stream-json`. */
const streamTurn = (prompt) => JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });

/**
 * Opt-in call journal, for the day a reply does not match the request.
 *
 * Set `DSH_AGY_DEBUG=1` to append one JSON line per call with the prompt size,
 * the last 200 characters of what was actually sent, and the shape of the
 * answer. Disabled by default, and every failure is swallowed: a diagnostic
 * must never break a call.
 */
/**
 * TOOLKIT DIVERGENCE: besides `DSH_AGY_DEBUG=1`, the journal also turns on when
 * `$DSH_HOME/plugins/subscriptions/agy-debug.flag` exists, because the
 * supervised host inherits a frozen environment from its long-lived launcher.
 * `DSH_AGY_DEBUG=0` forces it off. With the flag, the default log sits next to it.
 */
function agyDebugDir() {
	return join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'plugins', 'subscriptions');
}

export function agyDebugEnabled() {
	const env = process.env.DSH_AGY_DEBUG?.trim();
	if (env === '1') return true;
	if (env === '0') return false;
	try { return existsSync(join(agyDebugDir(), 'agy-debug.flag')); } catch { return false; }
}

export async function debugLog(record) {
	if (!agyDebugEnabled()) return;
	try {
		const fallback = process.env.DSH_AGY_DEBUG?.trim() === '1' ? join(tmpdir(), 'dsh-agy-debug.log') : join(agyDebugDir(), 'agy-debug.log');
		const file = process.env.DSH_AGY_DEBUG_LOG?.trim() || fallback;
		await appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8');
	} catch {}
}

/** Flatten a `--output-format stream-json` transcript into the single result record. */
function parseStreamResult(stdout) {
	let result;
	for (const line of String(stdout ?? '').split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (!trimmed.startsWith('{')) continue;
		let event;
		try {
			event = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (event?.event === 'result' && event.result !== undefined) result = event.result;
	}
	if (result === undefined) throw new AgyCliError('Antigravity CLI returned no result event in its stream', 'EMPTY_RESPONSE');
	return result;
}

/**
 * Build the transport the `antigravity` adapter uses.
 * @param options - spawn implementation, binary name, time limits, and the
 *   route-fix reader; injectable for tests.
 */
export function createAgy({ spawn = nodeSpawn, bin = defaultBin(), timeoutMs = ANTIGRAVITY_TIMEOUTS.cliTotalMaxMs, modelsTimeoutMs = ANTIGRAVITY_TIMEOUTS.auxiliaryMs, fixOf = () => agyFixEnabled, guardOf = () => agyGuardEnabled, bridgeOf = () => agyBridgeEnabled, catalogMaxBytes, onBudget = noopBudget, onMetrics } = {}) {
	let listed;
	let listedAt = 0;
	async function listModels({ signal } = {}) {
		if (listed !== undefined && Date.now() - listedAt < 60_000) return listed;
		const { stdout } = await runProcess(spawn, [bin, 'models'], { signal, timeoutMs: modelsTimeoutMs });
		const rows = parseModels(stdout);
		if (rows.length === 0) {
			listed = undefined;
			throw new AgyCliError('Antigravity CLI listed no models; check that agy is signed in', 'NO_ADAPTER');
		}
		listed = rows;
		listedAt = Date.now();
		return rows;
	}
	async function run(options) {
		const { model, messages, system, signal, workspaceDir, purpose, sessionId } = options;
		const startedAt = Date.now();
		const fix = fixOf() !== false;
		const guard = guardOf() !== false;
		const journal = { model, fix, guard, purpose, workspaceDir };
		const operation = options.budgetOperation ?? beginBudgetOperation(options);
		const { requestCorrelation } = operation;
		let fastSavedBytes;
		const budgetEvent = (outcome, reasonCode, { fullTextBytes, essentialBytes, policyBytes, deliveredTextBytes = 0, retryAttempt = operation.retryAttempt, utf8Buckets = 'unknown' } = {}) =>
			emitAgyBudget(onBudget, { transport: 'stream-json', stage: 'cli-prompt', outcome, reasonCode, limitBytes: MAX_AGY_PROMPT_BYTES,
				fullTextBytes, essentialBytes, policyBytes, deliveredTextBytes, fastSavedBytes, retryAttempt, startedAt, utf8Buckets, requestCorrelation });
		let tmp, sentBytes;
		try {
			signal?.throwIfAborted();
			const failed = purpose === undefined && takeRecoveryFailure(sessionId, signal);
			if (failed) {
				const quota = failed.code === 'RATE_LIMIT' || failed.status === 429;
				budgetEvent('rejected', quota ? 'compaction-quota' : 'compaction-failed', { retryAttempt: Math.max(1, operation.retryAttempt) });
				const cause = `The conversation history could not be compacted to fit this route: ${failed.message}. Any summary already made was kept. Nothing was sent.`;
				throw quota
					? new AgyCliError(cause, 'RATE_LIMIT', { status: failed.status ?? 429, providerRetryAfterMs: failed.providerRetryAfterMs })
					: new AgyCliError(cause, 'INVALID_REQUEST');
			}
			// DSH tools go through the bridge: described in a header that replaces
			// the read-only note, executed by DSH when the model asks for them.
			const bridge = agyBridgeFor(options, { enabled: bridgeOf() !== false, catalogMaxBytes });
			if (bridge !== undefined) journal.bridge = bridge.journal;
			const projected = projectFastResults(Array.from(messages ?? []), bridge);
			const list = projected.messages;
			fastSavedBytes = projected.fastSavedBytes;
			const parts = splitPrompt({ messages: list, system }, { bridge, measure: true });
			let { prompt, utf8Buckets } = renderMeasuredPrompt(parts, fix, bridge?.header);
			const { textBytes: stockBytes, limitBytes, fits } = measureAgyText(prompt, 'stream-json');
			let textBytes = stockBytes;
			if (fits && purpose === 'compaction' && isSwitchSummaryMessages(messages) && Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0) {
				// agy has no maxTokens flag. The hint is expendable; history and the
				// normal input guard are not. Price the full rendered text, not NDJSON.
				const hint = switchSummaryHint(options.maxTokens);
				const hintBytes = utf8Bytes(hint);
				if (stockBytes + hintBytes <= limitBytes) {
					prompt += hint;
					textBytes += hintBytes;
					utf8Buckets.injected += hintBytes;
				}
			}
			journal.promptBytes = textBytes;
			if (!guard && !fits) journal.budgetOutcome = 'bypass-configured';
			if (purpose !== 'compaction' && sessionId !== undefined && sessionId !== null) {
				const nonSurface = Math.max(0, journal.promptBytes - AGY_PROMPT_OVERHEAD_BYTES - estimateMessageBytes(messages));
				promptReserves.set(String(sessionId), nonSurface);
			}
			// Measured on the exact text that would go to stdin, before anything
			// starts: a prompt over the ceiling is never sent, never cut.
			if (guard && !fits) {
				const detail = `Antigravity CLI prompt is ${textBytes} UTF-8 bytes; this route sends at most ${limitBytes} because agy silently drops the tail of a longer message. Nothing was sent.`;
				if (purpose === 'compaction') {
					budgetEvent('rejected', 'compaction-input-over-limit', { fullTextBytes: textBytes, utf8Buckets });
					throw new AgyCliError(`${detail} The history region chosen for summarization does not fit this route.`, 'INVALID_REQUEST');
				}
				const { minimumBytes, policyBytes, hasPrefix } = cliPromptFloors(parts, list, fix, bridge?.header);
				if (minimumBytes > limitBytes) {
					budgetEvent('rejected', 'essential-over-limit', { fullTextBytes: textBytes, essentialBytes: minimumBytes, policyBytes, utf8Buckets });
					throw new AgyCliError(`${detail} The current request with its instructions alone is ${minimumBytes} UTF-8 bytes, so compacting the history cannot help: shorten the request or use another route.`, 'INVALID_REQUEST');
				}
				if (policyBytes > limitBytes || !hasPrefix) {
					budgetEvent('rejected', 'active-trajectory-over-limit', { fullTextBytes: textBytes, essentialBytes: minimumBytes, policyBytes, utf8Buckets });
					throw new AgyCliError(`${detail} The active trajectory requires ${policyBytes} UTF-8 bytes under CLI policy (essential text: ${minimumBytes}); there is no recoverable history reduction. Use another route or start a smaller task.`, 'INVALID_REQUEST');
				}
				if (!options.bridgeCorrection) noteBudgetOverflow(options, operation);
				budgetEvent('rejected', 'compaction-required', { fullTextBytes: textBytes, essentialBytes: minimumBytes, policyBytes, utf8Buckets });
				throw new AgyCliError(`${detail} The conversation history must be compacted first.`, AGY_PROMPT_TOO_LARGE, { promptBytes: journal.promptBytes, minimumBytes });
			}
			tmp = await mkdtemp(join(tmpdir(), 'dsh-agy-'));
			// Neither big payload touches argv: Windows caps a command line near
			// 32 KB, and a long session overflows it (spawn ENAMETOOLONG) before the
			// model is ever reached. The prompt goes in as one NDJSON turn on stdin;
			// the policy goes in a file inside this call's temp directory.
			const settingsPath = join(tmp, 'settings.json');
			await writeFile(settingsPath, JSON.stringify(bridge !== undefined ? BRIDGE_RULES : fix ? ROUTE_RULES : PERMISSIVE_RULES), 'utf8');
			const args = [bin, '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', model, '--settings', settingsPath];
			// The CLI works where the session works: with a workspace, run there
			// and register it, so relative paths resolve to the repo instead of
			// the temp directory. Without one, fall back to the temp directory.
			let cwd = tmp;
			if (typeof workspaceDir === 'string' && workspaceDir.length > 0) {
				args.push('--add-dir', workspaceDir);
				cwd = workspaceDir;
			}
			sentBytes = textBytes;
			budgetEvent(fits ? 'normal' : 'bypass', fits ? 'fits' : 'guard-disabled', { fullTextBytes: textBytes, deliveredTextBytes: textBytes, utf8Buckets });
			const started = performance.now();
			const { stdout, stderr } = await runProcess(spawn, args, { signal, cwd, timeoutMs, stdin: `${streamTurn(prompt)}\n`, doneWhen: hasResultLine });
			const payload = parseStreamResult(stdout);
			if (payload.status !== undefined && payload.status !== 'SUCCESS') {
				const reason = [payload.error, payload.response, stderr].filter((part) => typeof part === 'string' && part.trim().length > 0).join('\n').trim();
				const classified = classifyFailure(reason);
				// Quota and sign-in failures keep their codes (a quota error must not read as a generic failure).
				if (classified.code === 'RATE_LIMIT' || classified.code === 'AUTH') throw classified;
				throw new AgyCliError(`Antigravity CLI reported ${payload.status}: ${payload.error ?? payload.response ?? ''}`, 'ANTIGRAVITY_CLI');
			}
			const text = typeof payload.response === 'string' ? payload.response : '';
			if (text.trim().length === 0) throw new AgyCliError('Antigravity CLI returned an empty answer', 'EMPTY_RESPONSE');
			const usage = payload.usage;
			recordAgyPrompt(onMetrics, 'cli', options, bridge, textBytes, started, usage && {
				inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cacheReadTokens: usage.cache_read_tokens
			}, projected);
			await debugLog({ ...journal, ms: Date.now() - startedAt, responseBytes: Buffer.byteLength(text, 'utf8') });
			return {
				text,
				...(bridge === undefined ? {} : { bridge: { tag: bridge.tag, tools: bridge.names, ...(bridge.fast ? { fast: bridge.fast } : {}) } }),
				...(usage === undefined ? {} : { usage: {
					inputTokens: usage.input_tokens ?? 0,
					outputTokens: usage.output_tokens ?? 0,
					...(usage.total_tokens === undefined ? {} : { totalTokens: usage.total_tokens }),
					...(usage.cache_read_tokens ? { cacheReadTokens: usage.cache_read_tokens } : {}),
					...(usage.thinking_tokens ? { reasoningTokens: usage.thinking_tokens } : {})
				} })
			};
		} catch (error) {
			if (purpose === 'compaction' && error?.code === 'RATE_LIMIT' && sentBytes !== undefined) {
				budgetEvent('rejected', 'compaction-quota', { fullTextBytes: sentBytes, deliveredTextBytes: sentBytes });
			}
			const code = [AGY_PROMPT_TOO_LARGE, 'ABORTED', 'AUTH', 'EMPTY_REQUEST', 'EMPTY_RESPONSE', 'INVALID_REQUEST',
				'NO_ADAPTER', 'RATE_LIMIT', 'TIMEOUT', 'UNSUPPORTED_CONTENT'].includes(error?.code) ? error.code : 'ANTIGRAVITY_CLI';
			await debugLog({ ...journal, ms: Date.now() - startedAt, failure: { code } });
			throw error;
		} finally {
			if (tmp !== undefined) await rm(tmp, { recursive: true, force: true }).catch(() => {});
		}
	}
	async function usage({ signal } = {}) {
		const { stdout } = await runProcess(spawn, [bin, '-p', '/usage', '--output-format', 'json'], { signal, timeoutMs: modelsTimeoutMs });
		let payload;
		try {
			payload = JSON.parse(stdout.trim());
		} catch {
			throw new AgyCliError('Antigravity CLI returned no parsable quota report', 'EMPTY_RESPONSE');
		}
		const windows = parseUsage(payload);
		if (windows.length === 0) throw new AgyCliError('Antigravity CLI reported no quota windows', 'EMPTY_RESPONSE');
		return windows;
	}

	async function version({ signal } = {}) {
		const { stdout, stderr } = await runProcess(spawn, [bin, '--version'], { signal, timeoutMs: modelsTimeoutMs });
		const line = `${stdout}\n${stderr}`.split(/\r?\n/u).map((part) => part.trim()).find((part) => /^\d+\.\d+/u.test(part));
		if (line === undefined) throw new AgyCliError('Antigravity CLI reported no version', 'EMPTY_RESPONSE');
		return line;
	}

	return { listModels, run, usage, version };
}

let shared;
const transport = () => (shared ??= createAgy());

/** The transport calls the adapter uses; created on first call. */
export const listAgyModels = (options) => transport().listModels(options);
export const runAgy = (options) => transport().run(options);
export const readAgyUsage = (options) => transport().usage(options);

/** Keep late version results confined to the generation that requested them. */
let versionCache = {};
export async function readAgyVersion(options) {
	const cache = versionCache;
	return cache.value ??= await transport().version(options).catch(() => undefined);
}
