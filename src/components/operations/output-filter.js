/**
 * Pure terminal output normalization, water-filling budget allocation, green-phase
 * folding, exit-0 alerts, and root-cause Head-Tail slicing for SPIG Ops.
 */

export const HOST_PRUNED = '[... tool result middle pruned ...]';

// CSI, OSC, and 2-byte ESC sequences.
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/gu;

/**
 * Strip ANSI escape codes and collapse carriage-return spinner/progress overwrites.
 */
export function stripAnsiAndSpinners(text) {
	if (typeof text !== 'string' || text.length === 0) return '';
	const cleaned = text.replace(ANSI_RE, '');
	const rawLines = cleaned.split('\n');
	const out = [];
	for (let i = 0; i < rawLines.length; i += 1) {
		const raw = rawLines[i];
		if (!raw.includes('\r')) {
			out.push(raw);
			continue;
		}
		const trimmedCr = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
		if (!trimmedCr.includes('\r')) {
			out.push(trimmedCr);
			continue;
		}
		const parts = trimmedCr.split('\r');
		let finalFrame = '';
		for (let j = parts.length - 1; j >= 0; j -= 1) {
			if (parts[j].length > 0) {
				finalFrame = parts[j];
				break;
			}
		}
		out.push(finalFrame);
	}
	return out.join('\n');
}

/**
 * Water-filling budget allocator: keeps short items completely intact and
 * donates 100% of unused surplus proportionally to longer items.
 */
export function computeWaterFillBudgets(sizes, totalBudget, minPerItem = 256) {
	if (!Array.isArray(sizes) || sizes.length === 0) return [];
	const n = sizes.length;
	const budgets = new Array(n).fill(0);
	const remaining = new Set(sizes.map((_, i) => i));
	let pool = Math.max(0, Math.floor(totalBudget));

	while (remaining.size > 0 && pool > 0) {
		const share = Math.floor(pool / remaining.size);
		let settledAny = false;
		for (const idx of [...remaining]) {
			const need = Math.max(0, Math.floor(sizes[idx] ?? 0));
			if (need <= share) {
				budgets[idx] = need;
				pool -= need;
				remaining.delete(idx);
				settledAny = true;
			}
		}
		if (!settledAny) {
			const count = remaining.size;
			const floor = Math.max(0, Math.floor(minPerItem));
			const base = Math.max(floor, Math.floor(pool / count));
			let extra = Math.max(0, pool - base * count);
			for (const idx of remaining) {
				const need = Math.max(0, Math.floor(sizes[idx] ?? 0));
				budgets[idx] = Math.min(need, base + (extra > 0 ? 1 : 0));
				if (extra > 0) extra -= 1;
			}
			break;
		}
	}
	return budgets;
}

const FATAL_EXIT_CODES = new Map([
	[126, 'Permission denied or not executable (exit 126)'],
	[127, 'Command not found (exit 127)'],
	[130, 'Interrupted by SIGINT (exit 130)'],
	[134, 'Aborted / SIGABRT (exit 134)'],
	[137, 'Killed / SIGKILL — likely out of memory (OOM) (exit 137)'],
	[139, 'Segmentation fault / SIGSEGV (exit 139)'],
	[143, 'Terminated by SIGTERM (exit 143)'],
	[3221225477, 'Windows Access Violation 0xC0000005'],
	[-1073741819, 'Windows Access Violation 0xC0000005'],
	[3221225725, 'Windows Stack Overflow 0xC00000FD'],
	[-1073741571, 'Windows Stack Overflow 0xC00000FD'],
]);

export function decodeFatalExitCode(exitCode) {
	if (typeof exitCode !== 'number' || !Number.isFinite(exitCode)) return null;
	return FATAL_EXIT_CODES.get(exitCode) ?? null;
}

const GREEN_PHASE_RE = /^\s*(?:[✔✓]\s|ok\s+\S+|PASS\s+\S+|passed\s+\S+|Compiling\s+\S+|Downloading\s+\S+|Fresh\s+\S+|Checking\s+\S+|Building\s+\S+|Bundling\s+\S+|Transforming\s+|✓\s+\d+\s+modules|dist\/|added\s+\d+\s+packages|Progress:\s+resolved|Reusing\s+|> Task :\S+\s+UP-TO-DATE|--- PASS:)/u;
const KEEP_LINE_RE = /\b(?:error|fail(?:ed|ure)?|warn(?:ing)?|exception|panic|fatal|assert|traceback|skipped|todo|cancelled|exit code)\b|✖|✗|✘|FAIL|ERR!/iu;
const PINO_INFO_RE = /^\s*\{[^\n]*"level"\s*:\s*(?:10|20|30|"(?:trace|debug|info)")[^\n]*\}\s*$/iu;

/**
 * Detect exit-0 silent traps (0 tests ran, skipped tests, warnings) so they
 * are surfaced prominently even when a command exits with code 0.
 */
export function detectExitZeroAlerts(text) {
	const alerts = [];
	if (/\b(?:0\s+tests?\s+(?:ran|passed|executed)|tests\s+0\b|collected\s+0\s+items|no\s+tests?\s+(?:found|ran)|0\s+passing)\b/iu.test(text)) {
		alerts.push('WARNING: 0 tests ran!');
	}
	const skipMatch = /\b([1-9]\d*)\s+skipped\b|\bskipped\s+([1-9]\d*)\b/iu.exec(text);
	if (skipMatch) {
		const count = skipMatch[1] ?? skipMatch[2];
		alerts.push(`Notice: ${count} skipped`);
	}
	const warnCount = (text.match(/\bwarning\b/giu) ?? []).length;
	if (warnCount >= 3) {
		alerts.push(`Notice: ${warnCount} warnings in output`);
	}
	return alerts;
}

/**
 * Filter verbose JSON info logs (Pino/Bunyan) when logs are large, keeping
 * warn/error/fatal entries intact.
 */
export function filterJsonInfoLogs(text) {
	if (text.length < 4096) return text;
	const lines = text.split('\n');
	let dropped = 0;
	const kept = [];
	for (const line of lines) {
		if (PINO_INFO_RE.test(line) && !KEEP_LINE_RE.test(line)) {
			dropped += 1;
		} else {
			kept.push(line);
		}
	}
	if (dropped < 6) return text;
	return `${kept.join('\n')}\n[... ${dropped} structured info/debug log lines omitted ...]`;
}

/**
 * Fold contiguous runs of >= 6 green/progress lines in successful command output.
 */
export function foldSuccessOutput(text) {
	const lines = text.split('\n');
	if (lines.length < 16) return text;
	const out = [];
	let run = [];
	const flush = () => {
		if (run.length >= 6) {
			out.push(run[0]);
			out.push(`[... ${run.length - 2} passing/progress lines folded ...]`);
			out.push(run[run.length - 1]);
		} else {
			out.push(...run);
		}
		run = [];
	};
	for (const line of lines) {
		if (GREEN_PHASE_RE.test(line) && !KEEP_LINE_RE.test(line)) {
			run.push(line);
		} else {
			flush();
			out.push(line);
		}
	}
	flush();
	return out.join('\n');
}

/**
 * Smart Head-Tail truncation for large failures: keeps 28% from the head
 * (first root cause) and 72% from the tail (final failure/summary).
 */
export function headTailFailure(text, maxBytes = 12_000) {
	if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
	const sliceUtf8Head = (str, bytes) => {
		if (bytes <= 0) return '';
		const buf = Buffer.from(str, 'utf8');
		if (buf.length <= bytes) return str;
		let end = bytes;
		while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
		return buf.subarray(0, end).toString('utf8');
	};
	const sliceUtf8Tail = (str, bytes) => {
		if (bytes <= 0) return '';
		const buf = Buffer.from(str, 'utf8');
		if (buf.length <= bytes) return str;
		let start = buf.length - bytes;
		while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
		return buf.subarray(start).toString('utf8');
	};
	const lines = text.split('\n');
	const headBudget = Math.floor(maxBytes * 0.28);
	const tailBudget = maxBytes - headBudget - 96;

	const head = [];
	let headBytes = 0;
	let headIdx = 0;
	for (; headIdx < lines.length; headIdx += 1) {
		const cost = Buffer.byteLength(lines[headIdx], 'utf8') + 1;
		if (head.length > 0 && headBytes + cost > headBudget) break;
		head.push(lines[headIdx]);
		headBytes += cost;
	}

	const tail = [];
	let tailBytes = 0;
	let tailIdx = lines.length - 1;
	for (; tailIdx >= headIdx; tailIdx -= 1) {
		const cost = Buffer.byteLength(lines[tailIdx], 'utf8') + 1;
		if (tail.length > 0 && tailBytes + cost > tailBudget) break;
		tail.push(lines[tailIdx]);
		tailBytes += cost;
	}
	tail.reverse();

	const omitted = Math.max(0, tailIdx - headIdx + 1);
	if (omitted > 0) {
		const assembled = [
		...head,
		`[... ${omitted} middle failure lines omitted (head 28% / tail 72%) ...]`,
		...tail,
		].join('\n');
		if (Buffer.byteLength(assembled, 'utf8') <= maxBytes) return assembled;
	}
	const marker = '\n[... failure output truncated to byte budget (head 28% / tail 72%) ...]\n';
	const usable = Math.max(64, maxBytes - Buffer.byteLength(marker, 'utf8'));
	const hBytes = Math.floor(usable * 0.28);
	const tBytes = Math.max(32, usable - hBytes);
	return `${sliceUtf8Head(text, hBytes)}${marker}${sliceUtf8Tail(text, tBytes)}`;
}

/**
 * Filter shell/check output while preserving host-pruned markers and errors.
 */
export function filterShellOutput(text, { isError = false, exitCode = null, maxBytes = 12_000 } = {}) {
	if (typeof text !== 'string' || text.length === 0) return text;
	if (text.includes(HOST_PRUNED)) return text;

	let out = stripAnsiAndSpinners(text);
	out = filterJsonInfoLogs(out);

	if (isError) {
		out = headTailFailure(out, maxBytes);
		const fatal = decodeFatalExitCode(exitCode);
		if (fatal && !out.includes(fatal)) {
			out = `${out}\n[${fatal}]`;
		}
		return out;
	}

	out = foldSuccessOutput(out);
	const alerts = detectExitZeroAlerts(out);
	if (alerts.length > 0) {
		out = `${alerts.join(' | ')}\n${out}`;
	}
	return out;
}
