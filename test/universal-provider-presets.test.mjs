/**
 * A8/T7 (documento-mestre §7.3): pre-load compatibility proof for the three
 * presets (standard, ptc, cordis) against the rc.5 composition shape.
 *
 * The overlay generator must mechanically prove, before anything is applied,
 * that only the native delegation rows move into the isolated routing group
 * and every other row — notably `tool-document` where rc.5 ships it — survives
 * byte-semantically identical and outside that group. The shipped rc.5
 * `subagent-presets.patch.yml` is locked as-is (regenerating or trimming
 * `tool-document` to make an older runtime boot is explicitly out of scope).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseDocument, stringify } from 'yaml';

const tags = [{ tag: 'tag:yaml.org,2002:js', resolve: (value) => ({ expression: value }) }];
const parsed = (source) => parseDocument(source, { customTags: tags }).toJS();

const load = () => import('../scripts/subagent-presets.mjs');

function sourceFor(preset) {
  // Mirrors the rc.5 shape: tool-document is a top-level plugin row (absent
  // only from the minimal cordis composition), delegation children are the
  // control tool, the two delegators, the workflow engine and its tool.
  const office = preset === 'cordis'
    ? ''
    : `          - id: tool-document
            name: '@deepseek-ai/dsh-tool-document'
            config: { enabled: true }
`;
  return `- insert:
    - id: preset-${preset}
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ${preset}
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
                config: { provider: spawn, toolName: subagent, modelSelection: true, maxDepth: 2 }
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
${office}          - id: present
            name: '@deepseek-ai/dsh-tool-present'
`;
}

function parts(declaration) {
  const plugins = declaration.config.plugins;
  const delegation = plugins.find((row) => row.id === 'delegation');
  const routing = delegation.config.find((row) => row.id === 'spig-subagent-routing');
  return { plugins, delegation, routing };
}

test('generator covers exactly the three rc.5 presets', async () => {
  const { PRESETS } = await load();
  assert.deepEqual(PRESETS, ['standard', 'ptc', 'cordis']);
});

test('preset overlay is hard-pinned to engines.dsh: wrong version refused with no lock/install involved', async () => {
  const { assertPinnedPresetVersion } = await load();
  assert.equal(typeof assertPinnedPresetVersion, 'function', 'Toolkit must expose the version pin gate');
  assert.equal(assertPinnedPresetVersion('0.3.0-rc.5', '0.3.0-rc.5'), true);
  assert.throws(() => assertPinnedPresetVersion('0.2.1-rc.1', '0.3.0-rc.5'), /0\.2\.1-rc\.1/);
  assert.throws(() => assertPinnedPresetVersion('0.2.1-rc.1', '0.3.0-rc.5'), /0\.3\.0-rc\.5/);
  assert.throws(() => assertPinnedPresetVersion('0.3.0-rc.5', ''), /engines\.dsh/);
  assert.throws(() => assertPinnedPresetVersion('0.3.0-rc.5', undefined), /engines\.dsh/);
  // run()'s source of truth is package.json engines.dsh (set by the lead to
  // the exact pinned string); the script must read it from there.
  const script = readFileSync(new URL('../scripts/subagent-presets.mjs', import.meta.url), 'utf8');
  assert.match(script, /engines\?\.dsh/, 'run() reads the pin from package.json engines.dsh');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.engines?.dsh, '0.3.0-rc.5', 'pin source carries the exact approved string (lead-owned)');
  assert.equal(assertPinnedPresetVersion(pkg.engines.dsh, pkg.engines.dsh), true);
});

for (const preset of ['standard', 'ptc', 'cordis']) {
  test(`0.3 ${preset}: only delegation rows move; every other row (incl. tool-document) is preserved`, async () => {
    const { adaptPreset } = await load();
    assert.equal(typeof adaptPreset, 'function');
    const source = sourceFor(preset);
    const [original] = parsed(source)[0].insert;
    const [adaptedTop] = parsed(adaptPreset(source, preset));
    const adapted = adaptedTop.insert ? adaptedTop.insert[0] : adaptedTop;
    const orig = parts(original);
    const out = parts(adapted);

    assert.equal(adapted.id, original.id);
    assert.equal(adapted.name, original.name);
    assert.equal(adapted.config.id, preset);
    assert.deepEqual(
      out.plugins.map((row) => row.id),
      orig.plugins.map((row) => row.id),
      'plugin order/count unchanged',
    );
    assert.deepEqual(out.plugins[0], orig.plugins[0], 'non-delegation rows identical (incl. !!js)');
    assert.deepEqual(out.delegation.isolate, orig.delegation.isolate);

    const byId = (rows, id) => rows.find((row) => row.id === id);
    const routedIds = ['tool-subagent', 'tool-subagent-fork', 'workflow-ptc'];
    const keptIds = orig.delegation.config.map((row) => row.id).filter((id) => !routedIds.includes(id));
    const expectedDelegationIds = [];
    let routingInserted = false;
    for (const row of orig.delegation.config) {
      if (routedIds.includes(row.id)) {
        if (!routingInserted) {
          expectedDelegationIds.push('spig-subagent-routing');
          routingInserted = true;
        }
      } else expectedDelegationIds.push(row.id);
    }
    assert.deepEqual(
      out.delegation.config.map((row) => row.id),
      expectedDelegationIds,
      'delegation keeps every non-routed row in place, routing group at the first routed slot',
    );
    for (const id of keptIds) {
      assert.deepEqual(byId(out.delegation.config, id), byId(orig.delegation.config, id), `${id} survives verbatim`);
    }
    assert.deepEqual(
      out.routing.config.map((row) => row.id),
      ['spig-subagent-routing-bridge', ...routedIds],
    );
    for (const id of routedIds) {
      assert.deepEqual(byId(out.routing.config, id), byId(orig.delegation.config, id), `${id} moved verbatim`);
      assert.equal(byId(out.delegation.config, id), undefined, `${id} not duplicated at delegation level`);
    }
    assert.deepEqual(out.routing.isolate, { subagents: true });

    const officeOriginal = orig.plugins.find((row) => row.id === 'tool-document');
    const officeAdapted = out.plugins.find((row) => row.id === 'tool-document');
    if (officeOriginal) {
      assert.deepEqual(officeAdapted, officeOriginal, 'tool-document survives adaptation untouched');
      assert.equal(
        out.routing.config.find((row) => row.id === 'tool-document'),
        undefined,
        'tool-document is never pulled into the routing group',
      );
    } else {
      assert.equal(officeAdapted, undefined, 'no tool-document is invented where upstream has none');
    }
  });
}

test('verifyAdaptedPreset refuses an overlay that drops tool-document (pre-load gate)', async () => {
  const { adaptPreset, verifyAdaptedPreset } = await load();
  assert.equal(typeof verifyAdaptedPreset, 'function', 'Toolkit must expose the mechanical pre-load proof');
  const source = sourceFor('standard');
  const adapted = adaptPreset(source, 'standard');
  assert.equal(verifyAdaptedPreset(source, adapted, 'standard'), true);

  const tampered = parsed(adapted);
  const declaration = tampered[0].insert ? tampered[0].insert[0] : tampered[0];
  declaration.config.plugins = declaration.config.plugins.filter((row) => row.id !== 'tool-document');
  assert.throws(() => verifyAdaptedPreset(source, stringify(tampered), 'standard'), /tool-document/);
});

test('verifyAdaptedPreset refuses rewired delegators and touched non-delegation rows', async () => {
  const { adaptPreset, verifyAdaptedPreset } = await load();
  const source = sourceFor('ptc');
  const adapted = adaptPreset(source, 'ptc');

  // Textual tampers keep the !!js row intact (a JS round-trip would drop it).
  const rewired = adapted.replace('provider: spawn', 'provider: other');
  assert.notEqual(rewired, adapted);
  assert.throws(() => verifyAdaptedPreset(source, rewired, 'ptc'), /tool-subagent/);

  const touched = adapted.replace('name: untouched', 'name: changed');
  assert.notEqual(touched, adapted);
  assert.throws(() => verifyAdaptedPreset(source, touched, 'ptc'), /untouched|non-delegation|plugins\[0\]/);
});

test('an rc.1-shaped preset (pre-workflow contract) is refused pre-load, with no install or lock involved', async () => {
  const { adaptPreset } = await load();
  // rc.1 predates the workflow-ptc engine row inside the delegation group
  // (documento-mestre §7.1: rc.1→rc.2 changed delegation contracts). The
  // generator's structural asserts must reject it from the string alone.
  const rc1Shaped = sourceFor('standard').replace(
    /              - id: workflow-ptc\n                name: '@deepseek-ai\/dsh-workflow-ptc'\n                disabled: true\n                config: \{ provider: spawn \}\n/,
    '',
  );
  assert.ok(!rc1Shaped.includes('workflow-ptc'), 'fixture really is the old shape');
  assert.throws(() => adaptPreset(rc1Shaped, 'standard'), /workflow/);
});

test('shipped 0.3 patch keeps tool-document (standard/ptc) and moves only delegation rows', () => {
  const patch = parsed(readFileSync(new URL('../subagent-presets.patch.yml', import.meta.url), 'utf8'));
  assert.deepEqual(patch.map((row) => row.id), ['preset-standard', 'preset-ptc', 'preset-cordis']);
  for (const declaration of patch) {
    const preset = declaration.config.id;
    const { delegation, routing } = parts(declaration);
    assert.ok(routing, `${preset}: routing group present`);
    assert.deepEqual(
      routing.config.map((row) => row.id),
      ['spig-subagent-routing-bridge', 'tool-subagent', 'tool-subagent-fork', 'workflow-ptc'],
      `${preset}: routing group holds bridge + native delegators only`,
    );
    const offices = declaration.config.plugins.filter((row) => row.id === 'tool-document');
    assert.equal(offices.length, preset === 'cordis' ? 0 : 1, `${preset}: tool-document count preserved`);
    assert.equal(
      routing.config.find((row) => row.id === 'tool-document'),
      undefined,
      `${preset}: tool-document was not removed into the routing group`,
    );
    for (const id of ['tool-subagent', 'tool-subagent-fork', 'workflow-ptc']) {
      assert.equal(delegation.config.find((row) => row.id === id), undefined, `${preset}: ${id} moved exactly once`);
    }
  }
});
