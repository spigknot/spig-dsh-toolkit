// A3/T2 (doc-mestre §5.1): centralized public-AgentHandle capture.
// One interception per real `agents` service (not per proxy/component),
// exact descriptor restoration, generation/identity revalidation,
// in-flight pinning and per-session operation serialization.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireAgentHandleCapture,
  capturedHandleForSession,
  isAgentCreationInProgress,
  resolveRealAgentsService,
  withSessionOperation,
  withSessionOperations,
} from '../src/core/agent-handle-capture.js';

class FakeAgents {
  constructor() {
    this.live = new Map();
    this.createCalls = 0;
    this.delayCreate = null;
  }

  _make(id) {
    const session = { id };
    const agent = {
      id,
      session,
      send: () => 'ok',
      cancel() {},
      async whenIdle() {},
    };
    this.live.set(id, agent);
    const agents = this;
    return {
      agent,
      async dispose() { agents.live.delete(id); },
    };
  }

  async create(opts) {
    this.createCalls += 1;
    if (this.delayCreate) await this.delayCreate;
    return this._make(opts.sessionId);
  }

  async resume(opts) {
    this.createCalls += 1;
    if (this.delayCreate) await this.delayCreate;
    return this._make(opts.resumeSessionId);
  }

  get(id) { return this.live.get(id); }
}

function plainAgents() {
  const live = new Map();
  let createCalls = 0;
  const make = (id) => {
    const agent = { id, session: { id }, send: () => 'ok' };
    live.set(id, agent);
    return { agent, async dispose() { live.delete(id); } };
  };
  const create = async (opts) => { createCalls += 1; return make(opts.sessionId); };
  const resume = async (opts) => { createCalls += 1; return make(opts.resumeSessionId); };
  const agents = { create, resume, get: (id) => live.get(id) };
  return { agents, live, create, resume, calls: () => createCalls };
}

function proxied(real) {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === Symbol.for('cordis.original')) return target;
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, prop, value) { target[prop] = value; return true; },
    has(target, prop) { return prop in target; },
    ownKeys(target) { return Reflect.ownKeys(target); },
    getOwnPropertyDescriptor(target, prop) { return Reflect.getOwnPropertyDescriptor(target, prop); },
  });
}

const tick = () => new Promise((r) => setImmediate(r));

test('exact restoration: own methods on a plain service object', async () => {
  const { agents, create, resume } = plainAgents();
  const beforeCreate = Object.getOwnPropertyDescriptor(agents, 'create');
  const beforeResume = Object.getOwnPropertyDescriptor(agents, 'resume');

  const release1 = acquireAgentHandleCapture(agents);
  const release2 = acquireAgentHandleCapture(agents);
  assert.notEqual(agents.create, create, 'capture must wrap create while consumers remain');

  await agents.create({ sessionId: 's1' });
  const entry = capturedHandleForSession(agents, 's1');
  assert.ok(entry?.handle?.agent, 'public handle must be captured by session id');
  assert.equal(typeof entry.handle.dispose, 'function');

  release1.release();
  assert.notEqual(agents.create, create, 'first release must not restore while second consumer remains');
  await agents.resume({ resumeSessionId: 's2' });
  assert.ok(capturedHandleForSession(agents, 's2')?.handle, 'remaining consumer still captures');

  release2.release();
  release2.release(); // idempotent
  assert.equal(agents.create, create);
  assert.equal(agents.resume, resume);
  assert.deepEqual(Object.getOwnPropertyDescriptor(agents, 'create'), beforeCreate);
  assert.deepEqual(Object.getOwnPropertyDescriptor(agents, 'resume'), beforeResume);
});

test('exact restoration: inherited methods leave no own property behind', async () => {
  const agents = new FakeAgents();
  const protoCreate = FakeAgents.prototype.create;
  const protoResume = FakeAgents.prototype.resume;
  assert.equal(Object.hasOwn(agents, 'create'), false);

  const releaseA = acquireAgentHandleCapture(agents);
  const releaseB = acquireAgentHandleCapture(agents);
  assert.equal(FakeAgents.prototype.create, protoCreate, 'prototype must never be patched');

  await agents.create({ sessionId: 's1' });
  assert.ok(capturedHandleForSession(agents, 's1')?.handle);

  releaseB.release();
  releaseA.release();

  assert.equal(Object.hasOwn(agents, 'create'), false, 'own shadow must be removed, revealing the inherited method');
  assert.equal(Object.hasOwn(agents, 'resume'), false);
  assert.equal(Object.getOwnPropertyDescriptor(agents, 'create'), undefined);
  assert.equal(agents.create, protoCreate);
  assert.equal(agents.resume, protoResume);
});

test('one capture per real service: proxy and direct consumers share a runtime', async () => {
  const { agents, create } = plainAgents();
  const proxy = proxied(agents);
  const ownerLike = { get: (k) => (k === 'agents' ? proxy : undefined), on: () => () => {} };

  assert.equal(resolveRealAgentsService(ownerLike), agents);
  assert.equal(resolveRealAgentsService(proxy), agents);
  assert.equal(resolveRealAgentsService(agents), agents);

  const releaseDirect = acquireAgentHandleCapture(agents);
  const releaseProxy = acquireAgentHandleCapture(ownerLike);
  const handle = await proxy.create({ sessionId: 'via-proxy' });
  assert.ok(handle.agent);
  assert.equal(capturedHandleForSession(agents, 'via-proxy')?.handle, handle);
  assert.equal(capturedHandleForSession(ownerLike, 'via-proxy')?.handle, handle);

  releaseDirect.release();
  assert.notEqual(agents.create, create, 'proxy consumer keeps the single capture alive');
  releaseProxy.release();
  assert.equal(agents.create, create, 'last release restores the real service exactly');
});

test('third-party substitution after capture is never overwritten on release', async () => {
  const { agents } = plainAgents();
  const thirdParty = async () => { throw new Error('third-party'); };

  const release = acquireAgentHandleCapture(agents);
  agents.create = thirdParty;
  release.release();
  assert.equal(agents.create, thirdParty, 'release must not clobber a later third-party replacement');

  const release2 = acquireAgentHandleCapture(agents);
  release2.release();
  assert.equal(agents.create, thirdParty, 'a later capture cycle restores to the then-current method exactly');
});

test('in-flight creation pins the capture until it settles', async () => {
  const agents = new FakeAgents();
  let openGate;
  agents.delayCreate = new Promise((r) => { openGate = r; });

  const release = acquireAgentHandleCapture(agents);
  const pending = agents.create({ sessionId: 'slow' });
  await tick();
  assert.equal(isAgentCreationInProgress(agents, 'slow'), true);

  release.release();
  assert.equal(Object.hasOwn(agents, 'create'), true, 'capture stays installed while a creation is in flight');

  openGate();
  const handle = await pending;
  assert.ok(handle.agent, 'in-flight caller still receives its public handle');
  await tick();
  assert.equal(Object.hasOwn(agents, 'create'), false, 'capture restores exactly once the in-flight creation settles');
  assert.equal(agents.create, FakeAgents.prototype.create);
});

test('identity and generation: reused session id yields a fresh entry, stale entry is evicted', async () => {
  const { agents, live } = plainAgents();
  const release = acquireAgentHandleCapture(agents);
  try {
    const first = await agents.create({ sessionId: 'reuse' });
    const entry1 = capturedHandleForSession(agents, 'reuse');
    assert.equal(entry1.handle, first);
    const gen1 = entry1.generation;

    // Host disposes the agent without telling the capture; id is reused.
    live.delete('reuse');
    assert.equal(capturedHandleForSession(agents, 'reuse'), undefined, 'stale entry must not be trusted');

    const second = await agents.create({ sessionId: 'reuse' });
    const entry2 = capturedHandleForSession(agents, 'reuse');
    assert.equal(entry2.handle, second);
    assert.ok(entry2.generation > gen1, 'generation must advance for a reused id');
  } finally {
    release.release();
  }
});

test('shouldBlockCreate hook refuses before the host factory runs', async () => {
  const { agents, calls } = plainAgents();
  const release = acquireAgentHandleCapture(agents, {
    shouldBlockCreate: (sessionId) => (sessionId === 'blocked' ? new Error('blocked: session is moving') : undefined),
  });
  try {
    await assert.rejects(() => agents.create({ sessionId: 'blocked' }), /blocked: session is moving/);
    assert.equal(calls(), 0, 'host factory must not run for a blocked creation');
    await agents.create({ sessionId: 'allowed' });
    assert.equal(calls(), 1);
  } finally {
    release.release();
  }
});

test('per-session operations serialize; different sessions run concurrently; nesting is reentrant', async () => {
  const order = [];
  let openGate;
  const gate = new Promise((r) => { openGate = r; });

  const first = withSessionOperation('s1', async () => {
    order.push('first:start');
    await gate;
    order.push('first:end');
    return 'one';
  });
  const second = withSessionOperation('s1', async () => {
    order.push('second:start');
    order.push('second:end');
    return 'two';
  });
  const other = withSessionOperation('s2', async () => {
    order.push('other:start');
    order.push('other:end');
    return 'other';
  });

  assert.equal(await other, 'other', 'a different session is not blocked by s1');
  await tick();
  assert.deepEqual(order, ['first:start', 'other:start', 'other:end'],
    'queued same-session operation must not start early (internal lock only serializes Toolkit work)');

  openGate();
  assert.equal(await first, 'one');
  assert.equal(await second, 'two');
  assert.deepEqual(order, ['first:start', 'other:start', 'other:end', 'first:end', 'second:start', 'second:end']);

  const nested = await withSessionOperation('s1', async () => withSessionOperation('s1', async () => 'inner'));
  assert.equal(nested, 'inner', 'same-context nesting must not deadlock');

  const multi = await withSessionOperations(['b', 'a', 'b'], async () => 'multi');
  assert.equal(multi, 'multi');
});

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

test('stale context: detached same-key work does not bypass the queue after release', async () => {
  const order = [];
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  let detached;
  const outer = withSessionOperation('stale-same', async () => {
    detached = withSessionOperation('stale-same', async () => {
      order.push('detached:start');
      await gate;
      order.push('detached:end');
    });
    order.push('outer:setup');
    await tick();
  });
  await tick();
  await tick();
  const next = withSessionOperation('stale-same', async () => {
    order.push('next:start');
    order.push('next:end');
  });
  await tick();
  await tick();
  assert.ok(!order.includes('next:start'), `queued op must wait for detached same-key work, got ${JSON.stringify(order)}`);
  openGate();
  await completesWithin(Promise.all([outer, detached, next]), 'stale same-key');
  assert.ok(order.indexOf('detached:end') < order.indexOf('next:start'), `detached must finish before queued starts, got ${JSON.stringify(order)}`);
});

test('stale context: detached multi-key work does not bypass after release', async () => {
  const order = [];
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  let detached;
  const outer = withSessionOperations(['stale-mk-a', 'stale-mk-b'], async () => {
    detached = withSessionOperations(['stale-mk-a'], async () => {
      order.push('detached:start');
      await gate;
      order.push('detached:end');
    });
    order.push('outer:setup');
    await tick();
  });
  await tick();
  await tick();
  const next = withSessionOperation('stale-mk-a', async () => {
    order.push('next:start');
    order.push('next:end');
  });
  await tick();
  await tick();
  assert.ok(!order.includes('next:start'), `queued op must wait for detached multi-key work, got ${JSON.stringify(order)}`);
  openGate();
  await completesWithin(Promise.all([outer, detached, next]), 'stale multi-key');
  assert.ok(order.indexOf('detached:end') < order.indexOf('next:start'), `detached must finish before queued starts, got ${JSON.stringify(order)}`);
});

test('normal awaited reentrancy still works and queues serialize', async () => {
  const nested = await completesWithin(
    withSessionOperation('stale-ok', async () => withSessionOperation('stale-ok', async () => 'inner')),
    'awaited reentrancy',
  );
  assert.equal(nested, 'inner');
  const order = [];
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  const first = withSessionOperation('stale-q', async () => {
    order.push('first:start');
    await gate;
    order.push('first:end');
  });
  const second = withSessionOperation('stale-q', async () => {
    order.push('second:start');
  });
  await tick();
  assert.deepEqual(order, ['first:start']);
  openGate();
  await completesWithin(Promise.all([first, second]), 'queued after gate');
  assert.deepEqual(order, ['first:start', 'first:end', 'second:start']);
});
