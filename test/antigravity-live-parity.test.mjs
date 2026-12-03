import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { computeCodeFingerprint } from '../components/subscriptions/lib/lifecycle-journal.js';

import { checkLiveParity } from '../scripts/antigravity-live-parity.mjs';

const script = fileURLToPath(new URL('../scripts/diagnose-antigravity.mjs', import.meta.url));
const fingerprint = computeCodeFingerprint();
const register = (event = 'antigravity-register:ok', fields = {}) => ({
	event, component: 'subscriptions', provider: 'antigravity', mountId: 'adapter', pid: process.pid, code: fingerprint, ...fields,
});
const recovery = (event = 'recovery:installed', fields = {}) => ({
	event, component: 'subscriptions', provider: 'antigravity', mountId: 'recovery', pid: process.pid, code: fingerprint, ...fields,
});

async function runCheck(t, current, rotated) {
	const home = await mkdtemp(join(tmpdir(), 'spig-parity-fixture-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const dir = join(home, 'plugins', 'subscriptions');
	await mkdir(dir, { recursive: true });
	const journal = join(dir, 'subscriptions-lifecycle.log');
	const writeLog = (path, entries) => writeFile(path, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
	if (rotated) await writeLog(`${journal}.1`, rotated);
	if (current) await writeLog(journal, current);
	const result = spawnSync(process.execPath, [script, '--check-live'], {
		env: { ...process.env, DSH_HOME: home, DSH_SUBSCRIPTIONS_LIFECYCLE_LOG: journal, DSH_AGY_DEBUG: '0' }, encoding: 'utf8',
	});
	assert.ifError(result.error);
	return result;
}

function assertStatus(result, exitCode, status) {
	assert.equal(result.status, exitCode, result.stdout + result.stderr);
	assert.match(result.stdout, new RegExp(`^LIVE PARITY: ${status}\\b`, 'mu'));
}

test('--check-live rejects a register:ok without the Subscriptions recovery handler', async (t) => {
	assertStatus(await runCheck(t, [register()]), 2, 'UNKNOWN');
});

test('--check-live does not fall back to an older successful adapter after failure', async (t) => {
	assertStatus(await runCheck(t, [register(), recovery(), register('antigravity-register:failed', { mountId: 'replacement' })]), 2, 'UNKNOWN');
});

test('--check-live rejects a matching adapter after its unmount', async (t) => {
	assertStatus(await runCheck(t, [register(), recovery(), register('antigravity-unmount')]), 2, 'UNKNOWN');
});

test('--check-live rejects recovery after the Subscriptions disposer runs', async (t) => {
	assertStatus(await runCheck(t, [register(), recovery(), recovery('recovery:disposed')]), 2, 'UNKNOWN');
});

test('--check-live reads the rotated journal first, without an eight-entry limit', async (t) => {
	const noisy = Array.from({ length: 12 }, () => ({ event: 'agy-budget', private: 'DO_NOT_PRINT_FIXTURE_CONTENT' }));
	const status = await runCheck(t, [recovery(), ...noisy], [register()]);
	assertStatus(status, 0, 'OK');
	assert.doesNotMatch(status.stdout + status.stderr, /DO_NOT_PRINT_FIXTURE_CONTENT|ACP Bindings/u);
});

test('live parity rejects a stale PID without assuming a platform-specific unused PID', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'spig-parity-stale-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const journalPath = join(dir, 'lifecycle.log');
	await writeFile(journalPath, [register(), recovery()].map(JSON.stringify).join('\n') + '\n');
	const kill = (pid, signal) => {
		assert.equal(pid, process.pid);
		assert.equal(signal, 0);
		throw Object.assign(new Error('fixture'), { code: 'ESRCH' });
	};
	assert.equal(checkLiveParity({ journalPath, diskFingerprint: fingerprint, kill }).exitCode, 2);
});

test('--check-live cannot attest an adapter missing its mount identity', async (t) => {
	assertStatus(await runCheck(t, [register(undefined, { mountId: null }), recovery()]), 2, 'UNKNOWN');
});

test('--check-live returns UNKNOWN rather than DRIFT when fingerprint evidence is missing', async (t) => {
	assertStatus(await runCheck(t, [register(), recovery(undefined, { code: undefined })]), 2, 'UNKNOWN');
});

test('fingerprint changes when either General Configs owner file changes', async (t) => {
	const repoRoot = await mkdtemp(join(tmpdir(), 'spig-fingerprint-owner-'));
	t.after(() => rm(repoRoot, { recursive: true, force: true }));
	const libDir = join(repoRoot, 'lib');
	const owner = join(repoRoot, 'src', 'components');
	await mkdir(libDir, { recursive: true });
	await mkdir(join(owner, 'general-configs'), { recursive: true });
	await writeFile(join(repoRoot, 'package.json'), '{"version":"1.0.0"}');
	await writeFile(join(libDir, 'index.js'), 'index');
	await writeFile(join(libDir, 'antigravity-route.js'), 'route');
	const paths = [join(owner, 'general-configs.js'), join(owner, 'general-configs', 'compaction-model.js')];
	for (const path of paths) await writeFile(path, 'initial');
	const compute = () => computeCodeFingerprint({ libDir, repoRoot });
	for (const path of paths) {
		const before = compute();
		await writeFile(path, 'mutated');
		const after = compute();
		assert.notEqual(after.combined, before.combined, path);
		assert.equal(after.antigravitySha256, before.antigravitySha256);
	}
});

test('fingerprint changes when any compaction-selector owner file changes', async (t) => {
	const repoRoot = await mkdtemp(join(tmpdir(), 'spig-fingerprint-selector-'));
	t.after(() => rm(repoRoot, { recursive: true, force: true }));
	const libDir = join(repoRoot, 'lib');
	const owner = join(repoRoot, 'src', 'components', 'compaction-selector');
	await mkdir(libDir, { recursive: true });
	await mkdir(owner, { recursive: true });
	await mkdir(join(repoRoot, 'src', 'components'), { recursive: true });
	await writeFile(join(repoRoot, 'package.json'), '{"version":"1.0.0"}');
	await writeFile(join(libDir, 'index.js'), 'index');
	await writeFile(join(libDir, 'antigravity-route.js'), 'route');
	const paths = [
		join(repoRoot, 'src', 'components', 'compaction-selector.js'),
		join(owner, 'store.js'), join(owner, 'rpc.js'), join(owner, 'notices.js'), join(owner, 'routing.js'),
	];
	for (const path of paths) await writeFile(path, 'initial');
	const compute = () => computeCodeFingerprint({ libDir, repoRoot });
	for (const path of paths) {
		const before = compute();
		assert.equal(before.compactionSelectorSha256, compute().compactionSelectorSha256);
		await writeFile(path, 'mutated');
		const after = compute();
		assert.notEqual(after.combined, before.combined, path);
		assert.notEqual(after.compactionSelectorSha256, before.compactionSelectorSha256, path);
		assert.equal(after.antigravitySha256, before.antigravitySha256);
	}
});

test('Antigravity registration owns recovery, independent of General Configs', async (t) => {
	const { flushLifecycleLogs } = await import('../components/subscriptions/lib/lifecycle-journal.js');
	const { generalConfigsComponent } = await import('../src/components/general-configs.js');
	const dir = await mkdtemp(join(tmpdir(), 'spig-parity-owner-'));
	const journal = join(dir, 'lifecycle.log');
	const previous = process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG;
	const previousHome = process.env.DSH_HOME;
	const previousDebug = process.env.DSH_AGY_DEBUG;
	process.env.DSH_HOME = dir;
	process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG = journal;
	process.env.DSH_AGY_DEBUG = '0';
	t.after(async () => {
		if (previousHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previousHome;
		if (previous === undefined) delete process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG;
		else process.env.DSH_SUBSCRIPTIONS_LIFECYCLE_LOG = previous;
		if (previousDebug === undefined) delete process.env.DSH_AGY_DEBUG;
		else process.env.DSH_AGY_DEBUG = previousDebug;
		await rm(dir, { recursive: true, force: true });
	});
	const effects = [];
	const active = new Set();
	const context = {
		effect(factory) { effects.push(factory); },
		on(event) { active.add(event); return () => active.delete(event); },
		inject() {},
		reflect: { provide() {} },
	};
	generalConfigsComponent.hostPlugin.apply(context, { statePath: join(dir, 'config.json') });
	const disposers = effects.splice(0).map((effect) => effect());
	assert.ok(!active.has('agent/request-error'), 'General Configs alone must not mount Antigravity');
	const { installAdapterRecovery } = await import('../components/subscriptions/lib/antigravity-cli-recovery.js');
	installAdapterRecovery(context, () => {});
	disposers.push(...effects.splice(0).map(effect => effect()));
	assert.ok(active.has('agent/request-error'));
	await flushLifecycleLogs();
	const { readFile } = await import('node:fs/promises');
	const entries = async () => (await readFile(journal, 'utf8').catch((error) => {
		if (error.code === 'ENOENT') return '';
		throw error;
	})).trim().split('\n').filter(Boolean).map(JSON.parse);
	const [installed] = await entries();
	assert.equal(installed?.event, 'recovery:installed');
	assert.equal(installed.component, 'subscriptions');
	assert.equal(installed.provider, 'antigravity');
	assert.equal(installed.code.combined, fingerprint.combined);
	disposers.forEach((dispose) => dispose());
	assert.ok(!active.has('agent/request-error'));
	await flushLifecycleLogs();
	const [, disposed] = await entries();
	assert.equal(disposed?.event, 'recovery:disposed');
	assert.equal(disposed.mountId, installed.mountId);
	assert.equal(disposed.pid, installed.pid);
});

test('--check-live reports drift from either live owner, ignoring unrelated fingerprints', async (t) => {
	const drift = { ...fingerprint, combined: '000000000000' };
	await t.test('adapter', async (t) => {
		assertStatus(await runCheck(t, [register(undefined, { code: drift }), recovery()]), 1, 'DRIFT');
	});
	await t.test('recovery', async (t) => {
		assertStatus(await runCheck(t, [register(), recovery(undefined, { code: drift })]), 1, 'DRIFT');
	});
	await t.test('unrelated record', async (t) => {
		assertStatus(await runCheck(t, [register(), recovery(), register('agy-budget', { code: drift })]), 0, 'OK');
	});
});

test('--check-live rejects recovery from another owner, provider or PID', async (t) => {
	for (const fields of [{ component: 'general-configs' }, { provider: 'codex' }, { pid: process.pid + 1 }]) {
		await t.test(JSON.stringify(fields), async (t) => {
			assertStatus(await runCheck(t, [register(), recovery(undefined, fields)]), 2, 'UNKNOWN');
		});
	}
});

test('--check-live matches terminal events to their own mount after rotation', async (t) => {
	assertStatus(await runCheck(t, [register('antigravity-unmount', { mountId: 'old' }), recovery('recovery:disposed', { mountId: 'old' })], [register(), recovery()]), 0, 'OK');
	assertStatus(await runCheck(t, [register('antigravity-unmount')], [register(), recovery()]), 2, 'UNKNOWN');
});

test('--check-live does not let a terminal event from an older attempt invalidate a newer mount', async (t) => {
	assertStatus(await runCheck(t, [
		register('antigravity-register:begin', { mountId: 'old' }),
		register('antigravity-register:begin'), register(), recovery(),
		register('antigravity-register:failed', { mountId: 'old' }),
	]), 0, 'OK');
});

test('--check-live detects a disk fingerprint with incomplete owner coverage', async (t) => {
	const repoRoot = await mkdtemp(join(tmpdir(), 'spig-fingerprint-incomplete-'));
	t.after(() => rm(repoRoot, { recursive: true, force: true }));
	await writeFile(join(repoRoot, 'package.json'), '{"version":"1.0.0"}');
	await writeFile(join(repoRoot, 'index.js'), 'index');
	await writeFile(join(repoRoot, 'antigravity-route.js'), 'route');
	const partial = computeCodeFingerprint({ libDir: repoRoot, repoRoot });
	const journalPath = join(repoRoot, 'lifecycle.log');
	await writeFile(journalPath, [register(undefined, { code: partial }), recovery(undefined, { code: partial })].map(JSON.stringify).join('\n') + '\n');
	assert.equal(checkLiveParity({ journalPath, diskFingerprint: partial }).exitCode, 2);
});
