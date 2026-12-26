import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHookRuntime, findElement, settle } from './fixtures/mini-react.mjs';

const bundleSource = readFileSync(
  new URL('../components/thinking-provider/lib/client.js', import.meta.url),
  'utf8',
);

function loadLegacyMigrationModal(react) {
  let loaded = null;
  const patched = bundleSource.replace(
    'exports.apply = apply;',
    'exports.LegacyMigrationModal = LegacyMigrationModal; exports.apply = apply;',
  );
  assert.notEqual(patched, bundleSource, 'bundle export marker must exist');
  new Function('window', patched)({
    __ModuleLoader__: { load(entry) { loaded = entry; } },
  });
  assert.ok(loaded && typeof loaded.factory === 'function', 'client bundle registers factory');
  return loaded.factory((specifier) => {
    if (specifier === 'react') return react;
    if (specifier === 'react/jsx-runtime') {
      return { jsx: react.createElement, jsxs: react.createElement, Fragment: Symbol.for('react.fragment') };
    }
    throw new Error(`unexpected require: ${specifier}`);
  }).LegacyMigrationModal;
}

function fakeTimers() {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let nextId = 1;
  const intervals = new Map();
  globalThis.setInterval = (fn, ms) => {
    const id = nextId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => { intervals.delete(id); };
  return {
    size: () => intervals.size,
    tick(ms = 2000) {
      for (const timer of [...intervals.values()]) {
        if (timer.ms === ms) timer.fn();
      }
    },
    restore() {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    },
  };
}

function pendingSection() {
  return {
    ns: 'thinking-effort',
    revision: 1,
    user: {
      legacyMigration: {
        pending: true,
        candidates: [{ path: ['subagentEffort'], value: 'low', source: 'settings.yaml' }],
        signature: 'sig-a',
        dismissedSignature: '',
        decision: '',
        lastResult: '',
        scannedAt: '',
        decidedAt: '',
      },
    },
  };
}

function emptySection() {
  return { ns: 'thinking-effort', revision: 1, user: {} };
}

function createSettings(sectionForCall) {
  const calls = { describe: 0, mutate: 0 };
  let index = 0;
  return {
    calls,
    settings: {
      async describe() {
        calls.describe += 1;
        const section = sectionForCall(index++, calls.describe);
        return { ok: true, value: { namespaces: [section] } };
      },
      mutate() {
        calls.mutate += 1;
        return new Promise(() => {});
      },
    },
  };
}

function mountModal(t, sectionForCall) {
  const runtime = createHookRuntime();
  const Modal = loadLegacyMigrationModal(runtime.react);
  const timers = fakeTimers();
  const previousDocument = globalThis.document;
  const doc = { hidden: false };
  globalThis.document = doc;
  const h = createSettings(sectionForCall);
  runtime.mount(Modal, { settings: h.settings, t: (key) => key });
  t.after(() => {
    runtime.unmount();
    timers.restore();
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
  return { runtime, timers, h, doc };
}

test('idle phase reads settings at most twice instead of polling for the whole page load', async (t) => {
  const { timers, h } = mountModal(t, () => emptySection());
  await settle();
  assert.equal(h.calls.describe, 1, 'idle mounts with one immediate read');
  for (let i = 0; i < 15; i++) {
    timers.tick(2000);
    await settle();
  }
  assert.equal(h.calls.describe, 2, 'idle keeps exactly one 2 s reread and then stops');
  assert.equal(timers.size(), 0, 'idle polling timer is cleared after its budget');
});

test('idle phase still arms the prompt when the Host publishes the offer on the reread', async (t) => {
  const { runtime, timers, h } = mountModal(t, (call) => call === 0 ? emptySection() : pendingSection());
  await settle();
  assert.equal(h.calls.describe, 1);
  assert.equal(findElement(runtime.tree(), (node) => node.props?.['data-testid'] === 'legacy-migration-mask'), undefined);
  timers.tick(2000);
  await settle();
  assert.equal(h.calls.describe, 2);
  assert.ok(
    findElement(runtime.tree(), (node) => node.props?.['data-testid'] === 'legacy-migration-mask'),
    'the pending-migration warning appears after the second idle read',
  );
});

test('hidden pages do not consume the idle read budget', async (t) => {
  const { timers, h, doc } = mountModal(t, () => emptySection());
  await settle();
  assert.equal(h.calls.describe, 1, 'visible mount performs the immediate read');
  doc.hidden = true;
  for (let i = 0; i < 15; i++) {
    timers.tick(2000);
    await settle();
  }
  assert.equal(h.calls.describe, 1, 'no read while document.hidden is true');
  doc.hidden = false;
  timers.tick(2000);
  await settle();
  assert.equal(h.calls.describe, 2, 'becoming visible allows the remaining read');
});

test('submitting phase keeps its 15-read budget and times out without a sixteenth read', async (t) => {
  const { runtime, timers, h } = mountModal(t, () => pendingSection());
  await settle();
  assert.equal(h.calls.describe, 1);
  const apply = findElement(runtime.tree(), (node) => node.props?.testId === 'legacy-apply');
  assert.ok(apply, 'pending offer renders the apply action');
  const beforeClick = h.calls.describe;
  apply.props.onClick();
  await settle();
  assert.equal(timers.size(), 1, 'submitting phase owns one polling interval');
  for (let i = 0; i < 15; i++) {
    timers.tick(2000);
    await settle();
  }
  assert.equal(h.calls.describe - beforeClick, 15, 'submitting keeps the original 15 reads');
  assert.ok(
    findElement(runtime.tree(), (node) => node.props?.role === 'alert'),
    'submitting still transitions to the timeout failure after the budget',
  );
  assert.equal(timers.size(), 0, 'the timeout stops the polling interval');
});
