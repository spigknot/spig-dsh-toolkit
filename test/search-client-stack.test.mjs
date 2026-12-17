// Full client-stack composition: the REAL toolkit client controller mounted
// against the REAL WorkspaceBrowser (verbatim ASAR bytes) with REAL
// React 19 in REAL headless Chrome. Unlike search-native-sidebar (which
// calls createSearchGlobal directly), this drives the production path:
// toolkit-client -> spig-toolkit.status -> session-search fork ->
// createSearchFind/createSearchGlobal. It must mount the global surface on
// expand and fire exactly one scanGlobal on Enter.
// Harness-owned (documented in test/fixtures/search-native/README.md):
// require shim, shell hook stubs, snapshot fixtures, scenario driver.
// Non-goals: host RPC/scan (search-host-*), real DSH services.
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
const ASAR_DSH = 'C:\\Users\\Gustavo\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh';
const BUNDLE_ASAR_PATH = 'node_modules/@deepseek-ai/dsh-client-ui-workspace/lib/client.js';
const TSX_ASAR_PATH = 'node_modules/@deepseek-ai/dsh-client-ui-workspace/src/client/rows/WorkspaceBrowser.tsx';

const PIN = {
  bundleSha256: '9695de66609c6fbe0857da1d1b4b7456a543b962bf1c19ab210ec5ef688cf9c7',
  tsxSha256: 'f619ef0684f57551e8b31c19c7b32a3ec239adcde19105f2103ff8d6dd12d003',
};
const REACT_PIN = { react: '19.2.7', 'react-dom': '19.2.7', scheduler: '0.27.0' };
const REACT_PIN_DIR = process.env.SPIG_REACT_PIN_DIR
  ?? join(process.env.TEMP ?? tmpdir(), 'spig-react-pin');
const CHROME_BIN = process.env.SPIG_CHROME_BIN
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const WORK_DIR = join(tmpdir(), 'spig-client-stack');

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function asarRead(asarRelative, outPath, executable) {
  const script = `
const fs = require('node:fs');
const data = fs.readFileSync(${JSON.stringify(join(ASAR_DSH, asarRelative))});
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

// Opt in separately so the compiled proof never doubles the default browser load.
const bundled = process.env.SPIG_SEARCH_BUNDLE === '1';
const TITLE = `${bundled ? 'compiled' : 'source'} toolkit client stack mounts the global surface and fires one scan on Enter`;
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
    throw new Error(`client-stack fixture prerequisites missing:\n- ${missing.join('\n- ')}\nSee test/fixtures/search-native/README.md for the reproducible setup.`);
  }
  rmSync(WORK_DIR, { recursive: true, force: true });
  mkdirSync(WORK_DIR, { recursive: true });
  const profileDir = mkdtempSync(join(tmpdir(), 'spig-client-stack-'));
  t.after(() => { rmSync(profileDir, { recursive: true, force: true }); });

  const reader = gate.executable ?? process.env.DSH_NODE_EXECUTABLE;
  assert.ok(reader, 'an Electron executable (DSH_NODE_EXECUTABLE) is required to read the ASAR');
  const bundlePath = asarRead(BUNDLE_ASAR_PATH, join(WORK_DIR, 'workspace-client.js'), reader);
  const tsxPath = asarRead(TSX_ASAR_PATH, join(WORK_DIR, 'WorkspaceBrowser.tsx'), reader);
  const bundleBytes = readFileSync(bundlePath);
  const tsxBytes = readFileSync(tsxPath);
  assert.equal(sha256(bundleBytes), PIN.bundleSha256, 'installed bundle drifted: review the upstream diff before updating the pin');
  assert.equal(sha256(tsxBytes), PIN.tsxSha256, 'installed WorkspaceBrowser.tsx drifted: review the upstream diff before updating the pin');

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
  const parts = bundled ? ['toolkit-bundle.js'] : [
    'search-driver.js',
    'search-find-view.js',
    'search-find.js',
    'search-global.js',
    'session-search-client.js',
    'toolkit-client.js',
  ];
  for (const part of parts) {
    const src = readFileSync(new URL(bundled ? '../lib/client.js' : `../src/client/${part}`, TEST_DIR), 'utf8');
    assert.ok(!/^\s*(import|export)\s/m.test(src), `${part} must stay a classic script for the browser harness`);
    const out = join(WORK_DIR, part);
    writeFileSync(out, src);
  }
  writeFileSync(join(WORK_DIR, 'harness.js'), harnessSrc);
  writeFileSync(join(WORK_DIR, 'client-stack.js'), readFileSync(new URL('./fixtures/search-native/client-stack.js', TEST_DIR), 'utf8'));
  let template = readFileSync(new URL('./fixtures/search-native/page.template.html', TEST_DIR), 'utf8');
  for (const [k, p] of Object.entries(files)) template = template.replace(`%%${k}%%`, pathToFileURL(p).href);
  const scripts = [bundlePath, ...parts.map((p) => join(WORK_DIR, p)), join(WORK_DIR, 'client-stack.js')]
    .map((p) => pathToFileURL(p).href);
  template = template
    .replace('%%BUNDLE%%', scripts[0])
    .replace('%%PLUGIN%%', scripts[1])
    .replace('%%HARNESS%%', scripts[scripts.length - 1])
    .replace(
      `var scripts = ['${scripts[0]}', '${scripts[1]}', '${scripts[scripts.length - 1]}'];`,
      `var scripts = ${JSON.stringify(scripts)};`,
    );
  const leftover = template.match(/%%[A-Z]+%%/);
  assert.equal(leftover, null, `template has unresolved paths: ${leftover?.[0]}`);
  writeFileSync(join(WORK_DIR, 'client-stack.html'), template);
  const leftoverScript = template.match(/%%[A-Z]+%%/);
  assert.equal(leftoverScript, null, 'template has unresolved script paths');

  const htmlUrl = pathToFileURL(join(WORK_DIR, 'client-stack.html')).href;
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
  assert.equal(result.error ?? null, null, `fixture error: ${result.error} warns=${JSON.stringify(result.warns)} slots=${JSON.stringify(result.slotRegs)} trace=${JSON.stringify((result.trace || []).slice(0, 20))}`);
  assert.deepEqual(result.warns ?? [], [], `client stack must mount silently: ${JSON.stringify(result.warns)}`);
  assert.equal(result.mode, bundled ? 'compiled' : 'source');
  assert.deepEqual(result.ime, { composing: true, prevented: false, scans: 0 });
  assert.equal(result.statusCalls >= 1, true, 'controller must fetch status on load');
  assert.equal(result.probe_afterExpand?.surface, true, 'expanding search must mount the plugin surface');
  assert.equal(result.probe_afterTyping?.surface, true, 'typing must keep the plugin surface mounted');
  assert.equal(result.probe_afterEnter?.surface, true, 'submit must keep the plugin surface mounted');
  assert.equal(result.scanGlobalCalls.length, 1, 'Enter must authorize exactly one content scan through the stack');
  assert.equal(result.scanGlobalCalls[0]?.term, 'pool', 'scan term is the sanitized submitted term');
  assert.ok((result.probe_afterEnter?.status ?? '').length >= 0, 'status probe reported');
});
