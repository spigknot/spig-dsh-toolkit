// Layer 5 fixture (browser-only). Loads the REAL built lib/client.js through
// window.__ModuleLoader__ with real React/ReactDOM (pinned modules injected by
// test/mobile-browser.e2e.test.mjs) and a minimal DSH shell DOM + service
// stubs (documented seams: slots renderer, locale, layout, sessions,
// connection snapshot). No search/picker logic is stubbed — Mobile and
// General Configs clients run verbatim.
// Scenario selected by ?scenario=desktop|phone|tablet|header|drawer. Result is written
// encoded into <output id="mobile-e2e-output"> and exposed as
// window.__MOBILE_E2E__ for the CDP driver.
(async () => {
  const React = require('react'), h = React.createElement;
  const ReactDOM = require('react-dom'), ReactDOMClient = require('react-dom/client');
  const scenario = new URLSearchParams(location.search).get('scenario') || 'phone';

  const consoleErrors = [], pageErrors = [], warns = [];
  const origConsoleError = console.error.bind(console);
  console.error = (...args) => { consoleErrors.push(args.map(String).join(' ')); origConsoleError(...args); };
  const origWarn = console.warn.bind(console);
  console.warn = (...args) => { warns.push(args.map((a) => String((a && a.stack) || a)).join(' ')); origWarn(...args); };
  window.addEventListener('error', (e) => pageErrors.push(String((e.error && e.error.stack) || e.message || e)));
  window.addEventListener('unhandledrejection', (e) => pageErrors.push('unhandled: ' + String((e.reason && (e.reason.stack || e.reason)) || e.reason || e)));

  const origFocus = HTMLElement.prototype.focus;
  const origTextareaFocus = HTMLTextAreaElement.prototype.focus;
  const origInputFocus = HTMLInputElement.prototype.focus;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, label, timeout = 9000) {
    const t0 = Date.now();
    for (;;) { try { const v = fn(); if (v) return v; } catch (_) {} if (Date.now() - t0 > timeout) throw new Error('waitFor timeout: ' + label); await sleep(25); }
  }
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  const displayOf = (sel) => { const el = $(sel); return el ? getComputedStyle(el).display : 'absent'; };
  const rectOf = (sel) => { const el = $(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
  const styleTag = () => $('style[data-plugin="spig-dsh-toolkit-mobile"]');

  /* ---------------- fake Lexical editor on the composer root ---------------- */
  const ENTER_CMD = { type: 'KEY_ENTER_COMMAND' }, LINE_BREAK_CMD = { type: 'INSERT_LINE_BREAK_COMMAND' };
  const editorHandlers = new Map(), dispatched = [];
  const rootEl = document.getElementById('composer-input');
  rootEl.__lexicalEditor = {
    _commands: new Map([[ENTER_CMD, {}], [LINE_BREAK_CMD, {}]]),
    registerCommand(cmd, fn) { editorHandlers.set(cmd, fn); return () => editorHandlers.delete(cmd); },
    dispatchCommand(cmd, payload) { dispatched.push({ type: cmd.type, payload: payload === undefined ? null : payload }); return true; },
  };

  /* ------------------------------- services ------------------------------- */
  const dicts = new Map();
  const locale = {
    register(ns, dict) { if (dicts.has(ns)) throw new Error('duplicate locale namespace: ' + ns); dicts.set(ns, dict); return () => dicts.delete(ns); },
    bind(ns) { return (key, args = {}) => String(dicts.get(ns)?.en?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => args[k] ?? `{${k}}`); },
    subscribe: () => () => {}, getSnapshot: () => 'en', resolveText: (v) => v,
  };
  const flags = { mobile: false, general: true };
  let revision = 0;
  const snapshot = () => ({
    instanceId: 'inst-1', revision: ++revision,
    components: [
      { id: 'mobile', enabled: flags.mobile, active: flags.mobile },
      { id: 'general-configs', enabled: flags.general, active: flags.general },
    ],
  });
  const connection = { rpc: { async call(_path, method, payload = {}) {
    if (method === 'spig-toolkit.status') return { ok: true, value: snapshot() };
    if (method === 'spig-toolkit.setComponent') { flags[payload.id === 'mobile' ? 'mobile' : 'general'] = !!payload.enabled; return { ok: true, value: { component: { id: payload.id, enabled: !!payload.enabled, active: !!payload.enabled }, status: snapshot() } }; }
    return { ok: true, value: {} };
  } } };
  const layout = {
    sidebar: { open: false, setOpen() {}, toggle() {} },
    panel: { current: null, select() {} },
    toggleSidebar() {}, selectPanel() {},
  };
  const sessionRow = { id: 's1', title: 'Fixture session', cwd: '/tmp' };
  const sessions = {
    activeSessionId: 's1', current: sessionRow,
    list: { getSnapshot: () => ({ byId: { s1: sessionRow }, ids: ['s1'], activeId: 's1', currentId: 's1' }), subscribe: () => () => {} },
    subscribe: () => () => {}, refresh: async () => {}, open: () => {}, get: (id) => ({ id, header: { id, cwd: '/tmp' } }),
    scope: () => ctxFor([]),
  };
  const services = { locale, connection, layout, sessions };

  /* --------------------------- slot renderer --------------------------- */
  const slotContainers = {
    'conversation.session.header.actions': document.getElementById('slot-header-actions'),
    'conversation.input.left': document.getElementById('slot-composer-left'),
    'settings.launcher': document.getElementById('slot-settings-launcher'),
    'settings.section': document.getElementById('slot-settings-section'),
    'plugins.bundle.config': document.getElementById('slot-toolkit-config'),
  };
  let toolkitController = null;
  let openSettings = () => {};
  function ctxFor(cleanups = []) {
    const slots = {
      inject(_name, fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose; },
      register(def, Comp) {
        const host = slotContainers[def.name];
        const div = document.createElement('div');
        div.dataset.e2eSlot = def.name; div.dataset.e2eId = def.id ?? def.key ?? '';
        let root = null;
        if (host) {
          host.appendChild(div);
          root = ReactDOMClient.createRoot(div);
          const props = { ...(def.inject ? def.inject() : {}) };
          if (def.name === 'settings.launcher') Object.assign(props, { openSettings: () => openSettings(), wide: true });
          if (def.name === 'plugins.bundle.config' && props.controller) toolkitController = props.controller;
          ReactDOM.flushSync(() => root.render(h(Comp, props)));
        }
        const entry = { def, Comp, root, div };
        const unregister = () => { try { root && root.unmount(); } catch (_) {} div.remove(); };
        cleanups.push(unregister);
        return unregister;
      },
    };
    return {
      slots, locale, layout, sessions, connection,
      get: (name) => (name === 'slots' ? slots : services[name]),
      on: () => () => {},
      effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off); return off; },
      inject(_deps, fn) { const sub = ctxFor(cleanups); const off = fn(sub); if (typeof off === 'function') cleanups.push(off); return off; },
      plugin(def) {
        const own = [];
        def.apply(ctxFor(own));
        return { dispose() { own.reverse().forEach((fn) => { try { fn(); } catch (_) {} }); } };
      },
    };
  }
  services.slots = ctxFor([]).slots;

  function finish(result) {
    const full = { scenario, consoleErrors, pageErrors, warns, ...result };
    try { document.getElementById('mobile-e2e-output').textContent = encodeURIComponent(JSON.stringify(full)); } catch (_) {}
    window.__MOBILE_E2E__ = { done: true, result: full };
  }

  try {
    window.EventSource = undefined; // same seam as model-picker fixture: no transport in browser fixture
    const toolkitMod = window.__TOOLKIT_FACTORY__;
    if (!toolkitMod || typeof toolkitMod.apply !== 'function') throw new Error('built lib/client.js factory not captured');
    const rootFork = ctxFor([]).plugin({ name: 'spig-dsh-toolkit', inject: toolkitMod.inject, apply: (c) => toolkitMod.apply(c) });
    await waitFor(() => toolkitController, 'toolkit controller from plugins.bundle.config slot');
    await waitFor(() => $('[data-spig-gear-launcher="1"]'), 'general-configs gear mounted initially');
    const setMobile = async (on) => { flags.mobile = on; toolkitController.applyStatus(snapshot()); };

    const result = {};

    if (scenario === 'desktop') {
      const headerBefore = rectOf('#shell-header'), composerBefore = rectOf('#composer');
      await setMobile(true);
      await waitFor(() => styleTag(), 'mobile style on desktop');
      await waitFor(() => $('[data-mobile-nav="toggle"]'), 'toggle button rendered on desktop');
      await sleep(150);
      const headerAfter = rectOf('#shell-header'), composerAfter = rectOf('#composer');
      result.desktop = {
        stylePresent: !!styleTag(),
        toggleDisplay: displayOf('[data-mobile-nav="toggle"]'),
        filesDisplay: displayOf('[data-mobile-nav="files"]'),
        fileUploadDisplay: displayOf('[data-mobile-nav="file-upload"]'),
        frameMarked: !!$('[data-mobile-nav="frame"]'),
        headerRectSame: JSON.stringify(headerBefore) === JSON.stringify(headerAfter),
        composerRectSame: JSON.stringify(composerBefore) === JSON.stringify(composerAfter),
        gearPresent: !!$('[data-spig-gear-launcher="1"]'),
      };
      await setMobile(false);
      await waitFor(() => !styleTag(), 'mobile style removed on desktop');
      result.desktop.styleGoneAfterOff = !styleTag();
      result.desktop.gearAfterOff = !!$('[data-spig-gear-launcher="1"]');
      result.desktop.focusRestored = HTMLElement.prototype.focus === origFocus;
    } else if (scenario === 'phone') {
      document.documentElement.style.setProperty('--dsha-safe-area-inset-top', '32px');
      document.documentElement.style.setProperty('--dsha-safe-area-inset-bottom', '24px');
      await setMobile(true);
      await waitFor(() => $('[data-mobile-nav="frame"]'), 'phone frame marked');
      await waitFor(() => styleTag(), 'mobile style on phone');
      await sleep(150);

      // focus-gesture-guard FIRST (before any other pointerdown in this scenario)
      const ta = document.getElementById('focus-target');
      ta.focus();
      const blockedWithoutGesture = document.activeElement !== ta;
      ta.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }));
      ta.focus();
      const allowedAfterPointerdown = document.activeElement === ta;
      const focusPatched = HTMLElement.prototype.focus !== origFocus && HTMLTextAreaElement.prototype.focus !== origTextareaFocus;
      ta.blur();

      // safe-area propagation through the real mobile stylesheet (frame padding)
      const frame = $('[data-mobile-nav="frame"]');
      const probe = document.createElement('button');
      probe.dataset.mobileNav = 'fab'; frame.appendChild(probe);
      const fabTop = getComputedStyle(probe).top;
      probe.remove();
      result.phone = {
        htmlVarTop: getComputedStyle(document.documentElement).getPropertyValue('--dsha-safe-area-inset-top').trim(),
        htmlVarBottom: getComputedStyle(document.documentElement).getPropertyValue('--dsha-safe-area-inset-bottom').trim(),
        framePaddingTop: getComputedStyle(frame).paddingTop,
        framePaddingBottom: getComputedStyle(frame).paddingBottom,
        fabTop,
        focusGuard: { blockedWithoutGesture, allowedAfterPointerdown, focusPatched },
      };

      // composer-enter-newline against the real Lexical hook
      rootEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const enterHandler = editorHandlers.get(ENTER_CMD);
      if (!enterHandler) throw new Error('composer-enter-newline did not hook the fake Lexical editor');
      const evEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      const enterResult = enterHandler(evEnter);
      const dispatchedAfterEnter = dispatched.slice();
      const evCtrl = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ctrlKey: true });
      const ctrlResult = enterHandler(evCtrl);
      result.phone.enterNewline = {
        enterResult, enterPrevented: evEnter.defaultPrevented, dispatchedAfterEnter,
        ctrlResult, ctrlPrevented: evCtrl.defaultPrevented, dispatchedAfterCtrl: dispatched.slice(),
      };

      // Exclusion (b) + general-configs coexistence
      result.phone.quickSettingsCount = $$('[data-mobile-nav="quick-settings"]').length;
      result.phone.anyQuickAttrCount = $$('[data-mobile-nav*="quick"]').length;
      result.phone.gearPresent = !!$('[data-spig-gear-launcher="1"]');
      result.phone.toggleDisplay = displayOf('[data-mobile-nav="toggle"]');

      // Native vs browser file-share: DSHA absent, then mocked + remount
      result.phone.fileShareAbsent = { dsha: typeof window.DSHA, transfer: typeof window.DSHAFileTransfer };
      window.DSHA = {
        downloadArtifact: async () => ({}),
        shareFile: async () => ({ status: 'chooser-opened' }),
        canShareFile: () => true,
        saveImage: async () => ({ status: 'queued', taskId: 't1' }),
      };
      await setMobile(false);
      await waitFor(() => !styleTag(), 'mobile off before mocked-DSHA remount');
      await setMobile(true);
      await waitFor(() => window.DSHAFileTransfer, 'DSHAFileTransfer face with mocked DSHA');
      await sleep(100);
      result.phone.fileShareMocked = {
        transferFace: typeof window.DSHAFileTransfer.imageDown,
        actionsStyle: !!$('style[data-dsha-file-actions]'),
        gearStillPresent: !!$('[data-spig-gear-launcher="1"]'),
      };

      // Clean unmount
      await setMobile(false);
      await waitFor(() => !styleTag(), 'mobile style removed on phone');
      await sleep(100);
      const taAfter = document.getElementById('focus-target');
      taAfter.focus();
      const functionalFocusWorks = document.activeElement === taAfter;
      taAfter.blur();
      result.phone.unmount = {
        styleGone: !styleTag(),
        toggleGone: !$$('[data-mobile-nav="toggle"]').length,
        focusHtmlRestored: HTMLElement.prototype.focus === origFocus,
        focusInputRestored: HTMLInputElement.prototype.focus === origInputFocus,
        focusTextareaRestored: HTMLTextAreaElement.prototype.focus === origTextareaFocus,
        textareaHasOwnFocus: Object.prototype.hasOwnProperty.call(HTMLTextAreaElement.prototype, 'focus'),
        inputHasOwnFocus: Object.prototype.hasOwnProperty.call(HTMLInputElement.prototype, 'focus'),
        functionalFocusWorks,
        focusRestored: HTMLElement.prototype.focus === origFocus && HTMLTextAreaElement.prototype.focus === origTextareaFocus && HTMLInputElement.prototype.focus === origInputFocus,
        transferGone: window.DSHAFileTransfer === undefined,
        gearStillPresent: !!$('[data-spig-gear-launcher="1"]'),
      };
    } else if (scenario === 'tablet') {
      await setMobile(true);
      await waitFor(() => styleTag(), 'mobile style on tablet');
      await waitFor(() => $('[data-mobile-nav="toggle"]'), 'toggle button rendered on tablet');
      await sleep(150);
      result.tablet = {
        stylePresent: !!styleTag(),
        toggleDisplay: displayOf('[data-mobile-nav="toggle"]'),
        filesDisplay: displayOf('[data-mobile-nav="files"]'),
        quickSettingsCount: $$('[data-mobile-nav="quick-settings"]').length,
        tabletQuickSettingsCount: $$('[data-mobile-nav="tablet-quick-settings"]').length,
        anyQuickAttrCount: $$('[data-mobile-nav*="quick"]').length,
        gearPresent: !!$('[data-spig-gear-launcher="1"]'),
      };
      await setMobile(false);
      await waitFor(() => !styleTag(), 'mobile style removed on tablet');
      result.tablet.styleGoneAfterOff = !styleTag();
      result.tablet.focusRestored = HTMLElement.prototype.focus === origFocus;
    } else if (scenario === 'drawer') {
      // DSH 0.3: the Settings overlay is inside a display:contents DocumentPortal,
      // NOT a direct body child. Use the real gear, swipe listeners, dim and hit layer.
      document.body.style.margin = '0';
      const frame = $('#frame');
      const drawer = $('._sidebarCol');
      const portal = document.createElement('div');
      portal.dataset.documentPortal = '';
      portal.style.display = 'contents';
      portal.innerHTML = `<div role="presentation" style="position:fixed;inset:0;z-index:1000">
        <div role="dialog" aria-modal="true" data-shortcut-modal="settings" style="position:absolute;inset:0">
          <button id="settings-close" style="position:absolute;right:0;top:200px;width:70px;height:80px">Close</button>
        </div></div>`;
      portal.querySelector('button').onclick = () => portal.remove();
      openSettings = () => document.body.append(portal);
      layout.toggleSidebar = () => { layout.sidebar.open = !frame.toggleAttribute('data-sidebar-collapsed'); };
      await setMobile(true);
      await waitFor(() => $('[data-mobile-nav="hit"]') && styleTag(), 'drawer mounted');
      window.drawerProbe = {
        gear: async () => {
          await waitFor(() => $('[data-mobile-nav="hit"][data-active]'), 'drawer hit layer active');
          $('[data-spig-gear-btn]').click();
          await sleep(500);
        },
        openSettings: async () => {
          await waitFor(() => $('[data-mobile-nav="hit"][data-active]'), 'drawer hit layer active');
          openSettings();
          await sleep(300);
        },
        dismiss: () => $('#settings-close').click(),
        status: () => ({ closed: frame.hasAttribute('data-sidebar-collapsed'), settings: portal.isConnected }),
        foreground: on => { portal.firstElementChild.style.zIndex = on ? '1500' : '1000'; },
        target: x => {
          const el = document.elementFromPoint(x, 240);
          return drawer.contains(el) ? 'drawer' : el.dataset.mobileNav || el.id;
        },
      };
    } else if (scenario === 'header') {
      // Header actions matrix: real host buttons (utilities, corner and a
      // third-party action inside _headerActions) must stay visible and
      // clickable at every viewport/pointer combination, and each click()
      // must land exactly once — also after the driver flips the emulation
      // (rearm cycles) on this same live page. Mobile stays mounted until
      // the driver calls teardown().
      const HEADER_ACTIONS = [
        ['search', 'host-search-action'],
        ['menu', 'host-menu-action'],
        ['corner', 'host-corner-action'],
        ['hostHeader', 'host-header-action'],
      ];
      const headerCounters = { search: 0, menu: 0, corner: 0, hostHeader: 0 };
      for (const [key, id] of HEADER_ACTIONS) {
        const el = document.getElementById(id);
        if (el) el.addEventListener('click', () => { headerCounters[key] += 1; });
      }
      function runHeaderChecks() {
        const out = {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          mobileMq: window.matchMedia('(max-width: 1023px) and (pointer: coarse)').matches,
          touchMq: window.matchMedia('(pointer: coarse)').matches,
          focusPatched: HTMLElement.prototype.focus !== origFocus,
          focusRestored: HTMLElement.prototype.focus === origFocus,
          utilitiesDisplay: displayOf('#host-utilities'),
          cornerDisplay: displayOf('#host-corner'),
          headerActionsDisplay: displayOf('._headerActions'),
          toggleDisplay: displayOf('[data-mobile-nav="toggle"]'),
          actions: {},
          counters: { ...headerCounters },
        };
        for (const [key, id] of HEADER_ACTIONS) {
          const el = document.getElementById(id);
          if (!el) { out.actions[key] = { present: false }; continue; }
          const before = headerCounters[key];
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          el.click();
          out.actions[key] = {
            present: true,
            display: cs.display,
            visibility: cs.visibility,
            pointerEvents: cs.pointerEvents,
            rect: { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom },
            inViewport: r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0
              && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
            hitIsAction: !!hit && (hit === el || el.contains(hit) || hit.contains(el)),
            hitTag: hit ? (hit.id || hit.tagName) : null,
            hitDesc: (() => {
              const parts = [];
              for (let node = hit; node && parts.length < 5; node = node.parentElement) {
                const cls = typeof node.className === 'string' ? node.className.split(/\s+/).filter(Boolean).slice(0, 3).join('.') : '';
                const marker = node.dataset?.mobileNav ? `[data-mobile-nav="${node.dataset.mobileNav}"]` : '';
                parts.push(`${node.tagName}${node.id ? '#' + node.id : ''}${cls ? '.' + cls : ''}${marker}`);
              }
              return parts.join(' < ');
            })(),
            clicksDelta: headerCounters[key] - before,
            clicks: headerCounters[key],
          };
        }
        out.counters = { ...headerCounters };
        return out;
      }
      await setMobile(true);
      await waitFor(() => styleTag(), 'mobile style in header scenario');
      await sleep(200);
      window.__MOBILE_E2E_HEADER__ = {
        runHeaderChecks,
        counters: headerCounters,
        teardown: async () => {
          await setMobile(false);
          await sleep(150);
          return { styleGone: !styleTag(), focusRestored: HTMLElement.prototype.focus === origFocus };
        },
      };
      result.header = { initial: runHeaderChecks() };
    } else {
      throw new Error('unknown scenario: ' + scenario);
    }

    result.consoleErrorsAfter = consoleErrors.slice();
    result.pageErrorsAfter = pageErrors.slice();
    finish(result);
    // Keep these scenarios mounted for live CDP touch and viewport checks.
    if (scenario !== 'header' && scenario !== 'drawer') rootFork.dispose();
  } catch (e) {
    finish({ fatal: String((e && e.stack) || e) });
  }
})();
