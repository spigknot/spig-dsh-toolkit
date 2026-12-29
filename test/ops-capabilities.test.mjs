import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';

import {
	createHostCapabilities,
	isAndroidHost,
	isSafeSnapshotCwd,
	probeAntigravityAvailable,
} from '../src/components/operations/capabilities.js';
import { AgentTools, buildEfficiencyRules } from '../src/components/operations/agent-tools.js';
import { createRunChecksTool } from '../src/components/operations/run-checks.js';
import { executeBatchSearch } from '../src/components/operations/batch-search.js';
import { buildWorkspaceSnapshot } from '../src/components/operations/session-snapshot.js';

function makeTempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), 'spig-ops-caps-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test('isAndroidHost detects Android platform and Android/Termux env markers', () => {
	assert.equal(isAndroidHost({ platform: 'android', env: {} }), true);
	assert.equal(isAndroidHost({ platform: 'linux', env: { ANDROID_ROOT: '/system' } }), true);
	assert.equal(isAndroidHost({ platform: 'linux', env: { ANDROID_DATA: '/data' } }), true);
	assert.equal(isAndroidHost({ platform: 'linux', env: { TERMUX_VERSION: '0.118.0' } }), true);
	assert.equal(isAndroidHost({ platform: 'win32', env: {} }), false);
	assert.equal(isAndroidHost({ platform: 'linux', env: {} }), false);
	assert.equal(isAndroidHost({ platform: 'darwin', env: {} }), false);
});

test('probeAntigravityAvailable stays on for desktop and probes on Android', () => {
	assert.equal(probeAntigravityAvailable({ android: false, env: {}, probe: () => false }), true);
	assert.equal(probeAntigravityAvailable({ android: true, env: {}, probe: () => false }), false);
	assert.equal(probeAntigravityAvailable({ android: true, env: { AGY_BIN: '/custom/agy' }, probe: () => false }), true);
	assert.equal(probeAntigravityAvailable({ android: true, env: {}, probe: () => true }), true);
});

test('isSafeSnapshotCwd blocks filesystem roots and Android system/app-private dirs without project markers', (t) => {
	const dir = makeTempDir(t);
	assert.equal(isSafeSnapshotCwd('/', { android: false }), false);
	assert.equal(isSafeSnapshotCwd('C:\\', { android: false }), false);
	assert.equal(isSafeSnapshotCwd('/system/bin', { android: true, platform: 'android' }), false);
	assert.equal(isSafeSnapshotCwd('/data/user/0/com.dsh.app/files', { android: true, platform: 'android' }), false);
	assert.equal(isSafeSnapshotCwd(dir, { android: false }), true);
	assert.equal(isSafeSnapshotCwd(dir, { android: true, platform: 'android' }), true);
});

test('Android constrained host (no shell, no git): keeps readonly tools active and adapts schema/prompt/snapshot', async (t) => {
	const dir = makeTempDir(t);
	mkdirSync(join(dir, 'src'), { recursive: true });
	writeFileSync(join(dir, 'src', 'app.js'), 'export function hello() { return 42; }\n', 'utf8');
	writeFileSync(join(dir, 'README.md'), '# Android Repo\n', 'utf8');

	const host = new Context();
	const tools = new Map();
	const sections = new Map();
	host.reflect.provide('tools', { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); } });
	host.reflect.provide('systemPrompt', { section: (sec) => { sections.set(sec.name, sec); return () => sections.delete(sec.name); } });

	const caps = createHostCapabilities(host, {
		platform: 'android',
		env: { ANDROID_ROOT: '/system' },
		hasGit: false,
		hasAntigravity: false,
		snapshotCwd: dir,
	});
	t.after(() => caps.close());

	assert.deepEqual(caps.snapshot(), {
		platform: 'android',
		windows: false,
		android: true,
		antigravity: false,
		shell: false,
		git: false,
		snapshot: true,
	});

	const agentTools = new AgentTools(host, join(dir, 'prefs.json'), {
		extraFullFactories: [(scope) => createRunChecksTool(scope, null)],
		snapshotCwd: dir,
		capabilities: caps,
	});
	t.after(() => agentTools.close());
	await new Promise(setImmediate);

	// Even with profile=full, run_checks is omitted while shell service is absent.
	const st = await agentTools.setConfig({ profile: 'full', snapshot: true });
	assert.deepEqual(st.activeTools, ['quick_outline', 'read_slices', 'batch_search']);
	assert.deepEqual([...tools.keys()].sort(), ['batch_search', 'quick_outline', 'read_slices']);

	// batch_search schema and prompt omit git; text search works natively, git returns clear message.
	const batchDef = tools.get('batch_search');
	assert.doesNotMatch(batchDef.description, /git/u);
	const schema = batchDef.inputSchema ?? batchDef.parameters;
	const queriesProp = schema?.properties?.queries ?? schema?.queries;
	const queryEnum = queriesProp.items.properties.type.oneOf[0].enum;
	assert.equal(queryEnum.includes('git'), false);

	const rules = sections.get('spig-ops-efficiency')?.text ?? '';
	assert.equal(rules, buildEfficiencyRules({ full: false, git: false }));
	assert.doesNotMatch(rules, /\|git|run_checks/u);

	const searchOut = executeBatchSearch({
		queries: [
			{ type: 'symbol', pattern: 'hello' },
			{ type: 'git', pattern: 'status' },
		],
	}, dir, { git: false });
	assert.match(searchOut, /src\/app\.js:1/);
	assert.match(searchOut, /\[git unavailable on this host\]/);

	// Workspace snapshot still works without git (top-level tree only).
	const snap = buildWorkspaceSnapshot(dir, { android: true, git: false, platform: 'android' });
	assert.match(snap, /README\.md/);
	assert.doesNotMatch(snap, /^Git:/mu);
	assert.ok(sections.has('spig-ops-workspace-snapshot'));

	// Unsafe Android app-data cwd produces empty snapshot (never leaks system paths).
	assert.equal(buildWorkspaceSnapshot('/data/user/0/com.dsh.app/files', { android: true, git: false, platform: 'android' }), '');
});

test('createHostCapabilities reacts dynamically when shell mounts on Android (e.g. Termux)', async (t) => {
	const dir = makeTempDir(t);
	const host = new Context();
	const tools = new Map();
	const sections = new Map();
	host.reflect.provide('tools', { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); } });
	host.reflect.provide('systemPrompt', { section: (sec) => { sections.set(sec.name, sec); return () => sections.delete(sec.name); } });

	const caps = createHostCapabilities(host, {
		platform: 'android',
		env: { TERMUX_VERSION: '0.118.0' },
		hasGit: true,
		hasAntigravity: false,
		snapshotCwd: dir,
	});
	t.after(() => caps.close());

	const agentTools = new AgentTools(host, join(dir, 'prefs.json'), {
		extraFullFactories: [(scope) => createRunChecksTool(scope, null)],
		snapshotCwd: dir,
		capabilities: caps,
	});
	t.after(() => agentTools.close());
	await new Promise(setImmediate);

	await agentTools.setConfig({ profile: 'full', snapshot: false });
	assert.equal(tools.has('run_checks'), false, 'shell not mounted yet');

	// Now shell service mounts -> run_checks activates automatically.
	const shellPlugin = host.plugin({
		name: 'fake-termux-shell',
		apply(scope) {
			scope.reflect.provide('shell', { resolve: (s) => s, execute: async () => ({ result: async () => ({ exitCode: 0, stdout: { text: '' } }) }) });
		},
	});
	await shellPlugin.await();
	await new Promise(setImmediate);

	assert.equal(caps.snapshot().shell, true);
	assert.equal(tools.has('run_checks'), true, 'run_checks registers once shell is available');
	assert.match(sections.get('spig-ops-efficiency').text, /run_checks/);

	// Disposing shell removes run_checks cleanly.
	await shellPlugin.dispose();
	await new Promise(setImmediate);
	assert.equal(caps.snapshot().shell, false);
	assert.equal(tools.has('run_checks'), false);
});
