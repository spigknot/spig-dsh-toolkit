import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { runBenchmark, createMockReadTool, validCodingPlan } from '../scripts/benchmark-antigravity-fast.mjs';

import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
const TEST_TEMP_BASE = mkdtempSync(path.join(tmpdir(), 'fast-test-'));
test.after(() => rmSync(TEST_TEMP_BASE, {recursive:true, force:true}));

test('rejects invalid budgets before any live or dry-run work', async () => {
  for (const maxRequests of [NaN, Infinity, -1, 0, 1.5]) await assert.rejects(runBenchmark({tempBase:TEST_TEMP_BASE, maxRequests}), /maxRequests/);
});

test('offline dry-run runs alternating OFF/ON pairs for short, large, middle and cleans up temp dirs', async () => {
  const result = await runBenchmark({
    live: false,
    scenarios: ['short', 'large', 'middle'],
    maxRequests: 24,
    timeoutMs: 10_000,
    tempBase: TEST_TEMP_BASE,
  });

  assert.equal(result.mode, 'dry-run');
  assert.equal(result.model, 'gemini-4-hydrogen-low');
  assert.equal(result.cases.length, 6);

  const expectedOrder = [
    ['short', false],
    ['short', true],
    ['large', true],
    ['large', false],
    ['middle', false],
    ['middle', true],
  ];

  for (let i = 0; i < expectedOrder.length; i += 1) {
    const [scenario, fast] = expectedOrder[i];
    const c = result.cases[i];
    assert.equal(c.scenario, scenario);
    assert.equal(c.fast, fast);
    assert.equal(c.correct, true);
    assert.equal(c.error, null);
    assert.ok(c.durationMs >= 0);
    assert.ok(c.firstTextMs === null || c.firstTextMs >= 0);
    assert.equal(c.reads, 3);
    assert.equal(c.shortcutReads, fast ? 3 : 0);
    assert.equal(c.requests, 2);
    assert.equal(c.timings.length, 2);
    assert.equal(c.savedBytes > 0, fast && scenario !== 'short');
    assert.ok(c.promptBytes > 0);
    assert.ok(c.rereads >= 0);
    assert.ok(c.batch >= 1);
    assert.ok(c.bytes > 0);
    assert.equal(typeof c.tokens.newInput, 'number');
    assert.equal(typeof c.tokens.cacheRead, 'number');
    assert.equal(typeof c.tokens.output, 'number');
  }

  // Ensure sanitized JSON does not leak raw RELEASE_CODE values
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('REL-'));

  // Ensure temp dirs were cleaned up
  if (existsSync(TEST_TEMP_BASE)) {
    const remaining = readdirSync(TEST_TEMP_BASE).filter(name => name.startsWith('agy-fast-bench-'));
    assert.equal(remaining.length, 0);
  }
});

test('mock read tool enforces 3-file allowlist and tracks reads, rereads, bytes', async () => {
  const ws = path.resolve(TEST_TEMP_BASE, 'mock-ws');
  const files = [
    { name: 'alpha.txt', content: 'line1\nline2\n' },
    { name: 'beta.txt', content: 'lineA\nlineB\n' },
    { name: 'gamma.txt', content: 'lineX\nlineY\n' },
  ];
  const reader = createMockReadTool(ws, files);

  const r1 = await reader.execute({ path: path.join(ws, 'alpha.txt') });
  assert.equal(r1.ok, true);
  assert.ok(r1.content.includes('line1'));

  const r2 = await reader.execute({ path: 'alpha.txt' });
  assert.equal(r2.ok, true);

  const denied = await reader.execute({ path: path.join(ws, 'secret.txt') });
  assert.equal(denied.ok, false);

  const stats = reader.stats();
  assert.equal(stats.reads, 2);
  assert.equal(stats.rereads, 1);
  assert.ok(stats.bytes > 0);
});

test('enforces global maxRequests limit', async () => {
  await assert.rejects(
    () => runBenchmark({
      live: false,
      scenarios: ['short', 'large', 'middle'],
      maxRequests: 2,
      timeoutMs: 10_000,
      tempBase: TEST_TEMP_BASE,
    }),
    /maxRequests|request limit/i,
  );
});

test('continuity compares persisted counters with all seven wire prompts and recalls the three batches', async () => {
  const run = await runBenchmark({scenarios:['continuity'],tempBase:TEST_TEMP_BASE,maxRequests:14});
  assert.equal(run.totalRequests,14);
  for (const c of run.cases) {
    assert.ok(c.correct);
    assert.equal(c.requests,7);
    assert.equal(c.reads,9);
    assert.equal(c.headers,1);
    assert.equal(c.delegatedHint,c.fast);
    assert.equal(c.metricsMatch,true);
    assert.equal(c.optimizations,c.fast?9:0);
    assert.equal(c.archives,0);
    assert.ok(c.bytes>170000);
  }
  assert.ok(run.cases[1].promptBytes < run.cases[0].promptBytes / 3);
});

test('delegated mixed task verifies three results plus the simulated build warning without giving the answer to the model', async () => {
  const run = await runBenchmark({scenarios:['integrated'],tempBase:TEST_TEMP_BASE});
  assert.equal(run.totalRequests, 8); // build → lookup → read → answer, both modes
  for (const c of run.cases) {
    assert.equal(c.correct,true);
    assert.equal(c.delegatedHint,c.fast);
    assert.equal(c.greps,3);
    assert.equal(c.reads,3);
    assert.equal(c.simulatedChecks,1);
    assert.equal(c.savedBytes > 55000,c.fast);
    assert.equal(c.archives,0);
  }
  assert.ok(run.cases[1].promptBytes < run.cases[0].promptBytes / 2);
});

test('coding scorer rejects a wrong comparison and edits to string, comment or shadowed binding', () => {
  assert.equal(validCodingPlan('diagnose','policy.js:54,<='),false);
  const plan = 'policy.js:52,queue.js:65,queue.js:67,policy.test.js:78,policy.test.js:80,policy.test.js:81,policy.test.js:82';
  assert.ok(validCodingPlan('rename',plan));
  for (const extra of ['policy.js:56','queue.js:70','policy.test.js:83']) assert.equal(validCodingPlan('rename',`${plan},${extra}`),false);
});

test('coding fixtures score a boundary fix and a cross-file rename, preserving string references', async () => {
  const run = await runBenchmark({scenarios:['diagnose','rename'], tempBase:TEST_TEMP_BASE});
  assert.equal(run.cases.length,4);
  for (const c of run.cases) {
    assert.equal(c.correct,true,c.scenario);
    assert.equal(c.reads,3);
    assert.equal(c.savedBytes > 15000,c.fast);
    assert.equal(c.simulatedChecks,0);
  }
});

test('log and repeat scenarios preserve evidence, never execute commands and account for both actual mock reads', async () => {
  const run = await runBenchmark({scenarios:['buildlog', 'repeat'], tempBase:TEST_TEMP_BASE});
  assert.equal(run.totalRequests, 10);
  for (const c of run.cases) {
    assert.equal(c.correct, true);
    assert.equal(c.savedBytes > 8000, c.fast);
    if (c.scenario === 'repeat') {
      assert.equal(c.reads, 2);
      assert.equal(c.rereads, 1);
      assert.equal(c.requests, 3);
    } else {
      assert.equal(c.simulatedChecks, 1);
      assert.equal(c.reads, 0);
    }
  }
});

test('offline dry-run supports optional investigation scenario with grep+read OFF and search_context ON', async () => {
  const result = await runBenchmark({
    live: false,
    scenarios: ['investigation'],
    maxRequests: 12,
    timeoutMs: 10_000,
    tempBase: TEST_TEMP_BASE,
  });

  assert.equal(result.cases.length, 2);
  const [offCase, onCase] = result.cases;
  assert.equal(offCase.scenario, 'investigation');
  assert.equal(offCase.fast, false);
  assert.equal(offCase.correct, true);
  assert.equal(offCase.error, null);
  assert.ok(offCase.greps >= 1);
  assert.equal(offCase.reads, 3);
  assert.equal(offCase.shortcutContextReads, 0);
  assert.equal(offCase.requests, 3);

  assert.equal(onCase.scenario, 'investigation');
  assert.equal(onCase.fast, true);
  assert.equal(onCase.correct, true);
  assert.equal(onCase.error, null);
  assert.equal(onCase.greps, 0);
  assert.equal(onCase.reads, 3);
  assert.equal(onCase.shortcutContextReads, 3);
  assert.equal(onCase.requests, 2);
});
