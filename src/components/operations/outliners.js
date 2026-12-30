/**
 * Multi-language lexical outliner + skeleton formatter + LRU outline cache
 * validated by (mtimeMs, ctimeMs, size, ino, dev).
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';

const MAX_CACHE_ENTRIES = 256;
export const OUTLINE_MAX_BYTES = 1024 * 1024;
const outlineCache = new Map();

const EXT_LANG = new Map([
	['.js', 'js'], ['.mjs', 'js'], ['.cjs', 'js'], ['.jsx', 'js'],
	['.ts', 'ts'], ['.mts', 'ts'], ['.cts', 'ts'], ['.tsx', 'ts'],
	['.py', 'python'], ['.pyi', 'python'],
	['.go', 'go'],
	['.rs', 'rust'],
	['.c', 'c'], ['.h', 'c'], ['.cpp', 'cpp'], ['.cc', 'cpp'], ['.cxx', 'cpp'], ['.hpp', 'cpp'], ['.m', 'objc'], ['.mm', 'objc'],
	['.java', 'java'], ['.kt', 'kotlin'], ['.kts', 'kotlin'], ['.cs', 'csharp'], ['.swift', 'swift'],
	['.vue', 'sfc'], ['.svelte', 'sfc'], ['.astro', 'sfc'], ['.html', 'html'], ['.css', 'css'], ['.scss', 'css'],
	['.sql', 'sql'],
	['.yml', 'yaml'], ['.yaml', 'yaml'], ['.json', 'json'],
	['.md', 'markdown'], ['.mdx', 'markdown'],
	['.proto', 'proto'], ['.graphql', 'graphql'], ['.gql', 'graphql'],
	['.tf', 'hcl'], ['.hcl', 'hcl'],
	['.lua', 'lua'],
	['.sh', 'shell'], ['.bash', 'shell'], ['.zsh', 'shell'], ['.ps1', 'ps1'], ['.psm1', 'ps1'],
	['.gd', 'gdscript'],
]);

export function detectLanguage(filePath) {
	const base = basename(String(filePath ?? '')).toLowerCase();
	if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
	if (base === 'makefile' || base === 'gnumakefile') return 'makefile';
	return EXT_LANG.get(extname(base)) ?? 'generic';
}

function countBracesOutsideStrings(line) {
	let delta = 0;
	let quote = null;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (quote) {
			if (ch === '\\') { i += 1; continue; }
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '/' && line[i + 1] === '/') break;
		if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
		if (ch === '{') delta += 1;
		else if (ch === '}') delta -= 1;
	}
	return delta;
}

function findBraceEnd(lines, startIdx) {
	let depth = 0;
	let opened = false;
	for (let i = startIdx; i < lines.length; i += 1) {
		const d = countBracesOutsideStrings(lines[i]);
		if (lines[i].includes('{')) opened = true;
		depth += d;
		if (opened && depth <= 0) return i + 1;
	}
	return startIdx + 1;
}

function findIndentEnd(lines, startIdx) {
	const baseIndent = (lines[startIdx].match(/^([ \t]*)/u)?.[1] ?? '').length;
	let lastNonEmpty = startIdx;
	for (let i = startIdx + 1; i < lines.length; i += 1) {
		const line = lines[i];
		if (!line.trim() || /^\s*#/u.test(line)) continue;
		const indent = (line.match(/^([ \t]*)/u)?.[1] ?? '').length;
		if (indent <= baseIndent) return lastNonEmpty + 1;
		lastNonEmpty = i;
	}
	return lastNonEmpty + 1;
}

function outlineMarkdown(lines) {
	const symbols = [];
	const lastLine = lines.length > 1 && lines.at(-1) === '' ? lines.length - 1 : lines.length;
	for (let i = 0; i < lines.length; i += 1) {
		const m = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(lines[i]);
		if (!m) continue;
		const level = m[1].length;
		symbols.push({ name: m[2].trim(), kind: `h${level}`, startLine: i + 1, endLine: lastLine, signature: lines[i].trim(), depth: level - 1, parent: null });
	}
	for (let i = 0; i < symbols.length; i += 1) {
		for (let j = i + 1; j < symbols.length; j += 1) {
			if (symbols[j].depth <= symbols[i].depth) {
				symbols[i].endLine = symbols[j].startLine - 1;
				break;
			}
		}
	}
	return symbols;
}

function outlinePython(lines) {
	const symbols = [];
	const classStack = [];
	for (let i = 0; i < lines.length; i += 1) {
		const m = /^([ \t]*)(async\s+def|def|class)\s+([A-Za-z_][\w]*)/u.exec(lines[i]);
		if (!m) continue;
		const indent = m[1].length;
		while (classStack.length > 0 && classStack.at(-1).indent >= indent) classStack.pop();
		const kind = m[2] === 'class' ? 'class' : 'fn';
		const parent = classStack.at(-1)?.name ?? null;
		const endLine = findIndentEnd(lines, i);
		const sym = { name: m[3], kind, startLine: i + 1, endLine, signature: lines[i].trim().slice(0, 140), depth: classStack.length, parent };
		symbols.push(sym);
		if (kind === 'class') classStack.push({ name: m[3], indent });
	}
	return symbols;
}

function outlineYamlOrMakefile(lines, lang) {
	const symbols = [];
	const re = lang === 'makefile'
		? /^([A-Za-z0-9_.-]+)\s*:(?!=)/u
		: /^([A-Za-z0-9_.-]+)\s*:/u;
	for (let i = 0; i < lines.length; i += 1) {
		const m = re.exec(lines[i]);
		if (!m) continue;
		symbols.push({ name: m[1], kind: lang === 'makefile' ? 'target' : 'key', startLine: i + 1, endLine: findIndentEnd(lines, i), signature: lines[i].trim().slice(0, 120), depth: 0, parent: null });
	}
	return symbols;
}

function outlineJson(lines) {
	const symbols = [];
	for (let i = 0; i < lines.length; i += 1) {
		const m = /^\s{1,4}"([^"]+)"\s*:/u.exec(lines[i]);
		if (!m) continue;
		const endLine = lines[i].includes('{') ? findBraceEnd(lines, i) : i + 1;
		symbols.push({ name: m[1], kind: 'key', startLine: i + 1, endLine, signature: lines[i].trim().slice(0, 120), depth: 0, parent: null });
	}
	return symbols;
}

function outlineBraceLanguage(lines, lang) {
	const symbols = [];
	const containerStack = [];
	let braceDepth = 0;

	for (let i = 0; i < lines.length; i += 1) {
		const raw = lines[i];
		const trimmed = raw.trim();
		while (containerStack.length > 0 && braceDepth < containerStack.at(-1).bodyDepth) containerStack.pop();

		if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
			braceDepth = Math.max(0, braceDepth + countBracesOutsideStrings(raw));
			continue;
		}

		let match = null;
		let kind = null;
		let name = null;

		if (lang === 'js' || lang === 'ts' || lang === 'sfc') {
			if ((match = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/u.exec(trimmed))) { kind = 'class'; name = match[1]; }
			else if ((match = /^(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/u.exec(trimmed))) { kind = trimmed.includes('interface') ? 'interface' : trimmed.includes('enum') ? 'enum' : 'type'; name = match[1]; }
			else if ((match = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/u.exec(trimmed))) { kind = 'fn'; name = match[1]; }
			else if ((match = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/u.exec(trimmed))) { kind = 'fn'; name = match[1]; }
			else if (containerStack.length > 0 && (match = /^(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*\*?(#?[A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{/u.exec(trimmed))) {
				if (!/^(?:if|for|while|switch|catch|return|throw|new)$/u.test(match[1])) { kind = 'method'; name = match[1]; }
			}
		} else if (lang === 'go') {
			if ((match = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][\w]*)/u.exec(trimmed))) { kind = 'fn'; name = match[1]; }
			else if ((match = /^type\s+([A-Za-z_][\w]*)\s+(struct|interface)/u.exec(trimmed))) { kind = match[2]; name = match[1]; }
		} else if (lang === 'rust') {
			if ((match = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][\w]*)/u.exec(trimmed))) { kind = 'fn'; name = match[1]; }
			else if ((match = /^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod|impl)\s+(?:<[^>]+>\s*)?([A-Za-z_][\w:]*)/u.exec(trimmed))) { kind = match[1]; name = match[2]; }
		} else if (lang === 'sql') {
			if ((match = /^create\s+(?:or\s+replace\s+)?(table|view|function|procedure|index|trigger)\s+(?:if\s+not\s+exists\s+)?(["`]?[A-Za-z_][\w.]*["`]?)/iu.exec(trimmed))) { kind = match[1].toLowerCase(); name = match[2]; }
		} else if (lang === 'proto' || lang === 'graphql') {
			if ((match = /^(message|service|enum|rpc|type|interface|input|union|query|mutation)\s+([A-Za-z_][\w]*)/u.exec(trimmed))) { kind = match[1]; name = match[2]; }
		} else if (lang === 'hcl') {
			if ((match = /^(resource|data|module|variable|output|locals)\s+"?([A-Za-z0-9_.-]+)"?/u.exec(trimmed))) { kind = match[1]; name = match[2]; }
		} else if (lang === 'dockerfile') {
			if ((match = /^(FROM|STAGE|ENTRYPOINT|CMD)\s+(.+)/iu.exec(trimmed))) { kind = match[1].toLowerCase(); name = match[2].slice(0, 60); }
		} else if (lang === 'shell' || lang === 'ps1') {
			if ((match = /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)/u.exec(trimmed)) || (match = /^function\s+([A-Za-z_][\w:-]*)/iu.exec(trimmed))) { kind = 'fn'; name = match[1]; }
		} else {
			// Java, Kotlin, C#, Swift, C/C++, Lua, CSS, generic
			if ((match = /^(?:(?:public|private|protected|internal|export|static|final|abstract|virtual|override|async|suspend|local)\s+)*(class|struct|interface|enum|protocol|object|record|namespace|trait)\s+([A-Za-z_][\w]*)/u.exec(trimmed))) { kind = match[1]; name = match[2]; }
			else if ((match = /^(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|suspend|inline|local)\s+)*(?:func|fun|fn|function|def|sub)\s+([A-Za-z_][\w.:]*)/u.exec(trimmed))) { kind = 'fn'; name = match[1]; }
			else if (lang === 'css' && (match = /^([.#@][A-Za-z0-9_-][^{]*?)\s*\{/u.exec(trimmed))) { kind = 'rule'; name = match[1].trim().slice(0, 60); }
		}

		if (kind && name) {
			const parent = containerStack.at(-1)?.name ?? null;
			const endLine = trimmed.includes('{') || (lines[i + 1]?.trim().startsWith('{')) ? findBraceEnd(lines, i) : i + 1;
			symbols.push({
				name,
				kind,
				startLine: i + 1,
				endLine,
				signature: trimmed.replace(/\s*\{\s*$/u, '').slice(0, 140),
				depth: containerStack.length,
				parent,
			});
			if (kind === 'class' || kind === 'interface' || kind === 'struct' || kind === 'trait' || kind === 'impl' || kind === 'namespace' || kind === 'service') {
				containerStack.push({ name, bodyDepth: braceDepth + 1 });
			}
		}

		braceDepth = Math.max(0, braceDepth + countBracesOutsideStrings(raw));
	}
	return symbols;
}

/**
 * Extract lexical symbols with [startLine, endLine] ranges from file text.
 */
export function parseOutline(text, filePath) {
	if (typeof text !== 'string' || text.length === 0) return [];
	const lang = detectLanguage(filePath);
	const lines = text.split(/\r?\n/u);
	if (lang === 'markdown') return outlineMarkdown(lines);
	if (lang === 'python' || lang === 'gdscript') return outlinePython(lines);
	if (lang === 'yaml' || lang === 'makefile') return outlineYamlOrMakefile(lines, lang);
	if (lang === 'json') return outlineJson(lines);
	return outlineBraceLanguage(lines, lang);
}

/**
 * Read & parse a file's outline with an LRU cache validated by
 * (mtimeMs, ctimeMs, size, ino, dev).
 */
export function getFileOutline(absPath) {
	let st;
	try { st = statSync(absPath); } catch { return null; }
	if (!st.isFile() || st.size > OUTLINE_MAX_BYTES) return null;
	const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}:${st.dev}`;
	const cached = outlineCache.get(absPath);
	if (cached && cached.sig === sig) {
		// Refresh LRU position
		outlineCache.delete(absPath);
		outlineCache.set(absPath, cached);
		return cached;
	}
	let raw;
	try { raw = readFileSync(absPath, 'utf8'); } catch { return null; }
	if (raw.includes('\0')) return null;
	const lineCount = raw.split(/\r?\n/u).length;
	const symbols = parseOutline(raw, absPath);
	const entry = { sig, lineCount, language: detectLanguage(absPath), symbols };
	outlineCache.set(absPath, entry);
	if (outlineCache.size > MAX_CACHE_ENTRIES) {
		const oldest = outlineCache.keys().next().value;
		outlineCache.delete(oldest);
	}
	return entry;
}

/**
 * Format an outline entry as compact `outline` or `skeleton` text.
 */
export function formatOutline(relPath, entry, { mode = 'outline', maxSymbols = 120 } = {}) {
	if (!entry) return `${relPath}: (unreadable or binary)`;
	const header = `${relPath} (${entry.language}, ${entry.lineCount} lines, ${entry.symbols.length} symbols)`;
	if (entry.symbols.length === 0) return `${header}\n  (no top-level symbols detected)`;
	const slice = entry.symbols.slice(0, maxSymbols);
	const rows = [header];
	for (const sym of slice) {
		const indent = '  '.repeat(Math.min(sym.depth + 1, 4));
		const range = sym.endLine > sym.startLine ? `L${sym.startLine}-${sym.endLine}` : `L${sym.startLine}`;
		if (mode === 'skeleton') {
			rows.push(`${indent}${range}: ${sym.signature}`);
		} else {
			const qualified = sym.parent ? `${sym.parent}.${sym.name}` : sym.name;
			rows.push(`${indent}${range} ${sym.kind} ${qualified}`);
		}
	}
	if (entry.symbols.length > maxSymbols) {
		rows.push(`  [... ${entry.symbols.length - maxSymbols} more symbols omitted]`);
	}
	return rows.join('\n');
}

export function clearOutlineCache() {
	outlineCache.clear();
}
