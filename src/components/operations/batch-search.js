/**
 * Native `batch_search` implementation: executes up to 8 independent queries
 * (text, regex, symbol def-first, related, fuzzy, glob with mtime sort, and
 * hardened read-only git) in a single call with water-filling budgets.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { isSensitivePath, resolveInsideCwd } from './error-hydrate.js';
import { globMatcher } from './glob.js';
import { stripAnsi } from './output-filter.js';
import { getFileOutline } from './outliners.js';
import { computeWaterFillBudgets } from './output-filter.js';

const MAX_QUERIES = 8;
const MAX_TOTAL_BYTES = 24_000;
const MAX_FILES_WALK = 5000;
const MAX_FILE_BYTES = 512 * 1024;
/** For the one file a query names in `path`. */
const MAX_NAMED_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MATCHES_PER_QUERY = 40;

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'target', '__pycache__', '.venv', 'venv', 'coverage', '.cache']);
const SKIP_FILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'Cargo.lock', 'poetry.lock', 'Gemfile.lock', 'composer.lock']);
const GIT_READONLY_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'branch', 'show', 'rev-parse', 'ls-files']);
const PATCH_SUBCOMMANDS = new Set(['diff', 'log', 'show']);
/** An empty `diff.external` would make every diff fail instead. */
const NO_EXTERNAL_DIFF = ['--no-ext-diff', '--no-textconv'];
const GIT_FORBIDDEN_LONG_FLAGS = 'output|exec|ext-diff|textconv|no-index|git-dir|work-tree|namespace|super-prefix|config|config-env|upload-pack|receive-pack|edit|editor|write|prune|gc|repack|fsck|force|delete|move|copy|set-upstream-to|unset-upstream|edit-description|track|no-track|create-reflog'.split('|');
const GIT_FORBIDDEN_SHORT_FLAG_RE = /^-(?:[oO]|c|x)(?:$|=|.+)/u;
/** Git also accepts the start of a long option, so "--outp=x" writes a file like "--output=x". */
function isForbiddenLongFlag(token) {
	const name = /^--([^=]+)/u.exec(token)?.[1].toLowerCase();
	return name !== undefined && name !== 'text' && GIT_FORBIDDEN_LONG_FLAGS.some((flag) => flag === name || (name.length > 2 && flag.startsWith(name)));
}
/** The last option wins, so patches always have the headers `hideRestrictedPatches` looks for. */
const PLAIN_PATCH = ['--no-color', '--line-prefix=', '--src-prefix=a/', '--dst-prefix=b/'];
const GIT_BRANCH_ALLOWED_FLAGS = new Set([
	'-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose',
	'-l', '--list', '--show-current', '--merged', '--no-merged',
	'--contains', '--no-contains', '--points-at', '--abbrev', '--no-abbrev',
	'--no-color', '-q', '--quiet', '--column', '--no-column', '-i', '--ignore-case',
]);
const GIT_BRANCH_ALLOWED_PREFIXES = [
	'--sort=', '--format=', '--abbrev=', '--color=',
	'--points-at=', '--contains=', '--no-contains=', '--merged=', '--no-merged=',
];
const GIT_BRANCH_LIST_TRIGGERS = new Set(['-l', '--list', '--merged', '--no-merged', '--contains', '--no-contains', '--points-at']);

function shouldSkipFile(name) {
	if (SKIP_FILES.has(name) || isSensitivePath(name)) return true;
	if (/\.(?:min\.(?:js|css)|map|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|gz|tar|exe|dll|so|dylib|node|wasm)$/iu.test(name)) return true;
	return false;
}

/**
 * Files under `subPath`, or null when it is missing, outside the workspace or
 * restricted. `named` marks a query for one file; `partial` a walk that stopped.
 */
function walkFiles(rootDir, subPath = '') {
	const start = subPath ? resolve(rootDir, subPath) : rootDir;
	let realStart;
	try { realStart = realpathSync(start); } catch { return null; }
	const relStart = relative(rootDir, realStart).replace(/\\/g, '/');
	if (relStart === '..' || relStart.startsWith('../') || relStart.startsWith('/') || isAbsolute(relStart) || /^[A-Za-z]:/u.test(relStart)) return null;

	try {
		const st = statSync(realStart);
		if (st.isFile()) {
			if (isSensitivePath(start) || isSensitivePath(realStart)) return null;
			return { files: [relStart || basename(realStart)], base: '', named: true, partial: false, unreadable: 0 };
		}
	} catch { return null; }

	const files = [];
	const stack = [relStart];
	let partial = false;
	let unreadable = 0;
	while (stack.length > 0 && !partial) {
		const relDir = stack.pop();
		const absDir = relDir ? join(rootDir, relDir) : rootDir;
		let entries;
		try { entries = readdirSync(absDir, { withFileTypes: true }); } catch { unreadable += 1; continue; }
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) stack.push(relDir ? `${relDir}/${entry.name}` : entry.name);
			} else if (entry.isFile() && !shouldSkipFile(entry.name)) {
				if (files.length >= MAX_FILES_WALK) { partial = true; break; }
				files.push(relDir ? `${relDir}/${entry.name}` : entry.name);
			}
		}
	}
	return { files, base: relStart, named: false, partial, unreadable };
}

const pathProblem = (q) => `[path not found, outside workspace, or restricted: ${q.path}]`;

/** What a search did not look at, so an empty answer is not read as "none exist". */
function coverageNote({ partial = false, unreadable = 0, large = [] }) {
	const notes = [];
	if (unreadable > 0) notes.push(`${unreadable} file(s) or folder(s) could not be read`);
	if (partial) notes.push(`stopped after ${MAX_FILES_WALK} files; narrow "path"`);
	if (large.length > 0) {
		const names = large.slice(0, 3).join(', ') + (large.length > 3 ? ', ...' : '');
		notes.push(`${large.length} file(s) over ${MAX_FILE_BYTES / 1024} KiB not searched: ${names}; name one in "path" to search it`);
	}
	return notes.length > 0 ? `[partial coverage: ${notes.join('; ')}]` : '';
}

/** Matches from the workspace root or from the queried directory. */
function pathMatcher(glob, base) {
	const match = globMatcher(glob);
	const prefix = base ? `${base}/` : '';
	return (rel) => match(rel) || (prefix !== '' && rel.startsWith(prefix) && match(rel.slice(prefix.length)));
}

function enclosingLabel(absPath, lineNum) {
	const outline = getFileOutline(absPath);
	if (!outline?.symbols?.length) return '';
	let best = null;
	for (const sym of outline.symbols) {
		if (sym.startLine <= lineNum && lineNum <= sym.endLine) {
			if (!best || (sym.endLine - sym.startLine) < (best.endLine - best.startLine)) best = sym;
		}
	}
	if (!best) return '';
	const q = best.parent ? `${best.parent}.${best.name}` : best.name;
	return ` [in ${best.kind} ${q} L${best.startLine}-${best.endLine}]`;
}

function classifySymbolLine(rel, line, sym) {
	const isTest = /(?:^|\/|\.)(?:test|spec|__tests__)(?:\/|\.|$)/iu.test(rel);
	const trimmed = line.trim();
	if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#')) return 4;
	const escaped = String(sym ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	if (new RegExp(`\\b(?:function|class|interface|type|enum|def|fn|struct|trait|const|let|var)\\s+${escaped}\\b`, 'u').test(trimmed)) return isTest ? 3 : 0;
	if (/^(?:import|export)\b/u.test(trimmed)) return 1;
	return isTest ? 3 : 2;
}

function runTextOrSymbolQuery(rootDir, q, isSymbol) {
	const pattern = String(q.pattern ?? '').trim();
	if (!pattern) return '[empty pattern]';
	const outputMode = q.outputMode ?? 'content';
	const enclosing = q.enclosing === true;
	let re;
	try {
		if (isSymbol) {
			const esc = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			re = new RegExp(`\\b${esc}\\b`, 'u');
		} else if (q.type === 'regex') {
			re = new RegExp(pattern, q.caseSensitive ? 'u' : 'iu');
		} else {
			const esc = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			re = new RegExp(esc, q.caseSensitive ? 'u' : 'iu');
		}
	} catch (err) {
		return `[invalid regex: ${err.message}]`;
	}

	const walk = walkFiles(rootDir, q.path ?? '');
	if (!walk) return pathProblem(q);
	const included = typeof q.include === 'string' && q.include.trim() ? pathMatcher(q.include.trim(), walk.base) : () => true;
	const maxFileBytes = walk.named ? MAX_NAMED_FILE_BYTES : MAX_FILE_BYTES;
	const large = [];
	let { unreadable } = walk;
	// Kept per rank, so a definition found late still enters the answer.
	const ranked = [[], [], [], [], []];
	const counts = new Map();

	for (const rel of walk.files) {
		if (!included(rel)) continue;
		const abs = join(rootDir, rel);
		let st;
		try { st = statSync(abs); } catch { unreadable += 1; continue; }
		if (st.size > maxFileBytes) { large.push(rel); continue; }
		let raw;
		try { raw = readFileSync(abs, 'utf8'); } catch { unreadable += 1; continue; }
		if (raw.includes('\0')) continue;
		const lines = raw.split(/\r?\n/u);
		let fileCount = 0;
		for (let i = 0; i < lines.length; i += 1) {
			if (!re.test(lines[i])) continue;
			fileCount += 1;
			if (outputMode === 'content') {
				const rank = isSymbol ? classifySymbolLine(rel, lines[i], pattern) : 2;
				if (ranked[rank].length < MAX_MATCHES_PER_QUERY) {
					ranked[rank].push({ rel, abs, line: i + 1, text: lines[i].trim().slice(0, 180) });
				}
			}
		}
		if (fileCount > 0) counts.set(rel, fileCount);
	}

	// First, because the query budget cuts from the end.
	const note = coverageNote({ partial: walk.partial, unreadable, large });
	const answer = (rows) => (note ? [note, ...rows] : rows).join('\n');
	if (counts.size === 0) return answer([note ? '(no matches in the files searched)' : '(no matches)']);
	if (outputMode !== 'content') {
		const rows = [...counts].slice(0, MAX_MATCHES_PER_QUERY).map(([f, c]) => (outputMode === 'count' ? `${f}: ${c}` : f));
		if (counts.size > rows.length) rows.push(`[... ${counts.size - rows.length} more files]`);
		return answer(rows);
	}
	if (isSymbol) for (const list of ranked) list.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line);
	const shown = ranked.flat().slice(0, MAX_MATCHES_PER_QUERY);
	const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
	const rows = shown.map((h) => `${h.rel}:${h.line}${enclosing ? enclosingLabel(h.abs, h.line) : ''}: ${h.text}`);
	if (total > shown.length) rows.push(`[... ${total - shown.length} more matches omitted]`);
	return answer(rows);
}

function runGlobOrFuzzyQuery(rootDir, q, isFuzzy) {
	const pattern = String(q.pattern ?? '').trim();
	if (!pattern) return '[empty pattern]';
	const walk = walkFiles(rootDir, q.path ?? '');
	if (!walk) return pathProblem(q);
	const { files } = walk;
	let matched;
	if (isFuzzy) {
		const needle = pattern.toLowerCase();
		const tokens = needle.split(/[\s\/_.-]+/u).filter(Boolean);
		matched = files.filter((f) => {
			const low = f.toLowerCase();
			return tokens.every((t) => low.includes(t));
		});
	} else {
		const literal = pattern.replace(/\\/g, '/').toLowerCase();
		matched = files.filter(/[*?{]/u.test(pattern) ? pathMatcher(pattern, walk.base) : (f) => f.toLowerCase().includes(literal));
	}
	if (q.sortBy === 'mtime') {
		matched = matched.map((f) => {
			let mtime = 0;
			try { mtime = statSync(join(rootDir, f)).mtimeMs; } catch { /* ignore */ }
			return { f, mtime };
		}).sort((a, b) => b.mtime - a.mtime).map((x) => x.f);
	}
	const note = coverageNote(walk);
	if (matched.length === 0) return note ? `${note}\n(no matching files in the part walked)` : '(no matching files)';
	const shown = matched.slice(0, MAX_MATCHES_PER_QUERY);
	if (matched.length > shown.length) shown.push(`[... ${matched.length - shown.length} more files]`);
	return (note ? [note, ...shown] : shown).join('\n');
}

function runRelatedQuery(rootDir, q) {
	const target = String(q.path ?? q.pattern ?? '').trim();
	const resolved = resolveInsideCwd(rootDir, target);
	if (!resolved) return `[file not found or outside workspace: ${target}]`;
	let raw = '';
	try { raw = readFileSync(resolved.realFile, 'utf8'); } catch { return '[unreadable file]'; }

	const imports = new Set();
	for (const m of raw.matchAll(/(?:from\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\))/gu)) {
		const spec = m[1] ?? m[2];
		if (spec && spec.startsWith('.')) imports.add(spec);
	}

	const stem = basename(resolved.rel, extname(resolved.rel));
	const walk = walkFiles(rootDir, '');
	const allFiles = walk?.files ?? [];
	const tests = allFiles.filter((f) => f !== resolved.rel && f.toLowerCase().includes(stem.toLowerCase()) && /(?:test|spec)/iu.test(f)).slice(0, 8);

	const importers = [];
	const stemRe = new RegExp(`['"][^'"]*${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\.[a-z]+)?['"]`, 'u');
	for (const f of allFiles) {
		if (f === resolved.rel || importers.length >= 12) continue;
		try {
			const txt = readFileSync(join(rootDir, f), 'utf8');
			if (stemRe.test(txt)) importers.push(f);
		} catch { /* ignore */ }
	}

	const lines = [`Related to ${resolved.rel}:`];
	const note = coverageNote(walk ?? {});
	if (note) lines.push(`  ${note}`);
	lines.push(`  imports: ${imports.size ? [...imports].slice(0, 12).join(', ') : '(none)'}`);
	lines.push(`  importers: ${importers.length ? importers.join(', ') : '(none)'}`);
	lines.push(`  tests: ${tests.length ? tests.join(', ') : '(none)'}`);
	return lines.join('\n');
}

const PATCH_HEADER_RE = /^[\s|\\/*]*diff --(?:git|cc|combined) (.*)$/u;

/** Removes the patches of restricted files, as the other queries never read them. */
function hideRestrictedPatches(output) {
	if (!output.includes('diff --')) return output;
	const kept = [];
	let hidden = false;
	for (const line of output.split('\n')) {
		const header = PATCH_HEADER_RE.exec(line);
		if (header) {
			hidden = header[1].split(/\s+/u).some((path) => isSensitivePath(path.replace(/^"|"$/gu, '')));
			if (hidden) kept.push('[patch of a restricted file omitted]');
		} else if (hidden && /^[\s|\\/*]*(?:commit|tag) [0-9a-f]{7,}/u.test(line)) hidden = false;
		if (!hidden) kept.push(line);
	}
	return kept.join('\n');
}

function runGitQuery(rootDir, q) {
	const raw = String(q.pattern ?? '').trim();
	if (!raw) return '[empty git query]';
	const tokens = raw.split(/\s+/u).filter(Boolean);
	const sub = tokens[0];
	if (!GIT_READONLY_SUBCOMMANDS.has(sub)) {
		return `[rejected: only read-only git subcommands allowed (${[...GIT_READONLY_SUBCOMMANDS].join(', ')})]`;
	}
	const args = tokens.slice(1);
	for (const tok of args) {
		if (isForbiddenLongFlag(tok) || GIT_FORBIDDEN_SHORT_FLAG_RE.test(tok)) {
			return '[rejected: forbidden git flag]';
		}
		// "show HEAD:.env" prints the file itself.
		if (tok.split(':').slice(1).some((path) => isSensitivePath(path.replace(/["']/gu, '')))) return '[rejected: restricted file]';
	}
	if (sub === 'branch') {
		let hasListTrigger = false;
		let hasShowCurrent = false;
		let hasPositional = false;
		for (const tok of args) {
			if (tok.startsWith('-')) {
				if (!GIT_BRANCH_ALLOWED_FLAGS.has(tok) && !GIT_BRANCH_ALLOWED_PREFIXES.some((p) => tok.startsWith(p))) {
					return '[rejected: forbidden git flag]';
				}
				if (GIT_BRANCH_LIST_TRIGGERS.has(tok)) hasListTrigger = true;
				if (tok === '--show-current') hasShowCurrent = true;
			} else {
				hasPositional = true;
			}
		}
		if (hasPositional && (!hasListTrigger || hasShowCurrent)) {
			return '[rejected: git branch only allows read-only listing]';
		}
	}
	const git = (...argv) => execFileSync(
		'git',
		['-c', 'core.fsmonitor=false', '-c', 'gpg.program=false', ...argv],
		{ cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 512 * 1024, env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_OPTIONAL_LOCKS: '0' } },
	);
	const isBlob = (name) => {
		try { return git('cat-file', '-t', `${name}^{}`).trim() === 'blob'; } catch { return false; }
	};
	const patches = PATCH_SUBCOMMANDS.has(sub);
	const end = args.includes('--') ? args.indexOf('--') : args.length;
	// The hash of a file says nothing about which file it is.
	const names = args.slice(0, end).filter((tok) => !tok.startsWith('-') && !tok.includes(':')).flatMap((tok) => tok.split(/\.{2,3}/u));
	if (patches && names.some((name) => name && isBlob(name))) return '[rejected: name the file as <commit>:<path>]';
	try {
		const out = patches
			? stripAnsi(git(sub, ...NO_EXTERNAL_DIFF, ...args.slice(0, end), ...PLAIN_PATCH, ...args.slice(end)))
			: git(sub, ...args);
		return hideRestrictedPatches(out).trim() || '(clean / empty output)';
	} catch (err) {
		return `[git error: ${err.message?.split('\n')[0] ?? 'failed'}]`;
	}
}

/**
 * Execute up to 8 independent queries in one call with water-filling budgets.
 */
export function executeBatchSearch(args, cwd, { git = true } = {}) {
	if (typeof cwd !== 'string' || !cwd) return 'Workspace cwd unavailable.';
	let realRoot;
	try { realRoot = realpathSync(cwd); } catch { return 'Workspace cwd unavailable.'; }

	const queries = Array.isArray(args?.queries) ? args.queries.slice(0, MAX_QUERIES) : [];
	if (queries.length === 0) return 'No queries provided.';

	const rawSections = queries.map((q, idx) => {
		const type = typeof q?.type === 'string' ? q.type : 'text';
		const label = `#${idx + 1} [${type}] ${q?.pattern ?? q?.path ?? ''}`;
		let body;
		if (type === 'symbol') body = runTextOrSymbolQuery(realRoot, q, true);
		else if (type === 'related') body = runRelatedQuery(realRoot, q);
		else if (type === 'glob') body = runGlobOrFuzzyQuery(realRoot, q, false);
		else if (type === 'fuzzy') body = runGlobOrFuzzyQuery(realRoot, q, true);
		else if (type === 'git') body = git ? runGitQuery(realRoot, q) : '[git unavailable on this host]';
		else body = runTextOrSymbolQuery(realRoot, q, false);
		return `=== ${label} ===\n${body}`;
	});

	const sizes = rawSections.map((s) => Buffer.byteLength(s, 'utf8'));
	const budgets = computeWaterFillBudgets(sizes, MAX_TOTAL_BYTES, 512);
	const finalSections = rawSections.map((s, i) => {
		if (Buffer.byteLength(s, 'utf8') <= budgets[i]) return s;
		const cut = s.slice(0, Math.max(128, budgets[i] - 48));
		return `${cut}\n[... truncated to query budget ...]`;
	});
	return finalSections.join('\n\n');
}
