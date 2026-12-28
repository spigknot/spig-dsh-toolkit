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
const isUser = m => m?.role === 'user' && (m.source?.kind ?? 'user') === 'user';
const callsOf = m => (m?.role === 'assistant' && Array.isArray(m.content) ? m.content.filter(b => b?.type === 'tool-call') : undefined);
function askOf(message) {
	const content = message?.content;
	return typeof content === 'string' ? content : Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join(' ') : message && '';
}

/** The completed step right before `index`, only when every result is plain text. */
function stepBefore(messages, index) {
	const results = new Map();
	let i = index - 1;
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
 * @param repeated ID of a result the caller proved to be an exact repeat.
 * @returns `newSavedBytes` counts only results this request sends for the first
 *   time, because a route that resends the history shortens the old ones again.
 */
export function projectFastResults(messages, bridge, from = 0, repeated) {
	const selected = from ? messages.slice(from) : messages;
	if (!bridge?.fast) return { messages: selected };
	const projected = [...selected];
	const fresh = messages.findLastIndex(m => m?.role === 'assistant');
	const totals = { fastSavedBytes: 0, newSavedBytes: 0, optimizations: 0 };
	let person = from ? messages.findLast((m, i) => i < from && isUser(m)) : undefined;
	let step;
	const flush = () => {
		if (!step?.results.size) return;
		const results = [...step.results.values()];
		const views = ask('fastViews', { ask: askOf(person), names: bridge.names, calls: step.calls, prior: step.calls.length > 1 ? stepBefore(messages, step.index) : undefined,
			results: results.map(({ id, text }) => ({ id, text, ...(id === repeated ? { unchanged: true } : {}) })) });
		if (!Array.isArray(views)) return;
		for (const { id, index, text } of results) {
			const view = views.find(v => v?.id === id);
			const short = view?.op === 'unchanged' && id === repeated ? repeatNote(messages, index) : renderFastView(text, view);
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

function repeatNote(messages, index) {
	const previous = callsOf(messages[index - 3])?.[0]?.id;
	return previous && `[Fast Mode: read unchanged since ${previous}. Use read with offset/limit for exact lines.]`;
}

/**
 * An ACP delta. Its receipt proves that one unrestricted read was delivered
 * whole, so the very next identical read may be answered with a reference. The
 * caller must drop it on paging, correction, client replacement or failure, and
 * never persist it.
 */
export function projectFastAcpDelta(messages, bridge, from, previous) {
	const read = bridge?.fast && from >= 1 && messages.length === from + 1 ? singleRead(messages, from, bridge.names) : undefined;
	const repeated = read && previous?.digest === read.digest && previous.id !== read.id && callsOf(messages[from - 3])?.[0]?.id === previous.id;
	const projected = projectFastResults(messages, bridge, from, repeated ? read.id : undefined);
	if (!read) return projected;
	if (repeated && projected.optimizations) return { ...projected, rereads: 1 };
	return { ...projected, receipt: read };
}

function singleRead(messages, from, names) {
	const calls = callsOf(messages[from - 1]), result = messages[from];
	const call = calls?.[0];
	if (calls?.length !== 1 || call.name !== 'read' || !names.includes('read') || !FAST_CALL_ID.test(call.id)) return undefined;
	if (result?.role !== 'tool' || result.isError || result.toolCallId !== call.id) return undefined;
	let args;
	try { args = JSON.parse(call.arguments); } catch { return undefined; }
	const text = textOf(result.content);
	if (!objectWith(args, ['file_path']) || !string(args.file_path) || typeof text !== 'string' || !text.isWellFormed()) return undefined;
	return { digest: createHash('sha256').update(JSON.stringify([args.file_path, text])).digest('hex'), id: call.id };
}

/** Whether the prompt that was sent carries the whole result the receipt names. */
export function receiptDelivered(prompt, receipt, messages) {
	const text = textOf(messages.at(-1)?.content);
	return Boolean(text) && prompt.includes(receipt.id) && prompt.includes(text);
}
