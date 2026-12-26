/**
 * Spig DSH Toolkit — Global Search client (isolated, inline-ready).
 *
 * Exposes a single top-level factory for the bundle build to inline:
 * `createSearchGlobal(ctx, deps)`. Nothing runs on load; the factory only
 * defines the controller/view and mounts when the integration calls it.
 *
 * ## Contract (integration-owned seams)
 * - `deps = { React, t, openFind, scanGlobal }` (all required).
 *   - `React`: required by contract (client-half convention); rendering here
 *     is imperative DOM (`document.createElement`) on purpose: the client
 *     half has no react-dom and a hand-rolled React reconciler is banned.
 *   - `t(pt, en)`: locale chooser for the current locale.
 *   - `openFind(sessionId, term, navigationSignal?)`: called ONLY for a known,
 *     openable hit AFTER the user picks it. The integration opens the session
 *     natively (uiWorkspace), waits the real open state, rejects if the main
 *     session changed, and transfers `term` into the in-session find.
 *     Recommended UX for title-only hits (lead handoff): open the destination
 *     WITH the term; show it without an occurrence when the title text is not
 *     in the chat — never force a nonexistent match. The optional signal is a
 *     navigation-generation signal the integration invalidates on
 *     edit/close/toggle; this module aborts it on edit/dispose.
 *   - `scanGlobal({ ids, term, signal, onHit, canRequestPage })`: async content
 *     search owned by the integration. `ids` are eligible body candidates,
 *     and `canRequestPage` revalidates the batch before every RPC. `signal`
 *     is an `AbortController` signal. `onHit` streams `{ sessionId, snippet }`
 *     pairs (the installed shape is
 *     `SessionSearchResultItem = { sessionId, snippet }`; snippets already
 *     truncated to 240 code points upstream and re-truncated here). A
  *     driver-side partial failure (`code: 'search/partial'`, `count: N`)
  *     keeps every healthy hit already streamed and surfaces the notice
  *     "Resultados parciais: N conversa(s) não puderam ser lidas." /
  *     "Partial results: N conversation(s) could not be read." — no retry
  *     required to see them.
 * - Returns a `dispose()` function. Read-only observability for tests is
 *   attached as `dispose.controller = { submit, setTerm, open, focus,
 *   refresh, getState }`. There are NO test-only seams in this file
 *   (no injected hits, no settable filter, no timers).
 * - Integration call convention (lead owns load/open):
 *     const disposeSearch = createSearchGlobal(clientCtx, {
 *       React: require('react'),
 *       t: (pt, en) => pickLocale(pt, en),
 *       openFind: (id, term, signal) => openSessionWithFind(id, term, signal),
 *       scanGlobal: async ({ ids, term, signal, onHit }) => {
 *         const page = await sessions.search(term, signal); // {items, hasMore}
 *         for (const item of page.items) { signal.throwIfAborted(); onHit(item); }
 *       },
 *     });
 *   Mount inside a client fork and dispose with it:
 *     ctx.plugin({ name: 'spig-dsh-toolkit:client:global-search', inject: [],
 *       apply(sub) { const dispose = createSearchGlobal(sub, deps);
 *         sub.effect(() => dispose, 'spig: global search'); } });
 *   Needs the browser `document` global and `ctx.get('sessions'|'workspaces')`
 *   snapshots (same native metadata authorities).
 *
 * ## Native integration model (DSH 0.2.2-rc.5, read from the installed ASAR)
 * The native input is ALWAYS mounted (`WorkspaceBrowser.tsx`), even when the
 * search is collapsed (`aria-expanded=false` on the sibling search button).
 * This module therefore NEVER replaces, hides or moves the native input and
 * NEVER focuses on mount. Instead:
 * - A MutationObserver watches the header for the search button's
 *   `aria-expanded` flips (loupe click / Ctrl+K `session.search` / rail
 *   expand all funnel through it). Focus moves to the native input ONLY on a
 *   false→true activation observed here — never on module mount.
 * - Typing is intercepted on the native input itself (`input` listener +
 *   `stopPropagation`, which pre-empts the framework root listeners): the
 *   native debounced content search never fires, no content is queried.
 *   Our controller filters LOCAL TITLES ONLY and renders into our own surface.
 * - Enter submits OUR scan (`scanGlobal`); Escape inside our surface clicks
 *   the OFFICIAL clear button (next `button` sibling after the native input
 *   while expanded); Escape inside the native input is left to native
 *   (clear + collapse) and only synced via the observer.
 * - Status + results render OUTSIDE the header, as the first child of the
 *   stable `[data-sidebar-list-area]` hole. While our term is non-empty the
 *   native list siblings are hidden (`hidden = true`, never removed);
 *   clearing the term or disposing restores them byte-for-byte.
 * - No polling anywhere. Filter/catalog changes are picked up on the module's
 *   own triggers (input/focus/open/submit/click-settle/visibility) AND live
 *   via real store subscriptions (`sessions.list.subscribe` +
 *   `workspaces.list.subscribe`, held ONLY while a search is submitted); a
 *   resubmit happens ONLY when a query is already submitted for the current
 *   term AND membership changed — label/order-only changes repaint without
 *   scanning. Our observer skips mutations targeted inside our own surface
 *   (plus an explicit guard), so it cannot self-loop.
 *
 * ## INVARIANTS (user requirement — the OPPOSITE of native live search)
 * 1. While typing, ONLY local TITLE matches are shown (never workspace/id,
 *    never content). ZERO `scanGlobal` calls while typing, however long.
 * 2. ONLY Enter (or controller.submit) authorizes a content scan.
 * 3. Content rows are visible only while the field still shows the submitted
 *    term; editing hides them again (typing shows titles only).
 * 4. `getAttribute()` returns NULL (not undefined) when absent: teardown
 *    restores attributes only when a previous value existed — never writes
 *    the strings "null"/"undefined".
 */
function createSearchGlobal(ctx, deps) {
  var React = deps && deps.React;
  var t = deps && deps.t;
  var openFind = deps && deps.openFind;
  var scanGlobal = deps && deps.scanGlobal;
  if (!React || typeof React.createElement !== 'function') {
    throw new TypeError('createSearchGlobal requires deps.React with createElement');
  }
  if (typeof t !== 'function') {
    throw new TypeError('createSearchGlobal requires deps.t(pt, en)');
  }
  if (typeof openFind !== 'function') {
    throw new TypeError('createSearchGlobal requires deps.openFind(sessionId, term, navigationSignal?)');
  }
  if (typeof scanGlobal !== 'function') {
    throw new TypeError('createSearchGlobal requires deps.scanGlobal({ ids, term, signal, onHit })');
  }

  var QUERY_MAX_UNITS = 500;
  var SNIPPET_MAX = 240;
  var PAGE_SIZE = 50;
  var VIEW_KEY = 'dsh.workspace.view.v5';
  var VISIBILITY_KEY = Symbol.for('spig.toolkit.sessionVisibility');
  var NATIVE_INPUT_SELECTOR = '[data-sidebar-workspace-header] input[type="text"]';
  var LIST_AREA_SELECTOR = '[data-sidebar-list-area]';
  var HEADER_SELECTOR = '[data-sidebar-workspace-header]';

  function L(pt, en) {
    try {
      var out = t(pt, en);
      return typeof out === 'string' && out ? out : pt;
    } catch (_e) { return pt; }
  }

  var doc = null;
  try {
    doc = typeof document !== 'undefined' ? document : null;
  } catch (_e) { doc = null; }

  var state = {
    term: '',
    submittedTerm: null,
    status: 'idle', // idle | searching | done | error
    content: [], // arrival order: [{ sessionId, snippet }]
    contentById: Object.create(null),
    error: '',
    warning: '',
    requestId: 0,
    limit: PAGE_SIZE,
    filter: 'default',
    sig: '',
    memberKey: '',
    scan: null, // { controller: AbortController, req: number } | null
    openController: null,
    expanded: false,
    subs: [], // live store disposers, held ONLY while a search is submitted
    disposed: false,
    guard: false, // self-loop guard for observer-driven work
    observer: null,
    observerFrame: null, // pending rAF/microtask coalescing one observer flush
    native: null, // attached native input (listeners bound) | null
    dom: null, // { area, wrapper, statusEl, listEl, statusBottomEl, css, hidden: [{el, prev}] } | null
    // statusEl is the phase line rendered ABOVE the field (previous sibling
    // of the native header), never inside the wrapper: the user reads phase
    // ("Buscando…", "Busca concluída.", errors) above, summary below.
  };

  /* ---------------- same native metadata authorities ---------------- */
  function snapOf(service) {
    try {
      if (!service) return null;
      if (service.list && typeof service.list.getSnapshot === 'function') {
        return service.list.getSnapshot();
      }
      return service;
    } catch (_e) { return null; }
  }

  function readSnapshots() {
    var sessions = null;
    var workspaces = null;
    try {
      if (ctx && typeof ctx.get === 'function') {
        try { sessions = snapOf(ctx.get('sessions')); } catch (_e) {}
        try { workspaces = snapOf(ctx.get('workspaces')); } catch (_e) {}
      }
      if ((!sessions || !workspaces) && ctx && ctx[Symbol.for('cordis.root')] && typeof ctx[Symbol.for('cordis.root')].get === 'function') {
        try { if (!sessions) sessions = snapOf(ctx[Symbol.for('cordis.root')].get('sessions')); } catch (_e) {}
        try { if (!workspaces) workspaces = snapOf(ctx[Symbol.for('cordis.root')].get('workspaces')); } catch (_e) {}
      }
    } catch (_e) {}
    var byId = (sessions && sessions.byId && typeof sessions.byId === 'object') ? sessions.byId : {};
    var ids = (sessions && Array.isArray(sessions.ids)) ? sessions.ids : Object.keys(byId);
    var items = (workspaces && Array.isArray(workspaces.items)) ? workspaces.items : [];
    var archived = Object.create(null);
    var archiveKnown = false;
    var archiveReady = false;
    try {
      var archivedList = workspaces && workspaces.archivedSessionIds;
      if (workspaces && workspaces.phase === 'ready' && Array.isArray(archivedList)) {
        archiveKnown = true;
        for (var id of archivedList) {
          if (typeof id !== 'string' || id.length === 0) { archiveKnown = false; break; }
          archived[id] = true;
        }
        archiveReady = archiveKnown && workspaces.state === 'idle';
      }
    } catch (_e) { archiveKnown = false; }
    var current = null;
    try {
      var rows = Object.values(byId);
      for (var r = 0; r < rows.length; r++) {
        if (rows[r] && rows[r].retainedBy && rows[r].retainedBy.mainView > 0) { current = rows[r].id; break; }
      }
    } catch (_e) {}
    var maxUpdated = 0;
    try {
      for (var k = 0; k < ids.length; k++) {
        var u = byId[ids[k]] && byId[ids[k]].updatedAt;
        if (typeof u === 'number' && u > maxUpdated) maxUpdated = u;
      }
    } catch (_e) {}
    var visibility = readVisibility();
    return { byId: byId, ids: ids, items: items, archived: archived, archiveKnown: archiveKnown,
      archiveReady: archiveReady, current: current, maxUpdated: maxUpdated, visibility: visibility };
  }

  function visibilityHost() {
    try {
      var root = ctx && ctx[Symbol.for('cordis.root')] ? ctx[Symbol.for('cordis.root')] : ctx;
      return root && typeof root === 'object' ? root : null;
    } catch (_e) { return null; }
  }

  function ensureVisibilityRegistry() {
    var host = visibilityHost();
    if (!host) return null;
    try {
      var reg = host[VISIBILITY_KEY];
      if (!reg) {
        reg = { providers: new Set(), listeners: new Set() };
        host[VISIBILITY_KEY] = reg;
      }
      return reg;
    } catch (_e) { return null; }
  }

  function readVisibility() {
    var host = visibilityHost();
    var reg = host ? host[VISIBILITY_KEY] : null;
    if (!reg || !reg.providers || reg.providers.size === 0) {
      return { unknown: false, hidden: null };
    }
    var unknown = false;
    var hidden = null;
    reg.providers.forEach(function (provider) {
      try {
        var set = provider && typeof provider.getHiddenSnapshot === 'function' ? provider.getHiddenSnapshot() : null;
        if (set === null || set === undefined) {
          unknown = true;
        } else if (typeof set.forEach === 'function') {
          if (!hidden) hidden = new Set();
          set.forEach(function (id) { if (typeof id === 'string' && id) hidden.add(id); });
        }
      } catch (_e) {
        unknown = true;
      }
    });
    return { unknown: unknown, hidden: hidden };
  }

  function isHiddenByVisibility(id, snap) {
    var vis = snap && snap.visibility;
    if (!vis) return false;
    if (vis.hidden && vis.hidden.has(id)) return true;
    if (vis.unknown && (!snap.archiveKnown || snap.archived[id] === true)) return true;
    return false;
  }

  function readFilter() {
    var raw = null;
    try {
      var storage = null;
      if (doc && doc.defaultView && doc.defaultView.localStorage) storage = doc.defaultView.localStorage;
      else if (typeof window !== 'undefined' && window.localStorage) storage = window.localStorage;
      else if (typeof globalThis !== 'undefined' && globalThis.localStorage) storage = globalThis.localStorage;
      if (storage) raw = storage.getItem(VIEW_KEY);
    } catch (_e) { raw = null; }
    try {
      if (!raw) return 'default';
      var parsed = JSON.parse(raw);
      var cand = parsed && typeof parsed === 'object' ? parsed.archivedFilter : undefined;
      return cand === 'show' || cand === 'only' ? cand : 'default';
    } catch (_e) { return 'default'; }
  }

  function hiddenKeyOf(snap) {
    var vis = snap && snap.visibility;
    if (!vis) return '';
    var list = vis.hidden ? Array.from(vis.hidden).sort().join(',') : '';
    return (vis.unknown ? '1:' : '0:') + list;
  }

  function signatureOf(snap, filter) {
    return filter + '|' + Object.keys(snap.archived).sort().join(',') + '|' + snap.ids.length + '|' + snap.maxUpdated + '|' + hiddenKeyOf(snap);
  }

  // Membership identity: order-insensitive id set + archive set + filter + visibility exclusions.
  // Titles, order and recency are deliberately EXCLUDED: a rename or a pure
  // reorder must repaint WITHOUT a resubmit.
  function memberKeyOf(snap, filter) {
    return JSON.stringify([filter, snap.archiveReady, snap.archiveKnown, snap.ids.slice().sort(), Object.keys(snap.archived).sort(), hiddenKeyOf(snap)]);
  }

  function sameIdSet(a, b) {
    if (a.length !== b.length) return false;
    var set = {};
    for (var i = 0; i < a.length; i++) set[a[i]] = true;
    for (var j = 0; j < b.length; j++) {
      if (!set[b[j]]) return false;
    }
    return true;
  }

  function sameArchived(a, b) {
    var ka = Object.keys(a).sort();
    var kb = Object.keys(b).sort();
    if (ka.length !== kb.length) return false;
    for (var i = 0; i < ka.length; i++) {
      if (ka[i] !== kb[i]) return false;
    }
    return true;
  }

  function storeListOf(service) {
    try {
      if (service && service.list && typeof service.list.subscribe === 'function') return service.list;
    } catch (_e) {}
    return null;
  }

  function disposeSub(sub) {
    try {
      if (typeof sub === 'function') sub();
      else if (sub && typeof sub.unsubscribe === 'function') sub.unsubscribe();
      else if (sub && typeof sub.dispose === 'function') sub.dispose();
    } catch (_e) {}
  }

  function unsubscribeStores() {
    var subs = state.subs;
    state.subs = [];
    for (var i = 0; i < subs.length; i++) disposeSub(subs[i]);
  }

  // Live catalog/filter tracking WITHOUT polling: the same snapshot
  // authorities the views use, observed through their own subscribe().
  // Held ONLY while a search is submitted; a term-less state only repaints.
  function subscribeStores() {
    if (state.disposed || state.subs.length > 0) return;
    var sessions = null;
    var workspaces = null;
    try {
      if (ctx && typeof ctx.get === 'function') {
        sessions = ctx.get('sessions');
        workspaces = ctx.get('workspaces');
      }
      if ((!sessions || !workspaces) && ctx && ctx[Symbol.for('cordis.root')] && typeof ctx[Symbol.for('cordis.root')].get === 'function') {
        try { if (!sessions) sessions = ctx[Symbol.for('cordis.root')].get('sessions'); } catch (_e) {}
        try { if (!workspaces) workspaces = ctx[Symbol.for('cordis.root')].get('workspaces'); } catch (_e) {}
      }
    } catch (_e) {}
    var lists = [storeListOf(sessions), storeListOf(workspaces)];
    for (var i = 0; i < lists.length; i++) {
      if (!lists[i]) continue;
      try {
        var sub = lists[i].subscribe(onStoreChange);
        if (sub !== undefined) state.subs.push(sub);
      } catch (_e) { /* a store without subscribe: syncExternal still covers it */ }
    }
  }

  function onStoreChange() {
    if (state.disposed) return;
    var snap = readSnapshots();
    var filter = readFilter();
    state.filter = filter;
    state.sig = signatureOf(snap, filter);
    var key = memberKeyOf(snap, filter);
    // Membership (id set / archive set / filter) changed: resubmit ONLY when
    // a query is already submitted for the current term. Label/order-only
    // changes (rename, reorder, recency) just repaint — no scan.
    var membershipChanged = key !== state.memberKey;
    state.memberKey = key;
    if (membershipChanged && state.submittedTerm !== null && state.term.trim() === state.submittedTerm) {
      runScan();
      return;
    }
    paint();
  }

  function sessionVisible(summary, snap, filter) {
    if (!summary) return false;
    if (summary.origin === 'subagent') return false;
    if (isHiddenByVisibility(summary.id, snap)) return false;
    if (summary.blank && summary.id !== snap.current) return false;
    if (filter === 'show') return true;
    if (!snap.archiveKnown) return false;
    if (filter === 'only') return snap.archived[summary.id] === true;
    return snap.archived[summary.id] !== true;
  }

  function workspaceBase(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return '';
    var cut = cwd.replace(/[/\\]+$/, '');
    var slash = Math.max(cut.lastIndexOf('/'), cut.lastIndexOf('\\'));
    var base = slash >= 0 ? cut.slice(slash + 1) : cut;
    return base !== '' ? base : cwd;
  }

  function labelOf(summary, membership) {
    var owned = summary && membership[summary.id];
    if (owned) return owned;
    return workspaceBase(summary && summary.cwd);
  }

  /* ---------------- sanitize + title-only local match ---------------- */
  function sanitize(value) {
    var text = typeof value === 'string' ? value : '';
    var clean = text.indexOf('\0') >= 0 ? text.split('\0').join('') : text;
    if (clean.length <= QUERY_MAX_UNITS) return clean;
    var end = QUERY_MAX_UNITS;
    var last = clean.charCodeAt(end - 1);
    var next = clean.charCodeAt(end);
    if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--;
    return clean.slice(0, end);
  }

  function truncateSnippet(text) {
    var points = Array.from(String(text || ''));
    return points.length > SNIPPET_MAX ? points.slice(0, SNIPPET_MAX).join('') : points.join('');
  }

  function localTitleMatches(snap, term) {
    var q = term.trim().toLowerCase();
    if (q === '') return [];
    var membership = {};
    for (var w = 0; w < snap.items.length; w++) {
      var ws = snap.items[w];
      if (!ws || !Array.isArray(ws.sessionIds)) continue;
      for (var k = 0; k < ws.sessionIds.length; k++) {
        if (!(ws.sessionIds[k] in membership)) {
          membership[ws.sessionIds[k]] = ws.title || workspaceBase(ws.path);
        }
      }
    }
    var out = [];
    for (var i = 0; i < snap.ids.length; i++) {
      var id = snap.ids[i];
      var summary = snap.byId[id];
      if (!summary || summary.blank) continue;
      if (!sessionVisible(summary, snap, state.filter)) continue;
      // TITLES ONLY: workspace labels and ids never match while typing.
      var title = typeof summary.title === 'string' ? summary.title.trim() : '';
      if (title === '' || title.toLowerCase().indexOf(q) < 0) continue;
      out.push({
        id: id,
        title: title,
        workspace: labelOf(summary, membership),
        updatedAt: typeof summary.updatedAt === 'number' ? summary.updatedAt : 0,
      });
    }
    out.sort(function (a, b) {
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return out;
  }

  function bodyEligible(id, snap, filter) {
    return snap.archiveReady && filter !== 'only' && snap.archived[id] !== true
      && sessionVisible(snap.byId[id], snap, filter);
  }

  function collectBodyIds(snap, filter) {
    return snap.ids.filter(function (id) { return bodyEligible(id, snap, filter); });
  }

  function pruneHits(snap, filter) {
    // BUG14: while archive state is unavailable, eligibility is unknown —
    // neither proven nor disproven. Pruning here would permanently delete
    // hits that may be perfectly eligible when the state settles. Exception:
    // a KNOWN-archived session (archiveKnown, even while busy) is proven
    // ineligible — invalidate its hit definitively so it cannot resurrect
    // after a later unarchive.
    if (!snap.archiveReady) {
      if (snap.archiveKnown) {
        state.content = state.content.filter(function (hit) {
          if (snap.archived[hit.sessionId] === true) {
            delete state.contentById[hit.sessionId];
            return false;
          }
          return true;
        });
      }
      return;
    }
    state.content = state.content.filter(function (hit) {
      if (bodyEligible(hit.sessionId, snap, filter)) return true;
      delete state.contentById[hit.sessionId];
      return false;
    });
  }

  /* ---------------- scan lifecycle (Enter-only authorization) ---------------- */
  function abortScan() {
    if (state.scan) {
      try { state.scan.controller.abort(); } catch (_e) {}
      state.scan = null;
    }
  }

  function setStatus(status, error) {
    state.status = status;
    state.error = error || '';
    paint();
  }

  function addHit(hit, req) {
    if (req !== state.requestId || state.disposed || !state.scan) return false;
    if (state.scan.controller.signal.aborted) return false;
    if (!hit || typeof hit.sessionId !== 'string' || !hit.sessionId) return false;
    if (!state.scan.ids.has(hit.sessionId) || state.contentById[hit.sessionId]) return false;
    if (!bodyEligible(hit.sessionId, readSnapshots(), readFilter())) return false;
    var entry = { sessionId: hit.sessionId, snippet: truncateSnippet(hit.snippet) };
    state.contentById[hit.sessionId] = entry;
    state.content.push(entry);
    schedulePaint();
    return true;
  }

  var paintScheduled = false;
  function schedulePaint() {
    if (paintScheduled || state.disposed) return;
    paintScheduled = true;
    var run = function () { paintScheduled = false; paint(); };
    try {
      if (typeof queueMicrotask === 'function') queueMicrotask(run);
      else if (typeof setImmediate === 'function') setImmediate(run);
      else setTimeout(run, 0);
    } catch (_e) { paint(); }
  }

  async function runScan() {
    if (state.disposed || state.submittedTerm === null) return snapshot();
    // Store-driven rescans supersede navigation just like explicit submits.
    cancelOpen();
    abortScan();
    var req = ++state.requestId;
    var snap = readSnapshots();
    state.filter = readFilter();
    state.sig = signatureOf(snap, state.filter);
    state.content = [];
    state.contentById = Object.create(null);
    state.warning = '';
    state.limit = PAGE_SIZE;
    state.memberKey = memberKeyOf(snap, state.filter);
    subscribeStores();
    if (state.filter === 'only') {
      setStatus('done', '');
      return snapshot();
    }
    if (!snap.archiveReady) {
      setStatus('error', L('Estado de arquivamento indisponível.', 'Archive state unavailable.'));
      return snapshot();
    }
    var ids = collectBodyIds(snap, state.filter);
    if (ids.length === 0) {
      setStatus('done', '');
      return snapshot();
    }
    var controller;
    try {
      controller = new AbortController();
    } catch (_e) {
      setStatus('error', L('Busca indisponível neste ambiente.', 'Search unavailable in this environment.'));
      return snapshot();
    }
    state.scan = { controller: controller, req: req, ids: new Set(ids) };
    setStatus('searching', '');
    try {
      await scanGlobal({
        ids: ids,
        canRequestPage: function (group) {
          var current = readSnapshots();
          var filter = readFilter();
          return group.every(function (id) { return bodyEligible(id, current, filter); });
        },
        term: state.submittedTerm,
        signal: controller.signal,
        onHit: function (hit) { addHit(hit, req); },
      });
      if (req !== state.requestId || state.disposed) return snapshot();
      if (controller.signal.aborted) return snapshot();
      setStatus('done', '');
    } catch (error) {
      if (req !== state.requestId || state.disposed) return snapshot();
      if (controller.signal.aborted) {
        if (state.status === 'searching') setStatus('idle', '');
        return snapshot();
      }
      // Partial failure (driver code 'search/partial'): healthy hits already
      // collected are PRESERVED and shown with a notice — no retry needed.
      var partialCount = null;
      try {
        if (error && (error.code === 'search/partial'
          || (error.details && error.details.code === 'search/partial'))) {
          var rawCount = error.count !== undefined ? error.count
            : (error.details && error.details.count);
          var n = typeof rawCount === 'number' ? rawCount : parseInt(rawCount, 10);
          partialCount = isFinite(n) && n >= 0 ? n : '?';
        }
      } catch (_e) { partialCount = null; }
      if (partialCount !== null) {
        var partialReason = null;
        try { partialReason = error.reason || (error.details && error.details.reason); } catch (_e) { partialReason = null; }
        if (partialReason === 'eligibility-changed') {
          state.warning = L('Resultados parciais: a busca foi interrompida porque a elegibilidade das conversas mudou; ', 'Partial results: the search stopped because conversation eligibility changed; ')
            + String(partialCount) + L(' conversa(s) não foram verificadas.', ' conversation(s) were not checked.');
        } else {
          state.warning = L('Resultados parciais: ', 'Partial results: ') + String(partialCount)
            + L(' conversa(s) não puderam ser lidas.', ' conversation(s) could not be read.');
        }
        setStatus('done', '');
        return snapshot();
      }
      var message = error && error.message ? error.message : String(error);
      setStatus('error', L('Falha na busca: ', 'Search failed: ') + message);
    } finally {
      if (state.scan && state.scan.req === req) state.scan = null;
    }
    return snapshot();
  }

  function cancelOpen() {
    if (state.openController) state.openController.abort();
  }

  async function submit(overrideTerm) {
    if (state.disposed) return snapshot();
    cancelOpen();
    if (typeof overrideTerm === 'string') state.term = sanitize(overrideTerm);
    var term = state.term.trim();
    if (term === '') {
      abortScan();
      unsubscribeStores();
      state.content = [];
      state.contentById = Object.create(null);
      state.submittedTerm = null;
      state.memberKey = '';
      state.warning = '';
      state.limit = PAGE_SIZE;
      state.requestId++;
      setStatus('idle', '');
      return snapshot();
    }
    state.submittedTerm = term;
    return runScan();
  }

  function setTerm(term) {
    // Typing NEVER scans: it only updates the field, aborts any in-flight
    // scan and hides content rows (typing shows titles only). No debounce
    // timer exists in this module by design.
    if (state.disposed) return state.term;
    cancelOpen();
    state.term = sanitize(term);
    abortScan();
    unsubscribeStores();
    state.content = [];
    state.contentById = Object.create(null);
    state.submittedTerm = null;
    state.memberKey = '';
    state.warning = '';
    state.limit = PAGE_SIZE;
    state.requestId++;
    if (state.status !== 'idle') setStatus('idle', '');
    else schedulePaint();
    syncExternal();
    return state.term;
  }

  function focus() {
    var resync = syncExternal();
    focusNative();
    return resync;
  }

  function focusNative() {
    var input = state.native;
    if (!input) input = findNativeInput();
    if (input && typeof input.focus === 'function') {
      try { input.focus({ preventScroll: true }); }
      catch (_e) { try { input.focus(); } catch (_e2) {} }
    }
  }

  // Re-read the persisted filter + catalog signature on the module's OWN
  // triggers only (input/focus/open/submit/click-settle/visibility).
  // Resubmits ONLY when a query is already submitted for the current term
  // AND membership (id set / archive set / filter) changed; label/order-only
  // changes just repaint. No polling. Live store subscriptions (held only
  // while submitted) cover the rest; syncExternal is the non-subscribed path.
  function syncExternal() {
    if (state.disposed) return snapshot();
    var snap = readSnapshots();
    var filter = readFilter();
    var sig = signatureOf(snap, filter);
    var key = memberKeyOf(snap, filter);
    var membershipChanged = key !== state.memberKey;
    state.filter = filter;
    state.sig = sig;
    state.memberKey = key;
    if (state.submittedTerm !== null && state.term.trim() === state.submittedTerm && membershipChanged) {
      return runScan();
    }
    paint();
    return snapshot();
  }

  async function open(sessionId) {
    if (state.disposed) return false;
    if (typeof sessionId !== 'string' || !sessionId) return false;
    syncExternal();
    var snap = readSnapshots();
    var summary = snap.byId[sessionId];
    if (!summary) return false;
    if (isHiddenByVisibility(sessionId, snap)) return false;
    // Archived opening restriction (native parity): refuse, do not navigate.
    if (snap.archiveKnown && snap.archived[sessionId] === true) {
      setStatus('error', L(
        'As sessões arquivadas não podem ser abertas. Desarquive-o para visualizar.',
        'Archived sessions cannot be opened. Unarchive it to view.'));
      return false;
    }
    if (!snap.archiveReady) return false;
    var navController = null;
    try { navController = new AbortController(); } catch (_e) { navController = null; }
    if (navController) {
      try { if (state.openController) state.openController.abort(); } catch (_e) {}
      state.openController = navController;
    }
    try {
      await openFind(sessionId, state.submittedTerm || state.term.trim(),
        navController ? navController.signal : undefined);
      if (state.disposed || navController?.signal.aborted) return false;
    } catch (error) {
      if (navController && navController.signal.aborted) return false;
      var message = error && error.message ? error.message : String(error);
      setStatus('error', L('Falha ao abrir a sessão: ', 'Failed to open session: ') + message);
      return false;
    } finally {
      if (navController && state.openController === navController) state.openController = null;
    }
    // Native parity: opening clears the query (browse restored).
    // Clearing drops the live store subscriptions with it.
    setTerm('');
    return true;
  }

  function visibleRows() {
    // Drop stale hits, not just their rendered rows: unarchiving must not
    // resurrect cached text. This also covers snapshots ahead of notification.
    var snap = readSnapshots();
    state.filter = readFilter();
    pruneHits(snap, state.filter);
    var membership = {};
    for (var w = 0; w < snap.items.length; w++) {
      var ws = snap.items[w];
      if (!ws || !Array.isArray(ws.sessionIds)) continue;
      for (var k = 0; k < ws.sessionIds.length; k++) {
        if (!(ws.sessionIds[k] in membership)) {
          membership[ws.sessionIds[k]] = ws.title || workspaceBase(ws.path);
        }
      }
    }
    var term = state.term.trim().toLowerCase();
    var showContent = state.submittedTerm !== null && state.term.trim() === state.submittedTerm;
    var local = term !== '' ? localTitleMatches(snap, state.term) : [];
    var contentOnly = [];
    // BUG14-rev: while archiveReady=false no cached body/snippet may be
    // displayed — not even for a coincident title match or under the 'show'
    // filter (whose sessionVisible bypasses archiveKnown). Hits stay cached
    // internally and revalidate via pruneHits when the state settles.
    if (term !== '' && showContent && snap.archiveReady) {
      // Content rows ONLY while the field still shows the submitted term
      // (typing hides them again: typing shows titles only).
      var localIds = {};
      for (var li = 0; li < local.length; li++) localIds[local[li].id] = true;
      for (var c = 0; c < state.content.length; c++) {
        var hit = state.content[c];
        if (localIds[hit.sessionId]) continue;
        var summary = snap.byId[hit.sessionId];
        if (!summary || summary.blank) continue;
        if (!sessionVisible(summary, snap, state.filter)) continue;
        contentOnly.push({
          id: hit.sessionId,
          title: typeof summary.title === 'string' ? summary.title.trim() : '',
          workspace: labelOf(summary, membership),
          snippet: hit.snippet,
          archived: false,
        });
      }
    }
    // Partition (stronger than newest-first): every visible NON-archived row
    // — local titles newest-first, then content-only in backend arrival order —
    // precedes EVERY archived row. An archived title match is always
    // overtaken by a later non-archived content hit.
    var rows = [];
    var included = {};
    var pushRow = function (row) {
      if (included[row.id]) return;
      included[row.id] = true;
      rows.push(row);
    };
    var withSnippet = function (row) {
      if (showContent && snap.archiveReady && state.contentById[row.id]) {
        row.snippet = state.contentById[row.id].snippet;
      }
      return row;
    };
    var i, row;
    for (i = 0; i < local.length; i++) {
      row = local[i];
      if (!snap.archived[row.id]) {
        pushRow(withSnippet({
          id: row.id,
          title: row.title,
          workspace: row.workspace,
          snippet: undefined,
          archived: false,
        }));
      }
    }
    for (i = 0; i < contentOnly.length; i++) pushRow(contentOnly[i]);
    for (i = 0; i < local.length; i++) {
      row = local[i];
      if (snap.archived[row.id]) {
        pushRow({
          id: row.id,
          title: row.title,
          workspace: row.workspace,
          snippet: undefined,
          archived: true,
        });
      }
    }
    return rows;
  }

  function snapshot() {
    var rows = visibleRows();
    return {
      term: state.term,
      submittedTerm: state.submittedTerm,
      status: state.status,
      rows: rows,
      rendered: Math.min(state.limit, rows.length),
      hasMore: rows.length > state.limit,
      error: state.error,
      warning: state.warning,
      filter: state.filter,
      expanded: state.expanded,
    };
  }

  // Status is split, never repeated: the phase line (rendered ABOVE the
  // field, as the previous sibling of the native header) carries searching
  // / error / concluded, and the bottom line the result summary (counts,
  // partial-result notice). Showing the same text twice read as a bug.
  function statusTopText(total) {
    // Live counter: repaints already happen per hit, so the count grows
    // elegantly while the scan streams.
    if (state.status === 'searching') {
      var found = state.content.length;
      if (found > 0) {
        return L('Buscando no conteúdo… (', 'Searching content… (') + found
          + L(' encontradas)', ' found)');
      }
      return L('Buscando no conteúdo…', 'Searching content…');
    }
    if (state.status === 'error') return state.error;
    if (state.status === 'done' && total === 0) return L('Nenhuma sessão correspondente.', 'No matching sessions.');
    if (state.status === 'done') return L('Busca concluída.', 'Search complete.');
    return '';
  }

  function statusBottomText(shown, total) {
    if (state.status !== 'done' || total === 0) return state.status === 'done' && state.warning ? state.warning : '';
    var text = '';
    if (total > shown) {
      text = L('Mostrando ', 'Showing ') + shown + L(' de ', ' of ') + total;
    }
    if (state.warning) text = text ? text + ' — ' + state.warning : state.warning;
    return text;
  }

  function firstChildOf(node) {
    try {
      var fc = node.firstChild;
      if (fc !== undefined) return fc || null;
    } catch (_e) {}
    try {
      return node.children && node.children.length > 0 ? node.children[0] : null;
    } catch (_e2) { return null; }
  }

  // Native textContent: unlike `node.children` (elements ONLY in real HTML),
  // it also replaces text nodes, so repeated paints never concatenate.
  function setText(node, text) {
    try {
      node.textContent = String(text);
    } catch (_e) {}
  }

  // Surface look, kept next to the native WorkspaceBrowser rows on purpose:
  // same row height/padding/type scale, same DSH alias tokens (with neutral
  // fallbacks when the host theme does not define them). The stylesheet
  // lives in ONE <style> tag owned by the surface (removed with it), and
  // every painted node carries a spig-gs-* class — no UA-default naked list.
  function surfaceCssText() {
    return [
      '.spig-gs-wrap{box-sizing:border-box;min-width:0}',
      '.spig-gs-status{margin:0;padding:2px 8px;font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary,#8a8f98)}',
      '.spig-gs-status:empty{display:none}',
      '.spig-gs-list{list-style:none;margin:0;padding:0}',
      '.spig-gs-row{margin:0;padding:0;list-style:none}',
      '.spig-gs-open{display:flex;flex-direction:column;align-items:stretch;box-sizing:border-box;width:100%;min-height:48px;padding:4px 8px;border:0;border-radius:var(--dsw-radius-lg,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);cursor:pointer;text-align:left;font:inherit}',
      '.spig-gs-open:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.spig-gs-open:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b82f6));outline-offset:-2px}',
      '.spig-gs-title{font-size:14px;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.spig-gs-meta{display:flex;align-items:center;gap:6px;min-width:0}',
      '.spig-gs-ws{flex:none;max-width:40%;font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#9aa0a6);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.spig-gs-sn{flex:1;min-width:0;font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary,#8a8f98);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.spig-gs-arch{flex:none;font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#9aa0a6);white-space:nowrap}',
      '.spig-gs-more{display:block;box-sizing:border-box;width:100%;padding:6px 8px;border:0;border-radius:var(--dsw-radius-md,6px);background:transparent;color:var(--dsw-alias-label-secondary,#8a8f98);cursor:pointer;text-align:center;font:inherit;font-size:12px;line-height:17px}',
      '.spig-gs-more:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,inherit)}',
    ].join('\n');
  }

  function setClass(el, name) {
    if (!el) return;
    try {
      if (el.classList && typeof el.classList.add === 'function') el.classList.add(name);
      else el.className = ((el.className ? el.className + ' ' : '') + name);
    } catch (_e) {}
  }

  function mountSurfaceCss() {
    // Returns the owned <style> node (or null when the document cannot take
    // one, e.g. the headless fake DOM — structure tests do not need paint).
    try {
      if (!doc || typeof doc.createElement !== 'function') return null;
      var style = doc.createElement('style');
      try { style.setAttribute('data-spig-global-search-css', 'true'); } catch (_e) {}
      setText(style, surfaceCssText());
      var head = null;
      try { head = doc.head || doc.getElementsByTagName?.('head')?.[0] || null; } catch (_e2) { head = null; }
      if (head && typeof head.appendChild === 'function') {
        head.appendChild(style);
        return style;
      }
    } catch (_e) {}
    return null;
  }

  function unmountSurfaceCss(node) {
    try {
      if (node && typeof node.remove === 'function') node.remove();
      else if (node && node.parentNode) node.parentNode.removeChild(node);
    } catch (_e) {}
  }

  function paint() {
    var dom = state.dom;
    if (!dom || state.disposed) return;
    try {
      var rows = visibleRows();
      var shown = rows.slice(0, state.limit);
      if (dom.statusEl) setText(dom.statusEl, statusTopText(rows.length));
      var active = doc.activeElement;
      var focusedId = dom.buttons && dom.buttons.get(active);
      var focusedMore = active && active === dom.moreBtn;
      var restoreFocus = null;
      dom.buttons = new Map();
      dom.moreBtn = null;
      var child;
      while ((child = firstChildOf(dom.listEl)) !== null) dom.listEl.removeChild(child);
      for (var i = 0; i < shown.length; i++) {
        (function (row) {
          var li = doc.createElement('li');
          setClass(li, 'spig-gs-row');
          var openBtn = doc.createElement('button');
          openBtn.type = 'button';
          dom.buttons.set(openBtn, row.id);
          if (focusedId === row.id) restoreFocus = openBtn;
          setClass(openBtn, 'spig-gs-open');
          var title = doc.createElement('div');
          setClass(title, 'spig-gs-title');
          setText(title, row.title === '' ? row.id : row.title);
          openBtn.appendChild(title);
          var meta = null;
          if (row.workspace || row.snippet || row.archived) {
            meta = doc.createElement('div');
            setClass(meta, 'spig-gs-meta');
            openBtn.appendChild(meta);
          }
          var metaParent = meta || openBtn;
          if (row.workspace) {
            var ws = doc.createElement('span');
            setClass(ws, 'spig-gs-ws');
            setText(ws, row.workspace);
            metaParent.appendChild(ws);
          }
          if (row.snippet) {
            var sn = doc.createElement('span');
            setClass(sn, 'spig-gs-sn');
            setText(sn, row.snippet);
            metaParent.appendChild(sn);
          }
          if (row.archived) {
            var ar = doc.createElement('span');
            setClass(ar, 'spig-gs-arch');
            setText(ar, L('Arquivado', 'Archived'));
            metaParent.appendChild(ar);
          }
          openBtn.addEventListener('click', function () { open(row.id); });
          // Native buttons already dispatch click for Enter and Space.
          li.appendChild(openBtn);
          dom.listEl.appendChild(li);
        })(shown[i]);
      }
      // Viewport pagination WITHOUT result loss: render one page, keep every
      // row in state, and offer an accessible show-more control for the rest.
      if (rows.length > shown.length) {
        var moreLi = doc.createElement('li');
        setClass(moreLi, 'spig-gs-row');
        var moreBtn = doc.createElement('button');
        moreBtn.type = 'button';
        dom.moreBtn = moreBtn;
        if (focusedMore) restoreFocus = moreBtn;
        setClass(moreBtn, 'spig-gs-more');
        setText(moreBtn, L('Mostrar mais (', 'Show more (')
          + (rows.length - shown.length) + ')');
        try {
          moreBtn.setAttribute('aria-label',
            L('Mostrar mais resultados', 'Show more results'));
        } catch (_e) {}
        moreBtn.addEventListener('click', function () {
          state.limit += PAGE_SIZE;
          paint();
        });
        moreLi.appendChild(moreBtn);
        dom.listEl.appendChild(moreLi);
      }
      setText(dom.statusBottomEl, statusBottomText(shown.length, rows.length));
      syncNativeListVisibility();
      if (restoreFocus && (doc.activeElement === active || !doc.activeElement || doc.activeElement === doc.body)) {
        restoreFocus.focus({ preventScroll: true });
      }
    } catch (_e) { /* paint must never break the host app */ }
  }

  /* ---------------- native discovery (stable hook only) ---------------- */
  // Rendered classes are CSS-module hashed at build and placeholders are
  // localized, so discovery anchors ONLY on the stable
  // `[data-sidebar-workspace-header]` marker. There is NO aside fallback:
  // rail/collapsed states expose a button instead of an input and are
  // handled by the observer below, never by guessing.
  function findNativeInput() {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    var el = null;
    try { el = doc.querySelector(NATIVE_INPUT_SELECTOR); } catch (_e) { return null; }
    if (!el || typeof el.addEventListener !== 'function') return null;
    try {
      if (typeof el.isConnected === 'boolean' && !el.isConnected) return null;
    } catch (_e) { return null; }
    var visible = false;
    try {
      visible = el.offsetParent !== null ||
        (typeof el.getClientRects === 'function' && el.getClientRects().length > 0);
    } catch (_e) { visible = false; }
    if (!visible) return null;
    return el;
  }

  function findListArea() {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    try { return doc.querySelector(LIST_AREA_SELECTOR); } catch (_e) { return null; }
  }

  function findHeaderEl() {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    try { return doc.querySelector(HEADER_SELECTOR); } catch (_e) { return null; }
  }

  function findSearchButton() {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    var buttons = null;
    try { buttons = doc.querySelectorAll('[data-sidebar-workspace-header] button'); } catch (_e) { return null; }
    if (!buttons || typeof buttons.length !== 'number') return null;
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      try {
        var expanded = btn.getAttribute && btn.getAttribute('aria-expanded');
        if (expanded === 'true' || expanded === 'false') return btn;
      } catch (_e) {}
    }
    return null;
  }

  function officialClearButton(native) {
    try {
      var parent = native && native.parentNode;
      if (!parent || !parent.children) return null;
      var kids = parent.children;
      var seenInput = false;
      for (var i = 0; i < kids.length; i++) {
        if (kids[i] === native) { seenInput = true; continue; }
        if (!seenInput || !kids[i]) continue;
        // Real DOM: tagName === 'BUTTON' (localName === 'button').
        // The fake-DOM `tag` field is accepted ONLY as a test fallback.
        var tagName = null;
        var localName = null;
        try { tagName = kids[i].tagName; } catch (_e) {}
        try { localName = kids[i].localName; } catch (_e2) {}
        if (tagName === 'BUTTON' || localName === 'button') return kids[i];
        try {
          if (kids[i].tag === 'button' && tagName === undefined && localName === undefined) return kids[i];
        } catch (_e3) {}
      }
    } catch (_e) {}
    return null;
  }

  /* ---------------- surface: results in the list area, phase above the field ---------------- */
  // The phase line lives OUTSIDE the native header (previous sibling of the
  // header block) so it reads above the text field without touching native
  // nodes: only our own node is ever inserted/removed. The wrapper keeps the
  // rows plus the bottom summary; phase text never renders twice.
  function isPlacedBefore(node, ref) {
    if (!node || !ref) return false;
    try {
      var parent = ref.parentNode;
      if (!parent || node.parentNode !== parent) return false;
      if (node.nextSibling !== undefined && node.nextSibling !== null) return node.nextSibling === ref;
      var kids = parent.children;
      if (kids && typeof kids.indexOf === 'function') {
        return kids.indexOf(node) + 1 === kids.indexOf(ref);
      }
    } catch (_e) {}
    return false;
  }

  function ensureHeaderStatus() {
    var dom = state.dom;
    if (!doc || state.disposed || !dom) return null;
    var header = findHeaderEl();
    var parent = null;
    try { parent = header && header.parentNode; } catch (_e) { parent = null; }
    if (!header || !parent || typeof parent.insertBefore !== 'function') {
      // No stable anchor above the field (detached header, rail edge case):
      // drop a stale node; phase text is skipped this round and the observer
      // re-homes on the next mutation.
      if (dom.statusEl) {
        try {
          if (dom.statusEl.parentNode) dom.statusEl.parentNode.removeChild(dom.statusEl);
        } catch (_e2) {}
        dom.statusEl = null;
      }
      return null;
    }
    var node = dom.statusEl;
    try {
      if (!node) {
        node = doc.createElement('p');
        try { node.setAttribute('role', 'status'); } catch (_e3) {}
        try { node.setAttribute('data-spig-global-search-header', 'true'); } catch (_e4) {}
        setClass(node, 'spig-gs-status');
        dom.statusEl = node;
      }
    } catch (_e5) { return null; }
    try {
      if (!isPlacedBefore(node, header)) parent.insertBefore(node, header);
    } catch (_e6) { return null; }
    return node;
  }

  function ensureSurface() {
    if (!doc || typeof doc.createElement !== 'function') return null;
    var area = findListArea();
    if (state.dom) {
      if (state.dom.area === area && state.dom.wrapper.parentNode === area) return state.dom;
      removeSurface(true);
    }
    if (!area || typeof area.insertBefore !== 'function') return null;
    var wrapper, statusBottomEl, listEl, cssEl;
    try {
      wrapper = doc.createElement('div');
      try { wrapper.setAttribute('data-spig-global-search', 'true'); } catch (_e) {}
      setClass(wrapper, 'spig-gs-wrap');
      listEl = doc.createElement('ul');
      setClass(listEl, 'spig-gs-list');
      statusBottomEl = doc.createElement('p');
      try { statusBottomEl.setAttribute('role', 'status'); } catch (_e) {}
      setClass(statusBottomEl, 'spig-gs-status');
      cssEl = mountSurfaceCss();
      wrapper.appendChild(listEl);
      wrapper.appendChild(statusBottomEl);
      wrapper.addEventListener('keydown', function (ev) {
        // Escape inside OUR surface closes through the OFFICIAL clear
        // button (native clear + collapse); Escape inside the native input
        // is left to native and only synced via the observer.
        if (ev && ev.key === 'Escape') {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          var clear = officialClearButton(findNativeInput());
          if (clear && typeof clear.click === 'function') {
            try { clear.click(); } catch (_e) {}
          }
          setTerm('');
        }
      });
      if (area.children && area.children.length > 0) area.insertBefore(wrapper, area.children[0]);
      else if (typeof area.appendChild === 'function') area.appendChild(wrapper);
      else return null;
    } catch (_e) { return null; }
    state.dom = { area: area, wrapper: wrapper, statusEl: null, statusBottomEl: statusBottomEl, listEl: listEl, css: cssEl || null, hidden: [] };
    ensureHeaderStatus();
    paint();
    return state.dom;
  }

  function syncNativeListVisibility() {
    var dom = state.dom;
    if (!dom) return;
    var hide = state.term.trim() !== '';
    try {
      var kids = dom.area.children || [];
      for (var i = 0; i < kids.length; i++) {
        var child = kids[i];
        if (child === dom.wrapper) continue;
        var record = null;
        for (var r = 0; r < dom.hidden.length; r++) {
          if (dom.hidden[r].el === child) { record = dom.hidden[r]; break; }
        }
        if (hide) {
          if (!record) {
            dom.hidden.push({ el: child, prev: child.hidden });
            child.hidden = true;
          }
        } else if (record) {
          child.hidden = record.prev;
          dom.hidden.splice(dom.hidden.indexOf(record), 1);
        }
      }
    } catch (_e) {}
  }

  function removeSurface(restoreNativeList) {
    var dom = state.dom;
    state.dom = null;
    if (!dom) return;
    if (restoreNativeList !== false) {
      try {
        for (var i = 0; i < dom.hidden.length; i++) {
          dom.hidden[i].el.hidden = dom.hidden[i].prev;
        }
      } catch (_e) {}
    }
    dom.hidden = [];
    try {
      if (dom.wrapper && typeof dom.wrapper.remove === 'function') dom.wrapper.remove();
      else if (dom.wrapper && dom.wrapper.parentNode) dom.wrapper.parentNode.removeChild(dom.wrapper);
    } catch (_e) {}
    try {
      // Our phase line above the field: remove only our own node, never
      // touch the native header it sits next to.
      if (dom.statusEl && dom.statusEl.parentNode) dom.statusEl.parentNode.removeChild(dom.statusEl);
      else if (dom.statusEl && typeof dom.statusEl.remove === 'function') dom.statusEl.remove();
    } catch (_e3) {}
    dom.statusEl = null;
    try { unmountSurfaceCss(dom.css); } catch (_e2) {}
    dom.css = null;
  }

  /* ---------------- native wiring: intercept typing, never the input ---------------- */
  function onNativeInput(ev) {
    // Capture OUR term from the live field. stopPropagation pre-empts the
    // framework root listeners, so the native debounced content search never
    // fires while this surface owns the field. The input itself is untouched.
    try {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    } catch (_e) {}
    var target = ev && ev.target;
    var value = '';
    try { value = (target && typeof target.value === 'string') ? target.value : ''; } catch (_e) {}
    setTerm(value);
  }

  function onNativeKeyDown(ev) {
    if (!ev || ev.key !== 'Enter' || ev.isComposing || ev.keyCode === 229) return;
    if (typeof ev.preventDefault === 'function') ev.preventDefault();
    try {
      var target = ev.target;
      var value = (target && typeof target.value === 'string') ? target.value : state.term;
      setTerm(value);
    } catch (_e) {}
    submit();
  }

  function attachNative() {
    if (state.native || !doc) return state.native;
    var input = findNativeInput();
    if (!input) return null;
    try {
      input.addEventListener('input', onNativeInput);
      input.addEventListener('keydown', onNativeKeyDown);
    } catch (_e) { return null; }
    state.native = input;
    return input;
  }

  function detachNative() {
    var input = state.native;
    state.native = null;
    if (!input) return;
    try { input.removeEventListener('input', onNativeInput); } catch (_e) {}
    try { input.removeEventListener('keydown', onNativeKeyDown); } catch (_e) {}
  }

  /* -------- activation observer: aria-expanded flips, late mount -------- */
  function readExpanded(button) {
    if (!button || typeof button.getAttribute !== 'function') return null;
    try {
      var v = button.getAttribute('aria-expanded');
      if (v === 'true') return true;
      if (v === 'false') return false;
    } catch (_e) {}
    return null;
  }

  function onExpandedChange(expanded) {
    // NOTE: no guard check here — the only caller is the guarded observer
    // section, which holds state.guard while dispatching.
    if (state.disposed) return;
    if (expanded === state.expanded) return;
    state.expanded = expanded;
    if (expanded) {
      // Activation (loupe click / Ctrl+K / rail expand): mount the surface
      // and move focus to the native input — the ONLY focus move allowed.
      ensureSurface();
      ensureHeaderStatus();
      attachNative();
      focusNative();
      syncExternal();
    } else {
      // Collapse: clear the query (browse restored), stay mounted.
      setTerm('');
    }
  }

  function hasChatFlowMark(node) {
    if (!node || typeof node !== 'object') return false;
    try {
      if (typeof node.getAttribute === 'function' && node.getAttribute('data-chat-flow') !== null) return true;
      if (typeof node.hasAttribute === 'function' && node.hasAttribute('data-chat-flow')) return true;
      if (node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, 'data-chat-flow')) return true;
    } catch (_e) {}
    return false;
  }

  function insideChatFlow(node) {
    if (!node) return false;
    try {
      if (typeof node.closest === 'function') return node.closest('[data-chat-flow]') !== null;
    } catch (_e) {}
    for (var current = node; current; current = current.parentNode) {
      if (hasChatFlowMark(current)) return true;
    }
    return false;
  }

  function containsChatFlow(node) {
    if (!node || typeof node !== 'object') return false;
    try {
      if (typeof node.querySelector === 'function') {
        if (node.querySelector('[data-chat-flow]') !== null) return true;
        return hasChatFlowMark(node);
      }
      if (typeof node.matches === 'function' && node.matches('[data-chat-flow]')) return true;
    } catch (_e) {}
    if (hasChatFlowMark(node)) return true;
    var stack = [node];
    while (stack.length > 0) {
      var current = stack.pop();
      var children = current && current.children;
      if (!children || typeof children.length !== 'number') continue;
      for (var i = 0; i < children.length; i++) {
        if (hasChatFlowMark(children[i])) return true;
        stack.push(children[i]);
      }
    }
    return false;
  }

  function runObserverFlush() {
    if (state.disposed || state.guard) return;
    try {
      state.guard = true;
      // The surface may mount late (list-area appears after us).
      ensureSurface();
      // Re-home the phase line above the field (header swaps, rail
      // transitions). Idempotent: no DOM write when already placed.
      ensureHeaderStatus();
      // Late mount / rail transitions / whole-header swap: (re)attach
      // when the input exists, detach when it is gone.
      var input = findNativeInput();
      if (input && input !== state.native) {
        detachNative();
        attachNative();
      } else if (!input && state.native) {
        // Native input unmounted (rail collapse): stop owning the field,
        // clear the query, keep observing. Never touch removed nodes.
        detachNative();
        setTerm('');
      }
      var btn = findSearchButton();
      if (btn) onExpandedChange(readExpanded(btn));
    } finally {
      state.guard = false;
    }
  }

  function cancelObserverFrame() {
    var frame = state.observerFrame;
    state.observerFrame = null;
    if (frame && frame.type === 'raf' && typeof frame.cancel === 'function') {
      try { frame.cancel(frame.id); } catch (_e) {}
    }
  }

  function scheduleObserverFlush() {
    if (state.disposed || state.observerFrame) return;
    var raf = null;
    var caf = null;
    try {
      var view = doc && doc.defaultView;
      if (view && typeof view.requestAnimationFrame === 'function') {
        raf = function (cb) { return view.requestAnimationFrame(cb); };
        caf = typeof view.cancelAnimationFrame === 'function' ? function (id) { view.cancelAnimationFrame(id); } : null;
      } else if (typeof requestAnimationFrame === 'function') {
        raf = function (cb) { return requestAnimationFrame(cb); };
        caf = typeof cancelAnimationFrame === 'function' ? function (id) { cancelAnimationFrame(id); } : null;
      }
    } catch (_e) { raf = null; caf = null; }
    var done = function () {
      state.observerFrame = null;
      if (state.disposed) return;
      runObserverFlush();
    };
    if (raf !== null) {
      var rafFrame = { type: 'raf', id: 0, cancel: caf };
      state.observerFrame = rafFrame;
      try {
        rafFrame.id = raf(done);
        return;
      } catch (_e) {
        if (state.observerFrame === rafFrame) state.observerFrame = null;
      }
    }
    // No frame scheduler (workers, shims, tests): coalesce to one microtask.
    var microFrame = { type: 'micro', id: 0, cancel: null };
    state.observerFrame = microFrame;
    var enqueue = typeof queueMicrotask === 'function'
      ? queueMicrotask
      : function (fn) { Promise.resolve().then(fn); };
    enqueue(function () {
      if (state.observerFrame !== microFrame) return;
      done();
    });
  }

  function observeNative() {
    if (state.observer || state.disposed) return;
    var MO = null;
    try {
      MO = typeof MutationObserver !== 'undefined' ? MutationObserver
        : (typeof globalThis !== 'undefined' && globalThis.MutationObserver);
    } catch (_e) { MO = null; }
    if (typeof MO !== 'function' || !doc) return;
    // Observe a STABLE ancestor, never the header itself: a whole-header
    // swap (rail transitions, HMR) replaces the header node, so observing it
    // would silently die. Every callback re-resolves header/button/input.
    var root = null;
    try {
      root = doc.documentElement || doc.body || null;
    } catch (_e) { root = null; }
    if (!root || typeof root !== 'object') return;
    var button = findSearchButton();
    state.expanded = button ? readExpanded(button) === true : false;
    try {
      var observer = new MO(function (records) {
        if (state.disposed || state.guard) return;
        // Chat streaming mutates the transcript many times per frame. A batch
        // whose every record targets the transcript cannot change the header,
        // the sidebar list or our surface, so skip it before any DOM read.
        // A removal whose node contains a chat-flow is never chat-only: it can
        // carry the whole conversation (or the header around it) out of view.
        if (records && typeof records.length === 'number' && records.length > 0) {
          var chatOnly = true;
          for (var ci = 0; ci < records.length; ci++) {
            var chatRecord = records[ci];
            if (!chatRecord || !insideChatFlow(chatRecord.target)) { chatOnly = false; break; }
            var chatRemoved = chatRecord.removedNodes;
            if (chatRemoved) {
              for (var cri = 0; cri < chatRemoved.length; cri++) {
                if (containsChatFlow(chatRemoved[cri])) { chatOnly = false; break; }
              }
            }
            if (!chatOnly) break;
          }
          if (chatOnly) return;
        }
        // Self-loop guard: skip batches whose changes are all inside our
        // own surface (our paints must never retrigger integration work).
        // Covers the wrapper AND the phase line above the field, whose own
        // placement mutation reports the header parent as target.
        if (records && typeof records.length === 'number' && state.dom) {
          var self = true;
          for (var i = 0; i < records.length; i++) {
            var rec = records[i];
            var candidates = [];
            if (rec) {
              candidates.push(rec.target);
              try {
                var an = rec.addedNodes;
                for (var ai = 0; an && ai < an.length; ai++) candidates.push(an[ai]);
                var rn = rec.removedNodes;
                for (var ri = 0; rn && ri < rn.length; ri++) candidates.push(rn[ri]);
              } catch (_eg) {}
            }
            for (var j = 0; j < candidates.length; j++) {
              var inside = false;
              for (var n = candidates[j]; n; n = n.parentNode) {
                if (n === state.dom.wrapper || (state.dom.statusEl && n === state.dom.statusEl)) { inside = true; break; }
              }
              if (!inside) { self = false; break; }
            }
            if (!self) break;
          }
          if (self) return;
        }
        // An aria-expanded flip opens or closes the search: focus must move
        // before the next keystroke and a quick open/close must not collapse
        // into nothing. Only structural churn may wait for a frame.
        var activation = !records || typeof records.length !== 'number';
        for (var ti = 0; !activation && ti < records.length; ti++) {
          activation = !!records[ti] && records[ti].type === 'attributes';
        }
        if (activation) {
          cancelObserverFrame();
          runObserverFlush();
          return;
        }
        scheduleObserverFlush();
      });
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });
      state.observer = observer;
    } catch (_e) { state.observer = null; }
  }

  function onDocumentClick(ev) {
    // Settle AFTER native handlers commit (menu picks, unarchive, filter):
    // re-read the store, resubmit only when a query is already submitted.
    // Native parity: an outside click with an empty query also blurs.
    if (state.disposed) return;
    var target = ev && ev.target;
    try {
      setTimeout(function () {
        syncExternal();
        if (state.disposed || state.term.trim() !== '') return;
        var inside = false;
        try {
          // The native field counts as inside: clicking it to type must
          // never blur it (regression: focus was stolen milliseconds after
          // every click into an empty query). The search toggle (loupe)
          // counts as inside too: its click expands and focuses the field,
          // and the deferred blur must not steal that focus back.
          var toggle = findSearchButton();
          for (var n = target; n; n = n.parentNode) {
            if (state.dom && n === state.dom.wrapper) { inside = true; break; }
            if (state.dom && state.dom.statusEl && n === state.dom.statusEl) { inside = true; break; }
            if (state.native && n === state.native) { inside = true; break; }
            if (toggle && n === toggle) { inside = true; break; }
          }
        } catch (_e) { inside = true; }
        if (!inside && state.native && typeof state.native.blur === 'function') {
          try { state.native.blur(); } catch (_e2) {}
        }
      }, 0);
    } catch (_e) {}
  }

  function onVisible() {
    if (state.disposed) return;
    try {
      var hidden = (doc && typeof doc.hidden === 'boolean') ? doc.hidden : false;
      if (!hidden) syncExternal();
    } catch (_e) {}
  }

  var visProviderSubs = new Map();
  var visRegUnsub = null;
  function syncVisibilitySubscriptions() {
    if (state.disposed) return;
    var reg = ensureVisibilityRegistry();
    if (!reg) return;
    var active = reg.providers;
    visProviderSubs.forEach(function (unsub, provider) {
      if (!active.has(provider)) {
        disposeSub(unsub);
        visProviderSubs.delete(provider);
      }
    });
    active.forEach(function (provider) {
      if (visProviderSubs.has(provider)) return;
      if (provider && typeof provider.subscribe === 'function') {
        try {
          visProviderSubs.set(provider, provider.subscribe(onStoreChange));
        } catch (_e) {}
      }
    });
  }
  function unsubscribeVisibility() {
    if (visRegUnsub) { try { visRegUnsub(); } catch (_e) {} visRegUnsub = null; }
    visProviderSubs.forEach(function (unsub) { disposeSub(unsub); });
    visProviderSubs.clear();
  }
  function initVisibilitySubscription() {
    var reg = ensureVisibilityRegistry();
    if (!reg) return;
    var onRegistryChange = function () {
      syncVisibilitySubscriptions();
      onStoreChange();
    };
    reg.listeners.add(onRegistryChange);
    visRegUnsub = function () { reg.listeners.delete(onRegistryChange); };
    syncVisibilitySubscriptions();
  }

  function dispose() {
    state.disposed = true;
    cancelObserverFrame();
    abortScan();
    unsubscribeStores();
    unsubscribeVisibility();
    state.requestId++;
    try { if (state.openController) state.openController.abort(); } catch (_e) {}
    state.openController = null;
    if (state.observer) {
      try { state.observer.disconnect(); } catch (_e) {}
      state.observer = null;
    }
    detachNative();
    try {
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('click', onDocumentClick);
        doc.removeEventListener('visibilitychange', onVisible);
      }
    } catch (_e) {}
    try {
      if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('focus', onVisible);
      }
    } catch (_e) {}
    removeSurface(true);
  }

  initVisibilitySubscription();
  ensureSurface();
  ensureHeaderStatus();
  attachNative();
  observeNative();
  try {
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('click', onDocumentClick);
      doc.addEventListener('visibilitychange', onVisible);
    }
  } catch (_e) {}
  try {
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('focus', onVisible);
    }
  } catch (_e) {}

  dispose.controller = {
    submit: submit,
    setTerm: setTerm,
    open: open,
    focus: focus,
    refresh: function () { syncExternal(); return snapshot(); },
    getState: snapshot,
  };

  return dispose;
}
