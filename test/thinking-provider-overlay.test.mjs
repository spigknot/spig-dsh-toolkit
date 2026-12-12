import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

function loadThinkingClient(reactStub) {
  const source = readFileSync(
    new URL('../components/thinking-provider/lib/client.js', import.meta.url),
    'utf8',
  );
  let loaded = null;
  const win = {
    __ModuleLoader__: {
      load(entry) { loaded = entry; },
    },
  };
  new Function('window', source.replace('exports.apply = apply;', 'exports.resolver = createModelDirectoryFaceResolver; exports.apply = apply;'))(win);
  assert.ok(loaded && typeof loaded.factory === 'function', 'client bundle registers factory');
  return loaded.factory((specifier) => {
    if (specifier === 'react') return reactStub;
    if (specifier === 'react/jsx-runtime') return { jsx: reactStub.createElement, jsxs: reactStub.createElement, Fragment: Symbol.for('react.fragment') };
    throw new Error(`unexpected require: ${specifier}`);
  });
}

test('composer sends addressed selections to the toolkit, ordinary sessions to the native directory', async () => {
  const mod = loadThinkingClient({ createElement() {} });
  const calls = [];
  const store = { getSnapshot: () => ({ current: null, routable: null }), subscribe: () => () => {} };
  const sessions = { binding: () => ({ session: { projections: { faceOf: () => store } } }),
    scope: () => ({ effect() {} }), subagentAddress: id => id === 'child' ? {} : undefined };
  const ctx = { get: () => sessions, on() {}, effect() {} };
  const directories = { directoryFor: id => ({ store, async select() {
    if (id === 'child') throw Error('model selection is unavailable for addressed subagent sessions');
    calls.push(id);
  } }) };
  const resolve = mod.resolver(ctx, directories, async (id, route) => { calls.push([id, route]); });
  const route = { provider: 'p', model: 'm' };
  assert.equal(await resolve('child').select(route), true);
  assert.equal(await resolve('root').select(route), true);
  assert.deepEqual(calls, [['child', route], 'root']);
});

test('shell.overlay migration slot renders without ReferenceError and receives the settings bridge', async () => {
  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_sub, snap) => snap(),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
  };
  const mod = loadThinkingClient(reactStub);
  const registered = new Map();
  const cleanups = [];
  const remoteSettings = {
    describe: async () => ({ ok: true, value: { namespaces: [] } }),
    mutate: async () => ({ ok: true, value: {} }),
  };
  const connection = {
    rpc: {
      async call() { return { ok: true, value: { entries: [] } }; },
    },
  };
  const locale = {
    bind: () => (k) => k,
    register: () => () => {},
    getSnapshot: () => ({ locales: [] }),
  };
  const slots = {
    inject(_name, cb) {
      const off = cb();
      if (typeof off === 'function') cleanups.push(off);
    },
    register(options, render) {
      registered.set(options.id ?? options.name, { options, render });
      return () => registered.delete(options.id ?? options.name);
    },
  };
  const services = {
    slots,
    connection,
    locale,
    remote: { pluginInventory: { async list() { return { ok: true, value: { entries: [] } }; } } },
    'remote.settings': remoteSettings,
  };
  const ctx = {
    get: (name) => services[name],
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    on() { return () => {}; },
    inject(_deps, cb) { if (typeof cb === 'function') cb(ctx); },
    plugin() {},
  };

  mod.apply(ctx, { sharedLocale: true });
  await new Promise((r) => setImmediate(r));

  const overlay = registered.get('thinking-effort-legacy-migration');
  assert.ok(overlay, 'shell.overlay migration slot should be registered');

  let element;
  assert.doesNotThrow(() => {
    element = overlay.render();
  }, 'rendering shell.overlay must not throw ReferenceError: observedSettings is not defined');
  assert.ok(element && typeof element.props?.settings === 'object' && element.props.settings !== null,
    'MigrationOverlayGate should receive the mounted settings bridge');

  for (const off of cleanups.reverse()) off();
});
