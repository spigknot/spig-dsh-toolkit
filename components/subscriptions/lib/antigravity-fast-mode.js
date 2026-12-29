/**
 * Route side of the Antigravity Fast Mode.
 *
 * SPIG Ops owns the feature: the switch, what to announce and what to keep of a
 * large result. This side owns the protocol it already announced. It turns the
 * four shortcuts into ordinary, individually authorized calls and applies the
 * positions SPIG Ops picked. Without SPIG Ops nothing new is announced, results
 * stay whole, and a chain in progress still ends normally.
 */
import { createHash } from 'node:crypto';
import { FAST_CALL_ID, FAST_ITEMS, renderFastView, symbolKey } from '../../../src/core/agy-fast-view.js';
import { isContextSource } from '../../../src/core/compaction-prompt.js';

const MAX_LINES = 200;
// Rust-regex compatible (the DSH grep tool uses ripgrep). No lookarounds.
const OUTLINE = String.raw`^\s*(?:(?:export|default|async|public|protected|private|internal|static|final|abstract|override|open|pub|unsafe|suspend|sealed)\s+)*(?:(?:function\*?|class|interface|enum|type|struct|trait|def|fn|fun|func|object|namespace|record|impl|mod)\s+\w+|(?:const|let|var)\s+\w+\s*=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|\w+)\s*=>)|[A-Za-z_$][\w$<>.\[\],?]*\s+[\w$]+\s*\([^;{}]*\)\s*(?:\{|$)|[\w$]+\([^;{}]*\)\s*(?::[^;{}]+)?\s*\{)`;
const string = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const objectWith = (item, keys) => item !== null && typeof item === 'object' && !Array.isArray(item)
	&& Object.keys(item).every(key => keys.includes(key));

const SHORTCUTS = { batch_search: 'grep', quick_outline: 'grep', read_slices: 'read', search_context: 'read' };
const FROZEN_OFFERS = 256;
const none = () => undefined;
let lookup = none;
/** Last offer per session, so a chain can finish if SPIG Ops leaves meanwhile. */
const offers = new Map();

/** Tells this route how to find the optional service. Returns the disconnect. */
export function connectFastMode(find) {
	lookup = find;
	return () => { if (lookup === find) { lookup = none; offers.clear(); } };
}
function service() {
	try {
		const found = lookup();
		return found?.version === 1 && found.live === true ? found : undefined;
	} catch { return undefined; }
}
function ask(method, request) {
	try { return service()?.[method]?.(request); } catch { return undefined; }
}

export const fastModeAvailable = () => typeof service()?.fastEnabled === 'function';
export const fastModeEnabled = () => ask('fastEnabled') === true;

function validOffer(offer, names) {
	const { capabilities, instructions } = offer ?? {};
	return objectWith(capabilities, Object.keys(SHORTCUTS)) && Array.isArray(instructions) && instructions.length <= 16
		&& instructions.every(string) && Buffer.byteLength(instructions.join('\n')) <= 4096
		&& Object.entries(capabilities).every(([name, value]) => names.includes(SHORTCUTS[name]) && !names.includes(name)
			&& (name === 'batch_search' ? Array.isArray(value) && value.includes('pattern') && value.every(k => ['pattern', 'path', 'include'].includes(k)) : value === true));
}

/**
 * What to announce for this request, or undefined to announce nothing. An offer
 * is remembered with its exact catalog; it is reused only when SPIG Ops cannot
 * answer, which keeps the header of a chain that already started.
 */
export function offerFastMode({ sessionId, tools, catalog, delegated }) {
	const offer = ask('fastOffer', { tools, delegated });
	const key = sessionId === undefined || sessionId === null ? undefined : String(sessionId);
	const id = `${delegated}\n${catalog.text}`;
	if (validOffer(offer, catalog.names)) {
		if (key !== undefined) {
			offers.delete(key);
			offers.set(key, { id, offer });
			if (offers.size > FROZEN_OFFERS) offers.delete(offers.keys().next().value);
		}
		return offer;
	}
	const frozen = offers.get(key);
	return frozen?.id === id ? frozen.offer : undefined;
}

export function expandFastCall(name, args, fast, allowed, remaining = FAST_ITEMS) {
	if (!Object.hasOwn(fast, name)) return undefined;
	if (name === 'batch_search' && allowed.has('grep') && objectWith(args, ['queries'])) {
		const queries = args.queries;
		if (Array.isArray(queries) && queries.length && queries.length <= remaining &&
			queries.every(q => objectWith(q, fast.batch_search) && string(q.pattern) && Object.values(q).every(string))) {
			return queries.map(query => ({ name: 'grep', arguments: JSON.stringify(query) }));
		}
	}
	if (name === 'quick_outline' && allowed.has('grep') && objectWith(args, ['paths'])) {
		const paths = args.paths;
		if (Array.isArray(paths) && paths.length && paths.length <= remaining && paths.every(string)) {
			return paths.map(path => ({ name: 'grep', arguments: JSON.stringify({ path, pattern: OUTLINE }) }));
		}
	}
	if (name === 'search_context' && allowed.has('read') && objectWith(args, ['paths', 'context', 'pattern'])) {
		const { paths, context = 4, pattern } = args;
		if (!Array.isArray(paths) || !paths.length || paths.length > remaining || !paths.every(string)
			|| !Number.isInteger(context) || context < 1 || context > 12
			|| typeof pattern !== 'string' || !/^[A-Za-z_$][\w$]{0,127}$/u.test(pattern)) return;
		const prefix = `context_${context}_${symbolKey(pattern)}`;
		return paths.map(file_path => ({ name: 'read', prefix, arguments: JSON.stringify({ file_path, offset: 1, limit: MAX_LINES }) }));
	}
	if (name === 'read_slices' && allowed.has('read') && objectWith(args, ['slices'])) {
		const slices = args.slices;
		if (Array.isArray(slices) && slices.length && slices.length <= remaining && slices.every(s =>
			objectWith(s, ['file_path', 'offset', 'limit']) && string(s.file_path)
			&& Number.isSafeInteger(s.offset) && s.offset > 0 && Number.isSafeInteger(s.limit) && s.limit > 0 && s.limit <= MAX_LINES)) {
			return slices.map(slice => ({ name: 'read', arguments: JSON.stringify(slice) }));
		}
	}
	return undefined;
}

/** The text of a result that is only text, or undefined. */
function textOf(content) {
	return typeof content === 'string' ? content : Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined;
}
const withText = (message, text) => ({ ...message, content: typeof message.content === 'string' ? text : [{ ...message.content[0], text }] });
const isUser = m => m?.role === 'user' && ((m.source?.kind ?? 'user') === 'user' || m.source?.kind === 'agent-message' || m.source?.kind === 'user-question-reply');
const isContextNotice = m => m?.role === 'user' && m.source?.kind !== 'compact-checkpoint' && isContextSource(m.source);
const callsOf = m => (m?.role === 'assistant' && Array.isArray(m.content) ? m.content.filter(b => b?.type === 'tool-call') : undefined);
const AGENT_RELAY_PREFIX = /^Agent [^\n]+ sent a message:\s*$/u;
const AGENT_DELIVERY_GUIDANCE = /^Your final answer is delivered automatically if your parent is still online\b/u;
function askOf(message) {
	const content = message?.content;
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return message && '';
	let texts = content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text);
	if (message?.source?.kind === 'agent-message' && texts.length > 1) {
		if (AGENT_RELAY_PREFIX.test(texts[0])) texts = texts.slice(1);
		if (texts.length > 1 && AGENT_DELIVERY_GUIDANCE.test(texts.at(-1))) texts = texts.slice(0, -1);
	}
	return texts.join(' ');
}

/** The completed step right before `index`, only when every result is plain text. */
function stepBefore(messages, index) {
	const results = new Map();
	let i = index - 1;
	while (isContextNotice(messages[i])) i--;
	for (; messages[i]?.role === 'tool'; i--) {
		const { toolCallId: id, content, isError } = messages[i];
		const text = textOf(content);
		if (isError || typeof text !== 'string' || results.has(id) || results.size >= FAST_ITEMS) return undefined;
		results.set(id, { id, text });
	}
	const calls = callsOf(messages[i]);
	return results.size && calls ? { calls, results: [...results.values()] } : undefined;
}

/**
 * Shortens the copy of tool results that goes on the wire; the messages are not
 * changed. In an ACP delta (`from` > 0) the assistant call before it was already
 * sent and serves as evidence only.
 * @param repeated ID (or `currentId -> previousId` map) of results the caller proved to be exact repeats.
 * @returns `newSavedBytes` counts only results this request sends for the first
 *   time, because a route that resends the history shortens the old ones again.
 */
export function projectFastResults(messages, bridge, from = 0, repeated) {
	const selected = from ? messages.slice(from) : messages;
	if (!bridge?.fast) return { messages: selected };
	const projected = [...selected];
	const fresh = messages.findLastIndex(m => m?.role === 'assistant');
	const totals = { fastSavedBytes: 0, newSavedBytes: 0, optimizations: 0 };
	const repeatRef = (id, index) => (repeated instanceof Map ? repeated.get(id) : id === repeated ? callsOf(messages[index - 3])?.[0]?.id : undefined);
	let person = from ? messages.findLast((m, i) => i < from && isUser(m)) : undefined;
	let step;
	const flush = () => {
		if (!step?.results.size) return;
		const results = [...step.results.values()];
		const views = ask('fastViews', { ask: askOf(person), names: bridge.names, calls: step.calls, prior: step.calls.length > 1 ? stepBefore(messages, step.index) : undefined,
			results: results.map(({ id, index, text }) => ({ id, text, ...(repeatRef(id, index) ? { unchanged: true } : {}) })) });
		if (!Array.isArray(views)) return;
		for (const { id, index, text } of results) {
			const view = views.find(v => v?.id === id);
			const prevId = view?.op === 'unchanged' ? repeatRef(id, index) : undefined;
			const short = prevId ? repeatNote(prevId) : renderFastView(text, view);
			if (short === undefined) continue;
			const saved = Buffer.byteLength(text) - Buffer.byteLength(short);
			if (saved <= 0) continue;
			projected[index - from] = withText(messages[index], short);
			totals.fastSavedBytes += saved;
			totals.optimizations++;
			if (index > fresh) totals.newSavedBytes += saved;
		}
	};
	const open = index => { const calls = callsOf(messages[index]); if (calls) { flush(); step = { index, calls, results: new Map() }; } };
	if (from) open(from - 1);
	for (let index = from; index < messages.length; index++) {
		const message = messages[index];
		if (isUser(message)) { flush(); step = undefined; person = message; }
		open(index);
		if (message?.role !== 'tool' || !step || step.results.has(message.toolCallId)) continue;
		const text = message.isError ? undefined : textOf(message.content);
		if (typeof text === 'string' && step.calls.some(c => c.id === message.toolCallId)) step.results.set(message.toolCallId, { id: message.toolCallId, index, text });
	}
	flush();
	return { messages: projected, ...totals };
}

const UNCHANGED_PREFIX = '[Fast Mode: read unchanged since ';
const HOST_PRUNED = '[... tool result middle pruned ...]';
const MAX_RECEIPTS = 32;
const MAX_RECEIPT_TURNS = 12;
const MUTATING_FILE_TOOLS = new Set(['edit', 'write']);

function repeatNote(previous) {
	return previous && `${UNCHANGED_PREFIX}${previous}. Use read with offset/limit for exact lines.]`;
}

function hasEarlierReadCall(messages, from, callId) {
	for (let i = from - 1; i >= 0; i--) {
		const calls = callsOf(messages[i]);
		if (calls?.some(c => c.id === callId && c.name === 'read')) return true;
	}
	return false;
}

function collectMutations(messages, from) {
	const mutatedPaths = new Set();
	for (let i = Math.max(0, from - 1); i < messages.length; i++) {
		const m = messages[i];
		if (i >= from && m?.source?.kind === 'compact-checkpoint') return { clearAll: true, mutatedPaths };
		const calls = callsOf(m);
		if (!calls) continue;
		for (const call of calls) {
			if (call.name === 'apply_patch') return { clearAll: true, mutatedPaths };
			if (!MUTATING_FILE_TOOLS.has(call.name)) continue;
			let args;
			try { args = JSON.parse(call.arguments); } catch { args = undefined; }
			if (string(args?.file_path)) mutatedPaths.add(args.file_path);
			else return { clearAll: true, mutatedPaths };
		}
	}
	return { clearAll: false, mutatedPaths };
}

function deltaReads(messages, from, names) {
	if (!names.includes('read')) return [];
	const reads = [];
	const seenIds = new Set();
	let calls = callsOf(messages[from - 1]);
	for (let index = from; index < messages.length; index++) {
		const message = messages[index];
		if (isUser(message)) { calls = undefined; continue; }
		const nextCalls = callsOf(message);
		if (nextCalls) { calls = nextCalls; continue; }
		if (message?.role !== 'tool' || message.isError || !calls || seenIds.has(message.toolCallId)) continue;
		const call = calls.find(c => c.id === message.toolCallId);
		if (!call || call.name !== 'read' || !FAST_CALL_ID.test(call.id)) continue;
		seenIds.add(call.id);
		let args;
		try { args = JSON.parse(call.arguments); } catch { continue; }
		const text = textOf(message.content);
		if (!objectWith(args, ['file_path']) || !string(args.file_path) || typeof text !== 'string' || !text.isWellFormed() || text.includes(HOST_PRUNED)) continue;
		reads.push({
			id: call.id,
			index,
			file_path: args.file_path,
			digest: createHash('sha256').update(JSON.stringify([args.file_path, text])).digest('hex'),
		});
	}
	return reads;
}

/**
 * An ACP delta. Its receipt tracks unrestricted reads delivered whole across
 * files and turns in the same live ACP session so identical rereads may be
 * answered with a reference (without reference chaining, and invalidated by
 * mutations, compaction, age or cap). The caller must drop it on paging,
 * correction, client replacement or failure, and never persist it.
 */
export function projectFastAcpDelta(messages, bridge, from, previous) {
	if (!bridge?.fast || from < 1) return projectFastResults(messages, bridge, from);
	const turn = (Number.isInteger(previous?.turn) ? previous.turn : 0) + 1;
	const { clearAll, mutatedPaths } = collectMutations(messages, from);
	const files = {};
	if (!clearAll && previous?.files && typeof previous.files === 'object') {
		for (const [filePath, entry] of Object.entries(previous.files)) {
			if (mutatedPaths.has(filePath)) continue;
			if (!entry || typeof entry.id !== 'string' || typeof entry.digest !== 'string') continue;
			if (Number.isInteger(entry.at) && turn - entry.at > MAX_RECEIPT_TURNS) continue;
			if (!hasEarlierReadCall(messages, from, entry.id)) continue;
			files[filePath] = entry;
		}
	}
	const reads = deltaReads(messages, from, bridge.names);
	const repeated = new Map();
	for (const read of reads) {
		const prev = files[read.file_path];
		if (prev && prev.digest === read.digest && prev.id !== read.id) {
			repeated.set(read.id, prev.id);
		}
	}
	const projected = projectFastResults(messages, bridge, from, repeated.size ? repeated : undefined);
	let rereads = 0;
	const fresh = {};
	for (const read of reads) {
		const original = messages[read.index];
		const after = projected.messages[read.index - from];
		if (after !== original) {
			const afterText = textOf(after?.content);
			if (repeated.has(read.id) && typeof afterText === 'string' && afterText.startsWith(UNCHANGED_PREFIX)) rereads++;
			delete files[read.file_path];
			delete fresh[read.file_path];
			continue;
		}
		if (!clearAll && !mutatedPaths.has(read.file_path)) {
			delete files[read.file_path];
			const entry = { digest: read.digest, id: read.id, at: turn };
			files[read.file_path] = entry;
			fresh[read.file_path] = entry;
		}
	}
	const keys = Object.keys(files);
	if (keys.length > MAX_RECEIPTS) {
		for (const oldest of keys.slice(0, keys.length - MAX_RECEIPTS)) {
			delete files[oldest];
			delete fresh[oldest];
		}
	}
	const receipt = Object.keys(files).length ? { turn, files, fresh } : undefined;
	return {
		...projected,
		...(rereads ? { rereads } : {}),
		...(receipt ? { receipt } : {}),
	};
}

/** Whether the prompt that was sent carries every newly-delivered whole result the receipt names. */
export function receiptDelivered(prompt, receipt, messages) {
	if (typeof prompt !== 'string' || !receipt || typeof receipt !== 'object') return false;
	if (receipt.files && typeof receipt.files === 'object') {
		const entries = Object.values(receipt.fresh ?? {});
		if (!entries.length) return Object.keys(receipt.files).length > 0;
		const byId = new Map();
		for (const m of messages ?? []) {
			if (m?.role === 'tool' && typeof m.toolCallId === 'string') {
				const text = textOf(m.content);
				if (typeof text === 'string') byId.set(m.toolCallId, text);
			}
		}
		return entries.every(entry => {
			const text = byId.get(entry.id);
			return Boolean(text) && prompt.includes(entry.id) && prompt.includes(text);
		});
	}
	const text = textOf(messages.at(-1)?.content);
	return Boolean(text) && prompt.includes(receipt.id) && prompt.includes(text);
}
