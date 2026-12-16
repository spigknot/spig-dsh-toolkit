// Real production factories, React, ReactDOM (including portals) and headless Chrome.
// The fixture supplies client services, slot registration and a recording in-memory RPC peer.
// No server, profile, deployment, DSH transport or provider is contacted.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { strictIntegration } from '../scripts/strict-integration.mjs';

const chrome = process.env.SPIG_CHROME_BIN ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const pin = join(process.env.SPIG_REACT_PIN_DIR ?? join(tmpdir(), 'spig-react-pin'), 'node_modules');
const unavailable = !existsSync(chrome) || !existsSync(join(pin, 'react/package.json'));
const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
function script(js) { return `<script>${js.replace(/<\/script/gi, '<\\/script')}</script>`; }

for (const bundled of [false, true]) test(`${bundled ? 'bundle' : 'sources'}: registered settings panels use role-local pickers across Thinking remounts without Config`, {
  skip: !strictIntegration && unavailable ? 'requires SPIG_CHROME_BIN and SPIG_REACT_PIN_DIR' : false,
}, () => {
  for (const [pkg, version] of Object.entries({ react: '19.2.7', 'react-dom': '19.2.7', scheduler: '0.27.0' })) {
    assert.equal(JSON.parse(readFileSync(join(pin, pkg, 'package.json'))).version, version, `${pkg} pin`);
  }
  const scripts = [script(`const modules = {}; function require(id) { if (!(id in modules)) throw Error('unknown module '+id); return modules[id]; }
    window.EventSource = undefined; window.__ModuleLoader__ = {load: entry => window.${bundled ? 'toolkitFactory' : 'thinkingFactory'} = entry.factory};
    function finish(error) { const out=document.querySelector('output'); if (!out.textContent) out.textContent = encodeURIComponent(JSON.stringify({error})); }
    onerror = (_m,_s,_l,_c,e) => finish(String(e?.stack??_m)); onunhandledrejection = e => finish(String(e.reason));`)];
  for (const [id, pkg, stem] of [['react','react','react'], ['react/jsx-runtime','react','react-jsx-runtime'], ['scheduler','scheduler','scheduler'], ['react-dom','react-dom','react-dom'], ['react-dom/client','react-dom','react-dom-client']]) {
    scripts.push(script(`modules[${JSON.stringify(id)}] = (()=>{const exports={}; const module={exports};\n${readFileSync(join(pin,pkg,'cjs',stem+'.production.js'),'utf8')}\nreturn module.exports;})();`));
  }
  const sources = bundled ? ['../lib/client.js'] : ['../components/thinking-provider/lib/client.js', ...['toolkit-client','settings-picker','subagent-selection-client','native-model-picker','compaction-selector-client'].map(f => '../src/client/'+f+'.js')];
  for (const path of [...sources, './fixtures/model-picker-browser.js']) scripts.push(script(source(path)));
  const dir = mkdtempSync(join(tmpdir(), 'spig-picker-'));
  try {
    const page = join(dir,'fixture.html');
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="connect-src \'none\'"><main></main><output></output>'+scripts.join('\n'));
    const run = spawnSync(chrome, ['--headless=new','--disable-gpu','--disable-background-networking','--no-first-run','--no-default-browser-check',`--user-data-dir=${join(dir,'chrome')}`,'--virtual-time-budget=18000','--dump-dom',pathToFileURL(page).href], { encoding:'utf8',timeout:60000,maxBuffer:16*1024*1024,windowsHide:true });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, run.stderr.slice(-1000));
    const encoded = run.stdout.match(/<output>([^<]+)<\/output>/)?.[1];
    assert.ok(encoded,'Chrome did not finish the fixture');
    assert.equal(JSON.parse(decodeURIComponent(encoded)).error, null);
  } finally { rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:150}); }
});
