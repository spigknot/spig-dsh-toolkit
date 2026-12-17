// A3/T2 (doc-mestre §5.1/§5.2): Mobile and Archive Manager must share one
// public-handle capture per real agents service, in every mount/unmount
// order, and serialize destructive Toolkit operations per session.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { capturedHandleForSession, withSessionOperation } from '../src/core/agent-handle-capture.js';
import {
  deleteSession,
  encodeSegment,
  installSessionDeletionLifecycle,
  projectKey,
} from '../src/components/mobile/delete-session.js';
import { installSessionLifecycle, lifecycleFor, withReleasedSession } from '../src/components/archive-manager/session-lifecycle.js';
import { moveSessionToWorkspace } from '../src/components/archive-manager/session-move.js';
import { createPhysicalDeleter } from '../src/components/archive-manager/physical-delete.js';

const tick = () => new Promise((r) => setImmediate(r));

async function waitFor(predicate, what) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error(`timed out waiting for ${what}`);
}

class FakeAgents {
  constructor() {
    this.live = new Map();
    this.sessions = new Map();
    this.events = [];
    this.idleGate = null;
  }

  _make(id) {
    const session = { id };
    const events = this.events;
    const agent = {
      id,
      session,
      send: () => 'ok',
      inbox: { hasPending: false },
      cancel(cause) { events.push(['cancel', cause.kind]); },
      async whenIdle() {
        events.push(['whenIdle:start']);
        if (this._idleGate) await this._idleGate;
        events.push(['whenIdle']);
      },
    };
    agent._idleGate = this.idleGate;
    this.live.set(id, agent);
    this.sessions.set(id, session);
    const self = this;
    return {
      agent,
      async dispose() {
        events.push(['dispose']);
        self.live.delete(id);
        self.sessions.delete(id);
      },
    };
  }

  async create(opts) { return this._make(opts.sessionId); }
  async resume(opts) { return this._make(opts.resumeSessionId); }
  get(id) { return this.live.get(id); }
}

function archiveOwner(agents) {
  return { get: (k) => (k === 'agents' ? agents : undefined), on: () => () => {} };
}

const INSTALL_ORDERS = [
  ['mobile', 'archive', 'mobile', 'archive'],
  ['mobile', 'archive', 'archive', 'mobile'],
  ['archive', 'mobile', 'archive', 'mobile'],
  ['archive', 'mobile', 'mobile', 'archive'],
];

for (const [first, second, releaseFirst, releaseSecond] of INSTALL_ORDERS) {
  test(`4 orders: install ${first}->${second}, release ${releaseFirst}->${releaseSecond} restores exactly`, async () => {
    const agents = new FakeAgents();
    const owner = archiveOwner(agents);
    const installers = {
      mobile: () => installSessionDeletionLifecycle(agents),
      archive: () => installSessionLifecycle(owner),
    };
    const releases = {};
    releases[first] = installers[first]();
    releases[second] = installers[second]();
    try {
      await agents.create({ sessionId: 'both-1' });
      assert.ok(capturedHandleForSession(agents, 'both-1')?.handle,
        'handle captured while both consumers are installed');
      assert.ok(lifecycleFor(owner, 'both-1')?.handle,
        'Archive consumer sees the captured handle regardless of install order');

      releases[releaseFirst]();
      await agents.create({ sessionId: 'both-2' });
      assert.ok(capturedHandleForSession(agents, 'both-2')?.handle,
        'remaining consumer still captures after the first release');

      releases[releaseSecond]();
      assert.equal(Object.hasOwn(agents, 'create'), false, 'no patched own create may remain');
      assert.equal(Object.hasOwn(agents, 'resume'), false, 'no patched own resume may remain');
      assert.equal(agents.create, FakeAgents.prototype.create);
      assert.equal(agents.resume, FakeAgents.prototype.resume);
      assert.equal(capturedHandleForSession(agents, 'both-1'), undefined);
    } finally {
      try { releases[releaseFirst](); } catch {}
      try { releases[releaseSecond](); } catch {}
    }
  });
}

async function liveDeleteHarness({ archiveFirst }) {
  const root = mkdtempSync(join(tmpdir(), 'spig-agent-del-'));
  const cwd = join(root, 'project-x');
  const id = 'sess-live';
  const sessDir = join(root, projectKey(cwd), encodeSegment(id));
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(join(sessDir, 'session.jsonl'), '{"type":"header"}\n', 'utf8');

  const agents = new FakeAgents();
  const owner = archiveOwner(agents);
  const releases = [];
  const installMobile = () => releases.push(installSessionDeletionLifecycle(agents));
  const installArchive = () => releases.push(installSessionLifecycle(owner));
  if (archiveFirst) { installArchive(); installMobile(); } else { installMobile(); installArchive(); }

  await agents.create({ sessionId: id });
  const deps = {
    persistence: {
      config: { root },
      list: async () => [{ header: { id, cwd } }],
    },
    sessions: {
      get: (sid) => agents.sessions.get(sid),
      flush: async () => { agents.events.push(['flush']); return true; },
    },
    agents,
    workspaceRegistry: { list: () => [] },
  };
  return { root, cwd, id, sessDir, agents, deps, cleanup: () => { for (const r of releases.reverse()) r(); rmSync(root, { recursive: true, force: true }); } };
}

for (const archiveFirst of [true, false]) {
  test(`Mobile deletes a live agent captured with Archive installed ${archiveFirst ? 'first' : 'second'}`, async () => {
    const h = await liveDeleteHarness({ archiveFirst });
    try {
      const result = await deleteSession(h.deps, h.id);
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.deepEqual(h.agents.events, [['cancel', 'disposed'], ['whenIdle:start'], ['whenIdle'], ['flush'], ['dispose']]);
      const trash = readdirSync(join(h.root, '.sessions-trash'));
      assert.equal(trash.length, 1);
    } finally {
      h.cleanup();
    }
  });
}

test('concurrent Mobile deletes serialize, block recreation, and dispose exactly once', async () => {
  const h = await liveDeleteHarness({ archiveFirst: true });
  try {
    let openIdle;
    h.agents.idleGate = new Promise((r) => { openIdle = r; });
    // Recreate the live agent behind the gate: replace its whenIdle gate.
    const agent = h.agents.get(h.id);
    agent._idleGate = h.agents.idleGate;
    h.deps.persistence.list = async () => (existsSync(join(h.sessDir, 'session.jsonl'))
      ? [{ header: { id: h.id, cwd: h.cwd } }]
      : []);

    const first = deleteSession(h.deps, h.id);
    await waitFor(() => h.agents.events.some(([name]) => name === 'whenIdle:start'), 'first delete to reach idle wait');

    let secondSettled = false;
    const second = deleteSession(h.deps, h.id).then((r) => { secondSettled = true; return r; });
    await tick();
    await tick();
    assert.equal(secondSettled, false, 'second delete must queue behind the per-session operation lock');
    await assert.rejects(() => h.agents.create({ sessionId: h.id }), /being deleted/,
      'recreation is refused while deletion is in flight');

    openIdle();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.status, 200, JSON.stringify(r1));
    assert.equal(r2.status, 404, 'queued delete revalidates inside the lock and finds the session gone');
    assert.equal(h.agents.events.filter(([name]) => name === 'dispose').length, 1);
    assert.equal(readdirSync(join(h.root, '.sessions-trash')).length, 1);
  } finally {
    h.cleanup();
  }
});

function moveHarness() {
  const root = mkdtempSync(join(tmpdir(), 'spig-agent-move-'));
  const cwdA = join(root, 'ws-a');
  const cwdB = join(root, 'ws-b');
  const locate = ({ id, cwd }) => ({
    kind: 'jsonl',
    path: join(root, 'sessions', projectKey(cwd), encodeSegment(id), 'session.jsonl'),
  });
  const srcPath = locate({ id: 's1', cwd: cwdA }).path;
  mkdirSync(join(srcPath, '..'), { recursive: true });
  writeFileSync(srcPath, `${JSON.stringify({ id: 's1', cwd: cwdA, version: 1 })}\n`, 'utf8');

  const live = new Map();
  let disposeCalls = 0;
  const create = async ({ sessionId }) => {
    const agent = {
      id: sessionId, busy: false, status: 'idle', send: () => 'ok', session: { id: sessionId },
      cancel() {}, async whenIdle() {},
    };
    live.set(sessionId, agent);
    return {
      agent,
      async dispose() { disposeCalls += 1; live.delete(sessionId); },
    };
  };
  const resume = async ({ resumeSessionId }) => create({ sessionId: resumeSessionId });
  const agents = { create, resume, get: (id) => live.get(id) };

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

  let setWdCalls = 0;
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
        const h = await agents.create({ sessionId: id });
        return { agent: h.agent };
      },
    },
    workingDirectory: { async set() { setWdCalls += 1; } },
    logger: { warn() {} },
  };
  return {
    root, cwdA, cwdB, locate, srcPath, agents, create, resume, live, wsA, wsB, ctx,
    disposeCalls: () => disposeCalls,
    setWdCalls: () => setWdCalls,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('Archive moves an agent captured by Mobile before Archive was installed', async () => {
  const h = moveHarness();
  const owner = archiveOwner(h.agents);
  const releaseMobile = installSessionDeletionLifecycle(h.agents);
  let releaseArchive = () => {};
  try {
    await h.agents.create({ sessionId: 's1' });
    releaseArchive = installSessionLifecycle(owner);

    const res = await moveSessionToWorkspace(h.ctx, 's1', 'wB');
    assert.equal(res.moved, true);
    assert.equal(h.disposeCalls(), 1, 'resident agent released through the captured public handle');
    assert.equal(existsSync(h.locate({ id: 's1', cwd: h.cwdB }).path), true);
    assert.deepEqual(h.wsB.sessionIds, ['s1']);
  } finally {
    releaseArchive();
    releaseMobile();
    assert.equal(h.agents.create, h.create, 'plain-object service restored exactly after both releases');
    assert.equal(h.agents.resume, h.resume);
    h.cleanup();
  }
});

test('move and Mobile delete of the same session serialize (move wins when started first)', async () => {
  const h = moveHarness();
  const owner = archiveOwner(h.agents);
  const releaseArchive = installSessionLifecycle(owner);
  const releaseMobile = installSessionDeletionLifecycle(h.agents);
  try {
    await h.agents.create({ sessionId: 's1' });
    const srcB = h.locate({ id: 's1', cwd: h.cwdB }).path;
    const mobileDeps = {
      persistence: {
        config: { root: join(h.root, 'sessions') },
        list: async () => {
          if (existsSync(h.srcPath)) return [{ header: { id: 's1', cwd: h.cwdA } }];
          if (existsSync(srcB)) return [{ header: { id: 's1', cwd: h.cwdB } }];
          return [];
        },
      },
      sessions: { get: (id) => h.live.get(id)?.session, flush: async () => true },
      agents: h.agents,
      workspaceRegistry: { list: () => [h.wsA, h.wsB] },
    };

    const pMove = moveSessionToWorkspace(h.ctx, 's1', 'wB');
    const pDelete = deleteSession(mobileDeps, 's1');
    const res = await pMove;
    const del = await pDelete;

    // Serialized: the delete runs only after the move completes, then
    // revalidates and acts on the session at its post-move location.
    assert.equal(res.moved, true);
    assert.equal(del.status, 200, JSON.stringify(del));
    assert.equal(existsSync(h.srcPath), false, 'no artifact left at the source');
    assert.equal(existsSync(srcB), false, 'moved artifact was trashed by the queued delete, not lost mid-move');
    const trashEntries = readdirSync(join(h.root, 'sessions', '.sessions-trash'));
    assert.equal(trashEntries.length, 1);
    const manifest = JSON.parse(readFileSync(join(h.root, 'sessions', '.sessions-trash', trashEntries[0], 'manifest.json'), 'utf8'));
    assert.equal(manifest.cwd, h.cwdB, 'delete trashed the post-move location, proving sequential revalidation');
    assert.equal(h.disposeCalls(), 2, 'move released the resident agent once; delete disposed the recreated agent once');
    assert.deepEqual(h.wsA.sessionIds, []);
    assert.deepEqual(h.wsB.sessionIds, [], 'delete detached the workspace accounting after the move');
  } finally {
    releaseMobile();
    releaseArchive();
    h.cleanup();
  }
});

for (const stage of ['idle', 'flush', 'dispose', 'dispose rejection']) {
  test(`physical purge timeout retains ownership until ${stage} settles`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const agents = new FakeAgents();
    const gate = Promise.withResolvers();
    const release = installSessionLifecycle(archiveOwner(agents));
    t.after(() => { gate.resolve(); release(); });
    const header = { id: 'guarded' };
    if (stage === 'idle') agents.idleGate = gate.promise;
    const handle = await agents.create({ sessionId: header.id });
    const dispose = handle.dispose;
    if (stage.startsWith('dispose')) handle.dispose = async () => {
      await dispose(); // Registry disappearance alone does not prove settlement.
      await gate.promise;
      if (stage === 'dispose rejection') throw new Error('late failure');
    };
    const deleter = createPhysicalDeleter({
      agentsService: agents,
      sessionsService: { get: id => agents.sessions.get(id), async flush() {
        agents.events.push(['flush']);
        if (stage === 'flush') await gate.promise;
        return true;
      } },
      workspaceRegistry: { list: () => [], headers: new Map([[header.id, header]]) },
      sessionPersistence: { list: async () => [header], locate() { agents.events.push(['artifact']); } },
    });
    const result = deleter.deleteSession(header.id).then(() => 'unexpected', e => e.code);
    await tick();
    assert.equal(agents.events.at(-1)[0], stage === 'idle' ? 'whenIdle:start' : stage.split(' ')[0]);
    release();
    t.mock.timers.tick(15000);
    assert.equal(await Promise.race([result, tick().then(() => 'blocked')]), 'archive/session-busy');
    let entered = false;
    const same = withSessionOperation(header.id, () => { entered = true; });
    assert.equal(await withSessionOperation('unrelated', () => 'ok'), 'ok');
    await tick();
    assert.equal(entered, false, 'same session lock released before settlement');
    const retry = deleter.deleteSession(header.id).then(() => 'unexpected', e => e.code);
    assert.equal(await Promise.race([retry, tick().then(() => 'blocked')]), 'archive/session-busy',
      'retry must not occupy the global archive queue behind a draining session');
    await assert.rejects(agents.resume({ resumeSessionId: header.id }), { code: 'archive/session-busy' });
    assert.ok((await agents.create({ sessionId: 'unrelated' })).agent);
    gate.resolve();
    await same;
    assert.equal(agents.events.some(([name]) => name === 'artifact'), false);
    assert.equal(agents.events.filter(([name]) => name === 'dispose').length, Number(stage.startsWith('dispose')));
    assert.ok((await agents.resume({ resumeSessionId: header.id })).agent);
  });
}

test('physical purge retains its scoped creation guard through unmount and releases it on error', async () => {
  const agents = new FakeAgents();
  const release = installSessionLifecycle(archiveOwner(agents));
  let open;
  agents.idleGate = new Promise(resolve => { open = resolve; });
  const header = { id: 'guarded' };
  await agents.create({ sessionId: header.id });
  const deleter = createPhysicalDeleter({
    agentsService: agents,
    sessionsService: { get: id => agents.sessions.get(id), flush: async () => true },
    workspaceRegistry: { list: () => [], headers: new Map([[header.id, header]]) },
    sessionPersistence: { list: async () => [header], locate() { throw new Error('synthetic stop'); } },
  });
  const pending = assert.rejects(deleter.deleteSession(header.id), /synthetic stop/);
  try {
    await waitFor(() => agents.events.some(([event]) => event === 'whenIdle:start'), 'idle barrier');
    release();
    await assert.rejects(agents.resume({ resumeSessionId: header.id }), e => e.code === 'archive/session-busy');
    await assert.rejects(agents.create({ sessionId: header.id }), e => e.code === 'archive/session-busy');
    assert.ok((await agents.create({ sessionId: 'other' })).agent);
  } finally {
    open();
    release();
    await pending;
  }
  assert.ok((await agents.resume({ resumeSessionId: header.id })).agent);
});

test('physical purge rechecks a late session after awaiting the header', async () => {
  const effects = [];
  let live;
  const deleter = createPhysicalDeleter({
    workspaceRegistry: { list: () => [], async readSessionHeader(id) {
      live = { id, header: { id } };
      return live.header;
    } },
    sessionsService: { get: () => live },
    sessionProjectionCache: { requireTable: () => ({ delete: id => effects.push(id) }) },
    sessionPersistence: { list: async () => [], locate() { throw new Error('unexpected artifact access'); } },
  });
  await assert.rejects(deleter.deleteSession('late'), e => e.code === 'archive/session-busy');
  assert.deepEqual(effects, []);
});

test('unknown inbox on an idle descendant prevents parent release', async t => {
  const agents = new FakeAgents();
  t.after(installSessionLifecycle(archiveOwner(agents)));
  const headers = [{ id: 'root' }, { id: 'child', origin: 'subagent', parentSession: 'root' }];
  for (const header of headers) {
    const { agent } = await agents.create({ sessionId: header.id });
    agent.session.header = header;
    agent.inbox = header.id === 'root' ? { hasPending: false } : {};
  }
  const deleter = createPhysicalDeleter({
    agentsService: agents, workspaceRegistry: { list: () => [], headers: new Map(headers.map(h => [h.id, h])) },
    sessionsService: { get: id => agents.sessions.get(id), flush: async () => true },
    sessionPersistence: { list: async () => headers, locate() { throw new Error('unexpected artifact access'); } },
  });
  await assert.rejects(deleter.deleteSession('root'), { code: 'archive/session-busy' });
  assert.deepEqual(agents.events, []);
});

for (const mode of ['queued', 'maintenance', 'queued during flush', 'flush refused']) {
  test(`physical purge protects resident work: ${mode}`, async t => {
    const agents = new FakeAgents();
    t.after(installSessionLifecycle(archiveOwner(agents)));
    const { agent } = await agents.create({ sessionId: 'resident' });
    const header = { id: 'resident' };
    agent.session.header = header;
    agent.status = 'idle';
    agent.phase = { kind: mode === 'maintenance' ? 'maintenance' : 'idle' };
    const queue = mode === 'queued' ? ['pending'] : [];
    agent.inbox = { get hasPending() { return queue.length > 0; } };
    agent.cancel = (_, options) => {
      agents.events.push(['cancel', options?.keepInbox]);
      if (!options?.keepInbox) queue.length = 0;
    };
    const deleter = createPhysicalDeleter({
      agentsService: agents, workspaceRegistry: { list: () => [], headers: new Map([[header.id, header]]) },
      sessionsService: {
        get: id => agents.sessions.get(id),
        async flush() {
          if (mode === 'queued during flush') queue.push('pending');
          return mode !== 'flush refused';
        },
      },
      sessionPersistence: { list: async () => [header], locate() { throw new Error('unexpected artifact access'); } },
    });
    await assert.rejects(deleter.deleteSession(header.id), { code: 'archive/session-busy' });
    if (mode.startsWith('queued')) assert.deepEqual(queue, ['pending']);
    if (mode === 'queued' || mode === 'maintenance') assert.deepEqual(agents.events, []);
    else assert.deepEqual(agents.events[0], ['cancel', true]);
    assert.equal(agents.get(header.id), agent);
  });
}

for (const mode of ['idle', 'flush refused', 'dispose rejected', 'uncaptured']) {
  test(`physical purge handles resident agent: ${mode}`, async t => {
    const agents = new FakeAgents();
    if (mode !== 'uncaptured') t.after(installSessionLifecycle(archiveOwner(agents)));
    const handle = await agents.create({ sessionId: 'resident' });
    const header = { id: 'resident' };
    handle.agent.session.header = header;
    if (mode === 'dispose rejected') handle.dispose = async () => {
      agents.events.push(['dispose']);
      throw new Error('synthetic failure');
    };
    const deleter = createPhysicalDeleter({
      agentsService: agents, workspaceRegistry: { list: () => [], headers: new Map([[header.id, header]]) },
      sessionsService: {
        get: id => agents.sessions.get(id),
        async flush() { agents.events.push(['flush']); return mode !== 'flush refused'; },
        liveEntryFor() { agents.events.push(['private']); },
      },
      sessionPersistence: { list: async () => [header], locate() {
        agents.events.push(['artifact']);
        throw new Error('stop before filesystem');
      } },
    });
    const purge = () => deleter.deleteSession(header.id);
    if (mode === 'idle') {
      await assert.rejects(purge(), /stop before filesystem/);
      assert.deepEqual(agents.events.map(e => e[0]), ['cancel', 'whenIdle:start', 'whenIdle', 'flush', 'dispose', 'artifact']);
    } else {
      await assert.rejects(purge(), e => e.code === 'archive/session-busy');
      if (mode === 'dispose rejected') await assert.rejects(purge(), e => e.code === 'archive/session-busy');
      const expected = mode === 'uncaptured' ? [] : ['cancel', 'whenIdle:start', 'whenIdle', 'flush'];
      if (mode === 'dispose rejected') expected.push('dispose');
      assert.deepEqual(agents.events.map(e => e[0]), expected);
    }
  });
}

test('a busy descendant blocks physical purge before any parent mutation', async () => {
  const headers = [{ id: 'root' }, { id: 'child', origin: 'subagent', parentSession: 'root' }];
  const mutations = [];
  const deleter = createPhysicalDeleter({
    workspaceRegistry: { list: () => [], headers: new Map(headers.map(h => [h.id, h])) },
    sessionPersistence: { list: async () => headers, locate() { throw new Error('unexpected artifact access'); } },
    agentsService: { get: id => id === 'child' ? { busy: true } : undefined },
    sessionProjectionCache: { requireTable: () => ({ delete: id => mutations.push(id) }) },
  });
  await assert.rejects(deleter.deleteSession('root'), e => e.code === 'archive/session-busy');
  assert.deepEqual(mutations, []);
});

test('a failed child purge cannot report success or remove its parent', async () => {
  const headers = [{ id: 'root' }, { id: 'child', origin: 'subagent', parentSession: 'root' }];
  const removed = [];
  const deleter = createPhysicalDeleter({
    workspaceRegistry: { list: () => [], headers: new Map(headers.map(h => [h.id, h])) },
    sessionPersistence: {
      list: async () => headers,
      locate(header) { throw new Error(`unreadable ${header.id}`); },
    },
    emitRemoved: id => removed.push(id),
  });
  await assert.rejects(deleter.deleteSession('root'), /unreadable child/);
  assert.deepEqual(removed, []);
});

test('physical delete rechecks Safe protection inside the operation lock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'spig-agent-phys-'));
  let releaseMobile = () => {};
  try {
    const file = join(root, 'session.jsonl');
    writeFileSync(file, '{"type":"header"}\n', 'utf8');
    let openGate;
    const gate = new Promise((r) => { openGate = r; });
    let isProtected = false;
    const deleter = createPhysicalDeleter({
      workspaceRegistry: {
        list: () => [{ id: 'w1', sessionIds: ['p1'], async detachSession() {} }],
        headers: new Map([['p1', { id: 'p1', cwd: root, version: 1 }]]),
      },
      sessionPersistence: {
        async list() { await gate; return [{ id: 'p1', cwd: root }]; },
        locate: () => ({ kind: 'other', path: file }),
        stat: async () => undefined,
      },
      sessionsService: { get: () => undefined, list: () => [] },
      isSessionProtected: () => isProtected,
    });

    const pending = deleter.deleteSession('p1');
    await tick();
    isProtected = true; // protection lands while the delete is preparing
    openGate();
    await assert.rejects(pending, (e) => e.code === 'archive/in-safe');
    assert.equal(existsSync(file), true, 'protected session file must remain untouched');

    isProtected = false;
    const done = await deleter.deleteSession('p1');
    assert.equal(done.deleted, true);
    assert.equal(existsSync(file), false);
  } finally {
    releaseMobile();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Archive retains capture during a physical operation after unmount (§5.1.3)', async () => {
  const live = new Map();
  const create = async ({ sessionId }) => {
    const agent = { id: sessionId, busy: false, status: 'idle', send: () => 'ok', session: { id: sessionId } };
    live.set(sessionId, agent);
    return { agent, async dispose() { live.delete(sessionId); } };
  };
  const agents = {
    create,
    resume: async ({ resumeSessionId }) => create({ sessionId: resumeSessionId }),
    get: (id) => live.get(id),
  };
  const originalCreate = agents.create;
  const owner = { get: (k) => (k === 'agents' ? agents : undefined), on: () => () => {} };
  const release = installSessionLifecycle(owner);
  await agents.create({ sessionId: 'retain-1' });
  assert.ok(capturedHandleForSession(agents, 'retain-1')?.handle, 'precondition: handle captured');

  let wrappedDuringResolve = false;
  let recapturedDuringResolve = false;
  const ctx = {
    get: (k) => (k === 'agents' ? agents : undefined),
    agents,
    sessionController: {
      async resolveAgent(id) {
        wrappedDuringResolve = agents.create !== originalCreate;
        const h = await agents.create({ sessionId: id });
        recapturedDuringResolve = capturedHandleForSession(agents, id)?.handle === h;
        return { agent: h.agent };
      },
    },
    workingDirectory: { async set() {} },
    logger: { warn() {} },
  };

  const result = await withReleasedSession(ctx, 'retain-1', async () => {
    release();
    return 'op-result';
  }, { targetPath: '/tmp/retain-target' });
  assert.equal(result, 'op-result');
  assert.equal(wrappedDuringResolve, true, 'capture must stay installed during the operation despite unmount');
  assert.equal(recapturedDuringResolve, true, 're-attached handle must be captured during the operation');
  assert.equal(agents.create, originalCreate, 'after the operation the last release restores exactly');
});

test('Archive signals recovery (no fictitious success) when re-attach fails after a move (§5.1.5)', async (t) => {
  const live = new Map();
  const warnings = [];
  const create = async ({ sessionId }) => {
    const agent = { id: sessionId, busy: false, status: 'idle', send: () => 'ok', session: { id: sessionId } };
    live.set(sessionId, agent);
    return { agent, async dispose() { live.delete(sessionId); } };
  };
  const agents = {
    create,
    resume: async ({ resumeSessionId }) => create({ sessionId: resumeSessionId }),
    get: (id) => live.get(id),
  };
  const owner = { get: (k) => (k === 'agents' ? agents : undefined), on: () => () => {} };
  const release = installSessionLifecycle(owner);
  t.after(() => { try { release(); } catch {} });
  await agents.create({ sessionId: 'recover-1' });

  let operations = 0;
  const failingResolveCtx = {
    get: (k) => (k === 'agents' ? agents : undefined),
    agents,
    sessionController: {
      async resolveAgent() { throw new Error('resolve exploded'); },
    },
    workingDirectory: { async set() { throw new Error('unreachable'); } },
    logger: { warn: (m) => warnings.push(String(m)) },
  };
  await assert.rejects(
    withReleasedSession(failingResolveCtx, 'recover-1', async () => { operations += 1; return 'moved-bytes'; }, { targetPath: '/tmp/recover-target' }),
    (e) => e?.code === 'archive/recovery-needed' && !e.message.includes('resolve exploded'),
    'a failed re-attach after a successful move must reject, not resolve',
  );
  assert.equal(operations, 1, 'the move itself must not be retried');
  assert.ok(warnings.length >= 1, 'the re-attach failure is logged');
  assert.doesNotMatch(warnings.join(' '), /resolve exploded/);
  assert.equal(live.has('recover-1'), false, 'the disposed agent stays gone until manual reopen');

  // Operation failure keeps its own error (never masked by a re-attach failure).
  const live2 = new Map();
  const create2 = async ({ sessionId }) => {
    const agent = { id: sessionId, busy: false, status: 'idle', send: () => 'ok', session: { id: sessionId } };
    live2.set(sessionId, agent);
    return { agent, async dispose() { live2.delete(sessionId); } };
  };
  const agents2 = {
    create: create2,
    resume: async ({ resumeSessionId }) => create2({ sessionId: resumeSessionId }),
    get: (id) => live2.get(id),
  };
  const owner2 = { get: (k) => (k === 'agents' ? agents2 : undefined), on: () => () => {} };
  const release2 = installSessionLifecycle(owner2);
  t.after(() => { try { release2(); } catch {} });
  await agents2.create({ sessionId: 'recover-2' });
  await assert.rejects(
    withReleasedSession({
      get: (k) => (k === 'agents' ? agents2 : undefined),
      agents: agents2,
      sessionController: { async resolveAgent() { throw new Error('reattach also exploded'); } },
      logger: { warn() {} },
    }, 'recover-2', async () => { throw new Error('move exploded'); }),
    /move exploded/,
    'the original move error propagates when both move and re-attach fail',
  );
});
