import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();

function createDomEnv() {
  const styles = [];
  const head = {
    children: styles,
    appendChild(node) {
      const idx = styles.indexOf(node);
      if (idx >= 0) styles.splice(idx, 1);
      styles.push(node);
      node.isConnected = true;
      return node;
    },
  };
  const makeEl = (tag) => ({
    tagName: tag.toUpperCase(),
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    attributes: new Map(),
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    getAttribute(k) { return this.attributes.get(k) ?? null; },
    removeAttribute(k) { this.attributes.delete(k); },
    hasAttribute(k) { return this.attributes.has(k); },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    isConnected: false,
    remove() {
      const idx = styles.indexOf(this);
      if (idx >= 0) styles.splice(idx, 1);
      this.isConnected = false;
    },
  });
  const docEl = makeEl('html');
  const body = makeEl('body');
  const document = {
    head,
    body,
    documentElement: docEl,
    createElement: makeEl,
    querySelector: (sel) => {
      if (sel.includes('data-plugin-css')) return styles.find((s) => s.dataset.pluginCss === 'spig-dsh-toolkit/mobile.css') ?? null;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel.includes('data-plugin-css')) return styles.filter((s) => s.dataset.pluginCss === 'spig-dsh-toolkit/mobile.css');
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const origFocus = function focus() {};
  const HTMLElement = function () {};
  HTMLElement.prototype.focus = origFocus;
  const HTMLInputElement = function () {};
  HTMLInputElement.prototype.focus = origFocus;
  const HTMLTextAreaElement = function () {};
  HTMLTextAreaElement.prototype.focus = origFocus;
  const matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  const window = {
    document,
    location: { href: 'http://127.0.0.1:3080/', search: '' },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', maxTouchPoints: 0 },
    matchMedia,
    innerWidth: 1280,
    innerHeight: 800,
    visualViewport: null,
    HTMLElement,
    HTMLInputElement,
    HTMLTextAreaElement,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
  window.window = window;
  return { window, document, styles, origFocus, HTMLElement, HTMLInputElement, HTMLTextAreaElement };
}

function loadBuiltToolkitClient(dom) {
  const src = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  let loaded;
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    Fragment: Symbol.for('react.fragment'),
  };
  const sandbox = {
    ...dom.window,
    window: dom.window,
    globalThis: dom.window,
    document: dom.document,
    navigator: dom.window.navigator,
    location: dom.window.location,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: dom.window.ResizeObserver,
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    Event: class Event { constructor(t) { this.type = t; } },
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    WeakMap,
    WeakSet,
    URL,
    URLSearchParams,
  };
  sandbox.window.__ModuleLoader__ = {
    load(entry) {
      loaded = entry.factory((spec) => {
        if (spec === 'react') return fakeReact;
        if (spec === '@deepseek-ai/dsh-client-ui-primitives') return {};
        return {};
      });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return loaded;
}

describe('Mobile client — toolkit-client lifecycle & coexistence', () => {
  it('mounts cleanly, toggles ON -> OFF -> ON -> OFF without duplicate namespaces/styles/leaks, and coexists with general-configs', async () => {
    const dom = createDomEnv();
    const toolkitMod = loadBuiltToolkitClient(dom);
    assert.equal(typeof toolkitMod.apply, 'function');

    const registeredLocales = new Map();
    const registeredSlots = new Map();
    let rev = 0;
    let currentComponents = [
      { id: 'mobile', enabled: false, active: false },
      { id: 'general-configs', enabled: true, active: true },
    ];

    const locale = {
      register(ns, dict) {
        if (registeredLocales.has(ns)) throw new Error(`duplicate locale namespace: ${ns}`);
        registeredLocales.set(ns, dict);
        return () => registeredLocales.delete(ns);
      },
      bind: () => (k) => k,
      t: (_ns, k) => k,
    };
    const layout = {
      sidebar: { open: false, setOpen() {}, toggle() {} },
      panel: { current: null, select() {} },
    };
    const sessions = {
      activeSessionId: null,
      current: null,
      list: () => [],
      subscribe: () => () => {},
    };
    const connection = {
      rpc: {
        async call(_ep, method) {
          if (method === 'spig-toolkit.status') {
            return { ok: true, value: { instanceId: 'inst-1', revision: ++rev, components: currentComponents } };
          }
          return { ok: true, value: { settings: { sidebarBottom: {} } } };
        },
      },
    };
    const services = { locale, layout, sessions, connection, remote: {} };

    function makeContext() {
      const cleanups = [];
      const ctx = {
        locale,
        layout,
        sessions,
        connection,
        get: (name) => services[name],
        effect(fn) {
          const off = fn();
          if (typeof off === 'function') cleanups.push(off);
          return () => { if (typeof off === 'function') off(); };
        },
        slots: {
          inject: (_name, cb) => ctx.effect(cb),
          register(def, comp) {
            const key = `${def.name}:${def.id ?? def.key ?? def.name}`;
            registeredSlots.set(key, { def, comp });
            return () => registeredSlots.delete(key);
          },
        },
        plugin(def) {
          const child = makeContext();
          def.apply(child);
          cleanups.push(child.dispose);
          return child;
        },
        inject(_deps, fn) {
          const child = makeContext();
          fn(child);
          cleanups.push(child.dispose);
        },
        dispose() {
          while (cleanups.length) cleanups.pop()();
        },
      };
      return ctx;
    }

    const root = makeContext();
    toolkitMod.apply(root);
    const listSlot = registeredSlots.get('plugins.bundle.config:spig-dsh-toolkit');
    assert.ok(listSlot, 'toolkit bundle config slot must be registered');
    const { controller } = listSlot.def.inject();
    await controller.refresh();

    // 1. Mobile OFF initially -> zero mobile styles, zero mobile locales, zero mobile slots
    assert.equal(dom.styles.filter((s) => s.dataset.plugin === 'spig-dsh-toolkit-mobile').length, 0);
    assert.equal(registeredLocales.has('spigToolkit.mobile'), false);
    assert.equal(registeredSlots.has('conversation.session.header.actions:mobile-nav-toggle'), false);

    // 2. Turn Mobile ON (1st time) alongside general-configs
    currentComponents = [
      { id: 'mobile', enabled: true, active: true },
      { id: 'general-configs', enabled: true, active: true },
    ];
    await controller.refresh();
    // Desktop (matchMedia.matches === false) mounts only the lightweight desktop guard, never the 190 KB mobile.css.
    assert.deepEqual(dom.styles.filter(s => s.dataset.plugin === 'spig-dsh-toolkit-mobile').map(s => s.dataset.pluginCss),
      ['spig-dsh-toolkit/mobile-desktop-guard.css']);
    assert.equal(registeredLocales.has('spigToolkit.mobile'), true);
    assert.equal(registeredLocales.has('settings.spigMobile'), true);
    assert.deepEqual(Object.keys(registeredLocales.get('spigToolkit.mobile')), ['en']);
    assert.equal(registeredSlots.has('conversation.session.header.actions:mobile-nav-toggle'), true);
    assert.equal(registeredSlots.has('conversation.input.left:mobile-nav-file-upload'), true);
    assert.equal(registeredSlots.has('settings.launcher:mobile-quick-settings'), false);

    // 3. Turn Mobile OFF -> style, locales, slots removed; focus prototype restored
    currentComponents = [
      { id: 'mobile', enabled: false, active: false },
      { id: 'general-configs', enabled: true, active: true },
    ];
    await controller.refresh();
    assert.equal(dom.styles.filter((s) => s.dataset.plugin === 'spig-dsh-toolkit-mobile').length, 0);
    assert.equal(registeredLocales.has('spigToolkit.mobile'), false);
    assert.equal(registeredLocales.has('settings.spigMobile'), false);
    assert.equal(registeredLocales.has('spigToolkit.mobile.fileShare'), false);
    assert.equal(registeredLocales.has('spigToolkit.mobile.attachments'), false);
    assert.equal(registeredSlots.has('conversation.session.header.actions:mobile-nav-toggle'), false);
    assert.equal(dom.HTMLInputElement.prototype.focus, dom.origFocus);

    // 4. Turn Mobile ON again (2nd time) with general-configs OFF -> no duplicate namespace or style errors
    currentComponents = [
      { id: 'mobile', enabled: true, active: true },
      { id: 'general-configs', enabled: false, active: false },
    ];
    await controller.refresh();
    assert.deepEqual(dom.styles.filter(s => s.dataset.plugin === 'spig-dsh-toolkit-mobile').map(s => s.dataset.pluginCss),
      ['spig-dsh-toolkit/mobile-desktop-guard.css']);
    assert.equal(registeredLocales.has('spigToolkit.mobile'), true);

    // 5. Turn Mobile OFF again (2nd time)
    currentComponents = [
      { id: 'mobile', enabled: false, active: false },
      { id: 'general-configs', enabled: false, active: false },
    ];
    await controller.refresh();
    assert.equal(dom.styles.filter((s) => s.dataset.plugin === 'spig-dsh-toolkit-mobile').length, 0);
    assert.equal(registeredLocales.has('spigToolkit.mobile'), false);

    root.dispose();
  });
});
