import test from 'node:test';
import assert from 'node:assert/strict';

import { ToolkitComponentManager } from '../src/core/lifecycle.js';
import { createComponentRegistry } from '../src/core/registry.js';

function makeComponents(log, { thinking = false } = {}) {
  const make = (id, legacyPluginNames, extra = {}) => ({
    id,
    title: id,
    description: `${id} description`,
    defaultEnabled: true,
    settingsSectionId: id,
    legacyPluginNames,
    ...extra,
    hostPlugin: {
      name: `spig-dsh-toolkit:${id}`,
      inject: [],
      apply(ctx) {
        log.push(`mount:${id}`);
        ctx.effect(() => () => { log.push(`unmount:${id}`); });
      },
    },
  });
  const components = [
    make('mobile', ['dsh-web-mobile'], { inventoryRequired: true }),
    make('general-configs', []),
  ];
  if (thinking) components.push(make('thinking-provider', ['spig-dsh-thinking-provider']));
  return components;
}

function makeHarness({ manager, timeoutMs, thinking = false } = {}) {
  const log = [];
  const handlers = new Map();
  const registry = new Map();
  const prefs = new Map([['mobile', true], ['general-configs', true], ['thinking-provider', true]]);
  const writes = [];
  const ctx = {
    [Symbol.for('cordis.root')]: { registry },
    logger: { info() {}, warn() {}, error() {} },
    get(key) {
      if (key !== 'pluginManager') return undefined;
      return manager;
    },
    on(event, cb) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(cb);
      return () => { handlers.get(event)?.delete(cb); };
    },
    emit(event, ...args) {
      for (const cb of [...(handlers.get(event) ?? [])]) cb(...args);
    },
    plugin(pluginDef) {
      const effects = [];
      let disposed = false;
      const subCtx = {
        effect(fn) {
          const cleanup = fn();
          if (typeof cleanup === 'function') effects.push(cleanup);
        },
      };
      pluginDef.apply(subCtx, {});
      const fork = {
        name: pluginDef.name,
        get disposed() { return disposed; },
        async dispose() {
          if (disposed) return;
          disposed = true;
          for (const cleanup of effects.splice(0)) cleanup();
        },
      };
      registry.set({ name: pluginDef.name }, fork);
      return fork;
    },
  };
  const store = {
    isEnabled: (id) => prefs.get(id) ?? false,
    async setEnabled(id, enabled) {
      writes.push([id, enabled]);
      prefs.set(id, enabled);
    },
  };
  const components = createComponentRegistry(makeComponents(log, { thinking }));
  const options = { registry: components, store, logger: ctx.logger };
  if (timeoutMs !== undefined) options.inventoryTimeoutMs = timeoutMs;
  const lifecycle = new ToolkitComponentManager(ctx, {}, options);
  return { ctx, lifecycle, log, prefs, writes, registry };
}

for (const registry of ['present', 'absent', 'unreadable']) {
  test(`boot: rc.5 fallback retains Loader entry with registry ${registry}`, async t => {
    const h = makeHarness({ manager: {
      async listPlugins() { throw new Error('inventory unavailable'); },
      listBundles: () => [{ enabled: false, name: 'legacy-holder', rows: [
        { rowId: 'r1', moduleName: 'dsh-web-mobile', entryId: 'e1' },
      ] }],
    } });
    t.after(() => h.lifecycle.disposeAll());
    if (registry === 'present') h.registry.set(() => {}, { name: 'dsh-web-mobile' });
    if (registry === 'absent') delete h.ctx[Symbol.for('cordis.root')].registry;
    if (registry === 'unreadable') h.ctx[Symbol.for('cordis.root')].registry = { entries() { throw new Error('unreadable'); } };
    await h.lifecycle.mountEnabled();
    assert.deepEqual(h.log, ['mount:general-configs']);
    assert.equal(h.lifecycle.statusOf('mobile').active, false);
    assert.equal(h.prefs.get('mobile'), true);
    assert.deepEqual(h.writes, []);
  });
}

for (const phase of ['failed', 'unloading', 'active', 'pending', 'loading', 'future', undefined, null]) {
  test(`boot: disabled rc.5 entry requires explicit absence of fiber (${phase})`, async t => {
    const entry = { entryId: 'e1', moduleName: 'dsh-web-mobile', enabled: false };
    if (phase !== undefined) entry.fiberPhase = phase;
    const h = makeHarness({ manager: { listPlugins: async () => [entry] } });
    t.after(() => h.lifecycle.disposeAll());
    await h.lifecycle.mountEnabled();
    assert.equal(h.log.includes('mount:mobile'), phase === null);
    assert.equal(h.lifecycle.statusOf('general-configs').active, true);
    assert.deepEqual(h.writes, []);
  });
}

test('late pluginManager service alone revalidates unknown inventory once', async t => {
  const h = makeHarness();
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.deepEqual(h.log, ['mount:general-configs']);
  let probes = 0;
  const manager = { async listPlugins() { probes++; return []; } };
  h.ctx.get = key => key === 'pluginManager' ? manager : undefined;
  h.ctx.emit('internal/service', 'unrelated');
  await Promise.resolve();
  await h.lifecycle.changes;
  assert.equal(probes, 0);
  h.ctx.emit('internal/service', 'pluginManager', manager);
  h.ctx.emit('internal/service', 'pluginManager', manager);
  await Promise.resolve();
  await h.lifecycle.changes;
  assert.equal(probes, 1);
  assert.deepEqual(h.log, ['mount:general-configs', 'mount:mobile']);
  assert.deepEqual(h.writes, []);
});

test('late pluginManager with legacy metadata keeps Mobile blocked', async t => {
  const h = makeHarness();
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  const manager = { listPlugins: async () => [{ moduleName: 'dsh-web-mobile', enabled: true, entryId: 'legacy' }] };
  h.ctx.get = key => key === 'pluginManager' ? manager : undefined;
  h.ctx.emit('internal/service', 'pluginManager', manager);
  await Promise.resolve();
  await h.lifecycle.changes;
  assert.deepEqual(h.log, ['mount:general-configs']);
  assert.ok(h.lifecycle.statusOf('mobile').conflict);
  assert.deepEqual(h.writes, []);
});

function interceptMobile(h, setup) {
  const plugin = h.ctx.plugin;
  h.ctx.plugin = (...args) => {
    const fork = plugin(...args);
    if (fork.name === 'spig-dsh-toolkit:mobile') setup(fork);
    return fork;
  };
}

for (const path of ['boot', 'reconcile', 'injection']) {
  test(`${path}: startup rejection reaches subscribers without delaying siblings`, async t => {
    let blocked = path === 'reconcile';
    const h = makeHarness({ manager: { listPlugins: async () => blocked ? [{ moduleName: 'dsh-web-mobile', enabled: true }] : [] } });
    t.after(() => h.lifecycle.disposeAll());
    const gate = Promise.withResolvers();
    gate.promise.catch(() => {});
    let fiber;
    interceptMobile(h, fork => {
      fiber = fork;
      fiber.ctx = { fiber };
      fork.state = path === 'injection' ? 0 : 1;
      fork.await = async () => fork.state === 0 ? fork : gate.promise;
    });
    // Cordis returns Object.create(fiber) but emits the original fiber.
    const register = h.ctx.plugin;
    h.ctx.plugin = (...args) => Object.create(register(...args));
    const states = [];
    h.lifecycle.subscribe(snapshot => states.push(snapshot.components.find(c => c.id === 'mobile').state));
    await h.lifecycle.mountEnabled();
    if (blocked) {
      blocked = false;
      h.ctx.emit('plugin-manager/changed');
      await flush();
    }
    assert.equal(h.lifecycle.statusOf('general-configs').active, true);
    assert.equal(h.lifecycle.statusOf('mobile').state, 'waiting');
    if (path === 'injection') {
      await flush();
      fiber.state = 1;
      h.ctx.emit('internal/status', fiber, 0);
      await flush();
    }
    fiber.state = 3;
    gate.reject(new Error('startup failed'));
    if (path === 'injection') h.ctx.emit('internal/status', fiber, 1);
    await flush();
    assert.equal(h.lifecycle.statusOf('mobile').state, 'failed');
    assert.equal(h.lifecycle.statusOf('mobile').error, 'startup failed');
    assert.equal(states.filter(s => s === 'failed').length, 1);
    assert.deepEqual(h.writes, []);
  });
}

test('retry: explicit ON replaces only a failed fork after cleanup, never on a passive refresh', async t => {
  const h = makeHarness({ manager: { listPlugins: async () => [] } });
  t.after(() => h.lifecycle.disposeAll());
  let count = 0;
  interceptMobile(h, fork => {
    if (++count !== 1) return;
    fork.state = 3;
    fork.await = async () => { throw new Error('failed once'); };
  });
  await h.lifecycle.mountEnabled();
  await flush();
  h.ctx.emit('plugin-manager/changed');
  await flush();
  assert.equal(count, 1);
  assert.equal((await h.lifecycle.setEnabled('mobile', true)).state, 'active');
  assert.deepEqual(h.log, ['mount:mobile', 'mount:general-configs', 'unmount:mobile', 'mount:mobile']);
});

test('slow activation releases the toggle queue without giving up ownership', async t => {
  const h = makeHarness({ manager: { listPlugins: async () => [] } });
  const gate = Promise.withResolvers();
  h.lifecycle._activationTimeoutMs = 15;
  let calls = 0;
  interceptMobile(h, fork => {
    fork.state = 1;
    fork.await = () => { calls++; return gate.promise; };
  });
  t.after(async () => { gate.resolve(); await h.lifecycle.disposeAll(); });
  await h.lifecycle.mountEnabled();
  const slow = h.lifecycle.setEnabled('mobile', true);
  const sibling = h.lifecycle.setEnabled('general-configs', false);
  let timer;
  try {
    const result = await Promise.race([sibling, new Promise(resolve => { timer = setTimeout(resolve, 500); })]);
    assert.equal(result?.state, 'disabled', 'sibling blocked behind activation');
  } finally { clearTimeout(timer); }
  assert.equal((await slow).state, 'waiting');
  assert.equal(calls, 1);
  assert.equal(h.log.filter(x => x === 'mount:mobile').length, 1);
  await h.lifecycle.setEnabled('mobile', false);
  h.ctx.plugin = () => ({ state: 2, dispose() {} });
  assert.equal((await h.lifecycle.setEnabled('mobile', true)).state, 'active');
  gate.reject(new Error('obsolete activation'));
  await flush();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush() {
  await tick();
  await tick();
}

test('boot: confirmed empty inventory mounts the exclusive component', async (t) => {
  const h = makeHarness({ manager: { listPlugins: async () => [] } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');
  assert.equal(h.lifecycle.statusOf('mobile').unavailable, null);
  assert.deepEqual(h.log, ['mount:mobile', 'mount:general-configs']);
});

test('boot: absent plugin manager leaves the exclusive component unavailable without blocking others or touching preference', async (t) => {
  const h = makeHarness({ manager: undefined });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();

  const mobile = h.lifecycle.statusOf('mobile');
  assert.equal(mobile.enabled, true);
  assert.equal(mobile.active, false);
  assert.equal(mobile.state, 'unavailable');
  assert.equal(mobile.conflict, null);
  assert.equal(mobile.unavailable.reason, 'unavailable');
  assert.equal(mobile.unavailable.retryable, true);
  assert.match(mobile.unavailable.message, /pluginManager|inventory/i);

  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.log, ['mount:general-configs']);
  assert.deepEqual(h.writes, [], 'boot must never rewrite the user preference');
  assert.equal(h.prefs.get('mobile'), true);
});

test('boot: inventory naming the legacy plugin is a conflict, and the sibling still mounts', async (t) => {
  const h = makeHarness({
    manager: { listPlugins: async () => [{ moduleName: 'dsh-web-mobile', enabled: true }] },
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();

  const mobile = h.lifecycle.statusOf('mobile');
  assert.equal(mobile.state, 'conflict');
  assert.equal(mobile.active, false);
  assert.deepEqual(mobile.conflict.conflictingPlugins, ['dsh-web-mobile']);
  assert.equal(mobile.unavailable, null);
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.log, ['mount:general-configs']);
  assert.deepEqual(h.writes, []);
});

test('boot: a failing inventory is unavailable with the error reason, siblings mount', async (t) => {
  const h = makeHarness({
    manager: {
      listPlugins: async () => { throw new Error('plugins boom'); },
      listBundles: async () => { throw new Error('bundles boom'); },
    },
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();

  const mobile = h.lifecycle.statusOf('mobile');
  assert.equal(mobile.state, 'unavailable');
  assert.equal(mobile.unavailable.reason, 'error');
  assert.equal(mobile.unavailable.message, 'Plugin inventory failed.');
  assert.ok(!mobile.unavailable.message.includes('boom'), 'raw manager error must not reach status');
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.writes, []);
});

test('timeout at boot: late confirmed inventory mounts the exclusive component exactly once', async (t) => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const h = makeHarness({ manager: { listPlugins: () => slow }, timeoutMs: 20 });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();

  let mobile = h.lifecycle.statusOf('mobile');
  assert.equal(mobile.state, 'unavailable');
  assert.equal(mobile.unavailable.reason, 'timeout');
  assert.equal(mobile.active, false);
  assert.deepEqual(h.log, ['mount:general-configs']);

  release([]);
  await flush();
  mobile = h.lifecycle.statusOf('mobile');
  assert.equal(mobile.state, 'active');
  assert.equal(mobile.unavailable, null);
  assert.deepEqual(h.log, ['mount:general-configs', 'mount:mobile']);

  for (let i = 0; i < 20; i++) h.lifecycle.status();
  await flush();
  assert.deepEqual(h.log, ['mount:general-configs', 'mount:mobile'], 'late proof must not duplicate the mount');
  assert.equal(h.prefs.get('mobile'), true);
  assert.deepEqual(h.writes, []);
});

test('timeout at boot: late inventory naming the legacy plugin becomes a conflict and never mounts', async (t) => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const h = makeHarness({ manager: { listPlugins: () => slow }, timeoutMs: 20 });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable');

  release([{ moduleName: 'dsh-web-mobile', enabled: true }]);
  await flush();
  const mobile = h.lifecycle.statusOf('mobile');
  assert.equal(mobile.state, 'conflict');
  assert.equal(mobile.active, false);
  assert.deepEqual(mobile.conflict.conflictingPlugins, ['dsh-web-mobile']);
  assert.deepEqual(h.log, ['mount:general-configs']);
  assert.deepEqual(h.writes, []);
});

test('a superseded late result cannot unmount a component mounted by a newer probe', async (t) => {
  let releaseFirst;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  let calls = 0;
  const h = makeHarness({
    manager: {
      listPlugins: () => {
        calls += 1;
        return calls === 1 ? first : Promise.resolve([]);
      },
    },
    timeoutMs: 20,
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable');

  const toggled = await h.lifecycle.setEnabled('mobile', true);
  assert.equal(toggled.state, 'active');
  assert.equal(calls, 2);

  releaseFirst([{ moduleName: 'dsh-web-mobile', enabled: true }]);
  await flush();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active', 'stale late proof must be ignored');
  assert.deepEqual(h.log.filter((entry) => entry === 'mount:mobile'), ['mount:mobile']);
  assert.deepEqual(h.log.filter((entry) => entry === 'unmount:mobile'), []);
});

async function until(assertion) {
  for (let i = 0; i < 100; i++) {
    try {
      assertion();
      return;
    } catch {
      await tick();
    }
  }
  assertion();
}

test('late reload naming the legacy plugin unmounts only the exclusive component', async (t) => {
  let names = [];
  let calls = 0;
  const h = makeHarness({
    manager: {
      listPlugins: async () => {
        calls += 1;
        return names.map((moduleName) => ({ moduleName, enabled: true }));
      },
    },
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');
  assert.equal(calls, 1);

  names = ['dsh-web-mobile'];
  h.ctx.emit('plugin-manager/changed');
  h.ctx.emit('plugin-manager/changed');
  h.ctx.emit('plugin-manager/changed');
  await until(() => assert.equal(h.lifecycle.statusOf('mobile').state, 'conflict'));

  const mobile = h.lifecycle.statusOf('mobile');
  assert.equal(mobile.active, false);
  assert.equal(mobile.enabled, true, 'user preference stays intact');
  assert.deepEqual(mobile.conflict.conflictingPlugins, ['dsh-web-mobile']);
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.log.filter((e) => e === 'mount:mobile'), ['mount:mobile']);
  assert.deepEqual(h.log.filter((e) => e === 'unmount:mobile'), ['unmount:mobile']);
  assert.deepEqual(h.writes, []);
  assert.equal(calls, 2, 'a burst of change events coalesces into one revalidation');

  for (let i = 0; i < 50; i++) h.lifecycle.status();
  await flush();
  assert.equal(calls, 2, 'status polling never rescans the inventory');
  assert.deepEqual(h.log.filter((e) => e === 'unmount:mobile'), ['unmount:mobile']);
});

// listPlugins blocks the Host for up to a second; one plugin install emits a train of events.
test('events arriving while a probe runs share a single follow-up probe', async (t) => {
  let calls = 0;
  let release;
  const h = makeHarness({
    manager: {
      listPlugins: async () => {
        calls += 1;
        if (calls === 2) await new Promise((resolve) => { release = resolve; });
        return calls >= 3 ? [{ moduleName: 'dsh-web-mobile', enabled: true }] : [];
      },
    },
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  h.ctx.emit('plugin-manager/changed');
  await until(() => assert.equal(calls, 2));
  for (let i = 0; i < 4; i++) {
    h.ctx.emit('plugin-manager/changed');
    await tick();
  }
  release();
  await until(() => assert.equal(h.lifecycle.statusOf('mobile').state, 'conflict'));
  await flush();
  assert.equal(calls, 3, 'the running probe plus exactly one more');
});

test('late reload clearing the legacy plugin mounts the previously conflicted component once', async (t) => {
  let names = ['dsh-web-mobile'];
  const h = makeHarness({
    manager: { listPlugins: async () => names.map((moduleName) => ({ moduleName, enabled: true })) },
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'conflict');

  names = [];
  h.ctx.emit('plugin-manager/changed');
  await until(() => assert.equal(h.lifecycle.statusOf('mobile').state, 'active'));
  assert.deepEqual(h.log.filter((e) => e === 'mount:mobile'), ['mount:mobile']);
  assert.deepEqual(h.writes, []);
});

test('late reload does not resurrect a component the user disabled', async (t) => {
  let names = [];
  const h = makeHarness({
    manager: { listPlugins: async () => names.map((moduleName) => ({ moduleName, enabled: true })) },
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');

  await h.lifecycle.setEnabled('mobile', false);
  names = ['dsh-web-mobile'];
  h.ctx.emit('plugin-manager/changed');
  await flush();
  names = [];
  h.ctx.emit('plugin-manager/changed');
  await flush();

  assert.equal(h.lifecycle.statusOf('mobile').state, 'disabled');
  assert.deepEqual(h.log.filter((e) => e === 'mount:mobile'), ['mount:mobile']);
  assert.deepEqual(h.writes, [['mobile', false]], 'only the explicit user toggle writes preference');
});

test('explicit ON retries a previously rejected teardown before remounting', async t => {
  const h = makeHarness({ manager: { listPlugins: async () => [] } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  const first = h.lifecycle.forks.get('mobile');
  const dispose = first.dispose.bind(first);
  let attempts = 0;
  first.dispose = async () => {
    if (++attempts === 1) throw new Error('temporary cleanup failure');
    await dispose();
  };
  await h.lifecycle.setEnabled('mobile', false);
  const result = await h.lifecycle.setEnabled('mobile', true);
  assert.equal(attempts, 2);
  assert.equal(result.state, 'active');
  assert.deepEqual(h.log.filter(line => line.endsWith(':mobile')), ['mount:mobile', 'unmount:mobile', 'mount:mobile']);
});

test('failed teardown remains visible during inventory suspension', async t => {
  const h = makeHarness({ manager: { listPlugins: async () => [] } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  const first = h.lifecycle.forks.get('mobile');
  const dispose = first.dispose.bind(first);
  let attempts = 0;
  first.dispose = async () => {
    if (++attempts === 1) throw new Error('cleanup incomplete');
    await dispose();
  };
  h.ctx.get = () => undefined;
  h.ctx.emit('plugin-manager/changed');
  await Promise.resolve();
  await h.lifecycle.changes;
  const status = h.lifecycle.statusOf('mobile');
  assert.equal(status.error, 'cleanup incomplete');
  assert.equal(status.state, 'failed');
  assert.ok(status.unavailable);
  assert.equal(attempts, 1);
  assert.equal(h.lifecycle.statusOf('general-configs').active, true);
  assert.deepEqual(h.writes, []);
});

test('a rejected teardown cannot leave two owners after a retry', async (t) => {
  const h = makeHarness({ manager: { listPlugins: async () => [] } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  const first = h.lifecycle.forks.get('general-configs');
  const dispose = first.dispose.bind(first);
  let broken = true;
  first.dispose = async () => {
    if (broken) throw new Error('cleanup incomplete');
    await dispose();
  };
  const off = await h.lifecycle.setEnabled('general-configs', false);
  assert.equal(off.error, 'cleanup incomplete');
  const retry = await h.lifecycle.setEnabled('general-configs', true);
  assert.equal(h.log.filter(line => line === 'mount:general-configs').length, 1);
  assert.equal(retry.state, 'failed');
  assert.equal(h.lifecycle.statusOf('mobile').active, true);
  broken = false;
  assert.equal((await h.lifecycle.setEnabled('general-configs', false)).state, 'disabled');
  assert.equal(first.disposed, true);
  assert.equal((await h.lifecycle.setEnabled('general-configs', true)).state, 'active');
  assert.equal(h.log.filter(line => line === 'mount:general-configs').length, 2);
});

test('registry-only conflict clears after proven removal, not an unreadable registry', async t => {
  let probes = 0;
  const h = makeHarness({ manager: { listPlugins: async () => { probes++; return []; } } });
  t.after(() => h.lifecycle.disposeAll());
  const legacy = { name: 'dsh-web-mobile' };
  h.registry.set(legacy, { disposed: false });
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'conflict');
  const notify = async () => {
    h.ctx.emit('internal/status');
    h.ctx.emit('internal/service', 'other');
    await Promise.resolve();
    await h.lifecycle.changes;
  };
  h.ctx[Symbol.for('cordis.root')].registry = { entries() { throw new Error('unreadable'); } };
  await notify();
  assert.deepEqual(h.log, ['mount:general-configs']);
  h.ctx[Symbol.for('cordis.root')].registry = h.registry;
  h.registry.delete(legacy);
  await notify();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');
  assert.deepEqual(h.log, ['mount:general-configs', 'mount:mobile']);
  assert.equal(probes, 1);
  assert.deepEqual(h.writes, []);
});

test('registry-only removal cannot override positive inventory or a disabled preference', async t => {
  const h = makeHarness({ thinking: true, manager: { listPlugins: async () => [
    { moduleName: 'dsh-web-mobile', entryId: 'legacy', enabled: true },
  ] } });
  t.after(() => h.lifecycle.disposeAll());
  const legacy = { name: 'spig-dsh-thinking-provider' };
  h.registry.set(legacy, { disposed: false });
  await h.lifecycle.mountEnabled();
  await h.lifecycle.setEnabled('thinking-provider', false);
  h.registry.delete(legacy);
  h.ctx.emit('internal/status');
  await Promise.resolve();
  await h.lifecycle.changes;
  assert.equal(h.lifecycle.statusOf('mobile').state, 'conflict');
  assert.equal(h.lifecycle.statusOf('thinking-provider').state, 'disabled');
  assert.deepEqual(h.log, ['mount:general-configs']);
});

test('late legacy provider suspends only Thinking without changing user preferences', async (t) => {
  const h = makeHarness({ thinking: true, manager: { listPlugins: async () => [] } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('thinking-provider').state, 'active');
  h.registry.set({ name: 'spig-dsh-thinking-provider' }, { disposed: false });
  h.ctx.emit('internal/service');
  await until(() => assert.equal(h.lifecycle.statusOf('thinking-provider').active, false));
  assert.equal(h.lifecycle.statusOf('thinking-provider').state, 'conflict');
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.log.filter(line => line.startsWith('unmount:')), ['unmount:thinking-provider']);
  assert.deepEqual(h.writes, []);
});

test('legacy mounted late in the Cordis registry unmounts the exclusive component without rescanning inventory', async (t) => {
  let calls = 0;
  const h = makeHarness({
    manager: {
      listPlugins: async () => {
        calls += 1;
        return [];
      },
    },
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');
  assert.equal(calls, 1);

  // A legacy plugin mounts directly in the host after boot: the plugin
  // inventory does not change, but the live registry now proves it.
  h.registry.set({ name: 'dsh-web-mobile' }, { disposed: false, runtime: { name: 'dsh-web-mobile' } });
  h.ctx.emit('internal/service');
  await until(() => assert.equal(h.lifecycle.statusOf('mobile').state, 'conflict'));

  const mobile = h.lifecycle.statusOf('mobile');
  assert.equal(mobile.active, false);
  assert.equal(mobile.enabled, true);
  assert.deepEqual(mobile.conflict.conflictingPlugins, ['dsh-web-mobile']);
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.log.filter((e) => e === 'unmount:mobile'), ['unmount:mobile']);
  assert.deepEqual(h.writes, []);
  assert.equal(calls, 1, 'registry reactivity must not rescan the plugin inventory');
});

test('re-verification: toggling again after the inventory recovers mounts, while still unknown it stays unavailable', async (t) => {
  let impl = null;
  const h = makeHarness({
    manager: { listPlugins: (...args) => impl(...args) },
  });
  // listPlugins delegating to a null impl throws synchronously inside the
  // async boundary, which the detector must surface as unavailable/error.
  impl = async () => { throw new Error('inventory down'); };
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable');
  assert.equal(h.lifecycle.statusOf('mobile').unavailable.retryable, true);

  const stillDown = await h.lifecycle.setEnabled('mobile', true);
  assert.equal(stillDown.state, 'unavailable');
  assert.equal(stillDown.enabled, true);
  assert.deepEqual(h.log.filter((e) => e === 'mount:mobile'), []);

  impl = async () => [];
  const recovered = await h.lifecycle.setEnabled('mobile', true);
  assert.equal(recovered.state, 'active');
  assert.equal(recovered.unavailable, null);
  assert.deepEqual(h.log.filter((e) => e === 'mount:mobile'), ['mount:mobile']);
  assert.deepEqual(h.writes, [['mobile', true], ['mobile', true]], 'only explicit toggles write preference');

  const off = await h.lifecycle.setEnabled('mobile', false);
  assert.equal(off.state, 'disabled');
  assert.equal(off.unavailable, null);
});

test('isolation: without a plugin manager, non-Mobile legacy components keep historical semantics while Mobile is unavailable', async (t) => {
  const h = makeHarness({ manager: undefined, thinking: true });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();

  assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable');
  assert.equal(h.lifecycle.statusOf('thinking-provider').state, 'active', 'absent manager must not block the other components');
  assert.equal(h.lifecycle.statusOf('thinking-provider').unavailable, null);
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.log, ['mount:general-configs', 'mount:thinking-provider']);
  assert.deepEqual(h.writes, []);
});

test('isolation: a failing inventory does not block non-Mobile legacy components', async (t) => {
  const h = makeHarness({
    manager: {
      listPlugins: async () => { throw new Error('down'); },
      listBundles: async () => { throw new Error('down'); },
    },
    thinking: true,
  });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable');
  assert.equal(h.lifecycle.statusOf('thinking-provider').state, 'active');
});

test('isolation: a legacy proven in the registry still conflicts for non-Mobile components when the manager is absent', async (t) => {
  const h = makeHarness({ manager: undefined, thinking: true });
  t.after(() => h.lifecycle.disposeAll());
  h.registry.set({ name: 'spig-dsh-thinking-provider' }, { disposed: false, runtime: { name: 'spig-dsh-thinking-provider' } });
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('thinking-provider').state, 'conflict');
  assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable');
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.log, ['mount:general-configs']);
});

test('a fresh probe for another component cannot leave Mobile mounted on lost proof', async (t) => {
  let impl = async () => [];
  const h = makeHarness({ manager: { listPlugins: () => impl() }, thinking: true });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  await h.lifecycle.setEnabled('thinking-provider', false);
  impl = async () => { throw new Error('inventory down'); };
  await h.lifecycle.setEnabled('thinking-provider', true);
  assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable');
  assert.equal(h.lifecycle.statusOf('thinking-provider').state, 'active');
  assert.equal(h.prefs.get('mobile'), true);
  assert.ok(h.log.includes('unmount:mobile'));
});

test('losing exclusivity proof suspends an active Mobile; a later confirmation remounts it once', async (t) => {
  let impl = async () => [];
  const h = makeHarness({ manager: { listPlugins: (...args) => impl(...args) } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');

  impl = async () => { throw new Error('inventory down'); };
  h.ctx.emit('plugin-manager/changed');
  await until(() => assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable'));

  const suspended = h.lifecycle.statusOf('mobile');
  assert.equal(suspended.active, false);
  assert.equal(suspended.enabled, true, 'suspension never rewrites the preference');
  assert.equal(suspended.unavailable.reason, 'error');
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active', 'siblings are preserved');
  assert.deepEqual(h.log.filter((e) => e === 'unmount:mobile'), ['unmount:mobile']);
  assert.deepEqual(h.log.filter((e) => e === 'unmount:general-configs'), []);
  assert.deepEqual(h.writes, []);

  impl = async () => [];
  h.ctx.emit('plugin-manager/changed');
  await until(() => assert.equal(h.lifecycle.statusOf('mobile').state, 'active'));
  assert.deepEqual(h.log.filter((e) => e === 'mount:mobile'), ['mount:mobile', 'mount:mobile']);
  assert.deepEqual(h.writes, []);
});

test('re toggling Mobile while the fresh probe is unknown suspends it instead of keeping it mounted', async (t) => {
  let impl = async () => [];
  const h = makeHarness({ manager: { listPlugins: (...args) => impl(...args) } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'active');

  impl = async () => { throw new Error('inventory down'); };
  const toggled = await h.lifecycle.setEnabled('mobile', true);
  assert.equal(toggled.state, 'unavailable');
  assert.equal(toggled.active, false);
  assert.deepEqual(h.log.filter((e) => e === 'unmount:mobile'), ['unmount:mobile']);

  impl = async () => [];
  const recovered = await h.lifecycle.setEnabled('mobile', true);
  assert.equal(recovered.state, 'active');
  assert.deepEqual(h.log.filter((e) => e === 'mount:mobile'), ['mount:mobile', 'mount:mobile']);
});

test('boot: a disabled bundle cannot hide an explicitly active Mobile row', async (t) => {
  const h = makeHarness({ manager: { listBundles: async () => [{
    name: 'legacy-wrapper', enabled: false,
    rows: [{ moduleName: 'dsh-web-mobile', enabled: true }],
  }] } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').active, false);
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.writes, []);
});

test('boot: a malformed inventory payload leaves Mobile unavailable instead of mounting it', async (t) => {
  const h = makeHarness({ manager: { listPlugins: async () => [{ unexpected: true }] } });
  t.after(() => h.lifecycle.disposeAll());
  await h.lifecycle.mountEnabled();
  assert.equal(h.lifecycle.statusOf('mobile').state, 'unavailable');
  assert.equal(h.lifecycle.statusOf('mobile').active, false);
  assert.equal(h.lifecycle.statusOf('general-configs').state, 'active');
  assert.deepEqual(h.writes, []);
});
