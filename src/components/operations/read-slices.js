/**
 * Native `read_slices` implementation: reads numeric slices, `path:start-end`
 * lineRanges, and `path::Symbol,Class.method` symbol bodies in a single call
 * using the LRU outline cache and water-filling budget allocation.
 */
import { readFileSync } from 'node:fs';
import { locateInsideCwd } from './error-hydrate.js';
import { getFileOutline, OUTLINE_MAX_BYTES } from './outliners.js';
import { computeWaterFillBudgets } from './output-filter.js';

const MAX_TOTAL_BYTES = 24_000;
const MAX_ITEMS = 16;
const DEFAULT_SLICE_LIMIT = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

function resolveSymbolRange(entry, rawName) {
	if (!entry?.symbols?.length) return null;
	const target = rawName.trim();
	if (!target) return null;
	// 1. Exact qualified match (Class.method) or top-level name
	let hit = entry.symbols.find((s) => (s.parent ? `${s.parent}.${s.name}` : s.name) === target);
	if (hit) return hit;
	// 2. Bare symbol name match
	hit = entry.symbols.find((s) => s.name === target);
	if (hit) return hit;
	// 3. Case-insensitive fallback
	const lower = target.toLowerCase();
	return entry.symbols.find((s) => s.name.toLowerCase() === lower || (s.parent && `${s.parent}.${s.name}`.toLowerCase() === lower)) ?? null;
}

function parseLineRangeSpec(spec) {
	// e.g. "src/app.ts:10-40,90-120"
	const colon = spec.lastIndexOf(':');
	if (colon <= 0) return [];
	const filePath = spec.slice(0, colon).trim();
	const rangesPart = spec.slice(colon + 1).trim();
	const out = [];
	for (const part of rangesPart.split(',')) {
		const m = /^(\d+)(?:-(\d+))?$/u.exec(part.trim());
		if (!m) continue;
		const start = Math.max(1, Number.parseInt(m[1], 10));
		const end = m[2] ? Math.max(start, Number.parseInt(m[2], 10)) : start;
		out.push({ filePath, start, end, label: `${filePath}:L${start}-${end}` });
	}
	return out;
}

function parseSymbolSpec(spec) {
	// e.g. "src/app.ts::foo,Bar.baz"
	const idx = spec.indexOf('::');
	if (idx <= 0) return [];
	const filePath = spec.slice(0, idx).trim();
	const names = spec.slice(idx + 2).split(',').map((s) => s.trim()).filter(Boolean);
	return names.map((symbol) => ({ filePath, symbol }));
}

function renderLines(lines, start, end) {
	const clampedStart = Math.max(1, start);
	const clampedEnd = Math.min(lines.length, end);
	const out = [];
	for (let ln = clampedStart; ln <= clampedEnd; ln += 1) {
		out.push(`${ln}: ${lines[ln - 1] ?? ''}`);
	}
	return out.join('\n');
}

function truncateToBudget(text, maxBytes) {
	if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
	const lines = text.split('\n');
	const kept = [];
	let used = 0;
	const footer = '\n[... truncated to slice budget ...]';
	const limit = Math.max(64, maxBytes - Buffer.byteLength(footer, 'utf8'));
	for (const line of lines) {
		const cost = Buffer.byteLength(line, 'utf8') + 1;
		if (kept.length > 0 && used + cost > limit) {
			const remaining = limit - used - 1;
			if (kept.length === 1 && remaining >= 32) {
				const buf = Buffer.from(line, 'utf8');
				let end = Math.min(buf.length, remaining);
				while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
				if (end > 0) kept.push(buf.subarray(0, end).toString('utf8'));
			}
			break;
		}
		kept.push(line);
		used += cost;
	}
	return `${kept.join('\n')}${footer}`;
}

/**
 * Execute a `read_slices` request strictly confined to `cwd`.
 */
export function executeReadSlices(args, cwd) {
	const requests = [];
	if (Array.isArray(args?.slices)) {
		for (const item of args.slices) {
			if (!item || typeof item.file_path !== 'string') continue;
			const offset = Math.max(1, Number.isFinite(item.offset) ? Math.floor(item.offset) : 1);
			const limit = Math.max(1, Math.min(400, Number.isFinite(item.limit) ? Math.floor(item.limit) : DEFAULT_SLICE_LIMIT));
			requests.push({ kind: 'range', filePath: item.file_path, start: offset, end: offset + limit - 1, label: `${item.file_path}:L${offset}-${offset + limit - 1}` });
		}
	}
	if (Array.isArray(args?.lineRanges)) {
		for (const spec of args.lineRanges) {
			if (typeof spec === 'string') {
				for (const r of parseLineRangeSpec(spec)) requests.push({ kind: 'range', ...r });
			}
		}
	}
	if (Array.isArray(args?.symbols)) {
		for (const spec of args.symbols) {
			if (typeof spec === 'string') {
				for (const s of parseSymbolSpec(spec)) requests.push({ kind: 'symbol', ...s });
			}
		}
	}
	if (requests.length === 0) {
		return 'No slices, lineRanges, or symbols provided.';
	}

	const capped = requests.slice(0, MAX_ITEMS);
	const fileCache = new Map();
	const rawBlocks = [];

	for (const req of capped) {
		const resolved = locateInsideCwd(cwd, req.filePath);
		if (!resolved) {
			rawBlocks.push(`=== ${req.filePath} ===\n[error: file not found, outside workspace, or restricted]`);
			continue;
		}
		if (resolved.size > MAX_FILE_BYTES) {
			rawBlocks.push(`=== ${resolved.rel} ===\n[error: file too large (${(resolved.size / 1048576).toFixed(1)} MiB, limit ${MAX_FILE_BYTES / 1048576} MiB)]`);
			continue;
		}
		let lines = fileCache.get(resolved.realFile);
		if (!lines) {
			try {
				const raw = readFileSync(resolved.realFile, 'utf8');
				if (raw.includes('\0')) {
					rawBlocks.push(`=== ${resolved.rel} ===\n[error: binary file]`);
					continue;
				}
				lines = raw.split(/\r?\n/u);
				fileCache.set(resolved.realFile, lines);
			} catch {
				rawBlocks.push(`=== ${resolved.rel} ===\n[error: could not read file]`);
				continue;
			}
		}

		if (req.kind === 'symbol') {
			const outline = getFileOutline(resolved.realFile);
			const sym = resolveSymbolRange(outline, req.symbol);
			if (!outline && resolved.size > OUTLINE_MAX_BYTES) {
				rawBlocks.push(`=== ${resolved.rel}::${req.symbol} ===\n[error: file too large to outline (${(resolved.size / 1048576).toFixed(1)} MiB); use lineRanges]`);
				continue;
			}
			if (!sym) {
				const avail = (outline?.symbols ?? []).slice(0, 12).map((s) => (s.parent ? `${s.parent}.${s.name}` : s.name));
				rawBlocks.push(`=== ${resolved.rel}::${req.symbol} ===\n[symbol not found; available: ${avail.join(', ') || 'none'}]`);
				continue;
			}
			const body = renderLines(lines, sym.startLine, sym.endLine);
			rawBlocks.push(`=== ${resolved.rel}::${req.symbol} (L${sym.startLine}-${sym.endLine}) ===\n${body}`);
		} else {
			const end = Math.min(lines.length, req.end);
			const body = renderLines(lines, req.start, end);
			rawBlocks.push(`=== ${resolved.rel} (L${req.start}-${end} of ${lines.length}) ===\n${body}`);
		}
	}

	const sizes = rawBlocks.map((b) => Buffer.byteLength(b, 'utf8'));
	const budgets = computeWaterFillBudgets(sizes, MAX_TOTAL_BYTES, 512);
	const finalBlocks = rawBlocks.map((b, i) => truncateToBudget(b, budgets[i]));
	if (requests.length > MAX_ITEMS) {
		finalBlocks.push(`[... ${requests.length - MAX_ITEMS} additional requests omitted (max ${MAX_ITEMS}) ...]`);
	}
	return finalBlocks.join('\n\n');
}
