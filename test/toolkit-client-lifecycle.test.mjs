import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

function factory(file, name) {
  const parts = file === 'general-configs' ? ['general-configs/settings-gear', 'general-configs/todo-reminder'] : [];
  const source = [...parts, `${file}-client`].map(part => readFileSync(new URL(`../src/client/${part}.js`, import.meta.url), 'utf8')).join('\n');
  return new Function(`${source}\nreturn ${name}`)();
}
const react = { createElement: (type, props, ...children) => ({type, props, children}), useState: value => [value, () => {}], useCallback: fn => fn, useEffect() {} };
const active = id => ({id, title: id, description: '', enabled: true, active: true});
function harness(ids = [], pending = {}, overrides = {}, renderer = react, wrap = (_, child) => child) {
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
      }}, plugin(def) { const child = context(); def.apply(child); cleanups.push(child.dispose); return wrap(def.name, child); },
      dispose() { while (cleanups.length) cleanups.pop()(); }, inject() {} };
    return ctx;
  }
  const root = context();
  factory('toolkit','createToolkitClient')(() => renderer, {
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
  assert.deepEqual(switches, ['Configurações gerais','Subagents','other']);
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
  await h.status(...['spig-general', 'spig-subagent-selection'].map((settingsSectionId,i) => ({...active(i ? 'subagent-selection' : 'general-configs'),settingsSectionId})));
  function clickLinks(node) {
    if (Array.isArray(node)) node.forEach(clickLinks);
    else if (node?.children) {
      if (node.type === 'button' && node.children.includes('Abrir configurações')) node.props.onClick();
      else clickLinks(node.children);
    }
  }
  clickLinks(h.list.component(h.list.options.inject()));
  // Both shortcuts open the toolkit entry, each on its own tab.
  assert.deepEqual(clicked, ['Spig Toolkit', 'Spig Toolkit']);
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

for (const stage of ['preview', 'commit', 'failed commit']) {
  test(`addressed picks: latest wins during ${stage} without blocking another session`, async t => {
    const gate = Promise.withResolvers();
    const events = [];
    let select;
    const h = harness(['thinking-provider', 'subagent-selection'], {
      async 'spig-subagent.switch'({ sessionId, to, token }) {
        const phase = token ? 'commit' : 'preview';
        events.push(`${sessionId}:${to.model}:${phase}`);
        if (to.model === 'A' && stage.endsWith(phase)) {
          await gate.promise;
          if (stage === 'failed commit') return { ok: false, error: { message: 'rejected' } };
        }
        return { ok: true, value: token ? { changed: 1 } : { count: 1, token: to.model } };
      },
    }, {
      'thinking-provider': () => ({ mountSelectorLocale() {}, apply(_, options) { select = options.selectAddressed; } }),
      'subagent-selection': () => ({ apply() {} }),
    });
    t.after(() => { gate.resolve(); h.dispose(); });
    await tick();
    const pick = (model, session = 's') => select(session, { provider: 'p', model }).then(() => 'ok', e => e.name);
    const first = pick('A');
    await tick();
    const second = pick('B');
    const other = pick('C', 'other');
    await tick();
    assert.ok(events.includes('other:C:commit'));
    assert.equal(events.includes('s:B:preview'), stage === 'preview');
    gate.resolve();
    assert.equal(await first, stage === 'preview' ? 'AbortError' : stage === 'commit' ? 'ok' : 'Error');
    assert.equal(await second, 'ok');
    assert.equal(await other, 'ok');
    assert.deepEqual(events.filter(e => e.startsWith('s:') && e.endsWith(':commit')),
      stage === 'preview' ? ['s:B:commit'] : ['s:A:commit', 's:B:commit']);
  });
}

for (const change of ['selector remount', 'Thinking remount', 'dispose', 'Host restart', 'same Host', 'unchanged']) {
  test(`addressed model preview must still belong to the active selectors: ${change}`, async t => {
    const preview = Promise.withResolvers();
    const method = 'spig-subagent.switch';
    const ids = ['thinking-provider', 'subagent-selection'];
    let select;
    const h = harness(ids, { [method]: [preview.promise, { ok: true, value: { changed: 1 } }] }, {
      'thinking-provider': () => ({ mountSelectorLocale() {}, apply(_, options) { select = options.selectAddressed; } }),
      'subagent-selection': () => ({ apply() {} }),
    });
    t.after(h.dispose);
    await h.status(...ids.map(active));
    const { controller } = h.list.options.inject();
    const handshake = (instanceId, revision) => controller.applyStatus({ instanceId, revision, components: ids.map(active) });
    const hasHost = change.includes('Host');
    if (hasHost) handshake('A', 4);
    const request = select('child', { provider: 'offline', model: 'test' });
    const count = () => h.calls.filter(call => call === method).length;
    assert.equal(count(), 1);
    if (change === 'dispose') h.dispose();
    else if (change === 'Host restart') handshake('B', 1);
    else if (change === 'same Host') handshake('A', 5);
    else {
      if (change === 'selector remount') await h.status(active(ids[0]));
      if (change === 'Thinking remount') await h.status(active(ids[1]));
      await h.status(...ids.map(active));
    }
    preview.resolve({ ok: true, value: { count: 1, token: 'synthetic' } });
    const outcome = await request.then(() => 'confirmed', error => error.name);
    const valid = change === 'unchanged' || change === 'same Host';
    assert.equal(count(), valid ? 2 : 1, 'obsolete preview must not send a commit');
    assert.equal(outcome, valid ? 'confirmed' : 'AbortError');
  });
}

test('General Configs mounts its features and its tab, and takes all of them away', async () => {
  const h = harness();
  await h.status(active('general-configs'));
  assert.equal(h.slots.get('settings.launcher').options.priority, -100);
  assert.equal(h.slots.get('spig-todo-reminder').options.name, 'conversation.session.header.utilities');
  assert.deepEqual(h.tabs(), ['general']);
  await h.status();
  assert.deepEqual([...h.slots.keys()].sort(), ['spig-dsh-toolkit', 'spig-dsh-toolkit-versions', 'spig-toolkit']);
  assert.deepEqual(h.tabs(), []);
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

test('Thinking lists only connected Subscriptions routes even without models, but never requires the module', async t => {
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
      ctx.get = key => key === 'remote.models' ? {catalog: async () => catalogAvailable ? {ok:true, value:{groups}} : {ok:false}} : get(key);
      const effect = ctx.effect;
      ctx.effect = (fn, label) => label?.endsWith('settings panel breathing room') ? undefined : effect(fn, label);
      mod.apply(ctx, options);
    }});
  }
  const thinking = active('thinking-provider'), subscriptions = active('subscriptions');
  const factories = {'thinking-provider': client('thinking-provider')};
  const providers = {codex:{accounts:[{}]}, opengateway:{accounts:[{},{}]}, claude:{accounts:[]}, antigravity:{cliManaged:true, accounts:[]}};
  let offline = false;
  const h = harness([], {'subscriptions-auth.status': () => offline ? {ok:false, error:{message:'offline'}} : {ok:true, value:{providers}}}, {...factories, subscriptions:client('subscriptions')});
  t.after(h.dispose);
  const tab = instance => instance.list.options.inject().controller.settingsTabs.getSnapshot().find(entry => entry.id === thinking.id);
  const load = async instance => (await tab(instance).inject().loadProviders()).rows;
  await h.status(thinking, {...subscriptions, enabled:false, active:false});
  assert.deepEqual(await load(h), groups);
  const original = tab(h);
  await h.status(thinking, subscriptions);
  const rows = await load(h);
  assert.deepEqual(rows.map(row => row.id).sort(), ['opengateway','codex','spig-opengateway'].sort());
  assert.equal(rows.find(row => row.id === 'codex').name, 'My Codex');
  assert.equal(rows.find(row => row.id === 'spig-opengateway').name, 'OpenGateway');
  catalogAvailable = false;
  const partial = await tab(h).inject().loadProviders();
  assert.equal(partial.partial, true);
  assert.equal(partial.rows.length, 2);
  assert.ok(partial.rows.every(row => row.subscription));
  catalogAvailable = true;
  providers.codex.accounts = [];
  providers.opengateway.accounts = [];
  assert.deepEqual(await load(h), [groups[0]], 'logout hides even stale catalog routes, not external providers');
  offline = true;
  assert.deepEqual(await tab(h).inject().loadProviders(), {rows:[groups[0]], partial:true});
  catalogAvailable = false;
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
  assert.equal(h.calls.filter(method => method === 'subscriptions-auth.status').length, 4);
  assert.ok(missing.calls.every(method => method === 'spig-toolkit.status'));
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

test('settings keyboard navigation follows live tabs and releases its subscription', t => {
  const state = [];
  let cursor = 0, unsubscribe, notifications = 0;
  const renderer = { ...react,
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = initial;
      return [state[i], value => { state[i] = value; notifications++; }];
    },
    useEffect(fn) { unsubscribe ??= fn(); },
  };
  const h = harness([], {}, {}, renderer);
  t.after(h.dispose);
  const section = h.slots.get('spig-toolkit');
  const props = section.options.inject();
  const register = (id, order) => props.tabs.register({ id, order, component: () => null });
  register('subagent', 30);
  register('compaction', 20);
  const remove = register('archive', 40);
  const render = () => { cursor = 0; return section.component(props); };
  const buttons = tree => tree.children[1].children[0].children;
  function check(id) {
    const tree = render();
    const selected = buttons(tree).filter(b => b.props['aria-selected']);
    assert.equal(selected.length, 1);
    assert.equal(selected[0].props['data-spig-toolkit-tab'], id);
    assert.equal(selected[0].props['aria-controls'], tree.children[2].props.id);
    assert.deepEqual(buttons(tree).filter(b => b.props.tabIndex === 0), selected);
    return selected[0];
  }
  for (const [from, key, to] of [['compaction', 'ArrowLeft', 'archive'], ['archive', 'ArrowRight', 'compaction'], ['compaction', 'End', 'archive'], ['archive', 'Home', 'compaction'], ['compaction', 'ArrowRight', 'subagent']]) {
    const children = buttons(render()).map(b => ({ focus() { focused = b.props['data-spig-toolkit-tab']; } }));
    let focused, prevented = false;
    check(from).props.onKeyDown({ key, preventDefault() { prevented = true; }, currentTarget: { parentElement: { children } } });
    assert.equal(prevented, true);
    assert.equal(focused, to);
    check(to);
  }
  buttons(render()).at(-1).props.onClick();
  check('archive');
  remove();
  check('compaction');
  unsubscribe();
  const before = notifications;
  register('archive', 40);
  assert.equal(notifications, before);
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
  assert.deepEqual([...h.slots.keys()].sort(), ['spig-dsh-toolkit', 'spig-dsh-toolkit-versions', 'spig-toolkit']);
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

for (const mode of ['throw', 'reject', 'pending']) {
  test(`client teardown ${mode}: keep one owner and reconcile siblings`, async t => {
    const gate = Promise.withResolvers();
    let mounts = 0, disposals = 0;
    const h = harness(['probe'], {}, { probe: () => ({ apply(ctx) {
      mounts++;
      const cleanup = ctx.dispose;
      ctx.dispose = () => {
        if (++disposals > 1) return cleanup();
        if (mode === 'throw') throw new Error('synthetic teardown');
        if (mode === 'reject') return Promise.reject(new Error('synthetic teardown'));
        return gate.promise;
      };
    } }) });
    t.after(h.dispose);
    await tick();
    const seen = [];
    h.list.options.inject().controller.subscribe(rows => seen.push(rows.map(r => r.id)));
    await h.status(active('session-search'));
    assert.deepEqual(h.resources, ['search']);
    assert.deepEqual(seen, [['session-search']]);
    await h.status(active('probe'), active('session-search'));
    await tick();
    assert.equal(mounts, 1);
    assert.equal(disposals, 1);
    gate.resolve();
    await tick();
    assert.equal(mounts, mode === 'pending' ? 2 : 1);
    assert.deepEqual(h.resources, ['search']);
  });
}

test('selector locale failure does not prevent unrelated mounts or duplicate the dictionary', async t => {
  let owners = 0;
  const h = harness(['subagent-selection'], {}, {}, react, (name, fork) => {
    if (!name.endsWith(':selector-locale')) return fork;
    owners++;
    return { dispose() { throw new Error('locale stuck'); } };
  });
  t.after(h.dispose);
  await tick();
  await h.status(active('session-search'));
  assert.deepEqual(h.resources, ['search']);
  await h.status(active('subagent-selection'));
  assert.equal(owners, 1);
});

test('controller shutdown catches a rejected fork disposal', async () => {
  const h = harness(['session-search'], {}, {}, react, () => ({
    dispose: async () => { throw new Error('shutdown failure'); },
  }));
  await tick();
  h.dispose();
  await tick();
  assert.deepEqual(h.resources, []);
});

test('missing Thinking client keeps native picker available to selectors', async t => {
  const ModelSelect = () => null;
  const received = [];
  const h = harness(['thinking-provider', 'subagent-selection', 'compaction-selector'], {}, {
    'thinking-provider': undefined,
    'native-model-picker': () => ({ ModelSelect }),
    'subagent-selection': (_, slider, picker) => ({ apply() { received.push([slider, picker]); } }),
    'compaction-selector': (_, slider, picker) => ({ apply() { received.push([slider, picker]); } }),
  });
  t.after(h.dispose);
  await tick();
  assert.deepEqual(received, [[undefined, ModelSelect], [undefined, ModelSelect]]);
});

function fakeSources(t) {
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
  return sources;
}

test('SSE retries a failed reconnect snapshot once, cancels pending retry on dispose', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sources = fakeSources(t);
  const replies = [];
  const h = harness([], { 'spig-toolkit.status': replies });
  t.after(h.dispose);
  await tick();
  const source = sources[0];
  const fail = { ok: false, error: { message: 'temporary' } };
  replies.push(fail, { ok: true, value: { revision: 4, components: [active('session-search')] } });
  source.emit('error'); source.emit('open'); source.emit('open');
  await tick();
  assert.equal(h.calls.length, 2);
  t.mock.timers.tick(1000);
  await tick();
  assert.deepEqual(h.resources, ['search']);
  assert.equal(h.calls.length, 3);
  replies.push(fail);
  source.emit('error'); source.emit('open');
  await tick();
  h.dispose();
  t.mock.timers.tick(10000);
  await tick();
  assert.equal(h.calls.length, 4);
});

test('spontaneous host status events mount and unmount UI without refresh(), ignore stale revisions, and resync on reconnect', async (t) => {
  const sources = fakeSources(t);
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
  assert.deepEqual(h.tabs(), ['subagent', 'general']);
  assert.ok(h.slots.has('settings.launcher'));
  h.dispose();
});

test('openSettingsSection opens the closed Settings modal, selects Spig Toolkit, and activates the target tab', async t => {
  const h = harness();
  const clicked = [];
  let modalOpen = false;
  const doc = globalThis.document;
  t.after(() => { if (doc) globalThis.document = doc; else delete globalThis.document; h.dispose(); });
  globalThis.document = {
    querySelector(selector) {
      if (selector === '[data-spig-gear-btn="1"]') {
        return { click() { modalOpen = true; } };
      }
      return null;
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-shortcut-modal="settings"] nav button');
      if (!modalOpen) return [];
      return [{ textContent: 'Spig Toolkit', click: () => clicked.push('Spig Toolkit') }];
    },
  };
  await h.status({ ...active('compaction-selector'), settingsSectionId: 'spig-compaction-selector' });
  function clickLinks(node) {
    if (Array.isArray(node)) node.forEach(clickLinks);
    else if (node?.children) {
      if (node.type === 'button' && node.children.includes('Abrir configurações')) node.props.onClick();
      else clickLinks(node.children);
    }
  }
  clickLinks(h.list.component(h.list.options.inject()));
  assert.equal(modalOpen, true, 'opens closed Settings modal');
  assert.deepEqual(clicked, ['Spig Toolkit']);
  const { controller } = h.list.options.inject();
  assert.equal(controller.settingsTabs.getSelected(), 'compaction');
});

test('Settings tabs use 4-column two-row grid and aligned component labels', async t => {
  const h = harness([], {}, {
    'compaction-selector': factory('compaction-selector', 'createCompactionSelectorClient'),
    'archive-manager': factory('archive-manager', 'createArchiveManagerClient'),
    'stt': () => ({ apply(ctx, host) { ctx.effect(() => host.registerSettingsTab({ id: 'stt', order: 35, label: 'Spig STT', component: () => null })); } }),
  });
  t.after(h.dispose);
  await h.status(
    active('compaction-selector'),
    active('subagent-selection'),
    active('stt'),
    active('archive-manager'),
    active('general-configs'),
  );
  const { controller } = h.list.options.inject();
  const labels = controller.settingsTabs.getSnapshot().map((tab) => tab.label);
  assert.deepEqual(labels, ['Compaction', 'Subagents', 'Spig STT', 'Archive Manager', 'General settings']);
  const page = h.slots.get('spig-toolkit');
  const tree = page.component({ ...page.options.inject() });
  const styleText = tree.children[0].children.join('');
  assert.match(styleText, /grid-template-columns:repeat\(4,max-content\)/);
});

test('plugins.detail.section renders Versions only for spig-dsh-toolkit and calls checkVersions RPC', async t => {
  const h = harness([], {
    'spig-toolkit.checkVersions': async (payload) => ({
      ok: true,
      value: { status: 'listed', installed: '2.4.0-rc.2', checkedAt: 1000, repo: 'spigknot/spig-dsh-toolkit', source: 'github', versions: [] },
    }),
    'spig-toolkit.installVersion': async (payload) => ({
      ok: true,
      value: { status: 'installed', from: '2.4.0-rc.2', to: payload.version, application: 'applied', rebootRequired: true },
    }),
  });
  t.after(h.dispose);
  const versionsSlot = h.slots.get('spig-dsh-toolkit-versions');
  assert.ok(versionsSlot, 'registers plugins.detail.section slot');
  const injected = versionsSlot.options.inject();
  assert.equal(versionsSlot.component({ ...injected, subject: { kind: 'bundle', pkg: { name: 'other-plugin' } } }), null);
  const rendered = versionsSlot.component({ ...injected, subject: { kind: 'bundle', pkg: { name: 'spig-dsh-toolkit', version: '2.4.0-rc.2' } } });
  assert.ok(rendered && rendered.props['data-spig-toolkit-versions'] === '');
  const checked = await injected.controller.checkVersions({ force: true });
  assert.equal(checked.status, 'listed');
  assert.ok(h.calls.includes('spig-toolkit.checkVersions'));
  const installed = await injected.controller.installVersion('2.5.0');
  assert.equal(installed.to, '2.5.0');
  assert.equal(installed.rebootRequired, true);
  assert.ok(h.calls.includes('spig-toolkit.installVersion'));
});

test('SpigToolkitVersionsSection shows Install button, confirmation, link warning, and reboot banner', async t => {
  const stateValues = [
    {
      phase: 'done',
      data: {
        status: 'listed',
        installed: '2.6.0-rc.4',
        checkedAt: 1000,
        repo: 'spigknot/spig-dsh-toolkit',
        source: 'github',
        installKind: 'link',
        pendingRestart: { from: '2.6.0-rc.4', to: '2.6.0-rc.5', application: 'applied' },
        versions: [{
          version: '2.6.0-rc.6',
          tag: 'v2.6.0-rc.6',
          prerelease: true,
          publishedAt: 1000,
          url: 'https://github.com/spigknot/spig-dsh-toolkit/releases/tag/v2.6.0-rc.6',
          assetUrl: 'https://github.com/spigknot/spig-dsh-toolkit/releases/download/v2.6.0-rc.6/spig-dsh-toolkit-2.6.0-rc.6.tgz',
        }],
      },
    },
    true,
    { version: '2.6.0-rc.6', assetUrl: 'https://github.com/spigknot/spig-dsh-toolkit/releases/download/v2.6.0-rc.6/spig-dsh-toolkit-2.6.0-rc.6.tgz' },
    { phase: 'idle', version: null, result: null, error: null },
  ];
  let idx = 0;
  const statefulReact = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [idx < stateValues.length ? stateValues[idx++] : initial, () => {}],
    useCallback: (fn) => fn,
    useEffect() {},
  };
  const h = harness([], {}, {}, statefulReact);
  t.after(h.dispose);
  const versionsSlot = h.slots.get('spig-dsh-toolkit-versions');
  const injected = versionsSlot.options.inject();
  const tree = versionsSlot.component({ ...injected, subject: { kind: 'bundle', pkg: { name: 'spig-dsh-toolkit', version: '2.6.0-rc.4', source: 'link:D:/dev' } } });
  const found = { installLatest: false, installRow: false, confirmBox: false, rebootNotice: false, linkWarn: false };
  function walk(node) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node === 'string' && /link:/i.test(node)) found.linkWarn = true;
    if (!node || typeof node !== 'object') return;
    if (node.props?.['data-spig-install-latest'] === '2.6.0-rc.6') found.installLatest = true;
    if (node.props?.['data-spig-install-version'] === '2.6.0-rc.6') found.installRow = true;
    if (node.props?.['data-spig-install-confirm'] === '2.6.0-rc.6') found.confirmBox = true;
    if (node.props?.['data-spig-reboot-notice'] === '2.6.0-rc.5') found.rebootNotice = true;
    walk(node.children);
  }
  walk(tree);
  assert.deepEqual(found, { installLatest: true, installRow: true, confirmBox: true, rebootNotice: true, linkWarn: true });
});
