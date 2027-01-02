import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHookRuntime, settle } from './fixtures/mini-react.mjs';

const bundleSource = readFileSync(
  new URL('../components/subscriptions/lib/client.js', import.meta.url),
  'utf8',
);

function createDocument() {
  const listeners = new Map();
  return {
    hidden: false,
    body: {},
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ type });
    },
    count(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function createWindow() {
  const listeners = new Map();
  return {
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent() { return true; },
  };
}

function loadSubscriptionsClient(react) {
  const patched = bundleSource.replace(
    'exports.apply = apply;',
    'exports.SpeedSelect = SpeedSelect; exports.createSpeedLoader = createSpeedLoader; exports.createSpeedSetter = createSpeedSetter; exports.invalidateAllSpeedState = invalidateAllSpeedState; exports.createCurrentModelReader = createCurrentModelReader; exports.SubscriptionUsageBadge = SubscriptionUsageBadge; exports.apply = apply;',
  );
  assert.notEqual(patched, bundleSource, 'bundle export marker must exist');
  const win = createWindow();
  let loaded = null;
  win.__ModuleLoader__ = { load(entry) { loaded = entry; } };
  new Function('window', patched)(win);
  assert.ok(loaded && typeof loaded.factory === 'function', 'client bundle registers factory');
  const exports = loaded.factory((specifier) => {
    if (specifier === 'react') return react;
    if (specifier === 'react/jsx-runtime') {
      return { jsx: react.createElement, jsxs: react.createElement, Fragment: Symbol.for('react.fragment') };
    }
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
      return { useDismissOnOutsidePointer() {} };
    }
    if (specifier === 'react-dom') return { createPortal(node) { return node; } };
    throw new Error(`unexpected require: ${specifier}`);
  });
  return { exports, win };
}

function fakeTimers() {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let nextId = 1;
  const intervals = new Map();
  globalThis.setInterval = (fn, ms) => {
    const id = nextId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => { intervals.delete(id); };
  return {
    size: () => intervals.size,
    count: (ms) => [...intervals.values()].filter((timer) => timer.ms === ms).length,
    tick(ms) {
      for (const timer of [...intervals.values()]) {
        if (timer.ms === ms) timer.fn();
      }
    },
    restore() {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    },
  };
}

function setup(t) {
  const runtime = createHookRuntime();
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const doc = createDocument();
  const { exports, win } = loadSubscriptionsClient(runtime.react);
  globalThis.document = doc;
  globalThis.window = win;
  const timers = fakeTimers();
  t.after(() => {
    runtime.unmount();
    timers.restore();
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
  return { runtime, exports, doc, win, timers };
}

test('SpeedSelect does not poll while hidden and reloads once on visibilitychange', async (t) => {
  const { runtime, exports, doc, timers } = setup(t);
  let loads = 0;
  const loadSpeed = async () => {
    loads += 1;
    return { visible: true, tier: 'standard', model: 'm' };
  };
  runtime.mount(exports.SpeedSelect, { loadSpeed, setSpeed: async () => true, t: (key) => key });
  await settle();
  assert.equal(loads, 1, 'mount reads once');
  assert.equal(timers.count(3000), 1, 'visible polling keeps the 3 s interval');
  doc.hidden = true;
  for (let i = 0; i < 10; i++) timers.tick(3000);
  await settle();
  assert.equal(loads, 1, 'interval ticks while hidden do not load');
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(loads, 2, 'becoming visible reads once immediately');
  timers.tick(3000);
  await settle();
  assert.equal(loads, 3, 'the interval keeps polling while visible');
  assert.equal(doc.count('visibilitychange'), 1);
  runtime.unmount();
  assert.equal(doc.count('visibilitychange'), 0, 'visibility listener removed on unmount');
  assert.equal(timers.size(), 0, 'polling interval cleared on unmount');
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(loads, 3, 'no read after unmount');
});

test('SubscriptionUsageBadge model polling skips hidden pages and resumes once on visibility', async (t) => {
  const { runtime, exports, doc, timers } = setup(t);
  let reads = 0;
  const read = async () => {
    reads += 1;
    return { provider: 'codex', model: 'm', servingAccount: 'a' };
  };
  runtime.mount(exports.SubscriptionUsageBadge, { rpc: undefined, currentModel: read, t: (key) => key });
  await settle();
  assert.equal(reads, 1, 'mount reads the model once');
  assert.equal(timers.count(3000), 1, 'model polling keeps the 3 s interval');
  doc.hidden = true;
  for (let i = 0; i < 10; i++) timers.tick(3000);
  await settle();
  assert.equal(reads, 1, 'model polling does not call while hidden');
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(reads, 2, 'becoming visible reads the model once immediately');
  timers.tick(3000);
  await settle();
  assert.equal(reads, 3, 'model polling continues while visible');
  runtime.unmount();
  assert.equal(doc.count('visibilitychange'), 0, 'all visibility listeners removed on unmount');
  assert.equal(timers.size(), 0, 'all badge intervals cleared on unmount');
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(reads, 3, 'no model read after unmount');
});

test('SubscriptionUsageBadge never calls setSelection with a new equivalent selection', async (t) => {
  const { runtime, exports, timers } = setup(t);
  let current = { provider: 'codex', model: 'm1', servingAccount: 'a' };
  let reads = 0;
  const read = async () => {
    reads += 1;
    return { ...current };
  };
  runtime.mount(exports.SubscriptionUsageBadge, { rpc: undefined, currentModel: read, t: (key) => key });
  await settle();
  const selection = () => runtime.state(1).value;
  const selectionUpdates = () => runtime.updates.filter((update) => update.index === 1).length;
  assert.equal(reads, 1);
  assert.equal(selection().model, 'm1');
  const first = selection();
  const updatesAfterFirst = selectionUpdates();
  assert.equal(updatesAfterFirst, 1);
  for (let i = 0; i < 3; i++) {
    timers.tick(3000);
    await settle();
    assert.equal(selection(), first, 'unchanged provider/model/servingAccount keeps identity');
  }
  assert.equal(selectionUpdates(), updatesAfterFirst, 'no redundant setSelection ran');
  current = { ...current, model: 'm2' };
  timers.tick(3000);
  await settle();
  assert.equal(selection().model, 'm2', 'a model change still updates the selection');
  assert.equal(selectionUpdates(), updatesAfterFirst + 1);
  current = { ...current, servingAccount: 'b' };
  timers.tick(3000);
  await settle();
  assert.equal(selection().servingAccount, 'b', 'a servingAccount change still updates the selection');
  assert.equal(selectionUpdates(), updatesAfterFirst + 2);
  current = { ...current, provider: 'claude' };
  timers.tick(3000);
  await settle();
  assert.equal(selection().provider, 'claude', 'a provider change still updates the selection');
  assert.equal(selectionUpdates(), updatesAfterFirst + 3);
  current = { ...current };
  timers.tick(3000);
  await settle();
  assert.equal(selectionUpdates(), updatesAfterFirst + 3, 'a new object with the same fields is ignored');
});

test('SubscriptionUsageBadge 15-minute refresh skips hidden pages and catches up when due on visibility', async (t) => {
  const { runtime, exports, doc, timers } = setup(t);
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  let statusCalls = 0;
  const rpc = {
    async call(_channel, endpoint) {
      if (endpoint === 'subscriptions-auth.status') statusCalls += 1;
      return { ok: true, value: { providers: {} } };
    },
  };
  runtime.mount(exports.SubscriptionUsageBadge, { rpc, currentModel: undefined, t: (key) => key });
  await settle();
  assert.equal(statusCalls, 1, 'visible mount refreshes immediately');
  now += 15 * 60 * 1000;
  doc.hidden = true;
  timers.tick(15 * 60 * 1000);
  await settle();
  assert.equal(statusCalls, 1, 'the interval refresh is skipped while hidden');
  now += 60 * 1000;
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(statusCalls, 2, 'becoming visible refreshes once when the deadline has passed');
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(statusCalls, 2, 'repeated visibility events do not refresh while fresh');
  now += 5 * 60 * 1000;
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(statusCalls, 2, 'not-due visibility changes do not refresh');
  now += 10 * 60 * 1000;
  timers.tick(15 * 60 * 1000);
  await settle();
  assert.equal(statusCalls, 3, 'the visible interval still refreshes at 15 minutes');
  runtime.unmount();
  assert.equal(doc.count('visibilitychange'), 0, 'refresh visibility listener removed on unmount');
});

test('SubscriptionUsageBadge never skips a visible 15-minute round because a tick came milliseconds early', async (t) => {
  const { runtime, exports, timers } = setup(t);
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
  let statusCalls = 0;
  const rpc = {
    async call(_channel, endpoint) {
      if (endpoint === 'subscriptions-auth.status') statusCalls += 1;
      return { ok: true, value: { providers: {} } };
    },
  };
  runtime.mount(exports.SubscriptionUsageBadge, { rpc, currentModel: undefined, t: (key) => key });
  await settle();
  // A late round followed by one on schedule is less than 15 minutes apart.
  for (const elapsed of [15 * 60 * 1000 + 40, 15 * 60 * 1000 - 40]) {
    now += elapsed;
    timers.tick(15 * 60 * 1000);
    await settle();
  }
  assert.equal(statusCalls, 3);
});

test('SubscriptionUsageBadge skips the initial refresh on a hidden page and runs it once visible', async (t) => {
  const { runtime, exports, doc, timers } = setup(t);
  doc.hidden = true;
  let statusCalls = 0;
  const rpc = {
    async call(_channel, endpoint) {
      if (endpoint === 'subscriptions-auth.status') statusCalls += 1;
      return { ok: true, value: { providers: {} } };
    },
  };
  runtime.mount(exports.SubscriptionUsageBadge, { rpc, currentModel: undefined, t: (key) => key });
  await settle();
  assert.equal(statusCalls, 0, 'hidden mount does not refresh');
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(statusCalls, 1, 'first visibility refreshes because no lookup has happened yet');
  assert.equal(doc.count('visibilitychange'), 1);
  runtime.unmount();
  assert.equal(timers.size(), 0);
});

test('createSpeedLoader skips speed RPC on non-Codex models and caches Codex speed for 30 s with instant setSpeed invalidation', async (t) => {
  const { runtime, exports, doc, timers } = setup(t);
  const realNow = Date.now;
  let now = 5_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });

  let current = { provider: 'deepseek', model: 'deepseek-v4' };
  let speedCalls = 0;
  let setSpeedCalls = 0;
  let tier = 'standard';
  const rpc = {
    async call(_channel, endpoint, payload) {
      if (endpoint === 'subscriptions-auth.speed') {
        speedCalls += 1;
        return { ok: true, value: { tier, fastModels: ['gpt-5.4', 'gpt-5.4-mini'] } };
      }
      if (endpoint === 'subscriptions-auth.setSpeed') {
        setSpeedCalls += 1;
        tier = payload.tier;
        return { ok: true, value: { ok: true } };
      }
      return { ok: true, value: {} };
    },
  };
  const models = () => ({ directoryFor: () => ({ load: async () => ({ current }) }) });
  const loadSpeed = exports.createSpeedLoader({ rpc }, models, 'sess-1');
  const setSpeed = exports.createSpeedSetter({ rpc }, 'sess-1', models);

  runtime.mount(exports.SpeedSelect, { loadSpeed, setSpeed, t: (key) => key });
  await settle();
  for (let i = 0; i < 5; i++) {
    now += 3000;
    timers.tick(3000);
    await settle();
  }
  assert.equal(speedCalls, 0, 'non-Codex session must fire zero subscriptions-auth.speed RPCs');

  // Switching to null/empty model also issues zero RPCs.
  current = null;
  now += 3000;
  timers.tick(3000);
  await settle();
  assert.equal(speedCalls, 0);

  // Switching to a Codex model triggers exactly 1 speed RPC; subsequent ticks within 30 s hit cache.
  current = { provider: 'codex', model: 'gpt-5.4' };
  now += 3000;
  timers.tick(3000);
  await settle();
  assert.equal(speedCalls, 1, 'switching to Codex loads speed once');
  const stateUpdatesAtFirstCodex = runtime.updates.filter((u) => u.index === 0).length;
  for (let i = 0; i < 8; i++) {
    now += 3000;
    timers.tick(3000);
    await settle();
  }
  assert.equal(speedCalls, 1, '8 idle ticks within 30 s reuse cached Codex speed without RPC');
  assert.equal(runtime.updates.filter((u) => u.index === 0).length, stateUpdatesAtFirstCodex, 'unchanged speed state skips redundant setState');

  // Switching Codex model invalidates immediately.
  current = { provider: 'codex', model: 'gpt-5.4-mini' };
  now += 3000;
  timers.tick(3000);
  await settle();
  assert.equal(speedCalls, 2, 'switching Codex model refetches speed immediately');

  // Calling setSpeed (e.g. via /fast) invalidates cache and notifies SpeedSelect immediately.
  assert.equal(await setSpeed('fast', 'gpt-5.4-mini'), true);
  await settle();
  assert.equal(setSpeedCalls, 1);
  assert.equal(speedCalls, 3, 'setSpeed invalidates cache and triggers immediate refresh');
  assert.equal(runtime.state(0).value.tier, 'fast');

  // Returning from hidden tab forces a fresh lookup.
  doc.hidden = true;
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  await settle();
  assert.equal(speedCalls, 4, 'visibilitychange forces a fresh Codex speed lookup');

  // After 30 s TTL expires, the next visible tick refreshes.
  now += 31_000;
  timers.tick(3000);
  await settle();
  assert.equal(speedCalls, 5, 'expired 30 s cache refreshes on the next visible tick');

  runtime.unmount();
  assert.equal(timers.size(), 0);
});

test('createCurrentModelReader caches servingAccount for 15 s and SubscriptionUsageBadge skips model polling when hidden', async (t) => {
  const { runtime, exports, win, timers } = setup(t);
  const realNow = Date.now;
  let now = 8_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });

  let current = { provider: 'codex', model: 'gpt-5.4' };
  let servingCalls = 0;
  const rpc = {
    async call(_channel, endpoint) {
      if (endpoint === 'subscriptions-auth.servingAccount') {
        servingCalls += 1;
        return { ok: true, value: { account: 'acc-1' } };
      }
      return { ok: true, value: {} };
    },
  };
  const models = () => ({ directoryFor: () => ({ load: async () => ({ current }) }) });
  const read = exports.createCurrentModelReader(models, 'sess-multi', rpc);
  const status = { providers: { codex: { accounts: [{ key: 'acc-1' }, { key: 'acc-2' }] } } };

  const first = await read(status);
  assert.equal(first.servingAccount, 'acc-1');
  assert.equal(servingCalls, 1);
  for (let i = 0; i < 4; i++) {
    now += 3000;
    const next = await read(status);
    assert.equal(next.servingAccount, 'acc-1');
  }
  assert.equal(servingCalls, 1, 'servingAccount reuses 15 s cache across idle 3 s reads');

  // Force refresh bypasses cache.
  await read(status, { force: true });
  assert.equal(servingCalls, 2);

  // Model change bypasses cache immediately.
  current = { provider: 'codex', model: 'gpt-5.4-mini' };
  await read(status);
  assert.equal(servingCalls, 3);

  // After 15 s TTL expires, servingAccount refreshes.
  now += 16_000;
  await read(status);
  assert.equal(servingCalls, 4);

  // Removing the cached servingAccount from status forces an immediate cache miss.
  const rotatedStatus = { providers: { codex: { accounts: [{ key: 'acc-2' }, { key: 'acc-3' }] } } };
  await read(rotatedStatus);
  assert.equal(servingCalls, 5, 'missing cached servingAccount must bypass 15 s TTL immediately');

  // When badge displayMode is hidden, SubscriptionUsageBadge registers zero 3 s model polls.
  win.localStorage = { getItem: (k) => (k === 'dsh.subscriptions.usageBadgeMode' ? 'hidden' : null), setItem() {} };
  let modelReads = 0;
  runtime.mount(exports.SubscriptionUsageBadge, {
    rpc: undefined,
    currentModel: async () => { modelReads += 1; return current; },
    t: (key) => key,
  });
  await settle();
  assert.equal(modelReads, 0, 'hidden displayMode skips initial model read');
  assert.equal(timers.count(3000), 0, 'hidden displayMode does not schedule 3 s model polling');
  runtime.unmount();
});

test('SpeedSelect forced invalidation during an in-flight poll never drops or re-seeds stale cache', async (t) => {
  const { runtime, exports } = setup(t);
  const realNow = Date.now;
  let now = 9_000_000;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });

  let speedCalls = 0;
  let releaseFirstSpeed;
  const firstSpeedGate = new Promise((r) => { releaseFirstSpeed = r; });
  let tier = 'standard';
  const rpc = {
    async call(_channel, endpoint, payload) {
      if (endpoint === 'subscriptions-auth.speed') {
        speedCalls += 1;
        const callNum = speedCalls;
        if (callNum === 1) await firstSpeedGate;
        return { ok: true, value: { tier: callNum === 1 ? 'standard' : tier, fastModels: ['gpt-5.4'] } };
      }
      if (endpoint === 'subscriptions-auth.setSpeed') {
        tier = payload.tier;
        return { ok: true, value: { ok: true } };
      }
      return { ok: true, value: {} };
    },
  };
  const models = () => ({ directoryFor: () => ({ load: async () => ({ current: { provider: 'codex', model: 'gpt-5.4' } }) }) });
  const loadSpeed = exports.createSpeedLoader({ rpc }, models, 'sess-race');
  const setSpeed = exports.createSpeedSetter({ rpc }, 'sess-race', models);

  runtime.mount(exports.SpeedSelect, { loadSpeed, setSpeed, t: (key) => key });
  await settle();
  assert.equal(speedCalls, 1, 'initial speed RPC is in flight');

  // While initial poll is in flight, /fast calls setSpeed -> invalidates cache & notifies SpeedSelect.
  assert.equal(await setSpeed('fast', 'gpt-5.4'), true);
  // Now release the stale first speed RPC.
  releaseFirstSpeed();
  await settle();
  await settle();

  assert.equal(speedCalls, 2, 'forced invalidation queued while inflight must trigger follow-up fetch');
  assert.equal(runtime.state(0).value.tier, 'fast', 'SpeedSelect must settle on post-change tier, not stale in-flight tier');

  // A subsequent cached read must also see fast (stale response must not have seeded cache).
  const cached = await loadSpeed();
  assert.equal(cached.tier, 'fast');
  assert.equal(speedCalls, 2);

  // Global invalidation (e.g. setCodexFast in Settings) clears cache and notifies all mounted SpeedSelects.
  tier = 'standard';
  exports.invalidateAllSpeedState(rpc);
  await settle();
  assert.equal(speedCalls, 3, 'invalidateAllSpeedState must trigger immediate reload');
  assert.equal(runtime.state(0).value.tier, 'standard');

  runtime.unmount();
});
