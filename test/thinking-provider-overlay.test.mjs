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
  new Function('window', source.replace('exports.apply = apply;', 'exports.ProviderOrderTab = ProviderOrderTab; exports.resolver = createModelDirectoryFaceResolver; exports.rememberProviders = rememberProviders; exports.reorderProviders = reorderProviders; exports.orderedProviders = orderedProviders; exports.visibleProviders = visibleProviders; exports.composerMenuRoom = composerMenuRoom; exports.apply = apply;'))(win);
  assert.ok(loaded && typeof loaded.factory === 'function', 'client bundle registers factory');
  return loaded.factory((specifier) => {
    if (specifier === 'react') return reactStub;
    if (specifier === 'react/jsx-runtime') return { jsx: reactStub.createElement, jsxs: reactStub.createElement, Fragment: Symbol.for('react.fragment') };
    throw new Error(`unexpected require: ${specifier}`);
  });
}

test('Thinking tab uses catalogue labels, supports A–Z and manual moves, and disposes cleanly', async () => {
  const mod = loadThinkingClient({createElement() {}});
  let tab;
  const cleanups = [];
  const locale = {register: () => () => {}, bind: () => key => key};
  const groups = [{id: 'a', name: 'Zulu'}, {id:'b',name:'Beta'}, {id:'c',name:'Alpha'}];
  const ctx = {inject() {}, get: key => key === 'locale' ? locale : {catalog: async () => ({ok:true, value:{groups}})},
    effect(fn) { const off = fn(); if (off) cleanups.push(off); }};
  try {
    mod.apply(ctx, {providerOrder: {}, registerSettingsTab(entry) {tab = entry; return () => {tab = null;};}});
    assert.equal(tab?.label, 'Model Picker');
    const { loadProviders } = tab.inject();
    const {rows} = await loadProviders();
    assert.deepEqual(rows.map(r => r.id), ['a','b','c']);
    const sorted = mod.reorderProviders(rows, 'az');
    assert.deepEqual(sorted.map(r => r.id), ['c','b','a']);
    assert.deepEqual(mod.reorderProviders(sorted, 'up', 1).map(r => r.id), ['b','c','a']);
    assert.deepEqual(mod.reorderProviders(sorted, 'down', 0).map(r => r.id), ['b','c','a']);
    assert.deepEqual(rows.map(r => r.id), ['a','b','c']);
  } finally { for (const off of cleanups.reverse()) off(); }
  assert.equal(tab, null);
});

test('provider order saves the new ranks immediately and retries a failed toggle', async () => {
  const rows = [{id:'a', name:'Zulu'}, {id:'b', name:'Beta'}, {id:'c', name:'Alpha'}];
  const state = [{rows}, 0, null, ''];
  let cursor, nodes, saved = { enabled:true, ids:[] }, fail = false;
  const { ProviderOrderTab } = loadThinkingClient({
    createElement(type, props, ...children) { nodes.push({type, props, children}); },
    useState() { const i = cursor++; return [state[i], value => { state[i] = value; }]; },
    useEffect() {}, useSyncExternalStore: () => saved,
  });
  const writes = [];
  const providerOrder = { async save(next) { writes.push(next); if (fail) throw Error('offline'); saved = next; } };
  const render = () => {
    nodes = []; cursor = 0;
    ProviderOrderTab({ providerOrder, t: key => key });
    assert.ok(!nodes.some(n => n.children.includes('apply')));
    return key => nodes.find(n => n.type === key || n.children.includes(key) || n.props?.['aria-label'] === key).props;
  };
  await render()('up: Beta').onClick();
  assert.deepEqual(saved.ids, ['b','a','c']);
  await render()('sort').onClick();
  assert.deepEqual(saved.ids, ['c','b','a']);
  fail = true;
  await render()('input').onChange({target:{checked:false}});
  assert.equal(saved.enabled, true);
  fail = false;
  await render()('retry').onClick();
  assert.deepEqual(saved, {enabled:false, ids:['c','b','a']});
  assert.equal(writes.length, 4);
});

test('provider order is stable across refreshes without mutating model or reasoning data', () => {
  const { orderedProviders } = loadThinkingClient({ createElement() {} });
  const native = Object.freeze(['b', 'z', 'a', 'c'].map(id => ({ id, models: [{id: 'same'}] })));
  const order = {enabled: true, ids: ['c', 'missing', 'b']};
  assert.equal(typeof orderedProviders, 'function');
  assert.deepEqual(orderedProviders(native, order).map(g => g.id), ['c', 'b', 'z', 'a']);
  assert.equal(orderedProviders([...native].reverse(), order)[0], native[3]);
  assert.equal(orderedProviders(native, {...order, enabled: false}), native);
  assert.equal(orderedProviders(native), native);
});

test('visibleProviders hides checked providers even when custom ordering is off', () => {
  const { visibleProviders } = loadThinkingClient({ createElement() {} });
  const native = Object.freeze(['b', 'z', 'a', 'c'].map(id => ({ id, models: [{id: 'same'}] })));
  assert.equal(typeof visibleProviders, 'function');
  assert.equal(visibleProviders(native), native);
  assert.equal(visibleProviders(native, { enabled: false, ids: ['c', 'b'], hidden: [] }), native);
  assert.deepEqual(visibleProviders(native, { enabled: false, ids: ['c', 'b'], hidden: ['z', 'missing'] }).map(g => g.id), ['b', 'a', 'c']);
  assert.deepEqual(visibleProviders(native, { enabled: true, ids: ['c', 'b'], hidden: ['b'] }).map(g => g.id), ['c', 'z', 'a']);
});

test('ProviderOrderTab Hide checkbox works independently of ordering and retries failures', async () => {
  const rows = [{id:'a', name:'Zulu'}, {id:'b', name:'Beta'}, {id:'c', name:'Alpha'}];
  const state = [{rows}, 0, null, ''];
  let cursor, nodes, saved = { enabled: false, ids: [] }, fail = false;
  const { ProviderOrderTab } = loadThinkingClient({
    createElement(type, props, ...children) { nodes.push({type, props, children}); },
    useState() { const i = cursor++; return [state[i], value => { state[i] = value; }]; },
    useEffect() {}, useSyncExternalStore: () => saved,
  });
  const writes = [];
  const providerOrder = { async save(next) { writes.push(next); if (fail) throw Error('offline'); saved = next; } };
  const render = () => {
    nodes = []; cursor = 0;
    ProviderOrderTab({ providerOrder, t: key => key });
    return key => nodes.find(n => n.type === key || n.children.includes(key) || n.props?.['aria-label'] === key).props;
  };
  const hideBeta = render()('hide: Beta');
  assert.equal(hideBeta.disabled, false);
  assert.equal(hideBeta.checked, false);
  await hideBeta.onChange({ target: { checked: true } });
  assert.deepEqual(saved, { enabled: false, ids: ['a', 'b', 'c'], hidden: ['b'] });
  assert.equal(render()('hide: Beta').checked, true);
  // Enabling custom order and sorting preserves hidden providers.
  await render()('input').onChange({ target: { checked: true } });
  assert.deepEqual(saved, { enabled: true, ids: ['a', 'b', 'c'], hidden: ['b'] });
  await render()('sort').onClick();
  assert.deepEqual(saved, { enabled: true, ids: ['c', 'b', 'a'], hidden: ['b'] });
  // Retrying a failed unhide sends the empty hidden array to clear it.
  fail = true;
  await render()('hide: Beta').onChange({ target: { checked: false } });
  assert.deepEqual(saved.hidden, ['b']);
  fail = false;
  await render()('retry').onClick();
  assert.deepEqual(saved, { enabled: true, ids: ['c', 'b', 'a'], hidden: [] });
  assert.equal(writes.length, 5);
});

test('only new IDs from the complete composer directory are appended, never when disabled', async () => {
  const { rememberProviders } = loadThinkingClient({createElement() {}});
  assert.equal(typeof rememberProviders, 'function');
  const calls = [];
  const store = {save: async payload => calls.push(payload)};
  const groups = [{id:'z'}, {id:'c'}, {id:'b'}];
  await rememberProviders(store, groups, {enabled:false, ids:[]});
  await rememberProviders(store, groups, {enabled:true, ids:['b', 'c', 'z']});
  await rememberProviders(store, groups, {enabled:true, ids:['c']});
  assert.deepEqual(calls, [{append:true, ids:['z','b']}]);
});

test('composer menu fits the visible area above its anchor, even with a shifted visual viewport', () => {
  const { composerMenuRoom } = loadThinkingClient({ createElement() {} });
  assert.equal(typeof composerMenuRoom, 'function');
  assert.equal(composerMenuRoom(428, { offsetTop: 100 }), '316px');
  assert.equal(composerMenuRoom(380), '368px');
  assert.equal(composerMenuRoom(5), '0px');
});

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

test('Slider search disables group toggle, model switch omits defaultEffort and skips same model, unset slider commits first level', () => {
  const source = readFileSync(new URL('../components/thinking-provider/lib/client.js', import.meta.url), 'utf8');
  let loaded = null;
  new Function('window', source.replace('exports.apply = apply;', 'exports.Slider = Slider; exports.apply = apply;'))({
    __ModuleLoader__: { load(entry) { loaded = entry; } },
  });
  let stateSlot = 0;
  const states = [true, 0, true, 'alpha', 'p'];
  const refs = [];
  let refSlot = 0;
  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useSyncExternalStore: (_sub, snap) => snap(),
    useState: (init) => {
      const idx = stateSlot++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useRef: (init) => {
      const idx = refSlot++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useLayoutEffect: () => {},
  };
  const { Slider } = loaded.factory((spec) => {
    if (spec === 'react') return reactStub;
    if (spec === 'react/jsx-runtime') return { jsx: reactStub.createElement, jsxs: reactStub.createElement, Fragment: Symbol.for('react.fragment') };
    throw new Error(`unexpected require: ${spec}`);
  });
  const walk = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (pred(node)) out.push(node);
    for (const child of node.children ?? []) walk(child, pred, out);
    return out;
  };
  const groups = [
    { id: 'p', name: 'P', models: [
      { id: 'a', name: 'Alpha A', reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }] } },
      { id: 'b', name: 'Alpha B', reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
    ] },
  ];
  const calls = [];
  const directory = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', error: null, pending: null, current: { provider: 'p', model: 'a' }, groups }),
  };
  const render = () => {
    stateSlot = 0;
    refSlot = 0;
    return Slider({ directory, load: () => {}, select: async (sel) => { calls.push(sel); }, t: (k) => k });
  };

  const tree = render();
  // 1. Group toggle is disabled while searching and clicking it does not change expandedModelGroup.
  const groupToggle = walk(tree, (n) => n.type === 'button' && n.props['aria-expanded'] === true && n.props.disabled === true)[0];
  assert.ok(groupToggle, 'group toggle must be disabled during search');
  groupToggle.props.onClick();
  assert.equal(states[4], 'p', 'clicking disabled group toggle during search must not mutate expandedModelGroup');

  // 2. Clicking current model A does not invoke select; clicking B omits defaultEffort.
  const options = walk(tree, (n) => n.type === 'button' && n.props.role === 'option');
  options[0].props.onClick();
  assert.deepEqual(calls, [], 're-clicking current model must not call select');
  options[1].props.onClick();
  assert.deepEqual(calls, [{ provider: 'p', model: 'b' }], 'switching model must omit defaultEffort');

  // 3. Unset slider (no defaultEffort, no reasoningEffort) shows label in panel header and commits first level on click.
  calls.length = 0;
  states[2] = false;
  states[3] = '';
  const tree2 = render();
  const range = walk(tree2, (n) => n.type === 'input' && n.props['data-seat-input'] === 'true')[0];
  assert.equal(range.props['data-seat-unset'], 'true');
  const headerText = walk(tree2, (n) => n.props?.['data-seat-reasoning'] === 'true')[0].children.map((c) => c?.children?.join('')).join(' ');
  assert.match(headerText, /seatFollowDefault/u, 'panel header must show follow-default status when unset');
  range.props.onPointerDown();
  range.props.onClick({ currentTarget: { value: '0' } });
  assert.deepEqual(calls, [{ provider: 'p', model: 'a', reasoningEffort: 'off' }], 'clicking first level on unset slider must commit efforts[0]');
});
