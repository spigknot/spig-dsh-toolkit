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
  // Expose the shipped slider and its stylesheet only in this offline page.
  scripts.push(script(source('../lib/client.js').replace('const toolkitExports = createToolkitClient(', `
    const sliderFactory = TOOLKIT_CLIENT_FACTORIES['thinking-provider'];
    window.mountTestSlider = () => sliderFactory(require).Slider;
    const toolkitExports = createToolkitClient(`).replace('exports.Slider = Slider;', `
    mountThinkingStyle(tagId, css);
    exports.Slider = Slider;`)));
  scripts.push(script(source('./fixtures/mobile-browser/harness.js')));
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'">'
    + SHELL_HTML + scripts.join('\n');
}

// Two adjacent hidden options produce "5Step" in textContent. Without the
// official stats row the legacy detector must not style the picker as metrics.
async function reasoningProbe() {
  const stack = document.createElement('div');
  stack.className = 'probe_composerStack';
  stack.innerHTML = `<div class="probe_card" data-composer-card style="position:fixed!important;inset:auto 16px 50px;width:auto!important;z-index:5000">
    <div data-composer-input>Sample</div><div class="probe_row" style="display:flex;position:relative">
    <div class="probe_tools" style="display:flex;width:105px"></div><div class="probe_trailing" style="display:flex;min-width:0">
    <div class="probe_standardControls" data-slot="conversation.input.model" style="display:flex"></div>
    <button class="probe_primary">↑</button></div></div></div>`;
  document.querySelector('#frame [data-phase]').prepend(stack);
  const get = selector => stack.querySelector(selector);
  const root = modules['react-dom/client'].createRoot(get('[data-slot]'));
  const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const efforts = ['Low', 'Medium', 'High'].map(name => ({ id: name.toLowerCase(), name }));
  const models = ['Flash', 'Flash Eco', 'LongCat-2.5', 'Step 5'].map((name, i) => ({
    id: String(i), name, reasoning: { efforts: i === 1 ? efforts.slice(-1) : efforts, defaultEffort: 'high' },
  }));
  let state = { current: { provider: 'og', model: '0' }, status: 'ready', groups: [{ id: 'og', name: 'OG', models }] };
  const listeners = new Set();
  const directory = { getSnapshot: () => state, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const select = async current => { state = { ...state, current }; listeners.forEach(fn => fn()); };
  const t = key => ({ seatModelLabel: 'Model', seatReasoningLabel: 'Reasoning level' }[key] ?? key);
  root.render(modules.react.createElement(window.mountTestSlider(), { directory, select, t, load: async () => {} }));
  await settle();
  get('[data-seat-trigger]').click();
  await settle();
  const measure = () => ({
    model: state.current.model, width: get('[data-seat-input]').getBoundingClientRect().width,
    direction: getComputedStyle(get('[data-seat-panel]')).flexDirection,
    marked: !!get('[data-mobile-nav="stats"]'),
  });
  const opened = measure();
  for (const index of [1, 0]) {
    get('[aria-haspopup="listbox"]').click();
    await settle();
    stack.querySelectorAll('[role="option"]')[index].click();
    await settle();
    if (state.current.model !== String(index)) throw Error('model did not change');
  }
  const switched = measure();
  // A marker left by an older client must not survive a new reconciliation.
  get('[data-seat-root]').dataset.mobileNav = 'stats';
  stack.insertAdjacentHTML('beforeend', '<div class="metrics_root">4 turns</div>');
  await settle();
  const recovered = get('.metrics_root').dataset.mobileNav === 'stats' && !get('[data-seat-root]').dataset.mobileNav;
  const rect = get('[data-seat-input]').getBoundingClientRect();
  window.finishReasoningProbe = async () => {
    await settle();
    const effort = state.current.reasoningEffort;
    root.unmount();
    stack.remove();
    return effort;
  };
  return { opened, switched, recovered, x: rect.left + 12, y: rect.top + rect.height / 2 };
}

// Run inside the existing, offline browser target with the mounted bundle.
// Reproduce the host's nested standardControls, not just a flat slot row.
function composerGeometry() {
  const fixture = document.createElement('div');
  fixture.dataset.mobileNav = 'frame';
  fixture.style.cssText = 'position:fixed;inset:0;z-index:99999;pointer-events:auto;font:13px Arial';
  fixture.innerHTML = `<style>
    #geometry * {box-sizing:border-box}
    #geometry [data-composer-input] {height:36px}
    #geometry {position:fixed!important;bottom:20px;left:16px;right:16px;width:auto!important;z-index:99999}
    .probe_row,.probe_tools,.probe_modes,.probe_trailing,.probe_standardControls,.probe_root,.probe_trigger {display:flex;align-items:center;min-width:0;gap:12px}
    .probe_row {flex-wrap:wrap;justify-content:space-between}
    .probe_trailing {flex:none;margin-left:auto}
    .probe_trigger {height:28px;border:0}
    .probe_triggerIcon,.probe_chevron {flex:none;width:16px}
    .probe_chip {display:flex;width:fit-content;max-width:min(360px,100vw - 80px);min-width:0;align-items:center;height:28px;border:0;padding:0 8px}
    .probe_chipModel {overflow:hidden;white-space:nowrap;text-overflow:ellipsis;min-width:0}
    .probe_chipEffort {flex:none;margin-left:6px;padding-left:6px;white-space:nowrap}
    .probe_wrap {display:inline-flex}
    </style><div data-phase="active"><div id="geometry" data-composer-card class="probe_card">
    <div data-composer-input></div><div class="probe_row">
    <div class="probe_tools"><button class="probe_add">+</button><input type="file" hidden>
    <div class="probe_modes"><button class="probe_trigger"><span class="probe_triggerIcon"></span><span class="probe_triggerLabel">Full access</span><span class="probe_chevron"><svg width="16" height="16"><path d="M3 5l5 5 5-5" fill="none" stroke="currentColor"/></svg></span></button></div>
    <button data-mobile-nav="file-upload"><svg width="18" height="18"></svg></button></div>
    <div class="probe_trailing"><div class="probe_standardControls"></div><button class="probe_primary">↑</button></div>
    </div></div></div>`;
  document.body.append(fixture);
  const get = s => fixture.querySelector(s);
  const controls = get('.probe_standardControls');
  const send = get('.probe_primary');
  const fixed = [get('.probe_add'), get('.probe_trigger'), get('[data-mobile-nav="file-upload"]'), send];
  const boxes = () => fixed.map(el => {
    const r = el.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height];
  });
  const problems = [];
  let count = 0, reference;
  try {
    for (const extra of ['', 'speed', 'credits', 'long', 'native', 'ChatGPT', 'CommandCode', 'both-long', 'short-model', 'short-provider']) {
      for (const flags of [0, 1, 2, 3, 4, 5, 6, 7]) {
        const [provider, label, effort] = extra === 'ChatGPT' ? ['ChatGPT', 'GPT-6.3-Astra', 'Medium']
          : extra === 'CommandCode' ? ['CommandCode', 'DeepSeek V4.1 Flash', 'Max']
          : extra === 'both-long' ? ['W'.repeat(75), 'Model'.repeat(16), 'High']
          : extra === 'short-model' ? ['Provider'.repeat(20), 'M', 'Medium']
          : extra === 'short-provider' ? ['P', 'Model'.repeat(20), 'Low']
          : ['Provider', extra === 'long' ? 'A'.repeat(90) : extra ? 'GPT-5.4' : 'Ember', 'Extra High'];
        controls.innerHTML = (extra === 'speed' ? `<div class="dsh-subscription-speed" style="display:inline-flex;position:relative"><button aria-haspopup="menu" style="font-size:12px;padding:2px 8px;white-space:nowrap">Speed · Standard</button></div>`
          : extra === 'credits' ? `<span class="dsm-workbuddy-composer-credits" style="display:inline-flex;white-space:nowrap"><button aria-haspopup="dialog">Credits · 23456</button><button aria-haspopup="dialog">2 new</button></span>` : '')
          + (extra === 'native' ? '<div class="probe_root"><button class="probe_trigger" aria-haspopup="menu">AI</button></div>'
            : `<div class="probe_root" data-seat-root><button class="probe_chip" data-seat-trigger><span class="probe_chipModel"><span>${provider}</span><span>: </span><span>${label}</span></span><span class="probe_chipEffort">${effort}</span><span class="probe_chevron"></span></button></div>`);
        fixture.querySelectorAll('.probe_optional').forEach(el => el.remove());
        if (!(flags & 1)) send.insertAdjacentHTML('beforebegin', '<span class="probe_optional" data-mobile-nav="stats-ring-reserve"></span>');
        if (flags & 2) send.insertAdjacentHTML('beforebegin', '<button class="probe_optional probe_primary">■</button>');
        if (flags & 4) get('.probe_modes').insertAdjacentHTML('beforeend', '<span class="probe_optional probe_wrap"><button class="probe_chip"><span class="probe_glyph"><svg width="14" height="14"></svg></span>Plan</button></span>');
        const rects = boxes();
        reference ??= rects;
        const id = `${extra || 'short'}:${flags}`;
        if (rects.some((r, i) => r.some((v, j) => Math.abs(v - reference[i][j]) > 0.5))) problems.push(`${id}: controls moved ${JSON.stringify(rects)}`);
        for (const button of fixture.querySelectorAll('button')) {
          const r = button.getBoundingClientRect();
          const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          if (r.width < 24 || !button.contains(hit)) problems.push(`${id}: blocked ${button.className || button.parentElement.className}`);
        }
        const card = get('#geometry').getBoundingClientRect();
        const left = fixed[0].getBoundingClientRect().left - card.left;
        const right = card.right - send.getBoundingClientRect().right;
        if (Math.abs(left - right) > 0.5) problems.push(`${id}: unequal margins ${left}/${right}`);
        const arrow = fixed[1].querySelector('svg').getBoundingClientRect();
        const clip = fixed[2].querySelector('svg').getBoundingClientRect();
        if (!arrow.width || !clip.width || clip.left - arrow.right < 4) problems.push(`${id}: clip overlaps chevron`);
        const access = fixed[1].getBoundingClientRect();
        if (!fixed[1].contains(document.elementFromPoint(access.right - 3, access.y + access.height / 2))) problems.push(`${id}: clip steals access tap`);
        const plan = get('.probe_wrap');
        if (plan && plan.getBoundingClientRect().top < get('[data-composer-input]').getBoundingClientRect().bottom) problems.push(`${id}: plan covers input`);
        const speed = get('.dsh-subscription-speed');
        if (speed) {
          speed.insertAdjacentHTML('afterbegin', '<div role="menu" style="position:absolute;bottom:100%;right:0;min-width:180px;height:100px"></div>');
          const menu = speed.firstElementChild.getBoundingClientRect();
          if (menu.left < 0 || menu.right > innerWidth || menu.top < 0) problems.push(`${id}: menu outside viewport`);
          if (boxes().some((r, i) => r.some((v, j) => Math.abs(v - rects[i][j]) > 0.5))) problems.push(`${id}: menu shifted row`);
        }
        const model = get('.probe_chipModel');
        if (model && model.getBoundingClientRect().width < 12) problems.push(`${id}: unreadable model`);
        if (model) {
          const [brand, sep, name] = model.children;
          const level = get('.probe_chipEffort');
          const ratio = parseFloat(getComputedStyle(level).fontSize) / parseFloat(getComputedStyle(model).fontSize);
          if (!level.clientWidth || level.scrollWidth > level.clientWidth + 1 || Math.abs(ratio - 0.67) > 0.01) problems.push(`${id}: effort clipped or wrong size`);
          const available = model.clientWidth - sep.getBoundingClientRect().width;
          const a = brand.getBoundingClientRect().width, b = name.getBoundingClientRect().width;
          const clipped = brand.scrollWidth > brand.clientWidth || name.scrollWidth > name.clientWidth;
          if (!a || !b || a + b > available + 1 || (clipped && a + b < available - 1)) problems.push(`${id}: missing label or unused space (${a}, ${b}, ${available})`);
          if (extra === 'both-long' && Math.abs(a - b) > 1) problems.push(`${id}: unequal split`);
          if (extra === 'short-model' && (b >= a || name.scrollWidth > name.clientWidth + 1)) problems.push(`${id}: short model`);
          if (extra === 'short-provider' && (a >= b || brand.scrollWidth > brand.clientWidth + 1)) problems.push(`${id}: short provider`);
          const button = model.parentElement;
          if (button.scrollWidth > button.clientWidth + 1 || button.scrollHeight > button.clientHeight + 1) problems.push(`${id}: chip overflow`);
        }
        if (Math.abs(send.getBoundingClientRect().right - get('.probe_row').getBoundingClientRect().right + 8) > 0.5) problems.push(`${id}: send inset`);
        count++;
      }
    }
    controls.replaceChildren();
    if (boxes().some((r, i) => r.some((v, j) => Math.abs(v - reference[i][j]) > 0.5))) problems.push('loading: controls moved');
    if (getComputedStyle(get('.probe_row')).containerName !== 'dsh-mobile-composer') problems.push('missing host row container');
    return { count, failures: problems.length, first: problems.slice(0, 3), reference };
  } finally { fixture.remove(); }
}

async function verifySettingsSwipe(send, evaluate) {
  const touch = async (type, x) => {
    const reply = await send('Input.dispatchTouchEvent', { type, touchPoints: x == null ? [] : [{ x, y: 240 }] });
    assert.equal(reply.error, undefined);
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 500));
  const swipe = async (x, direction = -1) => {
    await touch('touchStart', x);
    for (const dx of [20, 80, 170]) await touch('touchMove', x + direction * dx);
    await touch('touchEnd');
    await settle();
  };
  await swipe(30, 1);
  assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: false, settings: false }, 'open by swipe');
  await evaluate('drawerProbe.gear()');
  assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: true, settings: true },
    'clicking the gear automatically closes the drawer and opens Settings');
  assert.equal(await evaluate('drawerProbe.target(350)'), 'settings-close');
  await evaluate('drawerProbe.dismiss()');
  const open = async () => {
    await swipe(30, 1);
    assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: false, settings: false }, 'open by swipe');
    await evaluate('drawerProbe.openSettings()');
    assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: false, settings: true }, 'settings opened behind drawer');
  };
  await open();
  assert.equal(await evaluate('drawerProbe.target(350)'), 'hit');
  await touch('touchStart', 350);
  await touch('touchEnd');
  await settle();
  assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: true, settings: true },
    'tapping the backdrop still closes only the drawer');
  for (const [x, target] of [[230, 'drawer'], [350, 'hit']]) {
    await evaluate('drawerProbe.dismiss()');
    await open();
    assert.equal(await evaluate(`drawerProbe.target(${x})`), target);
    await swipe(x);
    assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: true, settings: true },
      `swipe from ${target} must close only the drawer above Settings`);
    assert.equal(await evaluate('drawerProbe.target(350)'), 'settings-close');
  }
  await swipe(30, 1);
  assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: true, settings: true },
    'Settings owns horizontal gestures after close');
  await evaluate('drawerProbe.dismiss()');
  await open();
  await evaluate('drawerProbe.foreground(true)');
  assert.equal(await evaluate('drawerProbe.target(350)'), 'settings-close');
  await swipe(350);
  assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: false, settings: true },
    'a swipe on foreground Settings must not move the drawer behind it');
  await evaluate('drawerProbe.foreground(false)');
  await touch('touchStart', 230);
  await touch('touchMove', 150);
  await evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="confirm" role="dialog" aria-modal="true"></div>')`);
  await touch('touchMove', 70);
  await touch('touchEnd');
  await settle();
  assert.deepEqual(await evaluate('drawerProbe.status()'), { closed: false, settings: true },
    'a new dialog interrupts a drawer gesture over Settings');
  await evaluate('document.getElementById("confirm").remove()');
}

const SCENARIOS = [
  { name: 'desktop', width: 1280, height: 800, pointer: 'fine', hover: 'hover', touch: false },
  { name: 'phone', width: 390, height: 844, pointer: 'coarse', hover: 'none', touch: true },
  { name: 'drawer', width: 390, height: 844, pointer: 'coarse', hover: 'none', touch: true },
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
      if (s.name === 'drawer') await verifySettingsSwipe(send, evaluate);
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

    const slider = await evaluate2(`(${reasoningProbe.toString()})().catch(error => ({ error: error.stack }))`);
    assert.ok(!slider.error, slider.error);
    for (const check of [slider.opened, slider.switched]) {
      assert.ok(!check.marked && check.direction === 'column' && check.width > 200, JSON.stringify(slider));
      assert.equal(check.model, '0');
    }
    assert.equal(slider.recovered, true, 'release stale seat marker and find legacy metrics');
    await send2('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: slider.x, y: slider.y }] });
    await send2('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    assert.equal(await evaluate2('window.finishReasoningProbe()'), 'low', 'touch selects Low after switching models');

    for (const width of [390, 320, 344, 360, 375, 383, 384, 412, 424, 430, 480, 540, 767]) {
      await send2('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
      const geometry = await evaluate2(`(${composerGeometry.toString()})()`);
      assert.equal(geometry.count, 80);
      assert.equal(geometry.failures, 0, `${width}px: ${JSON.stringify(geometry)}`);
      if (width === 390) assert.deepEqual(geometry.reference.map(r => r[0]), [24, 62, 95, 336]);
    }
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
