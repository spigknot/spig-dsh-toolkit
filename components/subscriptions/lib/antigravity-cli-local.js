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
import { ANTIGRAVITY_TIMEOUTS, formatTimeoutDiagnostic } from './antigravity-timeouts.js';
import { AGY_TEXT_LIMITS, measureAgyText, utf8Bytes } from './antigravity-budget.js';
import { createRequestCorrelation, emitAgyBudget, noopBudget } from './antigravity-budget-metrics.js';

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

/** Stated up front so the model does not spend the turn rediscovering the denials. */
const ROUTE_NOTE = 'Route note: this Antigravity route cannot run shell commands or write files — those permissions are denied. Read the files you need and answer in text.';

/**
 * Largest prompt, in UTF-8 bytes, this route hands to `agy`.
 *
 * agy 1.5.16 accepts a longer stream-json turn and records it whole, but the
 * representation it generates from keeps only the first ~192,000 bytes and
 * marks the rest `<truncated N bytes>` — still reporting SUCCESS. The cut tail
 * is where the current request lives, so a longer prompt produced answers to an
 * older topic. This is a conservative ceiling below the observed cut, not the
 * model's token window and not a documented limit: re-measure when agy changes.
 */
export const MAX_AGY_PROMPT_BYTES = AGY_TEXT_LIMITS['stream-json'];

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
	return () => { agyTransportListeners.delete(listener); };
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
}

/** Whether the DSH tool bridge is currently on. */
export function agyToolBridge() {
	return agyBridgeEnabled;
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
 * @returns `{ tag, header, names, journal }`.
 */
export function agyBridgeFor({ tools, purpose, sessionId }, { enabled = agyBridgeEnabled, catalogMaxBytes, tag: preferredTag } = {}) {
	const known = sessionId !== undefined && sessionId !== null;
	if (!shouldBridge({ enabled, tools, purpose })) {
		// A summarization says nothing about the session's own prompts.
		if (purpose !== 'compaction' && known) bridgeReserves.delete(String(sessionId));
		return undefined;
	}
	const catalog = serializeToolsCompact(tools, catalogMaxBytes === undefined ? undefined : { maxBytes: catalogMaxBytes });
	const tag = bridgeTag(sessionId, preferredTag);
	const header = bridgeHeader(tag, catalog);
	if (known) bridgeReserves.set(String(sessionId), Buffer.byteLength(`${header}\n\n`, 'utf8'));
	return { tag, header, names: catalog.names, journal: { tools: catalog.names.length, catalogBytes: catalog.bytes, catalogLevel: catalog.level, overBudget: catalog.overBudget } };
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

/** A CLI failure carrying a stable code so DSH can classify it. */
export class AgyCliError extends Error {
	constructor(message, code = 'ANTIGRAVITY_CLI', extra = {}) {
		super(message);
		this.name = 'AgyCliError';
		this.code = code;
		Object.assign(this, extra);
	}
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

/** Flatten one tool-result block; only text can be carried by a text prompt. */
function toolResultText(block) {
	const content = Array.isArray(block?.content) ? block.content : typeof block?.content === 'string' ? [{ type: 'text', text: block.content }] : [];
	const texts = [];
	for (const part of content) {
		if (part?.type !== 'text') throw new AgyCliError(`Antigravity CLI route is text-only and cannot send a ${String(part?.type)} block inside a tool result`, 'UNSUPPORTED_CONTENT');
		texts.push(part.text);
	}
	return texts.join('\n');
}

/**
 * User-role messages DSH injects as context rather than as a request, by the
 * `source.kind` their producer stamps on them (never by their text: a person may
 * quote `<system-reminder>` in a real request). Anything else that arrives as a
 * user message — the person, a retry, a goal round, a subagent report, a
 * schedule, an auxiliary instruction without a source — is a request.
 */
const CONTEXT_SOURCES = new Set([
	'runtime-context', 'time-context', 'model-selection', 'agent-instructions',
	'skill-catalog', 'skill-invocation', 'compact-checkpoint'
]);
const LABELS = { system: 'System', developer: 'Developer', assistant: 'Assistant', tool: 'Tool result', user: 'User', context: 'Context' };
const RETRY_REQUEST = 'Retry the last request: the previous attempt did not complete. Answer the most recent request above.';
const TOOL_CONTINUATION = 'Continue the task from the tool results above and answer the most recent request.';
const bridgeContinuation = (tag) => `Continue the task from the tool results above: call more tools if you still need them (using <${tag}>{"name":"TOOL_NAME","arguments":{...}}</${tag}> blocks, never built-in CLI tools), otherwise answer the most recent request.`;
/** Same length as a real tag, so estimates match what is sent. */
const ESTIMATE_BRIDGE = { tag: 'dsh_tc_000000000000' };

/** Placeholder size used when estimating a message whose attachment DSH projects to text later. */
const ATTACHMENT_ESTIMATE = '[attachment reference]'.padEnd(400, ' ');

/** One past call in the bridge format, so the model sees its own protocol in the history. */
function bridgeCallText(block, tag) {
	let args = block.arguments ?? {};
	if (typeof args === 'string') {
		try {
			args = JSON.parse(args);
		} catch {}
	}
	return `<${tag}>${JSON.stringify({ id: String(block.id ?? ''), name: block.name, arguments: args })}</${tag}>`;
}

/** A tool result as the bridge shows it: call id, tool name and failure flag, then the text. */
function bridgeResultText(id, isError, content, names) {
	const parts = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : [];
	const texts = parts.map((part) => part?.type === 'text' ? part.text : `[${String(part?.type)} omitted: this route carries text only]`);
	const name = names?.get(String(id));
	return `[id=${String(id)}${name === undefined ? '' : ` name=${name}`}${isError === true ? ' ERROR' : ''}]\n${texts.join('\n')}`;
}

function messageText(message, { estimate = false, bridge, names } = {}) {
	const blocks = Array.isArray(message?.content) ? message.content : typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : [];
	if (bridge !== undefined && message?.role === 'tool' && message.toolCallId !== undefined) return bridgeResultText(message.toolCallId, message.isError, blocks, names);
	const texts = [];
	for (const block of blocks) {
		const type = block?.type;
		if (bridge !== undefined && type === 'tool-call' && message?.role === 'assistant') {
			texts.push(bridgeCallText(block, bridge.tag));
			continue;
		}
		if (bridge !== undefined && type === 'tool-result') {
			texts.push(bridgeResultText(block.toolCallId, block.isError, block.content, names));
			continue;
		}
		// Reasoning is model scaffolding and a tool call is an instruction to an
		// executor: neither is conversation content, so a history that carries them
		// (every mid-session model switch does) must not fail here.
		if (type === 'reasoning' || type === 'tool-call' || type === 'tool-addition' || type === 'tool-removal') continue;
		if (type === 'tool-result') {
			const text = toolResultText(block);
			if (text.length > 0) texts.push(text);
			continue;
		}
		if (type === 'text') {
			texts.push(block.text);
			continue;
		}
		if (estimate && (type === 'file' || type === 'image')) {
			texts.push(ATTACHMENT_ESTIMATE);
			continue;
		}
		throw new AgyCliError(`Antigravity CLI route is text-only and cannot send a ${String(type)} block`, 'UNSUPPORTED_CONTENT');
	}
	return texts.join('\n');
}

function userKind(message) {
	return CONTEXT_SOURCES.has(message?.source?.kind) ? 'context' : 'user';
}

export function isConclusiveAssistant(message) {
	if (message?.role !== 'assistant') return false;
	const { content } = message;
	return typeof content === 'string' ? content.trim().length > 0
		: Array.isArray(content) && !content.some((block) => block?.type === 'tool-call')
			&& content.some((block) => block?.type === 'text' && block.text?.trim());
}

export function isExplicitUserRequest(message) {
	return message?.role === 'user' && userKind(message) === 'user';
}

// These are actionable when rendering a prompt, but do not prove that a
// new human request superseded the one that started the active trajectory.
const CONTINUATION_SOURCES = new Set([
	'subagent-settled', 'tool-jobs', 'agent-message', 'schedule', 'user-approval', 'goal', 'tool-goal',
]);

function isInitiatingRequest(message) {
	return isExplicitUserRequest(message) && !CONTINUATION_SOURCES.has(message.source?.kind);
}

function isEmptyRetry(message) {
	return message?.source?.kind === 'retry' && !messageText(message, { estimate: true }).trim();
}

/** A cut at index i is legal only if no tool-call/result interval crosses it. */
export function safeToolCuts(messages) {
	const spans = new Map();
	let assistantIndex = 0;
	const delta = Array(messages.length + 2).fill(0);
	const cross = (start, end) => { delta[start + 1] += 1; delta[end + 1] -= 1; };
	const observe = (id, index, field) => {
		if (id === undefined || id === null || id === '') {
			cross(field === 'call' ? index : assistantIndex, messages.length);
			return;
		}
		let span = spans.get(id);
		if (span === undefined) spans.set(id, span = { first: index, last: index });
		span.last = index;
		span[field] = true;
	};
	messages.forEach((message, index) => {
		if (message?.role === 'assistant') assistantIndex = index;
		if (message?.role === 'tool' && message.toolCallId !== undefined) observe(message.toolCallId, index, 'result');
		if (!Array.isArray(message?.content)) return;
		for (const block of message.content) {
			if (message.role === 'assistant' && block?.type === 'tool-call') observe(block.id, index, 'call');
			if (block?.type === 'tool-result') observe(block.toolCallId ?? message.toolCallId, index, 'result');
		}
	});
	for (const { first, last, call, result } of spans.values()) {
		if (call && result) cross(first, last);
		else if (call) cross(first, messages.length);
		else cross(0, last);
	}
	let open = 0;
	return delta.slice(0, messages.length + 1).map((change) => (open += change) === 0);
}

/** Shared conservative anchor when the projected messages have no turn markers. */
export function activeRequestStart(messages) {
	const boundary = messages.findLastIndex(isConclusiveAssistant) + 1;
	const firstRequest = messages.findIndex((message, index) => index >= boundary && isInitiatingRequest(message));
	if (firstRequest !== -1 && !isEmptyRetry(messages[firstRequest])) return boundary;
	// An empty retry or tool continuation still depends on the initiating request,
	// even if it sits behind a text-only assistant message.
	for (let index = boundary - 1; index >= 0; index -= 1) {
		if (isInitiatingRequest(messages[index]) && !isEmptyRetry(messages[index])) return index;
	}
	return 0;
}

/**
 * Split a DSH request into the history and the active tail.
 *
 * The tail is every message after the last assistant answer: what this call
 * must respond to, plus the context DSH admitted with it. Its request messages
 * are rendered last, after that context, so the CLI never sees a timestamp,
 * model-switch notice or runtime block in the place of the request.
 */
export function splitPrompt({ messages, system }, options) {
	const list = Array.from(messages ?? []);
	if (options?.bridge !== undefined && options.names === undefined) {
		// Tool results carry only their call id; name them from the calls.
		const names = new Map();
		for (const message of list) {
			if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
			for (const block of message.content) if (block?.type === 'tool-call') names.set(String(block.id), block.name);
		}
		options = { ...options, names };
	}
	let lastAnswer = -1;
	for (let index = list.length - 1; index >= 0; index -= 1) {
		if (list[index]?.role === 'assistant') {
			lastAnswer = index;
			break;
		}
	}
	const head = [];
	const history = [];
	const context = [];
	const requests = [];
	let lastRequestEmpty = false;
	let turn = 0;
	let turnAnswered = false;
	let activeTurn = Infinity;
	list.forEach((message, index) => {
		const role = message?.role;
		const text = messageText(message, options);
		const realUser = isExplicitUserRequest(message);
		// Delivery metadata only: do not split a user/tool/assistant sequence at a
		// tool-call assistant message or between unanswered requests.
		if (realUser && turnAnswered) {
			turn += 1;
			turnAnswered = false;
		}
		if (isConclusiveAssistant(message)) {
			turnAnswered = true;
		}
		// `role` and `sourceKind` are delivery metadata for the ACP budget planner
		// (antigravity-context-delivery.js); renderPrompt reads only label and text.
		if (index === 0 && role === 'system') {
			if (text.trim().length > 0) head.push({ label: LABELS.system, text, role });
			return;
		}
		if (index <= lastAnswer) {
			if (text.trim().length > 0) history.push({ label: role === 'user' ? LABELS[userKind(message)] : LABELS[role] ?? LABELS.user, text, turn, messageIndex: index, sourceKind: message?.source?.kind, tool: role === 'tool', role });
			return;
		}
		if (realUser || role === 'tool') activeTurn = Math.min(activeTurn, turn);
		if (realUser) {
			const request = message?.source?.kind === 'retry' && text.trim().length === 0 ? RETRY_REQUEST : text;
			lastRequestEmpty = request.trim().length === 0;
			if (!lastRequestEmpty) requests.push({ label: LABELS.user, text: request, retry: message?.source?.kind === 'retry' && text.trim().length === 0 });
			return;
		}
		if (text.trim().length > 0) context.push({ label: role === 'user' ? LABELS.context : LABELS[role] ?? LABELS.context, text, tool: role === 'tool', role, sourceKind: message?.source?.kind });
	});
	if (lastRequestEmpty) throw new AgyCliError('Antigravity CLI route received an empty request; nothing was sent', 'EMPTY_REQUEST');
	if (requests.length === 0) {
		if (!context.some((part) => part.tool)) throw new AgyCliError('Antigravity CLI route has no request after the last answer (only harness context); nothing was sent', 'EMPTY_REQUEST');
		requests.push({ label: LABELS.user, text: options?.bridge === undefined ? TOOL_CONTINUATION : bridgeContinuation(options.bridge.tag) });
	}
	const instructions = typeof system === 'string' ? system.trim() : '';
	return { instructions, head, history, context, requests, activeTurn };
}

export function renderPrompt({ instructions, head, history, context, requests }) {
	const parts = [...head, ...history, ...context, ...requests];
	// One request and nothing else goes verbatim, so the CLI answers the prompt and not a transcript.
	if (parts.length === 1) return instructions.length === 0 ? parts[0].text : `${instructions}\n\n${parts[0].text}`;
	const transcript = parts.map((part) => `${part.label}: ${part.text}`).join('\n\n');
	return instructions.length === 0 ? transcript : `System instructions:\n${instructions}\n\n${transcript}`;
}

/** Flatten a DSH request into one prompt whose last part is the request this call must answer. */
export function buildPrompt(request, bridge) {
	return renderPrompt(splitPrompt(request, bridge === undefined ? undefined : { bridge }));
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

/**
 * Wrap a prompt the way {@link createAgy} sends it: the bridge header when DSH
 * tools are bridged (it replaces the read-only note), else the note when the
 * route fix is on.
 */
export function finalPrompt(text, fix, header) {
	if (typeof header === 'string' && header.length > 0) return `${header}\n\n${text}`;
	return fix ? `${ROUTE_NOTE}\n\n${text}` : text;
}

/**
 * Estimate the UTF-8 bytes these messages add to a CLI prompt, whatever their
 * order. File and image blocks, which DSH projects to short text references at
 * dispatch, count as a fixed placeholder. Used to size a compaction region so
 * the summarization call itself stays within {@link MAX_AGY_PROMPT_BYTES}.
 */
export function estimateMessageBytes(messages) {
	let total = 0;
	for (const message of messages ?? []) {
		if (message === null || message === undefined) continue;
		const text = messageText(message, { estimate: true, bridge: agyBridgeEnabled ? ESTIMATE_BRIDGE : undefined });
		if (text.trim().length > 0) total += Buffer.byteLength(`Context: ${text}\n\n`, 'utf8');
	}
	return total;
}

/** Bytes of the route note and framing every CLI prompt carries. */
export const AGY_PROMPT_OVERHEAD_BYTES = Buffer.byteLength(`${ROUTE_NOTE}\n\nSystem instructions:\n\n\n`, 'utf8');

/**
 * Partition a prompt into UTF-8 buckets without double-counting.
 * `totalBytes` is the exact rendered prompt size; `framing` is the remainder
 * (labels, separators, route note), clamped to zero. Categories measure the
 * same serialization the route sends (bridge format when `bridge` is given).
 */
export function measurePromptBuckets(messages, { system = '', bridge, bridgeHeader = '', totalBytes } = {}) {
	const buckets = { system: 0, bridge: 0, user: 0, assistantText: 0, callRecords: 0, toolResults: 0, injected: 0, framing: 0 };
	if (typeof system === 'string' && system.trim().length > 0) buckets.system += Buffer.byteLength(system, 'utf8');
	if (typeof bridgeHeader === 'string' && bridgeHeader.length > 0) buckets.bridge += Buffer.byteLength(bridgeHeader, 'utf8');
	const bridgeForMeasure = bridge === undefined ? undefined : (bridge?.tag !== undefined ? bridge : ESTIMATE_BRIDGE);
	for (const message of messages ?? []) {
		if (message === null || message === undefined) continue;
		const role = message?.role;
		if (role === 'system' || role === 'developer') {
			try {
				const text = messageText(message, { estimate: true });
				if (text.trim().length > 0) buckets.system += Buffer.byteLength(text, 'utf8');
			} catch {}
			continue;
		}
		if (role === 'assistant') {
			const content = message?.content;
			if (typeof content === 'string') {
				if (content.trim().length > 0) buckets.assistantText += Buffer.byteLength(content, 'utf8');
				continue;
			}
			if (Array.isArray(content)) {
				for (const block of content) {
					if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
						buckets.assistantText += Buffer.byteLength(block.text, 'utf8');
					} else if (block?.type === 'tool-call') {
						try {
							const text = bridgeForMeasure !== undefined && message?.role === 'assistant'
								? bridgeCallText(block, bridgeForMeasure.tag)
								: JSON.stringify({ id: String(block.id ?? ''), name: block.name, arguments: block.arguments ?? {} });
							buckets.callRecords += Buffer.byteLength(text, 'utf8');
						} catch {}
					}
				}
				continue;
			}
			continue;
		}
		if (role === 'tool') {
			try {
				const text = messageText(message, { estimate: true, bridge: bridgeForMeasure, names: bridge?.names });
				if (text.length > 0) buckets.toolResults += Buffer.byteLength(text, 'utf8');
			} catch {}
			continue;
		}
		if (role === 'user') {
			const contextual = CONTEXT_SOURCES.has(message?.source?.kind);
			const content = message?.content;
			if (typeof content === 'string') {
				if (content.trim().length > 0) buckets[contextual ? 'injected' : 'user'] += Buffer.byteLength(content, 'utf8');
				continue;
			}
			if (Array.isArray(content)) {
				for (const block of content) {
					if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
						buckets[contextual ? 'injected' : 'user'] += Buffer.byteLength(block.text, 'utf8');
					} else if (block?.type === 'tool-result') {
						try {
							const text = toolResultText(block);
							if (text.length > 0) buckets.toolResults += Buffer.byteLength(text, 'utf8');
						} catch {}
					} else if (block?.type === 'file' || block?.type === 'image') {
						buckets.injected += Buffer.byteLength(ATTACHMENT_ESTIMATE, 'utf8');
					}
				}
				continue;
			}
			try {
				const text = messageText(message, { estimate: true });
				if (text.trim().length > 0) buckets[contextual ? 'injected' : 'user'] += Buffer.byteLength(text, 'utf8');
			} catch {}
			continue;
		}
	}
	if (Number.isSafeInteger(totalBytes) && totalBytes >= 0) {
		const known = buckets.system + buckets.bridge + buckets.user + buckets.assistantText + buckets.callRecords + buckets.toolResults + buckets.injected;
		buckets.framing = Math.max(0, totalBytes - known);
	}
	return buckets;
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
export function createAgy({ spawn = nodeSpawn, bin = defaultBin(), timeoutMs = ANTIGRAVITY_TIMEOUTS.cliTotalMaxMs, modelsTimeoutMs = ANTIGRAVITY_TIMEOUTS.auxiliaryMs, fixOf = () => agyFixEnabled, guardOf = () => agyGuardEnabled, bridgeOf = () => agyBridgeEnabled, catalogMaxBytes, onBudget = noopBudget } = {}) {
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
	async function run({ model, messages, system, signal, workspaceDir, purpose, sessionId, tools }) {
		const startedAt = Date.now();
		const fix = fixOf() !== false;
		const guard = guardOf() !== false;
		const journal = { model, fix, guard, purpose, workspaceDir };
		const requestCorrelation = sessionId === undefined || sessionId === null ? undefined : createRequestCorrelation(String(sessionId));
		const budgetEvent = (outcome, reasonCode, { fullTextBytes, essentialBytes, deliveredTextBytes = 0, retryAttempt, utf8Buckets = 'unknown' } = {}) =>
			emitAgyBudget(onBudget, { transport: 'stream-json', stage: 'cli-prompt', outcome, reasonCode, limitBytes: MAX_AGY_PROMPT_BYTES,
				fullTextBytes, essentialBytes, deliveredTextBytes, retryAttempt, startedAt, utf8Buckets, requestCorrelation });
		let tmp, sentBytes;
		try {
			signal?.throwIfAborted();
			const failed = purpose !== 'compaction' && takeRecoveryFailure(sessionId, signal);
			if (failed) {
				const quota = failed.code === 'RATE_LIMIT' || failed.status === 429;
				budgetEvent('rejected', quota ? 'compaction-quota' : 'compaction-failed', { retryAttempt: 1 });
				const cause = `The conversation history could not be compacted to fit this route: ${failed.message}. Any summary already made was kept. Nothing was sent.`;
				throw quota
					? new AgyCliError(cause, 'RATE_LIMIT', { status: failed.status ?? 429, providerRetryAfterMs: failed.providerRetryAfterMs })
					: new AgyCliError(cause, 'INVALID_REQUEST');
			}
			// DSH tools go through the bridge: described in a header that replaces
			// the read-only note, executed by DSH when the model asks for them.
			const bridge = agyBridgeFor({ tools, purpose, sessionId }, { enabled: bridgeOf() !== false, catalogMaxBytes });
			if (bridge !== undefined) journal.bridge = bridge.journal;
			const list = Array.from(messages ?? []);
			const parts = splitPrompt({ messages: list, system }, bridge === undefined ? undefined : { bridge });
			const prompt = finalPrompt(renderPrompt(parts), fix, bridge?.header);
			const { textBytes, limitBytes, fits } = measureAgyText(prompt, 'stream-json');
			const utf8Buckets = measurePromptBuckets(list, { system, bridge, bridgeHeader: bridge?.header ?? '', totalBytes: textBytes });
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
					budgetEvent('rejected', 'essential-over-limit', { fullTextBytes: textBytes, essentialBytes: minimumBytes, utf8Buckets });
					throw new AgyCliError(`${detail} The current request with its instructions alone is ${minimumBytes} UTF-8 bytes, so compacting the history cannot help: shorten the request or use another route.`, 'INVALID_REQUEST');
				}
				if (policyBytes > limitBytes || !hasPrefix) {
					budgetEvent('rejected', 'active-trajectory-over-limit', { fullTextBytes: textBytes, essentialBytes: minimumBytes, utf8Buckets });
					throw new AgyCliError(`${detail} The active trajectory requires ${policyBytes} UTF-8 bytes under CLI policy (essential text: ${minimumBytes}); there is no recoverable history reduction. Use another route or start a smaller task.`, 'INVALID_REQUEST');
				}
				budgetEvent('rejected', 'compaction-required', { fullTextBytes: textBytes, essentialBytes: minimumBytes, utf8Buckets });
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
			budgetEvent(fits ? 'normal' : 'bypass', fits ? 'fits' : 'guard-disabled', { fullTextBytes: textBytes, deliveredTextBytes: textBytes, utf8Buckets, essentialBytes: textBytes });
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
			await debugLog({ ...journal, ms: Date.now() - startedAt, responseBytes: Buffer.byteLength(text, 'utf8') });
			return {
				text,
				...(bridge === undefined ? {} : { bridge: { tag: bridge.tag, tools: bridge.names } }),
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

/** CLI version, resolved once: it only changes when the user updates the CLI. */
let versionCache;
export const readAgyVersion = async (options) => (versionCache ??= await transport().version(options).catch(() => undefined));
