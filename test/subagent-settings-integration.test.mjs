import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { buildClientBundle } from '../scripts/build.mjs';
import { thinkingProviderComponent } from '../src/components/thinking-provider.js';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('subagent settings switch to the native model control when Thinking stops', async () => {
  const useSyncExternalStore = (subscribe, getSnapshot) => { const off = subscribe(() => {}); off(); return getSnapshot(); };
  const react = { createElement: (type, props) => ({ type, props }), useSyncExternalStore };
  const Slider = () => {};
  const ModelSelect = () => {};
  // Real orchestration (toolkit client) + real section factory; only the
  // pickers and the host status channel are stubbed.
  const realSubagentFactory = new Function(`${source('src/client/subagent-selection-client.js')}\nreturn createSubagentSelectionClient;`)();
  const create = new Function(`${source('src/client/toolkit-client.js')}\nreturn createToolkitClient;`)();
  let status = [
    { id: 'thinking-provider', enabled: true, active: true },
    { id: 'subagent-selection', enabled: true, active: true },
    { id: 'compaction-selector', enabled: true, active: true },
  ];
  const client = create(() => react, {
    'thinking-provider': () => ({ Slider, mountSelectorLocale: () => () => '', apply() {} }),
    'native-model-picker': () => ({ ModelSelect }),
    'settings-picker': new Function(`${source('src/client/settings-picker.js')}\nreturn createSettingsPicker;`)(),
    'subagent-selection': realSubagentFactory,
    'compaction-selector': (_require, slider, _native, extras) => ({apply(){ compactionRenderer=typeof extras?.SettingsPicker === 'function' ? slider ? 'thinking' : 'native' : 'missing'; }}),
  });
  let compactionRenderer;
  let controller;
  const connection = { rpc: { call: async () => ({ ok: true, value: { components: status, status: { components: status } } }) } };
  const stubCtx = { connection };
  const subCtxFor = () => ({
    slots,
    locale: { register() {}, bind: () => () => '' },
    get: (key) => (key === 'connection' ? connection : undefined),
    effect(fn) { fn(); },
  });
  const slots = {
    inject(_key, fn) { fn(); },
    register(entry, component) {
      if (entry && entry.key === 'spig-dsh-toolkit') ({ controller } = entry.inject());
      return {};
    },
  };
  client.apply({
    get: () => connection,
    effect(fn) { fn(); }, locale: { register() {}, bind: () => () => '' },
    slots,
    plugin: (def) => { def.apply(subCtxFor()); return { dispose() {} }; },
  });
  const renderPicker = () => {
    const tab = controller.settingsTabs.getSnapshot().find(entry => entry.id === 'subagent');
    assert.equal(tab?.label, 'Subagents', 'subagent settings live in the toolkit tab');
    const node = tab.component({ ctx: stubCtx, connection });
    return node.props.useThinking;
  };
  await controller.refresh();
  assert.equal(compactionRenderer,'thinking');
  assert.equal(renderPicker(), true, 'Thinking active must use the Thinking control');
  status = [
    { id: 'thinking-provider', enabled: false, active: false },
    { id: 'subagent-selection', enabled: true, active: true },
    { id: 'compaction-selector', enabled: true, active: true },
  ];
  await controller.setEnabled('thinking-provider', false);
  assert.equal(compactionRenderer,'native');
  assert.equal(renderPicker(), false, 'Thinking disabled must fall back to the native control');
  status = [
    { id: 'thinking-provider', enabled: true, active: true },
    { id: 'subagent-selection', enabled: true, active: true },
    { id: 'compaction-selector', enabled: true, active: true },
  ];
  await controller.setEnabled('thinking-provider', true);
  assert.equal(renderPicker(), true, 'Thinking re-enabled must restore the existing control');
});

test('the bundle ships an isolated native control and its stylesheet', () => {
  // Verify the exact factory the production bundle wires, without a DOM or composer.
  let factory;
  const window = { __ModuleLoader__: { load: value => { factory = value.factory; } } };
  vm.runInNewContext(buildClientBundle().replace('const toolkitExports =', 'return TOOLKIT_CLIENT_FACTORIES["native-model-picker"]; const toolkitExports ='), { window });
  const nativeFactory = factory();
  assert.equal(typeof nativeFactory, 'function');
  const element = (type, props) => ({ type, props });
  const react = {
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useState: value => [value, () => {}], useEffect() {}, useLayoutEffect() {},
    useMemo: compute => compute(), useCallback: fn => fn, useRef: current => ({ current }), useId: () => ':sub:',
  };
  const modules = {
    react, 'react/jsx-runtime': { jsx: element, jsxs: element },
    'react-dom': { createPortal() { assert.fail('closed picker must not portal'); } },
    '@deepseek-ai/dsh-client-ui-primitives/client': { isMobileDevice: () => false },
  };
  const { ModelSelect, modelPickerCss } = nativeFactory(id => modules[id]);
  assert.equal(ModelSelect.name, 'ModelSelect');
  assert.match(modelPickerCss, /\.spig-native-model-picker_trigger\{/u);
  const state = {
    status: 'ready', pending: null, failures: [], error: null,
    groups: [{ id: 'test', name: 'Test', models: [{ id: 'm', name: 'Model', reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }] } }] }],
    current: { provider: 'test', model: 'm' },
  };
  const tree = ModelSelect({
    available: true, directory: { getSnapshot: () => state },
    t: key => key, renderSlot: (_name, _props, options) => options.fallback,
  });
  const trigger = tree.props.children[0];
  assert.equal(trigger.type, 'button');
  assert.match(trigger.props.className, /spig-native-model-picker_trigger/u);
  assert.equal(trigger.props.title, 'Model · Low');
});

test('Model Picker links to its Toolkit tab without restoring the retired settings page', () => {
  assert.equal(thinkingProviderComponent.settingsSectionId, 'thinking-provider');
  assert.match(source('src/client/toolkit-client.js'), /"thinking-provider": "thinking-provider"/);
  assert.ok(!source('src/components/thinking-provider.js').includes('lib/entries/subagent.js'), 'old Host routing is no longer installed');
});

test('the Toolkit exports once and reuses the composer Slider in its existing settings section', () => {
  let entry;
  vm.runInNewContext(source('components/thinking-provider/lib/client.js'), {
    window: { __ModuleLoader__: { load: value => { entry = value; } } },
  });
  // Only instantiate the browser module export table; do not render or fake a page.
  const shared = entry.factory(id => id === 'react' || id === 'react/jsx-runtime' ? {} : undefined);
  assert.equal(typeof shared.Slider, 'function', 'the original Slider must be usable without mounting the composer');
  assert.equal(typeof shared.mountSelectorLocale, 'function');
  assert.match(source('src/client/settings-picker.js'), /h\(Slider,/u);
  // Merged wiring: the toolkit passes the Thinking slider only while Thinking
  // is active and always offers the native picker as the fallback renderer.
  const bundle = buildClientBundle();
  assert.match(bundle, /loadComponent\("native-model-picker"\)/u);
  assert.match(bundle, /nativePicker\?\.ModelSelect/u);
  assert.match(bundle, /thinkingActive \? loadComponent\("thinking-provider"\)\?\.Slider : undefined/u);
});

test('settings role picker uses the configured renderer and forwards only explicit local changes', async () => {
  const react = {createElement:(type,props)=>({type,props}), useMemo: f=>f()};
  const Slider=()=>{}, ModelSelect=()=>{};
  let shared;
  const bundle=buildClientBundle();
  vm.runInNewContext(bundle.replace('const toolkitExports =','return TOOLKIT_CLIENT_FACTORIES["settings-picker"]; const toolkitExports ='),{window:{__ModuleLoader__:{load:entry=>{shared=entry.factory()}}}});
  assert.equal(typeof shared,'function','shared settings-only selector');
  const {SettingsPicker}=shared(()=>react,Slider,ModelSelect);
  const directory={getSnapshot:()=>({current:null,groups:[]})};
  const selected=[];
  for(const thinking of [true,false]) {
    const node=SettingsPicker({directory, load(){}, set:async route=>{selected.push(route);return true;}, useThinking:thinking,
      ctx:{locale:{bind:()=>k=>k,resolveText:k=>k}}, translate:k=>k, locked:true});
    assert.equal(node.type,thinking ? Slider : ModelSelect);
    assert.equal(node.props.locked,true);
    assert.equal(node.props.directory,directory);
    const route={provider:'p',model:'m',reasoningEffort:'low'};
    assert.equal(JSON.stringify(await node.props.select(route)),JSON.stringify(thinking ? true : {ok:true}));
    assert.deepEqual(selected.at(-1),route);
    if (!thinking) assert.equal(node.props.renderSlot('composer',{}, {fallback:'local'}),'local');
  }
});

test('subagent section exposes independent named groups and role-specific resets', async () => {
  const h=(type,props,...children)=>({type,props:props??{},children});
  const effects=[];
  const react={createElement:h,Fragment:'fragment',useEffect:fn=>effects.push(fn),useMemo:f=>f(),useSyncExternalStore:(_,get)=>get()};
  const factory=new Function(`${source('src/client/subagent-selection-client.js')}\nreturn createSubagentSelectionClient;`)();
  const Picker=()=>null;
  const mod=factory(()=>react,()=>{},()=>{}, {SettingsPicker:Picker});
  const calls=[]; const primary={provider:'p',model:'m'}, fallback={provider:'q',model:'n'};
  const connection={rpc:{async call(_,method,payload){calls.push({method,payload});return {ok:true,value:{rootSessionId:'parent',selection:primary,fallback,supported:true}};}}};
  const locale={bind:()=>key=>key, resolveText:x=>x,getSnapshot:()=>null};
  const ctx={locale,get:k=>k==='locale'?locale:undefined};
  function render(){ const nodes=[];function visit(n){if(Array.isArray(n))return n.forEach(visit);if(!n?.type)return;nodes.push(n);if(typeof n.type==='function'){if(n.type!==Picker)visit(n.type(n.props));}else visit(n.children);}visit(mod.Section({ctx,connection,useSessions:()=> 'test'}));return nodes; }
  render(); effects.splice(0).forEach(f=>f()); await new Promise(r=>setImmediate(r));
  const nodes=render();assert.equal(nodes.filter(n=>n.type==='fieldset').length,2,'two role groups');
  assert.deepEqual(nodes.filter(n=>n.type==='legend').map(n=>n.children[0]),['primaryLabel','fallbackLabel']);
  const pickers=nodes.filter(n=>n.type===Picker);assert.deepEqual(pickers.map(n=>n.props.directory.getSnapshot().current),[primary,fallback]);
  const before=calls.length;
  assert.equal(await pickers[1].props.set(null),true,'a picker edit is accepted locally');
  assert.equal(calls.length,before,'a picker edit alone must not reach the Host');
  assert.equal(pickers[1].props.directory.getSnapshot().current,null,'the picker shows the unsaved draft');
  const saveButton=nodes.find(n=>n.props?.['data-spig-subagent-save']==='session');
  assert.ok(saveButton,'session scope renders a Save button');
  saveButton.props.onClick(); await new Promise(r=>setImmediate(r)); await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls.at(-1).payload,{sessionId:'test',expectedRootSessionId:'parent',role:'fallback',selection:null});
  const tabs=nodes.filter(n=>n.props?.role==='tab');assert.deepEqual(tabs.map(n=>n.props['data-spig-subagent-scope']),['session','global']);
});

for (const thinking of [true, false]) test(`a new session shows the saved global fallback in the ${thinking ? 'Thinking' : 'native'} picker without saving a session override`, async () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const effects = [];
  const react = { createElement: h, Fragment: 'fragment', useEffect: fn => effects.push(fn), useMemo: fn => fn(), useSyncExternalStore: (_, get) => get() };
  const factory = new Function(`${source('src/client/subagent-selection-client.js')}\nreturn createSubagentSelectionClient;`)();
  const Picker = () => null;
  const mod = factory(() => react, () => {}, () => {}, { SettingsPicker: Picker });
  const global = { provider: 'p', model: 'primary' };
  const globalFallback = { provider: 'q', model: 'backup', reasoningEffort: 'high' };
  const calls = [];
  const connection = { rpc: { async call(_, method, payload) {
    calls.push({ method, payload });
    return { ok: true, value: { selection: null, fallback: null, global, globalFallback, supported: true } };
  } } };
  const locale = { bind: () => key => key, resolveText: text => text, getSnapshot: () => null };
  const ctx = { locale, get: key => key === 'locale' ? locale : undefined };
  function render() {
    const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.type) return;
      nodes.push(node);
      if (typeof node.type !== 'function') visit(node.children);
      else if (node.type !== Picker) visit(node.type(node.props));
    }
    visit(mod.Section({ ctx, connection, useSessions: () => 'new-session', useThinkingPicker: () => thinking }));
    return nodes;
  }
  render(); effects.splice(0).forEach(run => run()); await new Promise(resolve => setImmediate(resolve));
  const nodes = render();
  const fallbackField = nodes.filter(node => node.type === 'fieldset')[1];
  const picker = fallbackField.children.find(node => node?.type === Picker);
  assert.equal(picker.props.useThinking, thinking);
  assert.equal(fallbackField.children.find(node => node?.props.role === 'status').children[0], 'usingGlobal');
  assert.deepEqual(picker.props.directory.getSnapshot().current, globalFallback);
  assert.ok(!calls.some(call => call.method === 'spig-subagent.set'));
  assert.ok(!fallbackField.children.some(node => node?.type === 'button'), 'an inherited fallback is not a local override to clear');
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const route = model => ({ provider: 'p', model });
async function pendingPanel() {
  const memos = [], effects = [], writes = [];
  const resets = [];
  let cursor, view;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), Fragment: 'fragment',
    useMemo(fn, deps) {
      const i = cursor++;
      if (!memos[i] || deps.some((dep, j) => dep !== memos[i].deps[j])) memos[i] = { deps, value: fn() };
      return memos[i].value;
    },
    useSyncExternalStore: (_, get) => get(),
    useEffect: fn => effects.push(fn), useState: init => [view ??= init, next => { view = next; }],
  };
  const factory = new Function(`${source('src/client/subagent-selection-client.js')}\nreturn createSubagentSelectionClient;`)();
  const Picker = () => null;
  const mod = factory(() => react, null, () => null, { SettingsPicker: Picker });
  const locale = { bind: () => key => key, resolveText: x => x, getSnapshot: () => null };
  const ctx = { locale, get: k => k === 'locale' ? locale : undefined, on: (name, fn) => { if (name === 'connection/reset') resets.push(fn); } };
  const reload = Promise.withResolvers(), save = Promise.withResolvers();
  const reply = (model, rootSessionId = 's') => ({ ok: true, value: { rootSessionId, selection: route(model), global: route(model), supported: true } });
  let reads = 0;
  const connection = { rpc: { async call(_, method, payload) {
    if (method === 'spig-subagent.get') return reads++ ? reload.promise : reply('A');
    assert.equal(method, 'spig-subagent.set');
    writes.push(payload);
    return save.promise;
  } } };
  function render() {
    cursor = 0;
    const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.type) return;
      nodes.push(node);
      if (typeof node.type !== 'function') visit(node.children);
      else if (node.type !== Picker) visit(node.type(node.props));
    }
    visit(mod.Section({ ctx, connection, useSessions: () => 's' }));
    const button = attr => nodes.find(n => n.props['data-spig-subagent-' + attr])?.props;
    return { pickers: nodes.filter(n => n.type === Picker).map(n => n.props), save: button('save'),
      discard: button('discard'), apply: button('apply'), alerts: nodes.filter(n => n.props.role === 'alert').flatMap(n => n.children),
      clear: nodes.find(n => n.type === 'fieldset')?.children.find(c => c?.type === 'button')?.props,
      scope: id => nodes.find(n => n.props['data-spig-subagent-scope'] === id).props.onClick() };
  }
  render(); effects.splice(0).forEach(fn => fn()); await tick();
  return { render, writes, reset: () => { resets.forEach(fn => fn()); assert.equal(reads, 2); }, finishRead: root => reload.resolve(reply('A', root)), finishSave: root => save.resolve(reply('B', root)) };
}

for (const scope of ['session', 'global']) test(`late ${scope} save keeps newer edits local in both roles`, async () => {
  const p = await pendingPanel();
  p.render().scope(scope);
  await p.render().pickers[0].set(route('B'));
  p.render().save.onClick();
  await tick();
  assert.equal(p.writes.length, 1);
  p.render().scope(scope === 'session' ? 'global' : 'session');
  p.render().scope(scope);
  await p.render().pickers[0].set(route('C'));
  await p.render().pickers[1].set(route('D'));
  p.finishSave(); await tick();
  const state = p.render();
  assert.deepEqual(state.pickers.map(picker => picker.directory.getSnapshot().current?.model), ['C', 'D']);
  assert.equal(state.save.disabled, false);
  assert.deepEqual(p.writes.map(w => w.selection.model), ['B']);
});

for (const scope of ['session', 'global']) {
  test(`${scope}: save both submitted roles, preserve later edits and reject stale discard`, async () => {
    const p = await pendingPanel();
    p.render().scope(scope);
    await p.render().pickers[0].set(route('B'));
    await p.render().pickers[1].set(route('F'));
    const before = p.render();
    assert.equal(before.discard.disabled, false);
    before.save.onClick();
    await tick();
    assert.equal(p.render().discard.disabled, true);
    await p.render().pickers[0].set(route('C'));
    await p.render().pickers[1].set(route('D'));
    before.discard.onClick(); // stale callback from before Save
    p.finishSave(); await tick();
    assert.deepEqual(p.writes.map(w => [w.role ?? 'primary', w.selection.model]), [['primary', 'B'], ['fallback', 'F']]);
    const after = p.render();
    assert.deepEqual(after.pickers.map(picker => picker.directory.getSnapshot().current?.model), ['C', 'D']);
    assert.equal(after.save.disabled, false);
    after.discard.onClick();
    assert.equal(p.render().save.disabled, true);
  });
}

test('a session draft cannot move to a different root on reload', async () => {
  const p = await pendingPanel();
  await p.render().pickers[0].set(route('B'));
  const old = p.render();
  p.reset(); p.finishRead('new-root'); await tick();
  const changed = p.render();
  old.save.onClick(); await tick();
  assert.equal(p.writes.length, 0);
  assert.equal(changed.save.disabled, true);
  assert.equal(changed.apply.disabled, true);
  assert.ok(changed.alerts.includes('draftRootChanged'));
  assert.equal(changed.pickers[0].directory.getSnapshot().current.model, 'B');
  changed.scope('global');
  await p.render().pickers[0].set(route('G'));
  assert.equal(p.render().save.disabled, false);
  p.render().scope('session');
  p.render().discard.onClick();
  assert.equal(p.render().pickers[0].directory.getSnapshot().current.model, 'A');
  await p.render().pickers[0].set(route('C'));
  assert.equal(p.render().save.disabled, false);
});

test('a root change during a primary write prevents submitting its fallback to another root', async () => {
  const p = await pendingPanel();
  await p.render().pickers[0].set(route('B'));
  await p.render().pickers[1].set(route('C'));
  p.render().save.onClick(); await tick();
  p.finishSave('new-root'); await tick();
  assert.deepEqual(p.writes.map(w => w.selection.model), ['B']);
  assert.ok(p.render().alerts.includes('draftRootChanged'));
});

test('returning to the previous model during Save is a new draft', async () => {
  const p = await pendingPanel();
  await p.render().pickers[0].set(route('B'));
  p.render().save.onClick(); await tick();
  await p.render().pickers[0].set(route('A'));
  p.finishSave(); await tick();
  assert.equal(p.render().pickers[0].directory.getSnapshot().current.model, 'A');
  assert.equal(p.render().save.disabled, false);
});

for (const scope of ['session', 'global']) test(`reload blocks ${scope} save and clear without losing the draft`, async () => {
  const p = await pendingPanel();
  p.render().scope(scope);
  await p.render().pickers[0].set(route('B'));
  const before = p.render();
  assert.equal(before.save.disabled, false);
  p.reset();
  const during = p.render();
  before.save.onClick(); // stale handler captured before the refresh
  await tick();
  assert.equal(p.writes.length, 0);
  assert.equal(during.save.disabled, true);
  assert.equal(during.clear.disabled, true);
  p.finishRead(); await tick();
  assert.equal(p.render().save.disabled, false);
  assert.equal(p.render().pickers[0].directory.getSnapshot().current.model, 'B');
});

test('subagent section switches to global scope and shows profile default status in session scope', async () => {
  const h=(type,props,...children)=>({type,props:props??{},children});
  const effects=[];
  let scopeState;
  const react={createElement:h,Fragment:'fragment',useEffect:fn=>effects.push(fn),useMemo:f=>f(),useSyncExternalStore:(_,get)=>get(),
    useState:init=>{ if (scopeState===undefined) scopeState=init; return [scopeState, next=>{ scopeState=next; }]; }};
  const factory=new Function(`${source('src/client/subagent-selection-client.js')}\nreturn createSubagentSelectionClient;`)();
  const Picker=()=>null;
  const mod=factory(()=>react,()=>{},()=>{}, {SettingsPicker:Picker});
  const calls=[]; const globalRoute={provider:'p',model:'g'};
  const connection={rpc:{async call(_,method,payload){calls.push({method,payload});return {ok:true,value:{selection:null,fallback:null,global:globalRoute,globalFallback:null,supported:true}};}}};
  const locale={bind:()=>key=>key, resolveText:x=>x,getSnapshot:()=>null};
  const ctx={locale,get:k=>k==='locale'?locale:undefined};
  function render(){ const nodes=[];function visit(n){if(Array.isArray(n))return n.forEach(visit);if(!n?.type)return;nodes.push(n);if(typeof n.type==='function'){if(n.type!==Picker)visit(n.type(n.props));}else visit(n.children);}visit(mod.Section({ctx,connection,useSessions:()=> 'test'}));return nodes; }
  render(); effects.splice(0).forEach(f=>f()); await new Promise(r=>setImmediate(r));
  let nodes=render();
  assert.ok(nodes.some(n=>n.props?.role==='status' && n.children[0]==='usingGlobal'), 'session tab shows usingGlobal when global default is set');
  const globalTab=nodes.find(n=>n.props?.['data-spig-subagent-scope']==='global');
  globalTab.props.onClick();
  nodes=render();
  const pickers=nodes.filter(n=>n.type===Picker);
  assert.deepEqual(pickers[0].props.directory.getSnapshot().current, globalRoute);
  const before=calls.length;
  await pickers[0].props.set({provider:'p',model:'m'});
  assert.equal(calls.length,before,'leaving without Save changes nothing on the Host');
  const discard=nodes.find(n=>n.props?.['data-spig-subagent-discard']==='global');
  discard.props.onClick();
  assert.deepEqual(pickers[0].props.directory.getSnapshot().current, globalRoute,'discard restores the saved route');
  await pickers[0].props.set({provider:'p',model:'m'});
  nodes.find(n=>n.props?.['data-spig-subagent-save']==='global').props.onClick();
  await new Promise(r=>setImmediate(r)); await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls.at(-1).payload, {scope:'global',selection:{provider:'p',model:'m'}});
});
