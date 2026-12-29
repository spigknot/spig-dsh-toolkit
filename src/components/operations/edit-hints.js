/**
 * Diagnostics for failed edit/apply_patch literal matches: detects tabs-vs-spaces
 * or CRLF-vs-LF drift and locates the closest matching region in the target file.
 */
import { readFileSync } from 'node:fs';
import { resolveInsideCwd } from './error-hydrate.js';

const normalizeSpaces = (s) => s.replace(/\r\n/g, '\n').replace(/[\t ]+/g, ' ').trim();

/**
 * Detect whether `needle` failed to match `fileContent` due to tabs-vs-spaces
 * indentation or CRLF-vs-LF line endings.
 */
export function detectWhitespaceMismatchHint(fileContent, needle) {
	if (typeof fileContent !== 'string' || typeof needle !== 'string' || !needle.trim()) return null;
	if (fileContent.includes(needle)) return null;

	const fileLf = fileContent.replace(/\r\n/g, '\n');
	const needleLf = needle.replace(/\r\n/g, '\n');
	if (fileLf.includes(needleLf)) {
		return 'Whitespace hint: the file uses CRLF (\\r\\n) vs LF (\\n) line endings.';
	}

	const fileTabs = fileLf.replace(/^ +/gm, (m) => '\t'.repeat(Math.max(1, Math.round(m.length / 2))));
	const needleTabs = needleLf.replace(/^ +/gm, (m) => '\t'.repeat(Math.max(1, Math.round(m.length / 2))));
	if (fileTabs.includes(needleTabs) || fileLf.replace(/\t/g, '  ').includes(needleLf.replace(/\t/g, '  '))) {
		const usesTabs = /^\t/m.test(fileLf);
		return `Whitespace hint: indentation differs (file uses ${usesTabs ? 'tabs' : 'spaces'}).`;
	}

	if (normalizeSpaces(fileLf).includes(normalizeSpaces(needleLf))) {
		return 'Whitespace hint: content matches after normalizing horizontal whitespace.';
	}
	return null;
}

function tokenize(s) {
	return new Set((s.match(/[a-zA-Z0-9_$]{2,}/gu) ?? []).map((t) => t.toLowerCase()));
}

/**
 * Locate the closest region in `fileContent` to `needle` by token overlap
 * and return a numbered snippet (up to maxLines lines), or null if no decent match.
 */
export function findClosestRegionSnippet(fileContent, needle, { maxLines = 12 } = {}) {
	if (typeof fileContent !== 'string' || typeof needle !== 'string' || !needle.trim()) return null;
	const needleTokens = tokenize(needle);
	if (needleTokens.size === 0) return null;

	const fileLines = fileContent.split(/\r?\n/u);
	const needleLines = needle.split(/\r?\n/u);
	const windowSize = Math.max(3, Math.min(maxLines, needleLines.length + 2));
	if (fileLines.length === 0) return null;

	let bestScore = 0;
	let bestStart = 0;
	const lineTokens = fileLines.map((l) => tokenize(l));

	for (let i = 0; i < fileLines.length; i += 1) {
		const end = Math.min(fileLines.length, i + windowSize);
		let hits = 0;
		const seen = new Set();
		for (let j = i; j < end; j += 1) {
			for (const tok of lineTokens[j]) {
				if (needleTokens.has(tok) && !seen.has(tok)) {
					seen.add(tok);
					hits += 1;
				}
			}
		}
		const score = hits / needleTokens.size;
		if (score > bestScore) {
			bestScore = score;
			bestStart = i;
		}
	}

	if (bestScore < 0.35) return null;
	const start = Math.max(0, bestStart);
	const end = Math.min(fileLines.length, start + maxLines);
	const rows = [`Closest region (lines ${start + 1}-${end}):`];
	for (let i = start; i < end; i += 1) {
		rows.push(`${String(i + 1).padStart(4, ' ')} | ${(fileLines[i] ?? '').slice(0, 200)}`);
	}
	return rows.join('\n');
}

/**
 * Build edit failure hints for a file strictly inside `cwd`.
 */
export function buildEditFailureHint(filePath, needle, cwd) {
	const resolved = resolveInsideCwd(cwd, filePath);
	if (!resolved) return null;
	let content;
	try {
		content = readFileSync(resolved.realFile, 'utf8');
		if (content.includes('\0')) return null;
	} catch {
		return null;
	}
	const parts = [];
	const wsHint = detectWhitespaceMismatchHint(content, needle);
	if (wsHint) parts.push(wsHint);
	const region = findClosestRegionSnippet(content, needle);
	if (region) parts.push(region);
	return parts.length > 0 ? parts.join('\n') : null;
}
