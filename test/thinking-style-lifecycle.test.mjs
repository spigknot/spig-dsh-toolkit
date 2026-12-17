import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../components/thinking-provider/lib/client.js', import.meta.url), 'utf8');
const settings = 'spig-dsh-thinking-provider/settings.module.css';
const slider = 'spig-dsh-thinking-provider/slider.module.css';
function harness() {
  const styles = new Set();
  const document = {
    querySelector: selector => [...styles].find(tag => selector === `style[data-plugin-css="${tag.dataset.pluginCss}"]`) ?? null,
    querySelectorAll: selector => [...styles].filter(tag => selector === `style[data-plugin-css="${tag.dataset.pluginCss}"]`),
    createElement: () => ({ dataset: {}, remove() { styles.delete(this); } }),
    head: { appendChild: tag => styles.add(tag) },
  };
  let entry;
  new Function('window', 'document', source)({ __ModuleLoader__: { load: mod => { entry = mod; } } }, document);
  const factory = () => entry.factory(() => ({ createElement() {} }));
  function mount(mod) {
    const cleanup = [];
    mod.apply({ inject() {}, effect(fn) { const off = fn(); if (off) cleanup.push(off); } });
    return () => { while (cleanup.length) cleanup.pop()(); };
  }
  return { styles, factory, mount, document };
}

test('Thinking owns its two styles only while mounted, including overlapping clients', () => {
  const { styles, factory, mount } = harness();
  const mod = factory();
  assert.equal(styles.size, 0, 'loading a factory does not install CSS');
  for (let i = 0; i < 3; i++) {
    const first = mount(mod);
    const second = mount(factory());
    assert.deepEqual([...styles].map(tag => tag.dataset.pluginCss).sort(), [settings, slider]);
    assert.ok([...styles].every(tag => tag.textContent.length > 0));
    first();
    assert.equal(styles.size, 2);
    second();
    assert.equal(styles.size, 0);
  }
});

for (const newerFirst of [true, false]) test(`divergent Thinking versions keep independent settings CSS (newerFirst=${newerFirst})`, () => {
  const { styles, factory, mount, document } = harness();
  const old = mount(factory());
  let entry;
  const changed = source.replace('.O9xm1q_settingsRoot{', '.O9xm1q_settingsRoot{--revision:2;');
  new Function('window', 'document', changed)({ __ModuleLoader__: { load: mod => { entry = mod; } } }, document);
  const next = mount(entry.factory(() => ({ createElement() {} })));
  assert.equal(styles.size, 3, 'only the unchanged slider should be shared');
  const settingsTags = () => [...styles].filter(tag => tag.dataset.pluginCss === settings);
  assert.deepEqual(settingsTags().map(tag => tag.textContent.includes('--revision:2')), [false, true]);
  (newerFirst ? next : old)();
  assert.deepEqual(settingsTags().map(tag => tag.textContent.includes('--revision:2')), [!newerFirst]);
  (newerFirst ? old : next)();
  assert.equal(styles.size, 0);
});

test('only the composer model flyout occupies the right half and doubles the list limit', () => {
  const { styles, factory, mount } = harness();
  const dispose = mount(factory());
  const css = [...styles].find(tag => tag.dataset.pluginCss === slider).textContent;
  dispose();
  const rules = css.split('}').filter(rule => /_model(Menu|Search|GroupLabel|Option)|data-seat-model-menu/.test(rule));
  const menu = rules.find(rule => rule.includes('[data-seat-model-menu][data-composer-menu]'));
  assert.ok(menu, rules.join('\n'));
  assert.match(menu, /left:\s*50%/);
  assert.match(menu, /right:\s*var\(--te-panel-pad\)/);
  assert.match(menu, /max-height:\s*min\(440px,/);
  const mobile = readFileSync(new URL('../src/client/mobile/styles-layout.js', import.meta.url), 'utf8');
  assert.doesNotMatch(mobile, /\[data-seat-model-menu\]\s*\{[^}]*220px/);
  assert.match(mobile, /\[data-seat-panel\]:has\(> \[data-composer-menu\]\)\s*\{[^}]*overflow: visible !important/);
});

test('Thinking never removes a pre-existing style owned by the host', () => {
  const { styles, factory, mount } = harness();
  const native = { dataset: { pluginCss: settings }, textContent: 'host' };
  styles.add(native);
  const dispose = mount(factory());
  const second = mount(factory());
  assert.equal(styles.size, 3);
  assert.equal(native.textContent, 'host');
  assert.ok([...styles].some(tag => tag.dataset.pluginCss === settings && tag.textContent.includes('.O9xm1q_settingsRoot')));
  second();
  assert.equal(styles.size, 3);
  dispose();
  assert.deepEqual([...styles], [native]);
});
