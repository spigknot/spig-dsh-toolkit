// A4/A6 (T4) — rearable mobile effects: viewport/pointer flips must return
// every installer to its baseline (listeners, prototype focus descriptor),
// and the header utility/actions area must stay generically reachable.
// Everything runs in a vm fake DOM: controllable matchMedia flips simulate
// 390px coarse <-> 1200px fine transitions without a real device or browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';

const ROOT = process.cwd();
const src = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// ---------------------------------------------------------------------------
// Fake DOM with listener accounting and flippable media queries.
// ---------------------------------------------------------------------------

function createFakeEnv({ matches = true } = {}) {
  class FakeElement {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.style = {};
      this.dataset = {};
      this.textContent = '';
      this.parentElement = null;
      this.isConnected = true;
      this.removed = false;
      this.disabled = false;
      this.hidden = false;
      this._attrs = new Map();
      this._qs = new Map();
      this._qsa = new Map();
      this._ls = new Map();
    }
    matches() { return false; }
    closest() { return null; }
    contains() { return false; }
    getAttribute(name) { return this._attrs.get(name) ?? null; }
    setAttribute(name, value) { this._attrs.set(name, String(value)); }
    hasAttribute(name) { return this._attrs.has(name); }
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    remove() {
      this.removed = true;
      if (this.parentElement) {
        const index = this.parentElement.children.indexOf(this);
        if (index >= 0) this.parentElement.children.splice(index, 1);
        this.parentElement = null;
      }
    }
    addEventListener(type, fn) {
      if (!this._ls.has(type)) this._ls.set(type, []);
      this._ls.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const handlers = this._ls.get(type);
      if (!handlers) return;
      const index = handlers.indexOf(fn);
      if (index >= 0) handlers.splice(index, 1);
    }
    click() {
      const event = { target: this, preventDefault() {}, stopPropagation() {} };
      for (const fn of [...(this._ls.get('click') ?? [])]) fn(event);
    }
    querySelector(selector) { return this._qs.get(selector) ?? null; }
    querySelectorAll(selector) { return this._qsa.get(selector) ?? []; }
    cloneNode() {
      const copy = new FakeElement(this.tagName);
      copy._qs = new Map(this._qs);
      copy.textContent = this.textContent;
      return copy;
    }
    blur() {}
  }
  class HTMLElement extends FakeElement {}
  class HTMLInputElement extends HTMLElement {
    constructor() { super('input'); this.type = 'text'; }
  }
  class HTMLTextAreaElement extends HTMLElement {
    constructor() { super('textarea'); }
  }

  const focusCalls = [];
  const originalFocus = function focus(options) { focusCalls.push({ self: this, options }); };
  // Realistic shape: only HTMLElement.prototype owns `focus`; input and
  // textarea inherit it (see effects-composer focus-gesture-guard notes).
  HTMLElement.prototype.focus = originalFocus;

  const docListeners = new Map();
  const docCount = (type) => docListeners.get(type)?.size ?? 0;
  const docTotal = () => [...docListeners.values()].reduce((n, s) => n + s.size, 0);

  const documentFake = {
    activeElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => new FakeElement(tag),
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    head: new FakeElement('head'),
  };
  documentFake.documentElement.style = { getPropertyValue: () => '', setProperty() {}, removeProperty() {} };

  const mediaQueries = [];
  let currentMatches = matches;
  class FakeMediaQueryList {
    constructor(query) {
      this.media = query;
      this.matches = currentMatches;
      this.listeners = new Set();
      mediaQueries.push(this);
    }
    addEventListener(_type, fn) { this.listeners.add(fn); }
    removeEventListener(_type, fn) { this.listeners.delete(fn); }
    addListener(fn) { this.listeners.add(fn); }
    removeListener(fn) { this.listeners.delete(fn); }
  }
  const mqListenerTotal = () => mediaQueries.reduce((n, mq) => n + mq.listeners.size, 0);
  // Simulate a viewport and/or pointer flip: every registered query
  // re-evaluates and fires `change`, exactly like a real resize/rotate.
  const flip = (next) => {
    currentMatches = next;
    for (const mq of mediaQueries) {
      mq.matches = next;
      for (const fn of [...mq.listeners]) fn({ matches: next, media: mq.media });
    }
  };

  class FakeEvent { constructor(type) { this.type = type; } }
  const sandbox = {
    console,
    setTimeout, clearTimeout, Promise, Map, Set, WeakMap, WeakSet, URL, URLSearchParams,
    performance,
    Element: FakeElement,
    HTMLElement, HTMLInputElement, HTMLTextAreaElement,
    document: documentFake,
    navigator: { userAgent: 'mobile-rearm-test', maxTouchPoints: 5 },
    location: { href: 'http://127.0.0.1/', search: '', hash: '' },
    innerWidth: 390, innerHeight: 844, visualViewport: null,
    matchMedia: (query) => new FakeMediaQueryList(query),
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    getComputedStyle: () => ({ backgroundColor: '', strokeDasharray: '' }),
    CSS: { supports: () => false },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    CustomEvent: FakeEvent,
    Event: FakeEvent,
    InputEvent: class extends FakeEvent {},
    KeyboardEvent: class { constructor(type) { this.type = type; } },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  function load(...files) {
    vm.createContext(sandbox);
    for (const file of files) vm.runInContext(src(file), sandbox, { filename: file });
    return sandbox;
  }

  // Host-like ctx.effect stack: cleanups run LIFO on dispose (mirrors the
  // fake ctx in mobile-client-lifecycle.test.mjs).
  function makeCtx() {
    const cleanups = [];
    return {
      effect(fn) {
        const off = fn();
        if (typeof off === 'function') cleanups.push(off);
        return off;
      },
      inject() {},
      get: () => undefined,
      locale: { register: () => () => {}, bind: () => (k) => k },
      dispose() { while (cleanups.length) cleanups.pop()(); },
      get depth() { return cleanups.length; },
    };
  }

  const fireDocument = (type, event) => {
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
  };

  return {
    sandbox, load, makeCtx, flip, fireDocument,
    FakeElement,
    HTMLElement, HTMLInputElement, HTMLTextAreaElement,
    originalFocus, focusCalls,
    docCount, docTotal, mqListenerTotal,
    hasOwnFocus: (proto) => Object.prototype.hasOwnProperty.call(proto, 'focus'),
  };
}

for (const locked of ['userAgent', 'appVersion']) it(`preview restores navigator after a locked ${locked}`, () => {
  const env = createFakeEnv();
  const box = env.load('src/client/mobile/effects-compat.js');
  box.installMobileEffect = (ctx, _, install) => ctx.effect(install);
  box.getFrame = () => null;
  const nav = box.navigator;
  Object.defineProperty(nav, locked, { value: 'native', configurable: false });
  const before = Object.getOwnPropertyDescriptors(nav);
  const ctx = env.makeCtx();
  const stop = box.installAionuiCompat(ctx);
  const target = { closest: selector => selector.includes('_treeRow') ? { querySelector: () => null } : null };
  try {
    assert.doesNotThrow(() => env.fireDocument('click', { target }));
    assert.deepEqual(Object.getOwnPropertyDescriptors(nav), before);
  } finally { stop(); ctx.dispose(); }
  assert.equal(env.docTotal(), 0);
});

for (const mobileFirst of [true, false]) it(`General Configs gear survives Mobile rearm and independent disposal (mobileFirst=${mobileFirst})`, () => {
  const env = createFakeEnv({ matches: false });
  const parts = ['locales', 'styles-base', 'styles-layout', 'styles-compat', 'styles-misc', 'platform', 'core', 'components', 'effects-shell', 'effects-gestures', 'effects-composer', 'effects-compat'];
  const sb = env.load(...parts.map(part => `src/client/mobile/${part}.js`), 'src/client/mobile-client.js', 'src/client/general-configs/settings-gear.js', 'src/client/general-configs/todo-reminder.js', 'src/client/general-configs-client.js');
  sb.getSelection = () => null;
  sb.scrollTo = sb.scrollBy = () => {};
  const gear = env.makeCtx(), mobile = env.makeCtx();
  const slots = new Set();
  let locale, clicks = 0;
  gear.locale = {
    register(_, table) { locale = table; return () => { locale = undefined; }; },
    bind: () => key => locale['pt-BR'][key],
  };
  gear.slots = {
    inject(name, install) { if (name === 'settings.launcher') gear.effect(install); },
    register(spec, render) { slots.add(render); assert.equal(spec.priority, -100); return () => slots.delete(render); },
  };
  gear.plugin = feature => { feature.apply(gear); return { dispose() {} }; };
  const general = sb.createGeneralConfigsClient(() => ({ createElement: (tag, props, ...children) => ({ tag, props, children }) }));
  const mountMobile = () => sb.createMobileClient(() => null).apply(mobile);
  const check = wide => {
    assert.equal(slots.size, 1);
    const tree = [...slots][0]({ wide, t: gear.locale.bind(), openSettings: () => clicks++ });
    assert.equal(tree.props.style.justifyContent, wide ? 'space-between' : 'center');
    const button = tree.children.find(child => child.tag === 'button');
    assert.equal(button.props['aria-label'], 'Configurações');
    button.props.onClick();
  };
  try {
    if (mobileFirst) mountMobile();
    general.apply(gear);
    if (!mobileFirst) mountMobile();
    check(true);
    env.flip(true);
    check(false);
    env.flip(false);
    check(true);
    if (mobileFirst) { mobile.dispose(); check(true); }
    gear.dispose();
    assert.equal(slots.size, 0);
    assert.equal(locale, undefined);
    assert.equal(clicks, mobileFirst ? 4 : 3);
  } finally { mobile.dispose(); gear.dispose(); }
  assert.equal(env.mqListenerTotal(), 0);
  assert.equal(env.docTotal(), 0);
});

it('Mobile apply owns one header observer and releases its geometry on dispose', () => {
  const env = createFakeEnv();
  const parts = ['locales', 'styles-base', 'styles-layout', 'styles-compat', 'styles-misc', 'platform', 'core', 'components', 'effects-shell', 'effects-gestures', 'effects-composer', 'effects-compat'];
  const sb = env.load(...parts.map(part => `src/client/mobile/${part}.js`), 'src/client/mobile-client.js');
  const frame = new env.HTMLElement('div'), header = new env.HTMLElement('header');
  sb.getSelection = () => null;
  sb.scrollTo = sb.scrollBy = () => {};
  frame.removeAttribute = key => frame.attributes?.delete?.(key);
  const frameStyle = new Map();
  frame.style = {
    getPropertyValue: key => frameStyle.get(key) ?? '', setProperty: (key, value) => frameStyle.set(key, value), removeProperty: key => frameStyle.delete(key),
  };
  frame.getBoundingClientRect = () => ({ top: 4 });
  header.getBoundingClientRect = () => ({ bottom: 60 });
  header.offsetHeight = 56;
  const values = new Map(), observers = new Set();
  const viewport = { content: 'width=device-width' }, viewportOwners = new Set();
  sb.MutationObserver = class {
    observe(el) { if (el === viewport) viewportOwners.add(this); }
    disconnect() { viewportOwners.delete(this); }
  };
  sb.document.documentElement.style = {
    getPropertyValue: key => values.get(key) ?? '', setProperty: (key, value) => values.set(key, value), removeProperty: key => values.delete(key),
  };
  sb.document.querySelector = sel => ({
    'meta[name="viewport"]': viewport,
    '[data-shell-overlay]': { parentElement: frame },
    '[data-mobile-nav="frame"]': frame,
    '[data-mobile-nav="frame"] [data-phase] header:has([class*="_headerLeading"])': header,
  })[sel] ?? null;
  sb.ResizeObserver = class {
    observe(el) { if (el === header) observers.add(this); }
    disconnect() { observers.delete(this); }
  };
  const mobile = sb.createMobileClient(() => null);
  for (let cycle = 0; cycle < 2; cycle++) {
    const ctx = env.makeCtx();
    try {
      mobile.apply(ctx);
      assert.equal(observers.size, 1, 'exactly one header observer');
      assert.equal(values.get('--mobile-nav-header-h'), '56px');
      assert.equal(viewportOwners.size, 1, 'exactly one viewport owner');
      assert.notEqual(viewport.content, 'width=device-width');
    } finally { ctx.dispose(); }
    assert.equal(viewportOwners.size, 0);
    assert.equal(viewport.content, 'width=device-width');
    assert.equal(observers.size, 0);
    assert.equal(values.has('--mobile-nav-header-h'), false);
  }
});

it('Mobile returns each replaced viewport to its own host value', () => {
  const sb = createFakeEnv().load('src/client/mobile/effects-shell.js');
  const observers = new Map();
  sb.MutationObserver = class {
    constructor(fn) { this.fn = fn; }
    observe(target) { this.target = target; observers.set(target, this.fn); }
    disconnect() { observers.delete(this.target); }
  };
  const first = { content: 'width=device-width' };
  const next = { content: 'initial-scale=1.2' };
  let current = first;
  sb.document.querySelector = sel => sel === 'meta[name="viewport"]' ? current : null;
  const stop = sb.preserveViewportMeta();
  const mobile = first.content;
  assert.notEqual(mobile, 'width=device-width');
  current = next;
  observers.get(sb.document.head)();
  assert.equal(next.content, mobile);
  assert.equal(observers.has(first), false);
  stop();
  assert.equal(next.content, 'initial-scale=1.2');
  assert.equal(first.content, 'width=device-width');
  assert.equal(observers.size, 0);
});

it('Mobile restores the latest host rewrite and respects a pending rewrite on dispose', () => {
  const sb = createFakeEnv().load('src/client/mobile/effects-shell.js');
  const viewport = { content: 'width=device-width' };
  sb.document.querySelector = () => viewport;
  let changed;
  sb.MutationObserver = class {
    constructor(fn) { this.fn = fn; }
    observe(el) { if (el === viewport) changed = this.fn; }
    disconnect() {}
  };
  const stop = sb.preserveViewportMeta();
  const mobile = viewport.content;
  viewport.content = 'initial-scale=1.5';
  changed();
  changed(); // own mutation must not overwrite the host snapshot
  assert.equal(viewport.content, mobile);
  stop();
  assert.equal(viewport.content, 'initial-scale=1.5');
  const release = sb.preserveViewportMeta();
  viewport.content = 'initial-scale=2';
  release();
  assert.equal(viewport.content, 'initial-scale=2');
});

const COMPOSER_STACK = [
  'src/client/mobile/locales.js',
  'src/client/mobile/platform.js',
  'src/client/mobile/core.js',
  'src/client/mobile/effects-composer.js',
];

// ---------------------------------------------------------------------------
// D1: the shared disposed latch must reset on every re-arm. One flip away
// cleans the first arm; flipping back installs a fresh arm whose cleanup
// must work again (otherwise listeners leak past the second flip/dispose).
// ---------------------------------------------------------------------------

describe('mobile rearm — listener baseline after viewport/pointer flips', () => {
  it('composer paste guard: 3 flip cycles return to zero listeners, dispose stays clean', () => {
    const env = createFakeEnv({ matches: true });
    const sb = env.load(...COMPOSER_STACK);
    const ctx = env.makeCtx();
    const baseline = env.docTotal();
    ctx.effect(() => sb.installComposerPasteGuard(ctx));
    assert.equal(env.docCount('beforeinput'), baseline + 1, 'armed on mobile');
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      env.flip(false); // -> desktop / fine pointer: effect disarms
      assert.equal(env.docCount('beforeinput'), baseline, `cycle ${cycle}: disarmed cleanly`);
      env.flip(true); // -> mobile / coarse pointer: effect re-arms
      assert.equal(env.docCount('beforeinput'), baseline + 1, `cycle ${cycle}: re-armed`);
    }
    env.flip(false);
    assert.equal(env.docCount('beforeinput'), baseline, 'last disarm leaves no residue');
    ctx.dispose();
    assert.equal(env.docTotal(), baseline, 'dispose after flips leaves no residue');
    assert.equal(env.mqListenerTotal(), 0, 'media-query listeners removed on dispose');
  });

  it('composer enter-newline guard: listeners return to baseline across flips', () => {
    const env = createFakeEnv({ matches: true });
    const sb = env.load(...COMPOSER_STACK);
    const ctx = env.makeCtx();
    ctx.effect(() => sb.installComposerEnterNewline(ctx));
    const armed = env.docTotal();
    assert.ok(armed >= 3, 'focusin/keydown/beforeinput hooks installed');
    env.flip(false);
    assert.equal(env.docTotal(), 0, 'first disarm removes all hooks');
    env.flip(true);
    assert.equal(env.docTotal(), armed, 're-arm reinstalls hooks');
    env.flip(false);
    assert.equal(env.docTotal(), 0, 'second disarm removes hooks again (no latch residue)');
    ctx.dispose();
    assert.equal(env.docTotal(), 0);
  });

  it('installMobileEffect: a throwing arm cleanup must not strand the re-arm', () => {
    const env = createFakeEnv({ matches: true });
    const sb = env.load('src/client/mobile/platform.js');
    const ctx = env.makeCtx();
    let installs = 0;
    let cleanups = 0;
    ctx.effect(() => sb.installMobileEffect(ctx, 'test: throwing cleanup', () => {
      installs += 1;
      return () => { cleanups += 1; throw new Error('cleanup boom'); };
    }));
    assert.equal(installs, 1);
    env.flip(false);
    assert.equal(cleanups, 1);
    env.flip(true);
    assert.equal(installs, 2, 're-arm still installs after cleanup threw');
    ctx.dispose();
    assert.equal(env.mqListenerTotal(), 0, 'dispose still removes the query listener');
  });
});

// ---------------------------------------------------------------------------
// D2: focus patching. The gesture guard (HTMLElement/Input/Textarea layers)
// and the shared shadowFocus rules (HTMLInputElement) may arm and disarm in
// any order across flips; the original descriptor identity must come back.
// ---------------------------------------------------------------------------

describe('mobile rearm — focus descriptor restoration', () => {
  it('gesture guard + shortcut shadow return the exact original focus after flip cycles and dispose', () => {
    const env = createFakeEnv({ matches: true });
    const sb = env.load(...COMPOSER_STACK);
    const ctx = env.makeCtx();
    // Registration order mirrors mobile-client.js (shortcut guard, then the
    // focus gesture guard); viewport flips fire change listeners in that
    // same registration order, which is the hostile order for layering.
    ctx.effect(() => sb.installShortcutModalKeyboardGuard(ctx));
    ctx.effect(() => sb.installFocusGestureGuard(ctx));

    // While armed, a programmatic focus() on a text input is swallowed.
    const input = new env.HTMLInputElement();
    input.focus();
    assert.equal(env.focusCalls.length, 0, 'armed gesture guard swallows programmatic focus');

    const assertRestored = (when) => {
      assert.equal(env.HTMLElement.prototype.focus, env.originalFocus, `${when}: HTMLElement focus identity`);
      assert.equal(env.HTMLInputElement.prototype.focus, env.originalFocus, `${when}: input focus identity`);
      assert.equal(env.HTMLTextAreaElement.prototype.focus, env.originalFocus, `${when}: textarea focus identity`);
      assert.equal(env.hasOwnFocus(env.HTMLInputElement.prototype), false, `${when}: no own focus left on input prototype`);
      assert.equal(env.hasOwnFocus(env.HTMLTextAreaElement.prototype), false, `${when}: no own focus left on textarea prototype`);
      assert.equal(env.hasOwnFocus(env.HTMLElement.prototype), true, `${when}: HTMLElement keeps its original own focus`);
      assert.equal(
        Object.getOwnPropertyDescriptor(env.HTMLElement.prototype, 'focus').value,
        env.originalFocus,
        `${when}: HTMLElement focus descriptor value is the original`,
      );
    };

    env.flip(false); // -> desktop: both guards disarm
    assertRestored('after first flip to desktop');
    assert.equal(env.docTotal(), 0, 'gesture listeners removed on disarm');

    env.flip(true); // -> mobile again: both re-arm
    const input2 = new env.HTMLInputElement();
    input2.focus();
    assert.equal(env.focusCalls.length, 0, 're-armed gesture guard still swallows programmatic focus');

    env.flip(false); // -> desktop: second disarm must also restore exactly
    assertRestored('after second flip to desktop');

    ctx.dispose();
    assertRestored('after dispose');
    assert.equal(env.docTotal(), 0, 'no listeners after dispose');
    assert.equal(env.mqListenerTotal(), 0, 'no query listeners after dispose');

    const input3 = new env.HTMLInputElement();
    input3.focus();
    assert.equal(env.focusCalls.length, 1, 'native focus works again after full teardown');
  });

  it('focus gesture guard allows readonly/disabled textarea and input so HTTP clipboard fallback keeps focus', () => {
    const env = createFakeEnv({ matches: true });
    const sb = env.load(...COMPOSER_STACK);
    const ctx = env.makeCtx();
    ctx.effect(() => sb.installFocusGestureGuard(ctx));

    try {
      // User taps a message Copy button (not a text entry).
      const copyBtn = new env.HTMLElement('button');
      env.fireDocument('pointerdown', { target: copyBtn });

      // Editable textarea without a tap on it is still blocked and blurred on focusin.
      const editableTa = new env.HTMLTextAreaElement();
      let editableBlurred = 0;
      editableTa.blur = () => { editableBlurred += 1; };
      editableTa.focus();
      assert.equal(env.focusCalls.length, 0, 'editable textarea programmatic focus stays blocked');
      env.fireDocument('focusin', { target: editableTa });
      assert.equal(editableBlurred, 1, 'editable textarea focusin still blurs');

      // DSH useClipboardCopy HTTP fallback creates `<textarea readonly>`, calls select() -> focusin + execCommand("copy").
      const copyTa = new env.HTMLTextAreaElement();
      copyTa.setAttribute('readonly', '');
      let copyBlurred = 0;
      copyTa.blur = () => { copyBlurred += 1; };
      copyTa.focus();
      assert.equal(env.focusCalls.length, 1, 'readonly textarea focus is allowed');
      env.fireDocument('focusin', { target: copyTa });
      assert.equal(copyBlurred, 0, 'readonly textarea is not blurred on focusin');

      // Same for readonly/disabled property flags and readonly inputs.
      const propReadOnlyTa = new env.HTMLTextAreaElement();
      propReadOnlyTa.readOnly = true;
      propReadOnlyTa.focus();
      assert.equal(env.focusCalls.length, 2, 'readOnly property textarea focus is allowed');

      const disabledTa = new env.HTMLTextAreaElement();
      disabledTa.setAttribute('disabled', '');
      disabledTa.focus();
      assert.equal(env.focusCalls.length, 3, 'disabled textarea focus is allowed');

      const readOnlyInput = new env.HTMLInputElement();
      readOnlyInput.setAttribute('readonly', '');
      let inputBlurred = 0;
      readOnlyInput.blur = () => { inputBlurred += 1; };
      readOnlyInput.focus();
      assert.equal(env.focusCalls.length, 4, 'readonly input focus is allowed');
      env.fireDocument('focusin', { target: readOnlyInput });
      assert.equal(inputBlurred, 0, 'readonly input is not blurred on focusin');
    } finally {
      ctx.dispose();
    }
  });

  it('shadowFocus alone: out-of-order rule disposal restores the exact original descriptor once', () => {
    const env = createFakeEnv();
    const sb = env.load('src/client/mobile/core.js');
    const calls = [];
    void calls;
    const releaseA = sb.shadowFocus(() => false);
    const releaseB = sb.shadowFocus(() => false);
    const wrapped = env.HTMLInputElement.prototype.focus;
    assert.notEqual(wrapped, env.originalFocus, 'wrapper installed');
    assert.equal(env.hasOwnFocus(env.HTMLInputElement.prototype), true);
    releaseA(); // first-installed rule goes away first
    assert.equal(env.HTMLInputElement.prototype.focus, wrapped, 'remaining rule keeps the shared wrapper');
    releaseB();
    assert.equal(env.HTMLInputElement.prototype.focus, env.originalFocus, 'last removal restores original identity');
    assert.equal(env.hasOwnFocus(env.HTMLInputElement.prototype), false, 'own wrapper deleted (focus was inherited)');
    releaseB(); // idempotent
    assert.equal(env.HTMLInputElement.prototype.focus, env.originalFocus);
  });
});

// ---------------------------------------------------------------------------
// D2b: generation closure for async continuations. An async operation that
// started under one arm (e.g. the session-menu delete fetch) must not act
// after that arm was disarmed — a re-armed newer generation owns the dialog,
// the drawer and the session list by then.
// ---------------------------------------------------------------------------

describe('mobile rearm — async delete continuation stays in its generation', () => {
  it('a delete started before a TOUCH_QUERY flip does not refresh/toggle after re-arm', async () => {
    const env = createFakeEnv({ matches: true });
    const { FakeElement } = env;
    const doc = env.sandbox.document;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Frame (drawer open: no data-sidebar-collapsed attribute).
    const frame = new FakeElement('div');
    frame.setAttribute('data-mobile-nav', 'frame');
    doc.querySelector = (sel) => (sel === '[data-mobile-nav="frame"]' ? frame : null);

    // Host session menu with rename/fork/archive items.
    const labelledItem = (text) => {
      const btn = new FakeElement('button');
      btn.setAttribute('role', 'menuitem');
      const label = new FakeElement('span');
      label.textContent = text;
      btn._qs.set('[class*="_itemLabel"]', label);
      btn.children = [label];
      label.parentElement = btn;
      return btn;
    };
    const renameItem = labelledItem('Rename');
    const wrap = new FakeElement('div');
    renameItem.parentElement = wrap;
    let cloneButton = null;
    wrap.cloneNode = () => {
      const cloneWrap = new FakeElement('div');
      const btn = new FakeElement('button');
      btn.setAttribute('role', 'menuitem');
      const icon = new FakeElement('span');
      const label = new FakeElement('span');
      btn._qs.set('[class*="_itemIcon"]', icon);
      btn._qs.set('[class*="_itemLabel"]', label);
      cloneWrap._qs.set('[role="menuitem"]', btn);
      cloneButton = btn;
      return cloneWrap;
    };
    const viewport = new FakeElement('div');
    const menu = new FakeElement('div');
    menu.setAttribute('role', 'menu');
    menu._qsa.set('[role="menuitem"]', [renameItem, labelledItem('Fork'), labelledItem('Archive')]);
    menu._qs.set('[role="menuitem"]', renameItem);
    menu._qs.set('[class*="_viewport"]', viewport);
    doc.querySelectorAll = (sel) => (sel === '[role="menu"]' ? [menu] : []);

    // Session row whose anchor click records the session identity.
    const menuBtn = new FakeElement('button');
    menuBtn.setAttribute('aria-label', 'Session actions for My session');
    let anchorClicks = 0;
    menuBtn.click = () => { anchorClicks += 1; };
    const row = new FakeElement('div');
    row.setAttribute('data-row-key', 'session:s1');
    row.closest = () => row;
    row._qsa.set('button', [menuBtn]);
    const titleEl = new FakeElement('span');
    titleEl.textContent = 'My session';
    row._qs.set('[class*="_title"]', titleEl);

    // Delete dialog buttons (dialogs are built via innerHTML in real DOM).
    const yesBtn = new FakeElement('button');
    const noBtn = new FakeElement('button');
    const errLine = new FakeElement('div');
    errLine.hidden = true;
    const originalCreate = doc.createElement;
    doc.createElement = (tag) => {
      const el = new FakeElement(tag);
      el._qs.set('[data-mobile-nav="delete-confirm-yes"]', yesBtn);
      el._qs.set('[data-mobile-nav="delete-confirm-no"]', noBtn);
      el._qs.set('[data-mobile-nav="delete-error"]', errLine);
      return el;
    };
    void originalCreate;

    let refreshCalls = 0;
    let toggleCalls = 0;
    let fetchCalls = 0;
    let resolveFetch;
    env.sandbox.fetch = () => {
      fetchCalls += 1;
      return new Promise((resolve) => { resolveFetch = resolve; });
    };

    const sb = env.load(
      'src/client/mobile/locales.js',
      'src/client/mobile/platform.js',
      'src/client/mobile/core.js',
      'src/client/mobile/effects-shell.js',
      'src/client/mobile/effects-compat.js',
    );
    const ctx = env.makeCtx();
    ctx.locale.bind = () => (key) => ({
      rename: 'Rename', 'menu.fork': 'Fork', 'menu.archiveSession': 'Archive', 'session.new': 'New session',
    })[key] ?? key;
    const snapshot = () => ({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } });
    ctx.sessions = { list: { getSnapshot: snapshot }, refresh: async () => { refreshCalls += 1; } };
    ctx.layout = { toggleSidebar: () => { toggleCalls += 1; } };
    ctx.get = (name) => ({ sessions: ctx.sessions, layout: ctx.layout, locale: ctx.locale }[name]);

    ctx.effect(() => sb.installSessionMenuDelete(ctx));
    assert.ok(cloneButton, 'delete item injected into the fake host menu');

    // Record the anchor (row click), then tap the injected delete item.
    env.fireDocument('click', { target: row });
    await sleep(20); // rAF-scheduled injectAll
    cloneButton.click();
    assert.equal(anchorClicks, 1, 'host menu anchor toggled by the delete item');

    // Confirm the delete; fetch stays in flight.
    yesBtn.click();
    await sleep(10);
    assert.equal(fetchCalls, 1, 'delete request started under generation 1');

    // Pointer flip away (TOUCH_QUERY disarms + closes dialog), then back
    // (generation 2 arms with its own cleanups).
    env.flip(false);
    env.flip(true);

    // Generation 1's request now settles successfully.
    resolveFetch({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await sleep(40);

    assert.equal(refreshCalls, 0, 'stale generation must not refresh the session list');
    assert.equal(toggleCalls, 0, 'stale generation must not toggle the drawer owned by generation 2');
    ctx.dispose();
  });
});

// ---------------------------------------------------------------------------
// D2c (T5 §5.2): the delete confirmation must tell the truth about the
// physical trash, and partial outcomes must never look like clean success.
// The host contract is unchanged: logs move to .sessions-trash (physical,
// not restorable through the Archive interface), warnings[] rides along on
// partial success, and coded failures arrive as { error: { code, message } }.
// ---------------------------------------------------------------------------

function setupDeleteDialogHarness() {
  const env = createFakeEnv({ matches: true });
  const { FakeElement } = env;
  const doc = env.sandbox.document;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const counters = { fetch: 0, refresh: 0, toggle: 0, anchor: 0 };

  const frame = new FakeElement('div');
  frame.setAttribute('data-mobile-nav', 'frame');
  doc.querySelector = (sel) => (sel === '[data-mobile-nav="frame"]' ? frame : null);

  const labelledItem = (text) => {
    const btn = new FakeElement('button');
    btn.setAttribute('role', 'menuitem');
    const label = new FakeElement('span');
    label.textContent = text;
    btn._qs.set('[class*="_itemLabel"]', label);
    btn.children = [label];
    label.parentElement = btn;
    return btn;
  };
  const renameItem = labelledItem('Rename');
  const wrap = new FakeElement('div');
  renameItem.parentElement = wrap;
  let cloneButton = null;
  wrap.cloneNode = () => {
    const cloneWrap = new FakeElement('div');
    const btn = new FakeElement('button');
    btn.setAttribute('role', 'menuitem');
    const icon = new FakeElement('span');
    const label = new FakeElement('span');
    btn._qs.set('[class*="_itemIcon"]', icon);
    btn._qs.set('[class*="_itemLabel"]', label);
    cloneWrap._qs.set('[role="menuitem"]', btn);
    cloneButton = btn;
    return cloneWrap;
  };
  const viewport = new FakeElement('div');
  const menu = new FakeElement('div');
  menu.setAttribute('role', 'menu');
  menu._qsa.set('[role="menuitem"]', [renameItem, labelledItem('Fork'), labelledItem('Archive')]);
  menu._qs.set('[role="menuitem"]', renameItem);
  menu._qs.set('[class*="_viewport"]', viewport);
  doc.querySelectorAll = (sel) => (sel === '[role="menu"]' ? [menu] : []);

  const menuBtn = new FakeElement('button');
  menuBtn.setAttribute('aria-label', 'Session actions for My session');
  menuBtn.click = () => { counters.anchor += 1; };
  const row = new FakeElement('div');
  row.setAttribute('data-row-key', 'session:s1');
  row.closest = () => row;
  row._qsa.set('button', [menuBtn]);
  const titleEl = new FakeElement('span');
  titleEl.textContent = 'My session';
  row._qs.set('[class*="_title"]', titleEl);

  const yesBtn = new FakeElement('button');
  const noBtn = new FakeElement('button');
  const errLine = new FakeElement('div');
  errLine.hidden = true;
  const createdDivs = [];
  doc.createElement = (tag) => {
    const el = new FakeElement(tag);
    el._qs.set('[data-mobile-nav="delete-confirm-yes"]', yesBtn);
    el._qs.set('[data-mobile-nav="delete-confirm-no"]', noBtn);
    el._qs.set('[data-mobile-nav="delete-error"]', errLine);
    if (tag === 'div') createdDivs.push(el);
    return el;
  };

  let resolveFetch;
  env.sandbox.fetch = () => {
    counters.fetch += 1;
    return new Promise((resolve) => { resolveFetch = resolve; });
  };

  const sb = env.load(
    'src/client/mobile/locales.js',
    'src/client/mobile/platform.js',
    'src/client/mobile/core.js',
    'src/client/mobile/effects-shell.js',
    'src/client/mobile/effects-compat.js',
  );
  const ctx = env.makeCtx();
  ctx.locale.bind = () => (key) => ({
    rename: 'Rename', 'menu.fork': 'Fork', 'menu.archiveSession': 'Archive', 'session.new': 'New session',
  })[key] ?? key;
  ctx.sessions = {
    list: { getSnapshot: () => ({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } }) },
    refresh: async () => { counters.refresh += 1; },
  };
  ctx.layout = { toggleSidebar: () => { counters.toggle += 1; } };
  ctx.get = (name) => ({ sessions: ctx.sessions, layout: ctx.layout, locale: ctx.locale }[name]);
  ctx.effect(() => sb.installSessionMenuDelete(ctx));

  const lastCard = () => [...createdDivs].reverse().find((el) => typeof el.innerHTML === 'string') ?? null;
  return {
    env, ctx, counters, sleep, yesBtn, noBtn, errLine, lastCard,
    async openDialog() {
      env.fireDocument('click', { target: row });
      await sleep(20);
      assert.ok(cloneButton, 'delete item injected');
      cloneButton.click();
      await sleep(5);
    },
    tapYes() { yesBtn.click(); },
    respond(payload, status = 200) {
      resolveFetch({ ok: status >= 200 && status < 300, status, json: async () => payload });
    },
  };
}

describe('mobile T5 — delete confirmation copy and partial outcomes', () => {
  it('locale copy states the physical-trash truth and the new coded errors comprehensibly', () => {
    const env = createFakeEnv();
    env.load('src/client/mobile/locales.js');
    vm.runInContext('globalThis.__t5dict = MOBILE_EN_LOCALE;', env.sandbox);
    const dict = env.sandbox.__t5dict;
    const desc = dict.deleteConfirmDesc ?? '';
    assert.ok(desc.includes('.sessions-trash'), 'desc names the physical trash dir');
    assert.ok(/physical trash/.test(desc), 'desc calls it the physical trash');
    assert.ok(/cannot be restored/.test(desc) && desc.includes('Archive'), 'desc says Archive cannot restore it');
    assert.ok(/manual/.test(desc) && desc.includes('Host'), 'desc requires manual Host recovery');
    assert.ok(/will be closed first/.test(desc), 'desc warns an active session is closed first');
    for (const key of ['deleteErrorProtected', 'deleteErrorProtectionUnknown', 'deleteErrorRecoveryRequired', 'deletePartialWarning']) {
      assert.equal(typeof dict[key], 'string', `${key} exists`);
      assert.ok(!/[^\x00-\x7F]/.test(dict[key].replace(/[“”‘’…]/g, '')), `${key} is plain English`);
    }
    assert.ok(dict.deleteErrorProtected.includes('protected in the Safe'), 'protected copy explains the Safe');
    assert.ok(dict.deleteErrorProtectionUnknown.includes('retained'), 'protection-unknown copy says logs retained');
    assert.ok(/manual recovery/.test(dict.deleteErrorRecoveryRequired) && dict.deleteErrorRecoveryRequired.includes('Host'), 'recovery-required copy points at Host recovery');
    assert.ok(dict.deletePartialWarning.includes('{warnings}') && dict.deletePartialWarning.includes('.sessions-trash'), 'partial-warning copy embeds warnings and the trash');
  });

  it('confirmation dialog renders the physical-trash description', async () => {
    const h = setupDeleteDialogHarness();
    await h.openDialog();
    const html = h.lastCard()?.innerHTML ?? '';
    assert.ok(html.includes('.sessions-trash'), 'dialog desc names .sessions-trash');
    assert.ok(html.includes('Archive'), 'dialog desc mentions Archive cannot restore');
    assert.ok(html.includes('closed first'), 'dialog desc warns about closing the active session');
    h.ctx.dispose();
  });

  for (const [code, status, expected] of [
    ['session-protected', 409, 'protected in the Safe'],
    ['protection-unknown', 503, 'retained'],
    ['recovery-required', 503, 'manual recovery'],
  ]) {
    it(`error code ${code} is shown comprehensibly, dialog stays open and retryable`, async () => {
      const h = setupDeleteDialogHarness();
      await h.openDialog();
      h.tapYes();
      await h.sleep(10);
      h.respond({ ok: false, error: { code, message: 'internal detail xyz' } }, status);
      await h.sleep(40);
      assert.equal(h.errLine.hidden, false, 'error line visible');
      assert.ok(h.errLine.textContent.includes(expected), `mapped copy shown (got: ${h.errLine.textContent})`);
      assert.equal(h.yesBtn.disabled, false, 'buttons re-enabled for retry');
      assert.equal(h.lastCard().removed, false, 'confirm dialog still open');
      h.ctx.dispose();
    });
  }

  it('server warnings ride along on a coded failure', async () => {
    const h = setupDeleteDialogHarness();
    await h.openDialog();
    h.tapYes();
    await h.sleep(10);
    h.respond({
      ok: false,
      error: { code: 'session-protected', message: 'internal detail xyz' },
      warnings: ['workspace ws1 still references the removed session: boom'],
    }, 409);
    await h.sleep(40);
    assert.ok(h.errLine.textContent.includes('protected in the Safe'), 'mapped copy shown');
    assert.ok(h.errLine.textContent.includes('still references the removed session'), 'warning appended to the failure');
    h.ctx.dispose();
  });

  it('success with warnings shows a partial-warning card, refreshes, and never toggles as clean success', async () => {
    const h = setupDeleteDialogHarness();
    await h.openDialog();
    h.tapYes();
    await h.sleep(10);
    h.respond({
      ok: true, deleted: 's1',
      warnings: ['original logs retained, but trash manifest could not be written: EACCES'],
    });
    await h.sleep(50);
    const html = h.lastCard()?.innerHTML ?? '';
    assert.ok(html.includes('attention is required'), 'partial warning copy shown');
    assert.ok(html.includes('trash manifest could not be written'), 'server warning text included');
    assert.ok(html.includes('.sessions-trash'), 'warning copy names the trash');
    assert.equal(h.counters.refresh, 1, 'session list refreshed so the row disappears');
    assert.equal(h.counters.toggle, 0, 'drawer not toggled: outcome was not unrestricted success');
    h.ctx.dispose();
  });

  it('plain success (no warnings) closes the dialog, refreshes and toggles as before', async () => {
    const h = setupDeleteDialogHarness();
    await h.openDialog();
    const confirmCard = h.lastCard();
    h.tapYes();
    await h.sleep(10);
    h.respond({ ok: true, deleted: 's1' });
    await h.sleep(50);
    assert.equal(confirmCard.removed, true, 'confirm dialog closed');
    assert.equal(h.counters.refresh, 1, 'session list refreshed');
    assert.equal(h.counters.toggle, 1, 'drawer toggled for the deleted current session');
    assert.ok(!h.lastCard().innerHTML.includes('attention is required'), 'no warning card on plain success');
    h.ctx.dispose();
  });
});

// ---------------------------------------------------------------------------
// D3: pointer guard. The twin gates in effects-shell/effects-gestures must
// default to the full mobile query (width AND coarse pointer), never to a
// width-only query that arms mobile effects under a fine pointer.
// ---------------------------------------------------------------------------

describe('mobile rearm — pointer-aware gate defaults', () => {
  for (const [file, gateName] of [
    ['src/client/mobile/effects-shell.js', 'shellGateMobileEffect'],
    ['src/client/mobile/effects-gestures.js', 'gestureGateMobileEffect'],
  ]) {
    it(`${gateName} defaults to a coarse-pointer query when MOBILE_QUERY is absent`, () => {
      const env = createFakeEnv({ matches: false });
      const sb = env.load(file);
      const queries = [];
      const originalMatchMedia = sb.matchMedia;
      sb.window.matchMedia = (q) => { queries.push(q); return originalMatchMedia(q); };
      const dispose = sb[gateName](() => () => {});
      assert.equal(typeof dispose, 'function');
      assert.ok(queries.length >= 1, 'gate consulted matchMedia');
      for (const q of queries) {
        assert.match(q, /pointer:\s*coarse/, `default query must require a coarse pointer, got: ${q}`);
      }
      dispose();
    });
  }
});

// ---------------------------------------------------------------------------
// D4: header utilities / actions stay reachable generically. Mobile must
// not hide the header utility area wholesale (host search, menu and
// third-party actions live there); compact flex visibility instead.
// ---------------------------------------------------------------------------

function cssRules() {
  const files = [
    'src/client/mobile/styles-base.js',
    'src/client/mobile/styles-layout.js',
    'src/client/mobile/styles-compat.js',
    'src/client/mobile/styles-misc.js',
  ];
  const rules = [];
  for (const file of files) {
    const source = src(file);
    const start = source.indexOf('`');
    const end = source.lastIndexOf('`');
    assert.ok(start >= 0 && end > start, `${file} holds a template CSS string`);
    const css = source.slice(start + 1, end).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      rules.push({ file, selector: match[1].trim(), body: match[2] });
    }
  }
  return rules;
}

describe('mobile header — utilities and actions stay visible', () => {
  const rules = cssRules();
  const displayOf = (rule) => rule.body.match(/display\s*:\s*([a-z-]+)/)?.[1] ?? null;

  it('never hides _headerUtilities or _headerCorner with display:none', () => {
    const hidden = rules.filter((rule) =>
      /_headerUtilities|_headerCorner/.test(rule.selector) && displayOf(rule) === 'none');
    assert.deepEqual(
      hidden.map((r) => `${r.file}: ${r.selector}`),
      [],
      'header utility containers must not be hidden wholesale',
    );
  });

  it('keeps _headerUtilities generically visible as a compact flex row', () => {
    const visible = rules.filter((rule) =>
      /_headerUtilities/.test(rule.selector) && ['flex', 'inline-flex'].includes(displayOf(rule)));
    assert.ok(visible.length >= 1, 'a visible flex rule for _headerUtilities exists');
  });

  it('keeps the generic _headerActions container visible (host slot + third-party actions)', () => {
    const visible = rules.filter((rule) =>
      /\[class\*="_headerActions"\]/.test(rule.selector) && ['flex', 'inline-flex'].includes(displayOf(rule)));
    assert.ok(visible.length >= 1, 'generic _headerActions flex rule exists');
    // Only rules whose final compound targets the container itself count;
    // hiding a descendant badge/label inside it is intentional compaction.
    const targetsContainer = (rule) =>
      /\[class\*="_headerActions"\]\s*$/.test(rule.selector.trim());
    const hidden = rules.filter((rule) => targetsContainer(rule) && displayOf(rule) === 'none');
    assert.deepEqual(hidden, [], 'generic _headerActions container is never display:none');
  });
});

describe('mobile stats — never reveals inline <style>/<script>/<template> tags', () => {
  const rules = cssRules();
  const displayOf = (rule) => rule.body.match(/display\s*:\s*([a-z-]+)/)?.[1] ?? null;

  it('does not apply display:flex to bare * children inside [data-mobile-nav="stats"]', () => {
    const bareWildcardDisplay = rules.filter((rule) =>
      /\[data-mobile-nav="stats"\]/.test(rule.selector)
      && />\s*\*\s*$/.test(rule.selector)
      && displayOf(rule) !== null
      && displayOf(rule) !== 'none');
    assert.deepEqual(
      bareWildcardDisplay.map((r) => `${r.file}: ${r.selector}`),
      [],
      'stats wildcard child rules must exclude <style>/<script>/<template>',
    );
  });

  it('explicitly keeps style/script/template hidden inside [data-mobile-nav="stats"]', () => {
    const hidesStyle = rules.some((rule) =>
      /\[data-mobile-nav="stats"\]\s+style\b/.test(rule.selector)
      && displayOf(rule) === 'none');
    assert.ok(hidesStyle, 'stats bar explicitly forces display:none on descendant <style> elements');
  });
});
