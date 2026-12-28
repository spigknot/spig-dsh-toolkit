/**
 * Fast Mode policy for the Antigravity route: which shortcuts to announce and
 * which part of a large tool result is worth sending. Pure and synchronous. It
 * reads what the route hands over and answers with positions, never with text.
 */
import { FAST_CALL_ID, FAST_ITEMS, LINE_GAP, byteGap, progressLines, renderFastView, symbolKey } from '../../core/agy-fast-view.js';
import { computeWaterFillBudgets } from './output-filter.js';

const SLICE_LINES = 200;
const EXCERPT_BYTES = 8192;
/** DSH's own pruner cut this result: a second cut would hide its mark, and the middle may have changed. */
const HOST_PRUNED = '[... tool result middle pruned ...]';
const EXPORTED_RETURN = Symbol('return of exported function');
const string = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const objectWith = (item, keys) => item !== null && typeof item === 'object' && !Array.isArray(item)
	&& Object.keys(item).every(key => keys.includes(key));
const parse = json => { try { return JSON.parse(json); } catch { return undefined; } };

// A names-only catalog is not enough: only synthesize arguments when the
// underlying tool actually accepts them. Native names always take precedence.
function capabilitiesOf(tools, names) {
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

function fastInstructions(fast) {
	return [
		'Fast Mode: group independent lookups, never dependent actions. Keep check failures and exit status.',
		...(Object.keys(fast).length ? [`Use these bridge tools first for multiple files (one tagged block, ${FAST_ITEMS} items total per reply). Large results may be excerpted; verify omissions with single targeted calls.`] : []),
		...(fast.search_context ? ['Prefer search_context for an exact identifier and its body in named files: {"pattern":"myFunc","paths":["a.ts"],"context":4}. Reads first 200 lines only, 1–12 surrounding lines; use grep for full search.'] : []),
		...(fast.batch_search ? [`Prefer batch_search for independent searches: {"queries":[{"pattern":"symbol"}]}; fields: ${fast.batch_search.join(', ')}.`] : []),
		...(fast.quick_outline ? ['Prefer quick_outline to locate declarations before broad reads: {"paths":["a.ts","b.ts"]} (heuristic).'] : []),
		...(fast.read_slices ? [`Prefer read_slices over separate reads for multiple files: {"slices":[{"file_path":"a.ts","offset":1,"limit":${SLICE_LINES}}]}; 1-based, max ${SLICE_LINES} lines each.`] : [])
	];
}

/**
 * What to announce for a tool catalog, or undefined when Fast Mode could not do
 * anything with it: an empty announcement only costs prompt bytes.
 */
export function fastOffer({ tools, delegated }) {
	const names = tools.map(tool => tool?.name);
	const capabilities = capabilitiesOf(tools, names);
	if (!['read', 'grep', 'pwsh'].some(name => names.includes(name))) return undefined;
	return { capabilities, instructions: [...fastInstructions(capabilities),
		...(delegated ? ['Delegated task: reuse verified findings, batch independent checks. Unless instructed otherwise, report concise findings with file:line evidence, checks and unresolved issues; avoid raw logs.'] : [])] };
}

// Only literal code-like words from the initiating user message. Never execute
// a query as a RegExp or interpolate user text into the bridge instructions.
function focusOf(text) {
	if (text === undefined) return new Set();
	if (/\b(?:entire|verbatim|complete|full|exact copy|integral|complet[oa]s?|inteir[oa]s?|sem cortes|all (?:test|task|log|line)s?|tod[oa]s (?:[oa]s )?(?:testes|tarefas|linhas|logs))\b|na [íi]ntegra|全文|完整/iu.test(text)) return null;
	const focus = new Set((text.slice(-4096).match(/[a-zA-Z_$][\w$]{2,}/gu) ?? [])
		.filter(word => /_|[a-z][A-Z]|^[A-Z]{3}|\d/u.test(word)).slice(-32));
	if (/\b(?:exported functions?|funç(?:ão|ões) exportadas?)\b/iu.test(text) && /\b(?:returns?|returned|retorn\w*)\b/iu.test(text)) focus.add(EXPORTED_RETURN);
	return focus;
}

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

function lineExcerpt(text, focus, literal, groupSize, waterBudget) {
	// Bound parsing even for adversarially long lines or huge tool results.
	if (text.length > 512_000) return;
	const lines = text.split('\n', 4097);
	if (lines.length < 4 || lines.length > 4096) return;
	const inferred = focus.has(EXPORTED_RETURN) && !literal ? simpleExport(lines) : undefined;
	if (focus.has(EXPORTED_RETURN) && !literal && !inferred) return {};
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
		return { view: clipped(text, lines, hits) };
	}
	for (let i = 0; i < lines.length / 2; i++) edges.push(i, lines.length - 1 - i);
	const keep = new Set();
	// Water-filling redistributes unused budget from tiny siblings in the same
	// step without ever shrinking below the equal share or dropping hits.
	const share = typeof waterBudget === 'number' && waterBudget > 0
		? Math.max(waterBudget, Math.floor(16384 / groupSize))
		: Math.floor(16384 / groupSize);
	const target = groupSize > 1 && hits.length
		? Math.min(share, 3072 + 512 * hits.length, EXCERPT_BYTES) : EXCERPT_BYTES;
	let left = target - Buffer.byteLength(LINE_GAP);
	const nearby = new Set();
	if (!literal) for (const i of hits) {
		for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 5); j++) nearby.add(j);
	}
	for (const i of [0, lines.length - 1, ...hits, ...nearby, ...symbols, ...edges]) {
		if (keep.has(i)) continue;
		const cost = Buffer.byteLength(lines[i]) + 1 + (keep.has(i - 1) || keep.has(i + 1) ? 0 : Buffer.byteLength(LINE_GAP));
		if (cost > left) continue;
		keep.add(i);
		left -= cost;
	}
	if (hits.some(i => !keep.has(i))) return {};
	if (!keep.has(0) || !keep.has(lines.length - 1)) {
		// A huge boundary line still permits a byte excerpt if all matches survive.
		return { view: clipped(text, lines, hits) };
	}
	return { view: { op: 'lines', keep: rangesOf(keep) }, matched: hits.length > 0 };
}

function rangesOf(keep) {
	const ranges = [];
	for (const i of [...keep].sort((a, b) => a - b)) {
		if (ranges.at(-1)?.[1] === i - 1) ranges.at(-1)[1] = i;
		else ranges.push([i, i]);
	}
	return ranges;
}

// A durable key identifies the requested symbol without adding non-schema fields
// to DSH read calls. Never search outside the returned lines or run model regex.
function contextExcerpt(text, context) {
	if (text.length > 128_000) return undefined;
	const lines = text.split('\n');
	if (lines.length > 256) return undefined;
	const keep = new Set([0, lines.length - 1]);
	const seen = new Map();
	let found = false;
	for (const [i, line] of lines.entries()) {
		for (const word of line.match(/[a-zA-Z_$][\w$]*/gu) ?? []) {
			if (word.length > 128) continue;
			if (seen.size >= 4096) return undefined;
			if (!seen.has(word)) seen.set(word, symbolKey(word));
			if (seen.get(word) !== context.key) continue;
			found = true;
			for (let j = Math.max(0, i - context.radius); j <= Math.min(lines.length - 1, i + context.radius); j++) keep.add(j);
			break;
		}
	}
	if (!found) return undefined;
	return { op: 'lines', keep: rangesOf(keep) };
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

function progressView(text, progress) {
	if (text.length > 1_000_000) return;
	const lines = progressLines(text);
	const drop = [];
	for (let i = 0; i < lines.length;) {
		const start = i;
		while (i < lines.length && progress.test(lines[i].replace(/\r?\n$/u, ''))) i++;
		if (i - start >= 8) drop.push([start + 1, i - 2]);
		if (i < lines.length) i++;
	}
	return drop.length ? { op: 'progress', drop } : undefined;
}

function bytesView(text) {
	const bytes = Buffer.from(text, 'utf8');
	const budget = EXCERPT_BYTES - Buffer.byteLength(byteGap(bytes.length));
	let head = Math.floor(budget * 0.7);
	let tail = bytes.length - (budget - head);
	// Never split a UTF-8 code point. The omission marker deliberately splits lines.
	while ((bytes[head] & 0xc0) === 0x80) head--;
	while ((bytes[tail] & 0xc0) === 0x80) tail++;
	return { op: 'bytes', head, tail };
}

/** The byte view, only when it still shows every requested line. */
function clipped(text, lines, hits) {
	const view = bytesView(text);
	const output = renderFastView(text, view);
	return hits.every(i => output.includes(lines[i])) ? view : undefined;
}

// Reconstruct evidence only from the immediately preceding completed grep
// group. No scanning paths, shared session cache or dynamic header content.
function priorSearch(prior) {
	if (!prior || prior.results.length > FAST_ITEMS || prior.calls.length !== prior.results.length) return;
	const results = new Map(prior.results.map(r => [r.id, r.text]));
	const byFile = new Map();
	for (const call of prior.calls) {
		if (call.name !== 'grep' || !/^agy_fast_(?:call|grep)_[a-f0-9]{12}$/u.test(call.id) || !results.has(call.id)) return;
		if (results.get(call.id).length > 128000) return;
		const args = parse(call.arguments);
		if (args === undefined) return;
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
	if (calls.length < 2 || calls.length > FAST_ITEMS || new Set(calls.map(b => b.id)).size !== calls.length) return 0;
	let count = 0;
	for (const b of calls) {
		if (!names.includes(b.name) || !FAST_CALL_ID.test(b.id)) return 0;
		let args;
		try { args = JSON.parse(b.arguments); } catch { return 0; }
		if (b.name === 'read' && string(args?.file_path)) {
			if (objectWith(args, ['file_path'])) count++;
		} else if (b.name === 'grep' && string(args?.pattern)) continue;
		else if (b.name !== 'pwsh' || !checkProgress(args?.command)) return 0;
	}
	return count >= 2 ? count : 0;
}

/** How one call's result may be shortened, or undefined to keep it whole. */
function policyFor(call, { calls, names, focus, parallel, searches }) {
	if (typeof call.id !== 'string') return;
	const args = parse(call.arguments);
	if (call.name === 'pwsh' && names.includes('pwsh') && FAST_CALL_ID.test(call.id)) {
		const progress = checkProgress(args?.command);
		return progress && { progress };
	}
	const match = /^agy_fast_context_([1-9]|1[0-2])_([a-f0-9]{16})_[a-f0-9]{12}$/u.exec(call.id);
	const kind = parallel || match ? 'read' : /^agy_fast_(grep|read)_[a-f0-9]{12}$/u.exec(call.id)?.[1];
	if (!kind || kind !== call.name || !names.includes(kind) || !args) return;
	const learned = searches?.get(args.file_path);
	if (parallel && (!(focus?.size || learned?.size) || !objectWith(args, ['file_path']) || !string(args.file_path))) return;
	if (kind === 'read' && ((args.offset ?? 1) !== 1 || (args.limit ?? Infinity) <= 60)) return;
	const literal = kind === 'grep' && typeof args.pattern === 'string' && /^[\w$-]{2,128}$/u.test(args.pattern) ? args.pattern : undefined;
	const context = match && { radius: Number(match[1]), key: match[2] };
	return { ordinary: Boolean(parallel), literal, context, learned, groupSize: parallel || Math.min(calls.length, FAST_ITEMS) };
}

function viewOf(text, focus, { ordinary, literal, context, groupSize, progress }, waterBudget) {
	if (Buffer.byteLength(text) <= EXCERPT_BYTES) return;
	if (progress) return progressView(text, progress);
	if (context) return contextExcerpt(text, context);
	const selected = lineExcerpt(text, focus, literal, groupSize, waterBudget);
	if (ordinary && !selected?.matched) return;
	return selected ? selected.view : bytesView(text);
}

/**
 * Views for the results of one step. A result without a view stays whole.
 * @param step `ask`: the person's message that started the chain, if any;
 *   `names`: tools of the bridge; `calls` and `results` of the step; `prior`:
 *   the step right before it. A result marked `unchanged` was proven by the
 *   route to be a repeat of the previous, fully delivered one.
 */
export function fastViews({ ask, names, calls, results, prior }) {
	const focus = focusOf(ask);
	if (!focus) return [];
	const parallel = parallelReads(calls, names);
	const searches = parallel && names.includes('grep') ? priorSearch(prior) : undefined;
	const waterBudgets = results.length > 1
		? computeWaterFillBudgets(results.map(r => Buffer.byteLength(r.text)), 16384, 1024)
		: null;
	const views = [];
	for (let idx = 0; idx < results.length; idx++) {
		const { id, text, unchanged } = results[idx];
		if (text.includes(HOST_PRUNED)) continue;
		const size = Buffer.byteLength(text);
		if (unchanged === true && size >= 2048 && size <= 65536) { views.push({ id, op: 'unchanged' }); continue; }
		const policy = policyFor(calls.find(call => call.id === id) ?? {}, { calls, names, focus, parallel, searches });
		const view = policy && viewOf(text, policy.learned ? new Set([...focus, ...policy.learned]) : focus, policy, waterBudgets?.[idx]);
		if (view) views.push({ id, ...view });
	}
	return views;
}
