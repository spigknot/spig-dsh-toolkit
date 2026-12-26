// Native sidebar integration: the REAL installed WorkspaceBrowser.
// - REAL: @deepseek-ai/dsh-client-ui-workspace lib/client.js (verbatim bytes,
//   extracted from the installed ASAR, hash-pinned below) mounted with REAL
//   React 19 + ReactDOM (configurable pin dir, default %TEMP%/spig-react-pin,
//   TEMP only, never in the repo) in REAL headless Chrome over a real DOM.
//   The searched input, its controlled value, the 250 ms debounce effect,
//   Escape-clear and abort-on-unmount are the component's own code paths,
//   not a reimplementation.
// - REAL: the plugin's own src/client/search-global.js (verbatim) for the
//   plugin-ON phase, with a scanGlobal spy as its documented seam.
// - Harness-owned (documented in test/fixtures/search-native/README.md):
//   require shim, shell hook stubs, snapshot fixtures, scenario driver.
// - Non-goals (covered elsewhere): global panel behavior (search-global.*),
//   internal handoff (accept/*), host RPC/scan (search-host-*).
// Environment contract (see test/fixtures/search-native/README.md):
// - No DSH runtime (CI distro): the test SKIPS, following
//   scripts/strict-integration.mjs.
// - DSH present but Chrome or the React pin missing: hard error in strict
//   mode, skip otherwise.
// No live profile, no personal data, no server, no network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { dshIntegrationRuntime, strictIntegration } from '../scripts/strict-integration.mjs';

const TEST_DIR = new URL('./', import.meta.url);
const BUNDLE_ASAR_PATH = 'node_modules/@deepseek-ai/dsh-client-ui-workspace/lib/client.js';
const TSX_ASAR_PATH = 'node_modules/@deepseek-ai/dsh-client-ui-workspace/src/client/rows/WorkspaceBrowser.tsx';

// Pinned verbatim-source hashes per verified DSH version (add a new entry only after reviewing the upstream diff).
const PINS_BY_VERSION = {
  '0.2.2-rc.5': {
    bundleSha256: '9695de66609c6fbe0857da1d1b4b7456a543b962bf1c19ab210ec5ef688cf9c7',
    tsxSha256: 'f619ef0684f57551e8b31c19c7b32a3ec239adcde19105f2103ff8d6dd12d003',
  },
  '0.3.0-rc.5': {
    bundleSha256: 'b8a77e44b833d2d5893201fdef8ffb3b210eb227032f72b946c3fd86eb466227',
    tsxSha256: 'f5f2a8dec1b759d785503054d2a51fbbb8fdf2f5899c27b99838feeb0d516f2e',
  },
};
const REACT_PIN = { react: '19.2.7', 'react-dom': '19.2.7', scheduler: '0.27.0' };
const REACT_PIN_DIR = process.env.SPIG_REACT_PIN_DIR
  ?? join(process.env.TEMP ?? tmpdir(), 'spig-react-pin');
const CHROME_BIN = process.env.SPIG_CHROME_BIN
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function resolveAsarDshDir(gate) {
  const raw = gate?.installDir ?? process.env.DSH_INSTALL_DIR ?? (
    process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh')
      : null
  );
  if (!raw) return null;
  return raw.replace(/[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]?$/i, '');
}

function asarRead(dshDir, asarRelative, outPath, executable) {
  const script = `
const fs = require('node:fs');
const data = fs.readFileSync(${JSON.stringify(join(dshDir, asarRelative))});
require('node:fs').writeFileSync(${JSON.stringify(outPath)}, data);
console.log(data.length);
`;
  const res = spawnSync(executable, ['-e', script], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `asar extract failed: ${res.stderr}`);
  return outPath;
}

const TITLE = 'native sidebar keeps the native debounce; the plugin never drives the native wire';
const gate = dshIntegrationRuntime(['@deepseek-ai/cordis']);
const missing = [];
if (!existsSync(CHROME_BIN)) missing.push(`Chrome not found (SPIG_CHROME_BIN=${CHROME_BIN})`);
for (const [name, version] of Object.entries(REACT_PIN)) {
  const manifest = join(REACT_PIN_DIR, 'node_modules', name, 'package.json');
  if (!existsSync(manifest)) {
    missing.push(`React pin missing: ${manifest} (see test/fixtures/search-native/README.md for the reproducible setup)`);
    continue;
  }
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  if (pkg.version !== version) missing.push(`${name} pin is ${pkg.version}, expected ${version}`);
}

if (gate.skip) {
  test(TITLE, { skip: gate.skip }, () => {});
} else if (missing.length > 0 && !strictIntegration) {
  test(TITLE, { skip: missing.join('; ') }, () => {});
} else test(TITLE, async (t) => {
  if (missing.length > 0) {
    throw new Error(`native sidebar fixture prerequisites missing:\n- ${missing.join('\n- ')}\nSee test/fixtures/search-native/README.md for the reproducible setup.`);
  }
  const workDir = mkdtempSync(join(tmpdir(), 'spig-native-sidebar-'));
  const profileDir = mkdtempSync(join(tmpdir(), 'spig-native-chrome-'));
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  });

  const dshDir = resolveAsarDshDir(gate);
  assert.ok(dshDir, 'DSH_INSTALL_DIR (or LOCALAPPDATA default) is required to read the ASAR');
  const reader = gate.executable ?? process.env.DSH_NODE_EXECUTABLE;
  assert.ok(reader, 'an Electron executable (DSH_NODE_EXECUTABLE) is required to read the ASAR');
  const bundlePath = asarRead(dshDir, BUNDLE_ASAR_PATH, join(workDir, 'workspace-client.js'), reader);
  const tsxPath = asarRead(dshDir, TSX_ASAR_PATH, join(workDir, 'WorkspaceBrowser.tsx'), reader);
  const bundleHash = sha256(readFileSync(bundlePath));
  const tsxHash = sha256(readFileSync(tsxPath));
  const matchedPin = Object.entries(PINS_BY_VERSION).find(([, pin]) => pin.bundleSha256 === bundleHash && pin.tsxSha256 === tsxHash);
  assert.ok(matchedPin, `unverified WorkspaceBrowser hashes (bundle=${bundleHash}, tsx=${tsxHash}): review upstream diff before adding a pin`);

  const harnessSrc = readFileSync(new URL('./fixtures/search-native/harness.js', TEST_DIR), 'utf8');
  assert.ok(harnessSrc.includes('sidebar.workspaces'), 'harness must target the real sidebar.workspaces registration');
  const reactRoot = join(REACT_PIN_DIR, 'node_modules');
  const files = {
    REACT: join(reactRoot, 'react', 'cjs', 'react.production.js'),
    SCHEDULER: join(reactRoot, 'scheduler', 'cjs', 'scheduler.production.js'),
    JSX: join(reactRoot, 'react', 'cjs', 'react-jsx-runtime.production.js'),
    REACTDOMCORE: join(reactRoot, 'react-dom', 'cjs', 'react-dom.production.js'),
    REACTDOM: join(reactRoot, 'react-dom', 'cjs', 'react-dom-client.production.js'),
  };
  for (const [k, p] of Object.entries(files)) assert.ok(existsSync(p), `missing ${k}: ${p}`);
  writeFileSync(join(workDir, 'harness.js'), harnessSrc);
  writeFileSync(join(workDir, 'search-global.js'), readFileSync(new URL('../src/client/search-global.js', TEST_DIR)));
  let template = readFileSync(new URL('./fixtures/search-native/page.template.html', TEST_DIR), 'utf8');
  for (const [k, p] of Object.entries(files)) template = template.replace(`%%${k}%%`, pathToFileURL(p).href);
  template = template
    .replace('%%BUNDLE%%', pathToFileURL(bundlePath).href)
    .replace('%%PLUGIN%%', pathToFileURL(join(workDir, 'search-global.js')).href)
    .replace('%%HARNESS%%', pathToFileURL(join(workDir, 'harness.js')).href);
  const leftover = template.match(/%%[A-Z]+%%/);
  assert.equal(leftover, null, `template has unresolved paths: ${leftover?.[0]}`);
  writeFileSync(join(workDir, 'native-sidebar.html'), template);

  const htmlUrl = pathToFileURL(join(workDir, 'native-sidebar.html')).href;
  const res = spawnSync(CHROME_BIN, [
    '--headless=new', '--no-sandbox', '--disable-gpu',
    '--allow-file-access-from-files',
    `--user-data-dir=${profileDir}`,
    '--virtual-time-budget=25000', '--dump-dom', htmlUrl,
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(res.status, 0, `chrome failed: ${res.error?.message ?? res.stderr?.slice(-2000)}`);
  const m = res.stdout.match(/<div id="spig-result" data-result="([^"]*)"><\/div>/);
  assert.ok(m, 'fixture did not report a result');
  const result = JSON.parse(decodeURIComponent(m[1]));
  assert.equal(result.error ?? null, null, `fixture error: ${result.error} loader=${JSON.stringify(result.loaderKeys)}`);
  assert.deepEqual(result.phases, ['plugin-on', 'plugin-off-native'], 'scenario phases');
  assert.equal(result.nativePlaceholder, 'Search session names', 'real native markup/labels');
  assert.equal(result.nativeInputType, 'text', 'real controlled native input');
  assert.equal(result.nativeCallsWhilePluginOn, 0, 'typing with the plugin on must never fire the native wire');
  assert.equal(result.pluginScanCallsWhileTyping ?? result.pluginScanCalls, 0, 'typing must never fire a content scan');
  assert.equal(result.pluginScanCallsAfterEnter, 1, 'Enter authorizes exactly one content scan through the plugin seam');
  assert.equal(result.pluginScanTerm, 'pool', 'scan term is the sanitized submitted term');
  assert.equal(result.nativeCallsAfterEnter, 0, 'the native wire stays silent while the plugin owns the field');
  assert.equal(result.pluginScanCallsAfterEdit, 1, 'editing after submit must not resubmit');
  assert.equal(result.nativeCallsBeforeDebounce, 0, 'no sync native call while typing');
  assert.equal(result.nativeCallsAfterDebounce, 1, 'exactly one native call after the native 250 ms debounce');
  assert.equal(result.nativeQuery, 'leak', 'sanitized native query');
  assert.equal(result.nativeCallsAfterEscape, 1, 'Escape aborts and restores idle: no refire');
  assert.ok(result.nativeValueAfterEscape === '' || result.nativeCollapsedAfterEscape === true, 'Escape clears the native query');
});
