/**
 * Native `run_checks` tool (enabled only in `full` profile):
 * Runs up to 8 verification commands concurrently through DSH's `shell` service,
 * respecting the Windows PowerShell 7 guard, with bounded concurrency, failFast,
 * ANSI/spinner filtering, and error-context hydration.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { detectExitZeroAlerts, filterShellOutput, stripAnsiAndSpinners } from './output-filter.js';
import { hydrateErrorContext } from './error-hydrate.js';

const MAX_CHECKS = 8;
const MAX_CONCURRENCY = 6;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;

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

export async function executeRunChecks(args, { shell, cwd, signal, powershell = null, isRemoteHost = false } = {}) {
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
		try {
			const spec = shell.resolve({
				command,
				workdir: cwd,
				timeoutMs,
				onExpiry: 'kill',
				stdoutMaxBytes: 256 * 1024,
				signal: controller.signal,
			});
			const res = await (await shell.execute(spec)).result();
			const durationMs = Math.round(performance.now() - t0);
			const combined = [res.stdout?.text ?? '', res.stderr?.text ? `[stderr]\n${res.stderr.text}` : ''].filter(Boolean).join('\n');
			const exitCode = typeof res.exitCode === 'number' ? res.exitCode : (res.timedOut ? 124 : 1);
			const status = res.timedOut ? 'TIMEOUT' : res.aborted ? 'ABORTED' : exitCode === 0 ? 'PASS' : 'FAIL';
			if (status !== 'PASS') {
				failedAlready = true;
				if (failFast) controller.abort();
			}
			let detail = filterShellOutput(combined, {
				isError: status !== 'PASS',
				exitCode,
				maxBytes: status === 'PASS' ? 1200 : 4000,
			});
			if (status !== 'PASS' && cwd && !isRemoteHost) {
				const hydrated = hydrateErrorContext(stripAnsiAndSpinners(combined), cwd);
				if (hydrated) detail = `${detail}\n\n${hydrated}`;
			}
			const hasAlerts = status === 'PASS' && detectExitZeroAlerts(combined).length > 0;
			results[idx] = { name, status, exitCode, durationMs, detail, hasAlerts };
		} catch (err) {
			const durationMs = Math.round(performance.now() - t0);
			failedAlready = true;
			if (failFast) controller.abort();
			results[idx] = { name, status: 'FAIL', exitCode: 1, durationMs, detail: err?.message ?? 'Execution error.' };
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

	const summary = results.map((r) => `- ${r.status.padEnd(7)} ${r.name} (${r.durationMs} ms${r.exitCode !== null ? `, exit ${r.exitCode}` : ''})`);
	const details = [];
	for (const r of results) {
		if (r.status !== 'PASS' || r.hasAlerts) {
			details.push(`=== ${r.name} [${r.status}] ===\n${r.detail || '(no output)'}`);
		}
	}
	const header = `run_checks (${results.filter((r) => r.status === 'PASS').length}/${results.length} passed):`;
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
		execute: async (args, exec) => executeRunChecks(args, {
			shell: ctx.get('shell'),
			cwd: resolveCwd(ctx, exec),
			signal: exec?.signal,
			powershell,
			isRemoteHost: Boolean(exec?.host),
		}),
	});
}
