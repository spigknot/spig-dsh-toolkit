import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';

import { createRunChecksTool, executeRunChecks } from '../src/components/operations/run-checks.js';
import { buildWorkspaceSnapshot } from '../src/components/operations/session-snapshot.js';
import { AgentTools, FULL_EFFICIENCY_RULES } from '../src/components/operations/agent-tools.js';
import { analyzeSessionJsonl, discoverSessionFiles, formatReport, readSessionText } from '../scripts/analyze-session.mjs';

function makeTempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'spig-ops-p4-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test('run_checks: executes concurrently, respects PS7 guard, failFast, and hydrates errors', async (t) => {
	const dir = makeTempDir(t);
	mkdirSync(join(dir, 'src'), { recursive: true });
	writeFileSync(join(dir, 'src', 'bad.js'), 'const a = 1;\nconst b = broken();\nconst c = 3;\n', 'utf8');

	// 1. Blocked by PS7 guard
	const blockedOut = await executeRunChecks(
		{ checks: [{ name: 'lint', command: 'npm run lint' }] },
		{ cwd: dir, powershell: { guardCheck: async () => 'SPIG Ops requires PowerShell 7+' }, shell: { resolve: () => ({}), execute: async () => ({ result: async () => ({ exitCode: 0, stdout: { text: '' } }) }) } },
	);
	assert.match(blockedOut, /Blocked: SPIG Ops requires PowerShell 7\+/);

	// 2. Concurrent execution + failFast + error-hydrate
	let running = 0;
	let maxRunning = 0;
	const seenWorkdirs = [];
	const fakeShell = {
		resolve: (spec) => {
			seenWorkdirs.push(spec.workdir);
			return spec;
		},
		execute: async (spec) => ({
			result: async () => {
				running += 1;
				maxRunning = Math.max(maxRunning, running);
				await new Promise((r) => setTimeout(r, spec.command === 'fail' ? 10 : 30));
				running -= 1;
				if (spec.command === 'fail') {
					return { exitCode: 1, stdout: { text: 'ReferenceError: broken is not defined\n    at run (src/bad.js:2:11)' }, stderr: { text: '' } };
				}
				return { exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } };
			},
		}),
	};
	const out = await executeRunChecks(
		{
			checks: [
				{ name: 'ok1', command: 'pass' },
				{ name: 'fail1', command: 'fail' },
				{ name: 'ok2', command: 'pass' },
			],
			concurrency: 2,
			failFast: true,
		},
		{ shell: fakeShell, cwd: dir },
	);
	assert.ok(maxRunning >= 2, `expected concurrency >= 2, got ${maxRunning}`);
	assert.match(out, /run_checks \(1\/3 passed\)/);
	assert.match(out, /- PASS\s+ok1/);
	assert.match(out, /- FAIL\s+fail1/);
	assert.match(out, /- SKIP\s+ok2/);
	assert.match(out, /const b = broken\(\);/);
	assert.ok(seenWorkdirs.length >= 2 && seenWorkdirs.every((w) => w === dir), `expected workdir=${dir}, got ${JSON.stringify(seenWorkdirs)}`);

	// 3. Pre-aborted signal skips all checks without calling shell.resolve
	const preAborted = new AbortController();
	preAborted.abort();
	const beforeCount = seenWorkdirs.length;
	const abortedOut = await executeRunChecks(
		{ checks: [{ name: 'c1', command: 'pass' }] },
		{ shell: fakeShell, cwd: dir, signal: preAborted.signal },
	);
	assert.match(abortedOut, /- SKIP\s+c1/);
	assert.equal(seenWorkdirs.length, beforeCount);
});

test('session-snapshot + AgentTools full profile: registers run_checks and opt-in snapshot section', async (t) => {
	const dir = makeTempDir(t);
	writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8');
	mkdirSync(join(dir, 'src'), { recursive: true });

	const snap = buildWorkspaceSnapshot(dir);
	assert.match(snap, /Workspace Snapshot \(opt-in, static\):/);
	assert.match(snap, /README\.md/);
	assert.match(snap, /src\//);

	const host = new Context();
	const tools = new Map();
	const sections = new Map();
	host.reflect.provide('tools', { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); } });
	host.reflect.provide('systemPrompt', { section: (sec) => { sections.set(sec.name, sec); return () => sections.delete(sec.name); } });

	const agentTools = new AgentTools(host, join(dir, 'prefs.json'), {
		extraFullFactories: [(scope) => createRunChecksTool(scope, null)],
		snapshotCwd: dir,
	});
	await new Promise(setImmediate);
	await agentTools.setConfig({ profile: 'full', snapshot: true });
	assert.deepEqual([...tools.keys()].sort(), ['batch_search', 'quick_outline', 'read_slices', 'run_checks']);
	assert.ok(sections.has('spig-ops-efficiency'));
	assert.equal(sections.get('spig-ops-efficiency').text, FULL_EFFICIENCY_RULES);
	assert.equal(sections.get('spig-ops-efficiency').interpolate, false);
	assert.match(sections.get('spig-ops-efficiency').text, /run_checks/);
	assert.ok(sections.has('spig-ops-workspace-snapshot'));
	assert.equal(sections.get('spig-ops-workspace-snapshot').interpolate, false);
	assert.match(sections.get('spig-ops-workspace-snapshot').text, /README\.md/);

	await agentTools.setConfig({ profile: 'off', snapshot: false });
	assert.equal(tools.size, 0);
	assert.equal(sections.size, 0);
	agentTools.close();
});

test('analyze-session: computes cache hit ratio, redundant rereads, shell bloat without leaking content', () => {
	const secret = 'SUPER_SECRET_TOKEN_XYZ_999';
	const bigShell = 'x'.repeat(10_000) + secret;
	const jsonl = [
		JSON.stringify({ usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 500 } }),
		JSON.stringify({ usage: { inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1000 } }),
		JSON.stringify({ usage: { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 500 } }),
		JSON.stringify({ usage: { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 500 } }),
		JSON.stringify({ content: [{ type: 'tool_use', id: 't1', name: 'read', input: { file_path: 'src/a.js' } }] }),
		JSON.stringify({ content: [{ type: 'tool_use', id: 't2', name: 'read', input: { file_path: 'src/a.js' } }] }),
		JSON.stringify({ content: [{ type: 'tool_use', id: 't3', name: 'read', input: { file_path: 'src/a.js' } }] }),
		JSON.stringify({ content: [{ type: 'tool_use', id: 't4', name: 'read', input: { file_path: 'src/a.js' } }] }),
		JSON.stringify({ content: [{ type: 'tool_use', id: 's1', name: 'pwsh', input: { command: 'npm test' } }] }),
		JSON.stringify({ content: [{ type: 'tool_result', tool_use_id: 's1', content: bigShell }] }),
		JSON.stringify({ content: [{ type: 'tool_use', id: 's2', name: 'pwsh', input: { command: 'npm test' } }] }),
		JSON.stringify({ content: [{ type: 'tool_result', tool_use_id: 's2', content: bigShell }] }),
	].join('\n');

	const report = analyzeSessionJsonl(jsonl, 'demo.jsonl');
	assert.equal(report.turns, 4);
	assert.equal(report.inputTokens, 7000);
	assert.equal(report.cacheReadTokens, 5000);
	assert.equal(report.redundantRereads, 3);
	assert.equal(report.shellBloatCount, 2);
	assert.ok(report.recommendations.length >= 3);
	const text = formatReport(report);
	assert.doesNotMatch(text, new RegExp(secret));
	assert.match(text, /Cache Hit Ratio: 41\.7%/);
});

test('analyze-session: parses DSH session.v4 tool/call, tool/result, and assistant/message events', () => {
	const bigShell = 'z'.repeat(9000);
	const jsonl = [
		JSON.stringify({ type: 'assistant/message', data: { turn: 1, usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 4500 } } }),
		JSON.stringify({ type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'src/x.js' }) } }),
		JSON.stringify({ type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'hello' }] } } }),
		JSON.stringify({ type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: JSON.stringify({ file_path: 'src/x.js' }) } }),
		JSON.stringify({ type: 'tool/result', data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'hello' }] } } }),
		JSON.stringify({ type: 'tool/call', data: { callId: 'c3', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) } }),
		JSON.stringify({ type: 'tool/result', data: { message: { toolCallId: 'c3', content: [{ type: 'text', text: bigShell }] } } }),
	].join('\n');

	const report = analyzeSessionJsonl(jsonl, 'v4.jsonl');
	assert.equal(report.turns, 1);
	assert.equal(report.inputTokens, 500);
	assert.equal(report.cacheReadTokens, 4500);
	assert.equal(report.cacheHitRatio, 0.9);
	assert.equal(report.redundantRereads, 1);
	assert.equal(report.shellBloatCount, 1);
	assert.equal(report.shellBloatBytes, 9000);
	assert.deepEqual(report.topTools.map((t) => [t.name, t.count]), [['pwsh', 1], ['read', 2]]);
});

test('analyze-session: decodes multi-frame .v4.jsonl.zstd and discovers nested DSH session files', (t) => {
	const dir = makeTempDir(t);
	const sessionDir = join(dir, '--D-Projetos-demo--', 'session-abc');
	mkdirSync(sessionDir, { recursive: true });
	const zstdFile = join(sessionDir, 'session.v4.jsonl.zstd');
	const frames = Buffer.concat([
		zstdCompressSync(JSON.stringify({ type: 'assistant/message', data: { turn: 1, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900 } } }) + '\n'),
		zstdCompressSync(JSON.stringify({ type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'a.js' }) } }) + '\n'),
	]);
	writeFileSync(zstdFile, frames);
	const discovered = discoverSessionFiles(dir, 5);
	assert.deepEqual(discovered, [zstdFile]);
	const text = readSessionText(zstdFile);
	const report = analyzeSessionJsonl(text, 'session.v4.jsonl.zstd');
	assert.equal(report.turns, 1);
	assert.equal(report.cacheHitRatio, 0.9);
});
