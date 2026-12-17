// dispose() exactly once per AgentHandle — including failure, expiry
// (timeout) and dispose-that-does-not-remove — with retry refused before
// any re-cancel. Also verifies identity equality through a real Cordis
// service proxy plus fresh agent/session proxies per access.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import * as captureCore from '../src/core/agent-handle-capture.js';
import {
  deleteSession,
  encodeSegment,
  installSessionDeletionLifecycle,
  projectKey,
} from '../src/components/mobile/delete-session.js';
import { installSessionLifecycle } from '../src/components/archive-manager/session-lifecycle.js';
import { moveSessionToWorkspace } from '../src/components/archive-manager/session-move.js';

const {
  acquireAgentHandleCapture,
  capturedHandleForSession,
} = captureCore;

function assertDisposeOnceApi() {
  assert.equal(typeof captureCore.disposeCapturedHandleOnce, 'function', 'core must export disposeCapturedHandleOnce');
  assert.equal(typeof captureCore.hasDisposeBeenAttempted, 'function', 'core must export hasDisposeBeenAttempted');
}

function plainLiveAgents({ disposeBehavior = 'ok' } = {}) {
  const liveAgents = new Map();
  const liveSessions = new Map();
  const counters = { cancel: 0, dispose: 0, flush: 0 };
  const agents = {
    async create(opts) {
      const id = opts.sessionId;
      const session = { id };
      const agent = {
        id,
        session,
        cancel() { counters.cancel += 1; },
        async whenIdle() {},
      };
      liveAgents.set(id, agent);
      liveSessions.set(id, session);
      return {
        agent,
        async dispose() {
          counters.dispose += 1;
          if (disposeBehavior === 'throw') throw new Error('dispose exploded');
          if (disposeBehavior === 'hang') return new Promise(() => {});
          if (disposeBehavior === 'keep') return; // resolves but removes nothing
          liveAgents.delete(id);
          liveSessions.delete(id);
        },
      };
    },
    async resume(opts) { return this.create({ sessionId: opts.resumeSessionId }); },
    get(id) { return liveAgents.get(id); },
  };
  return { agents, liveAgents, liveSessions, counters };
}

function coldDeps(t, { disposeBehavior = 'ok' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'spig-dispose-once-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = '/tmp/project-dispose';
  const id = 'sess-dispose';
  const sessDir = join(root, projectKey(cwd), encodeSegment(id));
  mkdirSync(sessDir, { recursive: true });
  const logFile = join(sessDir, 'session.jsonl');
  writeFileSync(logFile, '{"type":"header"}\n', 'utf8');
  const live = plainLiveAgents({ disposeBehavior });
  const deps = {
    persistence: {
      config: { root },
      list: async () => (existsSync(logFile) ? [{ header: { id, cwd } }] : []),
    },
    sessions: {
      get: (sid) => live.liveSessions.get(sid),
      flush: async () => { live.counters.flush += 1; return true; },
    },
    agents: live.agents,
    workspaceRegistry: { list: () => [] },
    idleTimeoutMs: 50,
  };
  return { root, cwd, id, logFile, deps, ...live };
}

test('core: disposeCapturedHandleOnce calls dispose exactly once, even when it rejects', async () => {
  assertDisposeOnceApi();
  let calls = 0;
  const live = new Map();
  const agents = {
    async create({ sessionId }) {
      const agent = { id: sessionId, session: { id: sessionId } };
      live.set(sessionId, agent);
      return {
        agent,
        async dispose() { calls += 1; throw new Error('dispose exploded'); },
      };
    },
    async resume() { throw new Error('unused'); },
    get: (id) => live.get(id),
  };
  const release = acquireAgentHandleCapture(agents);
  try {
    const handle = await agents.create({ sessionId: 's1' });
    const entry = capturedHandleForSession(agents, 's1');
    assert.equal(entry?.handle, handle);
    assert.equal(captureCore.hasDisposeBeenAttempted(entry), false);
    await assert.rejects(() => captureCore.disposeCapturedHandleOnce(entry), /dispose exploded/);
    assert.equal(calls, 1);
    assert.equal(captureCore.hasDisposeBeenAttempted(entry), true);
    assert.equal(entry.disposeAttempted, true);
    await assert.rejects(() => captureCore.disposeCapturedHandleOnce(entry), /already attempted/);
    assert.equal(calls, 1, 'a failed dispose still consumes the single allowed call');
    await assert.rejects(() => captureCore.disposeCapturedHandleOnce(handle), /already attempted/);
    assert.equal(calls, 1, 'passing the raw handle is also refused a second time');
  } finally {
    release.release();
  }
});

for (const disposeBehavior of ['throw', 'keep', 'hang']) {
  test(`Mobile: failed/uncertain dispose (${disposeBehavior}) refuses retry before re-cancel`, async (t) => {
    const h = coldDeps(t, { disposeBehavior });
    const release = installSessionDeletionLifecycle(h.agents);
    t.after(() => release());
    await h.agents.create({ sessionId: h.id });

    const first = await deleteSession(h.deps, h.id);
    assert.equal(first.status, 409, JSON.stringify(first));
    assert.equal(h.counters.cancel, 1);
    assert.equal(h.counters.dispose, 1);
    assert.equal(existsSync(h.logFile), true, 'logs retained after uncertain disposal');
    assert.equal(existsSync(join(h.root, '.sessions-trash')), false);

    const retry = await deleteSession(h.deps, h.id);
    assert.equal(retry.status, 409, JSON.stringify(retry));
    assert.equal(h.counters.cancel, 1, 'retry must refuse before cancelling again');
    assert.equal(h.counters.dispose, 1, 'retry must not call dispose a second time on the same handle');
    assert.equal(existsSync(h.logFile), true);
  });
}

test('Mobile: successful dispose deletes normally (dispose exactly once)', async (t) => {
  const h = coldDeps(t, { disposeBehavior: 'ok' });
  const release = installSessionDeletionLifecycle(h.agents);
  t.after(() => release());
  await h.agents.create({ sessionId: h.id });
  const result = await deleteSession(h.deps, h.id);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(h.counters.cancel, 1);
  assert.equal(h.counters.dispose, 1);
});

test('identity through real Cordis service proxy and fresh agent/session proxies', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'spig-dispose-proxy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = '/tmp/project-proxy';
  const id = 'sess-proxy';
  const sessDir = join(root, projectKey(cwd), encodeSegment(id));
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(join(sessDir, 'session.jsonl'), '{"type":"header"}\n', 'utf8');

  // Every access returns a NEW proxy wrapper around the same raw objects,
  // like scoped Cordis services do; identity must compare unwrapped.
  const freshProxy = (target) => new Proxy(target, {
    get(t, prop) {
      if (prop === Symbol.for('cordis.original')) return t;
      return Reflect.get(t, prop);
    },
    set(t, prop, value) { return Reflect.set(t, prop, value); },
    has(t, prop) { return prop in t; },
  });
  const events = [];
  const rawSession = { id };
  const rawAgent = {
    id,
    session: rawSession,
    cancel() { events.push('cancel'); },
    async whenIdle() { events.push('whenIdle'); },
  };
  let live = false;
  const agentsService = {
    async create() {
      live = true;
      return {
        agent: freshProxy(rawAgent),
        async dispose() { events.push('dispose'); live = false; },
      };
    },
    async resume() { return this.create({}); },
    get: () => (live ? freshProxy(rawAgent) : undefined),
  };
  const sessionsService = {
    get: () => (live ? freshProxy(rawSession) : undefined),
    flush: async () => { events.push('flush'); return true; },
  };

  const ctx = new Context();
  ctx.provide('agents');
  ctx.set('agents', agentsService);
  ctx.provide('sessions');
  ctx.set('sessions', sessionsService);
  t.after(async () => { try { await ctx.dispose?.(); } catch {} });

  const proxiedAgents = ctx.get('agents');
  const proxiedSessions = ctx.get('sessions');
  const release = installSessionDeletionLifecycle(proxiedAgents);
  t.after(() => release());

  await proxiedAgents.create({ sessionId: id });
  const result = await deleteSession({
    persistence: { config: { root }, list: async () => [{ header: { id, cwd } }] },
    sessions: proxiedSessions,
    agents: proxiedAgents,
    workspaceRegistry: { list: () => [] },
  }, id);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.deepEqual(events, ['cancel', 'whenIdle', 'flush', 'dispose']);
});

test('Archive move: a throwing dispose runs no move and a retry cannot dispose the same handle twice', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'spig-dispose-move-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwdA = join(root, 'ws-a');
  const cwdB = join(root, 'ws-b');
  const locate = ({ id, cwd }) => ({
    kind: 'jsonl',
    path: join(root, 'sessions', cwd === cwdA ? 'a' : 'b', id, 'session.jsonl'),
  });
  const srcPath = locate({ id: 's1', cwd: cwdA }).path;
  mkdirSync(join(srcPath, '..'), { recursive: true });
  writeFileSync(srcPath, `${JSON.stringify({ id: 's1', cwd: cwdA, version: 1 })}\n`, 'utf8');

  const live = new Map();
  const handles = [];
  const create = async ({ sessionId }) => {
    const agent = { id: sessionId, busy: false, status: 'idle', send: () => 'ok', session: { id: sessionId } };
    live.set(sessionId, agent);
    const handle = {
      agent,
      disposeCalls: 0,
      async dispose() {
        this.disposeCalls += 1;
        throw new Error('dispose exploded');
      },
    };
    handles.push(handle);
    return handle;
  };
  const agents = {
    create,
    resume: async ({ resumeSessionId }) => create({ sessionId: resumeSessionId }),
    get: (id) => live.get(id),
  };
  const owner = { get: (k) => (k === 'agents' ? agents : undefined), on: () => () => {} };
  const releaseLifecycle = installSessionLifecycle(owner);
  t.after(() => releaseLifecycle());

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
    sessionPersistence: { root: join(root, 'sessions'), locate },
    agents,
    sessions: { get: (id) => live.get(id)?.session },
    sessionController: {
      async resolveAgent(id) {
        const existing = live.get(id);
        if (existing) return { agent: existing };
        const h = await agents.create({ sessionId: id });
        return { agent: h.agent };
      },
    },
    workingDirectory: { async set() {} },
    logger: { warn() {} },
  };

  await agents.create({ sessionId: 's1' });
  const firstHandle = handles[0];

  await assert.rejects(() => moveSessionToWorkspace(ctx, 's1', 'wB'), /dispose exploded/);
  assert.equal(firstHandle.disposeCalls, 1);
  assert.equal(existsSync(srcPath), true, 'source artifact untouched when dispose fails');
  assert.equal(existsSync(locate({ id: 's1', cwd: cwdB }).path), false, 'no move happened');

  await assert.rejects(() => moveSessionToWorkspace(ctx, 's1', 'wB'), /already attempted/);
  assert.equal(firstHandle.disposeCalls, 1, 'retry must not dispose the same handle again');
  assert.equal(existsSync(srcPath), true);
});
