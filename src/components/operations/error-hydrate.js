/**
 * Hydrate compiler/test failure output with compact source-code context (±2 lines)
 * for up to 3 error locations, strictly confined to the workspace root and blocking
 * sensitive files.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';

const MAX_LOCATIONS = 3;
const CONTEXT_RADIUS = 2;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_HYDRATED_BYTES = 2048;

const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|.*\.(?:key|pem|p12|pfx|jks|keystore)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*(?:secret|credential|password|token).*\.json|\.npmrc|\.netrc|\.pypirc)$/iu;
const EXISTING_CODE_FRAME_RE = /(?:^\s*>\s*\d+\s*\||^\s*\d+\s*\|[^\n]+\n\s*\|\s*[~^]+)/mu;

export function isSensitivePath(filePath) {
	const base = basename(String(filePath ?? ''));
	return SENSITIVE_FILE_RE.test(base);
}

export function resolveInsideCwd(cwd, rawPath, { maxBytes = MAX_FILE_BYTES } = {}) {
	const found = locateInsideCwd(cwd, rawPath);
	return found && found.size <= maxBytes ? { realFile: found.realFile, rel: found.rel } : null;
}

/** Like `resolveInsideCwd` without the size limit. Null stays silent about why. */
export function locateInsideCwd(cwd, rawPath) {
	if (typeof cwd !== 'string' || !cwd || typeof rawPath !== 'string' || !rawPath) return null;
	if (rawPath.includes('\0') || rawPath.startsWith('node:') || rawPath.startsWith('internal/')) return null;
	const cleaned = rawPath.replace(/^file:\/\/\/?/iu, '').replace(/^\/([A-Za-z]:[\\/])/u, '$1');
	const candidate = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
	if (isSensitivePath(candidate)) return null;
	try {
		const realRoot = realpathSync(cwd);
		const realFile = realpathSync(candidate);
		if (isSensitivePath(realFile)) return null;
		const rel = relative(realRoot, realFile);
		if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
		const st = statSync(realFile);
		if (!st.isFile()) return null;
		return { realFile, rel: rel.replace(/\\/g, '/'), size: st.size };
	} catch {
		return null;
	}
}

/**
 * Extract up to MAX_LOCATIONS error locations from compiler/test stderr/stdout.
 * Prioritizes errors over warnings and leaf frames in Python tracebacks.
 */
export function parseErrorLocations(text) {
	if (typeof text !== 'string' || text.length === 0) return [];
	const locations = [];
	const seen = new Set();
	const add = (file, line, priority) => {
		const lineNum = Number.parseInt(line, 10);
		if (!file || !Number.isFinite(lineNum) || lineNum < 1) return;
		const key = `${file}:${lineNum}`;
		if (seen.has(key)) return;
		seen.add(key);
		locations.push({ file: file.trim(), line: lineNum, priority });
	};

	// Python tracebacks: leaf frame (last File "...", line N) is highest priority.
	const pyMatches = [...text.matchAll(/File "([^"]+)", line (\d+)/gu)];
	for (let i = pyMatches.length - 1; i >= 0; i -= 1) {
		add(pyMatches[i][1], pyMatches[i][2], i === pyMatches.length - 1 ? 0 : 2);
	}

	const lines = text.split('\n');
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;
		// tsc / msbuild: path(line,col): error|warning
		let m = /^((?:[A-Za-z]:[\\/])?[^\s():][^():]*\.[a-zA-Z0-9]{1,8})\((\d+),\d+\):\s*(error|warning)\b/iu.exec(line);
		if (m) {
			add(m[1], m[2], m[3].toLowerCase() === 'error' ? 0 : 3);
			continue;
		}
		// tsc/go/ruff/flake8/eslint/rust: path:line:col: error|warning|E123
		m = /^((?:[A-Za-z]:[\\/])?[^\s:][^:\s]*\.[a-zA-Z0-9]{1,8}):(\d+)(?::\d+)?:\s*(.+)$/u.exec(line);
		if (m) {
			const isWarn = /\bwarn(?:ing)?\b/iu.test(m[3]) && !/\berror\b/iu.test(m[3]);
			add(m[1], m[2], isWarn ? 3 : 1);
			continue;
		}
		// Node/JS stack trace: at fn (path:line:col) or at file:///path:line:col
		m = /^at\s+(?:.+?\()?((?:(?:file:\/\/\/)?(?:[A-Za-z]:[\\/]|\/))?[^():\s]+\.[mc]?[jt]sx?):(\d+):\d+\)?/u.exec(line);
		if (m && !m[1].includes('node_modules')) {
			add(m[1], m[2], 2);
		}
	}

	locations.sort((a, b) => a.priority - b.priority);
	return locations.slice(0, MAX_LOCATIONS * 2);
}

/**
 * Return a compact "Source context" block for up to 3 resolved error locations,
 * or null when output already has code frames or no safe workspace files match.
 */
export function hydrateErrorContext(outputText, cwd) {
	if (typeof outputText !== 'string' || !outputText || typeof cwd !== 'string' || !cwd) return null;
	if (EXISTING_CODE_FRAME_RE.test(outputText)) return null;

	const candidates = parseErrorLocations(outputText);
	if (candidates.length === 0) return null;

	const sections = [];
	let totalBytes = 0;
	const fileCache = new Map();

	for (const loc of candidates) {
		if (sections.length >= MAX_LOCATIONS) break;
		const resolved = resolveInsideCwd(cwd, loc.file);
		if (!resolved) continue;
		let fileLines = fileCache.get(resolved.realFile);
		if (!fileLines) {
			try {
				const raw = readFileSync(resolved.realFile, 'utf8');
				if (raw.includes('\0')) continue;
				fileLines = raw.split(/\r?\n/u);
				fileCache.set(resolved.realFile, fileLines);
			} catch {
				continue;
			}
		}
		if (loc.line > fileLines.length) continue;
		const start = Math.max(1, loc.line - CONTEXT_RADIUS);
		const end = Math.min(fileLines.length, loc.line + CONTEXT_RADIUS);
		const snippetLines = [`--- ${resolved.rel}:${loc.line} ---`];
		for (let ln = start; ln <= end; ln += 1) {
			const mark = ln === loc.line ? '>' : ' ';
			const text = (fileLines[ln - 1] ?? '').slice(0, 200);
			snippetLines.push(`${mark} ${String(ln).padStart(4, ' ')} | ${text}`);
		}
		const block = snippetLines.join('\n');
		const cost = Buffer.byteLength(block, 'utf8') + 1;
		if (totalBytes + cost > MAX_HYDRATED_BYTES) break;
		sections.push(block);
		totalBytes += cost;
	}

	if (sections.length === 0) return null;
	return `Source context (SPIG Ops):\n${sections.join('\n')}`;
}
