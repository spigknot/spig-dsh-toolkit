import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../components/thinking-provider/lib/entries/migration.js';

function setAtPath(obj, path, value) {
  let cur = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    if (typeof cur[key] !== 'object' || cur[key] === null) cur[key] = {};
    cur = cur[key];
  }
  cur[path[path.length - 1]] = value;
}

function createHarness(home, initialOwn = {}) {
  const sections = {
    'thinking-effort': { ns: 'thinking-effort', user: structuredClone(initialOwn), value: structuredClone(initialOwn) },
    'llm-pi-ai': { ns: 'llm-pi-ai', user: {}, value: {} },
  };
  const listeners = new Map();
  const cleanups = [];
  const mutations = [];
  const settings = {
    describe() {
      return Object.values(sections);
    },
    async mutate(ns, ops) {
      mutations.push({ ns, ops: structuredClone(ops) });
      const section = sections[ns];
      for (const op of ops) {
        if (op.op === 'set') setAtPath(section.user, op.path, structuredClone(op.value));
      }
      section.value = structuredClone(section.user);
    },
  };
  const ctx = {
    settings,
    profileContext: { home },
    get: (name) => (name === 'profileContext' ? { home } : undefined),
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    timeout(fn, ms) {
      const id = setTimeout(fn, ms);
      cleanups.push(() => clearTimeout(id));
      return () => clearTimeout(id);
    },
  };
  return {
    ctx,
    sections,
    mutations,
    async emitUpdate(ns = 'thinking-effort') {
      const fns = [...(listeners.get('settings/document-updated') ?? [])];
      await Promise.all(fns.map((fn) => fn(ns)));
    },
    dispose() {
      while (cleanups.length) cleanups.pop()();
    },
  };
}

/**
 * Wait until `predicate` holds, or fail the test.
 *
 * The migration runs an async pass that reads documents from disk, so a fixed
 * sleep raced the work under load: 40 ms was enough on an idle machine and too
 * short when the suite ran in parallel, which made this file fail
 * intermittently. Polling the observable state is deterministic — the test
 * proceeds the moment the pass lands, however long that takes.
 */
async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('accepting offer A after source changed to B saves nothing from B, preserves backup, and arms new offer B', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'spig-mig-offer-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const docPath = join(home, 'settings.yaml');
  await writeFile(docPath, 'dsh-thinking-effort:\n  subagentEffort: low\n', 'utf8');

  const existingBackup = { kind: 'existing-backup', marker: 'keep-me' };
  const h = createHarness(home, { autoBackup: existingBackup });
  t.after(() => h.dispose());

  apply(h.ctx);
  await waitFor(() => h.sections['thinking-effort'].user.legacyMigration?.pending === true, 'offer A to be armed');

  const offerA = h.sections['thinking-effort'].user.legacyMigration;
  assert.equal(offerA?.pending, true, 'offer A should be armed');
  assert.equal(offerA.candidates.length, 1);
  assert.equal(offerA.candidates[0].value, 'low');
  const sigA = offerA.signature;

  // Source changes to B before the user accepts A.
  await writeFile(docPath, 'dsh-thinking-effort:\n  subagentEffort: high\n', 'utf8');

  // User accepts A (decision = migrate while signature is still sigA).
  h.sections['thinking-effort'].user.legacyMigration.decision = 'migrate';
  await h.emitUpdate('thinking-effort');
  await waitFor(
    () => h.sections['thinking-effort'].user.legacyMigration?.signature !== sigA,
    'offer B to replace offer A',
  );

  const own = h.sections['thinking-effort'].user;
  assert.equal(own.subagentEffort, undefined, 'nothing from B must be saved when A was accepted');
  assert.deepEqual(own.autoBackup, existingBackup, 'existing backup must be preserved untouched');
  assert.equal(own.legacyMigration.pending, true, 'new offer B must be presented');
  assert.notEqual(own.legacyMigration.signature, sigA, 'new offer must carry B signature');
  assert.equal(own.legacyMigration.candidates[0].value, 'high');
  assert.equal(own.legacyMigration.decision, '');
});

test('accepting offer A without source changes applies A once', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'spig-mig-apply-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const docPath = join(home, 'settings.yaml');
  await writeFile(docPath, 'dsh-thinking-effort:\n  subagentEffort: low\n', 'utf8');

  const h = createHarness(home, {});
  t.after(() => h.dispose());

  apply(h.ctx);
  await waitFor(() => h.sections['thinking-effort'].user.legacyMigration?.pending === true, 'offer A to be armed');

  const offerA = h.sections['thinking-effort'].user.legacyMigration;
  assert.equal(offerA?.pending, true);
  const mutationsBefore = h.mutations.length;

  h.sections['thinking-effort'].user.legacyMigration.decision = 'migrate';
  await h.emitUpdate('thinking-effort');
  await waitFor(
    () => h.sections['thinking-effort'].user.legacyMigration?.lastResult === 'applied',
    'offer A to be applied',
  );

  const own = h.sections['thinking-effort'].user;
  assert.equal(own.subagentEffort, 'low', 'offer A should be applied');
  assert.equal(own.legacyMigration.pending, false);
  assert.equal(own.legacyMigration.lastResult, 'applied');
  const applyBatches = h.mutations.slice(mutationsBefore).filter((m) => m.ops.some((op) => op.path[0] === 'subagentEffort'));
  assert.equal(applyBatches.length, 1, 'applied exactly once');
});
