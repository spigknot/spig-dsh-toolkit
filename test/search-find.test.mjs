import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Integrated harness: real view factory + controller, real slot shapes,
// t(pt,en) dictionaries, binding.eventSource window, snapshot anchors,
// view scope, childNodes text walk.
function loadCreateSearchFind() {
  const root = new URL('../src/client/', import.meta.url);
  const viewSrc = readFileSync(new URL('search-find-view.js', root), 'utf8');
  const findSrc = readFileSync(new URL('search-find.js', root), 'utf8');
  return new Function(`${viewSrc}\n${findSrc}\nreturn createSearchFind;`)();
}

function makeReact(seen) {
  return {
    createElement: (type, props, ...children) => {
      const node = { type, props: props ?? {}, children };
      seen.push(node);
      return node;
    },
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  };
}

function makeT(lang) {
  return (pt, en) => (lang === 'pt' ? pt : en);
}

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), children: [], childNodes: [], style: {}, dataset: {},
    attributes: {}, parentNode: null, textContent: '', value: '', scrolled: null, listeners: {},
    setAttribute(k, v) {
      this.attributes[String(k)] = String(v);
      if (String(k).startsWith('data-')) {
        const name = String(k).slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[name] = String(v);
      }
    },
    getAttribute(k) { return this.attributes[k]; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    removeEventListener() {},
    // Real DOM semantics: text nodes land in childNodes only; elements land
    // in both. Element.children never contains text.
    appendChild(c) {
      c.parentNode = this;
      if (c.nodeType === 3) this.childNodes.push(c);
      else { this.children.push(c); this.childNodes.push(c); }
      return c;
    },
    insertBefore(c, ref) {
      c.parentNode = this;
      const list = c.nodeType === 3 ? this.childNodes : this.children;
      const i = ref ? list.indexOf(ref) : -1;
      if (i === -1) { this.children.push(c); this.childNodes.push(c); }
      else {
        if (c.nodeType === 3) this.childNodes.splice(this.childNodes.indexOf(ref) === -1 ? this.childNodes.length : this.childNodes.indexOf(ref), 0, c);
        else { this.children.splice(i, 0, c); this.childNodes.splice(i, 0, c); }
      }
      return c;
    },
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
        this.parentNode.childNodes = (this.parentNode.childNodes || []).filter((x) => x !== this);
        this.parentNode = null;
      }
    },
    scrollIntoView(opts) { this.scrolled = opts ?? true; },
    click() { for (const fn of this.listeners.click || []) fn({ preventDefault() {} }); },
  };
  return el;
}

function makeTextNode(value) {
  return { nodeType: 3, nodeValue: String(value), parentNode: null };
}

function makeDocument() {
  const rows = [];
  const body = makeEl('body');
  const scroller = makeEl('div');
  scroller.setAttribute('data-conversation-scroll', '1');
  body.appendChild(scroller);
  scroller.querySelector = (selector) => {
    const m = /^\[data-chat-anchor-key="((?:[^"\\]|\\.)*)"\]$/.exec(selector);
    if (!m) return null;
    const key = m[1].replace(/\\(.)/g, '$1');
    return rows.find((r) => r.getAttribute('data-chat-anchor-key') === key) || null;
  };
  const doc = {
    body,
    __scroller: scroller,
    createElement: (tag) => makeEl(tag),
    createTextNode: (text) => makeTextNode(text),
    querySelector(selector) {
      if (selector === '[data-conversation-scroll]') return scroller;
      return scroller.querySelector(selector);
    },
    querySelectorAll() { return []; },
  };
  // Text directly under the row (childNodes only) plus a nested block, like
  // real rendered messages with several blocks.
  doc.addAnchorRow = (key, ...blockTexts) => {
    const row = makeEl('div');
    row.setAttribute('data-chat-anchor-key', key);
    for (const text of blockTexts) {
      const block = makeEl('div');
      block.appendChild(makeTextNode(text));
      row.appendChild(block);
    }
    scroller.appendChild(row);
    rows.push(row);
    return row;
  };
  doc.addDecoyRow = (key, text) => {
    const row = makeEl('div');
    row.setAttribute('data-chat-anchor-key', key);
    row.appendChild(makeTextNode(text));
    body.appendChild(row);
    return row;
  };
  return doc;
}

function makeRange() {
  return {
    startContainer: null, startOffset: 0, endContainer: null, endOffset: 0,
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
    setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
  };
}

async function withHighlightEnv(fn) {
  const seenRanges = [];
  const prevCSS = globalThis.CSS;
  const prevHighlight = globalThis.Highlight;
  const store = new Map();
  globalThis.CSS = { escape: (s) => String(s).replace(/["\\]/g, '\\$&'), highlights: store };
  globalThis.Highlight = function (range) { this.range = range; seenRanges.push(range); };
  try {
    return await fn({ store, seenRanges });
  } finally {
    if (prevCSS === undefined) delete globalThis.CSS;
    else globalThis.CSS = prevCSS;
    if (prevHighlight === undefined) delete globalThis.Highlight;
    else globalThis.Highlight = prevHighlight;
  }
}

function makeSnapshot(nodes) {
  const listeners = new Set();
  const snap = {
    __nodes: nodes,
    getSnapshot: () => ({
      order: nodes.map((n) => n.key),
      nodes: { source: (key) => ({ getSnapshot: () => nodes.find((n) => n.key === key) || null }) },
    }),
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    emit() { for (const fn of [...listeners]) fn(); },
    addNode(node) { nodes.push(node); },
  };
  return snap;
}

function makeRetainInfo(referenceCount = 1) {
  const listeners = new Set();
  const state = { info: { referenceCount, retainedBy: { mainView: referenceCount > 0 ? 1 : 0 } } };
  return {
    __state: state,
    __emit() { for (const fn of [...listeners]) fn(); },
    getSnapshot: () => state.info,
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

function makeSessions({ entries = [], mainId = 's1', loadThroughImpl, origins = {}, retain } = {}) {
  const calls = [];
  const eventSourceListeners = new Set();
  const eventSource = {
    getSnapshot: () => ({ entries, revision: 1 }),
    subscribe(fn) { eventSourceListeners.add(fn); return () => { eventSourceListeners.delete(fn); }; },
  };
  const session = {
    id: mainId,
    loadThrough: async (seq) => {
      calls.push(seq);
      if (loadThroughImpl) await loadThroughImpl(seq);
    },
  };
  const retainInfo = retain || makeRetainInfo(1);
  return {
    __loadThroughCalls: calls,
    __session: session,
    binding: (id) => (mainId && id === mainId ? { session, eventSource } : undefined),
    retainInfo: (id) => (mainId && id === mainId ? retainInfo : undefined),
    list: {
      getSnapshot: () => ({
        byId: mainId ? { [mainId]: { id: mainId, retainedBy: { mainView: 1 }, origin: origins[mainId] } } : {},
      }),
    },
  };
}

function makeSlots() {
  const regs = [];
  const api = {
    __regs: regs,
    __current: null,
    inject(slot, cb) {
      api.__current = slot;
      try { return cb(); } finally { api.__current = null; }
    },
    register(options, component) {
      const rec = { slot: api.__current, options, component };
      regs.push(rec);
      return () => { const i = regs.indexOf(rec); if (i >= 0) regs.splice(i, 1); };
    },
  };
  return api;
}

function makeCtx({ doc, sessions, slots, uiConversation } = {}) {
  const services = { sessions, uiConversation };
  return {
    document: doc,
    sessions,
    slots,
    get: (name) => services[name],
    effect: () => () => {},
  };
}

function flush(ms = 0) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function registrationsFor(slots, slot) {
  return slots.__regs.filter((r) => r.slot === slot);
}

function testEnv({ lang = 'en', snapshotNodes = [], windowEntries = [], loadThroughImpl, origins, mainId = 's1' } = {}) {
  const seen = [];
  const slots = makeSlots();
  const doc = makeDocument();
  const sessions = makeSessions({ entries: windowEntries, loadThroughImpl, origins, mainId });
  const snap = makeSnapshot(snapshotNodes);
  const targetCalls = [];
  const uiConversation = {
    binding: () => ({
      target: (name) => {
        targetCalls.push(name);
        return name === 'chat' ? snap : undefined;
      },
    }),
  };
  const scanCalls = [];
  let resolveScan = null;
  const scanSession = (args) => {
    scanCalls.push(args);
    return new Promise((resolve) => { resolveScan = resolve; });
  };
  const createSearchFind = loadCreateSearchFind();
  const api = createSearchFind(makeCtx({ doc, sessions, slots, uiConversation }), { React: makeReact(seen), t: makeT(lang), scanSession });
  return { seen, slots, doc, sessions, snap, targetCalls, scanCalls, scanSession, api, resolveScan: () => resolveScan };
}

test('mount registers the trigger and panel in real native slots', () => {
  const { slots, api } = testEnv();
  const triggers = registrationsFor(slots, 'conversation.session.header.utilities');
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].options.id, 'spig-search-find');
  assert.equal(typeof triggers[0].options.inject, 'function');
  assert.deepEqual(triggers[0].options.inject('anything'), {});
  assert.equal(triggers[0].options.label(), 'Find in conversation');
  const panels = registrationsFor(slots, 'shell.overlay');
  assert.equal(panels.length, 1);
  assert.equal(panels[0].options.id, 'spig-search-find-panel');
  const tree = triggers[0].component({ sessionId: 's9' });
  assert.equal(tree.type, 'button');
  tree.props.onClick();
  const panel = panels[0].component();
  assert.equal(panel.type, 'section');
  api.dispose();
  assert.equal(slots.__regs.length, 0);
});

test('chat snapshot comes from ui.binding.target(chat)', async () => {
  const { targetCalls, scanCalls, api, resolveScan } = testEnv({
    windowEntries: [{ event: { seq: 1, type: 'user/message', data: { id: 'a' } } }],
    snapshotNodes: [{ key: '13:input-messagea', anchorSeq: 1 }],
  });
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([{ seq: 1, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha' }]);
  resolveScan()();
  await flush();
  assert.equal(handle.getState().total, 1);
  assert.ok(targetCalls.includes('chat'));
  api.dispose();
});

test('trigger opens the panel idle and Enter starts a scan on the slot session', async () => {
  const { slots, scanCalls, api } = testEnv();
  const trigger = registrationsFor(slots, 'conversation.session.header.utilities')[0].component;
  const panel = registrationsFor(slots, 'shell.overlay')[0].component;
  assert.equal(panel(), null);
  trigger({ sessionId: 's1' }).props.onClick();
  assert.equal(scanCalls.length, 0);
  const tree = panel();
  assert.equal(tree.type, 'section');
  const input = (function walk(n) {
    if (!n || typeof n !== 'object') return null;
    if (n.type === 'input') return n;
    for (const c of n.children || []) { const f = walk(c); if (f) return f; }
    return null;
  })(tree);
  assert.ok(input);
  input.props.onChange({ target: { value: 'alpha' } });
  input.props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  assert.equal(scanCalls.length, 1);
  assert.equal(scanCalls[0].sessionId, 's1');
  assert.equal(scanCalls[0].term, 'alpha');
  api.dispose();
});

test('open() validates its target before scanning', () => {
  const { api } = testEnv();
  const idle = api.open('', '  ');
  assert.equal(idle.getState().status, 'idle');
  assert.equal(idle.getState().panelOpen, true);
  api.dispose();

  const createSearchFind = loadCreateSearchFind();
  const apiNoScan = createSearchFind(
    makeCtx({ doc: makeDocument(), sessions: makeSessions({}), slots: makeSlots(), uiConversation: null }),
    { React: makeReact([]), t: makeT('en'), scanSession: null },
  );
  const unavailable = apiNoScan.open('s1', 'alpha');
  assert.equal(unavailable.getState().error, 'scan-unavailable');
  apiNoScan.dispose();

  const apiAlone = createSearchFind(
    makeCtx({ doc: makeDocument(), sessions: makeSessions({ mainId: null }), slots: makeSlots(), uiConversation: null }),
    { React: makeReact([]), t: makeT('en'), scanSession: async () => ({}) },
  );
  const noSession = apiAlone.open(null, 'alpha');
  assert.equal(noSession.getState().error, 'no-session');
  apiAlone.dispose();
});

test('scan pages keep the first sorted hit active and the counter follows real occurrences', async () => {
  const { slots, scanCalls, api, resolveScan } = testEnv({
    windowEntries: [
      { event: { seq: 40, type: 'user/message', data: { id: 'b' } } },
      { event: { seq: 3, type: 'user/message', data: { id: 'a' } } },
    ],
    snapshotNodes: [{ key: '13:input-messagea', anchorSeq: 3 }, { key: '13:input-messageb', anchorSeq: 40 }],
  });
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([{ seq: 40, block: 0, offset: 6, length: 5, ordinal: 0, snippet: 'alpha tail' }]);
  scanCalls[0].onPage([{ seq: 3, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha here' }]);
  resolveScan()();
  await flush();
  const state = handle.getState();
  assert.equal(state.total, 2);
  assert.equal(state.current.seq, 3);
  const panel = registrationsFor(slots, 'shell.overlay')[0].component;
  assert.ok(JSON.stringify(panel()).includes('1/2'));
  api.dispose();
});

test('navigation pages history, resolves the exact anchor and highlights without touching the DOM', async () => {
  const nodes = [{ key: '13:input-messagea', anchorSeq: 3 }, { key: '13:input-messageb', anchorSeq: 44 }];
  const entries = [
    { event: { seq: 3, type: 'user/message', data: { id: 'a', content: [{ type: 'text', text: 'alpha here' }] } } },
    { event: { seq: 44, type: 'user/message', data: { id: 'b', content: [{ type: 'text', text: 'so alpha tail' }] } } },
  ];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { sessions, scanCalls, api, resolveScan, doc } = env;
  const row3 = doc.addAnchorRow('13:input-messagea', 'alpha here');
  const row44 = doc.addAnchorRow('13:input-messageb', 'so alpha tail');
  const before44 = row44.childNodes.length;
  doc.createRange = () => makeRange();
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([
    { seq: 3, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha here' },
    { seq: 44, block: 0, offset: 3, length: 5, ordinal: 0, snippet: 'alpha tail' },
  ]);
  resolveScan()();
  await flush();
  await withHighlightEnv(async ({ store }) => {
    const first = await handle.next();
    assert.equal(first.ok, true);
    assert.deepEqual(sessions.__loadThroughCalls, [44]);
    assert.ok(row44.scrolled);
    assert.ok(store.has('spig-search-find-active'));
    assert.equal(row44.childNodes.length, before44);
    const second = await handle.prev();
    assert.equal(second.ok, true);
    assert.deepEqual(sessions.__loadThroughCalls, [44, 3]);
    assert.ok(row3.scrolled);
    assert.ok(store.has('spig-search-find-active'));
  });
  api.dispose();
});

test('repeat occurrences in one message navigate by distinct offsets', async () => {
  const nodes = [{ key: '13:input-messagea', anchorSeq: 3 }];
  const entries = [{ event: { seq: 3, type: 'user/message', data: { id: 'a', content: [{ type: 'text', text: 'um azul e outro azul' }] } } }];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { scanCalls, api, resolveScan, doc } = env;
  doc.addAnchorRow('13:input-messagea', 'um azul e outro azul');
  doc.createRange = () => makeRange();
  const handle = api.open('s1', 'alpha');
  // Real scanner snippet: the same context window for both repeats.
  scanCalls[0].onPage([
    { seq: 3, block: 0, offset: 3, length: 4, ordinal: 0, snippet: 'um azul e outro azul' },
    { seq: 3, block: 0, offset: 16, length: 4, ordinal: 1, snippet: 'um azul e outro azul' },
  ]);
  resolveScan()();
  await flush();
  assert.equal(handle.getState().total, 2);
  await withHighlightEnv(async () => {
    await handle.next();
    const first = globalThis.CSS.highlights.get('spig-search-find-active').range;
    await handle.next();
    const second = globalThis.CSS.highlights.get('spig-search-find-active').range;
    assert.equal(first.startOffset, 16);
    assert.equal(second.startOffset, 3);
    assert.equal(first.startContainer, second.startContainer);
    // Only the two matches are painted, never the whole sentence.
    assert.equal(first.endOffset - first.startOffset, 4);
    assert.equal(second.endOffset - second.startOffset, 4);
  });
  api.dispose();
});

test('concurrent clicks supersede the in-flight step instead of racing it', async () => {
  const nodes = [{ key: '13:input-messagea', anchorSeq: 3 }, { key: '13:input-messageb', anchorSeq: 9 }];
  const entries = [
    { event: { seq: 3, type: 'user/message', data: { id: 'a', content: [{ type: 'text', text: 'alpha one' }] } } },
    { event: { seq: 9, type: 'user/message', data: { id: 'b', content: [{ type: 'text', text: 'alpha two' }] } } },
  ];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { scanCalls, api, resolveScan, doc } = env;
  doc.addAnchorRow('13:input-messagea', 'alpha one');
  doc.addAnchorRow('13:input-messageb', 'alpha two');
  doc.createRange = () => makeRange();
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([
    { seq: 3, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha one' },
    { seq: 9, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha two' },
  ]);
  resolveScan()();
  await flush();
  await withHighlightEnv(async () => {
    const pending = handle.next();
    const latest = handle.next();
    const first = await pending;
    const second = await latest;
    assert.equal(first.ok, false);
    assert.equal(first.reason, 'superseded');
    assert.equal(second.ok, true);
    assert.equal(handle.getState().current.seq, 3);
  });
  api.dispose();
});

test('matches in later blocks with the same words still resolve exactly', async () => {
  const nodes = [{ key: '13:input-messagea', anchorSeq: 5 }];
  const entries = [{ event: { seq: 5, type: 'assistant/message', data: { id: 'm', content: [{ type: 'text', text: 'intro words here' }, { type: 'text', text: 'and alpha lands late' }] } } }];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { scanCalls, api, resolveScan, doc } = env;
  doc.addAnchorRow('13:input-messagea', 'intro words here', 'and alpha lands late');
  doc.createRange = () => makeRange();
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([{ seq: 5, block: 1, offset: 4, length: 5, ordinal: 0, snippet: 'alpha lands' }]);
  resolveScan()();
  await flush();
  await withHighlightEnv(async ({ store }) => {
    const res = await handle.next();
    assert.equal(res.ok, true);
    assert.equal(handle.getState().current.block, 1);
    assert.ok(store.has('spig-search-find-active'));
    assert.equal(handle.getState().excerpt, null);
  });
  api.dispose();
});

test('ordinal without a rendered match falls back to the excerpt, never to the first hit', async () => {
  const nodes = [{ key: '13:input-messagea', anchorSeq: 3 }];
  const entries = [{ event: { seq: 3, type: 'user/message', data: { id: 'a', content: [{ type: 'text', text: 'alpha once' }] } } }];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { slots, scanCalls, api, resolveScan, doc } = env;
  doc.addAnchorRow('13:input-messagea', 'alpha once');
  doc.createRange = () => makeRange();
  const handle = api.open('s1', 'alpha');
  // Ordinal 1 claims a second rendered match that does not exist.
  scanCalls[0].onPage([{ seq: 3, block: 0, offset: 6, length: 5, ordinal: 1, snippet: 'alpha' }]);
  resolveScan()();
  await flush();
  await withHighlightEnv(async ({ store }) => {
    const res = await handle.next();
    assert.equal(res.ok, true);
    assert.equal(store.has('spig-search-find-active'), false);
    const state = handle.getState();
    assert.ok(state.excerpt);
    assert.equal(state.excerpt.approximate, true);
    const panel = registrationsFor(slots, 'shell.overlay')[0].component;
    const dump = JSON.stringify(panel());
    assert.ok(dump.includes('Approximate excerpt'));
  });
  api.dispose();
});

test('diverged markdown falls back to a linked excerpt instead of guessing', async () => {
  const nodes = [{ key: '13:input-messagea', anchorSeq: 25 }];
  const entries = [{ event: { seq: 25, type: 'assistant/message', data: { id: 'm', content: [{ type: 'text', text: 'alpha fixed yesterday and more' }] } } }];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { slots, scanCalls, api, resolveScan, doc } = env;
  const row = doc.addAnchorRow('13:input-messagea', 'relatório totalmente diferente');
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([{ seq: 25, block: 0, offset: 8, length: 5, ordinal: 0, snippet: 'alpha fixed yesterday' }]);
  resolveScan()();
  await flush();
  await handle.next();
  const state = handle.getState();
  assert.equal(state.status, 'ready');
  assert.ok(row.scrolled);
  assert.ok(state.excerpt);
  assert.equal(state.excerpt.approximate, true);
  assert.equal(state.excerpt.seq, 25);
  const panel = registrationsFor(slots, 'shell.overlay')[0].component;
  const dump = JSON.stringify(panel());
  assert.ok(dump.includes('Approximate excerpt'));
  assert.ok(dump.includes('alpha fixed yesterday'));
  api.dispose();
});

test('anchor lookup stays inside the visible view: decoys outside never match', async () => {
  const nodes = [{ key: '13:input-messagea', anchorSeq: 3 }];
  const entries = [{ event: { seq: 3, type: 'user/message', data: { id: 'a', content: [{ type: 'text', text: 'alpha here' }] } } }];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { scanCalls, api, resolveScan, doc } = env;
  const real = doc.addAnchorRow('13:input-messagea', 'alpha here');
  const decoy = doc.addDecoyRow('13:input-messagea', 'alpha here');
  doc.createRange = () => makeRange();
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([{ seq: 3, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha here' }]);
  resolveScan()();
  await flush();
  await withHighlightEnv(async () => { await handle.next(); });
  assert.ok(real.scrolled);
  assert.equal(decoy.scrolled, null);
  api.dispose();
});

test('missing anchor resolves asynchronously after loadThrough publishes it', async () => {
  const nodes = [];
  const entries = [{ event: { seq: 9, type: 'user/message', data: { id: 'a', content: [{ type: 'text', text: 'alpha late' }] } } }];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { sessions, snap, scanCalls, api, resolveScan, doc } = env;
  const row = doc.addAnchorRow('13:input-messagea', 'alpha late');
  doc.createRange = () => makeRange();
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([{ seq: 9, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha late' }]);
  resolveScan()();
  await flush();
  const pending = handle.next();
  // One microtask lets loadThrough settle and the anchor wait subscribe;
  // the publication below resolves it (a macrotask flush would let the
  // bounded give-up win first, which is also covered by design).
  await Promise.resolve();
  snap.addNode({ key: '13:input-messagea', anchorSeq: 9 });
  snap.emit();
  await withHighlightEnv(async ({ store }) => {
    const res = await pending;
    assert.equal(res.ok, true);
    assert.deepEqual(sessions.__loadThroughCalls, [9]);
    assert.ok(row.scrolled);
    assert.ok(store.has('spig-search-find-active'));
  });
  api.dispose();
});

test('navigation fails explicitly and never selects another session or seq', async () => {
  const { scanCalls, api, resolveScan } = testEnv({
    windowEntries: [{ event: { seq: 9, type: 'user/message', data: { id: 'x' } } }],
    snapshotNodes: [{ key: '13:input-messagex', anchorSeq: 9 }],
    loadThroughImpl: async () => { throw new Error('offline'); },
  });
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([{ seq: 9, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha' }]);
  resolveScan()();
  await flush();
  await handle.next();
  assert.equal(handle.getState().error, 'history-unavailable');
  assert.equal(handle.getState().current, null);
  api.dispose();

  const env2 = testEnv({ windowEntries: [], snapshotNodes: [] });
  let bound = { id: 's1', loadThrough: async () => {}, eventSource: { getSnapshot: () => ({ entries: [] }) } };
  env2.sessions.binding = (id) => (id === 's1' ? { session: bound } : undefined);
  const handle2 = env2.api.open('s1', 'alpha');
  env2.scanCalls[0].onPage([{ seq: 4, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha' }]);
  env2.resolveScan()();
  await flush();
  bound = { id: 's9', loadThrough: async () => {}, eventSource: { getSnapshot: () => ({ entries: [] }) } };
  await handle2.next();
  assert.equal(handle2.getState().error, 'session-changed');
  env2.api.dispose();
});

test('subagent sessions fail explicitly instead of opening as ordinary sessions', () => {
  const { api } = testEnv({ origins: { s1: 'subagent' } });
  const handle = api.open('s1', 'alpha');
  assert.equal(handle.getState().error, 'session-subagent');
  api.dispose();
});

test('released sessions fail explicitly instead of navigating a stale window', async () => {
  const retain = makeRetainInfo(1);
  const nodes = [{ key: '13:input-messagea', anchorSeq: 1 }];
  const entries = [{ event: { seq: 1, type: 'user/message', data: { id: 'a' } } }];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  env.sessions.retainInfo = () => retain;
  env.sessions.__retain = retain;
  const { scanCalls, api, resolveScan } = env;
  const handle = api.open('s1', 'alpha');
  scanCalls[0].onPage([{ seq: 1, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha one' }]);
  resolveScan()();
  await flush();
  assert.equal(handle.getState().total, 1);
  retain.__state.info = { referenceCount: 0, retainedBy: {} };
  retain.__emit();
  await flush();
  assert.equal(handle.getState().error, 'session-changed');
  assert.equal(handle.getState().panelOpen, false);
  api.dispose();
});

test('live snapshot publications rescan and preserve the active seq', async () => {
  const nodes = [
    { key: '13:input-messagea', anchorSeq: 1 },
    { key: '13:input-messageb', anchorSeq: 2 },
  ];
  const entries = [
    { event: { seq: 1, type: 'user/message', data: { id: 'a', content: [{ type: 'text', text: 'alpha one' }] } } },
    { event: { seq: 2, type: 'user/message', data: { id: 'b', content: [{ type: 'text', text: 'alpha two' }] } } },
  ];
  const env = testEnv({ windowEntries: entries, snapshotNodes: nodes });
  const { snap, slots, scanCalls, api, resolveScan, doc } = env;
  doc.addAnchorRow('13:input-messagea', 'alpha one');
  doc.addAnchorRow('13:input-messageb', 'alpha two');
  doc.createRange = () => makeRange();
  const handle = api.open('s1', 'alpha');
  assert.equal(scanCalls.length, 1);
  scanCalls[0].onPage([
    { seq: 1, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha one' },
    { seq: 2, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha two' },
  ]);
  resolveScan()();
  await flush();
  assert.equal(handle.getState().total, 2);
  await withHighlightEnv(async () => {
    await handle.next();
    assert.equal(handle.getState().current.seq, 2);
  });
  // A third message lands: the rescan must keep seq 2 active (2/3),
  // not reset to the first hit (which would read 1/3).
  nodes.push({ key: '13:input-messagec', anchorSeq: 3 });
  entries.push({ event: { seq: 3, type: 'user/message', data: { id: 'c' } } });
  snap.emit();
  await flush();
  assert.equal(scanCalls.length, 2);
  assert.equal(scanCalls[1].sessionId, 's1');
  scanCalls[1].onPage([
    { seq: 1, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha one' },
    { seq: 2, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha two' },
    { seq: 3, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'alpha three' },
  ]);
  resolveScan()();
  await flush();
  // The rescan owns a new state: assert through the visible panel surface.
  const panel = registrationsFor(slots, 'shell.overlay')[0].component;
  const tree = panel();
  assert.ok(JSON.stringify(tree).includes('2/3'));
  api.dispose();
});

test('dispose aborts the scan and unregisters the slots', async () => {
  const { slots, scanCalls, api } = testEnv();
  const handle = api.open('s1', 'delta');
  assert.equal(slots.__regs.length, 2);
  api.dispose();
  assert.equal(scanCalls[0].signal.aborted, true);
  assert.equal(slots.__regs.length, 0);
  scanCalls[0].onPage([{ seq: 1, block: 0, offset: 0, length: 5, ordinal: 0, snippet: 'delta' }]);
  await flush();
  assert.equal(handle.getState().total, 0);
});

test('panel copy follows the requested locale', () => {
  const createSearchFind = loadCreateSearchFind();
  function testSlots() {
    const regs = [];
    const api = { __regs: regs, __current: null,
      inject(s, cb) { api.__current = s; try { return cb(); } finally { api.__current = null; } },
      register(o, c) { const r = { slot: api.__current, options: o, component: c }; regs.push(r); return () => {}; } };
    return api;
  }
  const slotsPt = testSlots();
  const seenPt = [];
  const apiPt = createSearchFind(
    makeCtx({ doc: makeDocument(), sessions: makeSessions({}), slots: slotsPt, uiConversation: { binding: () => ({ target: () => makeSnapshot([]) }) } }),
    { React: makeReact(seenPt), t: (pt) => pt, scanSession: async () => ({}) },
  );
  const slotsEn = testSlots();
  const apiEn = createSearchFind(
    makeCtx({ doc: makeDocument(), sessions: makeSessions({}), slots: slotsEn, uiConversation: { binding: () => ({ target: () => makeSnapshot([]) }) } }),
    { React: makeReact([]), t: (pt, en) => en, scanSession: async () => ({}) },
  );
  const triggerPt = slotsPt.__regs.find((r) => r.slot === 'conversation.session.header.utilities');
  assert.equal(triggerPt.options.label(), 'Localizar na conversa');
  triggerPt.component({ sessionId: 's1' }).props.onClick();
  const panelPt = slotsPt.__regs.find((r) => r.slot === 'shell.overlay').component;
  const treePt = panelPt();
  assert.ok(JSON.stringify(treePt).includes('Localizar na sessão'));
  assert.ok(!JSON.stringify(treePt).includes('Find in session'));
  apiPt.dispose();
  apiEn.dispose();
});
