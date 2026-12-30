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

test('run_checks: reports what was verified and never turns a command that did not run into a failure', async (t) => {
	const results = {
		silent: { exitCode: 0, stdout: { text: '' } },
		counted: { exitCode: 0, stdout: { text: 'ℹ tests 6\nℹ pass 6\nℹ fail 0' } },
		empty: { exitCode: 0, stdout: { text: 'collected 0 items' } },
		cut: { exitCode: 1, stdout: { text: 'tail of the log', truncated: true, spillPath: 'C:/tmp/full.log' }, stderr: { text: 'boom' } },
		long: { exitCode: 1, stdout: { text: Array.from({ length: 900 }, (_, i) => `line ${i} of the failure`).join('\n') } },
		runner: { exitCode: 1, stdout: { text: '' }, stderr: { text: 'runner' }, sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true } },
		signal: { exitCode: null, signal: 'SIGKILL', stdout: { text: '' } },
	};
	const shell = {
		resolve: (spec) => spec,
		execute: async ({ command }) => {
			if (command === 'refused') throw new Error('no sandbox backend is usable');
			return { result: async () => {
				if (command === 'lost') throw new Error('pipe closed');
				if (command === 'unprepared') throw Object.assign(new Error('no sandbox backend is usable'), { code: 'SANDBOX_UNAVAILABLE' });
				return results[command];
			} };
		},
	};
	const run = async (command, name = 'job', failFast = false) => executeRunChecks({ checks: [{ name, command }], failFast }, { shell, cwd: makeTempDir(t) });
	assert.equal((await run('silent', 'lint')).split('\n')[1].replace(/\d+ ms/, 'N ms'), '- PASS    lint (N ms, exit 0)');
	assert.match(await run('silent', 'unit'), /exit 0\) — test count unknown/);
	assert.match(await run('counted'), /exit 0\) — tests 6, pass 6, fail 0/);
	assert.match(await run('empty'), /— collected 0 items[\s\S]*WARNING: 0 tests ran!/);
	assert.match(await run('cut'), /tail of the log\n\[output truncated; full output: C:\/tmp\/full\.log\]\n\[stderr\]\nboom/);
	assert.match(await run('long'), /line 0 of[\s\S]*line 450 of[\s\S]*line 899 of/);
	for (const [command, failFast] of [['refused'], ['refused', true], ['unprepared'], ['unprepared', true], ['runner']]) {
		const out = await run(command, 'job', failFast);
		assert.match(out, /run_checks \(0\/1 passed, 1 not run\):\n- NOT RUN job \(/);
		assert.doesNotMatch(out, /FAIL/);
	}
	assert.match(await run('refused'), /says nothing about the code\.\nno sandbox backend/);
	assert.match(await run('lost', 'job', true), /- ERROR {3}job \(\d+ ms\)[\s\S]*result is unknown/);
	assert.match(await run('signal'), /- FAIL {4}job \(\d+ ms\)[\s\S]*ended by signal SIGKILL/);
});

test('run_checks: runs under the policy of the calling session, or not at all', async () => {
	const seen = [];
	const shell = { sandboxMode: 'workspace-write', resolve: (spec) => { seen.push(spec.sandboxPolicy); return spec; },
		execute: async () => ({ result: async () => ({ exitCode: 0, stdout: { text: '' } }) }) };
	const services = { shell, sandboxPolicy: { resolve: ({ session }) => ({ mode: session.mode, workspaceRoot: 'w' }) } };
	const tool = createRunChecksTool({ get: (name) => services[name] });
	const args = { checks: [{ name: 'a', command: 'a' }] };
	for (const mode of ['read-only', 'workspace-write', 'danger-full-access']) {
		await tool.execute(args, { agent: { id: 's', session: { mode } } });
		assert.deepEqual(seen.pop(), { mode, workspaceRoot: 'w' });
	}
	services.sandboxPolicy = undefined;
	assert.match(await tool.execute(args, { agent: { id: 's', session: {} } }), /^Blocked: the sandbox policy/);
	services.sandboxPolicy = { resolve: () => assert.fail('an agent without a session must not get the default') };
	assert.match(await tool.execute(args, { agent: { id: 's' } }), /^Blocked:/);
	assert.equal(seen.length, 0);
	shell.sandboxMode = undefined;
	assert.match(await tool.execute(args, { agent: { id: 's' } }), /1\/1 passed/);
	assert.deepEqual(seen, [undefined], 'an executor that does not confine gets no policy');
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
