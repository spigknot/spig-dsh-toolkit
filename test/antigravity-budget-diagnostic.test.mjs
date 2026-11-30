import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';

const diagnostic = fileURLToPath(new URL('../scripts/diagnose-antigravity.mjs', import.meta.url));

test('diagnostic reads rotation in order and reports budget outcomes without printing stored content', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'spig-diag-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const dir = join(home, 'plugins', 'subscriptions');
	await mkdir(dir, { recursive: true });
	const path = join(dir, 'subscriptions-lifecycle.log');
	const event = (stage, outcome, reasonCode, other) => ({ event: 'agy-budget', transport: 'acp', stage, outcome, reasonCode,
		prompt: 'PRIVATE_PROMPT', requestCorrelation: 'SESSION_MARKER', ...other });
	await writeFile(`${path}.1`, `${JSON.stringify(event('session/prompt', 'retry', 'acp-transport', { retryAttempt: 1 }))}\n`);
	await writeFile(path, [event('session/prompt', 'rejected', 'fallback-over-limit', { fullTextBytes: 990972, limitBytes: 180000 }),
		event('context-delivery', 'adapted', 'archive-created', { fullTextBytes: 990972, deliveredTextBytes: 145021, limitBytes: 150000 }),
		event('initialize', 'fallback', 'acp-transport', {}), event('cli-prompt', 'rejected', 'compaction-quota', { transport: 'stream-json' }),
		event('SESSION_MARKER', 'rejected', 'acp-transport', {}),
		{ event: 'antigravity-register:failed', error: 'PRIVATE_PROMPT', stack: 'PRIVATE_PROMPT' }].map((row) => JSON.stringify(row)).join('\n'));
	await writeFile(join(dir, 'agy-debug.log'), `${JSON.stringify({ failure: { code: 'INVALID_REQUEST', message: 'PRIVATE_PROMPT' } })}\n`);
	const child = spawnSync(process.execPath, [diagnostic], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
	assert.equal(child.status, 0, child.stderr);
	assert.doesNotMatch(child.stdout, /PRIVATE_PROMPT|SESSION_MARKER/);
	assert.match(child.stdout, /retryAcp=true/u);
	assert.match(child.stdout, /fallback=false/u);
	assert.match(child.stdout, /fallback=true/u);
	assert.match(child.stdout, /delivered=145021/u);
	assert.match(child.stdout, /compaction-quota/u);
});

test('session diagnostics count terminal errors in later Zstandard frames without echoing the session ID', async (t) => {
	const home = await mkdtemp(join(tmpdir(), 'spig-diag-session-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const dir = join(home, 'sessions', 'workspace', 'session-SYNTHETIC-ID');
	await mkdir(dir, { recursive: true });
	const frame = (record) => zstdCompressSync(JSON.stringify(record) + '\n');
	await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
		frame({ type: 'session' }), frame({ type: 'compaction/start' }),
		frame({ type: 'turn/end', time: Date.now(), data: { reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'PRIVATE_DETAIL' } } } }),
	]));
	const child = spawnSync(process.execPath, [diagnostic, 'session-SYNTHETIC-ID'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /compactions: 1/u);
	assert.match(child.stdout, /MODEL_SWITCH_COMPACTION_FAILED/u);
	assert.doesNotMatch(child.stdout, /SYNTHETIC-ID|PRIVATE_DETAIL/u);
});
