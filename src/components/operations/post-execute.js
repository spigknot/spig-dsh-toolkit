/**
 * Transparent `tools/post-execute` enrichment for SPIG Ops:
 * - Shell (`pwsh`/`bash`) output normalization, green-phase folding, exit-0 alerts, and
 *   `error-hydrate` (±2 lines of workspace source context). Failures are never shortened:
 *   the DSH spill policy runs after this and keeps a full copy when it shortens.
 * - `ENOENT` path suggestions (`did you mean: ...?`) on `read`/`edit`/`grep`/`glob`.
 * - Whitespace & closest-region hints on `edit`/`apply_patch` match failures.
 * - Multimodal pressure advisory (`>150k` tokens) via `tokenMeter` on `read_image`.
 *
 * Runs once before the result enters the durable session log (100% cache-safe).
 * Always fails open: never throws, never modifies host-pruned results, respects abort.
 */
import { randomUUID } from 'node:crypto';
import { filterShellOutput, HOST_PRUNED, isCheckCommand, stripAnsiAndSpinners } from './output-filter.js';
import { hydrateErrorContext } from './error-hydrate.js';
import { suggestPaths } from './path-suggest.js';
import { buildEditFailureHint } from './edit-hints.js';

const MULTIMODAL_PRESSURE_THRESHOLD = 150_000;
const MULTIMODAL_ADVISORY_STEP = 50_000;
const MAX_TRACKED_SESSIONS = 256;
const advisoryBandBySession = new Map();
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'run_command']);
const PATH_TOOLS = new Set(['read', 'edit', 'grep', 'glob', 'read_image']);
const ENOENT_RE = /\b(?:ENOENT|no such file|not found|does not exist|cannot find the path|could not find)\b/iu;
const EDIT_MISMATCH_RE = /\b(?:not found|did not match|no match|failed to match|could not find|hunk|old_string)\b/iu;
/**
 * DSH writes the status as the last line, and only when the command did not end
 * with 0. A marker anywhere else is text the command printed.
 */
const EXIT_CODE_RE = /(?:^|\n)\[exit code:\s*(-?\d+)\]\s*$/u;
const INTERRUPTED_RE = /(?:^|\n)\[(?:timed out after \d+ms|killed by signal: \w+|stopped: [^\n]*)\]\s*$/u;

/** The status a rendered shell result reports. `exitCode` is null when unknown. */
export function readShellStatus(text, isError = false) {
	const match = EXIT_CODE_RE.exec(text);
	if (match) {
		const exitCode = Number.parseInt(match[1], 10);
		return { failed: isError || exitCode !== 0, exitCode };
	}
	if (isError || INTERRUPTED_RE.test(text)) return { failed: true, exitCode: null };
	return { failed: false, exitCode: 0 };
}

export function resetPostExecuteState() {
	advisoryBandBySession.clear();
}

function shouldEmitMultimodalAdvisory(sessionId, pressureTokens) {
	if (pressureTokens < MULTIMODAL_PRESSURE_THRESHOLD) {
		advisoryBandBySession.delete(sessionId);
		return false;
	}
	const band = Math.floor(pressureTokens / MULTIMODAL_ADVISORY_STEP);
	const previous = advisoryBandBySession.get(sessionId);
	if (previous !== undefined && band <= previous) return false;
	if (advisoryBandBySession.size >= MAX_TRACKED_SESSIONS && !advisoryBandBySession.has(sessionId)) {
		const oldest = advisoryBandBySession.keys().next().value;
		if (oldest !== undefined) advisoryBandBySession.delete(oldest);
	}
	advisoryBandBySession.set(sessionId, band);
	return true;
}

function getSessionCwd(ctx, exec) {
	if (exec?.host) return undefined;
	const id = exec?.agent?.id;
	if (!id) return undefined;
	try {
		const session = ctx.get('sessions')?.get?.(id);
		if (typeof session?.header?.cwd === 'string' && session.header.cwd) return session.header.cwd;
	} catch { /* optional */ }
	return undefined;
}

function extractText(blocks) {
	if (!Array.isArray(blocks)) return '';
	return blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function replaceFirstTextBlock(blocks, newText) {
	if (!Array.isArray(blocks)) return [{ type: 'text', text: newText }];
	let replaced = false;
	const next = [];
	for (const block of blocks) {
		if (block?.type === 'text' && typeof block.text === 'string') {
			if (!replaced) {
				next.push({ ...block, text: newText });
				replaced = true;
			}
		} else {
			next.push(block);
		}
	}
	if (!replaced) next.push({ type: 'text', text: newText });
	return next;
}

function extractMissingPath(exec) {
	const args = exec?.arguments;
	if (!args || typeof args !== 'object') return null;
	const candidate = args.file_path ?? args.path;
	return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
}

function extractPatchTarget(input) {
	if (typeof input !== 'string') return null;
	const fileMatch = /^\*\*\* Update File:\s*(.+)$/mu.exec(input);
	if (!fileMatch) return null;
	const filePath = fileMatch[1].trim();
	const hunkLines = [];
	let inHunk = false;
	for (const line of input.split(/\r?\n/u)) {
		if (line.startsWith('@@')) { inHunk = true; continue; }
		if (line.startsWith('*** ')) { if (inHunk) break; continue; }
		if (!inHunk) continue;
		if (line.startsWith(' ') || line.startsWith('-')) hunkLines.push(line.slice(1));
	}
	return hunkLines.length > 0 ? { filePath, needle: hunkLines.join('\n') } : null;
}

/**
 * Pure enrichment function for a settled tool execution result.
 * Exported for unit testing.
 */
export function enrichPostExecute(ctx, exec, result, decision) {
	if (!exec || !result || !decision || exec.signal?.aborted) return decision;
	if (decision.kind !== 'accept') return decision;

	const hasOwnValue = Object.hasOwn(decision, 'value');
	const blocks = decision.content ?? result.content;
	const text = extractText(blocks);
	if (text.includes(HOST_PRUNED)) return decision;

	const name = exec.name;
	const cwd = getSessionCwd(ctx, exec);
	let updatedText = text;
	let changed = false;
	const extraContexts = [];

	if (!hasOwnValue) {
		// 1. Shell output normalization + folding + error-hydrate
		if (SHELL_TOOLS.has(name) && text.length > 0) {
			const { failed, exitCode } = readShellStatus(text, Boolean(result.isError));
			const filtered = filterShellOutput(text, { isError: failed, exitCode, alerts: isCheckCommand(exec.arguments?.command) });
			if (filtered !== text) {
				updatedText = filtered;
				changed = true;
			}
			if (failed && cwd) {
				const hydrated = hydrateErrorContext(stripAnsiAndSpinners(text), cwd);
				if (hydrated) {
					updatedText = `${updatedText}\n\n${hydrated}`;
					changed = true;
				}
			}
		}

		// 2. ENOENT path-suggest
		if (result.isError && PATH_TOOLS.has(name) && cwd && ENOENT_RE.test(text)) {
			const missing = extractMissingPath(exec);
			if (missing) {
				const suggestions = suggestPaths(missing, cwd, 3);
				if (suggestions.length > 0) {
					updatedText = `${updatedText}\n(did you mean: ${suggestions.join(', ')}?)`;
					changed = true;
				}
			}
		}

		// 3. Edit / apply_patch mismatch hints
		if (result.isError && (name === 'edit' || name === 'apply_patch') && cwd && EDIT_MISMATCH_RE.test(text)) {
			let target = null;
			if (name === 'edit' && typeof exec.arguments?.file_path === 'string' && typeof exec.arguments?.old_string === 'string') {
				target = { filePath: exec.arguments.file_path, needle: exec.arguments.old_string };
			} else if (name === 'apply_patch' && typeof exec.arguments?.input === 'string') {
				target = extractPatchTarget(exec.arguments.input);
			}
			if (target) {
				const hint = buildEditFailureHint(target.filePath, target.needle, cwd);
				if (hint) {
					updatedText = `${updatedText}\n\n${hint}`;
					changed = true;
				}
			}
		}
	}

	// 4. Multimodal pressure advisory (>150k tokens) on read_image
	if (!result.isError && name === 'read_image' && exec.agent?.id) {
		try {
			const session = ctx.get('sessions')?.get?.(exec.agent.id);
			const pressure = session ? ctx.get('tokenMeter')?.contextPressure?.(session) : undefined;
			if (typeof pressure?.pressureTokens === 'number' && shouldEmitMultimodalAdvisory(exec.agent.id, pressure.pressureTokens)) {
				const kTokens = Math.round(pressure.pressureTokens / 1000);
				extraContexts.push({
					id: randomUUID(),
					role: 'user',
					source: {
						kind: 'spig-ops',
						form: 'notice',
						summary: `High multimodal context pressure (~${kTokens}k tokens)`,
					},
					content: [{
						type: 'text',
						text: `[SPIG Ops] Context pressure is high (~${kTokens}k tokens) with image content in history. To preserve prompt cache and avoid latency spikes, delegate batch visual inspections to a fresh subagent (returning concise text findings) or run /compact.`,
					}],
				});
			}
		} catch { /* optional telemetry */ }
	}

	if (!changed && extraContexts.length === 0) return decision;
	const mergedContexts = extraContexts.length > 0
		? [...(decision.additionalContexts ?? []), ...extraContexts]
		: decision.additionalContexts;
	if (hasOwnValue) {
		return {
			...decision,
			...(mergedContexts ? { additionalContexts: mergedContexts } : {}),
		};
	}
	return {
		...decision,
		kind: 'accept',
		...(changed ? { content: replaceFirstTextBlock(blocks, updatedText) } : decision.content ? { content: decision.content } : {}),
		...(mergedContexts ? { additionalContexts: mergedContexts } : {}),
	};
}

/**
 * Register the SPIG Ops `tools/post-execute` waterfall listener.
 */
export function registerPostExecuteEnrichment(ctx) {
	ctx.inject(['tools'], (scope) => {
		scope.on('tools/post-execute', async (exec, result, next) => {
			const decision = await next();
			if (exec?.signal?.aborted) return decision;
			try {
				return enrichPostExecute(scope, exec, result, decision);
			} catch {
				return decision;
			}
		});
	});
}
