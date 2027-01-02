import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function loadPerformanceFactory() {
  const source = readFileSync(new URL('../src/client/performance-client.js', import.meta.url), 'utf8');
  return new Function(`${source}
return createPerformanceClient`)();
}

function createFakeDocument() {
  const tags = [];
  const head = {
    appendChild(el) {
      if (!tags.includes(el)) tags.push(el);
      el.isConnected = true;
      return el;
    },
  };
  return {
    tags,
    head,
    createElement(tagName) {
      const el = {
        tagName: tagName.toUpperCase(),
        dataset: {},
        textContent: '',
        isConnected: false,
        remove() {
          const idx = tags.indexOf(el);
          if (idx !== -1) tags.splice(idx, 1);
          el.isConnected = false;
        },
      };
      return el;
    },
    querySelector(selector) {
      const match = /style\[data-spig-perf="([^"]+)"\]/.exec(selector);
      if (!match) return null;
      return tags.find((el) => el.dataset.spigPerf === match[1]) ?? null;
    },
  };
}

const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
};

function findNodes(node, pred, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, pred, out);
  } else if (node && typeof node === 'object') {
    if (typeof node.type === 'function') {
      findNodes(node.type(node.props), pred, out);
    } else {
      if (pred(node)) out.push(node);
      if (node.children) findNodes(node.children, pred, out);
    }
  }
  return out;
}

function mountClient(t, rpcHandler) {
  const prevDoc = globalThis.document;
  const doc = createFakeDocument();
  globalThis.document = doc;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  const cleanups = [];
  const tabs = [];
  const locales = new Map();
  const calls = [];
  const connection = {
    rpc: {
      async call(_url, method, payload) {
        calls.push({ method, payload });
        return rpcHandler(method, payload);
      },
    },
  };
  const locale = {
    register(ns, dict) {
      locales.set(ns, dict);
      return () => locales.delete(ns);
    },
    bind: (ns) => (key) => locales.get(ns)?.['pt-BR']?.[key] ?? key,
  };
  const ctx = {
    locale,
    get: (k) => (k === 'connection' ? connection : k === 'locale' ? locale : undefined),
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
  };
  const settingsHost = {
    registerSettingsTab(tab) {
      tabs.push(tab);
      return () => {
        const idx = tabs.indexOf(tab);
        if (idx !== -1) tabs.splice(idx, 1);
      };
    },
  };
  const factory = loadPerformanceFactory();
  const mod = factory(() => react);
  mod.apply(ctx, settingsHost);
  return {
    doc,
    tabs,
    calls,
    dispose() {
      while (cleanups.length) cleanups.pop()();
    },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

test('injects exact validated CSS rules per toggle, respects master pause, and cleans up on dispose', async (t) => {
  let ui = { masterEnabled: true, chatContentVisibility: false, sidebarContentVisibility: false, containToolBlocks: false };
  const host = {
    available: true,
    targets: {
      inspectorCaptureFetch: { installed: true, active: true, available: true, live: true, configured: true, inherited: true, defaultValue: true, volatile: true },
      inspectorProfileStalls: { installed: true, active: true, available: true, live: true, configured: true, inherited: true, defaultValue: true, volatile: true },
      preparedSessionCacheSize: { installed: true, active: true, available: true, live: 5, configured: 5, inherited: 5, defaultValue: 5, presets: [5, 16, 32, 64], volatile: false },
      recentViewLimit: { installed: true, active: true, available: true, live: 10, configured: 10, inherited: 10, defaultValue: 10, presets: [3, 5, 10], volatile: true },
    },
  };

  const m = mountClient(t, async (method, payload) => {
    if (method === 'spig-performance.status') return { ok: true, value: { ui, readOnly: false, problem: null, host } };
    if (method === 'spig-performance.updateUi') {
      ui = { ...ui, ...payload };
      return { ok: true, value: { ui, readOnly: false, problem: null, host } };
    }
    if (method === 'spig-performance.updateHost') {
      if ('inspectorCaptureFetch' in payload) host.targets.inspectorCaptureFetch.live = payload.inspectorCaptureFetch;
      return { ok: true, value: { ui, readOnly: false, problem: null, host, results: {} } };
    }
    if (method === 'spig-performance.applyPreset') {
      const on = payload.preset === 'recommended';
      ui = { masterEnabled: true, chatContentVisibility: on, sidebarContentVisibility: on, containToolBlocks: false };
      host.targets.inspectorCaptureFetch.live = !on;
      host.targets.inspectorProfileStalls.live = !on;
      host.targets.preparedSessionCacheSize.live = on ? 32 : 5;
      return { ok: true, value: { preset: payload.preset, ui, readOnly: false, problem: null, uiError: null, host, results: { inspectorCaptureFetch: { status: 'applied' } } } };
    }
    return { ok: false, error: { code: 'unknown', message: method } };
  });

  await tick();
  assert.equal(m.tabs.length, 1);
  assert.equal(m.tabs[0].id, 'performance');
  assert.equal(m.doc.tags.length, 0, 'all switches off -> zero injected style tags');

  const { controller } = m.tabs[0].inject();

  await controller.updateUi({ chatContentVisibility: true });
  assert.deepEqual(m.doc.tags.map((tag) => tag.dataset.spigPerf), ['chat-cv']);
  assert.match(m.doc.tags[0].textContent, /\[data-chat-flow\]:not\(\[data-step-process-content\]\) > \[data-slot="conversation\.chat\.flow"\] > \[data-chat-flow-key\]/);
  assert.match(m.doc.tags[0].textContent, /\[data-chat-flow-kind="turn-tail"\][^{]*\{ contain-intrinsic-size: auto 36px; \}/);
  assert.match(m.doc.tags[0].textContent, /\[data-chat-flow\] \{ content-visibility: visible !important;/);

  await controller.updateUi({ sidebarContentVisibility: true });
  assert.deepEqual(m.doc.tags.map((tag) => tag.dataset.spigPerf), ['chat-cv', 'sidebar-cv']);
  assert.match(m.doc.tags[1].textContent, /\[class\*="_sidebarCol"\] \[role="tree"\] \[role="treeitem"\]\[data-row-key\^="session:"\]/);

  await controller.updateUi({ masterEnabled: false });
  assert.equal(m.doc.tags.length, 0);
  assert.equal(controller.getSnapshot().ui.chatContentVisibility, true);
  assert.equal(controller.getSnapshot().ui.sidebarContentVisibility, true);

  await controller.updateUi({ masterEnabled: true });
  assert.deepEqual(m.doc.tags.map((tag) => tag.dataset.spigPerf), ['chat-cv', 'sidebar-cv']);

  const tree = m.tabs[0].component(m.tabs[0].inject());
  const presetButtons = findNodes(tree, (n) => Boolean(n.props['data-spig-perf-preset']));
  assert.deepEqual(presetButtons.map((n) => n.props['data-spig-perf-preset']), ['recommended', 'defaults']);

  const inspectorSwitch = findNodes(tree, (n) => n.props['data-spig-perf-host'] === 'inspectorCaptureFetch')[0];
  assert.ok(inspectorSwitch);
  assert.equal(inspectorSwitch.props['aria-checked'], false);
  inspectorSwitch.props.onClick();
  await tick();
  const lastHostCall = m.calls.filter((c) => c.method === 'spig-performance.updateHost').at(-1);
  assert.deepEqual(lastHostCall.payload, { inspectorCaptureFetch: false });

  m.dispose();
  assert.equal(m.tabs.length, 0);
  assert.equal(m.doc.tags.length, 0);
});

test('in-flight diagnostics never reverts a concurrent UI toggle and stale style tags are cleaned when off', async (t) => {
  let ui = { masterEnabled: true, chatContentVisibility: false, sidebarContentVisibility: false, containToolBlocks: false };
  let resolveDiag;
  const diagPromise = new Promise((r) => { resolveDiag = r; });
  const m = mountClient(t, async (method, payload) => {
    if (method === 'spig-performance.status') return { ok: true, value: { ui, readOnly: false, problem: null, host: { available: false, targets: {} } } };
    if (method === 'spig-performance.updateUi') {
      ui = { ...ui, ...payload };
      return { ok: true, value: { ui, readOnly: false, problem: null, host: { available: false, targets: {} } } };
    }
    if (method === 'spig-performance.diagnostics') {
      const staleUi = { ...ui };
      await diagPromise;
      return { ok: true, value: { ui: staleUi, readOnly: false, problem: null, host: { available: false, targets: {} }, diagnostics: { collectedAt: 1, advisories: [], heavyPlugins: [], storage: { sessions: { count: 1, totalBytes: 10, largestBytes: 10 }, searchDb: { dbBytes: 0, walBytes: 0, shmBytes: 0 }, projCacheBytes: 0 } } } };
    }
    return { ok: false, error: { code: 'unknown', message: method } };
  });
  const orphan = m.doc.createElement('style');
  orphan.dataset.spigPerf = 'sidebar-cv';
  m.doc.head.appendChild(orphan);

  await tick();
  assert.equal(m.doc.tags.length, 0, 'orphan style tag must be cleaned when option is off');

  const { controller } = m.tabs[0].inject();
  const diagRun = controller.loadDiagnostics();
  await tick();
  await controller.updateUi({ chatContentVisibility: true });
  assert.equal(controller.getSnapshot().ui.chatContentVisibility, true);
  assert.deepEqual(m.doc.tags.map((tag) => tag.dataset.spigPerf), ['chat-cv']);

  resolveDiag();
  await diagRun;
  assert.equal(controller.getSnapshot().ui.chatContentVisibility, true, 'late diagnostics reply must not revert chatContentVisibility');
  assert.deepEqual(m.doc.tags.map((tag) => tag.dataset.spigPerf), ['chat-cv'], 'late diagnostics reply must not remove injected CSS');
  assert.equal(controller.getSnapshot().diagnostics?.storage?.sessions?.count, 1);
  m.dispose();
});
