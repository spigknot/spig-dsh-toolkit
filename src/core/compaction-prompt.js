// Pure Antigravity prompt helpers extracted to neutral core (A7/A9 T6),
// verbatim from components/subscriptions/lib/antigravity-cli-local.js, so
// compaction-selector and thinking-provider never import that sibling
// subtree. The subscriptions adapter imports/re-exports these same
// functions (single implementation, no duplication).
/** Stated up front so the model does not spend the turn rediscovering the denials. */
export const ROUTE_NOTE = 'Route note: this Antigravity route cannot run shell commands or write files — those permissions are denied. Read the files you need and answer in text.';

/** Largest CLI prompt in bytes (mirror of AGY_TEXT_LIMITS['stream-json']). */
export const MAX_AGY_PROMPT_BYTES = 180_000;

/** A CLI failure carrying a stable code so DSH can classify it. */
export class AgyCliError extends Error {
	constructor(message, code = 'ANTIGRAVITY_CLI', extra = {}) {
		super(message);
		this.name = 'AgyCliError';
		this.code = code;
		Object.assign(this, extra);
	}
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
export const CONTEXT_SOURCES = new Set([
	'runtime-context', 'time-context', 'model-selection', 'agent-instructions',
	'skill-catalog', 'skill-invocation', 'compact-checkpoint',
	'todo-reminder', 'repeat-tool-reminder', 'latest-reminder', 'plan-mode',
	'working-directory', 'timeline-priority', 'ptc-mode', 'action-cards',
	'cua-activity', 'cua-held-inputs', 'tmux-context', 'session-reference',
	'spig-ops',
]);
/**
 * DSH ContextForm values that always denote passive context rather than a request.
 * `notice` is also passive unless the producer is an actionable continuation
 * (e.g. `tool-jobs` / `subagent-settled`, which may wake an idle agent).
 */
const CONTEXT_FORMS = new Set(['instructions', 'catalog', 'snapshot', 'recall']);

// These are actionable when rendering a prompt, but do not prove that a
// new human request superseded the one that started the active trajectory.
export const CONTINUATION_SOURCES = new Set([
	'subagent-settled', 'tool-jobs', 'agent-message', 'schedule', 'user-approval', 'goal', 'tool-goal',
	'session-auto-resume', 'user-question-reply', 'subagent-report', 'team-message', 'coordinator', 'webhook',
]);

/** Whether a user-role message `source` represents injected harness context/reminders rather than a request. */
export function isContextSource(source) {
	const kind = source?.kind;
	if (CONTEXT_SOURCES.has(kind)) return true;
	const form = source?.form;
	if (CONTEXT_FORMS.has(form)) return true;
	if (form === 'notice' && !CONTINUATION_SOURCES.has(kind)) return true;
	return false;
}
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

function messageText(message, { estimate = false, bridge, names, emit } = {}) {
	const blocks = Array.isArray(message?.content) ? message.content : typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : [];
	if (bridge !== undefined && message?.role === 'tool' && message.toolCallId !== undefined) {
		const text = bridgeResultText(message.toolCallId, message.isError, blocks, names);
		emit?.('toolResults', text);
		return text;
	}
	const texts = [];
	const push = (text, kind) => {
		if (texts.length) emit?.('framing', '\n');
		emit?.(kind, text == null ? '' : String(text));
		texts.push(text);
	};
	for (const block of blocks) {
		const type = block?.type;
		if (bridge !== undefined && type === 'tool-call' && message?.role === 'assistant') {
			push(bridgeCallText(block, bridge.tag), 'callRecords');
			continue;
		}
		if (bridge !== undefined && type === 'tool-result') {
			push(bridgeResultText(block.toolCallId, block.isError, block.content, names), 'toolResults');
			continue;
		}
		// Reasoning is model scaffolding and a tool call is an instruction to an
		// executor: neither is conversation content, so a history that carries them
		// (every mid-session model switch does) must not fail here.
		if (type === 'reasoning' || type === 'tool-call' || type === 'tool-addition' || type === 'tool-removal') continue;
		if (type === 'tool-result') {
			const text = toolResultText(block);
			if (text.length > 0) push(text, 'toolResults');
			continue;
		}
		if (type === 'text') {
			push(block.text);
			continue;
		}
		if (estimate && (type === 'file' || type === 'image')) {
			push(ATTACHMENT_ESTIMATE);
			continue;
		}
		throw new AgyCliError(`Antigravity CLI route is text-only and cannot send a ${String(type)} block`, 'UNSUPPORTED_CONTENT');
	}
	return texts.join('\n');
}

function userKind(message) {
	return isContextSource(message?.source) ? 'context' : 'user';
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
		const counts = options?.measure ? emptyBuckets() : undefined;
		const category = role === 'system' || role === 'developer' ? 'system' : role === 'assistant' ? 'assistantText'
			: role === 'tool' ? 'toolResults' : isExplicitUserRequest(message) ? 'user' : 'injected';
		const text = messageText(message, counts === undefined ? options : { ...options,
			emit: (kind, chunk) => { counts[kind ?? category] += utf8Bytes(chunk); },
		});
		const measured = counts === undefined ? {} : { counts };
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
			if (text.trim().length > 0) head.push({ label: LABELS.system, text, role, ...measured });
			return;
		}
		if (index <= lastAnswer) {
			if (text.trim().length > 0) history.push({ label: role === 'user' ? LABELS[userKind(message)] : LABELS[role] ?? LABELS.user, text, turn, messageIndex: index, sourceKind: message?.source?.kind, sourceForm: message?.source?.form, tool: role === 'tool', role, ...measured });
			return;
		}
		if (realUser || role === 'tool') activeTurn = Math.min(activeTurn, turn);
		if (realUser) {
			const request = message?.source?.kind === 'retry' && text.trim().length === 0 ? RETRY_REQUEST : text;
			lastRequestEmpty = request.trim().length === 0;
			if (!lastRequestEmpty) requests.push({ label: LABELS.user, text: request, ...(request === text ? measured : {}), retry: message?.source?.kind === 'retry' && text.trim().length === 0 });
			return;
		}
		if (text.trim().length > 0) context.push({ label: role === 'user' ? LABELS.context : LABELS[role] ?? LABELS.context, text, tool: role === 'tool', role, sourceKind: message?.source?.kind, sourceForm: message?.source?.form, ...measured });
	});
	if (lastRequestEmpty) throw new AgyCliError('Antigravity CLI route received an empty request; nothing was sent', 'EMPTY_REQUEST');
	if (requests.length === 0) {
		if (!context.some((part) => part.tool)) throw new AgyCliError('Antigravity CLI route has no request after the last answer (only harness context); nothing was sent', 'EMPTY_REQUEST');
		requests.push({ label: LABELS.user, text: options?.bridge === undefined ? TOOL_CONTINUATION : bridgeContinuation(options.bridge.tag) });
	}
	const instructions = typeof system === 'string' ? system.trim() : '';
	return { instructions, head, history, context, requests, activeTurn };
}

export function renderPrompt({ instructions, head, history, context, requests }, emit) {
	const parts = [...head, ...history, ...context, ...requests];
	const chunks = [];
	const add = (text, kind, counts) => { chunks.push(text); emit?.(kind, text, counts); };
	if (instructions.length > 0) {
		if (parts.length !== 1) add('System instructions:\n', 'framing');
		add(instructions, 'system');
		add('\n\n', 'framing');
	}
	for (const [index, part] of parts.entries()) {
		if (index > 0) add('\n\n', 'framing');
		if (parts.length !== 1) add(part.label + ': ', 'framing');
		add(part.text, 'injected', part.counts);
	}
	return chunks.join('');
}

/** Flatten a DSH request into one prompt whose last part is the request this call must answer. */
export function buildPrompt(request, bridge) {
	return renderPrompt(splitPrompt(request, bridge === undefined ? undefined : { bridge }));
}

/**
 * Wrap a prompt the way {@link createAgy} sends it: the bridge header when DSH
 * tools are bridged (it replaces the read-only note), else the note when the
 * route fix is on.
 */
export function finalPrompt(text, fix, header, emit) {
	if (typeof header === 'string' && header.length > 0) { emit?.('bridge', header); emit?.('framing', '\n\n'); }
	else if (fix) { emit?.('framing', ROUTE_NOTE); emit?.('framing', '\n\n'); }
	if (typeof header === 'string' && header.length > 0) return `${header}\n\n${text}`;
	return fix ? `${ROUTE_NOTE}\n\n${text}` : text;
}

const utf8Bytes = (text) => Buffer.byteLength(text, 'utf8');

/** Bridge on/off: single source shared with the subscriptions adapter
 * (its setAgyToolBridge flips this), so estimates match dispatch. */
export const compactionPromptState = { bridgeEnabled: true };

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
		const text = messageText(message, { estimate: true, bridge: compactionPromptState.bridgeEnabled ? ESTIMATE_BRIDGE : undefined });
		if (text.trim().length > 0) total += Buffer.byteLength(`Context: ${text}\n\n`, 'utf8');
	}
	return total;
}

/** Visible history only. This pressure signal is not a wire-size check:
 * no prompts, framing, attachments, signatures, reasoning or replay state. */
export function publicHistoryBytes(messages) {
	let bytes = 0;
	for (const message of messages) {
		if (!Array.isArray(message?.content)) continue;
		for (const block of message.content) {
			if (block?.type === 'text' && typeof block.text === 'string') bytes += Buffer.byteLength(block.text);
			if (block?.type === 'tool-call' && typeof block.arguments === 'string') bytes += Buffer.byteLength(block.arguments);
		}
	}
	return bytes;
}

/** Bytes of the route note and framing every CLI prompt carries. */
export const AGY_PROMPT_OVERHEAD_BYTES = Buffer.byteLength(`${ROUTE_NOTE}\n\nSystem instructions:\n\n\n`, 'utf8');

export function emptyBuckets() {
	return { system: 0, bridge: 0, user: 0, assistantText: 0, callRecords: 0, toolResults: 0, injected: 0, framing: 0 };
}
