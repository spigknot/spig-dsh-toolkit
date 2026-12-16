import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	computeCodeFingerprint,
	createLifecycleLogger,
	flushLifecycleLogs,
	mountWithLifecycleJournal,
	registerAdapterWithJournal,
} from '../components/subscriptions/lib/lifecycle-journal.js';

const parseJsonl = (raw) => raw.trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));

test('computeCodeFingerprint hashes package version, index.js, and Antigravity route modules', () => {
	const fp = computeCodeFingerprint();
	assert.match(fp.packageVersion, /^\d+\.\d+\.\d+/u);
	assert.match(fp.indexSha256, /^[0-9a-f]{12}$/u);
	assert.match(fp.antigravitySha256, /^[0-9a-f]{12}$/u);
	assert.match(fp.combined, /^[0-9a-f]{12}$/u);
	assert.deepEqual(computeCodeFingerprint(), fp, 'fingerprint must be deterministic');
});

test('lifecycle journal writes always-on events independent of DSH_AGY_DEBUG and rotates at maxBytes', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'spig-lifecycle-'));
	const logFile = join(dir, 'subscriptions-lifecycle.log');
	const prevDebug = process.env.DSH_AGY_DEBUG;
	process.env.DSH_AGY_DEBUG = '0';
	t.after(async () => {
		if (prevDebug === undefined) delete process.env.DSH_AGY_DEBUG;
		else process.env.DSH_AGY_DEBUG = prevDebug;
		await rm(dir, { recursive: true, force: true });
	});

	const log = createLifecycleLogger({ logFile, maxBytes: 450, mirrorToDebug: false });
	await log({ event: 'subscriptions-mount:begin', mountId: 'm1' });
	await log({ event: 'antigravity-register:ok', provider: 'antigravity', mountId: 'm1' });
	await log({ event: 'subscriptions-mount:returned', mountId: 'm1' });
	await log({ event: 'subscriptions-unmount', mountId: 'm1' });

	assert.equal(existsSync(logFile), true);
	assert.equal(existsSync(`${logFile}.1`), true, 'log must rotate to .1 once it exceeds maxBytes');
	const rotated = parseJsonl(await readFile(`${logFile}.1`, 'utf8'));
	const current = parseJsonl(await readFile(logFile, 'utf8'));
	const all = [...rotated, ...current];
	assert.equal(all.length, 4);
	assert.ok(all.every((entry) => entry.code?.combined && entry.code?.indexSha256 && entry.code?.antigravitySha256));
});

test('budget journal persists only allowlisted metadata and never mirrors it to debug', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'spig-budget-journal-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const logFile = join(dir, 'subscriptions-lifecycle.log');
	const debugFile = join(dir, 'agy-debug.log');
	const before = { DSH_AGY_DEBUG: process.env.DSH_AGY_DEBUG, DSH_AGY_DEBUG_LOG: process.env.DSH_AGY_DEBUG_LOG };
	process.env.DSH_AGY_DEBUG = '1';
	process.env.DSH_AGY_DEBUG_LOG = debugFile;
	t.after(() => {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const log = createLifecycleLogger({ logFile });
	await log({ event: 'agy-budget', transport: 'acp', stage: 'context-delivery', outcome: 'adapted', reasonCode: 'archive-cap',
		limitBytes: 150000, fullTextBytes: 990972, deliveredTextBytes: 146000, archiveBytes: 839000, archivesCreated: 1,
		utf8Buckets: { system: 12, toolResults: 'unknown', prompt: 'PRIVATE_MARKER' }, trimmedCounts: { turns: 2, raw: 'PRIVATE_MARKER' },
		pid: 'PRIVATE_MARKER', code: 'PRIVATE_MARKER', requestCorrelation: 'PRIVATE_MARKER', detail: 'PRIVATE_MARKER', promptTail: 'PRIVATE_MARKER' });
	const raw = await readFile(logFile, 'utf8');
	assert.doesNotMatch(raw, /PRIVATE_MARKER/u);
	const [entry] = parseJsonl(raw);
	assert.equal(entry.archiveBytes, 839000);
	assert.equal(entry.reasonCode, 'archive-cap');
	assert.deepEqual(entry.utf8Buckets, { system: 12, toolResults: 'unknown' });
	assert.deepEqual(entry.trimmedCounts, { turns: 2 });
	assert.equal(existsSync(debugFile), false);
});

test('compaction-outcome journal keeps only outcome/enum-reasonCode even from a malicious caller', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'spig-compaction-outcome-'));
	const logFile = join(dir, 'subscriptions-lifecycle.log');
	t.after(() => rm(dir, { recursive: true, force: true }));
	const log = createLifecycleLogger({ logFile, mirrorToDebug: false });
	// Private content injected into every free-form field, including the
	// three the lead flagged: reasonCode, component, mountId.
	await log({ event: 'compaction-outcome', component: 'subscriptions', mountId: 'PRIVATE_MOUNT',
		outcome: 'primary', reasonCode: 'PRIVATE_TAIL fits', model: { provider: 'deepseek', model: 'm1' },
		sessionId: 'PRIVATE_SESSION', error: new Error('PRIVATE_BOOM'), prompt: 'PRIVATE_PROMPT',
		detail: { path: 'PRIVATE_PATH' }, stack: 'PRIVATE_STACK' });
	// A code outside the routing enum is omitted, never passed through.
	await log({ event: 'compaction-outcome', outcome: 'fallback', reasonCode: 'primary-failed' });
	const raw = await readFile(logFile, 'utf8');
	assert.doesNotMatch(raw, /PRIVATE/u);
	assert.doesNotMatch(raw, /model|sessionId|error|prompt|detail|stack|mountId|subscriptions/u);
	const [evil, stale] = parseJsonl(raw);
	assert.deepEqual(evil, {
		at: evil.at,
		pid: evil.pid,
		code: evil.code,
		event: 'compaction-outcome',
		outcome: 'primary',
	});
	assert.deepEqual(stale, {
		at: stale.at,
		pid: stale.pid,
		code: stale.code,
		event: 'compaction-outcome',
		outcome: 'fallback',
	});
});

test('compaction-outcome of unknown shape still journals a safe unknown', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'spig-compaction-outcome-odd-'));
	const logFile = join(dir, 'subscriptions-lifecycle.log');
	t.after(() => rm(dir, { recursive: true, force: true }));
	const log = createLifecycleLogger({ logFile, mirrorToDebug: false });
	await log({ event: 'compaction-outcome', outcome: 'definitely-not-real', reasonCode: 42, component: 42 });
	await log({ event: 'compaction-outcome' });
	const [first, second] = parseJsonl(await readFile(logFile, 'utf8'));
	assert.equal(first.outcome, 'unknown');
	assert.equal(first.reasonCode, undefined);
	assert.equal(second.outcome, 'unknown');
});

test('sampling skips only routine fits, never exceptional transitions', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'spig-budget-sampling-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const logFile = join(dir, 'lifecycle.log');
	const log = createLifecycleLogger({ logFile, mirrorToDebug: false });
	t.mock.method(Math, 'random', () => 0.99);
	const base = { event: 'agy-budget', transport: 'acp', stage: 'context-delivery', outcome: 'normal', reasonCode: 'fits' };
	await log(base);
	const exceptional = [{ outcome: 'retry', reasonCode: 'acp-transport' }, { stage: 'session/load' },
		{ outcome: 'fallback', reasonCode: 'acp-transport' }, { transport: 'stream-json', stage: 'cli-prompt', retryAttempt: 0 },
		{ reasonCode: 'compaction-complete' }, { retryAttempt: 1 }];
	for (const change of exceptional) await log({ ...base, ...change, token: 'PRIVATE_TOKEN',
		args: { path: 'PRIVATE_ARG' }, toolCallId: 'PRIVATE_CALL_ID', stack: 'PRIVATE_STACK', sessionId: 'PRIVATE_SESSION_ID' });
	const raw = await readFile(logFile, 'utf8');
	assert.doesNotMatch(raw, /PRIVATE_/u);
	const summary = ({ stage, outcome, reasonCode, retryAttempt }) => [stage, outcome, reasonCode, retryAttempt];
	assert.deepEqual(parseJsonl(raw).map(summary), exceptional.map((change) => summary({ ...base, ...change })));
});

test('mount and register rethrow the original failure without persisting its private details in either journal', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'spig-lifecycle-reg-'));
	const logFile = join(dir, 'subscriptions-lifecycle.log');
	t.after(async () => { await rm(dir, { recursive: true, force: true }); });

	const debugFile = join(dir, 'debug.log');
	const before = { DSH_AGY_DEBUG: process.env.DSH_AGY_DEBUG, DSH_AGY_DEBUG_LOG: process.env.DSH_AGY_DEBUG_LOG };
	process.env.DSH_AGY_DEBUG = '1';
	process.env.DSH_AGY_DEBUG_LOG = debugFile;
	t.after(() => {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const failure = new Error('PRIVATE_CREDENTIAL');
	failure.stack = 'PRIVATE_STACK';
	const log = createLifecycleLogger({ logFile });
	const cleanups = [];
	const fakeCtx = {
		llm: {
			registerAdapter() {
				throw failure;
			},
		},
		effect(fn) {
			const cleanup = fn();
			if (typeof cleanup === 'function') cleanups.push(cleanup);
		},
	};

	assert.throws(
		() => registerAdapterWithJournal(fakeCtx, { provider: 'antigravity', adapter: {}, providers: ['antigravity'], mountId: 'fail-1', log }),
		(error) => error === failure,
	);
	assert.equal(cleanups.length, 0, 'unmount effect should not register when adapter registration fails');
	assert.throws(() => mountWithLifecycleJournal(fakeCtx, { log, apply() { throw failure; } }), (error) => error === failure);
	await flushLifecycleLogs();
	const raw = await readFile(logFile, 'utf8');
	const debug = await readFile(debugFile, 'utf8');
	assert.doesNotMatch(raw + debug, /PRIVATE_/u);
	const events = parseJsonl(raw);
	const kinds = ['antigravity-register:begin', 'antigravity-register:failed', 'subscriptions-mount:begin', 'subscriptions-mount:failed'];
	assert.deepEqual(events.map((e) => e.event), kinds);
	assert.deepEqual(parseJsonl(debug).map((e) => e.event), kinds);
	assert.equal(events[1].provider, 'antigravity');
	assert.equal(events[1].mountId, 'fail-1');
	for (const failed of [events[1], events[3]]) assert.match(failed.code.combined, /^[0-9a-f]{12}$/u);
});

for (const shape of ['callable', 'object']) test(`partial adapter registration rolls back its ${shape} handle without aborting an existing stream`, async () => {
	const live = new Map();
	let releases = 0, calls = 0;
	const adapter = { async *stream() { calls++; yield 'first'; yield 'last'; } };
	const failure = new Error('synthetic effect failure');
	const ctx = {
		llm: { registerAdapter([id], route) {
			assert.equal(live.has(id), false);
			live.set(id, route);
			const dispose = () => { releases++; live.delete(id); };
			return shape === 'callable' ? dispose : { dispose };
		} },
		effect() { throw failure; },
	};
	const events = [];
	const register = () => registerAdapterWithJournal(ctx, { provider: 'synthetic', adapter, log: e => events.push(e.event) });
	assert.throws(register, error => error === failure);
	assert.equal(live.size, 0);
	assert.equal(releases, 1);
	assert.deepEqual(events, ['synthetic-register:begin', 'synthetic-register:failed']);
	ctx.effect = () => {};
	const old = register();
	const stream = live.get('synthetic').stream();
	assert.equal((await stream.next()).value, 'first');
	const release = handle => typeof handle === 'function' ? handle() : handle.dispose();
	release(old);
	const replacement = register();
	assert.equal((await stream.next()).value, 'last');
	assert.equal((await stream.next()).done, true);
	assert.equal(calls, 1);
	release(replacement);
	assert.equal(live.size, 0);
});

test('registerAdapterWithJournal and mountWithLifecycleJournal record full mount/unmount lifecycle', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'spig-lifecycle-ok-'));
	const logFile = join(dir, 'subscriptions-lifecycle.log');
	t.after(async () => { await rm(dir, { recursive: true, force: true }); });

	const log = createLifecycleLogger({ logFile, mirrorToDebug: false });
	const cleanups = [];
	const fakeCtx = {
		llm: {
			registerAdapter(ids) {
				return { ids, dispose() {} };
			},
		},
		effect(fn) {
			const cleanup = fn();
			if (typeof cleanup === 'function') cleanups.push(cleanup);
		},
	};

	mountWithLifecycleJournal(fakeCtx, {
		component: 'subscriptions',
		mountId: 'ok-1',
		log,
		apply(ctx) {
			registerAdapterWithJournal(ctx, { provider: 'antigravity', adapter: {}, providers: ['antigravity'], mountId: 'ok-1', log });
		},
	});
	for (const cleanup of cleanups) cleanup();
	await flushLifecycleLogs();

	const events = parseJsonl(await readFile(logFile, 'utf8'));
	assert.deepEqual(events.map((e) => e.event), [
		'subscriptions-mount:begin',
		'antigravity-register:begin',
		'antigravity-register:ok',
		'subscriptions-mount:returned',
		'subscriptions-unmount',
		'antigravity-unmount',
	]);
});

test('subscriptions bundle and component wrapper wire the always-on lifecycle journal', () => {
	const bundle = readFileSync(new URL('../components/subscriptions/lib/index.js', import.meta.url), 'utf8');
	const wrapper = readFileSync(new URL('../src/components/subscriptions.js', import.meta.url), 'utf8');
	assert.match(bundle, /registerAdapterWithJournal\(ctx,/u);
	assert.match(wrapper, /mountWithLifecycleJournal\(ctx,/u);
});

test('DSH_AGY_DEBUG=0 prevents tests from writing to agy-debug.log even when agy-debug.flag exists', async (t) => {
	const { agyDebugEnabled, debugLog } = await import('../components/subscriptions/lib/antigravity-cli-local.js');
	const fakeHome = await mkdtemp(join(tmpdir(), 'spig-dsh-home-'));
	const subDir = join(fakeHome, 'plugins', 'subscriptions');
	await mkdir(subDir, { recursive: true });
	await writeFile(join(subDir, 'agy-debug.flag'), '', 'utf8');
	const prevHome = process.env.DSH_HOME;
	const prevDebug = process.env.DSH_AGY_DEBUG;
	const prevLog = process.env.DSH_AGY_DEBUG_LOG;
	process.env.DSH_HOME = fakeHome;
	process.env.DSH_AGY_DEBUG = '0';
	delete process.env.DSH_AGY_DEBUG_LOG;
	t.after(async () => {
		if (prevHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prevHome;
		if (prevDebug === undefined) delete process.env.DSH_AGY_DEBUG;
		else process.env.DSH_AGY_DEBUG = prevDebug;
		if (prevLog === undefined) delete process.env.DSH_AGY_DEBUG_LOG;
		else process.env.DSH_AGY_DEBUG_LOG = prevLog;
		await rm(fakeHome, { recursive: true, force: true });
	});

	assert.equal(agyDebugEnabled(), false);
	await debugLog({ fallback: true, reason: 'TEST_ISOLATION' });
	assert.equal(existsSync(join(subDir, 'agy-debug.log')), false, 'agy-debug.log must not be created when DSH_AGY_DEBUG=0');
});
