import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { buildClientBundle } from '../scripts/build.mjs';
import { thinkingProviderComponent } from '../src/components/thinking-provider.js';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('subagent settings switch to the native model control when Thinking stops', async () => {
  let factories = 0;
  const useSyncExternalStore = (subscribe, getSnapshot) => { const off = subscribe(() => {}); off(); return getSnapshot(); };
  const react = { createElement: (type, props) => ({ type, props }), useSyncExternalStore };
  const original = () => {};
  const native = () => {};
  let section;
  let status = [{ id: 'thinking-provider', enabled: false, active: false }];
  let controller;
  const create = new Function(`${source('src/client/toolkit-client.js')}\nreturn createToolkitClient;`)();
  const client = create(() => react, {
    'thinking-provider': () => ({ Slider: original, mountSelectorLocale: () => () => '', apply() {} }),
    'native-model-picker': () => { factories++; return { ModelSelect: native }; },
    'subagent-selection': (_require, Slider, ModelSelect) => ({
      mountLocales() {},
      Section: props => ({ picker: props.useThinkingPicker?.() ? Slider : ModelSelect }),
    }),
    'general-configs': () => ({ mountInToolkit(_ctx, _connection, value) { section = value; } }),
  });
  const connection = { rpc: { call: async (_path, method) => ({ ok: true, value: method.endsWith('setComponent') ? { status: { components: status } } : { components: status } }) } };
  client.apply({
    get: () => connection,
    effect(fn) { fn(); }, locale: { register() {}, bind: () => () => '' },
    slots: { inject(_key, fn) { fn(); }, register(entry) { ({ controller } = entry.inject()); } },
    plugin: () => ({ dispose() {} }),
  });
  await controller.refresh();
  const pick = () => { const node = section({}); return node.type(node.props).picker; };
  assert.equal(pick(), native, 'Thinking disabled must use the native control');
  status = [{ id: 'thinking-provider', enabled: true, active: true }];
  await controller.setEnabled('thinking-provider', true);
  assert.equal(pick(), original, 'Thinking enabled must preserve the existing control');
  status = [{ id: 'thinking-provider', enabled: false, active: false }];
  await controller.setEnabled('thinking-provider', false);
  assert.equal(pick(), native);
  assert.equal(factories, 1);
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
  const bundle = buildClientBundle();
  assert.match(bundle, /subagentFactory\(require, thinking\?\.Slider, nativePicker\.ModelSelect, nativePicker\)/u);
  assert.match(bundle, /h\(SubagentSection, \{ useSessions \}\)/u);
  assert.match(bundle, /createElement\)\(Slider,/u);
  assert.equal((bundle.match(/function Slider\(/gu) ?? []).length, 1);
  assert.doesNotMatch(bundle, /slots\.inject\(SLOT_NAME, \(\) => registerComponentSlot\(switches, "settings"/u);
  assert.match(bundle, /position:\s*"static"[^}]*maxHeight:\s*"220px"/u);
  assert.match(bundle, /panelRef\.current\?\.focus\(\{ preventScroll: true \}\)/u);
});
