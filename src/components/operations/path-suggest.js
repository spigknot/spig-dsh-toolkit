/**
 * Fast (<40 ms) "did you mean" path suggester on ENOENT errors.
 * Confined strictly to the workspace root with a short 5s TTL index cache.
 */
import { readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const CACHE_TTL_MS = 5000;
const MAX_INDEX_FILES = 4000;
const BUDGET_MS = 35;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'target', '__pycache__', '.venv', 'venv', 'coverage']);

const indexCache = new Map();

function walkWorkspace(rootDir, deadline) {
	const files = [];
	const stack = [''];
	while (stack.length > 0 && files.length < MAX_INDEX_FILES && performance.now() < deadline) {
		const relDir = stack.pop();
		const absDir = relDir ? join(rootDir, relDir) : rootDir;
		let entries;
		try {
			entries = readdirSync(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (files.length >= MAX_INDEX_FILES || performance.now() >= deadline) break;
			const name = entry.name;
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(name)) stack.push(relDir ? `${relDir}/${name}` : name);
			} else if (entry.isFile()) {
				files.push(relDir ? `${relDir}/${name}` : name);
			}
		}
	}
	return files;
}

function getWorkspaceFiles(cwd) {
	let realRoot;
	try { realRoot = realpathSync(cwd); } catch { return []; }
	const now = performance.now();
	const cached = indexCache.get(realRoot);
	if (cached && now - cached.at < CACHE_TTL_MS) return cached.files;
	const files = walkWorkspace(realRoot, now + BUDGET_MS);
	indexCache.set(realRoot, { at: now, files });
	if (indexCache.size > 16) {
		const first = indexCache.keys().next().value;
		indexCache.delete(first);
	}
	return files;
}

/** Bounded Damerau-Levenshtein distance for short filenames. */
function editDistance(a, b) {
	const m = a.length;
	const n = b.length;
	if (Math.abs(m - n) > 12) return 99;
	const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
	for (let i = 0; i <= m; i += 1) dp[i][0] = i;
	for (let j = 0; j <= n; j += 1) dp[0][j] = j;
	for (let i = 1; i <= m; i += 1) {
		for (let j = 1; j <= n; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			let best = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				best = Math.min(best, dp[i - 2][j - 2] + 1);
			}
			dp[i][j] = best;
		}
	}
	return dp[m][n];
}

function scoreCandidate(targetRel, candidateRel) {
	const tNorm = targetRel.toLowerCase();
	const cNorm = candidateRel.toLowerCase();
	const tBase = basename(tNorm);
	const cBase = basename(cNorm);
	if (!tBase || !cBase) return 0;

	let score = 0;
	if (tBase === cBase) score += 100;
	else {
		const dist = editDistance(tBase, cBase);
		const maxLen = Math.max(tBase.length, cBase.length);
		const sim = 1 - dist / maxLen;
		if (sim >= 0.45) score += Math.round(sim * 70);
		if (cBase.includes(tBase) || tBase.includes(cBase)) score += 20;
	}

	// Token overlap across path segments.
	const tTokens = new Set(tNorm.split(/[\/_.-]+/u).filter((t) => t.length >= 2));
	const cTokens = new Set(cNorm.split(/[\/_.-]+/u).filter((t) => t.length >= 2));
	let overlap = 0;
	for (const tok of tTokens) if (cTokens.has(tok)) overlap += 1;
	if (tTokens.size > 0) score += Math.round((overlap / tTokens.size) * 35);

	// Same parent directory bonus.
	if (dirname(tNorm) === dirname(cNorm)) score += 15;
	return score;
}

/**
 * Suggest up to 3 existing workspace paths similar to `missingPath`.
 */
export function suggestPaths(missingPath, cwd, maxResults = 3) {
	if (typeof missingPath !== 'string' || !missingPath || typeof cwd !== 'string' || !cwd) return [];
	let realRoot;
	try { realRoot = realpathSync(cwd); } catch { return []; }

	const absTarget = isAbsolute(missingPath) ? resolve(missingPath) : resolve(realRoot, missingPath);
	const relTarget = relative(realRoot, absTarget).replace(/\\/g, '/');
	if (relTarget.startsWith('..') || isAbsolute(relTarget)) return [];

	const candidates = new Set();
	// 1. Fast sibling directory scan first.
	const parentAbs = dirname(absTarget);
	try {
		const parentReal = realpathSync(parentAbs);
		const parentRel = relative(realRoot, parentReal).replace(/\\/g, '/');
		if (!parentRel.startsWith('..') && !isAbsolute(parentRel)) {
			for (const entry of readdirSync(parentReal, { withFileTypes: true })) {
				if (entry.isFile()) {
					candidates.add(parentRel ? `${parentRel}/${entry.name}` : entry.name);
				}
			}
		}
	} catch { /* parent may not exist */ }

	// 2. Bounded workspace index.
	for (const f of getWorkspaceFiles(realRoot)) candidates.add(f);

	const scored = [];
	for (const cand of candidates) {
		const score = scoreCandidate(relTarget, cand);
		if (score >= 40) scored.push({ cand, score });
	}
	scored.sort((a, b) => b.score - a.score || a.cand.localeCompare(b.cand));
	return scored.slice(0, maxResults).map((x) => x.cand);
}

export function clearPathSuggestCache() {
	indexCache.clear();
}
