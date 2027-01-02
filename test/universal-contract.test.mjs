import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('a cold component registry exposes each real descriptor, including Thinking', async () => {
  const { DEFAULT_COMPONENTS } = await import('../src/components/index.js');
  assert.equal(DEFAULT_COMPONENTS.length, 11);
  for (const component of DEFAULT_COMPONENTS) {
    const mod = await import(`../src/components/${component.id}.js`);
    assert.ok(Object.values(mod).includes(component), `${component.id} did not load its own descriptor`);
  }
});

test('preset bridge survives removal of the selector and delegates once to native subagents', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const target = pkg.exports['./subagent-routing'];
  assert.ok(target.startsWith('./src/core/'), 'preset entry must not disappear with a component');
  const bridge = await import('spig-dsh-toolkit/subagent-routing');
  let installed, calls = 0;
  const spec = { parent: 'test' };
  bridge.apply({
    get: () => undefined,
    [Symbol.for('cordis.root')]: { get: () => ({ startActivation(input) { calls++; return input; } }) },
    reflect: { provide(key, value) { assert.equal(key, 'subagents'); installed = value; } },
  });
  assert.equal(installed.spigSubagentRouting, false);
  assert.equal(installed.startActivation(spec), spec);
  assert.equal(calls, 1);
});

test('the loader sees an exact DSH contract before applying whole-preset replacements', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const patch = readFileSync(new URL('../subagent-presets.patch.yml', import.meta.url), 'utf8');
  assert.equal(pkg.engines.dsh, '0.3.0-rc.5');
  assert.ok(patch.split('\n').slice(0, 5).some(line => line.includes(pkg.engines.dsh)));
  assert.notEqual(pkg.version, '2.3.7', 'distinct identity from seven-component and Mobile baselines');
});
