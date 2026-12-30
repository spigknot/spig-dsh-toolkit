/**
 * Native `run_checks` tool (enabled only in `full` profile):
 * Runs up to 8 verification commands concurrently through DSH's `shell` service,
 * under the calling session's sandbox policy and the Windows PowerShell 7 guard,
 * with bounded concurrency, failFast, ANSI/spinner filtering, and error-context
 * hydration.
 *
 * A command that never ran is `NOT RUN`, never a failed check: the two call for
 * opposite reactions.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { detectExitZeroAlerts, extractTestSummary, filterShellOutput, stripAnsiAndSpinners } from './output-filter.js';
import { hydrateErrorContext } from './error-hydrate.js';

const MAX_CHECKS = 8;
const MAX_CONCURRENCY = 6;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
/** Beyond this the shell itself keeps the tail and saves the whole stream to a file. */
const STDOUT_MAX_BYTES = 32 * 1024;
const TEST_NAME_RE = /\b(?:tests?|pytest|vitest|jest|mocha|unit|e2e|spec)\b/iu;

function resolveCwd(ctx, exec) {
	if (typeof exec?.host?.cwd === 'string' && exec.host.cwd) return exec.host.cwd;
	const id = exec?.agent?.id;
	if (!id) return process.cwd();
	try {
		const session = ctx.get('sessions')?.get?.(id);
		if (typeof session?.header?.cwd === 'string' && session.header.cwd) return session.header.cwd;
	} catch { /* fallback */ }
	return process.cwd();
}

/**
 * The calling session's sandbox policy, as the native shell tools resolve it.
 * Without it the executor falls back to the deployment default, which can be
 * unusable or wider than what the session allows.
 */
function resolveSandbox(ctx, shell, exec) {
	if (shell?.sandboxMode === undefined) return {};
	const service = ctx.get('sandboxPolicy');
	const session = exec?.agent?.session;
	if (typeof service?.resolve !== 'function' || (exec?.agent && !session)) {
		return { blocked: 'the sandbox policy of this session could not be resolved.' };
	}
	return { sandboxPolicy: service.resolve(session ? { session } : {}) };
}

const NO_RESULT = {
	ABORTED: 'Aborted.',
	ERROR: 'The command did not finish, so its result is unknown.',
	'NOT RUN': 'The command did not run, so this says nothing about the code.',
};

/** The sandbox reports that it could not start only when the result is read. */
const ranAtAll = (started, error) => started && !String(error?.code ?? '').startsWith('SANDBOX_');

/** One stream with the notice that names the saved full copy, when there is one. */
function streamText(stream) {
	if (!stream?.text && !stream?.truncated) return '';
	if (!stream.truncated) return stream.text;
	return `${stream.text}\n[output truncated; full output: ${stream.spillPath ?? '(unavailable)'}]`;
}

export async function executeRunChecks(args, { shell, cwd, signal, powershell = null, isRemoteHost = false, sandboxPolicy } = {}) {
	const rawChecks = Array.isArray(args?.checks) ? args.checks.slice(0, MAX_CHECKS) : [];
	if (rawChecks.length === 0) return 'No checks provided.';

	if (powershell && typeof powershell.guardCheck === 'function') {
		const blocked = await powershell.guardCheck(signal);
		if (blocked) return `Blocked: ${blocked}`;
	}

	if (!shell || typeof shell.resolve !== 'function' || typeof shell.execute !== 'function') {
		return 'Shell service is unavailable.';
	}

	const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Number.isFinite(args?.concurrency) ? Math.floor(args.concurrency) : DEFAULT_CONCURRENCY));
	const failFast = args?.failFast === true;
	const controller = new AbortController();
	const onOuterAbort = () => controller.abort();
	if (signal?.aborted) {
		controller.abort();
	} else {
		signal?.addEventListener?.('abort', onOuterAbort, { once: true });
	}

	const results = new Array(rawChecks.length);
	let nextIdx = 0;
	let failedAlready = false;

	const runOne = async (idx) => {
		const item = rawChecks[idx];
		const name = String(item?.name ?? `check-${idx + 1}`).trim() || `check-${idx + 1}`;
		const command = String(item?.command ?? '').trim();
		if (!command) {
			results[idx] = { name, status: 'SKIP', exitCode: null, durationMs: 0, detail: 'Empty command.' };
			return;
		}
		if (controller.signal.aborted || (failFast && failedAlready)) {
			results[idx] = { name, status: 'SKIP', exitCode: null, durationMs: 0, detail: 'Skipped (failFast / aborted).' };
			return;
		}

		const timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number.isFinite(item?.timeoutMs) ? Math.floor(item.timeoutMs) : DEFAULT_TIMEOUT_MS));
		const t0 = performance.now();
		let started = false;
		try {
			const spec = shell.resolve({
				command,
				workdir: cwd,
				timeoutMs,
				onExpiry: 'kill',
				stdoutMaxBytes: STDOUT_MAX_BYTES,
				signal: controller.signal,
				...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
			});
			const running = await shell.execute(spec);
			started = true;
			const res = await running.result();
			const durationMs = Math.round(performance.now() - t0);
			const stderr = streamText(res.stderr);
			const combined = [streamText(res.stdout), stderr && `[stderr]\n${stderr}`].filter(Boolean).join('\n');
			const exitCode = typeof res.exitCode === 'number' ? res.exitCode : null;
			const status = res.sandbox?.runnerFailed ? 'NOT RUN'
				: res.timedOut ? 'TIMEOUT' : res.aborted ? 'ABORTED' : exitCode === 0 ? 'PASS' : 'FAIL';
			if (status !== 'PASS') {
				failedAlready = true;
				if (failFast) controller.abort();
			}
			let detail = filterShellOutput(combined, { isError: status !== 'PASS', exitCode });
			if (res.sandbox?.denied) detail = `${detail}\n[sandbox: file access denied under ${res.sandbox.mode} mode]`;
			if (status === 'FAIL' && exitCode === null) detail = `${detail}\n[ended by signal ${res.signal ?? 'unknown'}]`;
			if (status !== 'PASS' && cwd && !isRemoteHost) {
				const hydrated = hydrateErrorContext(stripAnsiAndSpinners(combined), cwd);
				if (hydrated) detail = `${detail}\n\n${hydrated}`;
			}
			const hasAlerts = status === 'PASS' && detectExitZeroAlerts(combined).length > 0;
			const tests = extractTestSummary(combined)
				?? (status === 'PASS' && (TEST_NAME_RE.test(command) || TEST_NAME_RE.test(name)) ? 'test count unknown' : null);
			results[idx] = { name, status, exitCode, durationMs, detail, hasAlerts, tests };
		} catch (err) {
			const durationMs = Math.round(performance.now() - t0);
			// Read before failFast cancels the others.
			const status = controller.signal.aborted ? 'ABORTED' : ranAtAll(started, err) ? 'ERROR' : 'NOT RUN';
			failedAlready = true;
			if (failFast) controller.abort();
			results[idx] = { name, durationMs, exitCode: null, status, detail: `${NO_RESULT[status]}\n${err?.message ?? 'Execution error.'}` };
		}
	};

	const workers = [];
	for (let w = 0; w < Math.min(concurrency, rawChecks.length); w += 1) {
		workers.push((async () => {
			while (nextIdx < rawChecks.length) {
				const idx = nextIdx;
				nextIdx += 1;
				await runOne(idx);
			}
		})());
	}
	await Promise.all(workers);
	signal?.removeEventListener?.('abort', onOuterAbort);

	const summary = results.map((r) => `- ${r.status.padEnd(7)} ${r.name} (${r.durationMs} ms${r.exitCode !== null ? `, exit ${r.exitCode}` : ''})${r.tests ? ` — ${r.tests}` : ''}`);
	const details = [];
	for (const r of results) {
		if (r.status !== 'PASS' || r.hasAlerts) {
			details.push(`=== ${r.name} [${r.status}] ===\n${r.detail || '(no output)'}`);
		}
	}
	const notRun = results.filter((r) => r.status === 'NOT RUN').length;
	const header = `run_checks (${results.filter((r) => r.status === 'PASS').length}/${results.length} passed${notRun ? `, ${notRun} not run` : ''}):`;
	return [header, ...summary, ...(details.length ? ['', ...details] : [])].join('\n');
}

export function createRunChecksTool(ctx, powershell = null) {
	return defineTool({
		name: 'run_checks',
		description: 'Run up to 8 verification commands (tests, lint, typecheck, build) concurrently with filtered and hydrated output.',
		parameters: {
			checks: {
				type: 'array',
				required: true,
				items: {
					type: 'object',
					additionalProperties: false,
					properties: {
						name: { type: 'string', required: true, description: 'Short check label (e.g. "typecheck", "unit").' },
						command: { type: 'string', required: true, description: 'Shell command to execute.' },
						timeoutMs: { oneOf: [{ type: 'integer' }, { type: 'null' }], description: 'Optional timeout in ms (max 300000).' },
					},
				},
			},
			concurrency: { oneOf: [{ type: 'integer' }, { type: 'null' }], description: 'Parallel workers (1-6, default 4).' },
			failFast: { oneOf: [{ type: 'boolean' }, { type: 'null' }], description: 'Stop scheduling remaining checks on first failure.' },
		},
		output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
		execute: async (args, exec) => {
			const shell = ctx.get('shell');
			const { sandboxPolicy, blocked } = resolveSandbox(ctx, shell, exec);
			if (blocked) return `Blocked: ${blocked}`;
			return executeRunChecks(args, {
				shell,
				cwd: resolveCwd(ctx, exec),
				signal: exec?.signal,
				powershell,
				isRemoteHost: Boolean(exec?.host),
				sandboxPolicy,
			});
		},
	});
}
