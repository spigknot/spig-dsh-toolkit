// T5 (doc-mestre §5.2, UNIVERSAL-LAB "sem silenciar proteção persistida
// do cofre; na dúvida, recusar mutações"): Mobile deletion must refuse a
// session protected in the Archive Safe — with or without Archive mounted,
// without cross-component imports, read-only, fail-closed on inconclusive
// evidence. Also verifies multi-key session-lock acquisition (no deadlock
// in the reentrant patterns used by the Toolkit).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  readSafeProtection,
} from '../src/core/agent-safe-protection.js';
import {
  withSessionOperation,
  withSessionOperations,
} from '../src/core/agent-handle-capture.js';
import {
  deleteSession,
  encodeSegment,
  installSessionDeletionLifecycle,
  projectKey,
} from '../src/components/mobile/delete-session.js';
import { createPhysicalDeleter } from '../src/components/archive-manager/physical-delete.js';

const tick = () => new Promise((r) => setImmediate(r));

function safeEntry(sessionId, state = 'safe') {
  return {
    entryId: `entry-${sessionId}`,
    sessionId,
    state,
    revision: 1,
    workspaceId: 'ws-1',
    title: 'Synthetic',
    trashedAt: 1,
  };
}

function writeSafeFile(filePath, entries, { version = 2, raw = undefined } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload = raw ?? `${JSON.stringify({ version, entries }, null, 2)}\n`;
  writeFileSync(filePath, payload, 'utf8');
  return filePath;
}

function coldHarness(t) {
  const root = mkdtempSync(join(tmpdir(), 'spig-safe-del-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = '/tmp/project-safe';
  const id = 'sess-1';
  const sessDir = join(root, projectKey(cwd), encodeSegment(id));
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(join(sessDir, 'session.jsonl'), '{"type":"header"}\n', 'utf8');
  const deps = {
    persistence: {
      config: { root },
      list: async () => [{ header: { id, cwd } }],
    },
    workspaceRegistry: { list: () => [] },
  };
  return { root, cwd, id, sessDir, logFile: join(sessDir, 'session.jsonl'), deps };
}

function assertIntact(h) {
  assert.equal(existsSync(h.logFile), true, 'session log must remain in place');
  assert.equal(existsSync(join(h.root, '.sessions-trash')), false, 'no trash may be created');
}

test('Mobile delete is blocked by a Safe entry at the explicit safePath (Archive never installed)', async (t) => {
  const h = coldHarness(t);
  const safePath = writeSafeFile(join(h.root, 'archive-safe.json'), [safeEntry(h.id)]);
  const result = await deleteSession({ ...h.deps, safePath }, h.id);
  assert.equal(result.status, 409, JSON.stringify(result));
  assert.equal(result.error.code, 'session-protected');
  assertIntact(h);
});

for (const corrupt of [false, true]) test(`Mobile checks plural safePaths before moving logs (corrupt=${corrupt})`, async t => {
  const h = coldHarness(t);
  const file = writeSafeFile(join(h.root, 'secondary-safe.json'), [safeEntry(h.id)], corrupt ? { raw: '{broken' } : {});
  const result = await deleteSession({ ...h.deps, safePaths: [join(h.root, 'absent.json'), file] }, h.id);
  assert.equal(result.status, corrupt ? 503 : 409);
  assert.equal(result.error.code, corrupt ? 'protection-unknown' : 'session-protected');
  assertIntact(h);
});

test('Mobile delete fails closed when the Safe file is corrupt', async (t) => {
  const h = coldHarness(t);
  const safePath = writeSafeFile(join(h.root, 'archive-safe.json'), [], { raw: '{not json' });
  const result = await deleteSession({ ...h.deps, safePath }, h.id);
  assert.equal(result.status, 503, JSON.stringify(result));
  assert.equal(result.error.code, 'protection-unknown');
  assertIntact(h);
});

test('Mobile delete proceeds when the Safe file has no entry for the session', async (t) => {
  const h = coldHarness(t);
  const safePath = writeSafeFile(join(h.root, 'archive-safe.json'), [safeEntry('someone-else')]);
  const result = await deleteSession({ ...h.deps, safePath }, h.id);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(existsSync(join(h.root, '.sessions-trash')), true);
});

test('Mobile delete proceeds when no Safe file exists at all', async (t) => {
  const h = coldHarness(t);
  const result = await deleteSession({ ...h.deps, safePath: join(h.root, 'absent-safe.json') }, h.id);
  assert.equal(result.status, 200, JSON.stringify(result));
});

test('protection is found via dshHomePath derivation (canonical plugins/spig-dsh-toolkit layout)', async (t) => {
  const h = coldHarness(t);
  const dshHomePath = join(h.root, 'dsh-home');
  writeSafeFile(join(dshHomePath, 'plugins', 'spig-dsh-toolkit', 'archive-safe.json'), [safeEntry(h.id)]);
  const result = await deleteSession({ ...h.deps, dshHomePath }, h.id);
  assert.equal(result.status, 409, JSON.stringify(result));
  assert.equal(result.error.code, 'session-protected');
  assertIntact(h);
});

test('persistence root alone does not infer a Safe location (no foreign-root derivation)', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'spig-safe-root-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'sessions');
  const cwd = '/tmp/project-root';
  const id = 'sess-root';
  const sessDir = join(root, projectKey(cwd), encodeSegment(id));
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(join(sessDir, 'session.jsonl'), '{"type":"header"}\n', 'utf8');
  // Even with a Safe file at the sibling-of-sessions location, no explicit
  // source means no inference: the delete proceeds. Production coverage
  // comes from the authoritative dshHomePath/safePath injection.
  writeSafeFile(join(base, 'plugins', 'spig-dsh-toolkit', 'archive-safe.json'), [safeEntry(id)]);

  const result = await deleteSession({
    persistence: { config: { root }, list: async () => [{ header: { id, cwd } }] },
    workspaceRegistry: { list: () => [] },
  }, id);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(existsSync(join(root, '.sessions-trash')), true);
});

test('explicit safePath is the single origin: dshHomePath evidence is not consulted', async (t) => {
  const h = coldHarness(t);
  const safePath = writeSafeFile(join(h.root, 'explicit-safe.json'), [safeEntry('someone-else')]);
  const dshHomePath = join(h.root, 'dsh-home');
  writeSafeFile(join(dshHomePath, 'plugins', 'spig-dsh-toolkit', 'archive-safe.json'), [safeEntry(h.id)]);
  const result = await deleteSession({ ...h.deps, safePath, dshHomePath }, h.id);
  assert.equal(result.status, 200, JSON.stringify(result));
});

test('protection is found via a dshHomePath resolver function (real dsh-home-paths shape)', async (t) => {
  const h = coldHarness(t);
  const home = join(h.root, 'fn-home');
  const dshHomePath = (...parts) => join(home, ...parts);
  writeSafeFile(join(home, 'plugins', 'spig-dsh-toolkit', 'archive-safe.json'), [safeEntry(h.id)]);
  const result = await deleteSession({ ...h.deps, dshHomePath }, h.id);
  assert.equal(result.status, 409, JSON.stringify(result));
  assert.equal(result.error.code, 'session-protected');
  assertIntact(h);
});

test('protected live agent is refused before any teardown (no cancel/dispose)', async (t) => {
  const h = coldHarness(t);
  const live = new Map();
  const events = [];
  class FakeAgents {
    async create(opts) {
      const session = { id: opts.sessionId };
      const agent = {
        session,
        cancel(cause) { events.push(['cancel', cause.kind]); },
        async whenIdle() { events.push(['whenIdle']); },
      };
      live.set(opts.sessionId, agent);
      return {
        agent,
        async dispose() { events.push(['dispose']); live.delete(opts.sessionId); },
      };
    }
    async resume(opts) { return this.create({ sessionId: opts.resumeSessionId }); }
    get(id) { return live.get(id); }
  }
  const agents = new FakeAgents();
  const release = installSessionDeletionLifecycle(agents);
  t.after(() => release());
  await agents.create({ sessionId: h.id });
  const agent = live.get(h.id);

  const safePath = writeSafeFile(join(h.root, 'archive-safe.json'), [safeEntry(h.id)]);
  const result = await deleteSession({
    persistence: h.deps.persistence,
    sessions: { get: (sid) => live.get(sid)?.session ?? agent.session, flush: async () => true },
    agents,
    workspaceRegistry: { list: () => [] },
    safePath,
  }, h.id);
  assert.equal(result.status, 409, JSON.stringify(result));
  assert.equal(result.error.code, 'session-protected');
  assert.deepEqual(events, [], 'no lifecycle teardown may happen for a protected session');
});

test('a throwing protection predicate fails closed', async (t) => {
  const h = coldHarness(t);
  const result = await deleteSession({
    ...h.deps,
    isSessionProtected() { throw new Error('store exploded'); },
  }, h.id);
  assert.equal(result.status, 503, JSON.stringify(result));
  assert.equal(result.error.code, 'protection-unknown');
  assertIntact(h);
});

test('reader mirrors TrashStore semantics: any valid entry hides; partial/newer/corrupt is unknown', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spig-safe-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'archive-safe.json');

  assert.deepEqual(
    await readSafeProtection('s1', {}),
    { status: 'clean', reason: 'no-source' },
    'no configured source consults no ambient home/profile',
  );
  assert.equal((await readSafeProtection('s1', { safePaths: [path] })).status, 'clean', 'missing file is clean (ENOENT)');

  writeSafeFile(path, [safeEntry('s1')]);
  assert.equal((await readSafeProtection('s1', { safePaths: [path] })).status, 'protected');
  assert.equal((await readSafeProtection('other', { safePaths: [path] })).status, 'clean');

  writeSafeFile(path, [safeEntry('s1', 'trash')]);
  assert.equal((await readSafeProtection('s1', { safePaths: [path] })).status, 'protected',
    'hiddenIds semantics: any valid entry for the id protects');

  writeSafeFile(path, [safeEntry('s1')], { version: 1 });
  assert.equal((await readSafeProtection('s1', { safePaths: [path] })).status, 'protected', 'format 1 still readable');

  writeSafeFile(path, [{ sessionId: 's1' }]);
  assert.equal((await readSafeProtection('s1', { safePaths: [path] })).status, 'unknown', 'partial/invalid entries fail closed');

  writeSafeFile(path, [safeEntry('s1')], { version: 99 });
  assert.equal((await readSafeProtection('s1', { safePaths: [path] })).status, 'unknown', 'newer format fails closed');

  writeSafeFile(path, [], { raw: '﻿{"version":2,"entries":[]}' });
  assert.equal((await readSafeProtection('s1', { safePaths: [path] })).status, 'clean', 'BOM tolerated like TrashStore.parse');

  const dirAsFile = join(dir, 'a-directory');
  mkdirSync(dirAsFile, { recursive: true });
  assert.equal((await readSafeProtection('s1', { safePaths: [dirAsFile] })).status, 'unknown', 'unreadable (EISDIR) fails closed');
});

// --- dshHomePath provided but invalid: never fallback, always unknown ---

test('dshHomePath throwing never falls back to trashPath or no-source', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spig-safe-dshthrow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trashPath = join(dir, 'custom', 'archive-trash.json');
  writeSafeFile(join(dir, 'custom', 'archive-safe.json'), []);
  const throwing = () => { throw new Error('dsh-home exploded'); };
  const verdict = await readSafeProtection('s1', { dshHomePath: throwing, trashPath });
  assert.equal(verdict.status, 'unknown', JSON.stringify(verdict));
  assert.match(verdict.reason, /dshHomePath/);
});

test('dshHomePath returning invalid never falls back to trashPath', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spig-safe-dshinvalid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trashPath = join(dir, 'custom', 'archive-trash.json');
  writeSafeFile(join(dir, 'custom', 'archive-safe.json'), []);
  for (const bad of [undefined, null, 123, '', '   ']) {
    const verdict = await readSafeProtection('s1', {
      dshHomePath: () => bad,
      trashPath,
    });
    assert.equal(verdict.status, 'unknown', `bad return ${String(bad)} must be unknown`);
  }
});

test('dshHomePath invalid with no other source is unknown, not no-source', async (t) => {
  const throwing = () => { throw new Error('boom'); };
  assert.equal((await readSafeProtection('s1', { dshHomePath: throwing })).status, 'unknown');
  assert.equal((await readSafeProtection('s1', { dshHomePath: () => undefined })).status, 'unknown');
  assert.equal((await readSafeProtection('s1', { dshHomePath: '' })).status, 'unknown');
  assert.equal((await readSafeProtection('s1', { dshHomePath: 123 })).status, 'unknown');
});

test('throwing dshHomePath does not consult the ambient home (no implicit fallback)', async (t) => {
  const ambient = mkdtempSync(join(tmpdir(), 'spig-safe-ambient-'));
  t.after(() => rmSync(ambient, { recursive: true, force: true }));
  writeSafeFile(join(ambient, 'plugins', 'spig-dsh-toolkit', 'archive-safe.json'), [safeEntry('s1')]);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = ambient;
  try {
    const verdict = await readSafeProtection('s1', {
      dshHomePath: () => { throw new Error('resolver exploded'); },
    });
    assert.equal(verdict.status, 'unknown', JSON.stringify(verdict));
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test('explicit absence of every source stays clean/no-source', async () => {
  assert.deepEqual(await readSafeProtection('s1', {}), { status: 'clean', reason: 'no-source' });
  assert.deepEqual(await readSafeProtection('s1', { trashPath: undefined }), { status: 'clean', reason: 'no-source' });
});

// --- Multi-key acquisition / deadlock verification ---

async function completesWithin(promise, label, ms = 2000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`possible deadlock: ${label}`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

test('multi-key: opposite declaration orders serialize without deadlock', async () => {
  const order = [];
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  const first = withSessionOperations(['sess-b', 'sess-a'], async () => {
    order.push('first:start');
    await gate;
    order.push('first:end');
  });
  const second = withSessionOperations(['sess-a', 'sess-b'], async () => {
    order.push('second:start');
    order.push('second:end');
  });
  await tick();
  assert.deepEqual(order, ['first:start'], 'second multi-key operation must wait for the full sorted set');
  openGate();
  await completesWithin(Promise.all([first, second]), 'opposite-order multi-key');
  assert.deepEqual(order, ['first:start', 'first:end', 'second:start', 'second:end']);
});

test('multi-key: acquiring an earlier key inside a later holder is refused, not deadlocked', async () => {
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  const order = [];
  // Another operation holds the alphabetically-earlier key first.
  const holderA = withSessionOperation('sess-a', async () => {
    order.push('a:start');
    await gate;
    order.push('a:end');
  });
  await tick();
  // Root-first pattern: hold 'sess-b', then try to nest the sorted set
  // containing the earlier 'sess-a'. Two such operations with overlapping
  // sets could deadlock each other, so the guard refuses immediately.
  let rejection;
  const nested = withSessionOperation('sess-b', () => withSessionOperations(['sess-a', 'sess-b'], async () => {
    order.push('nested:start');
  }));
  const nestedOutcome = nested.then(
    () => ({ ok: true }),
    (error) => { rejection = error; return { ok: false }; },
  );
  await tick();
  await tick();
  const refusedBeforeGate = rejection !== undefined;
  openGate();
  await completesWithin(Promise.all([holderA, nestedOutcome]), 'lock-order refusal');
  assert.equal(refusedBeforeGate, true, 'out-of-order nested acquisition must refuse immediately');
  assert.match(String(rejection?.message), /lock order/);
  assert.deepEqual(order, ['a:start', 'a:end'], 'the other holder is unaffected and completes');
});

test('multi-key: ordered closure acquired once from empty serializes overlapping sets', async () => {
  const order = [];
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  const opAB = withSessionOperations(['sess-b', 'sess-a'], async () => {
    order.push('ab:start');
    await gate;
    order.push('ab:end');
  });
  await tick();
  const opA = withSessionOperation('sess-a', async () => { order.push('a:start'); order.push('a:end'); });
  const opB = withSessionOperations(['sess-b'], async () => { order.push('b:start'); order.push('b:end'); });
  await tick();
  await tick();
  assert.deepEqual(order, ['ab:start'], 'single-key operations wait for the sorted closure holder');
  openGate();
  await completesWithin(Promise.all([opAB, opA, opB]), 'closure-once overlapping sets');
  assert.ok(order.indexOf('ab:end') < order.indexOf('a:start'));
  assert.ok(order.indexOf('ab:end') < order.indexOf('b:start'));
});

test('multi-key: a throwing operation releases every key for queued operations', async () => {
  const failing = withSessionOperations(['sess-x', 'sess-y'], async () => { throw new Error('boom'); });
  const queued = withSessionOperation('sess-y', async () => 'after');
  await assert.rejects(failing, /boom/);
  assert.equal(await completesWithin(queued, 'queued after throw'), 'after');
});

test('multi-key: disjoint key sets overlap (no false serialization)', async () => {
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  const blocked = withSessionOperations(['k1'], async () => { await gate; return 'blocked'; });
  const free = await completesWithin(withSessionOperations(['k2'], async () => 'free'), 'disjoint multi-key');
  assert.equal(free, 'free');
  openGate();
  assert.equal(await blocked, 'blocked');
});

test('physical delete acquires its ordered closure once (child id sorts before parent)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'spig-safe-physclosure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parentFile = join(root, 'p-parent.jsonl');
  const childFile = join(root, 'a-child.jsonl');
  writeFileSync(parentFile, '{"id":"p-parent"}\n', 'utf8');
  writeFileSync(childFile, '{"id":"a-child"}\n', 'utf8');
  const headers = [
    { id: 'p-parent', cwd: root, version: 1 },
    { id: 'a-child', cwd: root, version: 1, origin: 'subagent', parentSession: 'p-parent' },
  ];
  const ws = {
    id: 'w1', sessionIds: ['p-parent', 'a-child'],
    async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
  };
  const deleter = createPhysicalDeleter({
    workspaceRegistry: {
      list: () => [ws],
      headers: new Map(headers.map((h) => [h.id, h])),
    },
    sessionPersistence: {
      async list() { return headers; },
      locate: (header) => ({ kind: 'other', path: join(root, `${header.id}.jsonl`) }),
      stat: async () => undefined,
    },
    sessionsService: { get: () => undefined, list: () => [] },
  });
  const result = await completesWithin(deleter.deleteSession('p-parent'), 'physical closure-once');
  assert.equal(result.deleted, true);
  assert.equal(existsSync(parentFile), false, 'parent artifact removed');
  assert.equal(existsSync(childFile), false, 'child artifact removed by cascade');
  assert.deepEqual(ws.sessionIds, []);
});
