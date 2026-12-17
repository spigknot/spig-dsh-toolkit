import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const status = active => ({ components: [{ id: 'session-search', enabled: active, active }] });

function field(node) {
  if (node?.type === 'input') return node.props;
  for (const child of node?.children ?? []) {
    const found = field(child);
    if (found) return found;
  }
}

// Only the public module entry is loaded. The DOM, slots and RPC peer are synthetic.
function mount(t, sidebarInput = null) {
  let entry;
  const window = { __ModuleLoader__: { load(mod) { entry = mod; } } };
  const document = { createElement: () => ({}), querySelectorAll: () => [],
    querySelector: sel => sel === '[data-sidebar-workspace-header] input[type="text"]' ? sidebarInput : null };
  new Function('window', 'document', bundle)(window, document);
  assert.equal(entry.id, 'spig-dsh-toolkit');
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_, get) => get(),
  };
  const slots = new Map(), scans = [], warnings = [];
  const connection = { rpc: { async call(path, method, payload, signal) {
    if (method === 'spig-toolkit.status') return { ok: true, value: status(true) };
    const page = Promise.withResolvers();
    scans.push({ path, method, payload, signal, page });
    // Deliberately allow the transport to resolve after cancellation.
    return page.promise;
  } } };
  const locale = { bind: () => key => key, register: () => () => {}, getSnapshot: () => ({ active: 'pt-BR' }) };
  const store = { getSnapshot: () => ({ byId: { s: { id: 's', retainedBy: { mainView: 1 } } }, items: [] }), subscribe: () => () => {} };
  const workspaceStore = { ...store, getSnapshot: () => ({ phase: 'ready', state: 'idle', archivedSessionIds: [], items: [] }) };
  const services = { locale, connection, sessions: { store, list: store }, workspaces: { list: workspaceStore }, uiConversation: {}, uiWorkspace: {} };
  function scope() {
    const clean = [];
    const ctx = {
      document, locale, get: key => services[key], logger: { warn: msg => warnings.push(msg) }, on: () => () => {},
      effect(fn) { const off = fn(); if (typeof off === 'function') clean.push(off); },
      slots: {
        inject: (_, fn) => ctx.effect(fn),
        register(opts, component) {
          const key = opts.id ?? opts.key ?? opts.name;
          if (slots.has(key)) warnings.push(`duplicate ${key}`);
          const row = { opts, component };
          slots.set(key, row);
          const off = () => { if (slots.get(key) === row) slots.delete(key); };
          clean.push(off);
          return off;
        },
      },
      plugin(def) { const child = scope(); clean.push(child.dispose); def.apply(child); return child; },
      dispose() { while (clean.length) clean.pop()(); },
    };
    return ctx;
  }
  const root = scope();
  t.after(() => { root.dispose(); assert.equal(slots.size, 0); assert.deepEqual(warnings, []); });
  entry.factory(id => id === 'react' ? react : {}).apply(root);
  return { slots, scans, controller: slots.get('spig-dsh-toolkit').opts.inject().controller };
}

test('bundled global search: IME confirmation is not a submit; edits and disable cancel paging', async t => {
  const input = new EventTarget();
  input.offsetParent = {};
  const { scans, controller } = mount(t, input);
  await tick();
  function enter(isComposing) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', isComposing });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  }
  input.value = 'consulta';
  input.dispatchEvent(new Event('input'));
  assert.equal(scans.length, 0);
  const intercepted = enter(true);
  await tick();
  assert.deepEqual({ intercepted, requests: scans.length }, { intercepted: false, requests: 0 }, 'leave composition confirmation to the keyboard');
  for (const term of ['consulta', 'nova consulta']) {
    assert.equal(enter(false), true);
    await tick();
    const scan = scans.at(-1);
    assert.equal(scan.method, 'spig-search.scanGlobal');
    assert.deepEqual(scan.payload, { ids: ['s'], term });
    assert.equal(scan.signal.aborted, false);
    const requestCount = scans.length;
    assert.equal(enter(true), false);
    await tick();
    assert.equal(scans.length, requestCount, 'IME must not restart a pending search');
    assert.equal(scan.signal.aborted, false, 'IME must not cancel a pending search');
    if (term === 'consulta') {
      input.value = 'nova consulta';
      input.dispatchEvent(new Event('input'));
    } else controller.applyStatus(status(false));
    assert.equal(scan.signal.aborted, true);
    scan.page.resolve({ ok: true, value: { items: [], nextCursor: 'obsolete' } });
    await tick();
  }
  assert.equal(enter(false), false, 'handler removed on disable');
  assert.equal(scans.length, 2);
});

for (const stop of ['Escape', 'disable']) test(`bundled session search: ${stop} cancels a pending page across remount`, async t => {
  const { slots, scans, controller } = mount(t);
  await tick();
  for (let i = 0; i < 3; i++) {
    const trigger = slots.get('spig-search-find'), panel = slots.get('spig-search-find-panel');
    assert.equal(trigger.opts.name, 'conversation.session.header.utilities');
    assert.equal(panel.opts.name, 'shell.overlay');
    assert.equal(panel.component(), null);
    trigger.component({ sessionId: 's' }).props.onClick();
    const term = `offline-${i}`;
    field(panel.component()).onChange({ target: { value: term } });
    assert.equal(scans.length, i);
    field(panel.component()).onKeyDown({ key: 'Enter', preventDefault() {} });
    await tick();
    assert.equal(scans.length, i + 1);
    const scan = scans[i];
    assert.equal(scan.path, '/api');
    assert.equal(scan.method, 'spig-search.scanSession');
    assert.equal(scan.payload.term, term);
    assert.equal(scan.payload.sessionId, 's');
    assert.equal(scan.signal.aborted, false);
    if (stop === 'Escape') {
      field(panel.component()).onKeyDown({ key: 'Escape', preventDefault() {} });
      assert.equal(scan.signal.aborted, true);
      assert.equal(panel.component(), null);
    }
    controller.applyStatus(status(false));
    assert.equal(scan.signal.aborted, true);
    assert.ok(!slots.has('spig-search-find') && !slots.has('spig-search-find-panel'));
    controller.applyStatus(status(true));
    scan.page.resolve({ ok: true, value: { items: [], nextCursor: 'stale' } });
    await tick();
    assert.equal(scans.length, i + 1, 'stale page must not fetch another cursor');
    assert.equal(slots.get('spig-search-find-panel').component(), null);
  }
});
