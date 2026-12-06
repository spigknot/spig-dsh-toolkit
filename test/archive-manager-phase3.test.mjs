import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import test from 'node:test';
import { rewriteSessionArtifactCwd, moveSessionToWorkspace } from '../src/components/archive-manager/session-move.js';
import { installSessionLifecycle } from '../src/components/archive-manager/session-lifecycle.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'spig-am-p3-'));
}

test('rewriteSessionArtifactCwd updates only header cwd in jsonl and multi-frame zstd', () => {
  const jsonlIn = Buffer.from(`${JSON.stringify({ id: 's1', cwd: '/old', version: 1 })}\n{"seq":1,"type":"user/message"}\n`, 'utf8');
  const jsonlOut = rewriteSessionArtifactCwd(jsonlIn, '/new', false).toString('utf8');
  const lines = jsonlOut.trim().split('\n');
  assert.equal(JSON.parse(lines[0]).cwd, '/new');
  assert.equal(lines[1], '{"seq":1,"type":"user/message"}');

  if (typeof zlib.zstdCompressSync === 'function') {
    const frame0 = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ id: 's1', cwd: '/old', version: 1 })}\n`, 'utf8'));
    const frame1 = zlib.zstdCompressSync(Buffer.from('{"seq":1,"type":"user/message"}\n', 'utf8'));
    const combined = Buffer.concat([frame0, frame1]);
    const rewritten = rewriteSessionArtifactCwd(combined, '/new', true);
    // Second frame bytes must remain byte-for-byte identical at the tail.
    assert.ok(rewritten.subarray(rewritten.length - frame1.length).equals(frame1));
    const f0Text = zlib.zstdDecompressSync(rewritten.subarray(0, rewritten.length - frame1.length)).toString('utf8').trim();
    const f1Text = zlib.zstdDecompressSync(rewritten.subarray(rewritten.length - frame1.length)).toString('utf8').trim();
    assert.equal(JSON.parse(f0Text).cwd, '/new');
    assert.equal(f1Text, '{"seq":1,"type":"user/message"}');
  }
});

test('moveSessionToWorkspace migrates artifact, updates workspace accounting, and rolls back on failure', async () => {
  const dir = makeTempDir();
  try {
    const root = join(dir, 'sessions');
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const locate = ({ id, cwd }) => ({
      kind: 'jsonl',
      path: join(root, cwd === cwdA ? 'proj-a' : 'proj-b', id, 'session.jsonl'),
    });
    const srcPath = locate({ id: 's1', cwd: cwdA }).path;
    mkdirSync(join(srcPath, '..'), { recursive: true });
    writeFileSync(srcPath, `${JSON.stringify({ id: 's1', cwd: cwdA, version: 1 })}\n{"seq":1}\n`, 'utf8');

    const wsA = {
      id: 'wA', title: 'A', path: cwdA, sessionIds: ['s1'],
      async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
      async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
    };
    const wsB = {
      id: 'wB', title: 'B', path: cwdB, sessionIds: [],
      async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
      async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
    };
    const ctx = {
      workspaceRegistry: {
        list: () => [wsA, wsB],
        headers: new Map([['s1', { id: 's1', cwd: cwdA, version: 1 }]]),
        sessionPaths: new Map([['s1', cwdA]]),
        invalidSessionPaths: new Set(),
        async readSessionHeader(id) { return this.headers.get(id); },
      },
      sessionPersistence: { root, locate },
    };

    const res = await moveSessionToWorkspace(ctx, 's1', 'wB');
    assert.equal(res.moved, true);
    assert.equal(res.alreadyCwd, false);
    assert.deepEqual(wsA.sessionIds, []);
    assert.deepEqual(wsB.sessionIds, ['s1']);
    const dstPath = locate({ id: 's1', cwd: cwdB }).path;
    assert.equal(existsSync(srcPath), false);
    assert.equal(existsSync(dstPath), true);
    assert.equal(JSON.parse(readFileSync(dstPath, 'utf8').split('\n')[0]).cwd, cwdB);

    // Rollback check: if target attach fails, artifact and accounting stay in wsB.
    const brokenWsA = {
      ...wsA,
      async attachSession() { throw new Error('disk full'); },
    };
    ctx.workspaceRegistry.list = () => [brokenWsA, wsB];
    await assert.rejects(() => moveSessionToWorkspace(ctx, 's1', 'wA'), /disk full/);
    assert.equal(existsSync(dstPath), true, 'rollback must restore original artifact');
    assert.deepEqual(wsB.sessionIds, ['s1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('moveSessionToWorkspace rejects running, subagent, and side sessions', async () => {
  const wsB = { id: 'wB', title: 'B', path: '/b', sessionIds: [], async attachSession() {}, async detachSession() {} };
  await assert.rejects(() => moveSessionToWorkspace({
    workspaceRegistry: { list: () => [wsB], async readSessionHeader() { return { id: 's1', cwd: '/a', origin: 'subagent' }; } },
  }, 's1', 'wB'), /Subagent/);

  await assert.rejects(() => moveSessionToWorkspace({
    workspaceRegistry: { list: () => [wsB], async readSessionHeader() { return { id: 's2', cwd: '/a', origin: 'side' }; } },
  }, 's2', 'wB'), /Side/);

  await assert.rejects(() => moveSessionToWorkspace({
    workspaceRegistry: { list: () => [wsB], async readSessionHeader() { return { id: 's3', cwd: '/a' }; } },
    sessions: { get: () => ({ running: true }) },
  }, 's3', 'wB'), /running/);
});

test('installSessionLifecycle releases idle resident agent during move and restores patches on dispose', async () => {
  const dir = makeTempDir();
  try {
    const root = join(dir, 'sessions');
    const cwdA = join(dir, 'a');
    const cwdB = join(dir, 'b');
    const locate = ({ id, cwd }) => ({ kind: 'jsonl', path: join(root, cwd === cwdA ? 'a' : 'b', id, 'session.jsonl') });
    const srcPath = locate({ id: 's1', cwd: cwdA }).path;
    mkdirSync(join(srcPath, '..'), { recursive: true });
    writeFileSync(srcPath, `${JSON.stringify({ id: 's1', cwd: cwdA, version: 1 })}\n`, 'utf8');

    const activeAgents = new Map();
    let disposed = false;
    let setWdTo = null;
    const originalCreate = async ({ sessionId }) => {
      const agent = { id: sessionId, busy: false, status: 'idle', send: () => 'ok' };
      activeAgents.set(sessionId, agent);
      return { agent, async dispose() { disposed = true; activeAgents.delete(sessionId); } };
    };
    const agents = { create: originalCreate, get: (id) => activeAgents.get(id) };
    const owner = { get: (k) => (k === 'agents' ? agents : undefined), on: () => () => {} };
    const uninstall = installSessionLifecycle(owner);
    await agents.create({ sessionId: 's1' });

    const wsA = { id: 'wA', title: 'A', path: cwdA, sessionIds: ['s1'], async attachSession() {}, async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); } };
    const wsB = { id: 'wB', title: 'B', path: cwdB, sessionIds: [], async attachSession(id) { this.sessionIds.push(id); }, async detachSession() {} };

    const res = await moveSessionToWorkspace({
      workspaceRegistry: { list: () => [wsA, wsB], headers: new Map([['s1', { id: 's1', cwd: cwdA, version: 1 }]]), sessionPaths: new Map(), invalidSessionPaths: new Set(), async readSessionHeader(id) { return this.headers.get(id); } },
      sessionPersistence: { root, locate },
      agents,
      sessionController: { async resolveAgent(id) { const h = await agents.create({ sessionId: id }); return { agent: h.agent }; } },
      workingDirectory: { async set(_agent, p) { setWdTo = p; } },
    }, 's1', 'wB');

    assert.equal(res.moved, true);
    assert.equal(disposed, true);
    assert.equal(setWdTo, cwdB);
    uninstall();
    assert.equal(agents.create, originalCreate, 'uninstall must restore original agents.create');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
