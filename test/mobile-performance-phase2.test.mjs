import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const readSrc = (rel) => readFileSync(join(ROOT, 'src', 'client', 'mobile', rel), 'utf8');
const readClient = (rel) => readFileSync(join(ROOT, 'src', 'client', rel), 'utf8');

function evalStyleConstants() {
  const code = [
    readSrc('styles-base.js'),
    readSrc('styles-layout.js'),
    readSrc('styles-compat.js'),
    readSrc('styles-misc.js'),
    '({ MOBILE_STYLE_PROPERTIES, MOBILE_STYLE_DESKTOP_GUARD, MOBILE_STYLE_BASE, MOBILE_STYLE_LAYOUT, MOBILE_STYLE_VIEWPORT_MEDIA, MOBILE_STYLE_COMPAT, MOBILE_STYLE_MISC })',
  ].join('\n\n');
  return vm.runInNewContext(code);
}

describe('Mobile Phase 2 — CSS performance contracts', () => {
  const sheets = evalStyleConstants();

  it('targets [data-chat-flow-key] flow items instead of the outer .column container with zero :has()', () => {
    assert.doesNotMatch(
      sheets.MOBILE_STYLE_LAYOUT,
      /\[class\*="scrollBody"\]\s+\[class\*="_scroll"\]:not\(\[class\*="scrollBody"\]\)\s*>/,
      'broken .column content-visibility selector must be removed',
    );
    assert.match(
      sheets.MOBILE_STYLE_LAYOUT,
      /\[data-mobile-nav="frame"\]\s+\[data-chat-flow\]:not\(\[data-step-process-content\]\)\s*>\s*\[data-slot="conversation\.chat\.flow"\]\s*>\s*\[data-chat-flow-key\]:not\(\[hidden\]\):not\(:focus-within\)/,
    );
    assert.match(
      sheets.MOBILE_STYLE_LAYOUT,
      /contain-intrinsic-size:\s*auto\s+120px;/,
    );
    assert.match(
      sheets.MOBILE_STYLE_LAYOUT,
      /\[data-chat-flow-kind="turn-tail"\]:not\(\[hidden\]\):not\(:focus-within\)[^{]*\{[^}]*contain-intrinsic-size:\s*auto\s+36px;/,
    );
    assert.match(
      sheets.MOBILE_STYLE_LAYOUT,
      /\[data-mobile-nav="frame"\]\[data-sidebar-collapsed\]\s*>\s*\[class\*="_sidebarCol"\]\s*\{[^}]*content-visibility:\s*auto;/,
    );
  });

  it('extracts all 5 height/orientation @media blocks out of mobile.css into tiny MOBILE_STYLE_VIEWPORT_MEDIA', () => {
    const mainCss = [
      sheets.MOBILE_STYLE_BASE,
      sheets.MOBILE_STYLE_LAYOUT,
      sheets.MOBILE_STYLE_COMPAT,
      sheets.MOBILE_STYLE_MISC,
    ].join('\n\n');
    const mainMediaPreludes = [...mainCss.matchAll(/@media\s+([^{]+)\{/g)].map((m) => m[1]);
    const leaked = mainMediaPreludes.filter((p) => /(max-height|min-height|orientation)/.test(p));
    assert.deepEqual(leaked, [], `main mobile.css must not carry height/orientation @media rules: ${leaked.join('; ')}`);

    assert.ok(sheets.MOBILE_STYLE_VIEWPORT_MEDIA.length > 500 && sheets.MOBILE_STYLE_VIEWPORT_MEDIA.length < 3500,
      `viewport media sheet should be tiny (~1.6 KB), got ${sheets.MOBILE_STYLE_VIEWPORT_MEDIA.length}`);
    const viewportMedia = [...sheets.MOBILE_STYLE_VIEWPORT_MEDIA.matchAll(/@media\s+([^{]+)\{/g)].map((m) => m[1].trim());
    assert.equal(viewportMedia[0], '(max-width: 1023px) and (pointer: coarse)');
    const innerDynamic = viewportMedia.slice(1).filter((p) => /(max-height|min-height|orientation)/.test(p));
    assert.equal(innerDynamic.length, 5, 'all 5 height/orientation @media blocks must live in MOBILE_STYLE_VIEWPORT_MEDIA');
  });

  it('keeps MOBILE_STYLE_DESKTOP_GUARD lightweight with zero :has() and zero height/orientation @media', () => {
    const guard = sheets.MOBILE_STYLE_DESKTOP_GUARD;
    assert.ok(guard.length > 500 && guard.length < 10_000, `desktop guard should be small, got ${guard.length}`);
    assert.doesNotMatch(guard, /:has\(/, 'desktop guard must contain zero :has() selectors');
    assert.doesNotMatch(guard, /@media[^{]*(max-height|min-height|orientation)/);
    assert.match(guard, /\[data-mobile-nav="toggle"\]/);
    assert.match(guard, /\[data-mobile-nav="session-delete"\]/);
    assert.match(guard, /\[data-mobile-nav="file-upload"\]/);
    assert.match(guard, /\[data-mobile-nav="host-file-picker-overlay"\]/);
  });
});

describe('Mobile Phase 2 — dynamic media-gate for stylesheets', () => {
  function createMediaGateHarness({ mobile = false, touch = false } = {}) {
    const styles = [];
    const listeners = new Map();
    const state = { mobile, touch };
    const head = {
      appendChild(el) {
        if (el.tagName === 'STYLE') {
          const idx = styles.indexOf(el);
          if (idx >= 0) styles.splice(idx, 1);
          styles.push(el);
        }
        el.isConnected = true;
        return el;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const makeEl = (tag) => ({
      tagName: tag.toUpperCase(),
      dataset: {},
      textContent: '',
      isConnected: false,
      style: { getPropertyValue: () => '', setProperty() {}, removeProperty() {} },
      attributes: new Map(),
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      removeAttribute(k) { this.attributes.delete(k); },
      hasAttribute(k) { return this.attributes.has(k); },
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      remove() {
        const idx = styles.indexOf(this);
        if (idx >= 0) styles.splice(idx, 1);
        this.isConnected = false;
      },
    });
    const document = {
      head,
      activeElement: null,
      body: makeEl('body'),
      documentElement: makeEl('html'),
      createElement: makeEl,
      querySelector: () => null,
      querySelectorAll: (sel) => styles.filter((s) => sel.includes(s.dataset.pluginCss || '__none__')),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    };
    const mqFor = (query) => {
      const key = query.includes('max-width') ? 'mobile' : 'touch';
      if (!listeners.has(key)) listeners.set(key, new Set());
      return {
        media: query,
        get matches() { return state[key]; },
        addEventListener(type, fn) { if (type === 'change') listeners.get(key).add(fn); },
        removeEventListener(type, fn) { if (type === 'change') listeners.get(key).delete(fn); },
      };
    };
    const fire = (next) => {
      const prev = { ...state };
      Object.assign(state, next);
      if (prev.mobile !== state.mobile) for (const fn of [...(listeners.get('mobile') ?? [])]) fn();
      if (prev.touch !== state.touch) for (const fn of [...(listeners.get('touch') ?? [])]) fn();
    };
    const vvListeners = new Map();
    const visualViewport = {
      height: 844,
      width: 390,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
      addEventListener(type, fn) {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set());
        vvListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        vvListeners.get(type)?.delete(fn);
      },
    };
    class FakeHTMLElement { focus() {} }
    const win = {
      document,
      matchMedia: mqFor,
      innerWidth: 1440,
      innerHeight: 900,
      scrollY: 0,
      scrollTo() {},
      scrollBy() {},
      scroll() {},
      visualViewport,
      performance: { now: () => 1000 },
      getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)', direction: 'ltr', touchAction: 'pan-y', getPropertyValue: () => '' }),
      location: { href: 'http://127.0.0.1:3080/', search: '' },
      navigator: { userAgent: 'Mozilla/5.0', maxTouchPoints: 0 },
      history: { state: null, pushState() {}, replaceState() {}, back() {} },
      getSelection: () => ({ isCollapsed: true, rangeCount: 0 }),
      HTMLElement: FakeHTMLElement,
      HTMLInputElement: class extends FakeHTMLElement {},
      HTMLTextAreaElement: class extends FakeHTMLElement {},
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      CustomEvent: class { constructor(t) { this.type = t; } },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
      setTimeout: () => 1,
      clearTimeout() {},
      addEventListener() {},
      removeEventListener() {},
    };
    win.window = win;
    const sandbox = { ...win, window: win, globalThis: win, URL, URLSearchParams, Element: FakeHTMLElement };
    const parts = [
      'locales.js', 'styles-base.js', 'styles-layout.js', 'styles-compat.js', 'styles-misc.js',
      'platform.js', 'core.js', 'components.js', 'effects-shell.js', 'effects-gestures.js',
      'effects-composer.js', 'effects-compat.js',
    ];
    const code = parts.map((p) => readSrc(p)).join('\n\n') + '\n\n' + readClient('mobile-client.js') + '\ncreateMobileClient;';
    const factory = vm.runInNewContext(code, sandbox);
    const plugin = factory(() => ({}));
    const cleanups = [];
    const ctx = {
      effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanups.push(stop); return stop; },
      locale: { register: () => () => {}, bind: () => (k) => k },
      slots: { inject: () => () => {}, register: () => () => {} },
      layout: {},
      sessions: {},
      inject() {},
      dispose() { while (cleanups.length) cleanups.pop()(); },
    };
    return { plugin, ctx, styles, fire, vvListeners };
  }

  it('injects only desktop guard on Desktop, swaps dynamically on Mobile/Tablet, and cleans up completely', () => {
    const h = createMediaGateHarness({ mobile: false, touch: false });
    h.plugin.apply(h.ctx);
    const ids = () => h.styles.map((s) => s.dataset.pluginCss);
    assert.deepEqual(ids(), ['spig-dsh-toolkit/mobile-desktop-guard.css']);
    assert.equal(h.vvListeners.get('resize')?.size ?? 0, 0, 'no visualViewport listeners mounted on Desktop');
    assert.equal(h.vvListeners.get('scroll')?.size ?? 0, 0, 'no visualViewport scroll listeners mounted on Desktop');

    h.fire({ mobile: true, touch: true });
    assert.deepEqual(ids(), [
      'spig-dsh-toolkit/mobile-desktop-guard.css',
      'spig-dsh-toolkit/mobile-properties.css',
      'spig-dsh-toolkit/mobile.css',
      'spig-dsh-toolkit/mobile-viewport.css',
    ]);
    const mobileMain = h.styles.find((s) => s.dataset.pluginCss === 'spig-dsh-toolkit/mobile.css');
    assert.ok(mobileMain.textContent.length > 150_000, 'mobile viewport receives full mobile stylesheet');
    assert.equal(h.vvListeners.get('resize')?.size ?? 0, 1, 'all mobile effects share 1 visualViewport resize listener via coordinator');
    assert.equal(h.vvListeners.get('scroll')?.size ?? 0, 1, 'all mobile effects share 1 visualViewport scroll listener via coordinator');

    h.fire({ mobile: false, touch: true });
    assert.deepEqual(ids(), [
      'spig-dsh-toolkit/mobile-desktop-guard.css',
      'spig-dsh-toolkit/mobile.css',
    ]);
    const tabletMain = h.styles.find((s) => s.dataset.pluginCss === 'spig-dsh-toolkit/mobile.css');
    assert.ok(tabletMain.textContent.length < 70_000, 'wide tablet skips phone layout/compat sheets');

    h.fire({ mobile: false, touch: false });
    assert.deepEqual(ids(), ['spig-dsh-toolkit/mobile-desktop-guard.css']);

    h.ctx.dispose();
    assert.deepEqual(ids(), []);
    assert.equal(h.vvListeners.get('resize')?.size ?? 0, 0, 'dispose detaches visualViewport resize listener');
    assert.equal(h.vvListeners.get('scroll')?.size ?? 0, 0, 'dispose detaches visualViewport scroll listener');
  });
});

describe('Mobile Phase 2 — Read->Write viewport coordinator & MutationObserver hygiene', () => {
  it('createViewportCoordinator coalesces storms into 1 rAF and runs all reads strictly before all writes', () => {
    const win = new EventTarget();
    const vv = new EventTarget();
    Object.assign(vv, { height: 420, offsetTop: 0, scale: 1 });
    Object.assign(win, { innerHeight: 844, innerWidth: 390, scrollY: 0, visualViewport: vv });
    const rafQueue = [];
    let nextId = 1;
    const coordinator = vm.runInNewContext(readSrc('platform.js') + '\ncreateViewportCoordinator()', {
      window: win,
      requestAnimationFrame: (cb) => { const id = nextId++; rafQueue.push({ id, cb }); return id; },
      cancelAnimationFrame: (id) => { const i = rafQueue.findIndex((r) => r.id === id); if (i >= 0) rafQueue.splice(i, 1); },
    });

    const trace = [];
    const stopA = coordinator.register({
      events: ['resize', 'vv-resize', 'vv-scroll'],
      read(snap) { trace.push(`read:A:${snap.vvHeight}`); return snap.vvHeight; },
      write(val) { trace.push(`write:A:${val}`); },
    });
    const stopB = coordinator.register({
      events: ['resize', 'vv-resize'],
      read(snap) { trace.push(`read:B:${snap.innerHeight}`); return snap.innerHeight; },
      write(val) { trace.push(`write:B:${val}`); },
    });

    win.dispatchEvent(new Event('resize'));
    vv.dispatchEvent(new Event('resize'));
    vv.dispatchEvent(new Event('scroll'));
    assert.equal(rafQueue.length, 1, 'storm must coalesce into exactly 1 rAF');

    rafQueue.shift().cb();
    assert.deepEqual(trace, ['read:A:420', 'read:B:844', 'write:A:420', 'write:B:844']);

    stopA();
    stopB();
    win.dispatchEvent(new Event('resize'));
    vv.dispatchEvent(new Event('resize'));
    assert.equal(rafQueue.length, 0);
  });

  it('createMobileReconciler ignores style mutations outside aionui preview/explorer columns', () => {
    let observerCb = null;
    class FakeElement {
      constructor(attrs = {}) { this.attrs = new Map(Object.entries(attrs)); }
      hasAttribute(k) { return this.attrs.has(k); }
      closest() { return null; }
    }
    const noted = [];
    const sb = {
      Element: FakeElement,
      document: { documentElement: new FakeElement() },
      MutationObserver: class {
        constructor(cb) { observerCb = cb; }
        observe() {}
        disconnect() {}
      },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
      TREE_MUTATION_SCOPE: '*',
      TEXT_MUTATION_SCOPE: 'characterData',
      mutationDirtyKey: (r) => r.attributeName || '*',
      createReconcilerCore: () => ({
        register: () => () => {},
        note: (keys) => noted.push([...keys]),
        flush() {},
        activate() {},
        deactivate() {},
      }),
    };
    const reconciler = vm.runInNewContext(readSrc('effects-shell.js') + '\ncreateMobileReconciler()', sb);
    assert.equal(typeof observerCb, 'function');

    observerCb([
      { type: 'attributes', attributeName: 'style', target: new FakeElement() },
      { type: 'attributes', attributeName: 'style', target: new FakeElement({ 'data-mobile-nav': 'frame' }) },
      { type: 'attributes', attributeName: 'style', target: new FakeElement({ 'data-mobile-nav': 'stats' }) },
    ]);
    assert.equal(noted.length, 0, 'unrelated style mutations must never wake the reconciler');

    observerCb([
      { type: 'attributes', attributeName: 'style', target: new FakeElement({ 'data-aionui-preview-col': '' }) },
    ]);
    assert.deepEqual(noted, [['style']]);
    reconciler.deactivateReconciler();
  });

  it('installSidebarSwipe keeps zero touchmove listeners on desktop and pre-registers non-passive touchmove on mobile before pointerdown', () => {
    const docListeners = new Map();
    const mqListeners = new Set();
    let mobileMatches = false;
    const addListener = (type, fn, opts) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push({ fn, opts });
    };
    const removeListener = (type, fn) => {
      const list = docListeners.get(type) ?? [];
      const idx = list.findIndex((e) => e.fn === fn);
      if (idx >= 0) list.splice(idx, 1);
    };
    class FakeElement {
      constructor() { this.parentElement = null; }
      closest() { return null; }
      matches() { return false; }
      hasAttribute() { return false; }
      getAttribute() { return null; }
      getBoundingClientRect() { return { left: 0, right: 390, top: 0, bottom: 844, width: 390, height: 844 }; }
    }
    const frame = new FakeElement();
    const target = new FakeElement();
    target.parentElement = frame;
    const doc = {
      hidden: false,
      activeElement: null,
      documentElement: new FakeElement(),
      body: new FakeElement(),
      addEventListener: addListener,
      removeEventListener: removeListener,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const win = {
      document: doc,
      innerWidth: 390,
      matchMedia: () => ({
        get matches() { return mobileMatches; },
        addEventListener(type, fn) { if (type === 'change') mqListeners.add(fn); },
        removeEventListener(type, fn) { if (type === 'change') mqListeners.delete(fn); },
      }),
      getComputedStyle: () => ({ direction: 'ltr', touchAction: 'pan-y' }),
      getSelection: () => ({ isCollapsed: true, rangeCount: 0 }),
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
    };
    const sb = {
      window: win,
      document: doc,
      Element: FakeElement,
      HTMLElement: FakeElement,
      performance: { now: () => 1000 },
      getComputedStyle: win.getComputedStyle,
      getSelection: win.getSelection,
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      MOBILE_QUERY: '(max-width: 1023px) and (pointer: coarse)',
      getFrame: () => frame,
      getDrawer: () => null,
      foreignModalOpen: () => false,
      openDrawerAfterKeyboard: (fn) => fn(),
      drawerOpening() {},
    };
    const stop = vm.runInNewContext(
      readSrc('effects-gestures.js') + '\ninstallSidebarSwipe({}, () => {})',
      sb,
    );

    assert.equal((docListeners.get('touchmove') ?? []).length, 0, 'desktop must register zero touchmove listeners');
    assert.equal((docListeners.get('pointerdown') ?? []).length, 0, 'desktop must register zero pointerdown listeners');

    mobileMatches = true;
    for (const fn of [...mqListeners]) fn();
    assert.equal((docListeners.get('touchmove') ?? []).length, 1, 'mobile must pre-register touchmove before pointerdown so Blink/WebKit compositor sees it at touchstart');
    assert.equal(docListeners.get('touchmove')[0].opts.capture, true);
    assert.equal(docListeners.get('touchmove')[0].opts.passive, false);

    const onPointerDown = docListeners.get('pointerdown')[0].fn;
    const onPointerMove = docListeners.get('pointermove')[0].fn;
    const onPointerCancel = docListeners.get('pointercancel')[0].fn;
    const onTouchMove = docListeners.get('touchmove')[0].fn;
    onPointerDown({ pointerType: 'touch', pointerId: 7, clientX: 20, clientY: 200, timeStamp: 100, target });
    onPointerMove({ pointerType: 'touch', pointerId: 7, clientX: 50, clientY: 202, timeStamp: 116, target });
    let prevented = false;
    onTouchMove({ touches: [{ clientX: 50, clientY: 202 }], cancelable: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, true, 'locked horizontal swipe must preventDefault on touchmove');

    onPointerCancel({ pointerId: 7 });
    assert.equal((docListeners.get('touchmove') ?? []).length, 1, 'mobile touchmove stays armed for the next touchstart');

    mobileMatches = false;
    for (const fn of [...mqListeners]) fn();
    assert.equal((docListeners.get('touchmove') ?? []).length, 0, 'leaving MOBILE_QUERY must remove touchmove');

    stop();
    assert.equal((docListeners.get('touchmove') ?? []).length, 0);
  });

  it('installSessionMenuDelete skips [data-chat-flow] mutations without traversing to [role=menu]', () => {
    let moCb = null;
    let rafCount = 0;
    let menuChecks = 0;
    class FakeEl {
      constructor(inChat) { this.inChat = inChat; }
      closest(sel) {
        if (sel === '[data-chat-flow]') return this.inChat ? this : null;
        if (sel === '[role="menu"]') { menuChecks++; return null; }
        return null;
      }
      matches(sel) {
        if (sel === '[role="menu"]') { menuChecks++; return false; }
        return false;
      }
    }
    const doc = {
      body: new FakeEl(false),
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll: () => [],
    };
    const win = {
      document: doc,
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    };
    const sb = {
      window: win,
      document: doc,
      HTMLElement: FakeEl,
      MutationObserver: class { constructor(cb) { moCb = cb; } observe() {} disconnect() {} },
      requestAnimationFrame: () => { rafCount++; return rafCount; },
      cancelAnimationFrame() {},
      TOUCH_QUERY: '(pointer: coarse)',
      MOBILE_EN_LOCALE: {},
      installMobileEffect: (_ctx, _label, fn) => fn({ matches: true }),
    };
    const stop = vm.runInNewContext(readSrc('effects-compat.js') + '\ninstallSessionMenuDelete({ locale: { bind: () => (k) => k } })', sb);
    assert.equal(typeof moCb, 'function');

    const chatNode = new FakeEl(true);
    moCb([
      { type: 'childList', target: chatNode },
      { type: 'childList', target: chatNode },
    ]);
    assert.equal(menuChecks, 0, 'chat-flow mutations must be discarded before checking [role=menu]');
    assert.equal(rafCount, 0, 'chat-flow mutations must not schedule menu injection');

    moCb([{ type: 'childList', target: doc.body }]);
    assert.equal(rafCount, 1);
    stop();
  });

  it('installComposerClearance re-measures post-publish geometry when VISIBLE_BAND_EVENT fires', () => {
    const docListeners = new Map();
    let vvHeight = 130;
    let seatBottom = 130;
    let tightAttr = false;
    const header = { getBoundingClientRect: () => ({ top: 0, bottom: 70, width: 792, height: 70 }) };
    const seat = { getBoundingClientRect: () => ({ top: seatBottom - 90, bottom: seatBottom, width: 792, height: 90 }) };
    const frame = {
      isConnected: true,
      querySelector: (sel) => (sel.includes('composerSeat') ? seat : header),
      hasAttribute: (k) => k === 'data-mobile-nav-composer-tight' && tightAttr,
      getAttribute: (k) => (k === 'data-mobile-nav' ? 'frame' : null),
      setAttribute: (k) => { if (k === 'data-mobile-nav-composer-tight') tightAttr = true; },
      removeAttribute: (k) => { if (k === 'data-mobile-nav-composer-tight') tightAttr = false; },
    };
    const doc = {
      querySelector: (sel) => (sel === '[data-mobile-nav="frame"]' ? frame : null),
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    };
    const rafQueue = [];
    const win = {
      innerHeight: 500,
      innerWidth: 792,
      scrollY: 0,
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      visualViewport: { get height() { return vvHeight; }, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} },
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
      cancelAnimationFrame() {},
    };
    const sb = {
      window: win,
      document: doc,
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
    };
    const code = readSrc('core.js') + '\n' + readSrc('platform.js') + '\n' + readSrc('effects-composer.js') + '\n({ coord: createViewportCoordinator(), installComposerClearance })';
    const { coord, installComposerClearance: install } = vm.runInNewContext(code, sb);
    const stop = install({ effect: (fn) => fn() }, coord);

    // Initial measure sees occluded seat (header 70 + seat 90 > band 130) -> tight = true.
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(tightAttr, true);

    // Visible band publishes and opens up so seat now fits (70 + 90 <= 320).
    vvHeight = 320;
    seatBottom = 320;
    const bandListeners = docListeners.get('dsh-mobile-visible-band');
    assert.ok(bandListeners && bandListeners.size === 1, 'must subscribe to VISIBLE_BAND_EVENT');
    for (const fn of [...bandListeners]) fn();
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(tightAttr, false, 'VISIBLE_BAND_EVENT must trigger post-publish clearance re-measure');

    stop();
    assert.equal(docListeners.get('dsh-mobile-visible-band')?.size ?? 0, 0, 'dispose must unsubscribe VISIBLE_BAND_EVENT');
  });

  it('createStatsLineTask re-measures on VISIBLE_BAND_EVENT and does not poison relayoutKey on read failure', () => {
    const docListeners = new Map();
    let failOnce = false;
    let ringConnected = true;
    let overlayLeft = '';
    const reserve = {
      isConnected: true,
      getAttribute: (k) => (k === 'data-mobile-nav' ? 'stats-ring-reserve' : null),
      getBoundingClientRect: () => ({ left: 200, top: 780, width: 16, height: 16 }),
    };
    const container = {
      clientLeft: 0,
      clientTop: 0,
      getAttribute: () => null,
      setAttribute() {},
      style: {},
      getBoundingClientRect: () => ({ left: 10, top: 700, width: 370, height: 100 }),
    };
    const trailingRow = {
      lastElementChild: reserve,
      querySelector: (sel) => (sel.includes('stats-ring-reserve') ? reserve : null),
      insertBefore() {},
    };
    const stack = {
      textContent: '',
      querySelector: (sel) => (sel.includes('_trailing') ? trailingRow : null),
    };
    const ring = {
      get isConnected() { return ringConnected; },
      parentElement: container,
      offsetParent: container,
      style: { get left() { return overlayLeft; }, set left(v) { overlayLeft = v; }, top: '' },
      getAttribute: (k) => (k === 'data-mobile-nav' ? 'stats-ring' : null),
      setAttribute() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 16, height: 16 }),
    };
    const anchor = {
      isConnected: true,
      getAttribute: (k) => (k === 'data-mobile-nav' ? 'stats' : null),
      removeAttribute() {},
      closest: (sel) => {
        if (sel === '[data-seat-root]') return null;
        if (sel === '[data-phase]') return {};
        if (sel.includes('_composerStack')) return stack;
        return null;
      },
      querySelector: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 780, width: 300, height: 28 }),
    };
    const doc = {
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
      querySelector: (sel) => {
        if (sel === '[data-mobile-nav="stats"]') return anchor;
        if (sel === '[data-mobile-nav="stats-ring-reserve"]') return reserve;
        return null;
      },
      querySelectorAll: () => [],
    };
    const rafQueue = [];
    const win = {
      innerHeight: 844,
      innerWidth: 390,
      scrollY: 0,
      visualViewport: { height: 844, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} },
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
      cancelAnimationFrame() {},
      getComputedStyle: () => ({ position: 'relative' }),
    };
    let registeredParticipant = null;
    const coord = {
      register(p) { registeredParticipant = p; return () => { registeredParticipant = null; }; },
      schedule(p) { rafQueue.push(() => { try { const plan = p.read(); p.write(plan); } catch {} }); },
    };
    const sb = {
      window: win,
      document: doc,
      getComputedStyle: win.getComputedStyle,
      requestAnimationFrame: win.requestAnimationFrame,
      cancelAnimationFrame: win.cancelAnimationFrame,
      VISIBLE_BAND_EVENT: 'dsh-mobile-visible-band',
      locateRing: () => {
        if (failOnce) { failOnce = false; throw new Error('transient DOM failure'); }
        return { dock: container, ring };
      },
    };
    const code = readSrc('effects-compat.js') + '\ncreateStatsLineTask';
    const createTask = vm.runInNewContext(code, sb);
    const task = createTask(coord);
    // Run ensure() once to register coordinator + VISIBLE_BAND_EVENT.
    task.ensure();
    assert.ok(registeredParticipant !== null);
    const bandListeners = docListeners.get('dsh-mobile-visible-band');
    assert.ok(bandListeners && bandListeners.size === 1, 'stats-line must subscribe to VISIBLE_BAND_EVENT');

    // Simulate React replacing the ring and throwing transiently during readRelayout.
    overlayLeft = '';
    ringConnected = false;
    failOnce = true;
    for (const fn of [...bandListeners]) fn();
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(overlayLeft, '');

    // Trigger 2: same box key retries cleanly and writes overlay coordinates.
    ringConnected = true;
    for (const fn of [...bandListeners]) fn();
    while (rafQueue.length) rafQueue.shift()();
    assert.notEqual(overlayLeft, '', 'subsequent relayout with same key must succeed after transient read error');

    task.dispose();
    assert.equal(docListeners.get('dsh-mobile-visible-band')?.size ?? 0, 0);
  });
});
