/**
 * Native `batch_search` implementation: executes up to 8 independent queries
 * (text, regex, symbol def-first, related, fuzzy, glob with mtime sort, and
 * hardened read-only git) in a single call with water-filling budgets.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { isSensitivePath, resolveInsideCwd } from './error-hydrate.js';
import { getFileOutline } from './outliners.js';
import { computeWaterFillBudgets } from './output-filter.js';

const MAX_QUERIES = 8;
const MAX_TOTAL_BYTES = 24_000;
const MAX_FILES_WALK = 5000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_MATCHES_PER_QUERY = 40;

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'target', '__pycache__', '.venv', 'venv', 'coverage', '.cache']);
const SKIP_FILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'Cargo.lock', 'poetry.lock', 'Gemfile.lock', 'composer.lock']);
const GIT_READONLY_SUBCOMMANDS = new Set(['status', 'log', 'diff', 'branch', 'show', 'rev-parse', 'ls-files']);
const GIT_FORBIDDEN_LONG_FLAG_RE = /^--(?:output|exec|ext-diff|textconv|no-index|git-dir|work-tree|namespace|super-prefix|config|config-env|upload-pack|receive-pack|edit|editor|write|prune|gc|repack|fsck|force|delete|move|copy|set-upstream-to|unset-upstream|edit-description|track|no-track|create-reflog)(?:=|$)/iu;
const GIT_FORBIDDEN_SHORT_FLAG_RE = /^-(?:[oO]|c|x)(?:$|=|.+)/u;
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

function walkFiles(rootDir, subPath = '') {
	const start = subPath ? resolve(rootDir, subPath) : rootDir;
	let realStart;
	try { realStart = realpathSync(start); } catch { return []; }
	const relStart = relative(rootDir, realStart).replace(/\\/g, '/');
	if (relStart === '..' || relStart.startsWith('../') || relStart.startsWith('/') || isAbsolute(relStart) || /^[A-Za-z]:/u.test(relStart)) return [];

	try {
		const st = statSync(realStart);
		if (st.isFile()) return [relStart || basename(realStart)];
	} catch { return []; }

	const files = [];
	const stack = [relStart];
	while (stack.length > 0 && files.length < MAX_FILES_WALK) {
		const relDir = stack.pop();
		const absDir = relDir ? join(rootDir, relDir) : rootDir;
		let entries;
		try { entries = readdirSync(absDir, { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) {
			if (files.length >= MAX_FILES_WALK) break;
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) stack.push(relDir ? `${relDir}/${entry.name}` : entry.name);
			} else if (entry.isFile() && !shouldSkipFile(entry.name)) {
				files.push(relDir ? `${relDir}/${entry.name}` : entry.name);
			}
		}
	}
	return files;
}

function globToRegex(glob) {
	const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*\*\//g, '(?:.+/)?')
		.replace(/\*\*/g, '.*')
		.replace(/\*/g, '[^/]*')
		.replace(/\?/g, '[^/]');
	return new RegExp(`^${escaped}$`, 'iu');
}

function matchesInclude(rel, include) {
	if (!include || typeof include !== 'string') return true;
	const re = globToRegex(include.includes('/') ? include : `**/${include}`);
	return re.test(rel);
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

	const files = walkFiles(rootDir, q.path ?? '').filter((f) => matchesInclude(f, q.include));
	const hits = [];
	const counts = new Map();

	for (const rel of files) {
		const abs = join(rootDir, rel);
		let st;
		try { st = statSync(abs); } catch { continue; }
		if (st.size > MAX_FILE_BYTES) continue;
		let raw;
		try { raw = readFileSync(abs, 'utf8'); } catch { continue; }
		if (raw.includes('\0')) continue;
		const lines = raw.split(/\r?\n/u);
		let fileCount = 0;
		for (let i = 0; i < lines.length; i += 1) {
			if (!re.test(lines[i])) continue;
			fileCount += 1;
			if (outputMode === 'content' && hits.length < MAX_MATCHES_PER_QUERY * 3) {
				const rank = isSymbol ? classifySymbolLine(rel, lines[i], pattern) : 2;
				hits.push({ rel, abs, line: i + 1, text: lines[i].trim().slice(0, 180), rank });
			}
		}
		if (fileCount > 0) counts.set(rel, fileCount);
	}

	if (counts.size === 0) return '(no matches)';
	if (outputMode === 'files_with_matches') {
		return [...counts.keys()].slice(0, MAX_MATCHES_PER_QUERY).join('\n');
	}
	if (outputMode === 'count') {
		return [...counts.entries()].slice(0, MAX_MATCHES_PER_QUERY).map(([f, c]) => `${f}: ${c}`).join('\n');
	}
	if (isSymbol) hits.sort((a, b) => a.rank - b.rank || a.rel.localeCompare(b.rel) || a.line - b.line);
	const shown = hits.slice(0, MAX_MATCHES_PER_QUERY);
	const rows = shown.map((h) => `${h.rel}:${h.line}${enclosing ? enclosingLabel(h.abs, h.line) : ''}: ${h.text}`);
	if (hits.length > shown.length) rows.push(`[... ${hits.length - shown.length} more matches omitted]`);
	return rows.join('\n');
}

function runGlobOrFuzzyQuery(rootDir, q, isFuzzy) {
	const pattern = String(q.pattern ?? '').trim();
	if (!pattern) return '[empty pattern]';
	const files = walkFiles(rootDir, q.path ?? '');
	let matched;
	if (isFuzzy) {
		const needle = pattern.toLowerCase();
		const tokens = needle.split(/[\s\/_.-]+/u).filter(Boolean);
		matched = files.filter((f) => {
			const low = f.toLowerCase();
			return tokens.every((t) => low.includes(t));
		});
	} else {
		const hasGlob = /[*?\[]/u.test(pattern);
		const re = hasGlob ? globToRegex(pattern.includes('/') ? pattern : `**/${pattern}`) : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
		matched = files.filter((f) => re.test(f));
	}
	if (q.sortBy === 'mtime') {
		matched = matched.map((f) => {
			let mtime = 0;
			try { mtime = statSync(join(rootDir, f)).mtimeMs; } catch { /* ignore */ }
			return { f, mtime };
		}).sort((a, b) => b.mtime - a.mtime).map((x) => x.f);
	}
	if (matched.length === 0) return '(no matching files)';
	const shown = matched.slice(0, MAX_MATCHES_PER_QUERY);
	if (matched.length > shown.length) shown.push(`[... ${matched.length - shown.length} more files]`);
	return shown.join('\n');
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
	const allFiles = walkFiles(rootDir, '');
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
	lines.push(`  imports: ${imports.size ? [...imports].slice(0, 12).join(', ') : '(none)'}`);
	lines.push(`  importers: ${importers.length ? importers.join(', ') : '(none)'}`);
	lines.push(`  tests: ${tests.length ? tests.join(', ') : '(none)'}`);
	return lines.join('\n');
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
		if (GIT_FORBIDDEN_LONG_FLAG_RE.test(tok) || GIT_FORBIDDEN_SHORT_FLAG_RE.test(tok)) {
			return '[rejected: forbidden git flag]';
		}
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
	try {
		const out = execFileSync(
			'git',
			['-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'diff.textconv=', '-c', 'gpg.program=false', ...tokens],
			{ cwd: rootDir, encoding: 'utf8', timeout: 5000, maxBuffer: 512 * 1024, env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_OPTIONAL_LOCKS: '0' } },
		);
		return out.trim() || '(clean / empty output)';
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
