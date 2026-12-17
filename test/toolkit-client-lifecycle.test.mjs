import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

function factory(file, name) {
  const source = readFileSync(new URL(`../src/client/${file}-client.js`, import.meta.url), 'utf8');
  return new Function(`${source}\nreturn ${name}`)();
}
const react = { createElement: (type, props, ...children) => ({type, props, children}), useState: value => [value, () => {}], useCallback: fn => fn, useEffect() {} };
const active = id => ({id, title: id, description: '', enabled: true, active: true});
function harness(ids = [], pending = {}, overrides = {}) {
  const slots = new Map(), locales = new Set(), calls = [], resources = [];
  let components = ids.map(active);
  const connection = {rpc: { async call(_, method, payload) {
    calls.push(method);
    if (typeof pending[method] === 'function') return pending[method](payload);
    if (pending[method]?.length) return pending[method].shift();
    return {ok: true, value: {components, settings: {sidebarBottom: {}}}};
  }}};
  const dictionaries = new Map();
  const locale = {bind: ns => key => dictionaries.get(ns)?.['pt-BR']?.[key] ?? key, register(ns, dict) {
    dictionaries.set(ns, dict);
    assert.ok(!locales.has(ns), `already registered ${ns}`); locales.add(ns); return () => locales.delete(ns);
  }};
  function context() {
    const cleanups = [];
    const ctx = { locale, get: name => ({locale, connection})[name], effect(fn, label) { if (label?.startsWith('spig: ')) return; /* DOM-only search effects */ const off = fn(); if (off) cleanups.push(off); },
      slots: { inject: (_, cb) => ctx.effect(cb), register(options, component) {
        const key = options.id ?? options.key ?? options.name; slots.set(key, {options, component}); return () => slots.delete(key);
      }}, plugin(def) { const child = context(); def.apply(child); cleanups.push(child.dispose); return child; },
      dispose() { while (cleanups.length) cleanups.pop()(); }, inject() {} };
    return ctx;
  }
  const root = context();
  factory('toolkit','createToolkitClient')(() => react, {
    'session-search': () => ({apply(ctx) {ctx.effect(() => {resources.push('search'); return () => resources.splice(resources.indexOf('search'), 1);});}}),
    'general-configs': factory('general-configs','createGeneralConfigsClient'),
    'subagent-selection': factory('subagent-selection','createSubagentSelectionClient'),
    'thinking-provider': () => ({ Slider() {}, mountSelectorLocale(ctx) {ctx.effect(() => locale.register('selector')); return locale.bind('selector');}, apply(ctx, {sharedLocale}) {
      assert.ok(sharedLocale); ctx.effect(() => { resources.push('composer'); return () => resources.pop(); });
    }}),
    ...overrides,
  }).apply(root);
  const list = slots.get('spig-dsh-toolkit');
  const {controller} = list.options.inject();
  const tabs = () => controller.settingsTabs.getSnapshot().map(tab => tab.id);
  return { slots, locales, calls, list, resources, tabs, dispose: root.dispose, async status(...rows) {components = rows; await controller.refresh();} };
}

test('the Installed page renders one switch for every registry row, including general settings', async () => {
  const h = harness();
  await h.status(...['general-configs','subagent-selection','other'].map(id => ({...active(id), enabled:false, active:false})));
  const switches = [];
  function visit(node) {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === 'object') {
      if (typeof node.type === 'function') visit(node.type(node.props));
      else { if (node.props?.role === 'switch') switches.push(node.props['aria-label']); visit(node.children); }
    }
  }
  visit(h.list.component(h.list.options.inject()));
  assert.deepEqual(switches, ['Configurações gerais','Seleção de subagentes','other']);
  h.dispose();
});

test('settings shortcuts open the single toolkit entry, never a removed section', async t => {
  const h = harness();
  const clicked = [];
  const labels = ['Spig Toolkit', 'Modelo e raciocínio dos subagentes'];
  const doc = globalThis.document;
  t.after(() => { if (doc) globalThis.document = doc; else delete globalThis.document; h.dispose(); });
  globalThis.document = {querySelectorAll(selector) {
    assert.equal(selector, '[data-shortcut-modal="settings"] nav button');
    return labels.map(textContent => ({textContent, click: () => clicked.push(textContent)}));
  }};
  await h.status(...['spig-toolkit', 'spig-subagent-selection'].map((settingsSectionId,i) => ({...active(i ? 'subagent-selection' : 'general-configs'),settingsSectionId})));
  function clickLinks(node) {
    if (Array.isArray(node)) node.forEach(clickLinks);
    else if (node?.children) {
      if (node.type === 'button' && node.children.includes('Abrir configurações')) node.props.onClick();
      else clickLinks(node.children);
    }
  }
  clickLinks(h.list.component(h.list.options.inject()));
  // General Configs has no page anymore; the subagent shortcut opens the toolkit entry on its tab.
  assert.deepEqual(clicked, ['Spig Toolkit']);
  const page = h.slots.get('spig-toolkit');
  assert.ok(page.component({...page.options.inject()}), 'toolkit page renders');
});

function deferred() { let resolve; const promise = new Promise(r => {resolve = r;}); return {promise, resolve}; }
const tick = () => new Promise(resolve => setImmediate(resolve));
test('a late status response cannot reactivate a component after a newer snapshot or disposal', async () => {
  for (const dispose of [false, true]) {
    const slow = deferred();
    const h = harness([], {'spig-toolkit.status': [slow.promise]});
    if (dispose) h.dispose(); else await h.status();
    slow.resolve({ok:true, value:{components:[active('general-configs')]}});
    await tick();
    assert.ok(!h.slots.has('settings.launcher'));
    h.dispose();
  }
});

test('a remounted host starts a new revision sequence; delayed replies cannot resurrect the previous host', async t => {
  const old = deferred();
  const h = harness([], {'spig-toolkit.status': [old.promise]});
  t.after(h.dispose);
  const {controller} = h.list.options.inject();
  const before = {instanceId:'first',revision:8,components:[active('session-search')]};
  controller.applyStatus(before);
  assert.deepEqual(h.resources, ['search']);
  controller.applyStatus({instanceId:'second',revision:1,components:[]});
  assert.deepEqual(h.resources, []);
  old.resolve({ok:true,value:{...before,revision:9}});
  await tick();
  controller.applyStatus({...before,revision:10});
  assert.deepEqual(h.resources, []);
});

test('server revision wins over request order and stale RPCs cannot poison the next push', async t => {
  const slow = deferred();
  const h = harness([], {'spig-toolkit.status': [slow.promise, {ok:true,value:{instanceId:'A',revision:2,components:[]}}]});
  t.after(h.dispose);
  const {controller} = h.list.options.inject();
  await controller.refresh();
  slow.resolve({ok:true,value:{instanceId:'A',revision:3,components:[active('session-search')]}});
  await tick();
  assert.deepEqual(h.resources, ['search']);
  controller.applyStatus({instanceId:'A',revision:2,components:[]});
  assert.deepEqual(h.resources, ['search']);
  controller.applyStatus({instanceId:'A',revision:4,components:[]});
  assert.deepEqual(h.resources, []);
});

test('the settings gear has no toggle: it follows General Configs and never reads a preference', async () => {
  const h = harness();
  await h.status(active('general-configs'));
  assert.ok(h.slots.has('settings.launcher'), 'gear is always on while General Configs is active');
  assert.equal(h.slots.get('settings.launcher').options.priority, -100);
  await h.status();
  assert.deepEqual([...h.slots.keys()].sort(), ['spig-dsh-toolkit', 'spig-toolkit']);
  assert.equal(h.calls.includes('spig-general.get'), false);
  h.dispose();
});

test('the toolkit owns one Settings entry whose tabs follow active components in a fixed order', async () => {
  const h = harness();
  const section = h.slots.get('spig-toolkit');
  assert.equal(section.options.name, 'settings.section');
  assert.deepEqual(h.tabs(), []);
  const archive = {apply(ctx, host) { ctx.effect(() => host.registerSettingsTab({id: 'archive', order: 40, label: 'Archive', component: () => null})); }};
  const compaction = {apply(ctx, host) { ctx.effect(() => host.registerSettingsTab({id: 'compaction', order: 20, label: 'Compaction', component: () => null})); }};
  const h2 = harness([], {}, {'archive-manager': () => archive, 'compaction-selector': () => compaction});
  await h2.status(active('archive-manager'), active('subagent-selection'), active('compaction-selector'));
  assert.deepEqual(h2.tabs(), ['compaction', 'subagent', 'archive']);
  assert.ok(![...h2.slots.values()].some(entry => entry.options.name === 'settings.section' && entry.options.id !== 'spig-toolkit'), 'no component registers its own Settings entry');
  await h2.status(active('archive-manager'));
  assert.deepEqual(h2.tabs(), ['archive']);
  h.dispose(); h2.dispose();
});

test('Thinking lists the mounted Subscriptions routes even without models, but never requires the module', async t => {
  const groups = [{id:'opengateway', name:'OpenGateway'}, {id:'codex', name:'My Codex'}];
  let catalogAvailable = true;
  function client(id) {
    let mod;
    const source = readFileSync(new URL(`../components/${id}/lib/client.js`, import.meta.url), 'utf8');
    new Function('window', source)({__ModuleLoader__: {load(entry) {
      mod = entry.factory(key => key === 'react' ? {...react, forwardRef: fn => fn} : {});
    }}});
    return () => ({...mod, apply(ctx, options) {
      const get = ctx.get;
      ctx.get = key => key === 'remote.session' ? {modelCatalog: async () => catalogAvailable ? {ok:true, value:{groups}} : {ok:false}} : get(key);
      const effect = ctx.effect;
      ctx.effect = (fn, label) => label?.endsWith('settings panel breathing room') ? undefined : effect(fn, label);
      mod.apply(ctx, options);
    }});
  }
  const thinking = active('thinking-provider'), subscriptions = active('subscriptions');
  const factories = {'thinking-provider': client('thinking-provider')};
  const h = harness([], {}, {...factories, subscriptions:client('subscriptions')});
  t.after(h.dispose);
  const tab = instance => instance.list.options.inject().controller.settingsTabs.getSnapshot().find(entry => entry.id === thinking.id);
  const load = async instance => (await tab(instance).inject().loadProviders()).rows;
  await h.status(thinking, {...subscriptions, enabled:false, active:false});
  assert.deepEqual(await load(h), groups);
  const original = tab(h);
  await h.status(thinking, subscriptions);
  const rows = await load(h);
  assert.deepEqual(rows.map(row => row.id).sort(), ['opengateway','codex','claude','antigravity','muse','grok','copilot','spig-commandcode','spig-opencode','spig-opengateway'].sort());
  assert.equal(rows.find(row => row.id === 'codex').name, 'My Codex');
  assert.equal(rows.find(row => row.id === 'spig-opengateway').name, 'OpenGateway');
  catalogAvailable = false;
  const partial = await tab(h).inject().loadProviders();
  assert.equal(partial.partial, true);
  assert.equal(partial.rows.length, 9);
  assert.ok(partial.rows.every(row => row.subscription));
  await h.status(thinking, {...subscriptions, enabled:false, active:false});
  await assert.rejects(load(h), /Não foi possível carregar os providers/);
  catalogAvailable = true;
  await h.status(thinking, {...subscriptions, conflict:{message:'duplicate'}});
  assert.deepEqual(await load(h), groups);
  assert.equal(tab(h), original, 'changing Subscriptions does not remount Thinking');
  const missing = harness([], {}, factories);
  t.after(missing.dispose);
  await missing.status(thinking, subscriptions);
  assert.deepEqual(await load(missing), groups);
  assert.ok([...h.calls,...missing.calls].every(method => method === 'spig-toolkit.status'));
});

test('Thinking tab and composer share the confirmed order, never the unsaved draft', async t => {
  let options;
  const snapshot = providerOrder => ({components: [active('thinking-provider')], providerOrder});
  const save = [];
  const h = harness([], {'spig-toolkit.setProviderOrder': payload => {
    save.push(payload);
    return {ok:true, value:snapshot(payload)};
  }}, {'thinking-provider': () => ({mountSelectorLocale() {}, apply(ctx, args) {options = args;}})});
  t.after(h.dispose);
  await h.status(active('thinking-provider'));
  const order = options.providerOrder;
  assert.ok(order);
  const draft = {enabled:true, ids:['z','a']};
  const pending = order.save(draft);
  assert.equal(order.getSnapshot().enabled, false);
  await pending;
  assert.deepEqual(order.getSnapshot(), draft);
  const incoming = {enabled:false, ids:['a','z']};
  h.list.options.inject().controller.applyStatus(snapshot(incoming));
  assert.deepEqual(order.getSnapshot(), incoming);
  assert.deepEqual(save, [draft]);
  assert.equal(typeof options.registerSettingsTab, 'function');
});

test('the independent search client mounts once and tears down without general configs', async () => {
  const h = harness();
  await h.status(active('session-search'));
  assert.deepEqual(h.resources, ['search']);
  assert.ok(!h.locales.has('settings.spigGeneralConfigs'));
  await h.status(active('session-search'), active('general-configs'));
  await h.status(active('general-configs'));
  assert.deepEqual(h.resources, []);
  assert.ok(h.locales.has('settings.spigGeneralConfigs'));
  h.dispose();
});

test('suppress only the adjacent healthy, sole toolkit orchestrator row in its own panel', async () => {
  const h = harness();
  assert.ok(!h.list.component(h.list.options.inject()).children.some(child => child?.type === 'style'));
  await h.status(active('other'));
  const tree = h.list.component(h.list.options.inject());
  assert.equal(tree.props['data-spig-toolkit-components'], '');
  const css = tree.children.find(child => child?.type === 'style')?.children.join('').trim();
  assert.ok(css);
  const [selector, rule] = css.split('{');
  assert.equal(selector.trim(), 'section[data-plugin-config]:has([data-spig-toolkit-components]) + section[data-plugin-rows]:has(> ul > li[data-plugin-row="include:spig-dsh-toolkit"]:only-child):not(:has([data-state="failed"], [data-state="off"], [role="alert"], input[type="search"], [data-plugin-runtime-error], [data-package-meta-error]))');
  assert.match(rule, /^\s*display:\s*none;?\s*\}$/);
  h.dispose();
});

test('optional settings and selector locales follow active components independently', async () => {
  const h = harness();
  await h.status();
  assert.deepEqual([...h.slots.keys()].sort(), ['spig-dsh-toolkit', 'spig-toolkit']);
  assert.equal(h.calls.includes('spig-general.get'), false);
  assert.deepEqual([...h.locales], ['settings.spigToolkit']);
  await h.status(active('subagent-selection'));
  assert.deepEqual(h.tabs(), ['subagent']);
  assert.ok(!h.locales.has('selector'));
  assert.ok(!h.slots.has('settings.launcher'));
  await h.status(active('thinking-provider'), active('subagent-selection'), active('general-configs'));
  assert.deepEqual(h.resources, ['composer']);
  assert.ok(h.slots.has('settings.launcher'));
  await h.status(active('thinking-provider'));
  assert.deepEqual(h.tabs(), []);
  assert.ok(!h.slots.has('settings.launcher'));
  assert.ok(h.locales.has('selector'));
  await h.status({...active('thinking-provider'), conflict: {message:'duplicate'}});
  assert.deepEqual(h.resources, []);
  assert.deepEqual([...h.locales], ['settings.spigToolkit']);
  h.dispose();
});

test('spontaneous host status events mount and unmount UI without refresh(), ignore stale revisions, and resync on reconnect', async (t) => {
  const sources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      sources.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type, data) {
      for (const fn of this.listeners.get(type) ?? []) fn({ data: typeof data === 'string' ? data : JSON.stringify(data) });
    }
    close() {
      this.closed = true;
      this.listeners.clear();
    }
  }
  const prevEventSource = globalThis.EventSource;
  globalThis.EventSource = FakeEventSource;
  t.after(() => {
    if (prevEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevEventSource;
  });

  const h = harness([]);
  t.after(() => h.dispose());
  await tick();

  assert.equal(sources.length, 1, 'client should open one EventSource for /api/spig-toolkit.events');
  assert.equal(sources[0].url, '/api/spig-toolkit.events');
  const callsAfterBoot = h.calls.length;

  // Host dependency arrives: spontaneous push transitions session-search from waiting -> active without refresh().
  sources[0].emit('status', { revision: 2, components: [active('session-search')] });
  assert.deepEqual(h.resources, ['search'], 'UI mounts once on spontaneous activation');
  assert.equal(h.calls.length, callsAfterBoot, 'no extra refresh() RPC needed');

  // Stale revision must be ignored.
  sources[0].emit('status', { revision: 1, components: [{ ...active('session-search'), active: false, state: 'waiting' }] });
  assert.deepEqual(h.resources, ['search'], 'stale revision cannot tear down active UI');

  // Host dependency disappears: spontaneous push transitions active -> waiting without refresh().
  sources[0].emit('status', { revision: 3, components: [{ ...active('session-search'), active: false, state: 'waiting' }] });
  assert.deepEqual(h.resources, [], 'UI unmounts when dependency disappears');
  assert.equal(h.calls.length, callsAfterBoot, 'no extra refresh() RPC needed');

  // Reconnect triggers one snapshot read.
  sources[0].emit('error', {});
  sources[0].emit('open', {});
  await tick();
  assert.equal(h.calls.length, callsAfterBoot + 1, 'reconnect reads snapshot once');

  h.dispose();
  assert.equal(sources[0].closed, true, 'disposing client closes EventSource');
});

test('disabled Thinking factory is not loaded for native settings pickers', async () => {
  let loads=0;
  const h=harness([],{}, {'thinking-provider':()=>{loads++;throw new Error('optional module unavailable');}});
  await h.status(active('subagent-selection'),active('general-configs'));
  assert.equal(loads,0);
  assert.deepEqual(h.tabs(), ['subagent']);
  assert.ok(h.slots.has('settings.launcher'));
  h.dispose();
});