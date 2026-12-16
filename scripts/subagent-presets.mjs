import { deepStrictEqual } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMap, isSeq, parseDocument } from 'yaml';

export const PRESETS = ['standard', 'ptc', 'cordis'];
const TAGS = [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }];
const DELEGATORS = new Map([
  ['tool-subagent', 'spawn'],
  ['tool-subagent-fork', 'fork'],
]);

/** Transform only the native delegation rows. Preserve the upstream YAML, including !!js. */
export function adaptPreset(source, preset) {
  const doc = parseDocument(source, { customTags: TAGS });
  const assert = (condition, message) => {
    if (!condition) throw new Error(`DSH preset ${preset}: ${message}`);
  };
  assert(doc.errors.length === 0, doc.errors[0]?.message);
  const rows = doc.getIn([0, 'insert'], true);
  assert(doc.contents?.items?.length === 1 && isSeq(rows) && rows.items.length === 1, 'expected one declaration insert');
  const row = rows.items[0];
  assert(isMap(row) && row.get('id') === `preset-${preset}` && row.get('name') === '@deepseek-ai/dsh-agent-preset', 'unexpected declaration');
  const config = row.get('config');
  assert(isMap(config) && config.get('id') === preset, 'unexpected declaration config');
  const plugins = config.get('plugins');
  assert(isSeq(plugins), 'missing plugins list');
  const groups = plugins.items.filter(item => isMap(item) && item.get('id') === 'delegation');
  const group = groups[0];
  assert(groups.length === 1 && group.get('name') === 'cordis:group' && group.get('group') === true, 'missing native delegation group');
  const children = group.get('config');
  assert(isSeq(children), 'missing native delegation rows');
  const routing = doc.createNode({
    id: 'spig-subagent-routing',
    name: 'cordis:group',
    group: true,
    isolate: { subagents: true },
    config: [{ id: 'spig-subagent-routing-bridge', name: 'spig-dsh-toolkit/subagent-routing' }],
  });
  const nested = routing.get('config').items;
  for (const [id, provider] of DELEGATORS) {
    const matches = children.items.filter(item => isMap(item) && item.get('id') === id);
    const tool = matches[0];
    assert(matches.length === 1 && tool.get('name') === '@deepseek-ai/dsh-tool-subagent', `missing native ${provider} tool`);
    const settings = tool.get('config');
    assert(isMap(settings) && settings.get('provider') === provider && settings.get('toolName') === (provider === 'fork' ? 'subagent_fork' : 'subagent'), `unexpected native ${provider} wiring`);
    nested.push(tool);
  }
  const workflows = children.items.filter(item => isMap(item) && item.get('id') === 'workflow-ptc');
  assert(workflows.length === 1 && workflows[0].get('name') === '@deepseek-ai/dsh-workflow-ptc', 'unexpected native workflow engine');
  nested.push(workflows[0]);
  const routed = new Set(nested.slice(1));
  const first = children.items.findIndex(item => routed.has(item));
  children.items = children.items.flatMap((item, index) => index === first ? [routing] : routed.has(item) ? [] : [item]);
  doc.contents.items = [row];
  doc.commentBefore = null;
  const adapted = String(doc);
  // Pre-load gate (§7.3): refuse the overlay mechanically before it can be
  // written or applied unless the adaptation moved only the delegation rows.
  verifyAdaptedPreset(source, adapted, preset);
  return adapted;
}

function declarationFrom(text, preset) {
  const doc = parseDocument(text, { customTags: TAGS });
  if (doc.errors.length) throw new Error(`DSH preset ${preset}: ${doc.errors[0].message}`);
  const [first] = doc.toJS();
  const declaration = first?.insert ? first.insert[0] : first;
  if (!isMapLike(declaration) || declaration.config?.id !== preset || !Array.isArray(declaration.config?.plugins)) {
    throw new Error(`DSH preset ${preset}: expected one preset declaration`);
  }
  return declaration;
}

function isMapLike(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameRow(a, b) {
  try {
    deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prove an adapted preset differs from its upstream source only by moving
 * the native delegation rows (tool-subagent, tool-subagent-fork,
 * workflow-ptc) into the isolated `spig-subagent-routing` group. Every other
 * row — tool-office included, wherever the preset ships it — must survive
 * verbatim and outside that group. Throws with the preset name on drift so
 * `run()` refuses to write/publish an incompatible overlay.
 */
export function verifyAdaptedPreset(source, adapted, preset) {
  const fail = (message) => {
    throw new Error(`DSH preset ${preset}: ${message}`);
  };
  const original = declarationFrom(source, preset);
  const overlay = declarationFrom(adapted, preset);
  if (overlay.id !== original.id || overlay.name !== original.name) fail('unexpected declaration');
  if (!sameRow(original.config.order, overlay.config.order)) fail('config.order changed during adaptation');

  const plugins = (declaration) => declaration.config.plugins;
  const originalPlugins = plugins(original);
  const overlayPlugins = plugins(overlay);
  if (originalPlugins.length !== overlayPlugins.length) {
    const missing = originalPlugins.find((row) => !overlayPlugins.some((other) => other.id === row.id));
    fail(`plugin count changed (${originalPlugins.length} -> ${overlayPlugins.length}); row "${missing?.id ?? '?'}" lost`);
  }
  for (let index = 0; index < originalPlugins.length; index += 1) {
    const before = originalPlugins[index];
    const after = overlayPlugins[index];
    if (before.id !== after.id) {
      fail(`plugin sequence changed at index ${index} ("${before.id}" -> "${after.id}"); non-delegation rows must be preserved verbatim`);
    }
    if (before.id !== 'delegation' && !sameRow(before, after)) {
      fail(`plugin "${before.id}" changed during adaptation; non-delegation rows must be preserved verbatim`);
    }
  }

  const delegationOf = (declaration) => plugins(declaration).filter((row) => row.id === 'delegation');
  const [originalDelegation] = delegationOf(original);
  const [overlayDelegation] = delegationOf(overlay);
  if (delegationOf(original).length !== 1 || delegationOf(overlay).length !== 1) fail('missing native delegation group');
  if (!sameRow(
    { name: originalDelegation.name, group: originalDelegation.group, isolate: originalDelegation.isolate },
    { name: overlayDelegation.name, group: overlayDelegation.group, isolate: overlayDelegation.isolate },
  )) fail('delegation group declaration changed');

  const routedIds = [...DELEGATORS.keys(), 'workflow-ptc'];
  const expectedChildren = [];
  let routingInserted = false;
  for (const row of originalDelegation.config) {
    if (routedIds.includes(row.id)) {
      if (!routingInserted) {
        expectedChildren.push('spig-subagent-routing');
        routingInserted = true;
      }
    } else expectedChildren.push(row.id);
  }
  const overlayChildren = overlayDelegation.config;
  const overlayChildIds = overlayChildren.map((row) => row.id);
  if (!sameRow(overlayChildIds, expectedChildren)) {
    fail(`delegation rows changed (expected [${expectedChildren.join(', ')}], got [${overlayChildIds.join(', ')}])`);
  }
  for (const row of originalDelegation.config) {
    if (routedIds.includes(row.id)) continue;
    if (!sameRow(row, overlayChildren.find((other) => other.id === row.id))) {
      fail(`delegation row "${row.id}" changed during adaptation`);
    }
  }

  const routings = overlayChildren.filter((row) => row.id === 'spig-subagent-routing');
  const [routing] = routings;
  if (routings.length !== 1 || routing.name !== 'cordis:group' || routing.group !== true || !sameRow(routing.isolate, { subagents: true })) {
    fail('missing or malformed spig-subagent-routing group');
  }
  const expectedRouted = ['spig-subagent-routing-bridge', ...routedIds];
  const actualRouted = routing.config.map((row) => row.id);
  if (!sameRow(actualRouted, expectedRouted)) {
    fail(`routing group rows changed (expected [${expectedRouted.join(', ')}], got [${actualRouted.join(', ')}])`);
  }
  if (routing.config[0].name !== 'spig-dsh-toolkit/subagent-routing') fail('routing bridge row changed');
  for (const id of routedIds) {
    const before = originalDelegation.config.find((row) => row.id === id);
    const after = routing.config.find((row) => row.id === id);
    if (!sameRow(before, after)) fail(`routed row "${id}" changed during adaptation`);
  }
  return true;
}

/**
 * Hard pin: the overlay is generated only from the exact DSH build named by
 * `engines.dsh` in this repo's package.json (the lead-owned source of the
 * pin). A different runtime — e.g. rc.1 — is refused before anything is
 * adapted or written, with no lockfile or install involved. A missing pin
 * fails closed.
 */
export function assertPinnedPresetVersion(actual, expected) {
  if (typeof expected !== 'string' || expected.length === 0) {
    throw new Error('DSH preset overlay: engines.dsh pin is missing in package.json; refusing to generate');
  }
  if (actual !== expected) {
    throw new Error(`DSH preset overlay refuses @deepseek-ai/dsh-web-app ${actual}: engines.dsh pins ${expected}. Point DSH_INSTALL_DIR at the pinned DSH build.`);
  }
  return true;
}

// Offline drift guard for the checked-in overlay at 0133b1c. Update only after
// comparing a regenerated overlay with the pinned upstream via --check.
export function checkPresetSnapshot(overlay, pin) {
  const digest = createHash('sha256').update(overlay.replaceAll('\r\n', '\n')).digest('hex');
  if (pin !== '0.2.2-rc.5' || digest !== '7ebfbf74d065dd18d067d20471c40a25a0723ff2357b0a4fd2ede649600a5dd2') {
    throw new Error('Preset snapshot mismatch: verify the pinned upstream with scripts/subagent-presets.mjs --check before updating the reference.');
  }
}

function run() {
  const runtime = process.env.DSH_INSTALL_DIR;
  if (!runtime) throw new Error('Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh package. For Desktop/ASAR run this script with Electron in Node mode.');
  const anchor = join(runtime, 'package.json');
  const manifest = JSON.parse(readFileSync(anchor, 'utf8'));
  if (manifest.name !== '@deepseek-ai/dsh') throw new Error('DSH_INSTALL_DIR is not an installed DSH package');
  const bundled = createRequire(anchor).resolve('@deepseek-ai/dsh-web-app/package.json');
  const version = JSON.parse(readFileSync(bundled, 'utf8')).version;
  const expectedVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).engines?.dsh;
  assertPinnedPresetVersion(version, expectedVersion);
  const overrides = PRESETS.map(preset => {
    const source = readFileSync(join(dirname(bundled), 'presets', `${preset}.patch.yml`), 'utf8');
    const adapted = adaptPreset(source, preset);
    verifyAdaptedPreset(source, adapted, preset);
    return adapted;
  });
  const expected = [
    `# Generated by scripts/subagent-presets.mjs from @deepseek-ai/dsh-web-app ${version}.`,
    '# DSH only patches full preset declarations. Keep non-delegation rows identical to upstream.',
    ...overrides,
  ].join('\n');
  const target = new URL('../subagent-presets.patch.yml', import.meta.url);
  if (process.argv.includes('--check')) {
    if (readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== expected) throw new Error('Native presets changed: regenerate the overlay and review the diff.');
    console.log(`Spig Toolkit: delegation overlay matches DSH ${version}.`);
  } else {
    writeFileSync(target, expected, 'utf8');
    console.log(`Spig Toolkit: generated ${PRESETS.length} preset overrides for DSH ${version}.`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) run();
