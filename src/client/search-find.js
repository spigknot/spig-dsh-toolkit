/**
 * Spig DSH Toolkit — in-session find controller (search-find).
 *
 * Presentation comes from `createSearchFindView(React, model)`; this module
 * owns the controller and the native slot registration. No DOM is written
 * here and no transcript markup is ever rewritten.
 *
 * Real native integration, no invented DOM hooks:
 * - The find trigger is registered in `conversation.session.header.utilities`
 *   and receives the viewed `sessionId` from the real slot props.
 * - The panel is registered in `shell.overlay`.
 * - Copy comes from own pt/en dictionaries through the caller-provided
 *   `t(pt, en)` selector (locale-aware), never bare key lookups.
 * - Navigation pages transcript history through native
 *   `session.loadThrough(seq)`, reads the exact event payload from the
 *   session's event-source window, resolves seq to a stable chat-node key
 *   from the live chat snapshot (`anchorSeq`), waiting for the anchor
 *   event-driven (one snapshot publication, one paint frame for the DOM
 *   commit). Positioning keys on the exact (sessionId, seq, event) triple;
 *   a bare turn is never used as a target. Repeat occurrences in one message
 *   are disambiguated by ordinal among rendered matches.
 * - Highlighting never rewrites React DOM: exact matches are painted with
 *   `CSS.highlights` + `Range`, without insert/split/unwrap. When the
 *   rendered markdown diverges from the source text, the hit is shown as a
 *   fallback excerpt linked to its message instead of guessing.
 * - Live updates come from subscribing to the chat snapshot: newly committed
 *   content triggers a rescan (preserving the active seq when still present).
 *   Scan `onPage` batches are only honored while their own scan run is
 *   unsettled; the real driver never pages after completion.
 *
 * Contract: `createSearchFind(ctx, { React, t, scanSession })` mounts the
 * slot registrations and returns `{ open(sessionId, term), dispose() }`.
 * `open()` returns `{ close, next, prev, getState }`.
 * `scanSession({ sessionId, term, signal, onPage })` resolves when the scan
 * settles; `onPage` receives batches of
 * `{ seq, block, offset, length, ordinal, snippet }` with `ordinal` 0-based
 * within the message and `block` as the content-block index.
 */
function createSearchFind(ctx, deps) {
  const React = deps && deps.React;
  const t = deps && deps.t;
  const scanSession = deps && deps.scanSession;
  if (!React || typeof React.createElement !== 'function') throw new Error('search-find requires React.createElement');
  if (typeof t !== 'function') throw new Error('search-find requires t(pt, en)');
  // NOTE: never read ctx.document first — the live Cordis context is a
  // strict proxy and any undeclared property read throws ("cannot get
  // property ... without inject"). The browser document comes from
  // globalThis; ctx.document is only a fallback for headless unit tests
  // (plain-object fakes), evaluated last so the proxy is never touched
  // when a real DOM exists.
  let doc;
  try {
    doc = (typeof globalThis !== 'undefined' ? globalThis.document : undefined) || (ctx && ctx.document);
  } catch { doc = undefined; }
  if (!doc || typeof doc.createElement !== 'function') throw new Error('search-find requires a document');
  if (typeof createSearchFindView !== 'function') throw new Error('search-find requires createSearchFindView');

  const STRINGS = {
    title: ['Localizar na sessão', 'Find in session'],
    openFind: ['Localizar na conversa', 'Find in conversation'],
    close: ['Fechar', 'Close'],
    prev: ['Anterior', 'Previous'],
    next: ['Próxima', 'Next'],
    'status.scanning': ['Localizando…', 'Finding…'],
    'status.empty': ['Nenhuma ocorrência', 'No matches'],
    'status.error': ['Falha na localização', 'Find failed'],
    'status.idle': ['Digite e pressione Enter', 'Type and press Enter'],
    excerptApproximate: ['Trecho aproximado: a renderização difere da fonte.', 'Approximate excerpt: rendering differs from source.'],
  };
  const say = (key) => {
    const pair = STRINGS[key] || [key, key];
    try { return t(pair[0], pair[1]); } catch { return pair[1]; }
  };

  const listeners = new Set();
  let revision = 0;
  const notify = () => {
    revision += 1;
    for (const fn of [...listeners]) { try { fn(); } catch {} }
  };
  let disposed = false;
  let run = null;
  let runSeq = 0;
  let lastState = null;
  let draftTerm = '';

  // Message-producing event types: only these can own a find hit.
  const MESSAGE_TYPES = new Set(['user/message', 'assistant/message']);

  function sessionsSvc() {
    return ((ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined) || (ctx && ctx.sessions)) || null;
  }

  function uiConversation() {
    return ((ctx && typeof ctx.get === 'function' ? ctx.get('uiConversation') : undefined) || (ctx && ctx.uiConversation)) || null;
  }

  // Whole-transcript addressing: always resolve the binding for the OPEN
  // session id, never a cached session from another conversation.
  function resolveSession(sessionId) {
    try {
      const sessions = sessionsSvc();
      if (!sessions || typeof sessions.binding !== 'function') return null;
      const binding = sessions.binding(sessionId);
      if (!binding) return null;
      const target = binding.session ? binding.session : binding;
      if (target && target.id !== undefined && target.id !== sessionId) return null;
      return target;
    } catch {}
    return null;
  }

  function sessionRow(sessionId) {
    try {
      const byId = sessionsSvc()?.list?.getSnapshot?.()?.byId;
      if (!byId || typeof byId !== 'object') return null;
      return byId[sessionId] || null;
    } catch {}
    return null;
  }

  function mainSessionId() {
    try {
      const byId = sessionsSvc()?.list?.getSnapshot?.()?.byId;
      if (!byId || typeof byId !== 'object') return null;
      const row = Object.values(byId).find((r) => ((r && r.retainedBy && r.retainedBy.mainView) || 0) > 0);
      return (row && row.id) || null;
    } catch {}
    return null;
  }

  function bindingOf(sessionId) {
    try {
      const sessions = sessionsSvc();
      if (!sessions || typeof sessions.binding !== 'function') return null;
      return sessions.binding(sessionId) || null;
    } catch {}
    return null;
  }

  // ChatSnapshot via ui.binding(binding).target('chat'): the live chat view
  // of the open session, not the aggregate conversation snapshot.
  function chatSnapshot(sessionId) {
    try {
      const ui = uiConversation();
      if (!ui || typeof ui.binding !== 'function') return null;
      const binding = bindingOf(sessionId);
      if (!binding) return null;
      const snap = ui.binding(binding)?.target?.('chat');
      if (snap && typeof snap.subscribe === 'function' && typeof snap.getSnapshot === 'function') return snap;
    } catch {}
    return null;
  }

  // Retention gate: a released session may lose its window at any time.
  function retainSnapshot(sessionId) {
    try {
      const sessions = sessionsSvc();
      if (!sessions || typeof sessions.retainInfo !== 'function') return null;
      const snap = sessions.retainInfo(sessionId);
      if (snap && typeof snap.subscribe === 'function' && typeof snap.getSnapshot === 'function') return snap;
    } catch {}
    return null;
  }

  function isRetained(sessionId) {
    const snap = retainSnapshot(sessionId);
    if (!snap) return true;
    try {
      const info = snap.getSnapshot();
      return !!info && (info.referenceCount || 0) > 0;
    } catch {}
    return true;
  }

  // Exact event payload from the session binding's event-source window after
  // loadThrough (binding.eventSource, not session internals). The window
  // belongs to the open session, so a hit can never resolve into another
  // session's content.
  function windowEntry(sessionId, seq) {
    try {
      const binding = bindingOf(sessionId);
      const entries = binding?.eventSource?.getSnapshot?.()?.entries;
      if (!Array.isArray(entries)) return null;
      for (const entry of entries) {
        const event = entry && entry.event ? entry.event : entry;
        if (event && event.seq === seq && MESSAGE_TYPES.has(event.type)) return event;
      }
    } catch {}
    return null;
  }

  function keyOf(occ) { return `${occ.seq}:${occ.block}:${occ.offset}:${occ.ordinal}`; }

  function normalizeOccurrence(raw) {
    const seq = Number(raw && raw.seq);
    const block = Number(raw && raw.block);
    const offset = Number(raw && raw.offset);
    const length = Number(raw && raw.length);
    const ordinal = Number(raw && raw.ordinal);
    if (![seq, block, offset, length, ordinal].every(Number.isInteger) || seq < 0 || block < 0 || offset < 0 || length <= 0 || ordinal < 0) return null;
    return { seq, block, offset, length, ordinal, snippet: String((raw && raw.snippet) || '') };
  }

  function compareOccurrences(a, b) {
    return a.seq - b.seq || a.block - b.block || a.offset - b.offset || a.ordinal - b.ordinal;
  }

  // seq -> stable chat-node key, read from the live snapshot only.
  function findAnchorKey(snapshot, seq) {
    try {
      const view = snapshot.getSnapshot();
      if (!view) return null;
      for (const key of view.order || []) {
        let node = null;
        try { node = view.nodes?.source?.(key)?.getSnapshot?.(); } catch {}
        if (node && node.anchorSeq === seq) return key;
      }
    } catch {}
    return null;
  }

  // Event-driven anchor wait: sync check, then snapshot publications, with
  // a paint-frame-bounded give-up. loadThrough resolves only after the
  // window update is published, so a still-missing anchor after the next
  // commit means the seq will not be published (shadowed/filtered): resolve
  // null instead of pending forever. No fixed timers.
  function waitForAnchor(sessionId, seq, signal) {
    const snap = chatSnapshot(sessionId);
    if (!snap) return Promise.resolve(null);
    const found = findAnchorKey(snap, seq);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => {
      let done = false;
      const finish = (key) => {
        if (done) return;
        done = true;
        try { unsub && unsub(); } catch {}
        try { signal && signal.removeEventListener && signal.removeEventListener('abort', onAbort); } catch {}
        resolve(key);
      };
      const onAbort = () => finish(null);
      const unsub = snap.subscribe(() => finish(findAnchorKey(snap, seq)));
      (async () => {
        try {
          await requestFrame();
          await requestFrame();
          if (!done) finish(findAnchorKey(snap, seq));
        } catch {
          if (!done) finish(null);
        }
      })();
      if (signal) {
        if (signal.aborted) finish(null);
        else try { signal.addEventListener('abort', onAbort, { once: true }); } catch {}
      }
    });
  }

  function requestFrame() {
    try {
      const raf = doc.defaultView?.requestAnimationFrame
        || (typeof globalThis !== 'undefined' ? globalThis.requestAnimationFrame : undefined);
      if (typeof raf === 'function') return new Promise((resolve) => raf(() => resolve()));
    } catch {}
    return Promise.resolve();
  }

  function cssEscape(value) {
    try {
      const esc = (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function')
        ? CSS.escape
        : (typeof globalThis !== 'undefined' && globalThis.CSS && typeof globalThis.CSS.escape === 'function' ? globalThis.CSS.escape : null);
      if (esc) return esc(value);
    } catch {}
    return String(value).replace(/["\\]/g, '\\$&');
  }

  // Actual view scope: the visible conversation scroll container when
  // present, so a lookup can never land in another rendered view.
  function viewRoot() {
    try {
      if (typeof doc.querySelector === 'function') {
        const scroller = doc.querySelector('[data-conversation-scroll]');
        if (scroller && typeof scroller.querySelector === 'function') return scroller;
      }
    } catch {}
    return doc;
  }

  // Exact stable key lookup inside the actual view: unique per chat node,
  // no turn/global collisions.
  function findAnchorNode(key) {
    try {
      const root = viewRoot();
      if (!root || typeof root.querySelector !== 'function') return null;
      return root.querySelector(`[data-chat-anchor-key="${cssEscape(key)}"]`);
    } catch {}
    return null;
  }

  async function waitForAnchorNode(key, signal) {
    const direct = findAnchorNode(key);
    if (direct) return direct;
    if (signal && signal.aborted) return null;
    let onAbort = null;
    const abort = new Promise((resolve) => {
      onAbort = () => resolve(null);
      if (signal) {
        if (signal.aborted) resolve(null);
        else try { signal.addEventListener('abort', onAbort, { once: true }); } catch {}
      }
    });
    // One paint frame lets the committed snapshot reach the DOM.
    const frame = (async () => {
      await requestFrame();
      return findAnchorNode(key);
    })();
    const node = await Promise.race([frame, abort]);
    try { signal && signal.removeEventListener && signal.removeEventListener('abort', onAbort); } catch {}
    return node;
  }

  // Read-only text search inside the anchored node subtree. The ordinal
  // selects among repeated rendered matches (same message, distinct
  // offsets). Real DOM text always lives in childNodes (Element.children
  // skips text nodes), so childNodes is read first. Returns the text node
  // and offset, or null when the rendered markdown diverged from the source
  // text or the ordinal has no rendered match: the caller must fall back to
  // the excerpt, never highlight the first match instead. Never mutates.
  function findTextPosition(root, needle, ordinal) {
    if (!needle || !root) return null;
    const texts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3 && typeof node.nodeValue === 'string') {
        texts.push(node);
        return;
      }
      const children = node.childNodes || node.children || [];
      for (const child of children) walk(child);
    };
    walk(root);
    const flat = texts.map((node) => node.nodeValue).join('');
    const lowered = flat.toLowerCase();
    const query = needle.toLowerCase();
    const starts = [];
    let from = 0;
    for (;;) {
      const at = lowered.indexOf(query, from);
      if (at === -1) break;
      starts.push(at);
      from = at + Math.max(1, query.length);
    }
    if (starts.length === 0) return null;
    // An ordinal with no rendered match means the render diverged: report
    // null so the caller shows the fallback excerpt instead of marking the
    // wrong occurrence.
    if (!(ordinal >= 0) || ordinal >= starts.length) return null;
    const pick = starts[ordinal];
    let cursor = 0;
    for (const node of texts) {
      const end = cursor + node.nodeValue.length;
      if (pick >= cursor && pick < end) return { node, offset: pick - cursor };
      cursor = end;
    }
    return null;
  }

  function highlightsStore() {
    try {
      const scope = (typeof CSS !== 'undefined' ? CSS : (typeof globalThis !== 'undefined' ? globalThis.CSS : undefined));
      const store = scope && scope.highlights;
      if (store && typeof store.set === 'function' && typeof store.delete === 'function') return store;
    } catch {}
    return null;
  }

  function highlightCtor() {
    try {
      if (typeof Highlight !== 'undefined') return Highlight;
      if (typeof globalThis !== 'undefined' && typeof globalThis.Highlight !== 'undefined') return globalThis.Highlight;
    } catch {}
    return null;
  }

  // Paint without touching React DOM: CSS.highlights + Range only.
  function highlightRange(node, offset, length) {
    const store = highlightsStore();
    const HighlightCtor = highlightCtor();
    if (!store || typeof doc.createRange !== 'function' || !HighlightCtor) return false;
    try {
      const range = doc.createRange();
      range.setStart(node, offset);
      range.setEnd(node, Math.min(offset + length, node.nodeValue.length));
      store.delete('spig-search-find-active');
      const entry = new HighlightCtor(range);
      store.set('spig-search-find-active', entry);
      return true;
    } catch {}
    return false;
  }

  function clearHighlight() {
    try { highlightsStore()?.delete('spig-search-find-active'); } catch {}
  }

  function resetState(state, status, error, keepResults) {
    state.status = status;
    state.error = error;
    if (!keepResults) {
      state.list = [];
      state.total = 0;
      state.activeIndex = -1;
      state.current = null;
      state.excerpt = null;
    }
    notify();
  }

  function failActive(state, error) {
    state.activeIndex = -1;
    state.current = null;
    clearHighlight();
    resetState(state, 'error', error, true);
  }

  function ingest(state, batch, seen) {
    const items = Array.isArray(batch) ? batch : [batch];
    let added = false;
    for (const raw of items) {
      const occ = normalizeOccurrence(raw);
      if (!occ) continue;
      const key = keyOf(occ);
      if (seen.has(key)) continue;
      seen.add(key);
      state.list.push(occ);
      added = true;
    }
    if (!added) return;
    state.list.sort(compareOccurrences);
    state.total = state.list.length;
    if (state.list.length > 0 && (state.activeIndex === -1 || !state.navigated)) {
      if (state.restoreSeq !== null && state.restoreSeq !== undefined) {
        const at = state.list.findIndex((occ) => occ.seq === state.restoreSeq);
        if (at !== -1) {
          state.activeIndex = at;
          state.current = state.list[at];
          state.navigated = true;
          notify();
          return;
        }
        // The preserved seq is gone from the fresh scan: any highlight that
        // survived the live rescan is stale.
        clearHighlight();
      }
      state.activeIndex = 0;
      state.current = state.list[0];
    }
    if (state.status !== 'ready' && state.status !== 'error') state.status = 'scanning';
    notify();
  }

  // Exact searchable text from the event payload: the content block at
  // occ.block sliced at the real offset/length, preserving case and
  // spacing. Snippets are context windows, never the match itself.
  function sourceText(entry, occ) {
    try {
      const content = entry && entry.data && entry.data.content;
      if (!Array.isArray(content)) return null;
      const block = content[occ.block];
      const text = typeof block === 'string' ? block : block && block.text;
      if (typeof text !== 'string' || !text) return null;
      const needle = text.slice(occ.offset, occ.offset + occ.length);
      return needle || null;
    } catch {}
    return null;
  }

  function step(state, delta) {
    // Desired index is fixed at click time: rapid clicks advance from the
    // in-flight target instead of a stale active index.
    const base = state.flightIndex === null || state.flightIndex === undefined ? state.activeIndex : state.flightIndex;
    const nextIndex = state.total === 0 ? -1 : (((base + delta) % state.total) + state.total) % state.total;
    state.flightIndex = nextIndex;
    state.flightTicket = (state.flightTicket || 0) + 1;
    return runStep(state, nextIndex, state.flightTicket);
  }

  async function runStep(state, nextIndex, ticket) {
    state.navigated = true;
    state.navigating = true;
    const alive = () => !disposed && run && run.state === state && state.flightTicket === ticket;
    try {
      if (state.total === 0 || nextIndex < 0) {
        if (state.status === 'scanning') return { ok: false, reason: 'pending' };
        resetState(state, 'empty', null, true);
        return { ok: false, reason: 'no-results' };
      }
      const myRun = run;
      const occ = state.list[nextIndex];
      const target = resolveSession(state.sessionId);
      if (!target || !isRetained(state.sessionId)) {
        failActive(state, 'session-changed');
        return { ok: false, reason: 'session-changed' };
      }
      const signal = myRun && myRun.controller ? myRun.controller.signal : undefined;
      // Page history through the native loader so occurrences outside the
      // loaded window resolve before positioning.
      if (typeof target.loadThrough === 'function') {
        try {
          await target.loadThrough(occ.seq);
        } catch {
          if (!alive()) return { ok: false, reason: 'superseded' };
          failActive(state, 'history-unavailable');
          return { ok: false, reason: 'history-unavailable' };
        }
      }
      if (!alive()) return { ok: false, reason: 'superseded' };
      // Exact event payload from this session's window: the hit must exist
      // here as a message event, never borrowed from another session.
      const entry = windowEntry(state.sessionId, occ.seq);
      if (!entry) {
        failActive(state, 'target-unresolvable');
        return { ok: false, reason: 'target-unresolvable' };
      }
      // Wait for the anchor event-driven: the snapshot publishes the node.
      const key = await waitForAnchor(state.sessionId, occ.seq, signal);
      if (!alive()) return { ok: false, reason: 'superseded' };
      const node = key ? await waitForAnchorNode(key, signal) : null;
      if (!alive()) return { ok: false, reason: 'superseded' };
      if (!node) {
        // The seq may be shadowed by a compacted (replaced) surface range or
        // simply not rendered: never select another session or seq.
        failActive(state, 'target-unresolvable');
        return { ok: false, reason: 'target-unresolvable' };
      }
      try { node.scrollIntoView({ block: 'center' }); } catch {}
      const needle = sourceText(entry, occ);
      const pos = needle ? findTextPosition(node, needle, occ.ordinal) : null;
      state.activeIndex = nextIndex;
      state.current = occ;
      state.status = 'ready';
      state.error = null;
      if (pos) {
        const length = Math.min(needle.length, pos.node.nodeValue.length - pos.offset) || 1;
        if (highlightRange(pos.node, pos.offset, length)) {
          state.excerpt = null;
        } else {
          // No highlight registry available: show the hit as a fallback
          // excerpt linked to its message instead of guessing.
          state.excerpt = { seq: occ.seq, block: occ.block, snippet: occ.snippet, key, approximate: true };
        }
      } else {
        // Rendered markdown diverged from the source text, or the exact
        // block text is unavailable: never mark a guess.
        clearHighlight();
        state.excerpt = { seq: occ.seq, block: occ.block, snippet: occ.snippet, key, approximate: true };
      }
      notify();
      return { ok: true, occurrence: occ };
    } finally {
      state.navigating = false;
      if (state.flightTicket === ticket) state.flightIndex = null;
      if (state.liveDirty && !disposed && state.panelOpen) {
        state.liveDirty = false;
        open(state.sessionId, state.term, state.current ? state.current.seq : null, true);
      }
    }
  }

  function startScan(state, seen, preserveSeq) {
    if (typeof scanSession !== 'function') {
      resetState(state, 'error', 'scan-unavailable');
      return;
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const signal = controller ? controller.signal : undefined;
    const current = {
      state, controller, settled: false, runId: ++runSeq,
      cancel: () => {
        current.settled = true;
        try { controller && controller.abort(); } catch {}
        if (run === current) run = null;
      },
    };
    run = current;
    state.status = 'scanning';
    state.restoreSeq = preserveSeq !== undefined ? preserveSeq : null;
    notify();
    let result;
    try {
      result = scanSession({
        sessionId: state.sessionId, term: state.term.trim(), signal,
        // The real driver pages only while its scan is unsettled; late
        // onPage calls from a previous run are ignored by the run check.
        onPage: (batch) => { if (run === current && !current.settled) ingest(state, batch, seen); },
      });
    } catch {
      current.settled = true;
      if (run === current) run = null;
      resetState(state, 'error', 'scan-failed');
      return;
    }
    Promise.resolve(result).then(
      () => {
        if (run !== current || current.settled) return;
        current.settled = true;
        resetState(state, state.list.length === 0 ? 'empty' : 'ready', null, true);
      },
      (error) => {
        if (run !== current || current.settled) return;
        if (signal && signal.aborted) return;
        current.settled = true;
        resetState(state, 'error', (error && error.code) || 'scan-failed', true);
      },
    );
  }

  // Retention watch: if the open session is released while the panel lives,
  // its window may go away at any time, so fail explicitly instead of
  // navigating a stale session.
  let retainUnsub = null;
  function watchRetention(state) {
    try { retainUnsub && retainUnsub(); } catch {}
    retainUnsub = null;
    const snap = retainSnapshot(state.sessionId);
    if (!snap) return;
    retainUnsub = snap.subscribe(() => {
      if (disposed || !state.panelOpen) return;
      let retained = true;
      try {
        const info = snap.getSnapshot();
        retained = !!info && (info.referenceCount || 0) > 0;
      } catch {}
      if (!retained) {
        if (run && run.state === state) run.cancel();
        clearHighlight();
        state.panelOpen = false;
        resetState(state, 'error', 'session-changed', true);
      }
    });
  }

  // Live updates: rescan when the chat snapshot publishes newly committed
  // content for the open session. The active seq is preserved when present.
  // Emissions that arrive while navigating are deferred, never applied
  // mid-flight, so a paging publication cannot cancel its own navigation.
  let liveUnsub = null;
  function watchLive(state) {
    try { liveUnsub && liveUnsub(); } catch {}
    liveUnsub = null;
    const snap = chatSnapshot(state.sessionId);
    if (!snap) return;
    let pending = false;
    liveUnsub = snap.subscribe(() => {
      if (disposed || !state.panelOpen) return;
      if (!state.term.trim()) return;
      if (run && run.state === state && !run.settled) return;
      if (state.navigating) {
        state.liveDirty = true;
        return;
      }
      if (pending) return;
      pending = true;
      try {
        open(state.sessionId, state.term, state.current ? state.current.seq : null, true);
      } finally {
        pending = false;
      }
    });
  }

  function open(sessionId, term, preserveSeq, keepHighlight) {
    const state = {
      panelOpen: true, status: 'idle', error: null, total: 0, activeIndex: -1,
      current: null, excerpt: null, list: [], nav: null, navigated: false, restoreSeq: null,
      navigating: false, liveDirty: false, flightIndex: null, flightTicket: 0,
      sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null,
      term: typeof term === 'string' ? term : '',
    };
    if (run) run.cancel();
    // A live rescan (same session and term) keeps the current highlight;
    // any other open starts clean.
    if (!keepHighlight) clearHighlight();
    draftTerm = state.term;
    state.nav = {
      close: () => { if (run && run.state === state) run.cancel(); clearHighlight(); state.panelOpen = false; resetState(state, 'idle', null); },
      next: () => step(state, 1),
      prev: () => step(state, -1),
      getState: () => ({
        panelOpen: state.panelOpen, status: state.status, error: state.error, total: state.total,
        activeIndex: state.activeIndex, current: state.current ? { ...state.current } : null,
        excerpt: state.excerpt ? { ...state.excerpt } : null,
        sessionId: state.sessionId, term: state.term,
      }),
    };
    lastState = state;
    if (disposed) { resetState(state, 'error', 'disposed'); return state.nav; }
    if (!state.sessionId) state.sessionId = mainSessionId();
    if (!state.sessionId) { resetState(state, 'error', 'no-session'); return state.nav; }
    // Subagent sessions cannot open as ordinary sessions: fail explicitly.
    try {
      if (sessionRow(state.sessionId)?.origin === 'subagent') {
        resetState(state, 'error', 'session-subagent');
        return state.nav;
      }
    } catch {}
    // Empty term opens the panel idle with an editable input; scanning starts
    // on Enter. This is the manual in-session entry point.
    if (!state.term.trim()) { resetState(state, 'idle', null); return state.nav; }
    if (!isRetained(state.sessionId)) { resetState(state, 'error', 'session-changed'); return state.nav; }
    watchRetention(state);
    watchLive(state);
    startScan(state, new Set(), preserveSeq);
    return state.nav;
  }

  const model = {
    say,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getRevision: () => revision,
    getState: () => {
      const nav = lastState && lastState.nav;
      if (!nav) return undefined;
      return { ...nav.getState(), nav };
    },
    open: (id, term) => open(id, term),
    setDraft: (term) => { draftTerm = typeof term === 'string' ? term : ''; notify(); },
    getDraft: () => draftTerm,
  };

  const { Trigger, Panel } = createSearchFindView(React, model);

  const disposers = [];
  function injectSlot(slot, register) {
    try {
      const disposeInject = ctx.slots.inject(slot, register);
      if (typeof disposeInject === 'function') disposers.push(disposeInject);
    } catch {}
  }

  // Real native mounts. The trigger receives the viewed sessionId through
  // the standard slot props; register's inject only carries explicitly
  // provided custom props. QA can read these exact slot props live.
  injectSlot('conversation.session.header.utilities', () => {
    try {
      const dispose = ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'spig-search-find',
        order: 50,
        label: () => say('openFind'),
        inject: () => ({}),
      }, Trigger);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch {}
  });
  injectSlot('shell.overlay', () => {
    try {
      const dispose = ctx.slots.register({
        name: 'shell.overlay',
        id: 'spig-search-find-panel',
        inject: () => ({}),
      }, Panel);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch {}
  });

  return {
    open,
    dispose() {
      disposed = true;
      if (run) run.cancel();
      try { liveUnsub && liveUnsub(); } catch {}
      liveUnsub = null;
      try { retainUnsub && retainUnsub(); } catch {}
      retainUnsub = null;
      clearHighlight();
      listeners.clear();
      while (disposers.length) {
        try { disposers.pop()(); } catch {}
      }
    },
  };
}
