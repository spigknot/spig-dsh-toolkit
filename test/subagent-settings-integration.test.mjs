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
  ];
  const client = create(() => react, {
    'thinking-provider': () => ({ Slider, mountSelectorLocale: () => () => '', apply() {} }),
    'native-model-picker': () => ({ ModelSelect }),
    'subagent-selection': realSubagentFactory,
  });
  let controller;
  let sectionComponent;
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
      if (entry && entry.id === 'spig-subagent-selection') sectionComponent = component;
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
    const node = sectionComponent({ ctx: stubCtx, connection });
    return node.props.useThinking;
  };
  await controller.refresh();
  assert.equal(renderPicker(), true, 'Thinking active must use the Thinking control');
  status = [
    { id: 'thinking-provider', enabled: false, active: false },
    { id: 'subagent-selection', enabled: true, active: true },
  ];
  await controller.setEnabled('thinking-provider', false);
  assert.equal(renderPicker(), false, 'Thinking disabled must fall back to the native control');
  status = [
    { id: 'thinking-provider', enabled: true, active: true },
    { id: 'subagent-selection', enabled: true, active: true },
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
    useMemo: compute => compute(), useRef: current => ({ current }), useId: () => ':sub:',
  };
  const modules = {
    react, 'react/jsx-runtime': { jsx: element, jsxs: element },
    'react-dom': { createPortal() { assert.fail('closed picker must not portal'); } },
    '@deepseek-ai/dsh-client-ui-primitives': { rankByName: models => models },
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

test('Thinking Provider no longer offers a shortcut to the retired settings page', () => {
  assert.equal(thinkingProviderComponent.settingsSectionId, undefined);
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
  assert.match(source('src/client/subagent-selection-client.js'), /h\(Slider,/u);
  // Merged wiring: the toolkit passes the Thinking slider only while Thinking
  // is active and always offers the native picker as the fallback renderer.
  const bundle = buildClientBundle();
  assert.match(bundle, /loadComponent\("native-model-picker"\)/u);
  assert.match(bundle, /nativePicker\?\.ModelSelect/u);
  assert.match(bundle, /thinkingActive \? loadComponent\("thinking-provider"\)\.Slider : undefined/u);
});
