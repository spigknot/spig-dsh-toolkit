/* Native sidebar harness (fixture-owned; see README.md).
 * Runs inside headless Chrome AFTER: process/require shims, real React,
 * real react-dom, real scheduler, stub modules, the REAL installed
 * workspace bundle (captured via __ModuleLoader__), and the REAL
 * src/client/search-global.js. Drives the scenario and reports JSON. */
(function () {
  'use strict';
  var out = { error: null, done: false };
  function report() {
    if (out.done) return;
    out.done = true;
    document.getElementById('spig-result')
      .setAttribute('data-result', encodeURIComponent(JSON.stringify(out)));
  }
  window.addEventListener('error', function (e) {
    if (!out.done) {
      out.error = 'window: ' + (e && e.message) + ' @' + ((e && e.filename) || '?') + ':' + ((e && e.lineno) || '?') + ':' + ((e && e.colno) || '?') + ' phase=' + (out.phase || 'boot');
      report();
    }
  });

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---- fixture-owned module stubs (documented seams; see README.md) ----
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
  __spigMods['@deepseek-ai/dsh-client-store'] = {
    createSnapshotStore: function (initial) {
      var state = initial;
      var listeners = new Set();
      return {
        getSnapshot: function () { return state; },
        subscribe: function (l) { listeners.add(l); return function () { listeners.delete(l); }; },
        set: function (next) { state = next; listeners.forEach(function (l) { try { l(); } catch (_) {} }); },
      };
    },
    defineStore: function (def) {
      return {
        create: function () {
          var store = __spigMods['@deepseek-ai/dsh-client-store'].createSnapshotStore(def.init());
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
  __spigMods['@deepseek-ai/cordis'] = { Service: function Service() {} };

  function snapshotStore(initial) {
    var state = initial;
    var listeners = new Set();
    return {
      getSnapshot: function () { return state; },
      subscribe: function (l) { listeners.add(l); return function () { listeners.delete(l); }; },
      set: function (next) { state = next; listeners.forEach(function (l) { try { l(); } catch (_) {} }); },
    };
  }

  // ---- shell snapshots (fixed fixtures, same shapes the real code reads) ----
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

  var nativeCalls = [];
  var sessionsFake = {
    searchResultLimit: 20,
    list: snapshotStore(SESSIONS),
    search: function (query, signal) {
      nativeCalls.push({ query: query });
      return new Promise(function (resolve, reject) {
        var t = setTimeout(function () { resolve({ ok: true, value: { items: [], hasMore: false } }); }, 50);
        if (signal) signal.addEventListener('abort', function () { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); });
      });
    },
    using: function () { return Promise.resolve({ ok: true, value: null }); },
  };
  var workspacesFake = {
    list: snapshotStore(WORKSPACES),
    rename: function () { return Promise.resolve(); },
    delete: function () { return Promise.resolve(); },
    insertBefore: function () { return Promise.resolve(); },
    create: function () { return Promise.resolve({}); },
  };

  var capturedLocales = {};
  var capturedSidebar = null;
  var cleanups = [];
  var fakeCtx = {
    get: function (name) {
      if (name === 'sessions') return sessionsFake;
      if (name === 'workspaces') return workspacesFake;
      return undefined;
    },
    remote: { directoryPicker: {}, $host: { home: 'C:\\tmp' } },
    slots: {
      provideRoot: function () {},
      entries: function () { return []; },
      subscribe: function () { return function () {}; },
      inject: function (name, fn) { try { return fn(); } catch (e) { return { dispose: function () {} }; } },
      register: function (options, component) {
        if (options && options.name === 'sidebar.workspaces') capturedSidebar = { options: options, component: component };
        return function () {};
      },
      registerFactory: function () { return function () {}; },
    },
    locale: {
      register: function (ns, dict) { capturedLocales[ns] = dict; },
      bind: function (ns) { return function (k) { var d = capturedLocales[ns]; return (d && d.en && d.en[k] !== undefined) ? d.en[k] : k; }; },
    },
    on: function () { return function () {}; },
    effect: function (fn) { try { var off = fn(); if (typeof off === 'function') cleanups.push(off); } catch (e) {} return function () {}; },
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
    logger: { warn: function () {}, info: function () {}, error: function () {} },
  };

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
    var w = null, status = null, input = null, area = null;
    try { w = document.querySelector('[data-spig-global-search]'); } catch (_) {}
    try { input = document.querySelector('[data-sidebar-workspace-header] input[type="text"]'); } catch (_) {}
    try { area = document.querySelector('[data-sidebar-list-area]'); } catch (_) {}
    try {
      var ps = w ? w.querySelectorAll('[role="status"]') : [];
      var texts = [];
      for (var i = 0; i < ps.length; i++) texts.push(ps[i].textContent);
      status = texts.join(' | ');
    } catch (_) {}
    out['probe_' + tag] = {
      surface: !!w,
      surfaceInArea: !!(w && area && area.contains(w)),
      input: !!input,
      area: !!area,
      status: status,
    };
  }

  async function main() {
    if (window.__spigEarlyErrors && window.__spigEarlyErrors.length) {
      throw new Error('script load: ' + window.__spigEarlyErrors.join(' | '));
    }
    out.loaderKeys = {
      react: Object.keys(__spigMods.react || {}),
      scheduler: Object.keys(__spigMods.scheduler || {}),
      jsx: Object.keys(__spigMods['react/jsx-runtime'] || {}),
      dom: Object.keys(__spigMods['react-dom/client'] || {}),
    };
    // 1. Mount the REAL WorkspaceBrowser.
    var factory = window.__spigEntry.factory;
    var bundleExports = factory(require);
    bundleExports.apply(fakeCtx, { recentViewLimit: snapshotStore(10) });
    if (!capturedSidebar) throw new Error('sidebar.workspaces was not registered by the real bundle');
    var dict = capturedLocales.workspace || { en: {} };
    var t = function (k) { return (dict.en && dict.en[k] !== undefined) ? dict.en[k] : k; };
    var injected = capturedSidebar.options.inject();
    var viewStore = capturedSidebar.options.store.create();
    function useStore(sel) {
      return React.useSyncExternalStore(viewStore.subscribe, function () { return sel(viewStore.getSnapshot()); });
    }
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
    var mount = document.getElementById('root');
    ReactDOM.createRoot(mount).render(React.createElement(capturedSidebar.component, props));
    await sleep(500);

    var nativeInput = document.querySelector('[data-sidebar-workspace-header] input[type="text"]');
    if (!nativeInput) throw new Error('native search input missing from the real markup');
    out.nativePlaceholder = nativeInput.getAttribute('placeholder');
    out.nativeMaxLength = nativeInput.getAttribute('maxlength');
    out.nativeInputType = nativeInput.getAttribute('type');

    // 2. Plugin ON: the REAL createSearchGlobal intercepts the NATIVE input.
    // It never hides/replaces the field: typing must not fire the native
    // wire (stopPropagation pre-empts the native debounce) and must not
    // fire a content scan either (Enter/submit is the only trigger).
    var pluginScanCalls = [];
    var opened = [];
    var pluginCtx = {
      get: function (name) {
        if (name === 'sessions') return sessionsFake;
        if (name === 'workspaces') return workspacesFake;
        return undefined;
      },
      [Symbol.for('cordis.root')]: { get: function () { return undefined; } },
    };
    var pluginT = function (pt, en) { return en; };
    var stopPlugin = createSearchGlobal(pluginCtx, {
      React: React,
      t: pluginT,
      openFind: function (id, term) { opened.push([id, term]); return Promise.resolve(); },
      scanGlobal: function (opts) {
        pluginScanCalls.push({ term: opts.term, ids: opts.ids.slice() });
        return sleep(30).then(function () { return 0; });
      },
    });
    await sleep(200);
    // Expand via the real search button so the observer path is exercised.
    var searchBtn = document.querySelector('button[aria-label="Search sessions"]');
    if (searchBtn) { searchBtn.click(); await sleep(400); }
    if (nativeInput.hidden) throw new Error('plugin must not hide the native input');
    probeSurface('afterExpand');

    out.phase = 'typing-plugin-on';
    await typeText(nativeInput, 'pool');
    var nativeAtOnce = nativeCalls.length;
    var scanAtOnce = pluginScanCalls.length;
    await sleep(700);
    out.nativeCallsWhilePluginOn = nativeCalls.length;
    out.pluginScanCallsWhileTyping = pluginScanCalls.length;
    if (nativeAtOnce !== 0) throw new Error('native wire fired synchronously while typing with plugin on');
    if (scanAtOnce !== 0 || pluginScanCalls.length !== 0) {
      throw new Error('content scan fired while typing: scans require Enter');
    }
    out.pluginScanCalls = pluginScanCalls.length;

    probeSurface('afterTyping');
    // Enter authorizes exactly one content scan through the plugin seam.
    nativeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(500);
    probeSurface('afterEnter');
    out.pluginScanCallsAfterEnter = pluginScanCalls.length;
    out.pluginScanTerm = pluginScanCalls.length ? pluginScanCalls[0].term : null;
    out.nativeCallsAfterEnter = nativeCalls.length;
    if (pluginScanCalls.length !== 1) throw new Error('Enter must authorize exactly one content scan');

    // Further typing hides content rows again without rescanning.
    await typeText(nativeInput, 'poolx');
    await sleep(500);
    out.pluginScanCallsAfterEdit = pluginScanCalls.length;
    if (pluginScanCalls.length !== 1) throw new Error('typing must not resubmit the scan');

    // 3. Plugin OFF: dispose and prove the native effect is restored.
    stopPlugin();
    await sleep(200);
    out.phases = ['plugin-on', 'plugin-off-native'];
    nativeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(300);
    var afterCollapse = nativeCalls.length;
    var searchBtn2 = document.querySelector('button[aria-label="Search sessions"]');
    if (searchBtn2) { searchBtn2.click(); await sleep(400); }
    var nativeInput2 = document.querySelector('[data-sidebar-workspace-header] input[type="text"]');
    if (!nativeInput2) throw new Error('native input missing after plugin dispose');
    var before = nativeCalls.length;
    await typeText(nativeInput2, 'leak');
    out.nativeCallsBeforeDebounce = nativeCalls.length - before;
    await sleep(700);
    out.nativeCallsAfterDebounce = nativeCalls.length - before;
    var last = nativeCalls[nativeCalls.length - 1];
    out.nativeQuery = last ? last.query : null;
    nativeInput2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(500);
    out.nativeCallsAfterEscape = nativeCalls.length - before;
    out.nativeQueryAfterEscape = nativeCalls.length ? nativeCalls[nativeCalls.length - 1].query : null;
    var stillThere = document.querySelector('[data-sidebar-workspace-header] input[type="text"]');
    out.nativeValueAfterEscape = stillThere ? stillThere.value : null;
    out.nativeCollapsedAfterEscape = !stillThere;
    report();
  }

  main().catch(function (e) { out.error = String((e && e.stack) || e); report(); });
})();
