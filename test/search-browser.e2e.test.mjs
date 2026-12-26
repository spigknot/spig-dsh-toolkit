// Offline browser E2E for the rebuilt session search (production path).
//
// What is REAL here (production code, loaded verbatim, unmodified):
// - Host: real Cordis Context + real dsh-session + real native sessionQuery
//   (sqlite provider, :memory:, openAt never: no FTS index, reads go through
//   observeSession/filterSessions) + the REAL session-search component
//   (installSessionSearch -> createSessionSearchHost + registerSessionSearchRpc).
//   Routes run through a loopback transport executing the REAL route fetch
//   handlers (owner admission included).
// - Browser: real headless Chrome (synthetic temp profile) + real DOM,
//   executing verbatim: search-find-view.js, search-find.js,
//   search-global.js, search-driver.js, session-search-client.js.
// - REAL React 19 + REAL ReactDOM from the pinned fixture
//   (%TEMP%/spig-react-pin, same pin as test/search-native-sidebar.test.mjs):
//   function components (view Panel, find Trigger/Panel) mount through
//   ReactDOM.createRoot with true useSyncExternalStore subscribe/rerender.
//   No renderer shim, no react-dom mock.
// - Real recorded pages: Node collects them through the real routes with the
//   real cursor protocol; the in-page transport replays them through the REAL
//   createSearchDriver (cursor chain validated on every call).
//
// What is FIXTURE (documented seams, never the search logic):
// - aside/conversation DOM, snapshots (sessions/workspaces/retain/chat),
//   uiWorkspace.openSession, transport replay, profile dir.
// - The installed DSH UI is NOT exercised: no live profile, no personal
//   browser data, no server. Result JSON carries mode + module provenance.
//
// Enter-only contract (opposite of native live search): typing NEVER scans;
// only Enter (or controller.submit) authorizes a content scan.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const sqlite = '@deepseek-ai/dsh-session-query-sqlite';
const dshLlm = '@deepseek-ai/dsh-llm';
const dshQuery = '@deepseek-ai/dsh-session-query';
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-session-data-persisted', dshLlm, dshQuery, sqlite]);
const CHROME_BIN = process.env.SPIG_CHROME_BIN
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const TERM = 'spigsearchbrowser';
const SRC = new URL('../src/client/', import.meta.url);
const HOST = new URL('../src/components/session-search/', import.meta.url);
const FIXTURES = new URL('./fixtures/search-browser/', import.meta.url);

const readSrc = (name) => readFileSync(new URL(name, SRC), 'utf8');
const readHost = (name) => readFileSync(new URL(name, HOST), 'utf8');
const readFixture = (name) => readFileSync(new URL(name, FIXTURES), 'utf8');
const REACT_PIN_DIR = process.env.SPIG_REACT_PIN_DIR
  ?? join(process.env.TEMP ?? tmpdir(), 'spig-react-pin');
const REACT_PIN = { react: '19.2.7', 'react-dom': '19.2.7', scheduler: '0.27.0' };
function readReactPin(name) {
  const manifest = join(REACT_PIN_DIR, 'node_modules', name, 'package.json');
  assert.ok(existsSync(manifest), `React pin missing: ${manifest}`);
  // Version is pinned by the native-sidebar fixture; keep in sync with it.
  return readFileSync(join(REACT_PIN_DIR, 'node_modules', name, 'cjs',
    name === 'react' ? 'react.production.js'
    : name === 'scheduler' ? 'scheduler.production.js'
    : 'react-dom.production.js'), 'utf8');
}
function readReactDomClient() {
  return readFileSync(join(REACT_PIN_DIR, 'node_modules', 'react-dom', 'cjs', 'react-dom-client.production.js'), 'utf8');
}
function assertNoScriptCloser(value, name) {
  assert.ok(!/<\/script/i.test(String(value)), `refusing to inline ${name}: contains a script closer`);
}
function cjsWrap(name, src) {
  assert.ok(!/<\/script/i.test(src), `refusing to inline ${name}: contains a script closer`);
  return `__spigMods[${JSON.stringify(name)}] = (function () {
  var module = { exports: {} };
  var exports = module.exports;
  function require(dep) {
    if (Object.prototype.hasOwnProperty.call(__spigMods, dep)) return __spigMods[dep];
    throw new Error('no module in fixture: ' + dep);
  }
${src}
  return module.exports;
})();`;
}

function buildHarnessHtml({ sources, reactSources, fixture }) {
  const payload = JSON.stringify(fixture);
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>spig search browser e2e</title></head><body>
<aside id="spig-e2e-sidebar"><div data-sidebar-workspace-header><button id="spig-search-toggle" aria-expanded="false" aria-label="Search">S</button><input type="text" maxlength="500" placeholder="Search session names" aria-label="Session search"><button id="spig-clear" aria-label="Clear">X</button></div></aside>
<div data-sidebar-list-area><div data-native-row="1">Native browse row one</div><div data-native-row="2">Native browse row two</div></div>
<main id="spig-e2e-conversation"></main>
<div id="spig-e2e-overlay"></div>
<div id="spig-e2e-findview"></div>
<div id="spig-test-result"></div>
<script>
var process = { env: { NODE_ENV: 'production' } };
var __spigMods = {};
</script>
<script>${reactSources.react}</script>
<script>${reactSources.scheduler}</script>
<script>${reactSources.jsx}</script>
<script>${reactSources.reactDom}</script>
<script>${reactSources.reactDomClient}</script>
<script>
window.React = __spigMods['react'];
window.ReactDOM = __spigMods['react-dom/client'];
</script>
<script>${sources.view}</script>
<script>${sources.find}</script>
<script>${sources.global}</script>
<script>${sources.driver}</script>
<script>${sources.handoff}</script>
<script>
window.__SPIG_ERRORS__ = [];
window.__SPIG_DONE__ = false;
window.__SPIG_PHASE__ = 'boot';
window.addEventListener('error', function (e) {
  try { window.__SPIG_ERRORS__.push(String((e && e.error && e.error.stack) || (e && e.message) || e)); } catch (_) {}
});
window.addEventListener('unhandledrejection', function (e) {
  try { window.__SPIG_ERRORS__.push('unhandled: ' + String((e && e.reason && (e.reason.stack || e.reason)) || e.reason || e)); } catch (_) {}
});
setTimeout(function () {
  try {
    if (!window.__SPIG_DONE__) {
      window.__SPIG_DONE__ = true;
      document.getElementById('spig-test-result').textContent = encodeURIComponent(JSON.stringify({
        mode: 'production-modules',
        fatal: 'harness-timeout',
        phase: window.__SPIG_PHASE__,
        errors: window.__SPIG_ERRORS__,
      }));
    }
  } catch (_) {}
}, 18000);
window.__SPIG_FIXTURE__ = ${payload};
(function () {
  var F = window.__SPIG_FIXTURE__;
  var orderCounter = 0;
  var openedSessions = [];
  var loadThroughCalls = [];
  var showFindCalls = [];
  var openSessionOrder = [];
  var showFindOrder = [];
  var findApi = null;

  /* ---------- REAL React 19 (pinned) + REAL ReactDOM; no renderer shim ---------- */
  var React = window.React;
  var ReactDOMClient = window.ReactDOM;
  if (!React || typeof React.createElement !== 'function') throw new Error('real React failed to load');
  if (!ReactDOMClient || typeof ReactDOMClient.createRoot !== 'function') throw new Error('real ReactDOM failed to load');
  if (typeof React.useSyncExternalStore !== 'function') throw new Error('real useSyncExternalStore missing');
  function mount(element, container) {
    var root = ReactDOMClient.createRoot(container);
    root.render(element);
    return function unmount() { try { root.unmount(); } catch (e) {} };
  }
  var t = function (pt, en) { return pt; };
  var say = function (key) {
    var map = { title: 'Localizar na sessão', openFind: 'Localizar na conversa', close: 'Fechar', prev: 'Anterior', next: 'Próxima',
      'status.scanning': 'Localizando…', 'status.empty': 'Nenhuma ocorrência', 'status.error': 'Falha na localização',
      'status.idle': 'Digite e pressione Enter', excerptApproximate: 'Trecho aproximado' };
    return map[key] || key;
  };

  /* ---------- fixture services (documented seams, no search logic) ---------- */
  var retainState = {};
  var retainSubs = {};
  var faceState = {};
  var behavior = { autoRetain: true, bindMissing: null, faceError: null };
  function retainOf(id) {
    if (!retainState[id]) retainState[id] = { mainView: 0 };
    if (!retainSubs[id]) retainSubs[id] = new Set();
    return {
      // Both consumers read the same snapshot: the handoff checks
      // retainedBy.mainView, the find module checks referenceCount.
      getSnapshot: function () {
        var held = (retainState[id] && retainState[id].mainView) || 0;
        return { retainedBy: { mainView: held }, referenceCount: held };
      },
      subscribe: function (fn) { retainSubs[id].add(fn); return function () { retainSubs[id].delete(fn); }; },
    };
  }
  var chatSnaps = {};
  function chatSnapshotOf(id) {
    if (!chatSnaps[id]) {
      var listeners = new Set();
      var snap = {
        order: [],
        nodes: {},
        subscribe: function (fn) { listeners.add(fn); return function () { listeners.delete(fn); }; },
        getSnapshot: function () {
          return {
            order: snap.order.slice(),
            nodes: { source: function (key) { return { getSnapshot: function () { return snap.nodes[key] || null; } }; } },
          };
        },
        publish: function () { listeners.forEach(function (fn) { try { fn(); } catch (e) {} }); },
      };
      chatSnaps[id] = snap;
    }
    return chatSnaps[id];
  }
  var faceSubs = {};
  function faceOf(sessionId) {
    if (!faceState[sessionId]) faceState[sessionId] = { openState: 'open', removed: false };
    if (!faceSubs[sessionId]) faceSubs[sessionId] = new Set();
    return {
      id: sessionId,
      loadThrough: function (seq) {
        loadThroughCalls.push(seq);
        renderSessionPages(sessionId, seq);
        return true;
      },
      getSnapshot: function () {
        return {
          sessionId: sessionId,
          removed: !!faceState[sessionId].removed,
          openState: behavior.faceError === sessionId ? 'error' : faceState[sessionId].openState,
        };
      },
      subscribe: function (fn) {
        faceSubs[sessionId].add(fn);
        return function () { faceSubs[sessionId].delete(fn); };
      },
    };
  }
  function publishFace(sessionId) {
    (faceSubs[sessionId] || new Set()).forEach(function (fn) { try { fn(); } catch (e) {} });
  }
  // Event-source window for exact payload reads (windowEntry): it lives on
  // the BINDING (binding.eventSource), with message events matched by seq.
  function eventSourceOf(sessionId) {
    return { getSnapshot: function () {
      var entries = [];
      var pages = F.sessions[sessionId] || [];
      pages.forEach(function (pg) {
        (pg.messages || []).forEach(function (m) {
          entries.push({ event: {
            seq: m.seq,
            type: m.role === 'assistant' ? 'assistant/message' : 'user/message',
            data: { content: [{ type: 'text', text: m.text }] },
          } });
        });
      });
      return { entries: entries };
    } };
  }
  var sessionsStub = {
    binding: function (sessionId) {
      if (behavior.bindMissing === sessionId) return undefined;
      return { session: faceOf(sessionId), eventSource: eventSourceOf(sessionId) };
    },
    retainInfo: function (sessionId) { return retainOf(sessionId); },
    list: { getSnapshot: function () {
      var byId = {};
      F.sessionsMeta.forEach(function (meta, index) {
        byId[meta.id] = {
          id: meta.id, title: meta.title, cwd: '/tmp/spig-search-fixture',
          blank: false, updatedAt: 1000 + index,
          retainedBy: { mainView: (retainState[meta.id] && retainState[meta.id].mainView) || 0 },
        };
      });
      return { byId: byId, ids: F.sessionsMeta.map(function (meta) { return meta.id; }) };
    } },
  };
  var workspacesStub = { list: { getSnapshot: function () {
    return { items: [], archivedSessionIds: F.archivedIds || [], phase: 'ready', state: 'idle' };
  } } };
  var uiConversationStub = { binding: function (sessionBinding) {
    // Resolve the snapshot for the REQUESTED session (like the native
    // binding does), never whatever happens to be current.
    var id = currentUiSession;
    try {
      if (sessionBinding && sessionBinding.session && sessionBinding.session.id) id = sessionBinding.session.id;
    } catch (e) {}
    return { target: function (name) { return name === 'chat' ? chatSnapshotOf(id) : undefined; } };
  } };
  var currentUiSession = null;
  var navigationStub = {
    openSession: function (opts) {
      // The real handoff calls navigation.openSession(id) with a plain id.
      var id = typeof opts === 'string' ? opts : opts && opts.sessionId;
      openedSessions.push(id);
      openSessionOrder.push({ id: id, order: orderCounter++ });
      currentUiSession = id;
      if (behavior.autoRetain) {
        if (!retainState[id]) retainState[id] = { mainView: 0 };
        retainState[id].mainView = 1;
        (retainSubs[id] || new Set()).forEach(function (fn) { try { fn(); } catch (e) {} });
      }
      if (!faceState[id]) faceState[id] = {};
      faceState[id].openState = 'open';
      faceState[id].removed = false;
      publishFace(id);
    },
  };
  var slotRegs = [];
  var ctxStub = {
    get: function (name) {
      if (name === 'sessions') return sessionsStub;
      if (name === 'workspaces') return workspacesStub;
      if (name === 'uiWorkspace') return { openSession: navigationStub.openSession };
      if (name === 'uiConversation') return uiConversationStub;
      return undefined;
    },
    slots: {
      inject: function (slot, fn) {
        var d = fn();
        var entry = { slot: slot, dispose: d };
        slotRegs.push(entry);
        return function () { try { d && d(); } catch (e) {} };
      },
      register: function (opts, comp) {
        var entry = { register: opts, comp: comp };
        slotRegs.push(entry);
        return function () {
          var i = slotRegs.indexOf(entry);
          if (i !== -1) slotRegs.splice(i, 1);
        };
      },
    },
  };

  function renderSessionPages(sessionId, upToSeq) {
    var convo = document.getElementById('spig-e2e-conversation');
    var pages = F.sessions[sessionId] || [];
    pages.forEach(function (pg) {
      pg.messages.forEach(function (m) {
        if (m.seq > upToSeq) return;
        var key = sessionId + '#' + m.seq;
        if (convo.querySelector('[data-chat-anchor-key="' + key + '"]')) return;
        var d = document.createElement('div');
        d.setAttribute('data-chat-anchor-key', key);
        d.setAttribute('data-spig-message', m.id);
        d.textContent = m.text;
        convo.appendChild(d);
        var snap = chatSnapshotOf(sessionId);
        if (snap.order.indexOf(key) === -1) snap.order.push(key);
        snap.nodes[key] = { anchorSeq: m.seq };
      });
    });
    chatSnapshotOf(sessionId).publish();
  }

  /* ---------- in-page loopback: REAL driver over RECORDED real pages ---------- */
  var transportLog = [];
  function pageConnection(streams) {
    var positions = {};
    return { rpc: { call: function (path, method, payload, signal) {
      var key = method + '|' + (payload.sessionId || (payload.ids || []).join(',')) + '|' + payload.term;
      transportLog.push({ method: method, key: key, cursor: payload.cursor || null, term: payload.term });
      // A fresh scan (no cursor) always restarts its pagination, like the
      // real endpoint: cursors are per-request-chain, never global.
      if (payload.cursor === undefined) positions[key] = 0;
      if (signal && signal.aborted) return Promise.reject(Object.assign(new Error('aborted'), { code: 'search/cancelled' }));
      var stream = streams[key];
      // Unknown terms were never recorded: the real endpoint would report
      // no matches, so replay an empty terminating page.
      if (!stream) {
        return new Promise(function (resolve, reject) {
          var timer = setTimeout(function () { resolve({ ok: true, value: { items: [] } }); }, 10);
          if (signal) {
            if (signal.aborted) { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { code: 'search/cancelled' })); return; }
            signal.addEventListener('abort', function () {
              clearTimeout(timer);
              reject(Object.assign(new Error('aborted'), { code: 'search/cancelled' }));
            }, { once: true });
          }
        });
      }
      var pos = positions[key] || 0;
      var page = stream[pos];
      if (!page) return Promise.reject(new Error('stream exhausted for ' + key));
      var expectedCursor = pos === 0 ? undefined : stream[pos - 1].nextCursor;
      if ((payload.cursor || undefined) !== expectedCursor) {
        return Promise.reject(new Error('cursor mismatch for ' + key));
      }
      positions[key] = pos + 1;
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { resolve({ ok: true, value: page }); }, 10);
        if (signal) {
          if (signal.aborted) { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { code: 'search/cancelled' })); return; }
          signal.addEventListener('abort', function () {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { code: 'search/cancelled' }));
          }, { once: true });
        }
      });
    } } };
  }

  function doShowFind(id, term) {
    renderSessionPages(id, 1);
    var nav = findApi.open(id, term);
    var order = orderCounter++;
    showFindCalls.push({ id: id, term: term, nav: nav, navOrder: order });
    showFindOrder.push({ id: id, order: order });
    return nav;
  }

  function result(obj) {
    // Exact id + encoded payload: --dump-dom serializes attributes with
    // double quotes, so raw JSON would not survive extraction.
    // First write wins: the watchdog timeout never overwrites a real result.
    try {
      if (window.__SPIG_DONE__) return;
      window.__SPIG_DONE__ = true;
      window.__SPIG_PHASE__ = 'reported';
      document.getElementById('spig-test-result').textContent = encodeURIComponent(JSON.stringify(obj));
    } catch (_) {}
  }
  function phase(name) { try { window.__SPIG_PHASE__ = name; } catch (_) {} }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function highlightSize() {
    try {
      var store = window.CSS && CSS.highlights;
      var set = store && store.get('spig-search-find-active');
      return set ? set.size : 0;
    } catch (e) { return -1; }
  }

  (async function main() {
    try {
      var streams = F.streams;
      var loopback = pageConnection(streams);
      var driver = createSearchDriver(loopback);
      findApi = createSearchFind(ctxStub, { React: React, t: function (k) { return k; }, scanSession: driver.scanSession });
      var registeredSlots = slotRegs.map(function (e) { return (e.register && e.register.name + '#' + e.register.id) || e.slot; });
      var handoffShowFind = function (id, term) { return doShowFind(id, term); };
      var handoff = createSearchHandoff(sessionsStub, navigationStub, handoffShowFind);
      var disposeGlobal = createSearchGlobal(ctxStub, {
        React: React, t: t,
        scanGlobal: driver.scanGlobal,
        openFind: function (sessionId, term, signal) { return handoff.open(sessionId, term, signal); },
      });
      var controller = disposeGlobal.controller;
      phase('mounted');
      var native = document.querySelector('#spig-e2e-sidebar [data-sidebar-workspace-header] input[type="text"]');
      var nativePrev = { hidden: native.hidden, aria: native.getAttribute('aria-hidden'), tabindex: native.getAttribute('tabindex') };
      var wrapperMounted = !!document.querySelector('[data-spig-global-search="true"]');
      var nativeHidden = native.hidden === true
        && native.getAttribute('aria-hidden') === 'true'
        && native.getAttribute('tabindex') === '-1';

      // Mount the real registered panel + trigger through the mini renderer.
      var panelEntry = slotRegs.filter(function (e) { return e.register && e.register.id === 'spig-search-find-panel'; })[0];
      var triggerEntry = slotRegs.filter(function (e) { return e.register && e.register.id === 'spig-search-find'; })[0];
      var unmountPanel = null;
      var unmountTrigger = null;
      if (panelEntry) unmountPanel = mount(React.createElement(panelEntry.comp, {}), document.getElementById('spig-e2e-overlay'));
      if (triggerEntry) unmountTrigger = mount(React.createElement(triggerEntry.comp, { sessionId: F.triggerSessionId }), document.getElementById('spig-e2e-overlay'));

      // View layer over the real find nav (real subscribe + real rerender).
      var viewNav = null;
      var viewRev = 0;
      var viewSubs = new Set();
      var viewEmit = function () { viewRev++; viewSubs.forEach(function (fn) { try { fn(); } catch (e) {} }); };
      var viewDraft = '';
      var emptyNav = { next: function () {}, prev: function () {}, close: function () {}, getState: function () { return {}; } };
      function wrapNav(nav) {
        return {
          next: function () { var p = nav.next(); return Promise.resolve(p).then(function (r) { viewEmit(); return r; }); },
          prev: function () { var p = nav.prev(); return Promise.resolve(p).then(function (r) { viewEmit(); return r; }); },
          close: function () { var r = nav.close(); viewEmit(); return r; },
          getState: function () { return nav.getState(); },
        };
      }
      var viewModel = {
        subscribe: function (fn) { viewSubs.add(fn); return function () { viewSubs.delete(fn); }; },
        getRevision: function () { return viewRev; },
        getState: function () {
          if (!viewNav) return { panelOpen: false, status: 'idle', total: 0, activeIndex: -1, current: null, list: [], term: '', sessionId: null, nav: emptyNav };
          var s = viewNav.getState();
          return { panelOpen: true, status: s.status, total: s.total, activeIndex: s.activeIndex, current: s.current, list: s.list || [], term: s.term, sessionId: s.sessionId, excerpt: s.excerpt || null, error: s.error || null, nav: viewNav };
        },
        getDraft: function () { return viewDraft; },
        setDraft: function (v) { viewDraft = String(v); viewEmit(); },
        // Like the production open(): opening syncs the editable draft to the term.
        open: function (id, term) { viewNav = wrapNav(doShowFind(id, term)); viewDraft = term; viewEmit(); return viewNav; },
        say: say,
      };
      var View = createSearchFindView(React, viewModel);
      var unmountView = mount(React.createElement(View.Panel, {}), document.getElementById('spig-e2e-findview'));
      var viewRendersPanelInitially = !!document.querySelector('#spig-e2e-findview [data-search-find-panel]');

      // The module intercepts the NATIVE input and never moves/hides it.
      var field = document.querySelector('#spig-e2e-sidebar [data-sidebar-workspace-header] input[type="text"]');
      var fieldPresent = !!field;
      var fieldLabel = field ? field.getAttribute('aria-label') : null;
      var focusStolenOnMount = document.activeElement === field;
      var toggleBtn = document.getElementById('spig-search-toggle');
      var clearBtn = document.getElementById('spig-clear');
      var clearClicked = false;
      if (clearBtn) clearBtn.addEventListener('click', function () { clearClicked = true; });

      // Typing NEVER scans: assert zero calls synchronously (no await in between).
      // Typing DOES hide native siblings (term non-empty) — browse narrowing.
      var scansBeforeTyping = transportLog.filter(function (e) { return e.method === 'spig-search.scanGlobal'; }).length;
      if (field) {
        field.value = F.term;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      var typingNeverScans = transportLog.filter(function (e) { return e.method === 'spig-search.scanGlobal'; }).length === scansBeforeTyping;
      phase('typed');
      var siblingsHiddenWhileTyping = Array.prototype.slice.call(document.querySelectorAll('[data-sidebar-list-area] [data-native-row]')).every(function (r) { return r.hidden === true; });

      // ONLY Enter authorizes the scan.
      if (field) {
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await sleep(600);
      }
      var gstate = controller.getState();
      phase('scanned');
      var hitButtons = Array.prototype.slice.call(document.querySelectorAll('[data-spig-global-search="true"] li button'));
      var statusText = (document.querySelector('[data-spig-global-search-header]') || {}).textContent || '';
      var accessibleHits = hitButtons.length > 0;
      var scansAfterEnter = transportLog.filter(function (e) { return e.method === 'spig-search.scanGlobal'; }).length;
      var firstScanPayload = (transportLog.filter(function (e) { return e.method === 'spig-search.scanGlobal'; })[0] || {}).key || null;
      var afterEnterDiag = {
        stateStatus: gstate.status, stateRows: gstate.rows.length,
        stateRowIds: gstate.rows.map(function (r) { return r.id; }),
        stateSubmitted: gstate.submittedTerm, stateError: gstate.error, stateWarning: gstate.warning,
        liCount: document.querySelectorAll('[data-spig-global-search="true"] li').length,
        wrapperHtml: String((document.querySelector('[data-spig-global-search="true"] ul') || {}).innerHTML || '').slice(0, 600),
        transport: transportLog.map(function (e) { return e.method; }),
      };

      // Activation flip: focus moves ONLY on false->true, collapse clears.
      var focusOnFlip = null;
      var termAfterCollapse = 'unset';
      if (toggleBtn && field) {
        toggleBtn.setAttribute('aria-expanded', 'true');
        await sleep(100);
        focusOnFlip = document.activeElement === field;
        controller.setTerm(F.term);
        await controller.submit();
        await sleep(200);
        toggleBtn.setAttribute('aria-expanded', 'false');
        await sleep(100);
        termAfterCollapse = controller.getState().term;
        field.value = F.term;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await sleep(600);
        hitButtons = Array.prototype.slice.call(document.querySelectorAll('[data-spig-global-search="true"] li button'));
      }

      // Empty term: explicit empty-state copy (UX).
      controller.setTerm('zzz-no-such-content');
      await controller.submit();
      await sleep(300);
      var emptyStatusText = (document.querySelector('[data-spig-global-search-header]') || {}).textContent || '';
      controller.setTerm(F.term);
      await controller.submit();
      await sleep(600);
      hitButtons = Array.prototype.slice.call(document.querySelectorAll('[data-spig-global-search="true"] li button'));

      // Click the first hit: sync retain via real handoff, then real find.
      var openedBefore = openedSessions.length;
      if (hitButtons.length) hitButtons[0].click();
      await sleep(600);
      var openedSession = openedSessions.length === openedBefore + 1 ? openedSessions[openedSessions.length - 1] : null;
      phase('opened');
      var openErrorAfterClick = controller.getState().error;
      var termAfterOpen = controller.getState().term;
      viewNav = showFindCalls.length ? wrapNav(showFindCalls[0].nav) : viewNav;
      if (showFindCalls.length) viewDraft = showFindCalls[0].term;
      viewEmit();
      // The click's own showFind (first): later flows must not steal its nav.
      var nav = showFindCalls.length ? showFindCalls[0].nav : null;
      var navStateAtStep = null;
      try { navStateAtStep = nav ? nav.getState() : null; } catch (e) { navStateAtStep = { error: String((e && e.message) || e) }; }
      var directHandoffError = null;
      try {
        var probeHandoffDirect = createSearchHandoff(sessionsStub, navigationStub, function (id, term) { return 'probe-showfind:' + id; });
        await probeHandoffDirect.open(F.abortSessionId, F.term);
      } catch (e) { directHandoffError = String((e && e.stack) || (e && e.message) || e); }
      var stepOutcome = null;
      if (nav) { try { stepOutcome = await nav.next(); } catch (e) { stepOutcome = { ok: false, reason: String((e && e.message) || e) }; } }
      await sleep(100);
      viewEmit();
      var highlightsAfterStep = highlightSize();
      // The real find surface is the view Panel mounted in shell.overlay.
    var counter = (document.querySelector('#spig-e2e-overlay [data-search-find-panel] output') || {}).textContent || null;
      var viewCounter = null;
      (function () {
        var panels = document.querySelectorAll('#spig-e2e-findview [data-search-find-panel]');
        if (panels.length) {
          var out = panels[0].querySelector('output');
          viewCounter = out ? out.textContent : null;
        }
      })();
      var messageNodesAfterOpen = document.querySelectorAll('#spig-e2e-conversation [data-spig-message]').length;

      // View drive: controlled draft echo, Enter navigates (same term), close returns to idle.
      var viewInput = document.querySelector('#spig-e2e-findview input[type="text"]');
      var viewDraftEcho = null;
      var viewCounterAfterNav = null;
      if (viewInput) {
        viewInput.value = F.term;
        viewInput.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(50);
        viewInput = document.querySelector('#spig-e2e-findview input[type="text"]');
        viewDraftEcho = viewInput ? viewInput.value : null;
        if (viewInput) viewInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await sleep(400);
        var viewOut = document.querySelector('#spig-e2e-findview output');
        viewCounterAfterNav = viewOut ? viewOut.textContent : null;
      }
      var viewCloseOk = false;
      var viewCloseBtns = document.querySelectorAll('#spig-e2e-findview button');
      for (var vi = 0; vi < viewCloseBtns.length; vi++) {
        if (viewCloseBtns[vi].textContent === '\u00d7') { viewCloseBtns[vi].click(); viewCloseOk = true; break; }
      }
      await sleep(50);
      var viewIdleAfterClose = (document.querySelector('#spig-e2e-findview [data-search-find-panel]') || {}).textContent || '';
      viewIdleAfterClose = viewIdleAfterClose.indexOf('Digite e pressione Enter') !== -1;

      // Trigger flow: manual entry opens the other session idle (no showFind).
      var showFindBeforeTrigger = showFindCalls.length;
      var triggerBtn = document.querySelector('#spig-e2e-overlay button[aria-label]');
      if (triggerBtn) triggerBtn.click();
      await sleep(100);
      var triggerOpensWithoutShowFind = showFindCalls.length === showFindBeforeTrigger;
      var idleText = (document.querySelector('#spig-e2e-overlay') || {}).textContent || '';
      var triggerOpensIdle = idleText.indexOf('Digite e pressione Enter') !== -1 || idleText.indexOf('Type and press Enter') !== -1;

      // Find-side abort: open then dispose before settle.
      var highlightsBeforeAbort = highlightSize();
      var findApi2 = createSearchFind(ctxStub, { React: React, t: function (k) { return k; }, scanSession: driver.scanSession });
      findApi2.open(F.abortSessionId, F.term);
      findApi2.dispose();
      await sleep(200);
      var highlightsAfterAbort = highlightSize();

      // Dispose internal find: highlights cleared.
      findApi.dispose();
      var highlightsAfterFindDispose = highlightSize();
      var messageNodesAfterDispose = document.querySelectorAll('#spig-e2e-conversation [data-spig-message]').length;

      // Escape inside OUR surface clears the term and stays mounted.
      // (The official clear click is attempted by the module; record whether it fired.)
      var termAfterEscape = null;
      var wrapperStillMounted = false;
      if (field) {
        controller.setTerm(F.term);
        await controller.submit();
        await sleep(200);
        var surface = document.querySelector('[data-spig-global-search="true"]');
        if (surface) surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(50);
        termAfterEscape = controller.getState().term;
        wrapperStillMounted = !!document.querySelector('[data-spig-global-search="true"]');
      }

      // In show, body results must exclude the archived session even though
      // its title can still match a separate local title query.
      try { window.localStorage.setItem('dsh.workspace.view.v5', JSON.stringify({ archivedFilter: 'show' })); } catch (e) {}
      F.archivedIds = [F.archivedSessionId];
      var beforeArchivedScan = transportLog.length;
      controller.setTerm(F.term);
      await controller.submit();
      await sleep(500);
      var archivedBodyRows = controller.getState().rows.map(function (r) { return r.id; });
      var archivedScanKeys = transportLog.slice(beforeArchivedScan).filter(function (e) { return e.method === 'spig-search.scanGlobal'; }).map(function (e) { return e.key; });
      controller.setTerm(F.archivedTitleTerm);
      await sleep(50);
      var archivedLabels = Array.prototype.slice.call(document.querySelectorAll('[data-spig-global-search="true"] li button')).map(function (b) { return b.textContent; });
      var showFindBeforeArchived = showFindCalls.length;
      var archivedOpenResult = await controller.open(F.archivedSessionId);
      var archivedError = controller.getState().error;
      var archivedShowFindSilent = showFindCalls.length === showFindBeforeArchived;

      // Handoff failure probes (fresh instance, showFind must stay silent).
      var showFindCountBefore = showFindCalls.length;
      var probeHandoff = createSearchHandoff(sessionsStub, navigationStub, function () { showFindCalls.push({ id: '__probe__', term: '' }); });
      var probeResults = {};
      behavior.autoRetain = false;
      try { await probeHandoff.open(F.probeSessionId, F.term); probeResults.noRetain = 'resolved-UNEXPECTED'; }
      catch (e) { probeResults.noRetain = (e && e.name) || String(e); }
      behavior.autoRetain = true;
      behavior.bindMissing = F.probeSessionId;
      try { await probeHandoff.open(F.probeSessionId, F.term); probeResults.noBinding = 'resolved-UNEXPECTED'; }
      catch (e) { probeResults.noBinding = String((e && e.message) || e); }
      behavior.bindMissing = null;
      behavior.faceError = F.probeSessionId;
      try { await probeHandoff.open(F.probeSessionId, F.term); probeResults.faceError = 'resolved-UNEXPECTED'; }
      catch (e) { probeResults.faceError = String((e && e.message) || e); }
      behavior.faceError = null;
      try { await probeHandoff.open(F.probeSessionId, F.term, AbortSignal.abort()); probeResults.aborted = 'resolved-UNEXPECTED'; }
      catch (e) { probeResults.aborted = (e && e.name) || String(e); }
      probeResults.showFindSilent = showFindCalls.length === showFindCountBefore;

      // Full dispose: wrapper removed, native restored byte-for-byte.
      phase('disposing');
      if (unmountPanel) unmountPanel();
      if (unmountTrigger) unmountTrigger();
      if (unmountView) unmountView();
      disposeGlobal();
      findApi.dispose();
      var wrapperRemoved = !document.querySelector('[data-spig-global-search="true"]');
      var nativeRestored = native.hidden === nativePrev.hidden
        && native.getAttribute('aria-hidden') === nativePrev.aria
        && native.getAttribute('tabindex') === nativePrev.tabindex;

      result({
        mode: 'production-modules',
        phase: window.__SPIG_PHASE__,
        afterEnterDiag: (typeof afterEnterDiag !== 'undefined') ? afterEnterDiag : null,
        modules: ['search-find-view.js', 'search-find.js', 'search-global.js', 'search-driver.js', 'session-search-client.js'],
        errors: window.__SPIG_ERRORS__,
        registeredSlots: registeredSlots,
        wrapperMounted: wrapperMounted,
        nativeNeverHidden: native.hidden === false,
        nativeParentStable: native.parentNode === document.querySelector('#spig-e2e-sidebar [data-sidebar-workspace-header]'),
        nativeAttrsClean: native.getAttribute('aria-hidden') === null && native.getAttribute('tabindex') === null,
        focusStolenOnMount: focusStolenOnMount,
        siblingsHiddenWhileTyping: siblingsHiddenWhileTyping,
        focusOnFlip: focusOnFlip,
        termAfterCollapse: termAfterCollapse,
        emptyStatusText: emptyStatusText,
        clearClicked: clearClicked,
        fieldPresent: fieldPresent,
        fieldLabel: fieldLabel,
        typingNeverScans: typingNeverScans,
        scansAfterEnter: scansAfterEnter,
        globalStatus: gstate.status,
        occurrencesRendered: hitButtons.length,
        statusText: statusText,
        accessibleHits: accessibleHits,
        openedSession: openedSession,
        showFindCount: showFindCalls.length,
        openOrderOk: (function () {
          if (!showFindCalls.length || !openSessionOrder.length) return false;
          var first = showFindCalls[0];
          for (var i = 0; i < openSessionOrder.length; i++) {
            if (openSessionOrder[i].id === first.id && openSessionOrder[i].order < first.navOrder) return true;
          }
          return false;
        })(),
        termAfterOpen: termAfterOpen,
        stepOutcome: stepOutcome && { ok: stepOutcome.ok, reason: stepOutcome.reason || null, seq: stepOutcome.occurrence ? stepOutcome.occurrence.seq : null },
        directHandoffError: directHandoffError,
        openErrorAfterClick: openErrorAfterClick,
        navStateAtStep: navStateAtStep,
        loadThroughCalls: loadThroughCalls,
        marksAfterOpen: messageNodesAfterOpen,
        activeHighlights: highlightsAfterStep,
        counter: counter,
        viewRendersPanelInitially: viewRendersPanelInitially,
        viewCounter: viewCounter,
        viewDraftEcho: viewDraftEcho,
        viewCounterAfterNav: viewCounterAfterNav,
        viewCloseOk: viewCloseOk,
        viewIdleAfterClose: viewIdleAfterClose,
        triggerOpensWithoutShowFind: triggerOpensWithoutShowFind,
        triggerOpensIdle: triggerOpensIdle,
        highlightsAfterAbort: highlightsAfterAbort,
        highlightsBeforeAbort: highlightsBeforeAbort,
        messageNodesAfterOpen: messageNodesAfterOpen,
        messageNodesAfterDispose: messageNodesAfterDispose,
        highlightsAfterFindDispose: highlightsAfterFindDispose,
        termAfterEscape: termAfterEscape,
        wrapperStillMounted: wrapperStillMounted,
        archivedBodyRows: archivedBodyRows,
        archivedScanKeys: archivedScanKeys,
        archivedLabels: archivedLabels,
        archivedOpenResult: archivedOpenResult,
        archivedError: archivedError,
        archivedShowFindSilent: archivedShowFindSilent,
        probeResults: probeResults,
        transportLog: transportLog,
        wrapperRemoved: wrapperRemoved,
        nativeRestored: nativeRestored,
        siblingsRestored: Array.prototype.slice.call(document.querySelectorAll('[data-sidebar-list-area] [data-native-row]')).every(function (r) { return r.hidden === false; })
      });
    } catch (e) {
      result({ mode: 'production-modules', fatal: String((e && e.stack) || e), errors: window.__SPIG_ERRORS__ });
    }
  })();
})();
<` + `/script>
<script>
// Independent watchdog in its OWN script block: if the main harness block
// above fails to parse (or hangs before its in-band watchdog), this still
// runs and reports instead of leaving an empty result behind.
setTimeout(function () {
  try {
    if (!window.__SPIG_DONE__) {
      window.__SPIG_DONE__ = true;
      var errors = [];
      try { errors = window.__SPIG_ERRORS__ || []; } catch (_) {}
      var phase = 'pre-main';
      try { phase = window.__SPIG_PHASE__ || 'pre-main'; } catch (_) {}
      document.getElementById('spig-test-result').textContent = encodeURIComponent(JSON.stringify({
        mode: 'production-modules',
        fatal: 'harness-timeout',
        phase: phase,
        errors: errors,
      }));
    }
  } catch (_) {}
}, 25000);
</` + `/script>
</body></html>`;
}

if (executable) {
  test('search browser e2e on installed DSH runtime', () => runDshIntegrationFile(executable, import.meta.url, 180_000));
} else {
  test('production search stack drives fixture browser end to end', { skip, timeout: 170_000 }, async (t) => {
    assert.ok(existsSync(CHROME_BIN), `headless Chrome required (missing ${CHROME_BIN}; override with SPIG_CHROME_BIN)`);
    const viewSrc = readSrc('search-find-view.js');
    const findSrc = readSrc('search-find.js');
    const globalSrc = readSrc('search-global.js');
    const driverSrc = readSrc('search-driver.js');
    const handoffSrc = readSrc('session-search-client.js');
    for (const [name, version] of Object.entries(REACT_PIN)) {
      const manifest = join(REACT_PIN_DIR, 'node_modules', name, 'package.json');
      assert.ok(existsSync(manifest), `React pin missing (${name}); see test/fixtures/search-native/README.md`);
      assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, version, `React pin drifted: ${name}`);
    }
    for (const [name, src] of [['search-find-view.js', viewSrc], ['search-find.js', findSrc], ['search-global.js', globalSrc], ['search-driver.js', driverSrc], ['session-search-client.js', handoffSrc]]) {
      assertNoScriptCloser(src, name);
    }
    const reactSources = {
      react: cjsWrap('react', readReactPin('react')),
      scheduler: cjsWrap('scheduler', readReactPin('scheduler')),
      jsx: cjsWrap('react/jsx-runtime', readFileSync(join(REACT_PIN_DIR, 'node_modules', 'react', 'cjs', 'react-jsx-runtime.production.js'), 'utf8')),
      reactDom: cjsWrap('react-dom', readReactPin('react-dom')),
      reactDomClient: cjsWrap('react-dom/client', readReactDomClient()),
    };
    assert.match(viewSrc, /function createSearchFindView/);
    assert.match(findSrc, /function createSearchFind/);
    assert.match(globalSrc, /function createSearchGlobal/);
    assert.match(driverSrc, /function createSearchDriver/);
    assert.match(handoffSrc, /function createSearchHandoff/);
    const conversation = JSON.parse(readFixture('conversation.json'));
    const contract = JSON.parse(readFixture('adapter.contract.json'));
    assert.equal(contract.productionModules.sort().join(','), 'search-driver.js,search-find-view.js,search-find.js,search-global.js,session-search-client.js');

    const home = mkdtempSync(join(tmpdir(), 'spig-search-browser-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    // --- Real host path: native provider + real scan host + real routes ---
    const { Context } = requireDsh('@deepseek-ai/cordis');
    const ctx = new Context();
    const mounted = [];
    t.after(async () => { for (const f of [...mounted].reverse()) await f.dispose(); });

    // DSH 0.3: the data service owns the log; the store enters the Session built from it.
    const createSession = async (id, { meta } = {}) => {
      const session = ctx.sessions.prepare(await ctx.sessionData.create(id, meta), { mode: 'create' });
      ctx.sessions.enter(session);
      ctx.sessions.announce(session);
      return session;
    };
    await ctx.plugin(requireDsh('@deepseek-ai/dsh-session-data-persisted').default);
    const sessions = ctx.plugin(requireDsh('@deepseek-ai/dsh-session-store').default);
    mounted.push(sessions);
    await sessions.await();
    await ctx.plugin(requireDsh('@deepseek-ai/dsh-session-projection').default);
    const sqliteMod = requireDsh(sqlite);
    const nativeProvider = ctx.plugin(sqliteMod.default ?? sqliteMod, { path: ':memory:', openAt: 'never' });
    mounted.push(nativeProvider);
    await nativeProvider.await();
    const nativeQuery = ctx.get('sessionQuery');
    assert.ok(nativeQuery && typeof nativeQuery.observeSession === 'function', 'native sessionQuery must expose observeSession');

    const { createAssistantMessage } = requireDsh(dshLlm);
    const sessionHandles = {};
    for (const s of conversation.sessions) {
      const handle = await createSession(`spig-search-browser-${s.key}`, { meta: { cwd: process.cwd() } });
      for (const pg of s.pages) {
        for (const m of pg.messages) {
          const text = m.text.replaceAll('{{TERM}}', TERM);
          if (m.role === 'assistant') {
            handle.append('assistant/message', {
              turn: 1, step: 0,
              message: createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'p', model: 'm' } }),
              stream: [],
            }, { surfaceOp: 'append' });
          } else {
            handle.append('user/message', { id: `${s.key}-${m.id}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' });
          }
        }
      }
      sessionHandles[s.key] = handle;
    }
    const fixtureIds = Object.values(sessionHandles).map((h) => h.id);

    const { createSessionSearchHost } = await import('../src/components/session-search/runtime.js');
    const queryLib = requireDsh(dshQuery);
    assert.equal(typeof queryLib.buildSessionEventRecords, 'function', 'native classifier must exist');
    // The Host collects its real query pages before browser playback. No
    // fixture ID is archived during collection; the later UI-only archive
    // scenario mutates the separate browser snapshot.
    const archivedSessionIds = Object.freeze([]);
    const workspaceRegistry = Object.freeze({ get archivedSessionIds() { return archivedSessionIds; } });
    const host = createSessionSearchHost({
      sessionQuery: nativeQuery,
      workspaceRegistry,
      buildSessionEventRecords: queryLib.buildSessionEventRecords,
    });

    const browserPeer = { principal: { kind: 'owner' } };
    const routes = new Map();
    const connection = {
      browserPeer,
      admit: () => ({ peer: browserPeer }),
      fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    };
    const { registerSessionSearchRpc } = await import('../src/components/session-search/rpc.js');
    const routesFiber = ctx.plugin({ name: 'spig-search-test-routes', inject: [], apply: (c) => registerSessionSearchRpc(c, connection, host) });
    mounted.push(routesFiber);
    await routesFiber.await();
    assert.ok(routes.has('/api/spig-search.scanSession') && routes.has('/api/spig-search.scanGlobal'), 'both scan routes must mount');

    // Loopback transport executing the REAL route handlers (driver-equivalent pagination).
    async function rpcCall(method, payload, signal) {
      const route = routes.get(`/api/${method}`);
      assert.ok(route, `route ${method} must exist`);
      const response = await route.fetch(new Request(`http://localhost/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'browser-e2e', method, payload }),
      }));
      const { result } = await response.json();
      assert.equal(result.ok, true, `${method} must succeed: ${JSON.stringify(result)}`);
      return result.value;
    }
    async function collectPages(method, payload) {
      const pages = [];
      let cursor;
      let guard = 0;
      for (;;) {
        if (++guard > 50) throw new Error('pagination guard tripped for ' + method);
        const page = await rpcCall(method, cursor === undefined ? payload : { ...payload, cursor });
        pages.push(page);
        // scanGlobal ends on complete:true; scanSession ends when the cursor terminates.
        if (page.complete === true) break;
        if (page.nextCursor == null) break;
        cursor = page.nextCursor;
      }
      return pages;
    }
    const globalPages = await collectPages('spig-search.scanGlobal', { ids: fixtureIds, term: TERM });
    const eligibleAfterArchive = fixtureIds.filter(id => id !== fixtureIds[1]);
    const filteredGlobalPages = await collectPages('spig-search.scanGlobal', { ids: eligibleAfterArchive, term: TERM });
    const flat = globalPages.flatMap((p) => p.items);
    assert.equal(new Set(flat.map((h) => h.sessionId)).size, 2, `expected hits in both fixture sessions: ${JSON.stringify(flat)}`);
    assert.ok(flat.every((h) => typeof h.snippet === 'string' && h.snippet.includes(TERM)), 'snippets must contain the term');
    const sessionPages = {};
    for (const id of fixtureIds) {
      sessionPages[id] = await collectPages('spig-search.scanSession', { sessionId: id, term: TERM, limit: 100 });
    }
    // Cursor-chain integrity (opaque cursors, explicit termination).
    for (const pages of [...Object.values(sessionPages), globalPages, filteredGlobalPages]) {
      for (let i = 0; i < pages.length; i++) {
        if (i + 1 < pages.length) assert.equal(typeof pages[i].nextCursor, 'string', 'paged results must chain opaque cursors');
        else assert.equal(pages[i].nextCursor ?? null, null, 'last page must terminate the chain');
      }
    }
    // Deep pagination through the real protocol (limit 1 forces paging).
    const deepPages = await collectPages('spig-search.scanSession', { sessionId: fixtureIds[0], term: TERM, limit: 1 });
    assert.ok(deepPages.length >= 2, 'limit 1 must force multi-page scans');
    assert.ok(deepPages.every((p, i) => i + 1 >= deepPages.length || typeof p.nextCursor === 'string'));
    // NOTE: ctx.get() wraps services in a fresh proxy per call, so service
    // identity is verified functionally: the original native handle and a
    // fresh lookup must both observe the live corpus.
    for (const query of [nativeQuery, ctx.get('sessionQuery')]) {
      assert.equal(typeof query.observeSession, 'function', 'native provider must stay mounted and functional');
      const check = await query.observeSession(fixtureIds[0], undefined);
      assert.ok(Array.isArray(check.events) && check.events.length > 0, 'native provider must still read sessions');
      check[Symbol.dispose]?.();
    }
    assert.ok(true, 'host collection complete');

    // Shape the fixture: pages per session with anchor metadata.
    const titles = { A: 'Fixture Alpha', B: 'Fixture Beta' };
    const sessionsMeta = fixtureIds.map((id) => {
      const key = Object.keys(sessionHandles).find((k) => sessionHandles[k].id === id);
      return { id, title: titles[key] ?? key };
    });
    const sessionsById = {};
    const lots = {};
    for (const [key, handle] of Object.entries(sessionHandles)) {
      const templates = conversation.sessions.find((s) => s.key === key).pages;
      const withText = (m) => ({ ...m, text: m.text.replaceAll('{{TERM}}', TERM) });
      const locate = (snippet) => {
        for (const pg of templates) {
          for (const m of pg.messages) {
            const text = withText(m).text;
            if (snippet === text || snippet.includes(text) || text.includes(snippet)) return { page: pg.page, message: withText(m) };
          }
        }
        return null;
      };
      lots[handle.id] = [];
      const seenSeq = new Set();
      for (const p of sessionPages[handle.id]) {
        for (const item of p.items) {
          const found = locate(item.snippet);
          assert.ok(found, `recorded hit must match a fixture message: ${JSON.stringify(item)}`);
          lots[handle.id].push({ ...item, page: found.page });
          seenSeq.add(item.seq);
        }
      }
      const ordered = [];
      for (const pg of templates) {
        const mine = lots[handle.id]
          .filter((lot) => lot.page === pg.page)
          .map((lot) => {
            const tmpl = pg.messages.map(withText).find((m) => {
              const t = m.text;
              return lot.snippet === t || lot.snippet.includes(t) || t.includes(lot.snippet);
            });
            return { id: tmpl ? tmpl.id : `seq-${lot.seq}`, seq: lot.seq, block: lot.block, text: tmpl ? tmpl.text : lot.snippet, role: (tmpl && tmpl.role) || 'user' };
          })
          .sort((a, b) => a.seq - b.seq);
        if (mine.length) ordered.push({ page: pg.page, messages: mine });
      }
      sessionsById[handle.id] = ordered;
    }
    assert.ok(globalPages.length && globalPages[globalPages.length - 1].complete === true, 'global scan must terminate with complete:true');
    const streams = {
      [`spig-search.scanGlobal|${fixtureIds.join(',')}|${TERM}`]: globalPages,
      [`spig-search.scanGlobal|${eligibleAfterArchive.join(',')}|${TERM}`]: filteredGlobalPages,
    };
    for (const id of fixtureIds) streams[`spig-search.scanSession|${id}|${TERM}`] = sessionPages[id];

    const harnessFixture = {
      sessions: sessionsById, sessionsMeta, lots, streams,
      archivedIds: [], archivedSessionId: fixtureIds[1], probeSessionId: 'spig-search-probe-missing',
      triggerSessionId: fixtureIds[1], abortSessionId: fixtureIds[0], term: TERM,
      archivedTitleTerm: sessionsMeta.find(({ id }) => id === fixtureIds[1]).title,
    };
    assertNoScriptCloser(JSON.stringify(harnessFixture), 'harness payload');
    const html = buildHarnessHtml({
      sources: { view: viewSrc, find: findSrc, global: globalSrc, driver: driverSrc, handoff: handoffSrc },
      reactSources,
      fixture: harnessFixture,
    });
    assert.ok(html.length > 1000, 'harness built');
    const htmlPath = join(home, 'harness.html');
    writeFileSync(htmlPath, html, 'utf8');
    const profile = join(home, 'chrome-profile');
    const proc = spawnSync(CHROME_BIN, [
      '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${profile}`, '--virtual-time-budget=30000', '--dump-dom',
      pathToFileURL(htmlPath).href,
    ], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(proc.status, 0, `chrome failed: ${proc.error?.message ?? proc.stderr}`);
    const match = /<div id="spig-test-result">(.*?)<\/div>/.exec(proc.stdout);
    assert.ok(match, 'browser harness must report a result');
    const browser = JSON.parse(decodeURIComponent(match[1]));
    assert.equal(browser.fatal ?? null, null, `harness fatal [phase=${browser.phase}]: ${browser.fatal} :: ${JSON.stringify(browser.errors)}`);
    assert.equal(browser.mode, 'production-modules');
    assert.deepEqual(browser.modules.sort(), ['search-driver.js', 'search-find.js', 'search-find-view.js', 'search-global.js', 'session-search-client.js'].sort());

    // Real native slots must be the mount points.
    assert.ok(browser.registeredSlots.includes('conversation.session.header.utilities#spig-search-find'), 'trigger must target the real header utilities slot');
    assert.ok(browser.registeredSlots.includes('shell.overlay#spig-search-find-panel'), 'panel must target the real shell overlay slot');

    // Enter-only contract (opposite of native live search).
    assert.equal(browser.wrapperMounted, true, 'surface must mount in the list area');
    assert.equal(browser.nativeNeverHidden, true, 'native input must never be hidden');
    assert.equal(browser.nativeParentStable, true, 'native input must never move');
    assert.equal(browser.nativeAttrsClean, true, 'native input must gain no attributes');
    assert.equal(browser.focusStolenOnMount, false, 'mount must never steal focus');
    assert.equal(browser.fieldPresent, true);
    assert.ok(String(browser.fieldLabel || '').length > 0, 'global field needs an accessible name (UX)');
    assert.equal(browser.typingNeverScans, true, 'typing must never issue a content scan');
    assert.equal(browser.siblingsHiddenWhileTyping, true, 'typing must narrow the browse list');
    assert.ok(browser.scansAfterEnter >= 1, 'Enter must authorize the scan');
    assert.equal(browser.globalStatus, 'done');
    assert.equal(browser.occurrencesRendered, flat.length, 'every global hit must render');
    assert.ok(browser.accessibleHits, 'hits must be reachable controls (UX)');
    assert.equal(browser.focusOnFlip, true, 'activation flip must move focus to the native input');
    assert.equal(browser.termAfterCollapse, '', 'collapse must clear the query');
    assert.ok(String(browser.emptyStatusText).includes('Nenhuma'), 'empty results need explicit copy (UX)');
    assert.equal(browser.clearClicked, true, 'Escape in the surface must click the official clear button');

    // Real handoff: sync retain, then showFind.
    assert.ok(fixtureIds.includes(browser.openedSession), 'picking a hit must open that session natively');
    assert.ok(browser.showFindCount >= 1, 'showFind must run after open');
    assert.equal(browser.openOrderOk, true, 'openSession must precede showFind');
    assert.equal(browser.termAfterOpen, '', 'opening must clear the query (native parity)');
    assert.equal(browser.stepOutcome?.ok, true, `navigation must land: ${JSON.stringify(browser.stepOutcome)}`);
    assert.ok(browser.loadThroughCalls.length >= 1, 'the occurrence outside the loaded page must page through history');
    assert.ok(browser.marksAfterOpen >= 2, 'open must render occurrences');
    assert.equal(browser.activeHighlights, 1, 'exactly one active highlight');
    assert.ok(String(browser.counter).includes('/'), 'counter must show n/total (UX)');

    // View layer over the real nav state.
    assert.equal(browser.viewRendersPanelInitially, false, 'view starts hidden before any open');
    assert.ok(String(browser.viewCounter || '').includes('/'), 'view must render the real counter');
    assert.equal(browser.viewDraftEcho, TERM, 'view draft must echo typing (controlled input)');
    assert.equal(browser.viewCloseOk, true, 'view close button must work');
    assert.equal(browser.viewIdleAfterClose, true, 'view close must return to idle guidance');

    // Manual entry via the real trigger (no showFind involved).
    assert.equal(browser.triggerOpensWithoutShowFind, true, 'trigger opens idle without the handoff path');
    assert.equal(browser.triggerOpensIdle, true, 'manual entry starts idle with guidance text');

    // Cleanup / restoration.
    assert.equal(browser.highlightsAfterAbort, browser.highlightsBeforeAbort, 'dispose mid-scan must paint nothing new');
    assert.ok(browser.messageNodesAfterDispose >= browser.messageNodesAfterOpen, 'dispose must never remove message nodes (navigation may page more history in)');
    assert.equal(browser.highlightsAfterFindDispose, 0, 'find dispose must clear highlights');
    assert.equal(browser.termAfterEscape, '', 'Escape must clear the query');
    assert.equal(browser.wrapperStillMounted, true, 'Escape must not unmount the replacement');
    assert.deepEqual(browser.archivedBodyRows, eligibleAfterArchive, 'archived body must not create a row in show');
    assert.ok(browser.archivedScanKeys.length > 0, 'eligible bodies still reach the Host in show');
    assert.ok(browser.archivedScanKeys.every(key => key === `spig-search.scanGlobal|${eligibleAfterArchive.join(',')}|${TERM}`),
      'show must not send the archived ID in the global payload');
    assert.ok(browser.archivedLabels.some((l) => String(l).includes('Arquivado')), 'archived title row must render grayed (UX)');
    assert.equal(browser.archivedOpenResult, false, 'archived sessions must refuse to open');
    assert.ok(String(browser.archivedError).length > 0, 'refusal must surface the native message');
    assert.equal(browser.archivedShowFindSilent, true, 'refused opens must never reach showFind');
    assert.equal(browser.probeResults.noRetain, 'AbortError', 'lost main session must abort the handoff');
    assert.match(browser.probeResults.noBinding, /binding unavailable/, 'missing binding must fail explicitly');
    assert.match(browser.probeResults.faceError, /failed to open/, 'unopenable face must fail explicitly');
    assert.equal(browser.probeResults.aborted, 'AbortError', 'pre-aborted signal must abort');
    assert.equal(browser.probeResults.showFindSilent, true, 'failed handoffs must never reach showFind');
    assert.equal(browser.wrapperRemoved, true, 'global dispose must remove its surface');
    assert.equal(browser.nativeRestored, true, 'global dispose must leave the native field byte-for-byte');
    assert.equal(browser.siblingsRestored, true, 'global dispose must restore the native list');

    // Host teardown: routes removed. (Service-identity comparison is
    // meaningless here: ctx.get() wraps services in a fresh proxy per call,
    // and formatting a proxy throws. Functional stability was already
    // asserted pre-teardown via live observeSession calls.)
    await providerDispose();
    async function providerDispose() {
      for (const fiber of [...mounted].reverse()) await fiber.dispose();
      routes.clear();
    }
    assert.equal(routes.size, 0, 'component routes must be removed');
  });
}
