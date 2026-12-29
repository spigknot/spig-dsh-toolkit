import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  HTTP_COMPRESSION_PATH,
  DEFAULT_COMPRESSION_LEVEL,
  DEFAULT_COMPRESSION_THRESHOLD_BYTES,
  resolvePatchPath,
  readLiveHttpCompression,
  readPatchHttpCompression,
  updatePatchHttpCompression,
  readHttpCompressionStatus,
  setHttpCompressionEnabled,
  handleHttpCompressionRequest,
  installHttpCompressionRoute,
} from '../src/components/mobile/http-compression.js';
import { installMobileHost } from '../src/components/mobile/runtime.js';

function makeCtx(services = {}) {
  return {
    get: (name) => services[name],
  };
}

function makeOwnerConnection(owner = true) {
  const browserPeer = { principal: { kind: 'owner' }, signal: { aborted: false } };
  return {
    browserPeer,
    admit: () => (owner ? { peer: browserPeer } : { peer: { principal: { kind: 'guest' }, signal: { aborted: false } } }),
  };
}

function makeRequest(method, { body, origin = 'http://127.0.0.1:50544', host = '127.0.0.1:50544' } = {}) {
  const headers = new Headers();
  if (host) headers.set('host', host);
  if (origin) headers.set('origin', origin);
  if (body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`http://${host}${HTTP_COMPRESSION_PATH}`, {
    method,
    headers,
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

describe('Mobile HTTP compression — pure helpers', () => {
  it('resolves patch path from profileContext.patchPath, profileContext.dir, or configEditor.documentPath', () => {
    assert.equal(resolvePatchPath(makeCtx({ profileContext: { patchPath: '/p/cordis.patch.yml' } })), '/p/cordis.patch.yml');
    assert.equal(resolvePatchPath(makeCtx({ profileContext: { dir: '/p/web' } })), join('/p/web', 'cordis.patch.yml'));
    assert.equal(resolvePatchPath(makeCtx({ configEditor: { documentPath: '/e/cordis.patch.yml' } })), '/e/cordis.patch.yml');
    assert.equal(resolvePatchPath(makeCtx({})), null);
  });

  it('reads live WebServer compression state and preserves config.port=0 and tls', () => {
    const on = readLiveHttpCompression(makeCtx({
      webServer: {
        config: {
          host: '127.0.0.1',
          port: 0,
          tls: { certFile: '/c.pem', keyFile: '/k.pem' },
          compression: 'gzip',
          compressionLevel: 4,
          compressionThresholdBytes: 2048,
        },
        port: 54321,
        gzip: () => {},
      },
    }));
    assert.equal(on.active, true);
    assert.equal(on.level, 4);
    assert.equal(on.thresholdBytes, 2048);
    assert.deepEqual(on.liveConfig, {
      host: '127.0.0.1',
      port: 0,
      tls: { certFile: '/c.pem', keyFile: '/k.pem' },
    });

    const off = readLiveHttpCompression(makeCtx({
      webServer: {
        config: { host: '127.0.0.1', port: 3080, compression: 'none' },
        gzip: undefined,
      },
    }));
    assert.equal(off.active, false);
    assert.equal(off.level, DEFAULT_COMPRESSION_LEVEL);
    assert.equal(off.thresholdBytes, DEFAULT_COMPRESSION_THRESHOLD_BYTES);
    assert.deepEqual(off.liveConfig, { host: '127.0.0.1', port: 3080 });

    const absent = readLiveHttpCompression(makeCtx({}));
    assert.equal(absent.active, null);
    assert.equal(absent.liveConfig, null);
  });

  it('updates existing webserver entry while preserving comments, !!js tags, host/port, and custom level/threshold', () => {
    const raw = [
      '# Top comment',
      '- id: custom-expr',
      '  config:',
      '    fn: !!js "() => 1"',
      '# Webserver section',
      '- id: webserver',
      '  config:',
      "    host: '127.0.0.1'",
      '    port: 0',
      '',
    ].join('\n');

    const enabledYaml = updatePatchHttpCompression(raw, true);
    assert.match(enabledYaml, /# Top comment/);
    assert.match(enabledYaml, /# Webserver section/);
    assert.match(enabledYaml, /!!js/);
    assert.match(enabledYaml, /compression: gzip/);
    assert.match(enabledYaml, /compressionLevel: 1/);
    assert.match(enabledYaml, /compressionThresholdBytes: 1024/);
    assert.deepEqual(readPatchHttpCompression(enabledYaml), {
      configured: true,
      hasOverride: true,
      level: 1,
      thresholdBytes: 1024,
    });

    const disabledYaml = updatePatchHttpCompression(enabledYaml, false);
    assert.match(disabledYaml, /compression: none/);
    assert.match(disabledYaml, /# Top comment/);
    assert.deepEqual(readPatchHttpCompression(disabledYaml), {
      configured: false,
      hasOverride: true,
      level: 1,
      thresholdBytes: 1024,
    });
  });

  it('preserves CRLF line endings and adds dynamic !!js ctx.webStartup webserver entry without pinning liveConfig host/port', () => {
    const raw = '- id: ui-theme\r\n  config:\r\n    preference: dark\r\n';
    const next = updatePatchHttpCompression(raw, true, {
      liveConfig: { host: '127.0.0.1', port: 50604 },
    });
    assert.equal(next.includes('\r\n'), true);
    assert.equal(readPatchHttpCompression(next).configured, true);
    assert.match(next, /host: !!js .*ctx\.webStartup\?\.host/);
    assert.match(next, /port: !!js .*ctx\.webStartup\?\.port/);
    assert.match(next, /tls: !!js .*ctx\.webStartup\?\.tls/);
    assert.doesNotMatch(next, /50604/);
  });

  it('handles comment-only cordis.patch.yml without failing and keeps comments', () => {
    const raw = '# user profile patch\n';
    const next = updatePatchHttpCompression(raw, true);
    assert.match(next, /# user profile patch/);
    assert.equal(readPatchHttpCompression(next).configured, true);
    assert.match(next, /host: !!js .*ctx\.webStartup\?\.host/);
  });
});

describe('Mobile HTTP compression — host route & persistence', () => {
  it('reads status, toggles ON/OFF atomically, and sets restartRequired accurately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spig-mobile-gzip-'));
    const patchPath = join(dir, 'cordis.patch.yml');
    await writeFile(patchPath, "- id: webserver\n  config:\n    host: '127.0.0.1'\n    port: 0\n", 'utf8');
    try {
      const ctx = makeCtx({
        connection: makeOwnerConnection(true),
        profileContext: { patchPath },
        webServer: { config: { host: '127.0.0.1', port: 0, compression: 'none' }, gzip: undefined },
      });

      const initialRes = await handleHttpCompressionRequest(ctx, makeRequest('GET'));
      assert.equal(initialRes.status, 200);
      assert.equal(initialRes.headers.get('cache-control'), 'no-store');
      const initial = await initialRes.json();
      assert.deepEqual(initial, {
        available: true,
        active: false,
        configured: false,
        restartRequired: false,
        level: 1,
        thresholdBytes: 1024,
      });

      // Enable gzip -> running host is still off, so restartRequired must be true
      const enableRes = await handleHttpCompressionRequest(ctx, makeRequest('POST', { body: { enabled: true } }));
      assert.equal(enableRes.status, 200);
      const enabled = await enableRes.json();
      assert.equal(enabled.active, false);
      assert.equal(enabled.configured, true);
      assert.equal(enabled.restartRequired, true);
      const onDiskAfterEnable = await readFile(patchPath, 'utf8');
      assert.match(onDiskAfterEnable, /compression: gzip/);

      // Disable gzip again -> matches running host (off), so restartRequired clears
      const disableRes = await handleHttpCompressionRequest(ctx, makeRequest('POST', { body: { enabled: false } }));
      assert.equal(disableRes.status, 200);
      const disabled = await disableRes.json();
      assert.equal(disabled.active, false);
      assert.equal(disabled.configured, false);
      assert.equal(disabled.restartRequired, false);
      const onDiskAfterDisable = await readFile(patchPath, 'utf8');
      assert.match(onDiskAfterDisable, /compression: none/);

      // Simulate restarted host with active=true, then toggle OFF -> restartRequired must be true
      const restartedCtx = makeCtx({
        connection: makeOwnerConnection(true),
        profileContext: { patchPath },
        webServer: { config: { host: '127.0.0.1', port: 0, compression: 'gzip' }, gzip: () => {} },
      });
      await setHttpCompressionEnabled(restartedCtx, true);
      const synced = await readHttpCompressionStatus(restartedCtx);
      assert.equal(synced.active, true);
      assert.equal(synced.configured, true);
      assert.equal(synced.restartRequired, false);

      const turnedOff = await setHttpCompressionEnabled(restartedCtx, false);
      assert.equal(turnedOff.active, true);
      assert.equal(turnedOff.configured, false);
      assert.equal(turnedOff.restartRequired, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces owner auth, same-origin on POST, body validation, and method allowlist', async () => {
    const ctx = makeCtx({ connection: makeOwnerConnection(true) });
    const guestCtx = makeCtx({ connection: makeOwnerConnection(false) });

    assert.equal((await handleHttpCompressionRequest(guestCtx, makeRequest('GET'))).status, 403);
    assert.equal((await handleHttpCompressionRequest(ctx, makeRequest('POST', { origin: 'https://evil.example', body: { enabled: true } }))).status, 403);
    assert.equal((await handleHttpCompressionRequest(ctx, makeRequest('POST', { body: 'not-json' }))).status, 400);
    assert.equal((await handleHttpCompressionRequest(ctx, makeRequest('POST', { body: { enabled: 'yes' } }))).status, 400);
    assert.equal((await handleHttpCompressionRequest(ctx, makeRequest('POST', { body: 'x'.repeat(20_000) }))).status, 413);
    assert.equal((await handleHttpCompressionRequest(ctx, makeRequest('PUT'))).status, 405);

    const unavailable = await handleHttpCompressionRequest(ctx, makeRequest('GET'));
    assert.equal(unavailable.status, 200);
    assert.equal((await unavailable.json()).available, false);

    const saveUnavailable = await handleHttpCompressionRequest(ctx, makeRequest('POST', { body: { enabled: true } }));
    assert.equal(saveUnavailable.status, 503);
  });

  it('registers and disposes /api/mobile-nav.http-compression via installMobileHost', () => {
    const registered = [];
    const disposed = [];
    const scope = {
      get: (name) => (name === 'connection' ? {
        fetch: {
          register(def) {
            registered.push(def.path);
            return () => disposed.push(def.path);
          },
        },
      } : undefined),
      effect(fn) {
        const off = fn();
        if (typeof off === 'function') cleanups.push(off);
      },
    };
    const cleanups = [];
    const fakeCtx = {
      inject(deps, fn) {
        if (deps.includes('connection') && deps.includes('connection.authentication')) {
          fn(scope);
        }
      },
    };
    installMobileHost(fakeCtx);
    assert.equal(registered.includes(HTTP_COMPRESSION_PATH), true);
    for (const fn of cleanups) fn();
    assert.equal(disposed.includes(HTTP_COMPRESSION_PATH), true);
  });

  it('installHttpCompressionRoute skips safely when connection.fetch.register is absent', () => {
    installHttpCompressionRoute({
      inject(_deps, fn) { fn({ get: () => ({}) }); },
    });
  });
});

describe('Mobile settings tab — client registration and restart warning UI', () => {
  function loadMobileClientFactory() {
    const root = process.cwd();
    const parts = [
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
    ];
    const noop = () => {};
    class NoopObserver { observe() {} disconnect() {} unobserve() {} }
    const makeEl = (tag = 'div') => ({
      tagName: tag.toUpperCase(),
      dataset: {},
      style: { setProperty: noop, removeProperty: noop },
      classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
      setAttribute: noop,
      getAttribute: () => null,
      removeAttribute: noop,
      hasAttribute: () => false,
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild(n) { return n; },
      remove: noop,
    });
    const fakeDocument = {
      head: makeEl('head'),
      body: makeEl('body'),
      documentElement: makeEl('html'),
      createElement: makeEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: noop,
      removeEventListener: noop,
    };
    const fakeWindow = {
      document: fakeDocument,
      location: { href: 'http://127.0.0.1:50544/', search: '' },
      navigator: { userAgent: 'node-test', maxTouchPoints: 0 },
      matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop }),
      addEventListener: noop,
      removeEventListener: noop,
      innerWidth: 1280,
      innerHeight: 800,
    };
    const sandbox = {
      console,
      window: fakeWindow,
      document: fakeDocument,
      location: fakeWindow.location,
      navigator: fakeWindow.navigator,
      MutationObserver: NoopObserver,
      ResizeObserver: NoopObserver,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: noop,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      globalThis: {},
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    for (const rel of parts) {
      vm.runInContext(readFileSync(join(root, rel), 'utf8'), sandbox, { filename: rel });
    }
    return sandbox;
  }

  function createTinyReact() {
    const states = [];
    const refs = [];
    const effects = [];
    let stateCursor = 0;
    let refCursor = 0;
    const React = {
      Fragment: Symbol.for('react.fragment'),
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children: children.flat() };
      },
      useState(initial) {
        const idx = stateCursor++;
        if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
        const setState = (next) => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next;
        };
        return [states[idx], setState];
      },
      useRef(initial) {
        const idx = refCursor++;
        if (!(idx in refs)) refs[idx] = { current: initial };
        return refs[idx];
      },
      useCallback(fn) { return fn; },
      useEffect(fn) { effects.push(fn); },
    };
    function render(Comp, props) {
      stateCursor = 0;
      refCursor = 0;
      effects.length = 0;
      return Comp(props);
    }
    async function flushEffects() {
      const list = effects.splice(0);
      for (const fn of list) fn();
      await new Promise((r) => setTimeout(r, 0));
    }
    return { React, render, flushEffects };
  }

  function findNode(tree, predicate) {
    if (!tree || typeof tree !== 'object') return null;
    if (predicate(tree)) return tree;
    if (typeof tree.type === 'function') {
      const rendered = tree.type(tree.props);
      const found = findNode(rendered, predicate);
      if (found) return found;
    }
    if (Array.isArray(tree.children)) {
      for (const child of tree.children) {
        const found = findNode(child, predicate);
        if (found) return found;
      }
    }
    return null;
  }

  it('registers the Mobile tab, toggles HTTP compression, and shows the restart warning on change', async () => {
    const sandbox = loadMobileClientFactory();
    const { React, render, flushEffects } = createTinyReact();
    let fetchMode = { available: true, active: false, configured: false, restartRequired: false, level: 1, thresholdBytes: 1024 };
    const calls = [];
    sandbox.fetch = async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (init?.method === 'POST') {
        const enabled = Boolean(JSON.parse(init.body).enabled);
        fetchMode = {
          ...fetchMode,
          configured: enabled,
          restartRequired: fetchMode.active !== enabled,
        };
      }
      return { ok: true, status: 200, json: async () => fetchMode };
    };

    const mobileMod = sandbox.createMobileClient((name) => (name === 'react' ? React : null));
    const registeredTabs = [];
    const registeredLocales = new Map();
    const cleanups = [];
    const ctx = {
      locale: {
        register(ns, dict) {
          registeredLocales.set(ns, dict);
          return () => registeredLocales.delete(ns);
        },
        bind(ns) {
          return (key) => registeredLocales.get(ns)?.['pt-BR']?.[key] ?? key;
        },
      },
      get: () => undefined,
      inject: () => {},
      slots: { register: () => () => {} },
      effect(fn) {
        const off = fn();
        if (typeof off === 'function') cleanups.push(off);
      },
    };
    const host = {
      registerSettingsTab(tab) {
        registeredTabs.push(tab);
        return () => {
          const i = registeredTabs.indexOf(tab);
          if (i >= 0) registeredTabs.splice(i, 1);
        };
      },
    };

    mobileMod.apply(ctx, host);
    assert.equal(registeredTabs.length, 1);
    assert.equal(registeredTabs[0].id, 'mobile');
    assert.equal(registeredTabs[0].label, 'Mobile');
    assert.equal(registeredLocales.has('settings.spigMobile'), true);

    const Page = registeredTabs[0].component;
    const props = registeredTabs[0].inject();

    // Initial render triggers GET and shows switch OFF without restart notice
    render(Page, props);
    await flushEffects();
    let tree = render(Page, props);
    assert.equal(calls[0].url, HTTP_COMPRESSION_PATH);
    assert.equal(calls[0].method, 'GET');
    const toggleBtn = findNode(tree, (n) => n.props?.['data-spig-mobile-http-compression'] === '1');
    assert.ok(toggleBtn, 'HTTP compression switch must render');
    assert.equal(toggleBtn.props['aria-checked'], false);
    assert.equal(findNode(tree, (n) => n.props?.['data-spig-mobile-restart-notice'] === '1'), null);

    // Click switch to turn ON -> POST { enabled: true } and show restart notice
    await toggleBtn.props.onClick();
    tree = render(Page, props);
    assert.equal(calls[1].method, 'POST');
    assert.deepEqual(calls[1].body, { enabled: true });
    const noticeOn = findNode(tree, (n) => n.props?.['data-spig-mobile-restart-notice'] === '1');
    assert.ok(noticeOn, 'restart notice must appear after enabling');
    assert.match(String(noticeOn.children[0]), /Reinicie o DSH/i);

    // Simulate restarted host with active=true, then click switch to turn OFF -> restart notice appears
    fetchMode = { available: true, active: true, configured: true, restartRequired: false, level: 1, thresholdBytes: 1024 };
    const toggleOffBtn = findNode(tree, (n) => n.props?.['data-spig-mobile-http-compression'] === '1');
    await toggleOffBtn.props.onClick();
    tree = render(Page, props);
    assert.equal(calls[2].method, 'POST');
    assert.deepEqual(calls[2].body, { enabled: false });
    const noticeOff = findNode(tree, (n) => n.props?.['data-spig-mobile-restart-notice'] === '1');
    assert.ok(noticeOff, 'restart notice must appear after disabling');
    assert.match(String(noticeOff.children[0]), /Reinicie o DSH/i);

    // Dispose cleans up the settings tab and settings locale
    while (cleanups.length) cleanups.pop()();
    assert.equal(registeredTabs.length, 0);
    assert.equal(registeredLocales.has('settings.spigMobile'), false);
  });
});
