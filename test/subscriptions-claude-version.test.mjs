import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'spig-claude-version-'));
process.env.DSH_HOME = home;
process.env.DSH_AGY_DEBUG = '0';
test.after(() => { rmSync(home, { recursive: true, force: true }); });

const { detectClaudeVersion, claudeCliVersionFloor, ClaudeCliVersionCache } =
  await import('../components/subscriptions/lib/index.js');

test('detectClaudeVersion uses the injected async executor with the original probes and options', async () => {
  assert.equal(typeof detectClaudeVersion, 'function');
  const calls = [];
  let attempts = 0;
  const exec = async (command, args, options) => {
    attempts += 1;
    calls.push({ command, args, options });
    if (process.platform === 'win32' && attempts === 1) throw new Error('claude is not on PATH');
    return '2.9.1 (Claude Code)\n';
  };
  assert.equal(await detectClaudeVersion(exec), '2.9.1');
  const expectedProbes = process.platform === 'win32'
    ? [
        { command: 'claude --version', args: [], shell: true },
        { command: 'claude.cmd --version', args: [], shell: true },
      ]
    : [{ command: 'claude', args: ['--version'], shell: undefined }];
  assert.equal(calls.length, expectedProbes.length);
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const expected = expectedProbes[i];
    assert.equal(call.command, expected.command, `probe ${i} command`);
    assert.deepEqual(call.args, expected.args, `probe ${i} args`);
    if (process.platform === 'win32') assert.equal(call.options.shell, true, `probe ${i} must run through a shell`);
    assert.equal(call.options.timeout, 10000, 'probe timeout preserved');
    assert.equal(call.options.encoding, 'utf8');
    assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'ignore']);
  }
});

test('detectClaudeVersion falls back to the bundled floor when every probe fails', async () => {
  let attempts = 0;
  const exec = async () => {
    attempts += 1;
    throw new Error('missing claude');
  };
  assert.equal(await detectClaudeVersion(exec), '2.1.283');
  assert.equal(attempts, process.platform === 'win32' ? 2 : 1, 'tries every platform probe in order');
});

test('concurrent detection shares one executor run and a later call probes again', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const exec = async () => {
    calls += 1;
    await gate;
    return '3.2.1 (Claude Code)';
  };
  const first = detectClaudeVersion(exec);
  const second = detectClaudeVersion(exec);
  assert.equal(calls, 1, 'two simultaneous callers share one probe');
  release();
  assert.deepEqual(await Promise.all([first, second]), ['3.2.1', '3.2.1']);
  assert.equal(calls, 1);
  assert.equal(await detectClaudeVersion(exec), '3.2.1');
  assert.equal(calls, 2, 'detection is single-flight, not a permanent cache');
});

test('claudeCliVersionFloor awaits detection and keeps the highest of local CLI and fallback', async () => {
  assert.deepEqual(await claudeCliVersionFloor(async () => '9.9.9'), { version: '9.9.9', source: 'local' });
  assert.deepEqual(await claudeCliVersionFloor(async () => '0.0.1'), { version: '2.1.283', source: 'fallback' });
  assert.deepEqual(await claudeCliVersionFloor(async () => '2.1.283'), { version: '2.1.283', source: 'fallback' });
});

test('ClaudeCliVersionCache awaits the async floor and preserves fallback and the 5 minute / 6 hour TTLs', async () => {
  assert.equal(typeof ClaudeCliVersionCache, 'function');
  let now = 1_000_000;
  let fail = true;
  let fetchVersion = '10.0.0';
  const calls = { detect: 0, fetch: 0 };
  const detect = async () => {
    calls.detect += 1;
    return '9.9.9';
  };
  const fetchFn = async () => {
    calls.fetch += 1;
    if (fail) throw new Error('registry offline');
    return { ok: true, json: async () => ({ version: fetchVersion }) };
  };
  const cache = new ClaudeCliVersionCache(fetchFn, () => now, 5000, detect);
  assert.equal(await cache.resolve(), '9.9.9', 'a failed registry lookup keeps the local floor');
  assert.equal(calls.detect, 1);
  assert.equal(calls.fetch, 1);
  assert.deepEqual(cache.current(), { version: '9.9.9', source: 'local' });
  now += 5 * 60 * 1000 - 1;
  assert.equal(await cache.resolve(), '9.9.9');
  assert.equal(calls.fetch, 1, 'a failed lookup stays cached for 5 minutes');
  now += 1;
  assert.equal(await cache.resolve(), '9.9.9');
  assert.equal(calls.fetch, 2, 'after 5 minutes the failed lookup retries');
  assert.equal(calls.detect, 1, 'the resolved floor stays presented while the cache renews');
  fail = false;
  fetchVersion = '10.0.0';
  now += 5 * 60 * 1000;
  assert.equal(await cache.resolve(), '10.0.0', 'a newer npm release wins over the local floor');
  assert.equal(calls.fetch, 3);
  assert.equal(calls.detect, 1);
  assert.deepEqual(cache.current(), { version: '10.0.0', source: 'npm' });
  now += 6 * 60 * 60 * 1000 - 1;
  assert.equal(await cache.resolve(), '10.0.0');
  assert.equal(calls.fetch, 3, 'a successful lookup stays cached for 6 hours');
  now += 1;
  fetchVersion = '11.0.0';
  assert.equal(await cache.resolve(), '11.0.0');
  assert.equal(calls.fetch, 4, 'after 6 hours the successful lookup renews');
  assert.equal(calls.detect, 1);
});

test('ClaudeCliVersionCache never falls below the bundled floor when npm and the local CLI are older', async () => {
  let fetchCalls = 0;
  const fetchFn = async () => {
    fetchCalls += 1;
    return { ok: true, json: async () => ({ version: '1.0.0' }) };
  };
  const cache = new ClaudeCliVersionCache(fetchFn, () => 0, 5000, async () => '0.1.0');
  assert.equal(await cache.resolve(), '2.1.283');
  assert.equal(fetchCalls, 1);
  assert.deepEqual(cache.current(), { version: '2.1.283', source: 'fallback' });
});
