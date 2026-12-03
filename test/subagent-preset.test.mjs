import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseDocument } from 'yaml';
import { Context } from '@deepseek-ai/cordis';

const native = `- insert:
    - id: preset-cordis
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: cordis
        order: 4
        plugins:
          - id: untouched
            name: untouched
            disabled: !!js process.platform === 'win32'
          - id: delegation
            name: cordis:group
            group: true
            isolate: { workflowEngine: true }
            config:
              - id: tool-subagent-control
                name: '@deepseek-ai/dsh-tool-subagent-control'
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
                config: { provider: spawn, toolName: subagent, modelSelection: true, modelDiscovery: true, maxDepth: 2 }
              - id: tool-subagent-fork
                name: '@deepseek-ai/dsh-tool-subagent'
                config: { provider: fork, toolName: subagent_fork }
              - id: workflow-ptc
                name: '@deepseek-ai/dsh-workflow-ptc'
                disabled: true
                config: { provider: spawn }
              - id: tool-workflow
                name: '@deepseek-ai/dsh-tool-workflow'
                disabled: true
`;
const tags = [{ tag: 'tag:yaml.org,2002:js', resolve: value => ({ expression: value }) }];
const parsed = source => parseDocument(source, { customTags: tags }).toJS();
const load = () => import('../scripts/subagent-presets.mjs').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('subagent-presets.mjs')) throw error;
  return {};
});

test('remaps native delegation consumers without copying or replacing their implementations', async () => {
  const { adaptPreset } = await load();
  assert.equal(typeof adaptPreset, 'function', 'Toolkit must compile a scoped native preset overlay');
  const [patch] = parsed(adaptPreset(native, 'cordis'));
  const [original] = parsed(native)[0].insert;
  assert.equal(patch.id, original.id);
  assert.equal(patch.name, original.name);
  const [untouched, delegation] = patch.config.plugins;
  assert.deepEqual(untouched, original.config.plugins[0]);
  assert.deepEqual(delegation.isolate, { workflowEngine: true });
  const [control, routing, workflowTool] = delegation.config;
  assert.deepEqual(control, original.config.plugins[1].config[0]);
  assert.deepEqual(workflowTool, original.config.plugins[1].config[4]);
  assert.deepEqual(routing.isolate, { subagents: true });
  const [bridge, spawn, fork, workflow] = routing.config;
  assert.equal(bridge.name, 'spig-dsh-toolkit/subagent-routing');
  assert.equal(spawn.name, original.config.plugins[1].config[1].name);
  assert.deepEqual(spawn, original.config.plugins[1].config[1]);
  assert.deepEqual(fork, original.config.plugins[1].config[2]);
  assert.deepEqual(workflow, original.config.plugins[1].config[3]);
});

test('requires the expected native provider wiring before generating an overlay', async () => {
  const { adaptPreset } = await load();
  assert.equal(typeof adaptPreset, 'function', 'Toolkit must compile a scoped native preset overlay');
  assert.throws(() => adaptPreset(native.replace('provider: fork', 'provider: other'), 'cordis'), /fork/);
});

test('native runtime remains untouched when the Toolkit publishes the delegator in an isolated realm', async () => {
  const root = new Context();
  const nativeSubagents = { getProvider: () => 'native' };
  const bridge = { getProvider: () => 'toolkit' };
  root.reflect.provide('subagents', nativeSubagents);
  const enable = () => root.plugin(ctx => { ctx.reflect.provide('spigSubagentSelection', { bridge }); });
  try {
    const { apply, inject } = await import('spig-dsh-toolkit/subagent-routing').catch(error => {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('bridge.js')) throw error;
      return {};
    });
    assert.equal(typeof apply, 'function', 'bundle must export the isolated bridge');
    const scope = root.isolate('subagents');
    const fiber = scope.plugin({ apply, inject });
    await fiber;
    assert.equal(root.get('subagents').getProvider(), 'native');
    const stable = scope.get('subagents');
    assert.equal(stable?.getProvider(), 'native');
    const feature = enable();
    await feature.await();
    assert.equal(stable.getProvider(), 'toolkit');
    await feature.dispose();
    assert.equal(stable.getProvider(), 'native');
    assert.equal(scope.get('subagents'), stable);
    await fiber.dispose();
    assert.equal(scope.get('subagents'), undefined);
  } finally {
    await root.fiber.dispose();
  }
});

test('profile bundle leaves official model selection and limits intact', () => {
  const patch = parsed(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'));
  assert.ok(!patch.some(row => row.id === 'subagent-model-selection-settings'));
  assert.ok(!patch.some(row => row.disabled && ['subagent', 'ui-settings-subagent'].includes(row.id)));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.dsh.bundle.patch.includes('./subagent-presets.patch.yml'));
});
