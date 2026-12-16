import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const snapshot = on => ({ components: [{ id: 'archive-manager', enabled: on, active: on }] });
const tick = () => new Promise(resolve => setImmediate(resolve));

async function mountArchive(t) {
  const slots = new Map(), requests = [], registrations = [];
  let entry;
  const window = { __ModuleLoader__: { load(value) { entry = value; } } };
  function fetch(url, { signal }) {
    const request = Promise.withResolvers();
    requests.push({ url, signal, ...request });
    return request.promise;
  }
  new Function('window', 'fetch', bundle)(window, fetch);
  const selections = [];
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: 'spig-archive-manager' }) },
    selectPanel: value => selections.push(value),
  };
  const locale = { bind: () => key => key, register: () => () => {} };
  const connection = { rpc: { call: async () => ({ ok: true, value: snapshot(true) }) } };
  function context() {
    const clean = [];
    const ctx = {
      locale, get: key => ({ locale, connection, layout })[key], on: () => () => {},
      effect(fn) { const off = fn(); if (typeof off === 'function') clean.push(off); },
      slots: {
        inject: (_, fn) => ctx.effect(fn),
        register(opts) {
          const key = opts.name;
          registrations.push(key);
          slots.set(key, opts);
          const off = () => { if (slots.get(key) === opts) slots.delete(key); };
          clean.push(off);
          return off;
        },
      },
      plugin(plugin) { const child = context(); clean.push(child.dispose); plugin.apply(child); return child; },
      dispose() { while (clean.length) clean.pop()(); },
    };
    return ctx;
  }
  async function mount() {
    const root = context();
    t.after(() => root.dispose());
    const react = {
      createElement: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
      useState: value => [typeof value === 'function' ? value() : value, () => {}],
      useEffect() {}, useRef: current => ({ current }), useSyncExternalStore: (_, get) => get(),
    };
    entry.factory(() => react).apply(root);
    await tick();
    return { root, controller: slots.get('plugins.bundle.config').inject().controller };
  }
  function respond(request, sidebarEntry) {
    assert.equal(request.url, '/api/spig-archive.getSettings');
    request.resolve({ ok: true, json: async () => ({ result: { ok: true, value: { settings: { sidebarEntry } } } }) });
  }
  return { ...await mount(), mount, respond, requests, slots, selections, registrations };
}

for (const freshClient of [false, true]) for (const failed of [false, true]) test(`Archive waits for a ${failed ? 'rejected' : 'successful'} write across ${freshClient ? 'client' : 'component'} remount`, async t => {
  const { root, controller, mount, respond, requests, slots } = await mountArchive(t);
  respond(requests.shift(), false);
  await tick();
  const tab = controller.settingsTabs.getSnapshot().find(tab => tab.id === 'archive');
  const queue = [tab.component(tab.inject())];
  while (queue.length && queue[0]?.props?.['data-spig-archive-setting'] !== 'sidebar-entry') {
    queue.push(...(queue.shift()?.children ?? []));
  }
  queue[0].props.onChange({ target: { checked: true } });
  await tick();
  const write = requests.shift();
  assert.equal(write.url, '/api/spig-archive.updateSettings');
  controller.applyStatus(snapshot(false));
  controller.applyStatus(snapshot(true)); // intermediate mount disposed while waiting
  controller.applyStatus(snapshot(false));
  if (freshClient) { root.dispose(); await mount(); }
  else controller.applyStatus(snapshot(true));
  await tick();
  assert.equal(requests.length, 0, 'must not read pre-commit settings');
  if (failed) write.reject(new Error('offline'));
  else write.resolve({ ok: true, json: async () => ({ result: { ok: true, value: { settings: { sidebarEntry: true } } } }) });
  await tick();
  assert.equal(requests.length, 1, 'only the surviving mount may read settings');
  respond(requests.shift(), !failed);
  await tick();
  assert.equal(slots.has('sidebar.panellist'), !failed);
  assert.equal(slots.has('main'), !failed);
});

test('Archive waits for current settings on remount even if the previous sidebar was enabled', async t => {
  const { root, controller, respond, requests, slots, selections, registrations } = await mountArchive(t);
  respond(requests.shift(), true);
  await tick();
  assert.ok(slots.has('sidebar.panellist') && slots.has('main'));
  function remount() {
    controller.applyStatus(snapshot(false));
    assert.ok(!slots.has('sidebar.panellist') && !slots.has('main'));
    registrations.length = 0;
    controller.applyStatus(snapshot(true));
    assert.ok(controller.settingsTabs.getSnapshot().some(tab => tab.id === 'archive'));
    assert.deepEqual(registrations, [], 'no sidebar slots before fresh settings');
    assert.equal(requests.length, 1);
    return requests.shift();
  }
  const stale = remount();
  assert.equal(stale.signal.aborted, false);
  const current = remount();
  assert.equal(stale.signal.aborted, true);
  assert.equal(current.signal.aborted, false);
  respond(stale, true);
  await tick();
  assert.deepEqual(registrations, []);
  current.reject(new Error('offline'));
  await tick();
  assert.deepEqual(registrations, []);
  assert.deepEqual(selections, [], 'unknown preference must not close the active panel');
  respond(remount(), false);
  await tick();
  assert.deepEqual(selections, [null], 'confirmed disabled preference closes Archive');
  assert.deepEqual(registrations, []);
  respond(remount(), true);
  await tick();
  assert.deepEqual(registrations.sort(), ['main', 'sidebar.panellist']);
  root.dispose();
  assert.equal(slots.size, 0);
});
