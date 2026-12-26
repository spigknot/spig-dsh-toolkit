import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, stat, rm, rename as fsRename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { deleteSession, encodeSegment, installSessionDeletionLifecycle, projectKey } from '../src/components/mobile/delete-session.js';
import { installFileTransfers } from '../src/components/mobile/file-transfer.js';
import { installMobileHost } from '../src/components/mobile/runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readMobileFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function createMinimalEnv(initialMatches = true) {
  const docListeners = new Map();
  const winListeners = new Map();
  const mqListeners = new Set();
  let matches = initialMatches;
  let nowMs = 1000;

  const addTo = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const remTo = (map, type, fn) => {
    map.get(type)?.delete(fn);
  };

  class FakeElement {
    constructor(tag = 'div', attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map(Object.entries(attrs));
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.id = attrs.id || '';
      this.type = attrs.type || '';
      this.readOnly = Boolean(attrs.readOnly);
      this.disabled = Boolean(attrs.disabled);
      this.className = attrs.class || '';
      this.textContent = '';
      this.dataset = {};
      this._styles = new Map();
      this._listeners = new Map();
      const self = this;
      this.dataset = new Proxy({}, {
        set(_t, prop, val) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          self.attributes.set(attr, String(val));
          return true;
        },
        get(_t, prop) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          return self.attributes.get(attr);
        },
        deleteProperty(_t, prop) {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          self.attributes.delete(attr);
          return true;
        },
      });
      this.style = {
        overflow: '',
        setProperty: (k, v, p = '') => this._styles.set(k, { value: String(v), priority: p }),
        getPropertyValue: (k) => this._styles.get(k)?.value ?? '',
        getPropertyPriority: (k) => this._styles.get(k)?.priority ?? '',
        removeProperty: (k) => this._styles.delete(k),
      };
      this.blurCount = 0;
      this.focusCount = 0;
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    removeAttribute(k) { this.attributes.delete(k); }
    hasAttribute(k) { return this.attributes.has(k); }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
    dispatchEvent(event) {
      for (const fn of [...(this._listeners.get(event.type) ?? [])]) fn(event);
      return !event.defaultPrevented;
    }
    appendChild(child) {
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      this.isConnected = false;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      if (sel.includes(',')) return sel.split(',').some((s) => this.matches(s.trim()));
      if (sel === 'label') return this.tagName === 'LABEL';
      if (sel === 'button') return this.tagName === 'BUTTON';
      if (sel === 'button[title]') return this.tagName === 'BUTTON' && this.hasAttribute('title');
      if (sel === 'a[href]') return this.tagName === 'A' && this.hasAttribute('href');
      if (sel === '[data-composer-card]') return this.hasAttribute('data-composer-card');
      if (sel === '[data-dsha-file-sheet]') return this.hasAttribute('data-dsha-file-sheet');
      if (sel === '[data-shortcut-modal="shortcuts"] [data-modal-autofocus]') {
        return this.hasAttribute('data-modal-autofocus') && this.closest('[data-shortcut-modal="shortcuts"]') !== null;
      }
      const tagAttrEq = sel.match(/^([a-z]+)\[([\w-]+)="([^"]+)"\]$/i);
      if (tagAttrEq) return this.tagName === tagAttrEq[1].toUpperCase() && this.getAttribute(tagAttrEq[2]) === tagAttrEq[3];
      const classSub = sel.match(/^\[class\*="([^"]+)"\]$/);
      if (classSub) return this.className.includes(classSub[1]);
      const attrEq = sel.match(/^\[([\w-]+)="([^"]+)"\]$/);
      if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
      const attrHas = sel.match(/^\[([\w-]+)\]$/);
      if (attrHas) return this.hasAttribute(attrHas[1]);
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    getBoundingClientRect() { return { width: 280, height: 600, top: 0, left: 0, right: 280, bottom: 600 }; }
    blur() { this.blurCount += 1; }
    focus() { this.focusCount += 1; doc.activeElement = this; }
  }

  class FakeHTMLElement extends FakeElement {}
  class FakeHTMLInputElement extends FakeHTMLElement {}
  class FakeHTMLTextAreaElement extends FakeHTMLElement {}

  const doc = {
    activeElement: null,
    documentElement: new FakeHTMLElement('html'),
    body: new FakeHTMLElement('body'),
    head: new FakeHTMLElement('head'),
    addEventListener: (t, fn) => addTo(docListeners, t, fn),
    removeEventListener: (t, fn) => remTo(docListeners, t, fn),
    querySelector: (sel) => doc.head.querySelector(sel) || doc.body.querySelector(sel),
    querySelectorAll: (sel) => [...doc.head.querySelectorAll(sel), ...doc.body.querySelectorAll(sel)],
    createElement: (tag) => new FakeHTMLElement(tag),
  };

  const mql = {
    get matches() { return matches; },
    addEventListener: (_t, fn) => mqListeners.add(fn),
    removeEventListener: (_t, fn) => mqListeners.delete(fn),
  };

  const timers = [];
  const win = {
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    matchMedia: () => mql,
    addEventListener: (t, fn) => addTo(winListeners, t, fn),
    removeEventListener: (t, fn) => remTo(winListeners, t, fn),
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  };
  win.scrollBy = function nativeScrollBy() {};
  win.scrollTo = function nativeScrollTo() {};
  win.window = win;

  const sandbox = {
    window: win,
    document: doc,
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    performance: { now: () => nowMs },
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    requestAnimationFrame: (cb) => win.setTimeout(cb, 16),
    cancelAnimationFrame: (id) => win.clearTimeout(id),
    getComputedStyle: () => ({ touchAction: 'auto', overflowX: 'visible', direction: 'ltr', backgroundColor: 'rgb(255, 255, 255)' }),
    Promise,
    Map, Set, WeakMap, WeakSet, WeakRef, Object, Array, Number, String, Boolean, RegExp, Date, Math, Error, TypeError,
    console,
  };
  sandbox.globalThis = sandbox;

  const ctx = () => {
    const cleanups = [];
    return {
      effect(fn) {
        const stop = fn();
        let done = false;
        const disposer = () => {
          if (done) return;
          done = true;
          if (typeof stop === 'function') stop();
        };
        cleanups.push(disposer);
        return disposer;
      },
      dispose() {
        while (cleanups.length) cleanups.pop()();
      },
    };
  };

  return {
    sandbox,
    doc,
    win,
    FakeElement,
    FakeHTMLElement,
    FakeHTMLInputElement,
    FakeHTMLTextAreaElement,
    makeCtx: ctx,
    docListeners,
    mqListeners,
    timers,
    advanceNow: (delta) => { nowMs += delta; },
    flip: (next) => {
      matches = next;
      for (const fn of [...mqListeners]) fn({ matches: next });
    },
    dispatchDoc(type, event) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
    load(...files) {
      const context = vm.createContext(sandbox);
      for (const rel of files) {
        vm.runInContext(readMobileFile(rel), context, { filename: rel });
      }
      return context;
    },
  };
}

describe('Mobile collateral fixes — focus gesture guard & stack order', () => {
  it('allows <label for> focus, Tab keyboard navigation, ignores synthetic pointerdown, and does not blur on button pointerdown', () => {
    const env = createMinimalEnv(true);
    const sb = env.load(
      'src/client/mobile/platform.js',
      'src/client/mobile/core.js',
      'src/client/mobile/effects-composer.js',
    );
    const ctx = env.makeCtx();
    const dispose = sb.installFocusGestureGuard(ctx);

    const input = new env.FakeHTMLInputElement('input', { id: 'search-box', type: 'text' });
    const label = new env.FakeHTMLElement('label', { for: 'search-box' });
    label.control = input;
    const saveBtn = new env.FakeHTMLElement('button');

    // 1. Synthetic pointerdown on document.body must NOT disarm guard.
    env.dispatchDoc('pointerdown', { target: env.doc.body, isTrusted: false });
    input.focus();
    assert.equal(input.focusCount, 0, 'synthetic body pointerdown must not allow focus');

    // 2. Trusted tap on <label for="search-box"> allows focusing the linked input.
    env.dispatchDoc('pointerdown', { target: label, isTrusted: true });
    input.focus();
    assert.equal(input.focusCount, 1, 'label for= tap must allow focusing linked input');

    // 3. Pointerdown on a button outside composer card must NOT blur active input.
    env.doc.activeElement = input;
    env.dispatchDoc('pointerdown', { target: saveBtn, isTrusted: true });
    assert.equal(input.blurCount, 0, 'button pointerdown must not prematurely blur active input');

    // 4. Advance past gesture window, then Tab keydown allows focusin without blur.
    env.advanceNow(5000);
    env.dispatchDoc('keydown', { key: 'Tab', isTrusted: true });
    env.dispatchDoc('focusin', { target: input });
    assert.equal(input.blurCount, 0, 'Tab navigation must not blur focused input');

    // 5. Disposing the returned disposer removes matchMedia listener so flip does not re-arm.
    dispose();
    assert.equal(env.mqListeners.size, 0, 'manual dispose must remove matchMedia listener');
    env.flip(false);
    env.flip(true);
    assert.equal(env.docListeners.get('pointerdown')?.size ?? 0, 0, 'disposed guard must not re-arm on flip');
  });

  it('mobile-client registers installFocusGestureGuard before shortcut-modal and model-menu guards', () => {
    const src = readMobileFile('src/client/mobile-client.js');
    const gestureIdx = src.indexOf('installFocusGestureGuard(ctx)');
    const shortcutIdx = src.indexOf('installShortcutModalKeyboardGuard(ctx)');
    const modelIdx = src.indexOf('installModelMenuKeyboardGuard(ctx)');
    assert.ok(gestureIdx > 0 && shortcutIdx > 0 && modelIdx > 0);
    assert.ok(gestureIdx < shortcutIdx, 'focus-gesture-guard must register before shortcut-modal-keyboard-guard');
    assert.ok(gestureIdx < modelIdx, 'focus-gesture-guard must register before model-menu-keyboard-guard');
  });
});

describe('Mobile collateral fixes — shell lifecycle & scroll lock', () => {
  it('installDocumentScrollLock restores exact native descriptors and forwards after dispose', () => {
    const env = createMinimalEnv(true);
    const origTo = env.win.scrollTo;
    const origBy = env.win.scrollBy;
    const sb = env.load('src/client/mobile/platform.js', 'src/client/mobile/effects-shell.js');
    const dispose = sb.installDocumentScrollLock(env.makeCtx());

    assert.notEqual(env.win.scrollTo, origTo, 'scrollTo is patched while active');
    assert.notEqual(env.win.scrollBy, origBy, 'scrollBy is patched while active');

    dispose();
    assert.equal(env.win.scrollTo, origTo, 'exact original scrollTo restored on dispose');
    assert.equal(env.win.scrollBy, origBy, 'exact original scrollBy restored on dispose');
  });

  it('cancelPendingDrawerOpen cancels pending post-keyboard drawer open on teardown', () => {
    const env = createMinimalEnv(true);
    const sb = env.load('src/client/mobile/platform.js');
    const input = new env.FakeHTMLInputElement('textarea');
    input.matches = () => true;
    env.doc.activeElement = input;
    env.doc.documentElement.style.setProperty('--dsh-web-mobile-vh', '844');
    env.win.visualViewport = {
      height: 500,
      addEventListener() {},
      removeEventListener() {},
    };
    let opened = 0;
    sb.openDrawerAfterKeyboard(() => { opened += 1; });
    sb.cancelPendingDrawerOpen();
    for (const t of env.timers) {
      if (!t.cleared) t.fn();
    }
    assert.equal(opened, 0, 'cancelled pending drawer open must not fire after teardown');
  });
});

describe('Mobile collateral fixes — CSS isolation contracts', () => {
  const baseCss = readMobileFile('src/client/mobile/styles-base.js');
  const layoutCss = readMobileFile('src/client/mobile/styles-layout.js');
  const compatCss = readMobileFile('src/client/mobile/styles-compat.js');
  const miscCss = readMobileFile('src/client/mobile/styles-misc.js');

  it('keeps the host file picker opaque only inside the dialog in both themes', () => {
    const overlays = [...baseCss.matchAll(/\[data-mobile-nav="host-file-picker-overlay"\]\s*\{([^}]*)\}/g)];
    assert.ok(overlays.length);
    for (const [, rule] of overlays) {
      assert.match(rule, /background:\s*transparent\s*!important;/);
      assert.match(rule, /backdrop-filter:\s*none\s*!important;/);
    }
    const cards = [...baseCss.matchAll(/\[data-mobile-nav="host-file-picker-card"\]\s*\{([^}]*)\}/g)];
    assert.equal(cards.length, 2);
    for (const [, rule] of cards) {
      assert.match(rule, /background:\s*var\(--dsw-static-neutral-bluish-\d+,\s*#[\da-f]{6}\)\s*!important;/i);
    }
  });

  it('never hides entire public slots conversation.header.leading or settings.action, or shortcuts searchRow, or viewsMore', () => {
    assert.doesNotMatch(layoutCss, /\[data-slot="conversation\.header\.leading"\]\s*\{\s*display:\s*none/);
    assert.doesNotMatch(layoutCss, /\[data-slot="settings\.action"\]\s*\{\s*display:\s*none/);
    assert.doesNotMatch(layoutCss, /\[data-shortcut-modal="shortcuts"\]\s+\[class\*="_searchRow"\]\s*\{\s*display:\s*none/);
    assert.doesNotMatch(miscCss, /header\s+\[class\*="viewsMore"\]/);
  });

  it('never leaves unscoped [class*="_trailing"] > [class*="_primary"] or bare header:has(> *) in styles-layout.js', () => {
    assert.doesNotMatch(layoutCss, /^\s*\[class\*="_trailing"\]\s*>\s*\[class\*="_primary"\]/m);
    assert.doesNotMatch(layoutCss, /\[data-phase\]\s+header:has\(> \*\)/);
  });

  it('does not rely on :last-child inside [data-mobile-nav="stats"] and excludes stats-tps-reserve', () => {
    assert.doesNotMatch(compatCss, /\[data-mobile-nav="stats"\]\s*>\s*\*:last-child/);
    assert.match(compatCss, /:not\(\[data-mobile-nav="stats-tps-reserve"\]\)/);
  });

  it('scopes installed-list irow CSS to market/settings and excludes sidebarCol from tablet modal width rule', () => {
    assert.doesNotMatch(compatCss, /^\s*\[class\*="irow"\]/m);
    assert.match(miscCss, /\[aria-modal="true"\]:not\(\[class\*="_sidebarCol"\] \*\)/);
  });

  it('elevates delete-dialog and delete-warning z-index under @media (pointer: coarse) and protects data-dsha-file-sheet', () => {
    assert.match(baseCss, /:not\(\[data-dsha-file-sheet\]\)(?::not\(\[data-mobile-nav="host-file-picker-overlay"\]\))?:has\(> \[role="dialog"\]\[aria-modal="true"\]\)/);
    assert.match(baseCss, /\[data-mobile-nav="delete-warning"\]/);
    assert.match(miscCss, /@media \(pointer: coarse\)\s*\{[\s\S]*?\[data-mobile-nav="delete-dialog-backdrop"\][\s\S]*?z-index:\s*1400\s*!important/);
  });

  it('raises role=switch, select, textarea, label above plugin-package cardOpen::after overlay', () => {
    assert.match(layoutCss, /li\[data-plugin-package\] :is\([^\n]*\[role="switch"\]/);
    assert.match(layoutCss, /li\[data-plugin-package\] :is\([^\n]*select/);
  });

  it('matches DSH 0.2.2+ li > div:first-child row layout in styles-compat.js and components.js', () => {
    const componentsSrc = readMobileFile('src/client/mobile/components.js');
    assert.match(compatCss, /li\[data-files-entry="file"\]:has\(> \[data-mobile-nav="file-share-row"\]\) > div:first-child/);
    assert.match(componentsSrc, /li\[data-files-entry="file"\]:has\(>\[data-dsha-row-actions\]\)>div:first-child/);
    assert.match(componentsSrc, /anchor\.closest\('\[data-files-page\]'\)/);
    assert.match(componentsSrc, /anchorEl\.closest\('\[data-files-page\]'\)/);
  });
});

describe('Mobile core & host audit fixes — delete cascade, spill, events, transfers & browser owner', () => {
  it('cascades deleteSession to nested & legacy subagent descendants (not forks), cleans real DSH spill layout & caches, emits api-session/removed, and uses trashRename for markDetached', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mobile-cascade-'));
    const spillRoot = await mkdtemp(join(tmpdir(), 'mobile-spill-'));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
      await rm(spillRoot, { recursive: true, force: true });
    });
    const cwd = '/tmp/proj';
    const projDir = join(root, projectKey(cwd));
    const realSpillDir = (id) => join(spillRoot, `session-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`);
    const mkSession = async (id) => {
      const dir = join(projDir, encodeSegment(id));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'session.jsonl'), JSON.stringify({ id }) + '\n');
      const spillDir = realSpillDir(id);
      await mkdir(spillDir, { recursive: true });
      await writeFile(join(spillDir, 'out.txt'), 'spilled');
      return { dir, spillDir };
    };
    const parent = await mkSession('parent-1');
    const child = await mkSession('child-1');
    const grandchild = await mkSession('grandchild-1');
    const legacyChild = await mkSession('legacy-sub-1');
    const fork = await mkSession('fork-1');
    const realFork = await mkSession('fork-real-1');

    const detached = [];
    const emitted = [];
    const projDeleted = [];
    const renameCalls = [];
    const headers = [
      { id: 'parent-1', cwd, origin: 'user' },
      { id: 'child-1', cwd, origin: 'subagent', parentSession: 'parent-1' },
      { id: 'grandchild-1', cwd, origin: 'subagent', parentSession: 'child-1', delegationDepth: 2 },
      { id: 'legacy-sub-1', cwd, parentSession: 'parent-1', delegationDepth: 1 },
      { id: 'fork-1', cwd, origin: 'fork', parentSession: 'parent-1' },
      { id: 'fork-real-1', cwd },
    ];
    const registryHeaders = new Map(headers.map((h) => [h.id, h]));
    const missingPaths = new Set(['parent-1', 'child-1', 'grandchild-1', 'legacy-sub-1', 'fork-1']);
    const res = await deleteSession({
      persistence: { config: { root }, list: async () => headers.map((header) => ({ header })) },
      workspaceRegistry: {
        list: () => [{ detachSession: async (id) => { detached.push(id); } }],
        headers: registryHeaders,
        missingSessionPaths: missingPaths,
      },
      spillStore: { root: spillRoot },
      sessionProjectionCache: { requireTable: () => ({ delete: async (id) => { projDeleted.push(id); } }) },
      emitRemoved: (id) => emitted.push(id),
      trashRename: async (from, to) => {
        renameCalls.push({ from, to });
        return fsRename(from, to);
      },
    }, 'parent-1');

    const expectedIds = ['child-1', 'grandchild-1', 'legacy-sub-1', 'parent-1'];
    assert.equal(res.status, 200);
    assert.equal(res.ok, true);
    assert.deepEqual(detached.sort(), expectedIds);
    assert.deepEqual(emitted.sort(), expectedIds);
    assert.deepEqual(projDeleted.sort(), expectedIds);
    for (const id of expectedIds) {
      assert.equal(registryHeaders.has(id), false);
      assert.equal(missingPaths.has(id), false);
    }
    assert.equal(registryHeaders.has('fork-1'), true);
    assert.equal(registryHeaders.has('fork-real-1'), true);
    assert.equal(missingPaths.has('fork-1'), true);
    await assert.rejects(() => stat(parent.dir));
    await assert.rejects(() => stat(child.dir));
    await assert.rejects(() => stat(grandchild.dir));
    await assert.rejects(() => stat(legacyChild.dir));
    await assert.doesNotReject(() => stat(fork.dir));
    await assert.doesNotReject(() => stat(realFork.dir));
    await assert.rejects(() => stat(parent.spillDir));
    await assert.rejects(() => stat(child.spillDir));
    await assert.rejects(() => stat(grandchild.spillDir));
    await assert.rejects(() => stat(legacyChild.spillDir));
    await assert.doesNotReject(() => stat(fork.spillDir));
    await assert.doesNotReject(() => stat(realFork.spillDir));
    assert.ok(
      renameCalls.some((c) => c.to.endsWith('manifest.json')),
      'markDetached must route through injected trashRename',
    );
  });

  it('routes /api/dsha/files/* through connection/request waterfall and resolves actionUrl in prepare', async () => {
    const registered = new Map();
    let waterfallCalls = 0;
    let blockWaterfall = true;
    const scope = {
      webServer: {
        register(route) {
          registered.set(route.path, route);
          return () => registered.delete(route.path);
        },
      },
      connection: { browserPeer: { principal: { kind: 'owner' } } },
      fs: {
        lstat: async () => ({ type: 'file' }),
        resolve: async (p) => ({ targetKey: 'tk:' + p }),
        stat: async () => ({ type: 'file', size: 3, version: 'v1' }),
        readByteRange: async () => new Uint8Array([1, 2, 3]),
      },
      sandboxPolicy: { workspaceRoot: '/ws' },
      sessions: { get: () => ({ header: { cwd: '/ws' } }) },
      get(name) {
        if (name === 'sessionQuery') {
          return {
            readEvent: async () => ({
              target: { type: 'deliverables/presented', data: { files: [{ path: 'report.txt' }] } },
            }),
          };
        }
        if (name === 'sessionPersistence') return null;
        return undefined;
      },
      effect(fn) { fn(); },
      async waterfall(event, req, res, next) {
        if (event === 'connection/request') {
          waterfallCalls += 1;
          if (blockWaterfall) {
            res.writeHead(503, { 'Content-Type': 'text/plain' });
            res.end('install-locked');
            return;
          }
        }
        return next();
      },
    };
    const ctx = { inject(_deps, fn) { fn(scope); } };
    installFileTransfers(ctx);
    const prepareRoute = registered.get('/api/dsha/files/prepare');
    assert.ok(prepareRoute);

    const makeRes = () => {
      const out = { status: 0, body: '' };
      return {
        out,
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        writeHead(s) { out.status = s; this.headersSent = true; },
        end(chunk) { if (chunk) out.body += String(chunk); this.writableEnded = true; },
        once() {},
        off() {},
      };
    };
    const makeReq = (bodyObj) => {
      const listeners = new Map();
      const req = {
        method: 'POST',
        url: '/api/dsha/files/prepare',
        headers: { host: '127.0.0.1:3080' },
        on(ev, fn) {
          if (ev === 'data') queueMicrotask(() => fn(Buffer.from(JSON.stringify(bodyObj))));
        },
        once(ev, fn) {
          listeners.set(ev, fn);
          if (ev === 'end') queueMicrotask(() => fn());
        },
        off() {},
      };
      return req;
    };

    const login = { principal: { kind: 'owner' }, signal: new AbortController().signal,
      ctx: { get: () => ({ lookup: peer => peer === login ? { id: 'device', kind: 'phone' } : undefined }) } };
    for (const peer of [undefined, { ...login }, { principal: { kind: 'guest' } }]) {
      const denied = makeRes();
      await prepareRoute.handler(makeReq({}), denied, peer);
      assert.equal(denied.out.status, 403);
      assert.equal(waterfallCalls, 0);
    }
    const r1 = makeRes();
    await prepareRoute.handler(makeReq({ actionUrl: 'api/present.open?sessionId=s1&seq=1&index=0' }), r1, login);
    assert.equal(waterfallCalls, 1);
    assert.equal(r1.out.status, 503);
    assert.equal(r1.out.body, 'install-locked');

    blockWaterfall = false;
    const r2 = makeRes();
    await prepareRoute.handler(makeReq({ actionUrl: 'api/present.open?sessionId=s1&seq=1&index=0' }), r2, login);
    assert.equal(waterfallCalls, 2);
    // Without sessionPersistence root, storeRoot throws 503 after resolving actionUrl & reading file.
    assert.notEqual(r2.out.status, 400);
    assert.notEqual(r2.out.status, 404);
  });

  it('rejects non-browser-owner peer and admits browserPeer owner on /api/mobile-nav.session.delete when connection.admit is available', async () => {
    const browserPeer = { principal: { kind: 'owner' } };
    const apiOwnerPeer = { principal: { kind: 'owner' } };
    let activePeer = apiOwnerPeer;
    const routes = new Map();
    const connection = {
      browserPeer,
      admit: () => ({ peer: activePeer }),
      fetch: {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    };
    const scope = {
      get: (k) => (k === 'connection' ? connection : undefined),
      effect: (fn) => fn(),
    };
    installMobileHost({
      inject(deps, fn) {
        if (deps.includes('connection') && !deps.includes('webServer')) fn(scope);
      },
    });
    const deleteRoute = routes.get('/api/mobile-nav.session.delete');
    assert.ok(deleteRoute);
    const rejected = await deleteRoute.fetch(new Request('http://127.0.0.1:3080/api/mobile-nav.session.delete', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 's1' }),
    }));
    assert.equal(rejected.status, 403);
    assert.equal((await rejected.json()).error.code, 'forbidden');

    activePeer = browserPeer;
    const admitted = await deleteRoute.fetch(new Request('http://127.0.0.1:3080/api/mobile-nav.session.delete', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 's1' }),
    }));
    // Admitted past browserPeer gate; fails 503 only because fake scope has no sessionPersistence.
    assert.equal(admitted.status, 503);
    assert.equal((await admitted.json()).error.code, 'persistence-unavailable');
  });

  it('returns 500 recovery-required on partial cascade failure AND preserves the recovery fence on parent retry without fencing unrelated sessions', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mobile-cascade-partial-'));
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    const cwd = '/tmp/proj';
    const projDir = join(root, projectKey(cwd));
    for (const id of ['parent-1', 'child-1', 'other-1']) {
      const dir = join(projDir, encodeSegment(id));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'session.jsonl'), JSON.stringify({ id }) + '\n');
    }
    const headers = [
      { id: 'parent-1', cwd, origin: 'user' },
      { id: 'child-1', cwd, origin: 'subagent', parentSession: 'parent-1' },
      { id: 'other-1', cwd, origin: 'user' },
    ];
    const res1 = await deleteSession({
      persistence: { config: { root }, list: async () => headers.map((header) => ({ header })) },
      workspaceRegistry: { list: () => [{ detachSession: async () => {} }] },
      trashRename: async (from, to) => {
        if (from.includes(encodeSegment('parent-1'))) {
          const err = new Error('simulated ENOSPC on parent');
          err.code = 'ENOSPC';
          throw err;
        }
        return fsRename(from, to);
      },
    }, 'parent-1');
    assert.equal(res1.status, 500);
    assert.equal(res1.error.code, 'recovery-required');

    // Retry parent-1 AFTER child-1 disappeared from persistence.list(): MUST still be fenced with 500 recovery-required!
    const remainingHeaders = headers.filter((h) => h.id !== 'child-1');
    const res2 = await deleteSession({
      persistence: { config: { root }, list: async () => remainingHeaders.map((header) => ({ header })) },
      workspaceRegistry: { list: () => [{ detachSession: async () => {} }] },
    }, 'parent-1');
    assert.equal(res2.status, 500);
    assert.equal(res2.error.code, 'recovery-required');
    await assert.doesNotReject(() => stat(join(projDir, encodeSegment('parent-1'))), 'fenced parent directory must remain untouched');

    // Unrelated session other-1 must NOT be fenced by parent-1's partial cascade.
    const resOther = await deleteSession({
      persistence: { config: { root }, list: async () => remainingHeaders.map((header) => ({ header })) },
      workspaceRegistry: { list: () => [{ detachSession: async () => {} }] },
    }, 'other-1');
    assert.equal(resOther.status, 200);
  });

  it('moves canonical directory of a live subagent descendant even when missing from persistence.list()', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mobile-live-only-child-'));
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    const cwd = '/tmp/proj';
    const projDir = join(root, projectKey(cwd));
    const parentDir = join(projDir, encodeSegment('parent-1'));
    const childDir = join(projDir, encodeSegment('child-1'));
    await mkdir(parentDir, { recursive: true });
    await mkdir(childDir, { recursive: true });
    await writeFile(join(parentDir, 'session.jsonl'), JSON.stringify({ id: 'parent-1' }) + '\n');
    await writeFile(join(childDir, 'session.jsonl'), JSON.stringify({ id: 'child-1' }) + '\n');

    const parentHeader = { id: 'parent-1', cwd, origin: 'user' };
    const childHeader = { id: 'child-1', cwd, origin: 'subagent', parentSession: 'parent-1' };
    const res = await deleteSession({
      persistence: { config: { root }, list: async () => [{ header: parentHeader }] },
      sessions: {
        get: () => undefined,
        list: () => [{ id: 'child-1', header: childHeader }],
      },
      workspaceRegistry: { list: () => [{ detachSession: async () => {} }] },
    }, 'parent-1');
    assert.equal(res.status, 200);
    await assert.rejects(() => stat(parentDir));
    await assert.rejects(() => stat(childDir), 'canonical log directory of live-only subagent must be moved to trash, not orphaned');
  });

  it('pre-validates live teardown across the whole closure so an uncaptured root does not cancel/dispose live subagents', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mobile-prevalidate-'));
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    const cwd = '/tmp/proj';
    const projDir = join(root, projectKey(cwd));
    for (const id of ['parent-1', 'child-1']) {
      const dir = join(projDir, encodeSegment(id));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'session.jsonl'), JSON.stringify({ id }) + '\n');
    }
    const headers = [
      { id: 'parent-1', cwd, origin: 'user' },
      { id: 'child-1', cwd, origin: 'subagent', parentSession: 'parent-1' },
    ];
    const liveSessions = new Map();
    const liveAgents = new Map();
    let childCancelCount = 0;
    let childDisposeCount = 0;
    const parentSession = { id: 'parent-1', header: headers[0] };
    const parentAgent = { session: parentSession, cancel() {}, whenIdle: async () => {} };
    liveSessions.set('parent-1', parentSession);
    liveAgents.set('parent-1', parentAgent);

    const agentsService = {
      get: (id) => liveAgents.get(id),
      async create() {
        const childSession = { id: 'child-1', header: headers[1] };
        const childAgent = {
          session: childSession,
          cancel() { childCancelCount += 1; },
          whenIdle: async () => {},
        };
        liveSessions.set('child-1', childSession);
        liveAgents.set('child-1', childAgent);
        return {
          agent: childAgent,
          async dispose() {
            childDisposeCount += 1;
            liveSessions.delete('child-1');
            liveAgents.delete('child-1');
          },
        };
      },
      async resume() { return this.create(); },
    };
    const release = installSessionDeletionLifecycle(agentsService);
    t.after(release);
    await agentsService.create();

    const res = await deleteSession({
      persistence: { config: { root }, list: async () => headers.map((header) => ({ header })) },
      sessions: {
        get: (id) => liveSessions.get(id),
        list: () => [...liveSessions.values()],
        flush: async () => true,
      },
      agents: agentsService,
      workspaceRegistry: { list: () => [{ detachSession: async () => {} }] },
    }, 'parent-1');

    assert.equal(res.status, 409);
    assert.equal(res.error.code, 'session-busy');
    assert.equal(childCancelCount, 0, 'subagent must not be cancelled when root lacks a captured handle');
    assert.equal(childDisposeCount, 0, 'subagent must not be disposed when root lacks a captured handle');
    await assert.doesNotReject(() => stat(join(projDir, encodeSegment('child-1'))));
    await assert.doesNotReject(() => stat(join(projDir, encodeSegment('parent-1'))));
  });

  it('detects interruptedSource on a subagent descendant missing from persistence.list()', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mobile-interrupted-child-'));
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    const cwd = '/tmp/proj';
    const projDir = join(root, projectKey(cwd));
    const parentDir = join(projDir, encodeSegment('parent-1'));
    const childDir = join(projDir, encodeSegment('child-1'));
    await mkdir(parentDir, { recursive: true });
    await mkdir(childDir, { recursive: true });
    await writeFile(join(parentDir, 'session.jsonl'), JSON.stringify({ id: 'parent-1' }) + '\n');
    await writeFile(join(childDir, 'session.jsonl.trash'), JSON.stringify({ id: 'child-1' }) + '\n');

    const parentHeader = { id: 'parent-1', cwd, origin: 'user' };
    const childHeader = { id: 'child-1', cwd, origin: 'subagent', parentSession: 'parent-1' };
    const res = await deleteSession({
      persistence: { config: { root }, list: async () => [{ header: parentHeader }] },
      sessions: {
        get: () => undefined,
        list: () => [{ id: 'child-1', header: childHeader }],
      },
      workspaceRegistry: { list: () => [{ detachSession: async () => {} }] },
    }, 'parent-1');
    assert.equal(res.status, 500);
    assert.equal(res.error.code, 'recovery-required');
  });

  it('refuses spill cleanup paths escaping spillStore.root', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mobile-spill-root-'));
    const spillRoot = await mkdtemp(join(tmpdir(), 'mobile-spill-inside-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'mobile-spill-outside-'));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
      await rm(spillRoot, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    });
    const cwd = '/tmp/proj';
    const dir = join(root, projectKey(cwd), encodeSegment('sess-1'));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'session.jsonl'), JSON.stringify({ id: 'sess-1' }) + '\n');
    await writeFile(join(outsideDir, 'keep.txt'), 'precious');

    const res = await deleteSession({
      persistence: { config: { root }, list: async () => [{ header: { id: 'sess-1', cwd, origin: 'user' } }] },
      workspaceRegistry: { list: () => [{ detachSession: async () => {} }] },
      spillStore: { root: spillRoot },
      spillSessionDir: () => outsideDir,
    }, 'sess-1');
    assert.equal(res.status, 200);
    await assert.doesNotReject(() => stat(join(outsideDir, 'keep.txt')), 'escaping spill path must never be deleted');
  });

  it('awaits async workspaceChanges.summary and maps errors to 404 on api/changes.open', async (t) => {
    const storeRoot = await mkdtemp(join(tmpdir(), 'mobile-changes-open-'));
    t.after(async () => { await rm(storeRoot, { recursive: true, force: true }); });
    const registered = new Map();
    let summaryBehavior = 'async-ok';
    const scope = {
      webServer: {
        register(route) {
          registered.set(route.path, route);
          return () => registered.delete(route.path);
        },
      },
      connection: { browserPeer: { principal: { kind: 'owner' } } },
      fs: {
        lstat: async () => ({ type: 'file' }),
        resolve: async (p) => ({ targetKey: 'tk:' + p }),
        stat: async () => ({ type: 'file', size: 4, version: 'v1' }),
        readByteRange: async () => new Uint8Array([65, 66, 67, 68]),
      },
      sandboxPolicy: { workspaceRoot: '/ws' },
      sessions: { get: () => ({ header: { cwd: '/ws' } }) },
      get(name) {
        if (name === 'workspaceChanges') {
          return {
            summary: async () => {
              if (summaryBehavior === 'throw') throw new Error('summary unavailable');
              return { files: [{ path: 'src/changed.png' }] };
            },
          };
        }
        if (name === 'sessionPersistence') return { config: { root: storeRoot } };
        return undefined;
      },
      effect(fn) { fn(); },
    };
    installFileTransfers({ inject(_deps, fn) { fn(scope); } });
    const prepareRoute = registered.get('/api/dsha/files/prepare');
    assert.ok(prepareRoute);

    const invoke = async (bodyObj) => {
      const out = { status: 0, body: '' };
      const res = {
        headersSent: false, destroyed: false, writableEnded: false,
        writeHead(s) { out.status = s; this.headersSent = true; },
        end(chunk) { if (chunk) out.body += String(chunk); this.writableEnded = true; },
        once() {}, off() {},
      };
      const req = {
        method: 'POST', url: '/api/dsha/files/prepare', headers: { host: '127.0.0.1:3080' },
        on(ev, fn) { if (ev === 'data') queueMicrotask(() => fn(Buffer.from(JSON.stringify(bodyObj)))); },
        once(ev, fn) { if (ev === 'end') queueMicrotask(() => fn()); },
        off() {},
      };
      await prepareRoute.handler(req, res, scope.connection.browserPeer);
      return { status: out.status, json: JSON.parse(out.body) };
    };

    const ok = await invoke({ actionUrl: 'api/changes.open?sessionId=s1&seq=3&index=0' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.name, 'changed.png');
    assert.equal(ok.json.bytes, 4);

    summaryBehavior = 'throw';
    const err = await invoke({ actionUrl: 'api/changes.open?sessionId=s1&seq=3&index=0' });
    assert.equal(err.status, 404);
    assert.equal(err.json.error.code, 'source-not-found');
  });
});

describe('Mobile client behavioral guards — P1/P2/P3/P8, A.1 deliverables & drawer style restore', () => {
  function createComponentsEnv() {
    const env = createMinimalEnv(true);
    env.win.DSHA = {
      downloadArtifact: async () => ({ status: 'queued', taskId: 't-1' }),
      saveImage: async () => ({ status: 'queued', taskId: 'img-1' }),
      openDownloads: async () => {},
    };
    env.sandbox.location = { origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/' };
    env.sandbox.URL = URL;
    env.sandbox.AbortController = AbortController;
    env.sandbox.DOMException = DOMException;
    env.sandbox.MutationObserver = class { observe() {} disconnect() {} };

    let currentHooks = null;
    const fakeReact = {
      Fragment: Symbol.for('react.fragment'),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState(init) {
        const hooks = currentHooks;
        const idx = hooks.cursor++;
        if (!(idx in hooks.states)) hooks.states[idx] = typeof init === 'function' ? init() : init;
        return [hooks.states[idx], (v) => { hooks.states[idx] = typeof v === 'function' ? v(hooks.states[idx]) : v; }];
      },
      useRef(init) {
        const idx = currentHooks.cursor++;
        if (!(idx in currentHooks.refs)) currentHooks.refs[idx] = { current: init };
        return currentHooks.refs[idx];
      },
      useCallback: (fn) => fn,
      useEffect(fn) {
        currentHooks.effects.push(fn);
      },
    };
    env.sandbox.require = (id) => (id === 'react' ? fakeReact : {});
    const sb = env.load(
      'src/client/mobile/locales.js',
      'src/client/mobile/platform.js',
      'src/client/mobile/core.js',
      'src/client/mobile/components.js',
    );
    const mountComponent = (Component, props) => {
      const hooks = { cursor: 0, states: [], refs: [], effects: [], cleanups: [] };
      const render = (nextProps = props) => {
        hooks.cursor = 0;
        hooks.effects = [];
        currentHooks = hooks;
        let tree = Component(nextProps);
        while (tree && typeof tree.type === 'function') {
          tree = tree.type(tree.props);
        }
        currentHooks = null;
        return tree;
      };
      const tree = render(props);
      for (const eff of hooks.effects) {
        const stop = eff();
        if (typeof stop === 'function') hooks.cleanups.push(stop);
      }
      return {
        tree,
        unmount() {
          for (const stop of hooks.cleanups) stop();
          hooks.cleanups = [];
        },
      };
    };
    return { env, sb, mountComponent };
  }

  it('P1: reads ownerRef on click after 1st render, closes owned sheet on unmount, and never closes unrelated null-owned sheet on unmount', () => {
    const { env, sb, mountComponent } = createComponentsEnv();
    const mounted = mountComponent(sb.FileDeliveryActions, {
      actionUrl: 'api/present.open?sessionId=s1&seq=2&index=0',
      available: false,
      pending: false,
    });
    assert.ok(mounted.tree, 'FileDeliveryActions must render even when Host desktop available=false');
    const buttons = mounted.tree.children[0];
    const moreBtn = buttons[1];
    assert.equal(moreBtn.props.disabled, false);

    const card = new env.FakeHTMLElement('div', { 'data-presented-file': 'true' });
    const nameSpan = new env.FakeHTMLElement('span', { class: 'Deliverables_fileName' });
    nameSpan.textContent = 'preview.png';
    const btnEl = new env.FakeHTMLElement('button');
    card.appendChild(nameSpan);
    card.appendChild(btnEl);
    moreBtn.props.onClick({ stopPropagation() {}, currentTarget: btnEl, target: btnEl });

    const sheet = env.doc.body.querySelector('[data-dsha-file-sheet]');
    assert.ok(sheet, 'sheet must open on click');
    const labels = sheet.querySelectorAll('button').map((b) => b.textContent);
    assert.equal(sheet.querySelector('[role="dialog"]').getAttribute('aria-label'), 'preview.png');
    assert.ok(labels.some((l) => /gallery/i.test(l)), 'inferred image filename must include Save to gallery');

    mounted.unmount();
    assert.equal(env.doc.body.querySelector('[data-dsha-file-sheet]'), null, 'unmount must close its own sheet');

    sb.showNativeFileSheet('unrelated.txt', [{ label: 'Keep', run() {} }]);
    assert.ok(env.doc.body.querySelector('[data-dsha-file-sheet]'));
    sb.closeNativeFileSheetFor(null);
    assert.ok(env.doc.body.querySelector('[data-dsha-file-sheet]'), 'closeNativeFileSheetFor(null) must not close an unrelated sheet');
    sb.closeNativeFileSheetFor(undefined);
    assert.equal(env.doc.body.querySelector('[data-dsha-file-sheet]'), null);
  });

  it('A.1: respects pending=true and infers filename/isImage from ReviewTab [data-review-file]', () => {
    const { env, sb, mountComponent } = createComponentsEnv();
    const pendingMount = mountComponent(sb.FileDeliveryActions, {
      actionUrl: 'api/changes.open?sessionId=s2&seq=5&index=0',
      available: true,
      pending: true,
    });
    const pendingButtons = pendingMount.tree.children[0];
    assert.equal(pendingButtons[0].props.disabled, true);
    assert.equal(pendingButtons[0].props['aria-busy'], true);
    assert.equal(pendingButtons[1].props.disabled, true);
    pendingButtons[1].props.onClick({ stopPropagation() {}, currentTarget: new env.FakeHTMLElement('button') });
    assert.equal(env.doc.body.querySelector('[data-dsha-file-sheet]'), null, 'pending buttons must ignore clicks');
    pendingMount.unmount();

    const reviewMount = mountComponent(sb.FileDeliveryActions, {
      actionUrl: 'api/changes.open?sessionId=s2&seq=5&index=0',
      available: false,
      pending: false,
    });
    const reviewRoot = new env.FakeHTMLElement('div', { 'data-changes-review': 'true' });
    const selectorBtn = new env.FakeHTMLElement('button', { 'data-review-file': 'assets/chart.webp', title: 'assets/chart.webp' });
    const triggerEl = new env.FakeHTMLElement('button');
    reviewRoot.appendChild(selectorBtn);
    reviewRoot.appendChild(triggerEl);
    reviewMount.tree.children[0][1].props.onClick({ stopPropagation() {}, currentTarget: triggerEl, target: triggerEl });
    const sheet = env.doc.body.querySelector('[data-dsha-file-sheet]');
    assert.ok(sheet);
    assert.equal(sheet.querySelector('[role="dialog"]').getAttribute('aria-label'), 'chart.webp');
    assert.ok(sheet.querySelectorAll('button').some((b) => /gallery/i.test(b.textContent)));
    reviewMount.unmount();
  });

  it('P1 + P2: installNativeFileActions tracks live stack across overlapping disposes (A->B & B->A), never restores dead face, and ref-counts fallback toast', () => {
    const { env, sb } = createComponentsEnv();
    // Case 1: no initial face, overlap A then B, dispose A then B.
    const stop1 = sb.installNativeFileActions();
    const face1 = env.win.DSHAFileTransfer;
    assert.ok(face1);
    const stop2 = sb.installNativeFileActions();
    const face2 = env.win.DSHAFileTransfer;
    assert.notEqual(face2, face1);

    sb.showComponentsFallbackNotice('Queued');
    assert.ok(env.doc.body.querySelector('[data-mobile-nav="file-share-toast"]'));
    const activeTimer = env.timers.at(-1);
    assert.equal(activeTimer.cleared, false);

    // Disposing A while B is active must preserve face2 AND must NOT wipe B's active toast.
    stop1();
    assert.equal(env.win.DSHAFileTransfer, face2);
    assert.equal(activeTimer.cleared, false, 'disposing older overlapping instance must not cancel active toast timer');
    assert.ok(env.doc.body.querySelector('[data-mobile-nav="file-share-toast"]'), 'toast must survive while B is active');

    // Disposing B (last live instance) clears toast and deletes DSHAFileTransfer instead of restoring dead face1.
    stop2();
    assert.equal(activeTimer.cleared, true, 'final teardown must cancel pending fallback notice timer');
    assert.equal(env.doc.body.querySelector('[data-mobile-nav="file-share-toast"]'), null);
    assert.equal(Object.prototype.hasOwnProperty.call(env.win, 'DSHAFileTransfer'), false, 'must never restore a dead face after last instance disposes');

    // Case 2: pre-existing foreign face X, overlap A then B, dispose B then A -> restores live A then restores X.
    const foreignFace = { foreign: true };
    env.win.DSHAFileTransfer = foreignFace;
    const stopA = sb.installNativeFileActions();
    const faceA = env.win.DSHAFileTransfer;
    const stopB = sb.installNativeFileActions();
    const faceB = env.win.DSHAFileTransfer;
    assert.notEqual(faceB, faceA);
    stopB();
    assert.equal(env.win.DSHAFileTransfer, faceA, 'disposing B first restores still-live A');
    stopA();
    assert.equal(env.win.DSHAFileTransfer, foreignFace, 'disposing last live instance restores pre-existing foreign face');
  });

  it('P8: showNativeFileSheet locks background scroll, traps Tab/Shift+Tab from outside & edges, and restores focus/overflow on Escape', () => {
    const { env, sb } = createComponentsEnv();
    const opener = new env.FakeHTMLElement('button');
    env.doc.body.appendChild(opener);
    opener.focus();
    env.doc.body.style.overflow = 'auto';

    sb.showNativeFileSheet('doc.txt', [
      { label: 'Download', run() {} },
      { label: 'Share', run() {} },
    ]);
    assert.equal(env.doc.body.style.overflow, 'hidden');
    const backdrop = env.doc.body.querySelector('[data-dsha-file-sheet]');
    const panel = backdrop.querySelector('[role="dialog"]');
    const buttons = panel.querySelectorAll('button');
    assert.equal(buttons.length, 3);
    assert.equal(env.doc.activeElement, buttons[0]);

    const outsideWheel = { type: 'wheel', target: backdrop, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    backdrop.dispatchEvent(outsideWheel);
    assert.equal(outsideWheel.defaultPrevented, true);
    const insideWheel = { type: 'wheel', target: buttons[0], defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    backdrop.dispatchEvent(insideWheel);
    assert.equal(insideWheel.defaultPrevented, false);

    const external = new env.FakeHTMLElement('button');
    env.doc.activeElement = external;
    const tabFromOutside = { key: 'Tab', shiftKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    env.dispatchDoc('keydown', tabFromOutside);
    assert.equal(tabFromOutside.defaultPrevented, true);
    assert.equal(env.doc.activeElement, buttons[0]);

    env.doc.activeElement = external;
    const shiftTabFromOutside = { key: 'Tab', shiftKey: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    env.dispatchDoc('keydown', shiftTabFromOutside);
    assert.equal(shiftTabFromOutside.defaultPrevented, true);
    assert.equal(env.doc.activeElement, buttons[2]);

    const tabWrap = { key: 'Tab', shiftKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    env.dispatchDoc('keydown', tabWrap);
    assert.equal(env.doc.activeElement, buttons[0]);

    const esc = { key: 'Escape', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
    env.dispatchDoc('keydown', esc);
    assert.equal(env.doc.body.querySelector('[data-dsha-file-sheet]'), null);
    assert.equal(env.doc.body.style.overflow, 'auto');
    assert.equal(env.doc.activeElement, opener);
  });

  it('P3: mobile-client ref-counts style tags across overlapping apply() calls and cleans stale orphan tags', () => {
    const env = createMinimalEnv(true);
    env.win.getSelection = () => ({ isCollapsed: true, rangeCount: 0 });
    env.win.history = { state: null, pushState() {}, replaceState() {}, back() {} };
    env.sandbox.history = env.win.history;
    env.sandbox.URL = URL;
    env.sandbox.URLSearchParams = URLSearchParams;
    env.sandbox.navigator = { userAgent: 'Mozilla/5.0', maxTouchPoints: 0 };
    env.sandbox.location = { href: 'http://127.0.0.1:3080/', search: '' };
    env.sandbox.MutationObserver = class { observe() {} disconnect() {} };
    env.sandbox.ResizeObserver = class { observe() {} disconnect() {} };
    env.sandbox.require = () => ({});
    const sb = env.load(
      'src/client/mobile/locales.js',
      'src/client/mobile/styles-base.js',
      'src/client/mobile/styles-layout.js',
      'src/client/mobile/styles-compat.js',
      'src/client/mobile/styles-misc.js',
      'src/client/mobile/platform.js',
      'src/client/mobile/core.js',
      'src/client/mobile/components.js',
      'src/client/mobile/effects-shell.js',
      'src/client/mobile/effects-gestures.js',
      'src/client/mobile/effects-composer.js',
      'src/client/mobile/effects-compat.js',
      'src/client/mobile-client.js',
    );
    const plugin = sb.createMobileClient(() => ({}));
    const orphan = new env.FakeHTMLElement('style');
    orphan.dataset.pluginCss = 'spig-dsh-toolkit/mobile.css';
    env.doc.head.appendChild(orphan);

    const makeHostCtx = () => {
      const c = env.makeCtx();
      c.locale = { register: () => () => {}, bind: () => (k) => k };
      c.slots = { inject: () => () => {}, register: () => () => {} };
      c.layout = {};
      c.sessions = {};
      c.inject = () => {};
      return c;
    };
    const ctx1 = makeHostCtx();
    plugin.apply(ctx1);
    assert.equal(orphan.isConnected, false, 'stale orphan style tag must be cleaned up');
    assert.equal(env.doc.head.querySelectorAll('style[data-plugin-css="spig-dsh-toolkit/mobile.css"]').length, 1);

    const ctx2 = makeHostCtx();
    plugin.apply(ctx2);
    assert.equal(env.doc.head.querySelectorAll('style[data-plugin-css="spig-dsh-toolkit/mobile.css"]').length, 2, 'overlapping apply must NOT remove active style tag of another instance');

    sb.showComponentsFallbackNotice('Still active');
    ctx1.dispose();
    assert.equal(env.doc.head.querySelectorAll('style[data-plugin-css="spig-dsh-toolkit/mobile.css"]').length, 1);
    assert.ok(env.doc.body.querySelector('[data-mobile-nav="file-share-toast"]'), 'notice survives while another instance is active');

    ctx2.dispose();
    assert.equal(env.doc.head.querySelectorAll('style[data-plugin-css="spig-dsh-toolkit/mobile.css"]').length, 0);
    assert.equal(env.doc.body.querySelector('[data-mobile-nav="file-share-toast"]'), null, 'notice cleared once last instance disposes');
  });

  it('effects-gestures: closeDrawerAnimated captures/restores pre-existing inline transform/transition and revealDrawerContent preserves untouched content-visibility', () => {
    const env = createMinimalEnv(false);
    const frame = new env.FakeHTMLElement('div', { 'data-mobile-nav': 'frame' });
    const drawer = new env.FakeHTMLElement('aside', { 'data-mobile-nav': 'drawer' });
    const otherDrawer = new env.FakeHTMLElement('aside', { 'data-mobile-nav': 'drawer' });
    drawer.style.setProperty('transform', 'translateZ(0)', '');
    drawer.style.setProperty('transition', 'opacity 100ms linear', '');
    drawer.style.setProperty('content-visibility', 'auto', '');
    otherDrawer.style.setProperty('content-visibility', 'auto', '');
    frame.appendChild(drawer);
    env.doc.body.appendChild(frame);

    const sb = env.load(
      'src/client/mobile/platform.js',
      'src/client/mobile/core.js',
      'src/client/mobile/effects-gestures.js',
    );
    let activeDrawer = drawer;
    sb.getFrame = () => frame;
    sb.getDrawer = () => activeDrawer;
    let toggled = 0;
    const fakeCtx = { layout: { toggleSidebar() { toggled += 1; } } };
    const core = sb.createSidebarSwipeCore(null);
    const started = core.closeDrawerAnimated(fakeCtx);
    assert.equal(started, true);
    assert.match(drawer.style.getPropertyValue('transform'), /translateX\(-/);
    assert.match(drawer.style.getPropertyValue('transition'), /transform /);

    for (const t of env.timers) {
      if (!t.cleared) t.fn();
    }
    assert.equal(toggled, 1);
    assert.equal(drawer.style.getPropertyValue('transform'), 'translateZ(0)');
    assert.equal(drawer.style.getPropertyValue('transition'), 'opacity 100ms linear');
    assert.equal(drawer.style.getPropertyValue('content-visibility'), 'auto', 'untouched inline content-visibility must never be erased');

    // Now exercise armOpenFollow -> swap activeDrawer -> revealDrawerContent: must restore drawer1 and NOT strip otherDrawer's untouched content-visibility.
    env.flip(true);
    frame.setAttribute('data-sidebar-collapsed', '');
    const hostCtx = env.makeCtx();
    hostCtx.layout = fakeCtx.layout;
    const stopSwipe = core.install(hostCtx);
    const bodyTarget = new env.FakeHTMLElement('div');
    frame.appendChild(bodyTarget);
    env.dispatchDoc('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 200, timeStamp: 1000, target: bodyTarget });
    env.dispatchDoc('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 80, clientY: 202, timeStamp: 1030, target: bodyTarget });
    // Swap drawer before the reveal RAF fires.
    activeDrawer = otherDrawer;
    for (let pass = 0; pass < 3; pass += 1) {
      for (const t of [...env.timers]) {
        if (!t.cleared) { t.cleared = true; t.fn(); }
      }
    }
    assert.equal(drawer.style.getPropertyValue('content-visibility'), 'auto', 'armOpenFollow drawer restores its original content-visibility');
    assert.equal(otherDrawer.style.getPropertyValue('content-visibility'), 'auto', 'unrelated drawer never touched by setDrawerProp must keep its inline content-visibility');
    stopSwipe();
  });
});
