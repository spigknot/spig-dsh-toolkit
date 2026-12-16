// Layer 5 — headless Chrome E2E for the Mobile client (real built
// lib/client.js via window.__ModuleLoader__, real React 19 pin, CDP device
// emulation for desktop/phone/tablet). Discovery + skip pattern mirrors
// test/model-picker-browser.test.mjs (SPIG_CHROME_BIN / SPIG_REACT_PIN_DIR).
// No server, profile or DSH transport is contacted; the page is a temp file.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { strictIntegration } from '../scripts/strict-integration.mjs';

const chrome = process.env.SPIG_CHROME_BIN ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const pin = join(process.env.SPIG_REACT_PIN_DIR ?? join(tmpdir(), 'spig-react-pin'), 'node_modules');
const unavailable = !existsSync(chrome) || !existsSync(join(pin, 'react/package.json'));
const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
function script(js) { return `<script>${js.replace(/<\/script/gi, '<\\/script')}</script>`; }

const SHELL_HTML = `<div id="frame" data-sidebar-collapsed="true">
<aside class="_sidebarCol"><div role="tree"><div>Fixture session row</div></div><div id="slot-settings-launcher"></div></aside>
<div data-shell-overlay></div>
<div class="_centerCol"><div data-phase="active">
<header id="shell-header"><div class="_headerLeading"><div class="_titleRow"><div class="_titleCluster"><div class="_headerActions"><div id="slot-header-actions"></div><button id="host-header-action" type="button" aria-label="Host action">Host action</button></div></div><div class="_headerUtilities" id="host-utilities"><button id="host-search-action" type="button" aria-label="Search">Search</button><button id="host-menu-action" type="button" aria-label="Menu">Menu</button></div><div class="_headerCorner" id="host-corner"><button id="host-corner-action" type="button" aria-label="Corner action">Corner</button></div></div></div></header>
<div data-conversation-scroll><p>Fixture conversation</p></div>
<div data-composer-card id="composer">
<div id="slot-composer-left" style="min-height:28px;display:flex;align-items:center"></div>
<div data-composer-input id="composer-input" contenteditable="true"><br></div>
<textarea id="focus-target" aria-label="fixture textarea"></textarea>
<input type="file" hidden>
</div>
</div></div>
</div>
<div id="slot-settings-section" hidden></div>
<div id="slot-toolkit-config" hidden></div>
<output id="mobile-e2e-output"></output>`;

function buildPage() {
  const scripts = [script(`const modules = {}; function require(id) { if (id in modules) return modules[id]; if (id.includes('ui-primitives')) return {}; throw Error('unknown module '+id); }
    window.EventSource = undefined;
    window.__ModuleLoader__ = { load(entry) { window.__TOOLKIT_FACTORY__ = entry.factory(require); } };`)];
  for (const [id, pkg, stem] of [['react', 'react', 'react'], ['react/jsx-runtime', 'react', 'react-jsx-runtime'], ['scheduler', 'scheduler', 'scheduler'], ['react-dom', 'react-dom', 'react-dom'], ['react-dom/client', 'react-dom', 'react-dom-client']]) {
    scripts.push(script(`modules[${JSON.stringify(id)}] = (()=>{const exports={}; const module={exports};\n${readFileSync(join(pin, pkg, 'cjs', stem + '.production.js'), 'utf8')}\nreturn module.exports;})();`));
  }
  scripts.push(script(source('../lib/client.js')));
  scripts.push(script(source('./fixtures/mobile-browser/harness.js')));
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'">'
    + SHELL_HTML + scripts.join('\n');
}

const SCENARIOS = [
  { name: 'desktop', width: 1280, height: 800, pointer: 'fine', hover: 'hover', touch: false },
  { name: 'phone', width: 390, height: 844, pointer: 'coarse', hover: 'none', touch: true },
  { name: 'tablet', width: 1024, height: 768, pointer: 'coarse', hover: 'none', touch: true },
];

test('Mobile client behaves per viewport in headless Chrome (desktop/phone/tablet)', {
  skip: !strictIntegration && unavailable ? 'requires SPIG_CHROME_BIN and SPIG_REACT_PIN_DIR' : false,
  timeout: 300_000,
}, async () => {
  for (const [pkg, version] of Object.entries({ react: '19.2.7', 'react-dom': '19.2.7', scheduler: '0.27.0' })) {
    assert.equal(JSON.parse(readFileSync(join(pin, pkg, 'package.json'))).version, version, `${pkg} pin`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'spig-mobile-browser-'));
  const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--no-default-browser-check', `--user-data-dir=${join(dir, 'chrome')}`, '--remote-debugging-port=0', 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let ws = null;
  try {
    const page = join(dir, 'fixture.html');
    writeFileSync(page, buildPage());
    let devtoolsUrl = null;
    proc.stderr.on('data', (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) devtoolsUrl = m[1]; });
    const t0 = Date.now();
    while (!devtoolsUrl && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 100));
    assert.ok(devtoolsUrl, 'Chrome did not announce a DevTools websocket');
    const port = new URL(devtoolsUrl).port;
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let seq = 0; const pending = new Map();
    const cdpConsoleErrors = [], cdpExceptions = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') cdpConsoleErrors.push(JSON.stringify(m.params.args));
      if (m.method === 'Runtime.exceptionThrown') cdpExceptions.push(m.params.exceptionDetails?.text ?? 'exception');
    };
    const send = (method, params = {}) => new Promise((res) => {
      const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text ?? 'evaluate failed');
      return r.result?.result?.value;
    };
    await send('Page.enable'); await send('Runtime.enable');

    const results = {};
    for (const s of SCENARIOS) {
      await send('Emulation.clearDeviceMetricsOverride');
      await send('Emulation.setTouchEmulationEnabled', { enabled: s.touch, maxTouchPoints: s.touch ? 1 : 0 });
      await send('Emulation.setEmulatedMedia', { media: 'screen', features: [{ name: 'pointer', value: s.pointer }, { name: 'hover', value: s.hover }] });
      await send('Emulation.setDeviceMetricsOverride', { width: s.width, height: s.height, deviceScaleFactor: 1, mobile: false });
      await send('Page.navigate', { url: `${pathToFileURL(page).href}?scenario=${s.name}` });
      const deadline = Date.now() + 30_000;
      let done = false;
      while (!done && Date.now() < deadline) {
        done = await evaluate(`!!(window.__MOBILE_E2E__ && window.__MOBILE_E2E__.done)`).catch(() => false);
        if (!done) await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(done, `${s.name}: harness did not finish`);
      const result = await evaluate(`window.__MOBILE_E2E__.result`);
      assert.ok(result, `${s.name}: harness result missing`);
      assert.equal(result.fatal, undefined, `${s.name} fatal: ${result.fatal}`);
      assert.deepEqual(result.pageErrors, [], `${s.name} page errors`);
      assert.deepEqual(result.consoleErrors, [], `${s.name} console.error calls`);
      results[s.name] = result;
    }
    assert.deepEqual(cdpConsoleErrors, [], 'CDP console.error events');
    assert.deepEqual(cdpExceptions, [], 'CDP uncaught exceptions');

    // (a) Desktop 1280x800 fine: mobile controls hidden, layout untouched.
    const d = results.desktop.desktop;
    assert.equal(d.stylePresent, true, 'desktop: mobile stylesheet mounted');
    assert.equal(d.toggleDisplay, 'none', 'desktop: toggle display:none');
    assert.equal(d.filesDisplay, 'none', 'desktop: files display:none');
    assert.equal(d.fileUploadDisplay, 'inline-flex', 'desktop: file-upload visible for host file picker');
    assert.equal(d.frameMarked, false, 'desktop: frame not marked mobile');
    assert.equal(d.headerRectSame, true, 'desktop: header layout untouched');
    assert.equal(d.composerRectSame, true, 'desktop: composer layout untouched');
    assert.equal(d.gearPresent, true, 'desktop: general-configs gear present');
    assert.equal(d.styleGoneAfterOff, true, 'desktop: style removed on unmount');
    assert.equal(d.gearAfterOff, true, 'desktop: gear survives mobile off');

    // (b) Phone 390x844 coarse.
    const p = results.phone.phone;
    assert.equal(p.htmlVarTop, '32px', 'phone: --dsha-safe-area-inset-top on <html>');
    assert.equal(p.htmlVarBottom, '24px', 'phone: --dsha-safe-area-inset-bottom on <html>');
    assert.equal(p.framePaddingTop, '32px', 'phone: safe-area top propagates into frame computed padding');
    assert.equal(p.framePaddingBottom, '24px', 'phone: safe-area bottom propagates into frame computed padding');
    assert.equal(p.fabTop, '44px', 'phone: fab top calc uses safe-area var (32+12)');
    assert.equal(p.focusGuard.blockedWithoutGesture, true, 'phone: programmatic focus() blocked without gesture');
    assert.equal(p.focusGuard.allowedAfterPointerdown, true, 'phone: focus() allowed after pointerdown on textarea');
    assert.equal(p.focusGuard.focusPatched, true, 'phone: focus prototypes patched while mounted');
    assert.equal(p.enterNewline.enterResult, true, 'phone: Enter handled as newline');
    assert.equal(p.enterNewline.enterPrevented, true, 'phone: Enter preventDefault (no submit)');
    assert.deepEqual(p.enterNewline.dispatchedAfterEnter, [{ type: 'INSERT_LINE_BREAK_COMMAND', payload: false }], 'phone: Enter inserts line break');
    assert.equal(p.enterNewline.ctrlResult, false, 'phone: Ctrl+Enter passes through');
    assert.equal(p.enterNewline.ctrlPrevented, false, 'phone: Ctrl+Enter not prevented');
    assert.equal(p.enterNewline.dispatchedAfterCtrl.length, 1, 'phone: Ctrl+Enter inserts nothing');
    assert.equal(p.quickSettingsCount, 0, 'phone: zero [data-mobile-nav="quick-settings"] (Exclusion b)');
    assert.equal(p.anyQuickAttrCount, 0, 'phone: zero quick-* mobile attrs');
    assert.equal(p.gearPresent, true, 'phone: general-configs gear coexists');
    assert.equal(p.fileShareAbsent.dsha, 'undefined', 'phone: DSHA absent phase');
    assert.equal(p.fileShareAbsent.transfer, 'undefined', 'phone: no DSHAFileTransfer without bridge');
    assert.equal(p.fileShareMocked.transferFace, 'function', 'phone: DSHAFileTransfer face with mocked DSHA');
    assert.equal(p.fileShareMocked.actionsStyle, true, 'phone: native file-action styles with mocked DSHA');
    assert.equal(p.unmount.styleGone, true, 'phone unmount: <style data-plugin="spig-dsh-toolkit-mobile"> removed');
    assert.equal(p.unmount.toggleGone, true, 'phone unmount: toggle button removed');
    assert.equal(p.unmount.focusHtmlRestored, true, 'phone unmount: HTMLElement.prototype.focus restored');
    assert.equal(p.unmount.focusTextareaRestored, true, 'phone unmount: HTMLTextAreaElement.prototype.focus restored');
    assert.equal(p.unmount.focusInputRestored, true, 'phone unmount: HTMLInputElement.prototype.focus restored');
    assert.equal(p.unmount.functionalFocusWorks, true, 'phone unmount: programmatic textarea focus works again');
    assert.equal(p.unmount.transferGone, true, 'phone unmount: DSHAFileTransfer removed');
    assert.equal(p.unmount.gearStillPresent, true, 'phone unmount: gear untouched');

    // (c) Tablet 1024x768 coarse: no tablet quick-settings injected.
    const tb = results.tablet.tablet;
    assert.equal(tb.stylePresent, true, 'tablet: mobile stylesheet mounted');
    assert.equal(tb.toggleDisplay, 'none', 'tablet: toggle hidden at >=1024');
    assert.equal(tb.filesDisplay, 'none', 'tablet: files hidden at >=1024');
    assert.equal(tb.quickSettingsCount, 0, 'tablet: zero quick-settings');
    assert.equal(tb.tabletQuickSettingsCount, 0, 'tablet: zero tablet-quick-settings');
    assert.equal(tb.anyQuickAttrCount, 0, 'tablet: zero quick-* mobile attrs');
    assert.equal(tb.gearPresent, true, 'tablet: gear present');
    assert.equal(tb.styleGoneAfterOff, true, 'tablet: style removed on unmount');

    // (d) Header actions: real clickable host buttons (utilities search/menu,
    // corner action, third-party action inside _headerActions) across the
    // viewport matrix, pointer-only and width-only flips, and 10 live
    // 390px-coarse <-> 1200px-fine rearm cycles on one mounted page.
    // Fresh CDP target for this phase: touch emulation was already enabled
    // on the main target by the phone/tablet scenarios, and in this Chrome
    // build that makes the pointer coarse for the target's whole life.
    const headerTarget = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    const ws2 = new WebSocket(headerTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws2.onopen = res; ws2.onerror = rej; });
    let seq2 = 0; const pending2 = new Map();
    ws2.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending2.has(m.id)) { pending2.get(m.id)(m); pending2.delete(m.id); return; }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') cdpConsoleErrors.push(JSON.stringify(m.params.args));
      if (m.method === 'Runtime.exceptionThrown') cdpExceptions.push(m.params.exceptionDetails?.text ?? 'exception');
    };
    const send2 = (method, params = {}) => new Promise((res) => {
      const id = ++seq2; pending2.set(id, res); ws2.send(JSON.stringify({ id, method, params }));
    });
    const evaluate2 = async (expression) => {
      const r = await send2('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text ?? 'evaluate failed');
      return r.result?.result?.value;
    };
    await send2('Page.enable'); await send2('Runtime.enable');

    const setEmulation = async (width, height, pointer) => {
      const touch = pointer === 'coarse';
      // Metrics first, media/touch last: applying device metrics after the
      // media override resets the emulated pointer back to coarse.
      await send2('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await send2('Emulation.setEmulatedMedia', { media: 'screen', features: [{ name: 'pointer', value: pointer }, { name: 'hover', value: touch ? 'none' : 'hover' }] });
      await send2('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 1 : 0 });
      await new Promise((r) => setTimeout(r, 600));
    };
    const headerCheck = () => evaluate2(`window.__MOBILE_E2E_HEADER__.runHeaderChecks()`);
    // Load FINE first: in this Chrome build, enabling touch emulation on a
    // target is irreversible (pointer stays coarse for the target's life,
    // and the emulated-media pointer feature is ignored), so the
    // coarse->fine direction at fixed width cannot be emulated in-page.
    // The fine->coarse pointer flip below proves same-page pointer rearm;
    // the disarmed fine state itself is proven by this fresh mount.
    await setEmulation(390, 844, 'fine');
    await send2('Page.navigate', { url: `${pathToFileURL(page).href}?scenario=header` });
    {
      const deadline = Date.now() + 30_000;
      let done = false;
      while (!done && Date.now() < deadline) {
        done = await evaluate2(`!!(window.__MOBILE_E2E__ && window.__MOBILE_E2E__.done)`).catch(() => false);
        if (!done) await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(done, 'header: harness did not finish');
    }
    const initial = await evaluate2(`window.__MOBILE_E2E__.result.header.initial`);
    assert.ok(initial, 'header: initial checks missing');
    let prevCounters = { search: 0, menu: 0, corner: 0, hostHeader: 0 };
    const assertHeaderCheck = (c, label) => {
      assert.ok(c, `${label}: check result missing`);
      for (const key of ['search', 'menu', 'corner', 'hostHeader']) {
        const a = c.actions[key];
        assert.equal(a.present, true, `${label}: ${key} action present`);
        assert.notEqual(a.display, 'none', `${label}: ${key} display`);
        assert.notEqual(a.visibility, 'hidden', `${label}: ${key} visibility`);
        assert.notEqual(a.pointerEvents, 'none', `${label}: ${key} pointer-events`);
        assert.equal(a.inViewport, true, `${label}: ${key} rect inside viewport (${JSON.stringify(a.rect)})`);
        assert.equal(a.hitIsAction, true, `${label}: ${key} hit-test lands on the action (hit=${a.hitDesc ?? a.hitTag})`);
        assert.equal(a.clicksDelta, 1, `${label}: ${key} exactly one click landed`);
        assert.equal(c.counters[key] - prevCounters[key], 1, `${label}: ${key} counter advanced by exactly one`);
      }
      assert.notEqual(c.utilitiesDisplay, 'none', `${label}: _headerUtilities not hidden`);
      assert.notEqual(c.cornerDisplay, 'none', `${label}: _headerCorner not hidden`);
      assert.notEqual(c.headerActionsDisplay, 'none', `${label}: _headerActions not hidden`);
      prevCounters = { ...c.counters };
    };
    assertHeaderCheck(initial, '390x844/fine initial');
    assert.equal(initial.focusPatched, false, `390x844/fine initial: focus guard disarmed (mobileMq=${initial.mobileMq} touchMq=${initial.touchMq})`);
    assert.equal(initial.focusRestored, true, '390x844/fine initial: original focus descriptor intact');

    // Pointer-only flip at fixed phone width, same live page: enabling
    // touch fires the coarse-pointer queries and re-arms the mobile effects.
    await setEmulation(390, 844, 'coarse');
    let c = await headerCheck();
    assertHeaderCheck(c, '390x844/coarse (pointer flip)');
    assert.equal(c.focusPatched, true, `390 coarse after flip: focus guard re-armed by pointer alone (mobileMq=${c.mobileMq} touchMq=${c.touchMq})`);

    const matrix = [
      [320, 568, 'coarse'], [360, 640, 'coarse'], [390, 844, 'coarse'],
      [768, 1024, 'coarse'], [1023, 768, 'coarse'], [1024, 768, 'coarse'],
      [1024, 768, 'fine'], [1200, 800, 'fine'], [1280, 800, 'fine'],
    ];
    for (const [w, h, pointer] of matrix) {
      await setEmulation(w, h, pointer);
      const c = await headerCheck();
      const label = `${w}x${h}/${pointer}`;
      assertHeaderCheck(c, label);
      assert.equal(c.innerWidth, w, `${label}: emulation width applied`);
      assert.equal(c.focusPatched, w <= 1023 && pointer === 'coarse', `${label}: focus guard armed only under the mobile query (mobileMq=${c.mobileMq} touchMq=${c.touchMq})`);
      if (w === 390) assert.equal(c.utilitiesDisplay, 'flex', `${label}: utilities are the compact flex row on phone widths`);
    }

    // Note: the reverse same-page flip (coarse -> fine at fixed width) is
    // not emulatable after touch emulation was enabled on this target
    // (see the fine-first load above); disarm-on-fine is proven by the
    // fresh fine mount and by every >=1024 width step in the matrix.

    for (let cycle = 1; cycle <= 10; cycle += 1) {
      await setEmulation(390, 844, 'coarse');
      c = await headerCheck();
      assertHeaderCheck(c, `cycle ${cycle} 390x844/coarse`);
      assert.equal(c.focusPatched, true, `cycle ${cycle} mobile: focus guard re-armed`);
      await setEmulation(1200, 800, 'fine');
      c = await headerCheck();
      assertHeaderCheck(c, `cycle ${cycle} 1200x800/fine`);
      assert.equal(c.focusRestored, true, `cycle ${cycle} desktop: original focus descriptor back`);
      assert.equal(c.focusPatched, false, `cycle ${cycle} desktop: focus guard disarmed`);
    }

    const teardown = await evaluate2(`window.__MOBILE_E2E_HEADER__.teardown()`);
    assert.equal(teardown.styleGone, true, 'header teardown: style removed');
    assert.equal(teardown.focusRestored, true, 'header teardown: original focus descriptor back');
    const headerErrors = await evaluate2(`({ page: window.__MOBILE_E2E__.result.pageErrors.length, console: window.__MOBILE_E2E__.result.consoleErrors.length })`);
    assert.deepEqual(headerErrors, { page: 0, console: 0 }, 'header phase: no page/console errors');
    assert.deepEqual(cdpConsoleErrors, [], 'CDP console.error events after header phase');
    assert.deepEqual(cdpExceptions, [], 'CDP uncaught exceptions after header phase');
    await send2('Page.close').catch(() => {});
    try { ws2.close(); } catch {}
    await fetch(`http://127.0.0.1:${port}/json/close/${headerTarget.id}`).catch(() => {});
  } finally {
    try { ws && ws.close(); } catch {}
    // Wait for the Chrome test profile to be released before removing it:
    // rmSync racing the still-exiting browser (and its children) used to
    // fail with EPERM and mask the test body's own result. Cleanup retries
    // until the lock clears and reports on stderr instead of throwing over
    // whatever the body already decided.
    const exited = new Promise((r) => {
      if (proc.exitCode !== null || proc.signalCode !== null) r();
      else proc.once('exit', r);
    });
    try { proc.kill(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGKILL'); } catch {}
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
    }
    let removed = false;
    for (let attempt = 0; attempt < 40 && !removed; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 0 });
        removed = !existsSync(dir);
      } catch { /* profile lock not released yet; wait and retry */ }
      if (!removed) await new Promise((r) => setTimeout(r, 250));
    }
    if (!removed) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 0 }); }
      catch (e) { process.stderr.write(`warning: could not remove e2e temp dir ${dir}: ${e.code ?? e}\n`); }
    }
  }
});
