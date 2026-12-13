import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();

function loadMobileCoreSandbox(extraGlobals = {}) {
  const localesSrc = readFileSync(join(ROOT, 'src', 'client', 'mobile', 'locales.js'), 'utf8');
  const platformSrc = readFileSync(join(ROOT, 'src', 'client', 'mobile', 'platform.js'), 'utf8');
  const coreSrc = readFileSync(join(ROOT, 'src', 'client', 'mobile', 'core.js'), 'utf8');
  const fakeReact = {
    createElement(type, props, ...children) {
      return { $$type: type, props: props ?? null, children };
    },
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    AbortController,
    Blob,
    Uint8Array,
    URL,
    File: globalThis.File ?? class FakeFile {
      constructor(parts, name, opts = {}) {
        this.parts = parts;
        this.name = name;
        this.type = opts.type ?? '';
        this.size = parts.reduce((n, p) => n + (p?.byteLength ?? p?.length ?? 0), 0);
      }
    },
    require(spec) {
      if (spec === 'react') return fakeReact;
      throw new Error(`module not found: ${spec}`);
    },
    ...extraGlobals,
  };
  vm.createContext(sandbox);
  const exportConsts = `
    globalThis.__consts = { MIN_SCALE, MAX_SCALE, DOUBLE_TAP_SCALE };
  `;
  vm.runInContext(`${localesSrc}\n${platformSrc}\n${coreSrc}\n${exportConsts}`, sandbox);
  return { sandbox, fakeReact, consts: sandbox.__consts };
}

describe('Mobile client — pure core (DOM-free)', () => {
  it('reconciler-core coalesces via rAF, routes by scopes, isolates task errors, and cancels rAF on deactivate', () => {
    const { sandbox } = loadMobileCoreSandbox();
    let rafId = 0;
    const rafQueue = new Map();
    const cancelled = [];
    const requestFrame = (cb) => {
      const id = ++rafId;
      rafQueue.set(id, cb);
      return () => { cancelled.push(id); rafQueue.delete(id); };
    };
    const runs = [];
    const reconciler = sandbox.createReconcilerCore({ requestFrame });
    reconciler.register({
      name: 'tree-task',
      scopes: ['*'],
      ensure() { runs.push('tree'); },
    });
    reconciler.register({
      name: 'text-task',
      scopes: ['*', 'characterData'],
      ensure() { runs.push('text'); },
    });
    reconciler.register({
      name: 'throwing-task',
      scopes: ['*'],
      ensure() { throw new Error('boom'); },
    });
    reconciler.activate();
    // Initial activate runs all tasks (including error isolation for throwing-task)
    assert.deepEqual(runs, ['tree', 'text']);
    runs.length = 0;

    // Scoped characterData notification coalesces into 1 rAF and runs only text-task
    reconciler.note(['characterData']);
    reconciler.note(['characterData']);
    assert.equal(rafQueue.size, 1);
    for (const cb of [...rafQueue.values()]) { rafQueue.clear(); cb(); }
    assert.deepEqual(runs, ['text']);

    // Schedule another frame then deactivate before it fires
    reconciler.note(['*']);
    assert.equal(rafQueue.size, 1);
    reconciler.deactivate();
    assert.equal(rafQueue.size, 0);
    assert.equal(cancelled.length, 1);
  });

  it('prototype-focus-shadow handles multiple guards, out-of-order disposal, and exact restoration', () => {
    const calls = [];
    function origFocus() { calls.push('orig'); }
    function FakeInput() {}
    FakeInput.prototype.focus = origFocus;
    const { sandbox } = loadMobileCoreSandbox({ HTMLInputElement: FakeInput });
    const d1 = sandbox.shadowFocus(() => true);
    const d2 = sandbox.shadowFocus(() => false);
    assert.notEqual(FakeInput.prototype.focus, origFocus);
    FakeInput.prototype.focus.call({});
    assert.deepEqual(calls, []);
    // Dispose out of order (d1 first, d2 still active)
    d1();
    d1(); // idempotent double dispose
    assert.notEqual(FakeInput.prototype.focus, origFocus);
    // Rule 2 allows focus
    FakeInput.prototype.focus.call({});
    assert.deepEqual(calls, ['orig']);
    // Dispose last guard -> exact pointer restoration
    d2();
    assert.equal(FakeInput.prototype.focus, origFocus);
  });

  it('image-zoom-core clamps scale/pan and computes pinch & double-tap transforms', () => {
    const { sandbox, consts } = loadMobileCoreSandbox();
    assert.equal(sandbox.clampScale(0.2), consts.MIN_SCALE);
    assert.equal(sandbox.clampScale(99), consts.MAX_SCALE);
    const id = sandbox.identityZoom();
    assert.equal(id.scale, 1);
    const zoomed = sandbox.doubleTapTarget(id);
    assert.equal(zoomed.scale, consts.DOUBLE_TAP_SCALE);
    const reset = sandbox.doubleTapTarget(zoomed);
    assert.equal(reset.scale, 1);
  });

  it('composer-clearance and question-fullscreen compute occlusion and state transitions', () => {
    const { sandbox } = loadMobileCoreSandbox();
    const occluded = sandbox.composerOccludedPx({
      visibleHeight: 200,
      headerBottom: 60,
      seatHeight: 160,
      seatBottom: 200,
      scrollY: 0,
      offsetTop: 0,
    });
    assert.equal(occluded, 20);
    assert.equal(sandbox.nextComposerTight(false, 20), true);
    assert.equal(sandbox.nextComposerTight(true, 0), false);
    const band = sandbox.questionBandPx({ visibleHeight: 400, headerHeight: 48, frameBottom: 380, seatBottom: 390, framePadding: 8 });
    assert.equal(typeof band.bandPx, 'number');
    assert.ok(band.bandPx > 0);
    assert.equal(typeof sandbox.nextQuestionFull(false, true, band.bandPx, 200), 'boolean');
  });

  it('attachment-mention-core builds, filters, and serializes @ mention candidates', () => {
    const { sandbox } = loadMobileCoreSandbox();
    const drafts = sandbox.normalizeDraftAttachments([
      { id: 'att-1', kind: 'image', file: { name: 'design.png', size: 2048 } },
      { id: 'att-2', kind: 'file', file: { name: 'notes.md', size: 512 } },
    ], { 'att-2': { status: 'ready' } });
    const refs = sandbox.buildRefs(drafts);
    assert.equal(refs.length, 2);
    const copy = { section: 'Attachments', kindImage: 'Image', kindFile: 'File', uploading: 'Uploading', failed: 'Failed', fallbackImage: 'Image {n}', fallbackFile: 'File {n}' };
    const filtered = sandbox.buildCandidates(drafts, 'design', false, copy);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].name, 'design.png');
    const parsed = sandbox.parseRef(filtered[0].value);
    assert.equal(parsed?.id, 'att-1');
    const serialized = sandbox.serializeRef(filtered[0].value, copy);
    assert.equal(typeof serialized, 'string');
    assert.ok(serialized.includes('design.png'));
  });

  it('file-share-core enforces nativeShare without silent download fallback and handles AbortError', async () => {
    const { sandbox } = loadMobileCoreSandbox();
    let downloaded = false;
    const fakeFile = { name: 'a.txt', size: 3, type: 'text/plain' };
    const abortErr = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    const res1 = await sandbox.deliverFile(fakeFile, {
      nativeShare: true,
      share: async () => { throw abortErr; },
      download: () => { downloaded = true; },
    });
    assert.equal(res1.kind, 'cancelled');
    assert.equal(downloaded, false);

    await assert.rejects(
      () => sandbox.deliverFile(fakeFile, {
        nativeShare: true,
        share: async () => { throw new Error('share limit exceeded'); },
        download: () => { downloaded = true; },
      }),
      /share limit exceeded/,
    );
    assert.equal(downloaded, false);
  });

  it('icon-compat falls back cleanly to inline SVG React elements when ui-primitives is unavailable', () => {
    const { sandbox } = loadMobileCoreSandbox();
    const prims = sandbox.resolveMobileUiPrimitives(() => { throw new Error('missing'); });
    for (const key of ['IconPanelLeft', 'IconFolderOpen', 'IconPaperclip', 'IconShare']) {
      assert.equal(typeof prims[key], 'function');
      const el = prims[key]({ size: 16 });
      assert.equal(el.$$type, 'svg');
    }
    assert.equal(typeof prims.Toast, 'function');
  });
});
