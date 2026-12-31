/**
 * Pure terminal output normalization, water-filling budget allocation, green-phase
 * folding, exit-0 alerts, and test-count extraction for SPIG Ops.
 *
 * Failure output is never shortened here: what this module drops never reaches
 * the DSH spill policy, which saves a recoverable copy before it shortens.
 */

export const HOST_PRUNED = '[... tool result middle pruned ...]';

// CSI, OSC, and 2-byte ESC sequences.
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/gu;

/** Text without escape codes and with plain line endings, and nothing else removed. */
export function stripAnsi(text) {
	return typeof text === 'string' ? text.replace(ANSI_RE, '').replaceAll('\r\n', '\n') : '';
}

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

const CHECK_COMMAND_RE = /\b(?:tests?|pytest|vitest|jest|mocha|ava|ctest|nextest|rspec|phpunit|playwright|unittest|lint|eslint|ruff|biome|tsc|typecheck|check|build|gradlew?|mvn|msbuild|make|cargo|npm t)\b/iu;

/** Whether a shell command is a verification, so its output may carry test alerts. Quoted text is data. */
export function isCheckCommand(command) {
	return typeof command === 'string' && CHECK_COMMAND_RE.test(command.replace(/"[^"]*"|'[^']*'/gu, ' '));
}

const ZERO_TESTS_RE = /^[^\w\r\n]*(?:tests\s+0\s*$|collected\s+0\s+items\b|ran\s+0\s+tests\b|0\s+passing\b|no\s+tests?\s+(?:files?\s+)?(?:found|ran)\b|0\s+tests?\s+(?:ran|passed|executed)\b)/imu;
const SOME_TESTS_RE = /(?:^|[^\d.])[1-9]\d*\s+(?:tests?\s+)?(?:passed|passing|pass)\b|^[^\w\r\n]*(?:tests|pass)\s+[1-9]\d*\s*$|\b[1-9]\d*\s+tests?\b/imu;

/**
 * Detect exit-0 silent traps (0 tests ran, skipped tests, warnings) so they
 * are surfaced prominently even when a command exits with code 0.
 */
export function detectExitZeroAlerts(text) {
	const alerts = [];
	if (ZERO_TESTS_RE.test(text) && !SOME_TESTS_RE.test(text)) {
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

const TAP_COUNT_RE = /(?<!\w)(tests|pass|fail|cancelled|skipped)\s+(\d+)\s*$/iu;
/** Before a count: nothing but symbols, or the file and line a search tool puts there. */
const TAP_PREFIX_RE = /(?:^|\d[:|])\W*$/u;
const SUMMARY_LINE_RE = /\b\d+\s+(?:tests?\s+)?(?:passed|passing|failed|failing)\b|\bcollected\s+0\s+items\b|\bran\s+\d+\s+tests?\b/iu;

/**
 * The counts a test runner printed, in its own words, or null when it printed
 * none. Null means unknown, never zero. A test may print the summary of a run
 * it started itself, so the largest one is the run asked for.
 */
export function extractTestSummary(text, maxChars = 160) {
	const lines = stripAnsiAndSpinners(text).split('\n').slice(-4000);
	let tap = new Map(), largest = tap;
	let last = null;
	for (const line of lines) {
		const count = TAP_COUNT_RE.exec(line);
		if (count && TAP_PREFIX_RE.test(line.slice(0, count.index))) {
			const name = count[1].toLowerCase();
			if (name === 'tests') tap = new Map();
			if (name !== 'cancelled' || count[2] !== '0') tap.set(name, count[2]);
			if (Number(tap.get('tests')) >= Number(largest.get('tests') ?? 0)) largest = tap;
		}
		else if (SUMMARY_LINE_RE.test(line)) last = line.trim().replace(/^[=\s]+|[=\s]+$/gu, '');
	}
	const summary = largest.has('tests') ? [...largest].map(([name, n]) => `${name} ${n}`).join(', ') : last;
	return summary ? summary.slice(0, maxChars) : null;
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
 * Filter shell/check output while preserving host-pruned markers and errors.
 */
export function filterShellOutput(text, { isError = false, exitCode = null, alerts: wantAlerts = true } = {}) {
	if (typeof text !== 'string' || text.length === 0) return text;
	if (text.includes(HOST_PRUNED)) return text;

	if (isError) {
		// A line overwritten on screen may be the only trace of the cause.
		const clean = stripAnsi(text);
		const fatal = decodeFatalExitCode(exitCode);
		return fatal && !clean.includes(fatal) ? `${clean}\n[${fatal}]` : clean;
	}

	const clean = stripAnsiAndSpinners(text);
	let out = filterJsonInfoLogs(clean);
	out = foldSuccessOutput(out);
	const alerts = wantAlerts ? detectExitZeroAlerts(clean) : [];
	if (alerts.length > 0) {
		out = `${alerts.join(' | ')}\n${out}`;
	}
	return out;
}
