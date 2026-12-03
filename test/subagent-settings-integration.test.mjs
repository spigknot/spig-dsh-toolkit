import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { thinkingProviderComponent } from '../src/components/thinking-provider.js';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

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
  const picker = source('components/thinking-provider/lib/client.js');
  assert.equal((picker.match(/function Slider\(/gu) ?? []).length, 1);
  assert.doesNotMatch(picker, /slots\.inject\(SLOT_NAME, \(\) => registerComponentSlot\(switches, "settings"/u);
  assert.match(picker, /position:\s*"static"[^}]*maxHeight:\s*"220px"/u);
  assert.match(picker, /panelRef\.current\?\.focus\(\{ preventScroll: true \}\)/u);
  assert.match(source('src/client/subagent-selection-client.js'), /h\(Slider,/u);
});
