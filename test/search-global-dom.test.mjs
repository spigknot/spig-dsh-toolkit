import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// DOM integration under the lead invariants:
// - native input is NEVER replaced/hidden/moved and NEVER focused on mount;
// - discovery ONLY via [data-sidebar-workspace-header] (no aside fallback);
// - activation (loupe/Ctrl+K/rail) via aria-expanded flips; focus moves only
//   on a false->true flip;
// - typing is intercepted on the native input (stopPropagation: the native
//   debounced search never fires) while the field stays native;
// - Escape inside OUR surface clicks the OFFICIAL clear button; Escape inside
//   the native input is left to native (only synced);
// - results render in [data-sidebar-list-area]; native siblings hidden only
//   while a term exists, never destroyed;
// - viewport pagination (50/page + show-more) without result loss;
// - phase status lives ABOVE the field (previous sibling of the header),
//   summary stays below the list; never repeated; getAttribute() null-exact restore.
function load() {
  const src = readFileSync(new URL('../src/client/search-global.js', import.meta.url), 'utf8');
  return new Function(`${src}\nreturn createSearchGlobal;`)();
}

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(9) }),
};
const t = (pt, _en) => pt;
const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function fakeNode(tag, doc) {
  const node = {
    tag,
    children: [],
    listeners: {},
    attrs: {},
    style: {},
    hidden: false,
    focused: false,
    parentNode: null,
    ownerDocument: doc,
    isConnected: true,
    dispatched: [],
    _text: '',
    value: '',
    offsetParent: {},
    getClientRects: () => [{}],
    appendChild(child) {
      // Real-DOM move semantics: re-inserting an already-parented node
      // moves it (no duplicates). The header phase line is re-homed this way.
      if (child.parentNode && child.parentNode !== node && typeof child.parentNode.removeChild === 'function') {
        try { child.parentNode.removeChild(child); } catch (_) {}
      } else if (child.parentNode === node) {
        const prev = node.children.indexOf(child);
        if (prev >= 0) node.children.splice(prev, 1);
      }
      child.parentNode = node; node.children.push(child); return child;
    },
    removeChild(child) {
      const i = node.children.indexOf(child);
      if (i >= 0) node.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    insertBefore(child, before) {
      if (child.parentNode && child.parentNode !== node && typeof child.parentNode.removeChild === 'function') {
        try { child.parentNode.removeChild(child); } catch (_) {}
      } else if (child.parentNode === node) {
        const prev = node.children.indexOf(child);
        if (prev >= 0) node.children.splice(prev, 1);
      }
      child.parentNode = node;
      const i = before ? node.children.indexOf(before) : -1;
      if (i >= 0) node.children.splice(i, 0, child);
      else node.children.push(child);
      return child;
    },
    remove() { if (node.parentNode) node.parentNode.removeChild(node); },
    setAttribute(k, v) { node.attrs[k] = String(v); },
    getAttribute(k) { return Object.hasOwn(node.attrs, k) ? node.attrs[k] : null; },
    removeAttribute(k) { delete node.attrs[k]; },
    addEventListener(type, fn) { (node.listeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) {
      node.listeners[type] = (node.listeners[type] ?? []).filter(f => f !== fn);
    },
    dispatch(type, ev = {}) {
      node.dispatched.push(type);
      const event = Object.assign(ev, { target: node });
      for (const fn of [...(node.listeners[type] ?? [])]) fn(event);
      return event;
    },
    focus(_opts) { node.focused = true; doc.activeElement = node; },
    blur() { node.focused = false; },
  };
  Object.defineProperty(node, 'textContent', {
    get() { return node._text; },
    set(v) { node._text = String(v); },
  });
  Object.defineProperty(node, 'firstChild', {
    get() { return node.children.length > 0 ? node.children[0] : null; },
  });
  return node;
}

class FakeMO {
  static instances = [];
  static fire(...args) {
    for (const i of [...FakeMO.instances]) {
      if (!i.disconnected) i.cb(...args);
    }
  }
  static reset() { FakeMO.instances = []; }
  static live() { return FakeMO.instances.filter(i => !i.disconnected).length; }
  constructor(cb) { this.cb = cb; this.disconnected = false; FakeMO.instances.push(this); }
  observe() {}
  disconnect() { this.disconnected = true; }
}

function fakeDocument() {
  const doc = {
    nodes: [],
    queries: [],
    header: null,
    headerButtons: [],
    listArea: null,
    nativeInput: null,
    docListeners: {},
    documentElement: null,
    body: null,
    defaultView: { localStorage: { getItem: () => null, setItem: () => {} } },
    createElement(tag) { const n = fakeNode(tag, doc); doc.nodes.push(n); return n; },
    createTextNode(text) { return { text, parentNode: null }; },
    querySelector(selector) {
      doc.queries.push(selector);
      if (selector === '[data-sidebar-list-area]') return doc.listArea;
      if (selector === '[data-sidebar-workspace-header]') return doc.header;
      if (selector === '[data-sidebar-workspace-header] input[type="text"]') return doc.nativeInput;
      return null;
    },
    querySelectorAll(selector) {
      doc.queries.push(selector + ':all');
      if (selector === '[data-sidebar-workspace-header] button') return doc.headerButtons;
      return [];
    },
    addEventListener(type, fn) { (doc.docListeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) {
      doc.docListeners[type] = (doc.docListeners[type] ?? []).filter(f => f !== fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of [...(doc.docListeners[type] ?? [])]) fn({ ...ev });
    },
  };
  doc.documentElement = fakeNode('html', doc);
  doc.body = fakeNode('body', doc);
  return doc;
}

function sessionsOf(rows) {
  const byId = {};
  const ids = [];
  for (const row of rows) {
    byId[row.id] = row;
    ids.push(row.id);
  }
  return { list: { getSnapshot: () => ({ byId, ids }) } };
}
const noWorkspaces = { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }) } };

function installGlobals(doc) {
  const realDocument = globalThis.document;
  const realMO = globalThis.MutationObserver;
  globalThis.document = doc;
  globalThis.MutationObserver = FakeMO;
  FakeMO.reset();
  return () => {
    if (realDocument === undefined) delete globalThis.document;
    else globalThis.document = realDocument;
    if (realMO === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = realMO;
  };
}

function mountShell({ scanImpl, rows = [] } = {}) {
  const createSearchGlobal = load();
  const doc = fakeDocument();
  const restoreGlobals = installGlobals(doc);
  const header = fakeNode('div', doc);
  const searchBtn = fakeNode('button', doc);
  searchBtn.setAttribute('aria-expanded', 'false');
  const native = fakeNode('input', doc);
  native.type = 'text';
  const clearBtn = fakeNode('button', doc);
  let clearClicks = 0;
  clearBtn.click = () => {
    clearClicks++;
    native.value = '';
    searchBtn.setAttribute('aria-expanded', 'false');
  };
  header.appendChild(searchBtn);
  header.appendChild(native);
  header.appendChild(clearBtn);
  doc.header = header;
  doc.headerButtons = [searchBtn, clearBtn];
  doc.nativeInput = native;
  const listArea = fakeNode('div', doc);
  const nativeRow = fakeNode('div', doc);
  listArea.appendChild(nativeRow);
  doc.listArea = listArea;
  // Mirror the real sidebar order: header block, then the list area, both
  // under one stable shell so the phase line can sit above the field.
  const shell = fakeNode('div', doc);
  shell.appendChild(header);
  shell.appendChild(listArea);
  doc.shell = shell;
  const scanned = [];
  const opened = [];
  const signals = [];
  const dispose = createSearchGlobal(
    { get: (name) => (name === 'sessions' ? sessionsOf(rows) : name === 'workspaces' ? noWorkspaces : undefined) },
    {
      React, t,
      openFind: async (sessionId, term) => { opened.push([sessionId, term]); },
      scanGlobal: scanImpl ?? (async ({ term, signal, onHit }) => {
        signals.push(signal);
        scanned.push(term);
      }),
    },
  );
  const wrapper = () => doc.nodes.find(n => n.tag === 'div' && n.attrs['data-spig-global-search'] && n.parentNode);
  const restore = () => { restoreGlobals(); };
  return { dispose, doc, header, searchBtn, native, clearBtn, listArea, nativeRow, scanned, opened, signals, wrapper, clearClicks: () => clearClicks, restore };
}

function headerPhase(m) {
  const p = m.doc.nodes.find(n => n.tag === 'p' && n.attrs['data-spig-global-search-header']);
  assert.ok(p, 'phase line mounted');
  return p;
}

function statusParas(m) {
  const w = m.wrapper();
  assert.ok(w, 'surface mounted');
  const bottom = w.children.filter(n => n.tag === 'p');
  assert.equal(bottom.length, 1);
  return [headerPhase(m), bottom[0]];
}

test('replacing the sidebar list restores the detached rows and mounts one results surface', async () => {
  const m = mountShell({ rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }] });
  try {
    m.native.value = 'pool';
    m.native.dispatch('input', { stopPropagation() {} });
    await tick();
    const old = m.wrapper();
    assert.equal(m.nativeRow.hidden, true);
    const area = fakeNode('div', m.doc);
    const row = fakeNode('div', m.doc);
    area.appendChild(row);
    m.doc.shell.removeChild(m.listArea);
    m.doc.shell.appendChild(area);
    m.doc.listArea = area;
    FakeMO.fire([{ target: m.doc.shell, addedNodes: [area], removedNodes: [m.listArea] }]);
    await tick();
    assert.equal(m.nativeRow.hidden, false);
    assert.equal(old.parentNode, null);
    const current = m.wrapper();
    assert.ok(current && current.parentNode === area);
    assert.equal(row.hidden, true);
    FakeMO.fire();
    assert.equal(area.children.filter(n => n.attrs['data-spig-global-search']).length, 1);
    assert.equal(m.native.value, 'pool');
    assert.equal(m.native.focused, false);
    m.dispose();
    assert.equal(row.hidden, false);
  } finally { m.dispose(); m.restore(); }
});

test('mount never focuses and never touches the native field', () => {
  const m = mountShell();
  try {
    assert.equal(m.native.focused, false);
    assert.equal(m.native.hidden, false);
    assert.equal(m.native.getAttribute('aria-hidden'), null);
    assert.equal(m.native.dispatched.filter(x => x !== 'input' && x !== 'keydown').length, 0);
    assert.ok(m.wrapper());
  } finally {
    m.dispose();
    m.restore();
  }
});

test('activation via aria-expanded flip is the only focus trigger', async () => {
  const m = mountShell();
  try {
    assert.equal(m.native.focused, false);
    m.searchBtn.setAttribute('aria-expanded', 'true');
    FakeMO.fire();
    await tick();
    assert.equal(m.native.focused, true);
    assert.equal(m.dispose.controller.getState().expanded, true);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('typing is intercepted: native search never fires, titles filter locally', async () => {
  const m = mountShell({
    rows: [
      { id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} },
      { id: 'pool-room', title: 'evening', updatedAt: 2, retainedBy: {} },
    ],
  });
  try {
    let stopped = false;
    m.native.value = 'pool';
    const ev = m.native.dispatch('input', { stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(ev.target, m.native);
    await sleep(450);
    assert.deepEqual(m.scanned, []);
    assert.deepEqual(m.dispose.controller.getState().rows.map(r => r.id), ['s1']);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('Enter submits once; native list hides only while a term exists', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
  });
  try {
    assert.equal(m.nativeRow.hidden, false);
    m.native.value = 'pool';
    m.native.dispatch('input', { stopPropagation() {} });
    await tick();
    assert.equal(m.nativeRow.hidden, true);
    let prevented = false;
    m.native.dispatch('keydown', { key: 'Enter', keyCode: 229, isComposing: false, preventDefault() { prevented = true; } });
    await tick();
    assert.equal(prevented, false);
    assert.deepEqual(m.scanned, []);
    m.native.dispatch('keydown', { key: 'Enter', preventDefault() {} });
    await tick();
    assert.deepEqual(m.scanned, ['pool']);
    m.native.value = '';
    m.native.dispatch('input', { stopPropagation() {} });
    await tick();
    assert.equal(m.nativeRow.hidden, false);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('Escape inside our surface clicks the OFFICIAL clear button', () => {
  const m = mountShell();
  try {
    const w = m.wrapper();
    assert.ok(w);
    m.dispose.controller.setTerm('leak');
    w.dispatch('keydown', { key: 'Escape', preventDefault() {} });
    assert.equal(m.clearClicks(), 1);
    assert.equal(m.dispose.controller.getState().term, '');
  } finally {
    m.dispose();
    m.restore();
  }
});

test('Escape inside the native input is left to native (only Enter is ours)', () => {
  const m = mountShell();
  try {
    let prevented = false;
    m.native.value = 'leak';
    m.native.dispatch('input', { stopPropagation() {} });
    m.native.dispatch('keydown', { key: 'Escape', preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(m.dispose.controller.getState().term, 'leak');
    m.native.dispatch('keydown', { key: 'Enter', preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('collapse clears the query and restores the native list', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
  });
  try {
    m.searchBtn.setAttribute('aria-expanded', 'true');
    FakeMO.fire();
    await tick();
    m.native.value = 'pool';
    m.native.dispatch('input', { stopPropagation() {} });
    await tick();
    assert.equal(m.nativeRow.hidden, true);
    m.searchBtn.setAttribute('aria-expanded', 'false');
    FakeMO.fire();
    await tick();
    await tick();
    assert.equal(m.dispose.controller.getState().term, '');
    assert.equal(m.nativeRow.hidden, false);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('click inside the native input never steals focus with empty query', async () => {
  // Regression: onDocumentClick treated a click INTO the native field as an
  // outside click and blurred it within milliseconds, forcing click+type at
  // once. The native field counts as inside.
  const m = mountShell();
  try {
    m.searchBtn.setAttribute('aria-expanded', 'true');
    FakeMO.fire();
    const w = m.wrapper();
    assert.ok(w);
    m.native.focused = true;
    m.doc.dispatch('click', { target: m.native });
    await sleep(20);
    assert.equal(m.native.focused, true);
    assert.ok(m.wrapper());
  } finally {
    m.dispose();
    m.restore();
  }
});

test('clicking the search toggle to expand never blurs the focused field', async () => {
  // Regression: the loupe click that expands the search counted as an
  // outside click, so the deferred blur stole the focus focusNative had
  // just given — forcing a second click into the field.
  const m = mountShell();
  try {
    m.searchBtn.setAttribute('aria-expanded', 'true');
    FakeMO.fire();
    assert.equal(m.native.focused, true);
    m.doc.dispatch('click', { target: m.searchBtn });
    await sleep(20);
    assert.equal(m.native.focused, true);
    assert.ok(m.wrapper());
  } finally {
    m.dispose();
    m.restore();
  }
});

test('outside click with empty query blurs without unmounting', async () => {
  const m = mountShell();
  try {
    m.searchBtn.setAttribute('aria-expanded', 'true');
    FakeMO.fire();
    const w = m.wrapper();
    assert.ok(w);
    m.native.focused = true;
    m.doc.dispatch('click', { target: fakeNode('div', m.doc) });
    await sleep(20);
    assert.equal(m.native.focused, false);
    assert.ok(m.wrapper());
  } finally {
    m.dispose();
    m.restore();
  }
});

test('painted rows carry spig-gs classes for the native-like stylesheet', async () => {
  const m = mountShell({
    rows: [
      { id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} },
    ],
  });
  try {
    m.searchBtn.setAttribute('aria-expanded', 'true');
    FakeMO.fire();
    m.native.value = 'pool';
    m.native.dispatch('input', { stopPropagation() {} });
    await sleep(50);
    const w = m.wrapper();
    assert.ok(w);
    assert.ok(String(w.className || '').split(' ').includes('spig-gs-wrap'));
    const ul = w.children.find(n => n.tag === 'ul');
    assert.ok(ul);
    const li = ul.children.find(n => n.tag === 'li');
    assert.ok(li && String(li.className || '').includes('spig-gs-row'));
    const btn = li.children.find(n => n.tag === 'button');
    assert.ok(btn && String(btn.className || '').includes('spig-gs-open'));
    const title = btn.children.find(n => n.tag === 'div');
    assert.ok(title && String(title.className || '').includes('spig-gs-title'));
  } finally {
    m.dispose();
    m.restore();
  }
});

test('no aside fallback is ever queried', () => {
  const m = mountShell();
  try {
    m.native.dispatch('input', { stopPropagation() {} });
    assert.ok(m.doc.queries.length > 0);
    assert.ok(!m.doc.queries.some(q => q.includes('aside')));
  } finally {
    m.dispose();
    m.restore();
  }
});

test('late native mount is adopted; removal clears and keeps observing', async () => {
  const createSearchGlobal = load();
  const doc = fakeDocument();
  const restoreGlobals = installGlobals(doc);
  try {
    const listArea = fakeNode('div', doc);
    doc.listArea = listArea;
    const dispose = createSearchGlobal(
      { get: (name) => (name === 'sessions' ? sessionsOf([]) : noWorkspaces) },
      { React, t, openFind: async () => {}, scanGlobal: async () => {} },
    );
    assert.equal(FakeMO.live(), 1);
    const header = fakeNode('div', doc);
    const searchBtn = fakeNode('button', doc);
    searchBtn.setAttribute('aria-expanded', 'false');
    const native = fakeNode('input', doc);
    native.type = 'text';
    header.appendChild(searchBtn);
    header.appendChild(native);
    doc.header = header;
    doc.headerButtons = [searchBtn];
    doc.nativeInput = native;
    FakeMO.fire();
    await tick();
    native.value = 'x';
    let stopped = false;
    native.dispatch('input', { stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(dispose.controller.getState().term, 'x');
    native.isConnected = false;
    const holder = fakeNode('div', doc);
    holder.appendChild(native);
    holder.removeChild(native);
    FakeMO.fire();
    await tick();
    assert.equal(dispose.controller.getState().term, '');
    stopped = false;
    native.dispatch('input', { stopPropagation() { stopped = true; } });
    assert.equal(stopped, false);
    native.isConnected = true;
    holder.appendChild(native);
    native.value = 'y';
    FakeMO.fire();
    await tick();
    stopped = false;
    native.dispatch('input', { stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(dispose.controller.getState().term, 'y');
    dispose();
    assert.equal(FakeMO.live(), 0);
  } finally {
    restoreGlobals();
  }
});

test('whole-header swap is adopted; own list mutations are ignored', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
  });
  try {
    const header2 = fakeNode('div', m.doc);
    const btn2 = fakeNode('button', m.doc);
    btn2.setAttribute('aria-expanded', 'true');
    const input2 = fakeNode('input', m.doc);
    input2.type = 'text';
    header2.appendChild(btn2);
    header2.appendChild(input2);
    m.doc.header = header2;
    m.doc.headerButtons = [btn2];
    m.doc.nativeInput = input2;
    FakeMO.fire();
    await tick();
    input2.value = 'pool';
    let stopped = false;
    input2.dispatch('input', { stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
    await tick();
    assert.ok(m.wrapper());
    const scansBefore = m.scanned.length;
    const listEl = m.wrapper().children.find(n => n.tag === 'ul');
    FakeMO.fire([{ target: listEl }]);
    await tick();
    assert.equal(m.scanned.length, scansBefore);
    assert.equal(m.wrapper().children.filter(n => n.tag === 'ul').length, 1);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('scan uses a real AbortController signal; a new submit aborts the old', async () => {
  const completed = [];
  const seen = [];
  const m = mountShell({
    rows: [{ id: 's1', title: 'unrelated', updatedAt: 1, retainedBy: {} }],
    scanImpl: async ({ term, signal }) => {
      seen.push(signal);
      await sleep(120);
      if (signal.aborted) return;
      completed.push(term);
    },
  });
  try {
    const c = m.dispose.controller;
    const p1 = c.submit('one');
    await tick();
    assert.ok(seen[0] instanceof AbortSignal);
    assert.equal(typeof seen[0].throwIfAborted, 'function');
    assert.equal(seen[0].aborted, false);
    const p2 = c.submit('two');
    assert.equal(seen[0].aborted, true);
    assert.equal(seen[1].aborted, false);
    await p1;
    await p2;
    assert.deepEqual(completed, ['two']);
    assert.equal(c.getState().status, 'done');
  } finally {
    m.dispose();
    m.restore();
  }
});

test('picking a row opens it and clears local state, native untouched', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'leak here', updatedAt: 1, retainedBy: {} }],
  });
  try {
    const c = m.dispose.controller;
    await c.submit('leak');
    assert.equal(await c.open('s1'), true);
    assert.deepEqual(m.opened, [['s1', 'leak']]);
    assert.equal(c.getState().term, '');
    assert.equal(m.native.hidden, false);
    assert.equal(m.native.dispatched.filter(x => x !== 'input' && x !== 'keydown').length, 0);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('a failed scan keeps the app usable and restores the native list', async () => {
  const m = mountShell({
    scanImpl: async () => { throw new Error('fts down'); },
    rows: [{ id: 's1', title: 'leak', updatedAt: 1, retainedBy: {} }],
  });
  try {
    m.native.value = 'leak';
    m.native.dispatch('input', { stopPropagation() {} });
    m.native.dispatch('keydown', { key: 'Enter', preventDefault() {} });
    await tick();
    await tick();
    assert.equal(m.native.hidden, false);
    const [top, bottom] = statusParas(m);
    assert.ok(/fts down/.test(top.textContent));
    assert.equal(bottom.textContent, '');
    assert.ok(top.children.length === 0);
    m.dispose();
    assert.equal(m.nativeRow.hidden, false);
  } finally {
    m.restore();
  }
});

test('while searching, only the top line shows the phase', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'leak', updatedAt: 1, retainedBy: {} }],
    scanImpl: () => new Promise(() => {}),
  });
  try {
    const c = m.dispose.controller;
    c.submit('leak');
    await tick();
    await tick();
    const [top, bottom] = statusParas(m);
    assert.match(top.textContent, /Buscando/);
    assert.equal(bottom.textContent, '');
  } finally {
    m.dispose();
    m.restore();
  }
});

test('searching shows a live count that grows with streaming hits', async () => {
  const m = mountShell({
    rows: [
      { id: 's1', title: 'unrelated', updatedAt: 1, retainedBy: {} },
      { id: 's2', title: 'also unrelated', updatedAt: 2, retainedBy: {} },
    ],
    scanImpl: async ({ ids, onHit }) => {
      for (const id of ids) onHit({ sessionId: id, snippet: `pool hit ${id}` });
      return new Promise(() => {});
    },
  });
  try {
    const c = m.dispose.controller;
    c.submit('pool');
    await tick();
    await tick();
    const [top, bottom] = statusParas(m);
    assert.match(top.textContent, /Buscando/);
    assert.match(top.textContent, /2/);
    assert.equal(bottom.textContent, '');
  } finally {
    m.dispose();
    m.restore();
  }
});

test('native Enter activation opens a result exactly once', async () => {
  const m = mountShell({ rows: [{ id: 's1', title: 'pool', updatedAt: 1, retainedBy: {} }] });
  try {
    m.dispose.controller.submit('pool');
    await tick();
    const btn = m.wrapper().children[0].children[0].children[0];
    let prevented = false;
    btn.dispatch('keydown', { key: 'Enter', preventDefault() { prevented = true; } });
    if (!prevented) btn.dispatch('click');
    await tick();
    assert.equal(m.opened.length, 1);
  } finally { m.dispose(); m.restore(); }
});

test('streaming results retain keyboard focus by session, not position', async () => {
  let hit;
  const m = mountShell({
    rows: ['older', 'newer'].map((id, updatedAt) => ({ id, title: id, updatedAt, retainedBy: {} })),
    scanImpl: ({ onHit }) => { hit = onHit; return new Promise(() => {}); },
  });
  try {
    m.dispose.controller.submit('pool');
    await tick();
    hit({ sessionId: 'older', snippet: 'pool' });
    await tick();
    const buttons = () => m.wrapper().children[0].children.map(li => li.children[0]);
    buttons()[0].focus();
    hit({ sessionId: 'newer', snippet: 'pool' });
    await tick();
    assert.equal(buttons().length, 2);
    assert.ok(buttons().some(btn => btn === m.doc.activeElement && btn.children[0].textContent === 'older'));
    m.native.focus();
    hit({ sessionId: 'older', snippet: 'pool again' });
    await tick();
    assert.ok(m.doc.activeElement === m.native);
  } finally { m.dispose(); m.restore(); }
});

test('status splits phase (top) and summary (bottom); show-more pages without losing rows', async () => {
  const rows = [];
  for (let i = 0; i < 60; i++) {
    rows.push({ id: `s${i}`, title: `leak ${i}`, updatedAt: i, retainedBy: {} });
  }
  const m = mountShell({ rows });
  try {
    const c = m.dispose.controller;
    await c.submit('leak');
    const w = m.wrapper();
    const [top, bottom] = statusParas(m);
    assert.match(top.textContent, /Busca concluída/);
    assert.match(bottom.textContent, /Mostrando 50 de 60/);
    const lis = w.children.find(n => n.tag === 'ul').children;
    assert.equal(lis.filter(n => n.tag === 'li' && n.children.some(k => k.tag === 'button' && /Mostrar mais/.test(k.textContent))).length, 1);
    assert.equal(lis.filter(n => n.tag === 'li').length, 51);
    const moreBtn = lis.flatMap(n => n.tag === 'li' ? n.children : []).find(n => n.tag === 'button' && /Mostrar mais/.test(n.textContent));
    assert.ok(moreBtn);
    moreBtn.dispatch('click');
    await tick();
    const lis2 = m.wrapper().children.find(n => n.tag === 'ul').children;
    assert.equal(lis2.filter(n => n.tag === 'li').length, 60);
    const texts = [];
    (function walk(n) {
      if (!n || typeof n !== 'object') return;
      if (typeof n.textContent === 'string' && n.textContent) texts.push(n.textContent);
      for (const ch of (n.children || [])) walk(ch);
    })(m.wrapper());
    assert.ok(texts.some(x => x.includes('leak 59')), '51st row reachable after show-more');
    const [top2, bottom2] = statusParas(m);
    assert.match(top2.textContent, /Busca concluída/);
    assert.equal(bottom2.textContent, '');
    assert.deepEqual(c.getState().rows.map(r => r.id).length, 60);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('setText never concatenates: status has no element children', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'leak', updatedAt: 1, retainedBy: {} }],
    scanImpl: async () => {},
  });
  try {
    const c = m.dispose.controller;
    await c.submit('leak');
    await c.submit('leak');
    await c.submit('other');
    const [top, bottom] = statusParas(m);
    assert.equal(top.children.length, 0);
    assert.equal(bottom.children.length, 0);
    assert.ok(!/leak.*leak|other.*other/.test(top.textContent + bottom.textContent));
  } finally {
    m.dispose();
    m.restore();
  }
});

test('phase line sits immediately above the field, never inside the list wrapper', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
    scanImpl: () => new Promise(() => {}),
  });
  try {
    const phase = headerPhase(m);
    // Placed as the previous sibling of the header block: above the field,
    // outside the native header (input untouched) and outside the wrapper.
    assert.equal(phase.parentNode, m.header.parentNode);
    assert.deepEqual(
      m.header.parentNode.children.indexOf(phase) + 1,
      m.header.parentNode.children.indexOf(m.header),
    );
    assert.equal(phase.getAttribute('role'), 'status');
    const w = m.wrapper();
    assert.ok(w.children.every(n => n.tag !== 'p' || n === w.children[w.children.length - 1]),
      'wrapper carries rows plus the bottom summary only');
    // Native input untouched: same parent, no new attributes.
    assert.equal(m.native.parentNode, m.header);
    assert.equal(m.native.getAttribute('aria-hidden'), null);
    // Searching text renders in the header line, not in the wrapper.
    const c = m.dispose.controller;
    m.native.value = 'pool';
    m.native.dispatch('input', { stopPropagation() {} });
    m.native.dispatch('keydown', { key: 'Enter', preventDefault() {} });
    await tick();
    await tick();
    assert.match(headerPhase(m).textContent, /Buscando/);
    assert.ok(w.children.every(n => n.tag !== 'p' || !/Buscando/.test(n.textContent)));
  } finally {
    m.dispose();
    m.restore();
  }
});

test('done shows "Busca concluída." above the field and keeps the summary below', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
  });
  try {
    const c = m.dispose.controller;
    await c.submit('pool');
    const [top, bottom] = statusParas(m);
    assert.match(top.textContent, /Busca concluída/);
    // Summary line keeps its own (different) copy; never a repeat.
    assert.ok(!/Busca concluída/.test(bottom.textContent));
  } finally {
    m.dispose();
    m.restore();
  }
});

test('done with zero hits keeps the explicit empty copy above the field', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
    scanImpl: async () => {},
  });
  try {
    const c = m.dispose.controller;
    await c.submit('zzz-no-such-content');
    const [top, bottom] = statusParas(m);
    assert.match(top.textContent, /Nenhuma sessão correspondente/);
    assert.equal(bottom.textContent, '');
  } finally {
    m.dispose();
    m.restore();
  }
});

test('typing during an in-flight scan aborts it and resets to idle titles', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const aborted = [];
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
    scanImpl: async ({ signal }) => { await gate; aborted.push(signal.aborted); },
  });
  try {
    const c = m.dispose.controller;
    const p = c.submit('pool');
    await tick();
    assert.equal(c.getState().status, 'searching');
    m.native.value = 'poo';
    m.native.dispatch('input', { stopPropagation() {} });
    await tick();
    assert.equal(c.getState().status, 'idle');
    assert.deepEqual(c.getState().rows.map(r => r.id), ['s1']);
    release();
    await p;
    assert.equal(aborted[0], true);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('Enter during an in-flight scan restarts with the new term', async () => {
  const seen = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
    scanImpl: async ({ term, signal }) => {
      seen.push(term);
      if (term === 'pool') await firstGate;
    },
  });
  try {
    const c = m.dispose.controller;
    const p1 = c.submit('pool');
    await tick();
    assert.equal(c.getState().status, 'searching');
    m.native.value = 'pool notes';
    m.native.dispatch('keydown', { key: 'Enter', preventDefault() {} });
    releaseFirst();
    await p1;
    await tick();
    await tick();
    assert.deepEqual(seen, ['pool', 'pool notes']);
    assert.equal(c.getState().status, 'done');
    assert.equal(c.getState().rows.length >= 1, true);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('header swap re-homes the phase line above the new header', async () => {
  const m = mountShell({
    rows: [{ id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} }],
  });
  try {
    const before = headerPhase(m);
    const header2 = fakeNodeShim(m);
    m.doc.header = header2;
    FakeMO.fire();
    await tick();
    const after = headerPhase(m);
    assert.equal(after.parentNode, header2.parentNode);
    assert.deepEqual(
      header2.parentNode.children.indexOf(after) + 1,
      header2.parentNode.children.indexOf(header2),
    );
    assert.ok(before !== after || before.parentNode === header2.parentNode);
  } finally {
    m.dispose();
    m.restore();
  }
});

function fakeNodeShim(m) {
  const header2 = m.doc.createElement('div');
  const btn2 = m.doc.createElement('button');
  btn2.setAttribute('aria-expanded', 'true');
  const input2 = m.doc.createElement('input');
  input2.type = 'text';
  header2.appendChild(btn2);
  header2.appendChild(input2);
  m.doc.shell.appendChild(header2);
  m.doc.header = header2;
  m.doc.headerButtons = [btn2];
  m.doc.nativeInput = input2;
  return header2;
}

test('mounts degraded with no header/list-area and stays observing', () => {
  const createSearchGlobal = load();
  const doc = fakeDocument();
  const restoreGlobals = installGlobals(doc);
  try {
    const dispose = createSearchGlobal({ get: () => undefined }, {
      React, t, openFind: async () => {}, scanGlobal: async () => {},
    });
    assert.equal(typeof dispose, 'function');
    assert.equal(FakeMO.live(), 1);
    assert.doesNotThrow(() => dispose());
    assert.equal(FakeMO.live(), 0);
  } finally {
    restoreGlobals();
  }
});

test('renders every received row: no result cap in state', async () => {
  const rows = [];
  for (let i = 0; i < 30; i++) {
    rows.push({ id: `s${i}`, title: `leak ${i}`, updatedAt: i, retainedBy: {} });
  }
  const m = mountShell({ rows });
  try {
    const c = m.dispose.controller;
    await c.submit('leak');
    assert.equal(c.getState().rows.length, 30);
    assert.equal(c.getState().hasMore, false);
  } finally {
    m.dispose();
    m.restore();
  }
});

function installFrames(doc) {
  const frames = new Map();
  const cancelled = [];
  let nextId = 1;
  doc.defaultView.requestAnimationFrame = (cb) => {
    const id = nextId++;
    frames.set(id, cb);
    return id;
  };
  doc.defaultView.cancelAnimationFrame = (id) => {
    cancelled.push(id);
    frames.delete(id);
  };
  return {
    frames,
    cancelled,
    runNext() {
      const entry = frames.entries().next().value;
      if (entry === undefined) return false;
      frames.delete(entry[0]);
      entry[1](16);
      return true;
    },
  };
}

test('batches entirely inside [data-chat-flow] skip observer work until a relevant mutation arrives', async () => {
  const m = mountShell();
  try {
    const chatFlow = fakeNode('div', m.doc);
    chatFlow.setAttribute('data-chat-flow', '');
    m.doc.shell.appendChild(chatFlow);
    const message = fakeNode('div', m.doc);
    chatFlow.appendChild(message);
    const before = m.doc.queries.length;
    FakeMO.fire([{ target: message }]);
    await tick();
    assert.equal(m.doc.queries.length, before, 'transcript-only batch must not reconcile the shell');
    m.searchBtn.setAttribute('aria-expanded', 'true');
    FakeMO.fire([{ target: m.searchBtn }]);
    await tick();
    assert.equal(m.dispose.controller.getState().expanded, true, 'later header work still runs');
    assert.equal(m.native.focused, true);
  } finally {
    m.dispose();
    m.restore();
  }
});

test('observer work is coalesced into at most one requestAnimationFrame flush', async () => {
  const m = mountShell();
  try {
    const frames = installFrames(m.doc);
    const before = m.doc.queries.length;
    FakeMO.fire([{ target: m.doc.shell }]);
    FakeMO.fire([{ target: m.doc.shell }]);
    FakeMO.fire([{ target: m.doc.shell }]);
    assert.equal(frames.frames.size, 1, 'three relevant batches schedule one frame');
    assert.equal(m.doc.queries.length, before, 'no DOM work runs before the frame');
    assert.equal(frames.runNext(), true);
    await tick();
    assert.ok(m.doc.queries.length > before, 'the scheduled frame performs the work');
    assert.equal(frames.frames.size, 0, 'the frame callback is consumed once');
    FakeMO.fire([{ target: m.doc.shell }]);
    assert.equal(frames.frames.size, 1, 'a later batch schedules a fresh frame');
  } finally {
    m.dispose();
    m.restore();
  }
});

test('opening the search focuses the field at once, even with a frame pending', async () => {
  const m = mountShell();
  try {
    const frames = installFrames(m.doc);
    FakeMO.fire([{ type: 'childList', target: m.doc.shell }]);
    assert.equal(frames.frames.size, 1);
    m.searchBtn.setAttribute('aria-expanded', 'true');
    FakeMO.fire([{ type: 'attributes', target: m.searchBtn }]);
    assert.equal(m.native.focused, true, 'the next keystroke must land in the field');
    assert.equal(frames.frames.size, 0, 'the immediate pass replaces the pending frame');
    m.searchBtn.setAttribute('aria-expanded', 'false');
    FakeMO.fire([{ type: 'attributes', target: m.searchBtn }]);
    assert.equal(m.dispose.controller.getState().expanded, false, 'a quick close is not lost');
  } finally {
    m.dispose();
    m.restore();
  }
});

test('removing a node that contains a chat-flow is never ignored as chat-only', async () => {
  const m = mountShell();
  try {
    const frames = installFrames(m.doc);
    const outerChat = fakeNode('div', m.doc);
    outerChat.setAttribute('data-chat-flow', '');
    m.doc.shell.appendChild(outerChat);
    const container = fakeNode('div', m.doc);
    const nestedChat = fakeNode('div', m.doc);
    nestedChat.setAttribute('data-chat-flow', '');
    container.appendChild(nestedChat);
    const before = m.doc.queries.length;
    FakeMO.fire([{ target: outerChat, removedNodes: [container] }]);
    assert.equal(frames.frames.size, 1, 'a removal carrying a chat-flow stays relevant');
    frames.runNext();
    await tick();
    assert.ok(m.doc.queries.length > before, 'the removal still triggers reconciliation');
  } finally {
    m.dispose();
    m.restore();
  }
});

test('dispose cancels the pending observer frame and its late callback does no work', async () => {
  const m = mountShell();
  try {
    const frames = installFrames(m.doc);
    FakeMO.fire([{ target: m.doc.shell }]);
    assert.equal(frames.frames.size, 1);
    const [id, callback] = frames.frames.entries().next().value;
    m.dispose();
    assert.ok(frames.cancelled.includes(id), 'the pending frame is cancelled with its id');
    const afterDispose = m.doc.queries.length;
    callback(16);
    await tick();
    assert.equal(m.doc.queries.length, afterDispose, 'a frame delivered after cancel does nothing');
    assert.equal(FakeMO.live(), 0);
  } finally {
    m.restore();
  }
});
