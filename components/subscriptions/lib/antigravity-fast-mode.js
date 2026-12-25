/** Read-only bridge shorthand. No filesystem, shell, MCP or tool registration. */
import { createHash } from 'node:crypto';
export const BATCH_LIMIT = 6;
const symbolKey = word => createHash('sha256').update(word).digest('hex').slice(0, 16);
const MAX_LINES = 200;
// Rust-regex compatible (the DSH grep tool uses ripgrep). No lookarounds.
const OUTLINE = String.raw`^\s*(?:(?:export|default|async|public|protected|private|internal|static|final|abstract|override|open|pub|unsafe|suspend|sealed)\s+)*(?:(?:function\*?|class|interface|enum|type|struct|trait|def|fn|fun|func|object|namespace|record|impl|mod)\s+\w+|(?:const|let|var)\s+\w+\s*=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|\w+)\s*=>)|[A-Za-z_$][\w$<>.\[\],?]*\s+[\w$]+\s*\([^;{}]*\)\s*(?:\{|$)|[\w$]+\([^;{}]*\)\s*(?::[^;{}]+)?\s*\{)`;
const string = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const objectWith = (item, keys) => item !== null && typeof item === 'object' && !Array.isArray(item)
	&& Object.keys(item).every(key => keys.includes(key));

// A names-only catalog is not enough: only synthesize arguments when the
// underlying tool actually accepts them. Native names always take precedence.
export function fastCapabilities(tools, names) {
	const fast = {};
	const schema = name => {
		const tool = tools.find(t => t?.name === name);
		return tool?.parameters ?? tool?.inputSchema ?? tool?.input_schema;
	};
	const accepts = (s, keys) => s?.required === undefined || (Array.isArray(s.required) && s.required.every(k => keys.includes(k)));
	const grep = schema('grep');
	if (grep?.properties?.pattern?.type === 'string') {
		if (!names.includes('batch_search') && accepts(grep, ['pattern'])) {
			fast.batch_search = ['pattern', 'path', 'include'].filter(k => grep.properties[k]?.type === 'string');
		}
		if (!names.includes('quick_outline') && grep.properties.path?.type === 'string' && accepts(grep, ['pattern', 'path'])) fast.quick_outline = true;
	}
	const read = schema('read');
	if (names.includes('read') && read?.properties?.file_path?.type === 'string'
		&& ['offset', 'limit'].every(k => ['number', 'integer'].includes(read.properties[k]?.type))
		&& accepts(read, ['file_path', 'offset', 'limit'])) {
		if (!names.includes('read_slices')) fast.read_slices = true;
		if (!names.includes('search_context')) fast.search_context = true;
	}
	return fast;
}

export function fastInstructions(fast) {
	return [
		'Fast Mode: group independent lookups, never dependent actions. Keep check failures and exit status.',
		...(Object.keys(fast).length ? [`Use these bridge tools first for multiple files (one tagged block, ${BATCH_LIMIT} items total per reply). Large results may be excerpted; verify omissions with single targeted calls.`] : []),
		...(fast.search_context ? ['Prefer search_context for an exact identifier and its body in named files: {"pattern":"myFunc","paths":["a.ts"],"context":4}. Reads first 200 lines only, 1–12 surrounding lines; use grep for full search.'] : []),
		...(fast.batch_search ? [`Prefer batch_search for independent searches: {"queries":[{"pattern":"symbol"}]}; fields: ${fast.batch_search.join(', ')}.`] : []),
		...(fast.quick_outline ? ['Prefer quick_outline to locate declarations before broad reads: {"paths":["a.ts","b.ts"]} (heuristic).'] : []),
		...(fast.read_slices ? [`Prefer read_slices over separate reads for multiple files: {"slices":[{"file_path":"a.ts","offset":1,"limit":${MAX_LINES}}]}; 1-based, max ${MAX_LINES} lines each.`] : [])
	];
}

export function expandFastCall(name, args, fast, allowed, remaining = BATCH_LIMIT) {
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

const EXCERPT_BYTES = 8192;
const EXPORTED_RETURN = Symbol('return of exported function');
// Only literal code-like words from the initiating user message. Never execute
// a query as a RegExp or interpolate user text into the bridge instructions.
function focusOf(message) {
	const content = message.content;
	const text = typeof content === 'string' ? content : Array.isArray(content)
		? content.filter(b => b?.type === 'text').map(b => b.text).join(' ') : '';
	if (/\b(?:entire|verbatim|complete|full|exact copy|integral|complet[oa]s?|inteir[oa]s?|sem cortes|all (?:test|task|log|line)s?|tod[oa]s (?:[oa]s )?(?:testes|tarefas|linhas|logs))\b|na [íi]ntegra|全文|完整/iu.test(text)) return null;
	const focus = new Set((text.slice(-4096).match(/[a-zA-Z_$][\w$]{2,}/gu) ?? [])
		.filter(word => /_|[a-z][A-Z]|^[A-Z]{3}|\d/u.test(word)).slice(-32));
	if (/\b(?:exported functions?|funç(?:ão|ões) exportadas?)\b/iu.test(text) && /\b(?:returns?|returned|retorn\w*)\b/iu.test(text)) focus.add(EXPORTED_RETURN);
	return focus;
}

const GAP = '\n[Fast Mode: omitted; use a targeted read for details]\n';
const declaration = /^\s*(?:\d+:\s*)?(?:(?:export|async|public|private|default|static)\s+)*(?:function|class|def|fn|interface|struct|enum|type|func|fun)\b/u;
// A request for the exported function's return need not name the symbol.
// Only infer focus when a single short, literal-returning declaration is visible.
// This is a selection hint, not an attempt to evaluate source code.
function simpleExport(lines) {
	const code = lines.map(s => s.replace(/^\s*(?:\d+:\s*)?/u, '').trim());
	const start = code.findIndex(s => /^export (?:default )?(?:async )?function [\w$]+\([^()]*\)\s*\{$/u.test(s));
	if (start < 0 || code.some((s, i) => /`|\/\*|\*\/|\\$|=>/u.test(s) || (i !== start && /\bexport\b/u.test(s)
		&& !/^export const [\w$]+\s*=\s*\{[^{}()]*\};?$/u.test(s)))) return;
	const value = /^(?:const [\w$]+\s*=\s*|return\s+)(?:'[^'\\]*'|"[^"\\]*"|-?\d+(?:\.\d+)?|true|false|null);?$/u;
	for (let i = start + 1; i < Math.min(start + 12, lines.length); i++) {
		if (!code[i]) continue;
		if (!value.test(code[i])) return;
		if (code[i].startsWith('return ')) {
			if (code[i + 1] !== '}') return;
			return Array.from({ length: i - start + 2 }, (_, j) => start + j);
		}
	}
}

function lineExcerpt(text, focus, literal, groupSize) {
	// Bound parsing even for adversarially long lines or huge tool results.
	if (text.length > 512_000) return;
	const lines = text.split('\n', 4097);
	if (lines.length < 4 || lines.length > 4096) return;
	const inferred = focus.has(EXPORTED_RETURN) && !literal ? simpleExport(lines) : undefined;
	if (focus.has(EXPORTED_RETURN) && !literal && !inferred) return { output: text };
	const hits = inferred ?? [], symbols = [], edges = [];
	let heading;
	for (const [i, line] of lines.entries()) {
		if (literal && line.trim() && !/^Line \d+:/u.test(line)) heading = i;
		if ((literal && line.includes(literal)) || (focus.size && line.match(/[a-zA-Z_$][\w$]*/gu)?.some(word => focus.has(word)))) {
			if (heading !== undefined && heading !== i) hits.push(heading);
			hits.push(i);
		}
		else if (declaration.test(line)) symbols.push(i);
	}
	if (!hits.length && !symbols.length) return;
	if (lines.some(line => Buffer.byteLength(line) > EXCERPT_BYTES)) {
		const clipped = byteExcerpt(text);
		return { output: hits.every(i => clipped.includes(lines[i])) ? clipped : text };
	}
	for (let i = 0; i < lines.length / 2; i++) edges.push(i, lines.length - 1 - i);
	const keep = new Set();
	// Independent per-call shares are stable across ACP deltas and replay. Spare
	// space is deliberately not consumed by sparse references. Never drop hits.
	const target = groupSize > 1 && hits.length
		? Math.min(Math.floor(16384 / groupSize), 3072 + 512 * hits.length) : EXCERPT_BYTES;
	let left = target - Buffer.byteLength(GAP);
	const nearby = new Set();
	if (!literal) for (const i of hits) {
		for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 5); j++) nearby.add(j);
	}
	for (const i of [0, lines.length - 1, ...hits, ...nearby, ...symbols, ...edges]) {
		if (keep.has(i)) continue;
		const cost = Buffer.byteLength(lines[i]) + 1 + (keep.has(i - 1) || keep.has(i + 1) ? 0 : Buffer.byteLength(GAP));
		if (cost > left) continue;
		keep.add(i);
		left -= cost;
	}
	if (hits.some(i => !keep.has(i))) return { output: text };
	if (!keep.has(0) || !keep.has(lines.length - 1)) {
		// A huge boundary line still permits a byte excerpt if all matches survive.
		const clipped = byteExcerpt(text);
		return { output: hits.every(i => clipped.includes(lines[i])) ? clipped : text };
	}
	return { output: renderLines(lines, keep), matched: hits.length > 0 };
}

function renderLines(lines, keep) {
	let last = -1, output = '';
	for (const i of [...keep].sort((a, b) => a - b)) {
		output += (i === 0 ? '' : i === last + 1 ? '\n' : GAP) + lines[i];
		last = i;
	}
	return output;
}

// A durable key identifies the requested symbol without adding non-schema fields
// to DSH read calls. Never search outside the returned lines or run model regex.
function contextExcerpt(text, context) {
	if (text.length > 128_000) return text;
	const lines = text.split('\n');
	if (lines.length > 256) return text;
	const keep = new Set([0, lines.length - 1]);
	const seen = new Map();
	let found = false;
	for (const [i, line] of lines.entries()) {
		for (const word of line.match(/[a-zA-Z_$][\w$]*/gu) ?? []) {
			if (word.length > 128) continue;
			if (seen.size >= 4096) return text;
			if (!seen.has(word)) seen.set(word, symbolKey(word));
			if (seen.get(word) !== context.key) continue;
			found = true;
			for (let j = Math.max(0, i - context.radius); j <= Math.min(lines.length - 1, i + context.radius); j++) keep.add(j);
			break;
		}
	}
	if (!found) return text;
	const output = renderLines(lines, keep);
	return Buffer.byteLength(output) < Buffer.byteLength(text) ? output : text;
}

// Match the already executed command. Never evaluate shell input or touch files.
function checkProgress(command) {
	if (typeof command !== 'string' || command.length > 512) return;
	const cmd = command.trim();
	if (!/^[\w:./\\ -]+$/u.test(cmd)) return;
	if (/^(?:npm (?:run )?test|node --test)(?: |$)/iu.test(cmd)) {
		return /^(?:✔ [^\r\n]{1,500} \([\d.]+ms\)|ok \d+ - [^#\r\n]{1,500})$/u;
	}
	if (/^(?:npx )?tsc(?: |$)/iu.test(cmd)) {
		return /^\[[\d: APM]+\] Project '[^']+' is up to date because newest input '[^']+' is older than output '[^']+'$/u;
	}
	if (/^(?:python(?:3)? -m )?pytest(?: |$)/iu.test(cmd)) return /^[\w./\\-]+\.py::[\w:.]+ +PASSED +\[ *\d{1,3}%\]$/u;
	if (/^dotnet test(?: |$)/iu.test(cmd)) return /^ +Passed [\w.]+ \[[\d.]+ ms\]$/u;
	if (/^(?:cmake --build|ninja)(?: |$)/iu.test(cmd)) return /^\[\d+\/\d+\] Building (?:C|CXX) object [\w./\\-]+\.(?:obj|o)$/u;
	if (/^(?:\.[/\\])?gradle(?:w(?:\.bat)?)?(?: +[\w:.-]+)+$/iu.test(cmd)) {
		return /^> Task :[\w:.-]+ (?:UP-TO-DATE|FROM-CACHE|NO-SOURCE)$/u;
	}
}

function foldProgress(text, progress) {
	if (text.length > 1_000_000) return text;
	const lines = text.split(/(?<=\n)/u);
	const output = [];
	for (let i = 0; i < lines.length;) {
		const start = i;
		while (i < lines.length && progress.test(lines[i].replace(/\r?\n$/u, ''))) i++;
		if (i - start >= 8) {
			output.push(lines[start], `[Fast Mode: ${i - start - 2} progress lines omitted]\n`, lines[i - 1]);
		} else {
			for (let j = start; j < i; j++) output.push(lines[j]);
		}
		if (i < lines.length) output.push(lines[i++]);
	}
	const short = output.join('');
	return short.length < text.length ? short : text;
}

function excerpt(text, focus, { ordinary, literal, context, groupSize, progress }) {
	if (!focus || typeof text !== 'string' || Buffer.byteLength(text) <= EXCERPT_BYTES) return text;
	if (progress) return foldProgress(text, progress);
	if (context) return contextExcerpt(text, context);
	const selected = lineExcerpt(text, focus, literal, groupSize);
	if (ordinary && !selected?.matched) return text;
	if (selected) return selected.output;
	return byteExcerpt(text);
}

function byteExcerpt(text) {
	const bytes = Buffer.from(text, 'utf8');
	const marker = `\n[Fast Mode: middle omitted from ${bytes.length} bytes. Use ordinary read/grep for exact details.]\n`;
	const budget = EXCERPT_BYTES - Buffer.byteLength(marker);
	let end = Math.floor(budget * 0.7);
	let start = bytes.length - (budget - end);
	// Never split a UTF-8 code point. The omission marker deliberately splits lines.
	while ((bytes[end] & 0xc0) === 0x80) end--;
	while ((bytes[start] & 0xc0) === 0x80) start++;
	return bytes.toString('utf8', 0, end) + marker + bytes.toString('utf8', start);
}

/** One-turn ACP receipt. Only a single unrestricted read can be reused. The
 * caller must discard it on paging, correction, client replacement or failure.
 * Never persist the result, arguments or receipt in the ACP binding store. */
export function projectFastAcpDelta(messages, bridge, from, previous) {
	const projected = projectFastResults(messages, bridge, from);
	if (!bridge?.fast || !bridge.names.includes('read') || from < 1 || messages.length !== from + 1) return projected;
	const assistant = messages[from - 1], result = messages[from];
	if (assistant?.role !== 'assistant' || !Array.isArray(assistant.content) || result?.role !== 'tool' || result.isError) return projected;
	const calls = assistant.content.filter(b => b?.type === 'tool-call');
	const call = calls[0];
	if (calls.length !== 1 || call.name !== 'read' || !/^agy_fast_call_[a-f0-9]{12}$/u.test(call.id) || result.toolCallId !== call.id) return projected;
	let args;
	try { args = JSON.parse(call.arguments); } catch { return projected; }
	if (!objectWith(args, ['file_path']) || !string(args.file_path)) return projected;
	const content = result.content;
	const raw = typeof content === 'string' ? content : Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined;
	if (typeof raw !== 'string' || !raw.isWellFormed() || Buffer.byteLength(raw) < 2048 || Buffer.byteLength(raw) > 65536) return projected;
	const user = messages.findLast(m => m?.role === 'user' && (m.source?.kind ?? 'user') === 'user');
	if (!user || !focusOf(user)) return projected;
	const digest = createHash('sha256').update(JSON.stringify([args.file_path, raw])).digest('hex');
	if (previous?.digest !== digest || call.id === previous.id) return { ...projected, receipt: { digest, id: call.id } };
	const text = `[Fast Mode: read unchanged since ${previous.id}. Use read with offset/limit for exact lines.]`;
	return { messages: [{ ...result, content: typeof content === 'string' ? text : [{ ...content[0], text }] }],
		fastSavedBytes: Buffer.byteLength(raw) - Buffer.byteLength(text), optimizations: 1, rereads: 1 };
}

// Reconstruct evidence only from the immediately preceding completed grep
// group. No scanning paths, shared session cache or dynamic header content.
function priorSearch(messages, index) {
	const results = new Map();
	let i = index - 1;
	while (messages[i]?.role === 'tool') {
		const m = messages[i--];
		if (m.isError || results.size >= BATCH_LIMIT || results.has(m.toolCallId)) return;
		const raw = typeof m.content === 'string' ? m.content : m.content?.length === 1 && m.content[0]?.type === 'text' ? m.content[0].text : undefined;
		if (typeof raw !== 'string' || raw.length > 128000) return;
		results.set(m.toolCallId, raw);
	}
	const step = messages[i];
	if (!results.size || step?.role !== 'assistant' || !Array.isArray(step.content)) return;
	const searches = step.content.filter(b => b?.type === 'tool-call');
	if (searches.length !== results.size) return;
	const byFile = new Map();
	for (const call of searches) {
		if (call.name !== 'grep' || !/^agy_fast_(?:call|grep)_[a-f0-9]{12}$/u.test(call.id) || !results.has(call.id)) return;
		let args;
		try { args = JSON.parse(call.arguments); } catch { return; }
		if (!string(args?.path) || !string(args.pattern) || !/^[A-Za-z_$][\w$]{2,127}$/u.test(args.pattern)) continue;
		if (!results.get(call.id).includes(args.pattern)) continue;
		if (!byFile.has(args.path)) byFile.set(args.path, new Set());
		byFile.get(args.path).add(args.pattern);
	}
	return byFile;
}

// Count only unrestricted ordinary reads in a compatible group. Other calls
// keep their own projection rules and never consume a read's byte allowance.
function parallelReads(calls, names) {
	if (calls.length < 2 || calls.length > BATCH_LIMIT || new Set(calls.map(b => b.id)).size !== calls.length) return 0;
	let count = 0;
	for (const b of calls) {
		if (!names.includes(b.name) || !/^agy_fast_call_[0-9a-f]{12}$/u.test(b.id)) return 0;
		let args;
		try { args = JSON.parse(b.arguments); } catch { return 0; }
		if (b.name === 'read' && string(args?.file_path)) {
			if (objectWith(args, ['file_path'])) count++;
		} else if (b.name === 'grep' && string(args?.pattern)) continue;
		else if (b.name !== 'pwsh' || !checkProgress(args?.command)) return 0;
	}
	return count >= 2 ? count : 0;
}

/** Project only the wire copy. In an ACP delta the preceding assistant call
 * was already sent; keep it as evidence, not as part of the new prompt. */
export function projectFastResults(messages, bridge, from = 0) {
	const selected = from ? messages.slice(from) : messages;
	if (!bridge?.fast) return { messages: selected };
	const pending = new Map();
	function remember(message, index) {
		if (message?.role !== 'assistant' || !Array.isArray(message.content)) return;
		pending.clear();
		const calls = message.content.filter(b => b?.type === 'tool-call');
		const parallel = parallelReads(calls, bridge.names);
		const searches = parallel && focus && bridge.names.includes('grep') ? priorSearch(messages, index) : undefined;
		for (const b of calls) {
			if (typeof b.id !== 'string') continue;
			if (b.name === 'pwsh' && bridge.names.includes('pwsh') && /^agy_fast_call_[a-f0-9]{12}$/u.test(b.id)) {
				let args;
				try { args = JSON.parse(b.arguments); } catch { continue; }
				const progress = checkProgress(args?.command);
				if (progress) pending.set(b.id, { progress });
				continue;
			}
			const match = /^agy_fast_context_([1-9]|1[0-2])_([a-f0-9]{16})_[a-f0-9]{12}$/u.exec(b.id);
			const kind = parallel || match ? 'read' : /^agy_fast_(grep|read)_[a-f0-9]{12}$/u.exec(b.id)?.[1];
			if (!kind || kind !== b.name || !bridge.names.includes(kind)) continue;
			let args;
			try { args = JSON.parse(b.arguments); } catch { continue; }
			if (!args) continue;
			const learned = searches?.get(args.file_path);
			if (parallel && (!(focus?.size || learned?.size) || !objectWith(args, ['file_path']) || !string(args.file_path))) continue;
			if (kind === 'read' && ((args.offset ?? 1) !== 1 || (args.limit ?? Infinity) <= 60)) continue;
			const literal = kind === 'grep' && typeof args.pattern === 'string' && /^[\w$-]{2,128}$/u.test(args.pattern) ? args.pattern : undefined;
			const context = match && { radius: Number(match[1]), key: match[2] };
			pending.set(b.id, { ordinary: Boolean(parallel), literal, context, learned, groupSize: parallel || Math.min(calls.length, BATCH_LIMIT) });
		}
	}
	let focus = new Set();
	const user = m => m?.role === 'user' && (m.source?.kind ?? 'user') === 'user';
	if (from) {
		for (let i = from - 1; i >= 0; i--) {
			if (user(messages[i])) { focus = focusOf(messages[i]); break; }
		}
		remember(messages[from - 1], from - 1);
	}
	let fastSavedBytes = 0, optimizations = 0;
	const projected = selected.map((message, index) => {
		if (user(message)) { focus = focusOf(message); pending.clear(); }
		remember(message, from + index);
		if (message?.role !== 'tool') return message;
		const policy = pending.get(message.toolCallId);
		pending.delete(message.toolCallId);
		if (!policy || message.isError) return message;
		const content = message.content;
		const raw = typeof content === 'string' ? content : Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined;
		const short = excerpt(raw, policy.learned && focus ? new Set([...focus, ...policy.learned]) : focus, policy);
		if (short === raw) return message;
		optimizations++;
		fastSavedBytes += Buffer.byteLength(raw) - Buffer.byteLength(short);
		return { ...message, content: typeof content === 'string' ? short : [{ ...content[0], text: short }] };
	});
	return { messages: projected, fastSavedBytes, optimizations };
}
