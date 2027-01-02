// A7/A9 · T6 — physical removal of each component must not require
// changes in its siblings. Revised proof (no production changes):
//  - disposable base tree under TEMP with its OWN dependencies installed
//    once (`pnpm install --offline --frozen-lockfile --ignore-scripts`);
//    every case is a subcopy WITHOUT node_modules resolving from that base
//    (never a copy/link of the original tree's node_modules, whose internal
//    junctions would point back to the original checkout);
//  - survivors must be REAL descriptors (signature identical to the
//    full-tree baseline, not the unavailable fallback), enabled and
//    mounted through the real
//    component manager with fakes only (bare Cordis Context, temp state),
//    and their mount states must match the full-tree baseline — so a
//    broken-but-same-id descriptor cannot pass as green;
//  - for EVERY removal the client bundle is rebuilt in the subcopy and its
//    factory is actually executed with a fake require.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORDER = [
  'subscriptions', 'thinking-provider', 'session-search', 'general-configs',
  'subagent-selection', 'archive-manager', 'compaction-selector', 'mobile', 'stt',
  'operations', 'performance',
];

// Physical unit of each component: host wrapper + subtree + owned client
// files (the ones scripts/build.mjs bundles for that id). `route-attempt.js`
// sits at src/components/ root and is shared infrastructure, not a unit.
// native-model-picker / settings-picker are CORE clients, not subscriptions.
const UNITS = {
  subscriptions: [
    'src/components/subscriptions.js', 'components/subscriptions',
  ],
  'thinking-provider': [
    'src/components/thinking-provider.js', 'components/thinking-provider',
  ],
  'session-search': [
    'src/components/session-search.js', 'src/components/session-search',
    'src/client/session-search-client.js', 'src/client/search-global.js',
    'src/client/search-find-view.js', 'src/client/search-find.js',
    'src/client/search-driver.js',
  ],
  'general-configs': [
    'src/components/general-configs.js', 'src/components/general-configs',
    'src/client/general-configs-client.js', 'src/client/general-configs',
  ],
  'subagent-selection': [
    'src/components/subagent-selection.js', 'src/components/subagent-selection',
    'src/client/subagent-selection-client.js', 'src/client/subagent-model-dialog.js',
  ],
  'archive-manager': [
    'src/components/archive-manager.js', 'src/components/archive-manager',
    'src/client/archive-manager-client.js',
  ],
  'compaction-selector': [
    'src/components/compaction-selector.js', 'src/components/compaction-selector',
    'src/client/compaction-selector-client.js',
  ],
  mobile: [
    'src/components/mobile.js', 'src/components/mobile',
    'src/client/mobile-client.js', 'src/client/mobile',
  ],
  stt: [
    'src/components/stt.js', 'src/components/stt',
    'src/client/stt-client.js', 'src/client/stt',
  ],
  operations: [
    'src/components/operations.js', 'src/components/operations',
    'src/client/operations-client.js',
  ],
  performance: [
    'src/components/performance.js', 'src/components/performance',
    'src/client/performance-client.js',
  ],
};
const CORE_CLIENT_FILES = new Set([
  'src/client/toolkit-client.js',
  'src/client/native-model-picker.js',
  'src/client/settings-picker.js',
]);
// Client factory id in the generated bundle per host component id.
const CLIENT_ID = Object.fromEntries(ORDER.map((id) => [id, id]));

it('client build skips absent units but rejects a present Mobile missing its parts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'spig-client-parts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ['package.json', 'scripts/build.mjs', 'src/core/build-identity.js', ...CORE_CLIENT_FILES]) {
    cpSync(join(ROOT, file), join(dir, file));
  }
  const script = pathToFileURL(join(dir, 'scripts/build.mjs'));
  const { buildClientBundle } = await import(script);
  assert.doesNotMatch(buildClientBundle(), /"mobile": \(\(\) =>/);
  const orphan = 'src/client/mobile/core.js';
  cpSync(join(ROOT, orphan), join(dir, orphan));
  await assert.rejects(async () => (await import(`${script}?orphan`)).buildClientBundle(), /mobile.*mobile-client\.js/i);
  const entry = 'src/client/mobile-client.js';
  cpSync(join(ROOT, entry), join(dir, entry));
  await assert.rejects(async () => (await import(`${script}?partial`)).buildClientBundle(), /mobile.*locales\.js/i);
});

function listJs(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJs(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function componentOf(file) {
  const rel = relative(ROOT, file).replaceAll('\\', '/');
  const match = /^src\/components\/([^/]+)/.exec(rel);
  return match ? match[1].replace(/\.js$/, '') : null;
}

function isInside(file, relTarget) {
  const abs = resolve(ROOT, relTarget);
  return file === abs || file.startsWith(abs + '\\') || file.startsWith(abs + '/');
}

function staticSpecifiers(src) {
  const specs = [];
  for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/g)) specs.push(m[1]);
  for (const m of src.matchAll(/(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g)) specs.push(m[1]);
  return specs;
}

describe('A7/A9 T6 — no strong imports between sibling components', () => {
  it('no component file statically imports another component subtree', () => {
    const ownWrappers = new Set(['subscriptions.js', 'thinking-provider.js']);
    const files = listJs(join(ROOT, 'src', 'components'))
      .filter((f) => !ownWrappers.has(f.split(/[\\/]/).pop()))
      .filter((f) => !f.endsWith(join('src', 'components', 'index.js')));
    const violations = [];
    for (const file of files) {
      const own = componentOf(file);
      if (!own) continue;
      for (const spec of staticSpecifiers(readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('.')) continue;
        const target = resolve(dirname(file), spec);
        for (const other of ORDER) {
          if (other === own) continue;
          if (
            isInside(target, `src/components/${other}`)
            || isInside(target, `src/components/${other}.js`)
            || isInside(target, `components/${other}`)
          ) {
            violations.push(`${relative(ROOT, file)} -> ${spec}`);
          }
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  it('every src/client file is owned by exactly one unit or is core', () => {
    const uncovered = [];
    for (const file of listJs(join(ROOT, 'src', 'client'))) {
      const rel = relative(ROOT, file).replaceAll('\\', '/');
      if (CORE_CLIENT_FILES.has(rel)) continue;
      const owners = ORDER.filter((id) => UNITS[id].some((u) => rel === u || rel.startsWith(u + '/')));
      if (owners.length !== 1) uncovered.push(`${rel} owners=${owners.join(',') || 'none'}`);
    }
    assert.deepEqual(uncovered, []);
    // Core pickers must NOT be simulated as part of subscriptions.
    assert.equal(UNITS.subscriptions.includes('src/client/native-model-picker.js'), false);
    assert.equal(UNITS.subscriptions.includes('src/client/settings-picker.js'), false);
  });

  it('session-search scan is canonical in core and re-exported by the shim', async () => {
    const core = await import(pathToFileURL(join(ROOT, 'src/core/session-scan.js')).href);
    const shim = await import(pathToFileURL(join(ROOT, 'src/components/session-search/scan.js')).href);
    assert.equal(shim.SearchError, core.SearchError);
    assert.equal(shim.scanSessionRecords, core.scanSessionRecords);
    assert.equal(shim.encodeCursor, core.encodeCursor);
  });

  it('compaction switch marking in core is the subscriptions identity', async () => {
    const wire = await import(pathToFileURL(join(ROOT, 'src/core/compaction-switch-wire.js')).href);
    const subs = await import(pathToFileURL(join(ROOT, 'components/subscriptions/lib/compaction-switch-wire.js')).href);
    assert.equal(subs.markSwitchSummaryMessages, wire.markSwitchSummaryMessages);
    const marked = wire.markSwitchSummaryMessages([{ role: 'user', content: [{ type: 'text', text: 'x' }] }]);
    assert.equal(subs.isSwitchSummaryMessages(marked), true);
    assert.equal(wire.isSwitchSummaryMessages(marked), true);
  });

  it('prompt helpers have a single implementation shared with subscriptions', async () => {
    const core = await import(pathToFileURL(join(ROOT, 'src/core/compaction-prompt.js')).href);
    const agy = await import(pathToFileURL(join(ROOT, 'components/subscriptions/lib/antigravity-cli-local.js')).href);
    assert.equal(agy.buildPrompt, core.buildPrompt);
    assert.equal(agy.estimateMessageBytes, core.estimateMessageBytes);
    assert.equal(agy.safeToolCuts, core.safeToolCuts);
    assert.equal(agy.publicHistoryBytes, core.publicHistoryBytes);
    assert.equal(agy.MAX_AGY_PROMPT_BYTES, core.MAX_AGY_PROMPT_BYTES);
  });
});

// --- Disposable tree plumbing -------------------------------------------------
// One base under TEMP with its own offline-installed dependencies; cases are
// subcopies WITHOUT node_modules resolving bare imports by climbing to the
// base (Node directory walk). .git/.tmpdir/node_modules are never copied.

const COPY_EXCLUDED = new Set(['.git', '.tmpdir', 'node_modules']);
function copyTree() {
  return (src) => {
    const rel = relative(ROOT, src);
    if (rel === '') return true;
    return !rel.split(sep).some((part) => COPY_EXCLUDED.has(part) || part.endsWith('.tmpdir'));
  };
}

const HOST_SCRIPT = `
import { Context } from '@deepseek-ai/cordis';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const root = process.cwd();
mkdirSync(join(root, '.dsh-home'), { recursive: true });
const index = await import('./src/components/index.js');
const { createComponentRegistry } = await import('./src/core/registry.js');
const { ComponentStateStore } = await import('./src/core/state-store.js');
const { ToolkitComponentManager } = await import('./src/core/lifecycle.js');
const comps = index.DEFAULT_COMPONENTS;
for (const c of comps) {
  const mod = await import('./src/components/' + c.id + '.js');
  if (!Object.values(mod).includes(c)) throw new Error('Not a real descriptor: ' + c.id);
}
const registry = createComponentRegistry(comps);
const store = new ComponentStateStore({
  filePath: join(root, '.dsh-home/state.json'),
  defaults: Object.fromEntries(comps.map((c) => [c.id, true])),
});
const host = new Context();
host.reflect.provide('pluginManager', { listPlugins: async () => [] });
const mgr = new ToolkitComponentManager(host, {}, {
  registry, store, logger: { warn() {}, error() {}, info() {}, debug() {} },
});
await mgr.mountEnabled();
await new Promise((r) => setImmediate(r));
await new Promise((r) => setImmediate(r));
const rows = mgr.status().components;
console.log(JSON.stringify({
  ids: comps.map((c) => c.id),
  sig: Object.fromEntries(comps.map((c) => [c.id, {
    keys: Object.keys(c).sort(),
    title: c.title,
    defaultEnabled: c.defaultEnabled,
    settingsSectionId: c.settingsSectionId ?? null,
    hostName: c.hostPlugin?.name ?? null,
    hasResolveConfig: typeof c.resolveConfig === 'function',
    applyType: typeof c.hostPlugin?.apply,
  }])),
  states: Object.fromEntries(rows.map((c) => [c.id, c.state])),
  errors: Object.fromEntries(rows.map((c) => [c.id, c.error ?? null])),
}));
await mgr.disposeAll();
process.exit(0);
`;

const FACTORY_SCRIPT = `
globalThis.window = { __ModuleLoader__: { load(opts) { globalThis.__opts = opts; } } };
await import('./lib/client.js');
const stub = new Proxy(function () {}, {
  get(t, p) { if (p === Symbol.toPrimitive) return () => ''; if (p === 'then') return undefined; return stub; },
  apply() { return stub; },
  construct() { return stub; },
});
const exports = globalThis.__opts.factory(() => stub);
console.log(JSON.stringify({
  name: exports.name,
  injectIsArray: Array.isArray(exports.inject),
  applyType: typeof exports.apply,
  versionType: typeof exports.version,
}));
process.exit(0);
`;

function runNodeScript(dir, script, timeout = 240_000) {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: dir,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, DSH_HOME: join(dir, '.dsh-home') },
  });
  return JSON.parse(out.trim().split('\n').at(-1));
}

function buildAndExecuteFactory(dir, absentClientIds) {
  execFileSync(process.execPath, ['scripts/build.mjs'], {
    cwd: dir, encoding: 'utf8', timeout: 240_000,
  });
  const bundlePath = join(dir, 'lib/client.js');
  assert.equal(statSync(bundlePath).isFile(), true);
  const bundle = readFileSync(bundlePath, 'utf8');
  for (const clientId of absentClientIds) {
    assert.equal(
      new RegExp(`^  ${JSON.stringify(clientId)}:`, 'm').test(bundle), false,
      `bundle must not contain a factory entry for removed client ${clientId}`,
    );
  }
  // Core picker factories stay in every removal scenario.
  assert.match(bundle, /^  "native-model-picker":/m);
  assert.match(bundle, /^  "settings-picker":/m);
  const executed = runNodeScript(dir, FACTORY_SCRIPT);
  assert.equal(executed.name, 'spig-dsh-toolkit');
  assert.equal(executed.injectIsArray, true);
  assert.equal(executed.applyType, 'function');
  assert.equal(executed.versionType, 'string');
}

describe('A7/A9 T6 — physical removal in disposable trees', { timeout: 1_800_000 }, () => {
  let baseRoot;
  let baselineStates;
  let baselineSig;

  function makeCase(name) {
    const dir = join(baseRoot, 'cases', name);
    mkdirSync(dirname(dir), { recursive: true });
    cpSync(ROOT, dir, { recursive: true, filter: copyTree() });
    assert.equal(existsSync(join(dir, 'node_modules')), false,
      'case tree must own no node_modules (resolves from the disposable base)');
    assert.equal(lstatSync(dir).isSymbolicLink(), false);
    return dir;
  }

  function removeUnit(dir, id) {
    for (const rel of UNITS[id]) {
      const abs = join(dir, rel);
      assert.equal(existsSync(abs), true, `unit ${id} is missing before removal: ${rel}`);
      rmSync(abs, { recursive: true, force: true });
      assert.equal(existsSync(abs), false, `unit ${id} still present after removal: ${rel}`);
    }
  }

  function assertSurvivors(result, expectedIds) {
    assert.deepEqual(result.ids, expectedIds);
    for (const id of expectedIds) {
      assert.deepEqual(result.sig[id], baselineSig[id],
        `${id} must be the REAL descriptor (signature identical to baseline), not the unavailable fallback`);
      assert.equal(result.states[id], baselineStates[id],
        `${id} mount state must match the full-tree baseline`);
    }
  }

  before(async () => {
    const base = mkdtempSync(join(process.env.TEMP || process.env.TMP || tmpdir(), 'spig-t6-base-'));
    baseRoot = join(base, 'root');
    mkdirSync(baseRoot, { recursive: true });
    cpSync(ROOT, baseRoot, { recursive: true, filter: copyTree() });
    assert.equal(existsSync(join(baseRoot, '.git')), false);
    assert.equal(existsSync(join(baseRoot, '.tmpdir')), false);
    const pnpmArgs = ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'];
    if (process.platform === 'win32') {
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `pnpm ${pnpmArgs.join(' ')}`],
        { cwd: baseRoot, timeout: 900_000, encoding: 'utf8' });
    } else {
      execFileSync('pnpm', pnpmArgs, { cwd: baseRoot, timeout: 900_000, encoding: 'utf8' });
    }
    assert.equal(statSync(join(baseRoot, 'node_modules')).isDirectory(), true,
      'base tree must own its installed dependencies');
    const full = makeCase('full');
    assertSurvivorsRun(runNodeScript(full, HOST_SCRIPT));
    function assertSurvivorsRun(result) {
      assert.deepEqual(result.ids, ORDER);
      assert.equal(result.states.mobile, 'active');
      assert.equal(Object.values(result.states).includes('failed'), false);
      baselineSig = result.sig;
      baselineStates = result.states;
    }
    // Full tree also builds and its factory executes.
    buildAndExecuteFactory(full, []);
  }, { timeout: 1_800_000 });

  after(() => {
    if (baseRoot) rmSync(dirname(baseRoot), { recursive: true, force: true });
  });

  for (const removed of ORDER) {
    it(`removing ${removed}: real survivors mount as baseline, bundle builds + factory runs`, { timeout: 900_000 }, () => {
      const dir = makeCase(`without-${removed}`);
      removeUnit(dir, removed);
      const result = runNodeScript(dir, HOST_SCRIPT);
      assertSurvivors(result, ORDER.filter((id) => id !== removed));
      buildAndExecuteFactory(dir, [CLIENT_ID[removed]]);
    });
  }

  it('Mobile alone: real descriptor mounts as baseline, bundle builds + factory runs', { timeout: 900_000 }, () => {
    const dir = makeCase('mobile-alone');
    for (const id of ORDER) if (id !== 'mobile') removeUnit(dir, id);
    const result = runNodeScript(dir, HOST_SCRIPT);
    assertSurvivors(result, ['mobile']);
    buildAndExecuteFactory(dir, ORDER.filter((id) => id !== 'mobile').map((id) => CLIENT_ID[id]));
  });

  // With `removing operations` and `removing subscriptions` above, these close
  // the presence matrix of the two components.
  it('neither Subscriptions nor SPIG Ops on disk: the other eight mount as baseline', { timeout: 900_000 }, () => {
    const dir = makeCase('without-both');
    removeUnit(dir, 'subscriptions');
    removeUnit(dir, 'operations');
    assertSurvivors(runNodeScript(dir, HOST_SCRIPT), ORDER.filter((id) => id !== 'subscriptions' && id !== 'operations'));
    buildAndExecuteFactory(dir, ['subscriptions', 'operations']);
  });

  it('SPIG Ops alone: mounts and publishes its service with every sibling gone', { timeout: 900_000 }, () => {
    const dir = makeCase('operations-alone');
    for (const id of ORDER) if (id !== 'operations') removeUnit(dir, id);
    assertSurvivors(runNodeScript(dir, HOST_SCRIPT), ['operations']);
    buildAndExecuteFactory(dir, ORDER.filter((id) => id !== 'operations'));
  });

  for (const [name, file] of [['wrapper', 'src/components/operations.js'], ['transitive module', 'src/components/operations/series.js']]) {
    it(`a broken SPIG Ops ${name} stays off and leaves every sibling intact`, { timeout: 900_000 }, () => {
      const dir = makeCase(`broken-operations-${name.replace(' ', '-')}`);
      writeFileSync(join(dir, file), "throw new Error('private');\n");
      const result = runNodeScript(dir, `
        const m = await import('./src/components/index.js');
        const ops = m.DEFAULT_COMPONENTS.find((c) => c.id === 'operations');
        console.log(JSON.stringify({ ids: m.DEFAULT_COMPONENTS.map((c) => c.id), enabled: ops.defaultEnabled, fallback: ops.title === ops.id,
          othersReal: m.DEFAULT_COMPONENTS.filter((c) => c !== ops).every((c) => c.title !== c.id) }));
      `);
      assert.deepEqual(result, { ids: ORDER, enabled: false, fallback: true, othersReal: true });
    });
  }

  it('a wrapper that fails to load inside surfaces sanitized, siblings intact', { timeout: 900_000 }, () => {
    const dir = makeCase('broken-mobile');
    writeFileSync(join(dir, 'src/components/mobile.js'),
      "throw new Error('synthetic secret at C:/hidden/path');\n");
    const script = `
      const m = await import('./src/components/index.js');
      const mobile = m.DEFAULT_COMPONENTS.find((c) => c.id === 'mobile');
      let error = null;
      try { mobile.hostPlugin.apply({}, {}); } catch (e) { error = e.message; }
      console.log(JSON.stringify({
        ids: m.DEFAULT_COMPONENTS.map((c) => c.id),
        error,
        mobileIsFallback: mobile.title === mobile.id && !('settingsSectionId' in mobile),
        othersReal: m.DEFAULT_COMPONENTS.filter((c) => c.id !== 'mobile')
          .every((c) => c.title !== c.id && typeof c.hostPlugin?.apply === 'function'),
      }));
    `;
    const result = runNodeScript(dir, script);
    assert.deepEqual(result.ids, ORDER);
    assert.equal(result.mobileIsFallback, true);
    assert.equal(result.othersReal, true);
    assert.equal(result.error, 'Component mobile unavailable: failed to load.');
    assert.equal(result.error.includes('synthetic'), false);
    assert.equal(result.error.includes('hidden'), false);
  });
});
