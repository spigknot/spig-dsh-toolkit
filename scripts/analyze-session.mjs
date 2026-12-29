#!/usr/bin/env node
/**
 * Offline DSH session efficiency analyzer (read-only, zero prompts/credentials printed).
 *
 * Usage:
 *   node scripts/analyze-session.mjs <path-to-session.jsonl> [--json]
 *   node scripts/analyze-session.mjs --dir <sessions-dir> [--limit 5] [--json]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const SHELL_BLOAT_BYTES = 8 * 1024;
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'run_command']);

export function readSessionText(filePath) {
	if (!String(filePath).endsWith('.zstd')) {
		return readFileSync(filePath, 'utf8');
	}
	const raw = readFileSync(filePath);
	const chunks = [];
	let offset = 0;
	while (offset < raw.length) {
		const { buffer, engine } = zstdDecompressSync(raw.subarray(offset), { info: true });
		if (engine.bytesWritten <= 0) throw new Error(`invalid zstd frame in ${filePath}`);
		offset += engine.bytesWritten;
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString('utf8');
}

export function discoverSessionFiles(rootDir, limit = 5) {
	const found = [];
	const stack = [resolve(rootDir)];
	while (stack.length > 0) {
		const dir = stack.pop();
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) {
			if (entry.name === 'node_modules' || entry.name === '.git') continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zstd'))) {
				try {
					found.push({ p: full, mtime: statSync(full).mtimeMs });
				} catch {}
			}
		}
	}
	return found
		.sort((a, b) => b.mtime - a.mtime)
		.slice(0, Math.max(1, limit))
		.map((x) => x.p);
}

function extractContentText(content) {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return JSON.stringify(content ?? '');
	const parts = [];
	for (const block of content) {
		if (!block || typeof block !== 'object') continue;
		if (typeof block.text === 'string') parts.push(block.text);
		else if (typeof block.content === 'string') parts.push(block.content);
		else if (Array.isArray(block.content)) parts.push(extractContentText(block.content));
	}
	return parts.join('\n');
}

export function analyzeSessionJsonl(rawText, label = 'session') {
	const lines = String(rawText ?? '').split(/\r?\n/u).filter(Boolean);
	let turns = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	const toolCalls = new Map();
	const toolResultBytes = new Map();
	const readCounts = new Map();
	const lastReadAfterEdit = new Map();
	let redundantRereads = 0;
	let shellBloatCount = 0;
	let shellBloatBytes = 0;

	const pendingToolNames = new Map();
	const recordToolCall = (name, id, rawArgs) => {
		const toolName = String(name ?? 'unknown');
		toolCalls.set(toolName, (toolCalls.get(toolName) ?? 0) + 1);
		if (id) pendingToolNames.set(id, toolName);
		let args = rawArgs;
		if (typeof rawArgs === 'string') {
			try { args = JSON.parse(rawArgs || '{}'); } catch { args = {}; }
		}
		if (!args || typeof args !== 'object') args = {};
		const filePath = typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : null;
		if (toolName === 'read' && filePath) {
			readCounts.set(filePath, (readCounts.get(filePath) ?? 0) + 1);
			if (lastReadAfterEdit.get(filePath)) redundantRereads += 1;
			lastReadAfterEdit.set(filePath, true);
		} else if ((toolName === 'edit' || toolName === 'write' || toolName === 'apply_patch') && filePath) {
			lastReadAfterEdit.set(filePath, false);
		} else if (toolName === 'apply_patch') {
			lastReadAfterEdit.clear();
		}
	};
	const recordToolResult = (explicitName, callId, content) => {
		const toolName = String(explicitName ?? pendingToolNames.get(callId) ?? 'unknown');
		const payload = extractContentText(content);
		const bytes = Buffer.byteLength(payload, 'utf8');
		toolResultBytes.set(toolName, (toolResultBytes.get(toolName) ?? 0) + bytes);
		if (SHELL_TOOLS.has(toolName) && bytes >= SHELL_BLOAT_BYTES) {
			shellBloatCount += 1;
			shellBloatBytes += bytes;
		}
	};

	for (const line of lines) {
		let ev;
		try { ev = JSON.parse(line); } catch { continue; }
		if (!ev || typeof ev !== 'object') continue;

		// Usage records
		const usage = ev.usage ?? ev.message?.usage ?? ev.data?.usage ?? null;
		if (usage && typeof usage === 'object') {
			const inp = Number(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
			const out = Number(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
			const cr = Number(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? usage.cached_tokens ?? usage.cachedTokens ?? 0) || 0;
			const cw = Number(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? 0) || 0;
			if (inp > 0 || out > 0 || cr > 0 || cw > 0) {
				turns += 1;
				inputTokens += inp;
				outputTokens += out;
				cacheReadTokens += cr;
				cacheWriteTokens += cw;
			}
		}

		// DSH session.v4 tool events
		if (ev.type === 'tool/call' && ev.data && typeof ev.data === 'object') {
			recordToolCall(ev.data.name, ev.data.callId ?? ev.callId, ev.data.arguments ?? ev.data.input);
			continue;
		}
		if (ev.type === 'tool/result' && ev.data && typeof ev.data === 'object') {
			const msg = ev.data.message && typeof ev.data.message === 'object' ? ev.data.message : {};
			recordToolResult(
				msg.name ?? ev.data.name,
				msg.toolCallId ?? ev.data.callId ?? ev.callId,
				msg.content ?? ev.data.content,
			);
			continue;
		}

		// Legacy content-block tool tracking
		const blocks = Array.isArray(ev.content) ? ev.content : Array.isArray(ev.message?.content) ? ev.message.content : [];
		for (const b of blocks) {
			if (!b || typeof b !== 'object') continue;
			if (b.type === 'tool_use' || b.type === 'tool-call' || b.type === 'function_call') {
				recordToolCall(b.name, b.id, b.input ?? b.arguments);
			} else if (b.type === 'tool_result' || b.type === 'tool-result') {
				recordToolResult(b.name, b.tool_use_id ?? b.callId, b.content);
			}
		}
	}

	const totalPrompt = inputTokens + cacheReadTokens;
	const cacheHitRatio = totalPrompt > 0 ? Number((cacheReadTokens / totalPrompt).toFixed(4)) : null;
	const topTools = [...toolCalls.entries()]
		.map(([name, count]) => ({ name, count, resultBytes: toolResultBytes.get(name) ?? 0 }))
		.sort((a, b) => b.resultBytes - a.resultBytes || b.count - a.count)
		.slice(0, 10);

	const recommendations = [];
	if (cacheHitRatio !== null && cacheHitRatio < 0.5 && turns >= 4) {
		recommendations.push('Low cache hit ratio (<50%): check tool-catalog stability, mid-session model switches, or idle pauses >5 min.');
	}
	if (redundantRereads >= 3) {
		recommendations.push(`Detected ${redundantRereads} redundant file rereads: enable SPIG Ops readonly tools (quick_outline, read_slices) or Antigravity Fast Mode.`);
	}
	if (shellBloatCount >= 2) {
		recommendations.push(`Detected ${shellBloatCount} verbose shell outputs (${Math.round(shellBloatBytes / 1024)} KB): SPIG Ops post-execute output filter & run_checks can reduce this.`);
	}

	return {
		label,
		turns,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		cacheHitRatio,
		redundantRereads,
		shellBloatCount,
		shellBloatBytes,
		topTools,
		recommendations,
	};
}

export function formatReport(report) {
	const lines = [
		`=== Session Efficiency Report: ${report.label} ===`,
		`Turns: ${report.turns} | Input: ${report.inputTokens} | Output: ${report.outputTokens} | Cache Read: ${report.cacheReadTokens} | Cache Write: ${report.cacheWriteTokens}`,
		`Cache Hit Ratio: ${report.cacheHitRatio === null ? 'n/a' : `${(report.cacheHitRatio * 100).toFixed(1)}%`} | Redundant Rereads: ${report.redundantRereads} | Shell Bloat (>=8KB): ${report.shellBloatCount} (${Math.round(report.shellBloatBytes / 1024)} KB)`,
	];
	if (report.topTools.length > 0) {
		lines.push('Top tools (by result bytes):');
		for (const t of report.topTools) {
			lines.push(`  - ${t.name}: ${t.count} calls, ${(t.resultBytes / 1024).toFixed(1)} KB`);
		}
	}
	if (report.recommendations.length > 0) {
		lines.push('Recommendations:');
		for (const r of report.recommendations) lines.push(`  * ${r}`);
	}
	return lines.join('\n');
}

function main() {
	const args = process.argv.slice(2);
	if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
		console.log('Usage: node scripts/analyze-session.mjs <session.jsonl> [--json] | --dir <dir> [--limit 5] [--json]');
		process.exit(args.length === 0 ? 2 : 0);
	}
	const asJson = args.includes('--json');
	const dirIdx = args.indexOf('--dir');
	let targets = [];
	if (dirIdx >= 0 && args[dirIdx + 1]) {
		const dir = resolve(args[dirIdx + 1]);
		const limitIdx = args.indexOf('--limit');
		const limit = limitIdx >= 0 ? Math.max(1, Number.parseInt(args[limitIdx + 1], 10) || 5) : 5;
		targets = discoverSessionFiles(dir, limit);
	} else {
		const fileArg = args.find((a) => !a.startsWith('-'));
		if (!fileArg) process.exit(2);
		targets = [resolve(fileArg)];
	}
	const reports = targets.map((p) => analyzeSessionJsonl(readSessionText(p), basename(p)));
	if (asJson) {
		console.log(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2));
	} else {
		console.log(reports.map(formatReport).join('\n\n'));
	}
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
	main();
}
