/**
 * DSH tool-calling bridge for the `antigravity` CLI route (Variante 1A).
 *
 * `agy` has no structured tool-call channel the harness can drive: it runs its
 * own tools, and on this host its command executor fails with `0xC0000142`
 * under the DSH process. So the CLI's tools stay denied and the harness's tools
 * are described in the prompt instead. The model asks for a call by writing a
 * block delimited by a per-session tag with an unguessable nonce:
 *
 *   <dsh_tc_a1b2c3d4e5f6>{"name":"read","arguments":{"file_path":"README.md"}}</dsh_tc_a1b2c3d4e5f6>
 *
 * The adapter turns each valid block into a DSH `tool-call` block and finishes
 * the step with `tool-calls`, so DSH's own executor runs the call — sandbox,
 * approvals, cards, history — and sends the result back on the next step.
 *
 * Pure module: no process, no I/O. Everything here is unit-testable.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { FAST_ITEMS } from '../../../src/core/agy-fast-view.js';
import { expandFastCall } from './antigravity-fast-mode.js';

/** Tag of every bridge block: `dsh_tc_` + 12 hex digits. */
const TAG_PREFIX = 'dsh_tc_';
const TAG_PATTERN = /^dsh_tc_[0-9a-f]{12}$/u;
/** Sessions whose tag is remembered; the oldest is forgotten past this. */
const MAX_TAGS = 500;
const tags = new Map();

const newTag = () => `${TAG_PREFIX}${randomBytes(6).toString('hex')}`;

/**
 * The bridge tag of one session: stable for the session's life in this
 * process (the prompt prefix stays cacheable), fresh for a call without one.
 * When `preferred` is a valid persisted tag and the session has no tag in
 * memory yet, it is reused so a restart keeps the same ACP binding.
 */
export function bridgeTag(sessionId, preferred) {
	const validPreferred = typeof preferred === 'string' && TAG_PATTERN.test(preferred) ? preferred : undefined;
	if (sessionId === undefined || sessionId === null || sessionId === '') return validPreferred ?? newTag();
	const key = String(sessionId);
	let tag = tags.get(key);
	if (tag === undefined) {
		tag = validPreferred ?? newTag();
		tags.set(key, tag);
		if (tags.size > MAX_TAGS) tags.delete(tags.keys().next().value);
	}
	return tag;
}

/** Drop a session's tag (the next call gets a new one). */
export function forgetBridgeTag(sessionId) {
	tags.delete(String(sessionId));
}

/** Whether a call goes through the bridge: enabled, with tools, and not a summarization. */
export function shouldBridge({ enabled, tools, purpose }) {
	return enabled === true && Array.isArray(tools) && tools.length > 0 && purpose !== 'compaction';
}

/** Default catalog ceiling: the catalog rides in every prompt under the 180 kB route cap. */
export const DEFAULT_CATALOG_MAX_BYTES = 32_000;

/** Shrink a description to `max` characters, preferring a sentence end. */
function summarize(text, max) {
	if (max <= 0 || typeof text !== 'string') return '';
	const flat = text.replace(/\s+/gu, ' ').trim();
	if (flat.length <= max) return flat;
	const cut = flat.slice(0, max);
	const sentence = cut.lastIndexOf('. ');
	if (sentence >= max * 0.5) return cut.slice(0, sentence + 1);
	const space = cut.lastIndexOf(' ');
	return `${(space > max * 0.5 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** JSON Schema keys worth their bytes to a model writing arguments. */
function compactSchema(node, propertyDescriptionMax, nested = false) {
	if (Array.isArray(node)) return node.map((item) => compactSchema(item, propertyDescriptionMax, nested));
	if (node === null || typeof node !== 'object') return node;
	const out = {};
	if (node.type !== undefined) out.type = node.type;
	if (nested && typeof node.description === 'string') {
		const description = summarize(node.description, propertyDescriptionMax);
		if (description.length > 0) out.description = description;
	}
	if (Array.isArray(node.enum)) out.enum = node.enum;
	if (node.const !== undefined) out.const = node.const;
	if (node.items !== undefined) out.items = compactSchema(node.items, propertyDescriptionMax, true);
	if (node.properties !== null && typeof node.properties === 'object') {
		out.properties = {};
		for (const [key, value] of Object.entries(node.properties)) out.properties[key] = compactSchema(value, propertyDescriptionMax, true);
	}
	if (node.required !== undefined) out.required = node.required;
	for (const key of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(node[key])) out[key] = compactSchema(node[key], propertyDescriptionMax, true);
	return out;
}

/** [tool description chars, property description chars], most to least detailed. */
const LEVELS = [[240, 120], [160, 60], [80, 0], [0, 0]];

function renderCatalog(tools, [toolMax, propertyMax]) {
	return tools.map((tool) => {
		const description = summarize(tool.description, toolMax);
		const schema = tool.parameters ?? tool.inputSchema ?? tool.input_schema ?? {};
		return `- ${tool.name}${description.length > 0 ? `: ${description}` : ''}\n  params: ${JSON.stringify(compactSchema(schema, propertyMax))}`;
	}).join('\n');
}

/**
 * Describe DSH's tools compactly: names, short descriptions and lean schemas.
 * Descriptions shrink level by level until the catalog fits `maxBytes`; names
 * and parameter signatures are never dropped (the last level may exceed the
 * budget, which `overBudget` reports).
 */
export function serializeToolsCompact(tools, { maxBytes = DEFAULT_CATALOG_MAX_BYTES } = {}) {
	const list = (tools ?? [])
		.filter((tool) => typeof tool?.name === 'string' && tool.name.length > 0)
		.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
	let text = '';
	let level = 0;
	for (; level < LEVELS.length; level += 1) {
		text = renderCatalog(list, LEVELS[level]);
		if (Buffer.byteLength(text, 'utf8') <= maxBytes) break;
	}
	const bytes = Buffer.byteLength(text, 'utf8');
	return { text, bytes, names: list.map((tool) => tool.name), level: Math.min(level, LEVELS.length - 1), overBudget: bytes > maxBytes };
}

/**
 * The protocol header that replaces the read-only route note while the bridge
 * is active. English, short, and placed first so it is a stable prefix.
 * @param instructions - extra lines of the Fast Mode offer, if any.
 */
export function bridgeHeader(tag, catalog, instructions = []) {
	return [
		'Tool protocol (DeepSeek Harness bridge): the harness running this conversation executes tools for you — shell, file reads and edits, search and the rest listed below. This CLI\'s own built-in tools are disabled on this route; do not call them.',
		'To call a tool, write one block per call, with strict JSON and an object in "arguments":',
		`<${tag}>{"name":"TOOL_NAME","arguments":{...}}</${tag}>`,
		'Several blocks in one reply run as parallel calls. After the last block stop: write nothing after it and never invent a result. The harness runs the calls and sends each result back as "Tool result: [id=... name=...]".',
		`When you need no tool, answer normally without any <${tag}> block.`,
		...instructions,
		'Available tools (name: description; params as compact JSON Schema):',
		catalog.text
	].join('\n');
}

/** Strip a ```json fence a model may put around the block body. */
function unfence(body) {
	if (!body.startsWith('```') || !body.endsWith('```') || body.length < 6) return body;
	const open = /^```[a-z]*[ \t]*\r?\n?/iu.exec(body);
	if (open === null || open[0].length > body.length - 3) return body;
	return body.slice(open[0].length, -3).trim();
}

/** Markers of a harness/CLI turn the model simulated after a real block. */
const SIMULATED_TURN_PATTERNS = [
	/(?:^|\r?\n)[ \t]*(?:user[ \t]*\r?\n[ \t]*)?<USER_REQUEST>(?:\b|\s|$)/u,
	/(?:^|\r?\n)[ \t]*Tool result:/u,
	/(?:^|\r?\n)[ \t]*Context:[ \t]*<system-reminder>/u,
	/(?:^|\r?\n)[ \t]*<ADDITIONAL_METADATA>/u,
	/(?:^|\r?\n)[ \t]*User:[ \t]*Continue the task from the tool results above\b/u,
];

/** Index where a simulated follow-up turn starts in `segment`, or -1. */
function findSimulatedTurnStart(segment) {
	let earliest = -1;
	for (const pattern of SIMULATED_TURN_PATTERNS) {
		const match = pattern.exec(segment);
		if (match !== null && (earliest < 0 || match.index < earliest)) earliest = match.index;
	}
	return earliest;
}

/** Whether `body` is only the literal protocol placeholder, not a real call. */
function isProtocolPlaceholder(body) {
	return /^\{\s*"name"\s*:\s*"TOOL_NAME"\s*,\s*"arguments"\s*:\s*\{\s*(?:\.\.\.\s*)?\}\s*\}$/u.test(unfence(body.trim()));
}

/**
 * Find the end index (exclusive) of the first balanced JSON object `{...}` in
 * `text`, respecting JSON strings and escapes. Returns -1 if `text` does not
 * start with `{` or never balances.
 */
function findBalancedObjectEnd(text) {
	if (!text.startsWith('{')) return -1;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') inString = false;
		} else if (ch === '"') {
			inString = true;
		} else if (ch === '{') {
			depth += 1;
		} else if (ch === '}') {
			depth -= 1;
			if (depth === 0) return i + 1;
		}
	}
	return -1;
}

/**
 * Escape the control characters a model left raw inside JSON strings, usually
 * one real line break in a long patch. JSON forbids them there, so each has a
 * single reading: itself. One right after a backslash is an unfinished escape
 * with no clear reading, and stays invalid. Text outside strings is untouched.
 */
function escapeRawControls(text) {
	let out = '';
	let copied = 0;
	let inString = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === '"') inString = !inString;
		else if (inString && ch === '\\') i += 1;
		else if (inString && ch < ' ') {
			out += text.slice(copied, i) + JSON.stringify(ch).slice(1, -1);
			copied = i + 1;
		}
	}
	return out + text.slice(copied);
}

/**
 * Parse a JSON block, tolerating raw control characters inside strings, and
 * stray trailing `}` characters only when the prefix up to the first balanced
 * `{...}` is valid JSON and everything after it is whitespace or `}`. A failure
 * returns the text its error position refers to.
 */
function parseJsonBlock(trimmed) {
	try {
		return { parsed: JSON.parse(trimmed) };
	} catch {
		// Fall through to the tolerated slips.
	}
	const text = escapeRawControls(trimmed);
	try {
		return { parsed: JSON.parse(text) };
	} catch (firstError) {
		const end = findBalancedObjectEnd(text);
		if (end > 0 && end < text.length && /^[\s}]+$/u.test(text.slice(end))) {
			try {
				return { parsed: JSON.parse(text.slice(0, end)) };
			} catch {
				// Fall through and report the original parse error.
			}
		}
		return { error: firstError, text };
	}
}

/** Extract a short JSON-escaped window around a V8 `at position N` parse error. */
function extractPositionSnippet(text, message) {
	const match = /\bat position (\d+)\b/u.exec(String(message ?? ''));
	if (match === null) return undefined;
	const pos = Number(match[1]);
	if (!Number.isInteger(pos) || pos < 0 || pos > text.length) return undefined;
	const start = Math.max(0, pos - 40);
	const end = Math.min(text.length, pos + 40);
	return JSON.stringify(text.slice(start, end));
}

/**
 * Length of a block whose close tag is missing: a complete JSON object followed
 * directly by the next open tag. Models omit it between parallel calls. Tags
 * inside JSON strings are data, and any other text in between stays ambiguous.
 */
function unclosedLength(body, open) {
	const lead = body.length - body.trimStart().length;
	const end = findBalancedObjectEnd(body.slice(lead));
	if (end < 0) return undefined;
	const gap = /^[\s}]*/u.exec(body.slice(lead + end))[0].length;
	return body.startsWith(open, lead + end + gap) ? lead + end + gap : undefined;
}

const callId = () => randomUUID().replace(/-/gu, '').slice(0, 12);

function parseBlock(body, allowedTools, fast, remaining) {
	const trimmed = unfence(body.trim());
	const { parsed, error, text } = parseJsonBlock(trimmed);
	if (error !== undefined) {
		const snippet = extractPositionSnippet(text, error.message);
		return { reason: `invalid JSON: ${error.message}`, malformed: true, ...(snippet ? { snippet } : {}) };
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { reason: 'the block is not a JSON object' };
	if (typeof parsed.name !== 'string' || parsed.name.length === 0) return { reason: 'missing "name"' };
	const shortcut = !allowedTools.has(parsed.name);
	if (shortcut && !fast?.[parsed.name]) return { reason: `unknown tool "${parsed.name}"` };
	let args = parsed.arguments ?? {};
	if (typeof args === 'string') {
		try {
			args = JSON.parse(escapeRawControls(args));
		} catch {
			return { reason: '"arguments" is a string that is not JSON', malformed: true };
		}
	}
	if (args === null || typeof args !== 'object' || Array.isArray(args)) return { reason: '"arguments" must be a JSON object' };
	if (shortcut) {
		const expanded = expandFastCall(parsed.name, args, fast, allowedTools, remaining);
		if (!expanded) return { reason: 'invalid or excessive Fast Mode batch; use individual calls' };
		return { expanded: expanded.map(({ name, arguments: json, prefix = name }) => ({ name, arguments: json, id: `agy_fast_${prefix}_${callId()}` })) };
	}
	// Keep the turn's choice in its public call ID, including ordinary calls.
	return { call: { id: `${fast ? 'agy_fast_call' : 'agy_tc'}_${callId()}`, name: parsed.name, arguments: JSON.stringify(args) } };
}

/**
 * Split a CLI answer into text and tool calls.
 *
 * Rules: only blocks with this exact tag count; text before the last block is
 * kept (an explanation the model gives before calling); text after the last
 * block is dropped when a valid call exists, because it can only be an
 * invented result; with no valid call the whole answer stays text. Invalid
 * blocks are reported in `invalid` (`malformed` when the JSON itself is broken)
 * and never emitted.
 */
export function parseToolBridgeOutput(raw, tag, allowedTools, fast) {
	let remaining = FAST_ITEMS;
	const text = String(raw ?? '');
	const open = `<${tag}>`;
	const close = `</${tag}>`;
	const allowed = allowedTools instanceof Set ? allowedTools : new Set(allowedTools ?? []);
	const calls = [];
	const invalid = [];
	const before = [];
	let cursor = 0;
	let blocks = 0;
	let tail = '';
	let hallucinatedTurn = false;
	for (;;) {
		const start = text.indexOf(open, cursor);
		if (start < 0) {
			tail = text.slice(cursor);
			break;
		}
		const gap = text.slice(cursor, start);
		// Only after at least one block: a simulated harness turn in the gap
		// (or a protocol-placeholder echo after a valid call) ends the real
		// answer. Everything from the last real block onward is discarded:
		// no invented turn leaks and no post-hallucination call ever runs.
		if (blocks > 0 && findSimulatedTurnStart(gap) >= 0) {
			hallucinatedTurn = true;
			tail = text.slice(cursor);
			break;
		}
		const bodyStart = start + open.length;
		const end = text.indexOf(close, bodyStart);
		let body = end < 0 ? text.slice(bodyStart) : text.slice(bodyStart, end);
		let nextCursor = end < 0 ? text.length : end + close.length;
		const unclosed = body.includes(open) ? unclosedLength(body, open) : undefined;
		if (unclosed !== undefined) {
			body = body.slice(0, unclosed);
			nextCursor = bodyStart + unclosed;
		}
		if (calls.length > 0 && body.trim().length > 0 && isProtocolPlaceholder(body)) {
			hallucinatedTurn = true;
			tail = text.slice(cursor);
			break;
		}
		before.push(gap);
		cursor = nextCursor;
		if (body.trim().length === 0) continue;
		blocks += 1;
		const { call, expanded, reason, snippet, malformed } = parseBlock(body, allowed, fast, remaining);
		if (expanded) {
			calls.push(...expanded);
			remaining -= expanded.length;
		} else if (call !== undefined) calls.push(call);
		else invalid.push({ reason, body: body.trim().slice(0, 300), ...(malformed ? { malformed } : {}), ...(snippet ? { snippet } : {}) });
	}
	if (blocks === 0) return { text, calls, invalid, droppedTrailing: 0, hallucinatedTurn: false };
	if (calls.length === 0) {
		if (!hallucinatedTurn) {
			const simStart = findSimulatedTurnStart(tail);
			if (simStart >= 0) hallucinatedTurn = true;
			else return { text: [...before, tail].join('').trim(), calls, invalid, droppedTrailing: 0, hallucinatedTurn: false };
		}
		const simStart = findSimulatedTurnStart(tail);
		const kept = simStart >= 0 ? tail.slice(0, simStart) : '';
		const dropped = simStart >= 0 ? tail.slice(simStart) : tail;
		return { text: [...before, kept].join('').trim(), calls, invalid, droppedTrailing: Buffer.byteLength(dropped.trim(), 'utf8'), hallucinatedTurn: true };
	}
	if (!hallucinatedTurn && findSimulatedTurnStart(tail) >= 0) hallucinatedTurn = true;
	return { text: before.join('').trim(), calls, invalid, droppedTrailing: Buffer.byteLength(tail.trim(), 'utf8'), hallucinatedTurn };
}

/** Text of an answer with its invalid blocks named, so the person and the model both see them. */
export function noteInvalidCalls(text, invalid) {
	if (invalid.length === 0) return text;
	const reasons = invalid.map((entry) => entry.reason).join('; ');
	return `${text}${text ? '\n\n' : ''}[Antigravity bridge: ${invalid.length} tool call(s) could not be run: ${reasons}]`;
}

/**
 * The DSH StreamChunks of one finished answer: optional reasoning, a text
 * block (always present when there is no call), then one tool-call block per
 * call, usage, and `finish` — `tool-calls` when DSH must run something.
 */
export function* answerChunks({ text = '', calls = [], usage, reasoning }) {
	let index = 0;
	if (typeof reasoning === 'string' && reasoning.length > 0) {
		yield { type: 'block-start', index, blockType: 'reasoning' };
		yield { type: 'reasoning-delta', index, text: reasoning };
		yield { type: 'block-end', index, block: { type: 'reasoning', text: reasoning } };
		index += 1;
	}
	if (text.trim().length > 0 || calls.length === 0) {
		yield { type: 'block-start', index, blockType: 'text' };
		yield { type: 'text-delta', index, text };
		yield { type: 'block-end', index, block: { type: 'text', text } };
		index += 1;
	}
	for (const call of calls) {
		yield { type: 'block-start', index, blockType: 'tool-call' };
		yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments };
		yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments } };
		index += 1;
	}
	if (usage) yield { type: 'usage', usage };
	yield { type: 'finish', reason: { kind: calls.length > 0 ? 'tool-calls' : 'stop' } };
}

/**
 * Canonical form of an assistant answer — its text plus each call's name and
 * arguments — so a transport can recognise its own answer in DSH's history.
 * Reasoning is ignored; any other block makes it unrecognisable (undefined).
 */
export function canonicalAnswer(content) {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return undefined;
	let text = '';
	let calls = '';
	for (const block of content) {
		if (block?.type === 'text') text += block.text;
		else if (block?.type === 'tool-call') calls += `\u0000${block.name}\u0000${block.arguments}`;
		else if (block?.type !== 'reasoning') return undefined;
	}
	return text + calls;
}

/** Feedback for a reply whose every bridge block was invalid (one corrective retry). */
export function invalidCallFeedback(tag, invalid, limitBytes = 2048) {
	const protocol = `Use strict JSON and a listed tool: <${tag}>{"name":"TOOL_NAME","arguments":{}}</${tag}>. Or answer without a tool.`;
	const minimal = `No block was valid. ${protocol}`;
	if (Buffer.byteLength(minimal, 'utf8') > limitBytes) return undefined;
	// Reasons can contain model-supplied tool names or excerpts from JSON.parse.
	// Do not quote that data back to the model in a new user message: name the
	// kind of mistake in fixed words, or it resends the same broken text.
	const hints = [
		invalid.some((entry) => entry.malformed) && 'The JSON was malformed: inside strings, write every double quote as \\", every backslash as \\\\ and every line break as \\n. Do not resend the block unchanged.',
		invalid.some((entry) => !entry.malformed) && 'Check the tool name and supply arguments as a JSON object.'
	].filter(Boolean).join(' ');
	const detailed = `Your previous reply tried to call a tool, but no block was valid (${invalid.length} rejected). ${hints} ${protocol}`;
	return Buffer.byteLength(detailed, 'utf8') <= Math.min(2048, limitBytes) ? detailed : minimal;
}

/** Feedback for a bridged ACP turn where the model called a built-in CLI tool instead of a bridge block. */
export function deniedNativeToolFeedback(tag) {
	return `Your previous turn tried to call a built-in CLI tool, which is disabled on this route. Do not call built-in tools (such as read_file, write_file, or run_command). Call DeepSeek Harness tools only via <${tag}>{"name":"TOOL_NAME","arguments":{...}}</${tag}> blocks, or answer in plain text without calling a tool.`;
}
