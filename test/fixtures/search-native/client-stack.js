/* Full client-stack fixture (fixture-owned).
 * Runs inside headless Chrome AFTER: process/require shims, real React,
 * real react-dom, real scheduler, stub modules, the REAL installed workspace
 * bundle, and the REAL toolkit client parts (driver, find-view, find,
 * search-global, session-search-client, toolkit-client) as classic scripts.
 * Unlike harness.js (which calls createSearchGlobal directly), this drives
 * the REAL composition path: toolkit-client controller -> status RPC ->
 * session-search fork -> createSearchFind/createSearchGlobal.
 * Reports whether the global surface mounts and submit fires a scan.
 */
(function () {
  'use strict';
  var out = { error: null, done: false, warns: [], scanGlobalCalls: [], statusCalls: 0 };
  function report() {
    if (out.done) return;
    out.done = true;
    document.getElementById('spig-result')
      .setAttribute('data-result', encodeURIComponent(JSON.stringify(out)));
  }
  window.addEventListener('error', function (e) {
    if (!out.done) {
      out.error = 'window: ' + (e && e.message) + ' @' + ((e && e.filename) || '?') + ':' + ((e && e.lineno) || '?') + ' phase=' + (out.phase || 'boot');
      report();
    }
  });

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  var React = window.React;
  var ReactDOM = window.ReactDOM;
  function passthru(props) { return (props && props.children) || null; }
  function icon() { return null; }
  var primitives = {
    Modal: function () { return null; },
    Menu: function () { return null; },
    Button: function (p) { return React.createElement.apply(null, ['button', p].concat(Array.prototype.slice.call(arguments, 1))); },
    Tooltip: passthru, HoverCard: passthru, HoverCardGroup: passthru, AnimatedRows: passthru,
    relativeTime: function () { return ''; },
    writeClipboard: function () { return Promise.resolve(); },
    useRowDragPreview: function () { return {}; },
    StateDot: icon,
  };
  __spigMods['@deepseek-ai/dsh-client-ui-primitives'] = new Proxy(primitives, {
    get: function (t, k) {
      if (k in t) return t[k];
      if (typeof k === 'string') return icon;
      return undefined;
    },
  });
  __spigMods['@deepseek-ai/dsh-client-ui-primitives/client'] = __spigMods['@deepseek-ai/dsh-client-ui-primitives'];
  function snapshotStore(initial) {
    var state = initial;
    var listeners = new Set();
    return {
      getSnapshot: function () { return state; },
      subscribe: function (l) { listeners.add(l); return function () { listeners.delete(l); }; },
      set: function (next) { state = next; listeners.forEach(function (l) { try { l(); } catch (_) {} }); },
    };
  }
  __spigMods['@deepseek-ai/cordis'] = { Service: function Service() {} };
  __spigMods['@deepseek-ai/dsh-client-store'] = {
    createSnapshotStore: function (initial) { return snapshotStore(initial); },
    defineStore: function (def) {
      return {
        create: function () {
          var store = snapshotStore(def.init());
          var api = {
            getSnapshot: store.getSnapshot,
            subscribe: store.subscribe,
          };
          Object.keys(def.actions || {}).forEach(function (k) {
            api[k] = function () {
              var args = Array.prototype.slice.call(arguments);
              var draft = JSON.parse(JSON.stringify(store.getSnapshot()));
              def.actions[k].apply(null, [draft].concat(args));
              store.set(draft);
            };
          });
          return api;
        },
      };
    },
  };

  var SESSIONS = {
    byId: {
      s1: { id: 's1', title: 'pool leak old', blank: false, updatedAt: 2, retainedBy: {}, cwd: 'C:\\work', running: false, runningSubagentCount: 0, completed: false },
      s2: { id: 's2', title: 'unrelated', blank: false, updatedAt: 9, retainedBy: {}, cwd: 'C:\\work', running: false, runningSubagentCount: 0, completed: false },
      s3: { id: 's3', title: 'Pool notes', blank: false, updatedAt: 5, retainedBy: {}, cwd: 'C:\\work', running: false, runningSubagentCount: 0, completed: false },
    },
    ids: ['s1', 's2', 's3'],
    projectionsBySession: {},
  };
  var WORKSPACES = {
    items: [{ workspaceId: 'w1', title: 'Work', path: 'C:\\work', sessionIds: ['s1', 's2', 's3'] }],
    archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle',
  };

  var sessionsFake = { list: snapshotStore(SESSIONS) };
  var workspacesFake = { list: snapshotStore(WORKSPACES) };
  var browserPeer = { principal: { kind: 'owner' } };
  var connectionFake = {
    browserPeer: browserPeer,
    admit: function () { return { peer: browserPeer }; },
    fetch: { register: function () { return function () {}; } },
    rpc: {
      call: function (channel, method, payload) {
        if (method === 'spig-toolkit.status') {
          out.statusCalls += 1;
          return Promise.resolve({ ok: true, value: { components: [
            { id: 'session-search', enabled: true, active: true, conflict: null, error: null },
          ] } });
        }
        if (method === 'spig-toolkit.setComponent') {
          return Promise.resolve({ ok: true, value: {} });
        }
        if (method === 'spig-search.scanGlobal') {
          out.scanGlobalCalls.push({ term: payload.term, ids: payload.ids.slice() });
          return sleep(30).then(function () {
            return { ok: true, value: { items: [{ sessionId: 's1', snippet: 'pool party' }], scannedSessions: 3, complete: true, unreadable: [] } };
          });
        }
        if (method === 'spig-search.scanSession') {
          return Promise.resolve({ ok: true, value: { items: [], scannedSessions: 0, complete: true, unreadable: [] } });
        }
        return Promise.reject(new Error('unexpected rpc: ' + method));
      },
    },
  };
  var localeFake = {
    getSnapshot: function () { return { active: 'en' }; },
    subscribe: function () { return function () {}; },
    bind: function () { return function (pt, en) { return en; }; },
    register: function () {},
  };

  var cleanups = [];
  // Strict Cordis impersonation: the live ctx is a proxy that throws on any
  // undeclared property read or un-injected service ("cannot get property
  // ... without inject"). A shortcut like `ctx && ctx.document` throws here
  // and silently kills the whole search fork, so the fixture must throw too.
  var SEARCH_INJECT = ['connection', 'locale', 'slots', 'sessions', 'workspaces', 'uiWorkspace', 'uiConversation'];
  var PROP_ALLOW = { get: 1, effect: 1, plugin: 1, slots: 1, locale: 1, logger: 1, on: 1, root: 1, remote: 1 };
  function strictCtx(base) {
    return new Proxy(base, {
      get: function (target, prop) {
        if (prop === 'get') {
          return function (name) {
            if (SEARCH_INJECT.indexOf(name) === -1) throw new Error('cannot get property "' + name + '" without inject');
            return target.get(name);
          };
        }
        if (typeof prop === 'string' && !Object.prototype.hasOwnProperty.call(PROP_ALLOW, prop)) {
          throw new Error('cannot get property "' + prop + '" without inject');
        }
        var value = target[prop];
        return (typeof value === 'function') ? value.bind(target) : value;
      },
    });
  }
  function subCtx() {
    return {
      get: function (name) {
        if (name === 'sessions') return sessionsFake;
        if (name === 'workspaces') return workspacesFake;
        if (name === 'connection') return connectionFake;
        if (name === 'locale') return localeFake;
        if (name === 'uiWorkspace') return { openSession: function () {} };
        if (name === 'uiConversation') return { target: function () { return null; } };
        return undefined;
      },
      [Symbol.for('cordis.root')]: { get: function () { return undefined; } },
      slots: {
        provideRoot: function () {},
        entries: function () { return []; },
        subscribe: function () { return function () {}; },
        inject: function (name, fn) { try { return fn(); } catch (e) { return { dispose: function () {} }; } },
        register: function () { return function () {}; },
        registerFactory: function () { return function () {}; },
      },
      effect: function (fn) { try { var off = fn(); if (typeof off === 'function') cleanups.push(off); } catch (e) { out.warns.push('effect: ' + (e && e.message)); } return function () {}; },
      plugin: function (row) {
        try {
          if (row && typeof row.apply === 'function') row.apply(strictCtx(subCtx()));
        } catch (e) {
          out.warns.push('plugin-apply: ' + (row && row.name) + ': ' + (e && e.message));
        }
        return { dispose: function () {}, await: function () {}, state: 2 };
      },
      logger: { warn: function (m) { out.warns.push(String(m)); }, info: function () {}, error: function (m) { out.warns.push('error: ' + String(m)); } },
      on: function () { return function () {}; },
      locale: localeFake,
      shortcuts: { catalog: [], register: function () { return function () {}; } },
      contextMenus: { active: null, register: function () { return function () {}; }, opener: snapshotStore(null) },
      layout: {
        panelInfo: snapshotStore({ activePanelId: null }),
        beginNavigation: function () { return new AbortController().signal; },
        selectPanel: function () {},
      },
      uiSession: {
        sessionStatus: Object.assign(snapshotStore({}), { mark: function () { return Promise.resolve(); } }),
      },
      remoteAccess: {
        source: function () {
          return { getSnapshot: function () { return false; }, subscribe: function () { return function () {}; } };
        },
      },
      remote: { directoryPicker: {}, $host: { home: 'C:\\tmp' } },
      contextMenusTarget: null,
    };
  }

  function selHook(snapshot) {
    return function (sel) { return sel(snapshot); };
  }

  function typeText(el, text) {
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    var cur = '';
    var chain = Promise.resolve();
    text.split('').forEach(function (ch) {
      chain = chain.then(function () {
        cur += ch;
        setter.call(el, cur);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return sleep(60);
      });
    });
    return chain;
  }

  function probeSurface(tag) {
    var w = null, status = null;
    try { w = document.querySelector('[data-spig-global-search]'); } catch (_) {}
    try {
      var ps = w ? w.querySelectorAll('[role="status"]') : [];
      var texts = [];
      for (var i = 0; i < ps.length; i++) texts.push(ps[i].textContent);
      try {
        var hs = document.querySelector('[data-spig-global-search-header]');
        if (hs && hs.textContent) texts.unshift('header: ' + hs.textContent);
      } catch (_) {}
      status = texts.join(' | ');
    } catch (_) {}
    out['probe_' + tag] = { surface: !!w, status: status, warns: out.warns.slice() };
  }

  async function main() {
    if (window.__spigEarlyErrors && window.__spigEarlyErrors.length) {
      throw new Error('script load: ' + window.__spigEarlyErrors.join(' | '));
    }
    var capturedLocales = {};
    var capturedSidebar = null;
    var fakeCtx = subCtx();
    fakeCtx.locale.register = function (ns, dict) { capturedLocales[ns] = dict; };
    out.slotRegs = [];
    out.trace = [];
    ['register', 'inject', 'registerFactory', 'provideRoot', 'entries', 'subscribe'].forEach(function (k) {
      var prev = fakeCtx.slots[k];
      fakeCtx.slots[k] = function () {
        try { out.trace.push(k + ':' + ((arguments[0] && (arguments[0].name || arguments[0])) || '?')); } catch (_) {}
        return prev.apply(null, arguments);
      };
    });
    fakeCtx.slots.register = (function (prev) {
      return function (options, component) {
        try { out.slotRegs.push(options && options.name); } catch (_) {}
        if (options && options.name === 'sidebar.workspaces') capturedSidebar = { options: options, component: component };
        return prev(options, component);
      };
    })(fakeCtx.slots.register);
    var _eff = fakeCtx.effect;
    fakeCtx.effect = function (fn, label) {
      try { out.trace.push('effect:' + (label || '?')); } catch (_) {}
      return _eff(fn, label);
    };

    var factory = window.__spigEntry.factory;
    var bundleExports = factory(require);
    bundleExports.apply(fakeCtx, { recentViewLimit: snapshotStore(10) });
    if (!capturedSidebar) throw new Error('sidebar.workspaces was not registered by the real bundle');
    var dict = capturedLocales.workspace || { en: {} };
    var t = function (k) { return (dict.en && dict.en[k] !== undefined) ? dict.en[k] : k; };
    var viewStore = capturedSidebar.options.store.create();
    function useStore(sel) {
      return React.useSyncExternalStore(viewStore.subscribe, function () { return sel(viewStore.getSnapshot()); });
    }
    var injected = capturedSidebar.options.inject();
    var shellHooks = {
      wide: true,
      expandSidebar: function () {},
      t: t,
      store: capturedSidebar.options.store,
      usePanelInfo: selHook({ activePanelId: null }),
      useSectionScroller: function () { return { bindScrollerRef: function () { return function () {}; } }; },
      useSessions: selHook(SESSIONS),
      useSessionStatus: selHook(new Map()),
      useSessionAccess: function () { return function () { return true; }; },
      useWorkspaceAccess: function () { return function () { return true; }; },
      useWorkspaces: selHook(WORKSPACES),
      useStore: useStore,
      useDirectoryFlow: selHook(false),
      useWorkspaceActionRequest: selHook(null),
      useHostInfo: selHook({ home: 'C:\\tmp' }),
      useShortcuts: selHook([]),
      useWorkspaceShortcuts: selHook({ searchRequest: 0, addRequested: false }),
      actions: {
        setGroupBy: function () {}, setOrderBy: function () {}, setArchivedFilter: function () {},
        retainAccountKeys: function () {}, syncSessionOrders: function () {},
        setSessionOrder: function () {}, setGroupExpanded: function () {},
      },
      renderSlot: function () { return null; },
      renderFactorySlot: function () { return null; },
      useContextMenuTarget: function () { return null; },
      useContextMenuOpener: function (sel) { return sel(null); },
      useContextMenu: function () { return { getTriggerProps: function () { return {}; } }; },
    };
    var props = Object.assign({}, shellHooks, injected);
    ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(capturedSidebar.component, props));
    await sleep(500);

    // Mount the REAL toolkit client composition (controller -> status -> forks).
    out.mode = window.__spigToolkit ? 'compiled' : 'source';
    var tool = window.__spigToolkit ? window.__spigToolkit.factory(require) : createToolkitClient(require, {
      'session-search': function (rq) { return createSessionSearchClient(rq); },
    });
    tool.apply(subCtx());
    await sleep(500);

    var nativeInput = document.querySelector('[data-sidebar-workspace-header] input[type="text"]');
    if (!nativeInput) throw new Error('native search input missing from the real markup');
    var searchBtn = document.querySelector('button[aria-label="Search sessions"]');
    if (searchBtn) { searchBtn.click(); await sleep(400); }
    probeSurface('afterExpand');

    out.phase = 'typing-stack';
    await typeText(nativeInput, 'pool');
    await sleep(700);
    probeSurface('afterTyping');
    if (out.scanGlobalCalls.length !== 0) throw new Error('typing must not fire a content scan');

    var ime = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
    nativeInput.dispatchEvent(ime);
    await sleep(100);
    out.ime = { composing: ime.isComposing, prevented: ime.defaultPrevented, scans: out.scanGlobalCalls.length };
    nativeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(800);
    probeSurface('afterEnter');
    if (out.scanGlobalCalls.length !== 1) throw new Error('Enter must authorize exactly one content scan, got ' + out.scanGlobalCalls.length);
    report();
  }

  main().catch(function (e) { out.error = String((e && e.stack) || e); report(); });
})();
