import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  HOST_FILES_LIST_PATH,
  crumbsFor,
  listHostDirectory,
  handleHostFilesList,
  installHostFilePickerRoute,
} from '../src/components/mobile/host-file-picker.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Mobile host file picker — host route & directory listing', () => {
  it('lists directories first then files, builds crumbs, and rejects relative or non-directory paths', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'mobile-hfp-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'z-folder'));
    await mkdir(join(dir, 'a-folder'));
    await writeFile(join(dir, 'b.txt'), 'hello');
    await writeFile(join(dir, 'a.txt'), 'world');

    const res = await listHostDirectory(dir);
    assert.equal(res.path, path.resolve(dir));
    assert.equal(res.directoriesOnly, false);
    assert.equal(res.truncated, false);
    assert.deepEqual(res.entries, [
      { name: 'a-folder', type: 'directory' },
      { name: 'z-folder', type: 'directory' },
      { name: 'a.txt', type: 'file' },
      { name: 'b.txt', type: 'file' },
    ]);
    assert.ok(crumbsFor(dir).length >= 2);
    assert.equal(crumbsFor(dir).at(-1).path, path.resolve(dir));

    await assert.rejects(() => listHostDirectory('relative/path'), /must be absolute/);
    await assert.rejects(() => listHostDirectory(join(dir, 'a.txt')), /not a directory/);
  });

  it('enforces browser-owner admission and returns no-store JSON on GET /api/mobile-nav.host-files.list', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'mobile-hfp-http-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'note.md'), '# hi');

    const browserPeer = { principal: { kind: 'owner' } };
    const apiOwnerPeer = { principal: { kind: 'owner' } };
    let registered = null;
    let disposed = false;
    let admitPeer = apiOwnerPeer;
    const connection = {
      browserPeer,
      admit: () => ({ peer: admitPeer }),
      fetch: {
        register(route) {
          registered = route;
          return () => { disposed = true; registered = null; };
        },
      },
    };
    let cleanup = null;
    const scope = {
      get: (k) => (k === 'connection' ? connection : undefined),
      effect: (fn) => { cleanup = fn(); },
    };
    installHostFilePickerRoute({ inject: (_deps, fn) => fn(scope) });
    assert.ok(registered);
    assert.equal(registered.path, HOST_FILES_LIST_PATH);
    assert.deepEqual(registered.methods, ['GET']);

    const url = `http://127.0.0.1:3080${HOST_FILES_LIST_PATH}?path=${encodeURIComponent(dir)}`;
    const forbidden = await registered.fetch(new Request(url, { method: 'GET' }));
    assert.equal(forbidden.status, 403);

    admitPeer = browserPeer;
    const ok = await registered.fetch(new Request(url, { method: 'GET' }));
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = await ok.json();
    assert.equal(body.entries.length, 1);
    assert.equal(body.entries[0].name, 'note.md');

    const bad = await handleHostFilesList(scope, new Request(`http://127.0.0.1:3080${HOST_FILES_LIST_PATH}?path=relative`));
    assert.equal(bad.status, 400);

    cleanup();
    assert.equal(disposed, true);
  });
});

describe('Mobile host file picker — client path helpers & paperclip actions', () => {
  function loadComponents({ touch = true, fetchImpl } = {}) {
    const timers = [];
    const stateValues = [];
    let stateCursor = 0;
    const refs = [];
    let refCursor = 0;
    const effects = [];
    const React = {
      Fragment: Symbol('Fragment'),
      createElement(type, props, ...children) {
        return { type, props: props || {}, children };
      },
      useState(init) {
        const idx = stateCursor++;
        if (!(idx in stateValues)) stateValues[idx] = init;
        return [stateValues[idx], (v) => { stateValues[idx] = typeof v === 'function' ? v(stateValues[idx]) : v; }];
      },
      useRef(init) {
        const idx = refCursor++;
        if (!(idx in refs)) refs[idx] = { current: init };
        return refs[idx];
      },
      useEffect(fn) { effects.push(fn); },
    };
    const sandbox = {
      console,
      Date,
      Math,
      BigInt,
      Promise,
      Object,
      Array,
      String,
      Number,
      Set,
      Map,
      RegExp,
      Error,
      isFinite,
      encodeURIComponent,
      window: {
        matchMedia(query) {
          return { matches: query.includes('coarse') ? touch : !touch };
        },
      },
      fetch: fetchImpl,
      setTimeout(fn, ms) {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry;
      },
      clearTimeout(entry) {
        if (entry) entry.cleared = true;
      },
      globalThis: null,
      React,
      IconPaperclip: () => null,
    };
    sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(readFileSync(join(ROOT, 'src/client/mobile/locales.js'), 'utf8'), ctx, { filename: 'locales.js' });
    vm.runInContext(readFileSync(join(ROOT, 'src/client/mobile/components.js'), 'utf8'), ctx, { filename: 'components.js' });
    return { ctx, timers, effects, resetRender() { stateCursor = 0; refCursor = 0; effects.length = 0; }, stateValues };
  }

  it('preserves path join, parent, absolute, mention, mtime, and sort semantics', () => {
    const { ctx } = loadComponents();
    assert.equal(ctx.hostPickerJoinPath('D:\\Projetos', 'a.txt'), 'D:\\Projetos\\a.txt');
    assert.equal(ctx.hostPickerJoinPath('/home/u', 'a.txt'), '/home/u/a.txt');
    assert.equal(ctx.hostPickerJoinPath('.', 'a.txt'), 'a.txt');
    assert.equal(ctx.hostPickerParentOf('D:\\Projetos\\app'), 'D:\\Projetos');
    assert.equal(ctx.hostPickerParentOf('D:\\Projetos'), 'D:\\');
    assert.equal(ctx.hostPickerParentOf('D:\\'), undefined);
    assert.equal(ctx.hostPickerParentOf('/tmp/a'), '/tmp');
    assert.equal(ctx.hostPickerParentOf('/tmp'), '/');
    assert.equal(ctx.hostPickerParentOf('/'), undefined);
    assert.equal(ctx.hostPickerIsAbsolutePath('C:\\a'), true);
    assert.equal(ctx.hostPickerIsAbsolutePath('/etc'), true);
    assert.equal(ctx.hostPickerIsAbsolutePath('src/a.js'), false);
    assert.equal(ctx.hostPickerMentionOf('src/a.js'), '@src/a.js');
    assert.equal(ctx.hostPickerMentionOf('D:\\My Docs\\a.txt'), '@"D:\\My Docs\\a.txt"');
    assert.equal(ctx.hostPickerMtimeOf('1:2:3:1700000000000000000:0'), 1700000000000);
    const sorted = ctx.hostPickerSortRows([
      { name: 'old.txt', type: 'file', mtime: 100 },
      { name: 'zdir', type: 'directory' },
      { name: 'new.txt', type: 'file', mtime: 500 },
      { name: 'adir', type: 'directory' },
    ]);
    assert.deepEqual(sorted.map((r) => r.name), ['adir', 'zdir', 'new.txt', 'old.txt']);
  });

  it('offers Host file after both uploads and opens the modal without holding', () => {
    const env = loadComponents();
    const { ctx } = env;
    class Node extends EventTarget {
      dataset = {}; style = {}; children = []; isConnected = true;
      append(...items) { this.children.push(...items); }
      setAttribute() {}
      remove() { this.isConnected = false; }
      getBoundingClientRect() { return { top: 300, left: 10, bottom: 320, width: 100, height: 120 }; }
    }
    ctx.document = Object.assign(new EventTarget(), { createElement: () => new Node(), body: new Node() });
    Object.assign(ctx.window, { innerHeight: 640, innerWidth: 360, setTimeout: ctx.setTimeout,
      clearTimeout: ctx.clearTimeout, addEventListener() {}, removeEventListener() {} });
    ctx.requestAnimationFrame = () => 1;
    ctx.cancelAnimationFrame = () => {};
    vm.runInContext(readFileSync(join(ROOT, 'src/client/mobile/effects-composer.js'), 'utf8'), ctx);
    const button = ctx.ComposerFileButton({ sessionId: 's1' });
    const trigger = new Node();
    button.props.ref?.(trigger);
    button.props.onPointerDown?.({ button: 0, currentTarget: trigger });
    assert.equal(env.timers.length, 0);
    vm.runInContext('filePickerOpenSheet', ctx)(vm.runInContext('key => MOBILE_EN_LOCALE[key]', ctx), trigger, () => 's1');
    const [backdrop] = ctx.document.body.children;
    const rows = backdrop.children[0].children;
    assert.deepEqual(rows.map(row => row.children[1].textContent), ['Upload image', 'Upload attachment', 'Host file']);
    rows[2].dispatchEvent(new Event('click'));
    assert.equal(backdrop.isConnected, false);
    env.resetRender();
    const modal = ctx.ComposerFileButton({ sessionId: 's1' }).children[1];
    assert.equal(modal.type, ctx.HostFilePickerModal);
    assert.equal(modal.props.open, true);
  });

  it('still opens the host picker directly on desktop click but ignores a hold', () => {
    const env = loadComponents({ touch: false });
    const { props } = env.ctx.ComposerFileButton({});
    props.onPointerDown({ button: 0 });
    env.timers[0].fn();
    props.onPointerUp();
    props.onClick({});
    env.resetRender();
    assert.equal(env.ctx.ComposerFileButton({}).type, 'button');
    props.onClick({});
    env.resetRender();
    assert.equal(env.ctx.ComposerFileButton({}).children[1].type, env.ctx.HostFilePickerModal);
  });
});
