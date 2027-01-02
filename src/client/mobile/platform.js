// platform.js — plain-JS port of the `Mobile` component platform layer.
// Upstream: dsh-web-mobile/src/client/platform/ (6 modules, concatenated):
//   breakpoints.ts, composer-anchor.ts, device.ts, drawer-open.ts,
//   frame.ts, visible-band.ts
// This file is inlined inside an IIFE/factory by scripts/build.mjs: NO ESM
// import/export. Top-level const/function declarations only. Private helpers
// that collided across upstream modules are prefixed (platformFrameCache,
// drawerOpenState, composerAnchorHasProgressRing, ...). Exported upstream
// names are preserved verbatim so effects-*.js / components.js can call them
// directly in the same inlined scope.
//
// Dependency direction: index -> effects/components -> platform -> core.
// Nothing here knows feature semantics.

// ---------------------------------------------------------------------------
// breakpoints.ts — viewport + pointer primitives
// ---------------------------------------------------------------------------

// Same width bound as the shell's SIDEBAR_AUTO_COLLAPSE (viewport < 1024),
// ANDed with a touch-primary pointer guard. Width alone cannot tell a phone
// from a desktop window: split views and OS display scaling push a PC's CSS
// viewport below 1024px too. (pointer: coarse) keeps the adaptation on
// touch-primary devices while any mouse-driven window stays desktop.
const MOBILE_QUERY = '(max-width: 1023px) and (pointer: coarse)';

// Informational wide-bound for the debug badge. The authoritative desktop
// guard is the CSS hide block — the exact complement of MOBILE_QUERY.
const DESKTOP_QUERY = '(min-width: 1024px)';

// Pointer-only guard for the ONE feature that has no desktop equivalent:
// armed on touch-primary devices at EVERY width.
const TOUCH_QUERY = '(pointer: coarse)';

// Wide touch screens (tablet >=1024 + coarse pointer): host-native layout
// stays, the plugin only patches touch gaps. Complementary to MOBILE_QUERY;
// desktop (pointer: fine) never matches at any width.
const TABLET_TOUCH_QUERY = '(min-width: 1024px) and (pointer: coarse)';

/**
 * Re-arm a mobile-only DOM effect on every query change. Replaces the
 * repeated matchMedia + change-listener scaffold. `query` defaults to
 * MOBILE_QUERY; effects that arm on a different condition pass their own.
 * @param {object} ctx client context with an `effect(fn, label)` method
 * @param {string} label effect label
 * @param {(narrow: MediaQueryList) => (void|undefined)} install
 * @param {string} [query]
 */
function installMobileEffect(ctx, label, install, query) {
  const q = query === undefined ? MOBILE_QUERY : query;
  let stopInner;
  const stopEffect = ctx.effect(() => {
    const narrow = window.matchMedia(q);
    let cleanup;
    let disposed = false;
    // Capture-and-clear before running: a cleanup that throws (or re-enters
    // via a flip) must never strand the opposite arm or run twice.
    const runCleanup = () => {
      if (typeof cleanup !== 'function') { cleanup = undefined; return; }
      const run = cleanup;
      cleanup = undefined;
      try { run(); } catch (e) { /* best-effort teardown; re-arm/dispose continues */ }
    };
    const arm = () => {
      if (disposed) return;
      runCleanup();
      if (disposed) return;
      if (!narrow.matches) return;
      const next = install(narrow);
      cleanup = typeof next === 'function' ? next : undefined;
    };
    arm();
    narrow.addEventListener('change', arm);
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      narrow.removeEventListener('change', arm);
      runCleanup();
    };
    stopInner = dispose;
    return dispose;
  }, label);
  return () => {
    if (typeof stopEffect === 'function') {
      stopEffect();
    } else if (typeof stopInner === 'function') {
      stopInner();
    }
  };
}

// ---------------------------------------------------------------------------
// device.ts — engine/device probes
// ---------------------------------------------------------------------------

/**
 * Whether the page runs on iOS / iPadOS WebKit, where focusing a text field
 * whose computed font-size is below 16px zooms the whole visual viewport.
 * Pure and injectable so the decision table is unit-testable.
 * @param {{userAgent: string, maxTouchPoints: number}} nav
 * @param {((condition: string) => boolean)|null} supports CSS.supports or null
 * @returns {boolean}
 */
function detectIosWebKit(nav, supports) {
  if (supports !== null) {
    try {
      if (supports('(font: -apple-system-body) and (-webkit-touch-callout: none)')) return true;
    } catch (e) {
      // A UA that rejects the condition string falls through to the UA test.
    }
  }
  const ua = nav.userAgent;
  if (/iP(hone|ad|od)/.test(ua)) return true;
  return /Macintosh/.test(ua) && nav.maxTouchPoints > 1;
}

// ---------------------------------------------------------------------------
// frame.ts — the plugin-owned frame marker lookup
// ---------------------------------------------------------------------------

/** The AppFrame element: direct parent of the shell overlay layer. */
function findFrame() {
  const overlay = document.querySelector('[data-shell-overlay]');
  return overlay && overlay.parentElement ? overlay.parentElement : null;
}

// Memoized frame lookup (the one piece of module-level state this layer
// owns). The cached node stays valid while connected AND still marked.
let platformFrameCache = null;

/** Resolve the plugin-owned frame marker, falling back to the raw shell frame. */
function getFrame() {
  const cached = platformFrameCache;
  if (cached !== null && cached.isConnected && cached.getAttribute('data-mobile-nav') === 'frame') {
    return cached;
  }
  const marked = document.querySelector('[data-mobile-nav="frame"]');
  const found = marked !== null && marked !== undefined ? marked : findFrame();
  platformFrameCache = found;
  return found;
}

/**
 * The sidebar column, i.e. the frame's drawer element. Host >=0.2.2 renders a
 * native drawer mask before the sidebar in drawer mode, so the column is
 * matched by its `_sidebarCol` class suffix, never by `> :first-child`.
 */
function getDrawer() {
  const frame = getFrame();
  if (frame === null) return null;
  const column = frame.querySelector('[class*="_sidebarCol"]');
  return column instanceof HTMLElement ? column : null;
}

/**
 * Whether a dialog that the drawer itself does NOT contain owns the screen.
 * Host 0.2.2 renders the drawer itself as role=dialog + aria-modal=true
 * INSIDE the _sidebarCol column, so a bare [aria-modal] probe would yield to
 * the drawer itself. Every match is checked (the drawer's own dialog may be
 * first in document order while a sheet opened on top of it is missed).
 * A close stroke may exclude the exact Settings dialog it started above.
 */
function foreignModalOpen(coveredSettings = null) {
  const modals = document.querySelectorAll('[aria-modal="true"]');
  if (modals.length === 0) return false;
  const drawer = getDrawer();
  if (drawer === null) return true;
  for (const modal of modals) if (modal !== coveredSettings && !drawer.contains(modal)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// drawer-open.ts — the one "the drawer is about to open" entry every opener shares
// ---------------------------------------------------------------------------

/** Text-entry surfaces whose focus keeps a soft keyboard up. */
const DRAWER_OPEN_TEXT_ENTRY_SELECTOR =
  '[contenteditable]:not([contenteditable="false"]), textarea, ' +
  'input:not([type]), input[type="text"], input[type="search"], input[type="email"], ' +
  'input[type="url"], input[type="tel"], input[type="password"], input[type="number"]';

/** Keyboard at least this tall counts as up. */
const DRAWER_KEYBOARD_MIN_PX = 120;

/** Quiet time after the last viewport resize, once the keyboard reads down. */
const DRAWER_KEYBOARD_SETTLE_MS = 60;

/** Hard cap on the wait: an engine that never resizes must not hold the drawer back. */
const DRAWER_KEYBOARD_WAIT_CAP_MS = 450;

/**
 * The one piece of module state: the opening hook slot and the pending
 * deferred open. A const object (not two `let`s). NOTE: named
 * `drawerOpenState` (not upstream `state`) to avoid collisions when inlined.
 */
const drawerOpenState = {
  hook: null,
  cancelPending: null,
};

/**
 * Register the callback that runs right before an opening toggle.
 * @param {() => void} hook runs synchronously, before the host state flips
 * @returns {() => void} unregister (only clears the slot while it still holds this hook)
 */
function onDrawerOpening(hook) {
  drawerOpenState.hook = hook;
  return () => {
    if (drawerOpenState.hook === hook) drawerOpenState.hook = null;
  };
}

/** Run the registered opening hook (no-op when none is registered). */
function drawerOpening() {
  if (drawerOpenState.hook) drawerOpenState.hook();
}

/**
 * Whether the soft keyboard is up: the keyboard-less height kept in
 * --dsh-web-mobile-vh (falls back to innerHeight) vs the visual viewport.
 */
function softKeyboardUp() {
  const stable = Number.parseFloat(document.documentElement.style.getPropertyValue('--dsh-web-mobile-vh'));
  const base = Number.isFinite(stable) && stable > 0 ? stable : window.innerHeight;
  const visible = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  return base - visible > DRAWER_KEYBOARD_MIN_PX;
}

/**
 * Blur the focused text-entry element, if any.
 * @returns {boolean} true when focus was released AND the soft keyboard was up at that moment
 */
function releaseTextFocus() {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !active.matches(DRAWER_OPEN_TEXT_ENTRY_SELECTOR)) return false;
  const keyboardWasUp = softKeyboardUp();
  active.blur();
  return keyboardWasUp;
}

/**
 * Tap-opener entry: release text focus, then open — immediately when no
 * keyboard was up, otherwise once the keyboard has gone (settled) or after
 * the hard cap. A second call while an open is pending cancels it (the user
 * tapped the toggle again) and does nothing else.
 * @param {() => void} open fires the opening hook and flips the host state
 */
function openDrawerAfterKeyboard(open) {
  if (drawerOpenState.cancelPending !== null) {
    drawerOpenState.cancelPending();
    return;
  }
  if (!releaseTextFocus()) {
    open();
    return;
  }
  let quietTimer = 0;
  let capTimer = 0;
  const onResize = () => {
    window.clearTimeout(quietTimer);
    if (!softKeyboardUp()) quietTimer = window.setTimeout(finish, DRAWER_KEYBOARD_SETTLE_MS);
  };
  const cancel = () => {
    window.clearTimeout(quietTimer);
    window.clearTimeout(capTimer);
    if (window.visualViewport) window.visualViewport.removeEventListener('resize', onResize);
    window.removeEventListener('resize', onResize);
    drawerOpenState.cancelPending = null;
  };
  const finish = () => {
    cancel();
    open();
  };
  capTimer = window.setTimeout(finish, DRAWER_KEYBOARD_WAIT_CAP_MS);
  drawerOpenState.cancelPending = cancel;
  if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);
  window.addEventListener('resize', onResize);
}

/** Cancel any pending post-keyboard drawer open (timers and resize listeners). */
function cancelPendingDrawerOpen() {
  drawerOpenState.cancelPending?.();
}

// ---------------------------------------------------------------------------
// visible-band.ts
// ---------------------------------------------------------------------------

/** Dispatched on `document` right after viewport-meta publishes
 *  `--dsha-mobile-visible-vh` (after the keyboard settles, i.e. after the
 *  last resize event); effects re-measure on this instead of racing it. */
const VISIBLE_BAND_EVENT = 'dsh-mobile-visible-band';

/**
 * Single-rAF Read->Write viewport coordinator (per apply() instance, zero
 * module-level state). All viewport-driven effects register `{ events, read,
 * write }` here so resize/visualViewport storms coalesce into ONE frame where
 * every geometry read runs strictly before every DOM/style write — preventing
 * forced synchronous layouts (read-after-write thrashing) during IME animations.
 */
function createViewportCoordinator() {
  const participants = new Set();
  const dirty = new Set();
  let frame = 0;
  let listening = false;

  const readSnapshot = () => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const innerHeight = typeof window !== 'undefined' ? window.innerHeight : 0;
    const innerWidth = typeof window !== 'undefined' ? window.innerWidth : 0;
    const scrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    return {
      innerHeight,
      innerWidth,
      scrollY,
      vv,
      vvHeight: vv ? vv.height : innerHeight,
      vvOffsetTop: vv ? vv.offsetTop : 0,
      vvScale: vv ? vv.scale : 1,
    };
  };

  const flush = () => {
    frame = 0;
    if (dirty.size === 0) return;
    const batch = [...dirty];
    dirty.clear();
    const snapshot = readSnapshot();
    // Phase 1: READ — no DOM or style writes.
    const results = [];
    for (const p of batch) {
      if (!participants.has(p)) continue;
      let data;
      try {
        data = typeof p.read === 'function' ? p.read(snapshot) : undefined;
      } catch {
        continue;
      }
      if (typeof p.write === 'function') results.push([p, data]);
    }
    // Phase 2: WRITE — no layout reads.
    for (let i = 0; i < results.length; i++) {
      const [p, data] = results[i];
      if (!participants.has(p)) continue;
      try {
        p.write(data, snapshot);
      } catch {
        /* best-effort write */
      }
    }
  };

  const scheduleFrame = () => {
    if (frame !== 0 || dirty.size === 0) return;
    if (typeof requestAnimationFrame !== 'function') {
      flush();
      return;
    }
    frame = requestAnimationFrame(flush);
  };

  const scheduleEvent = (eventType) => {
    let any = false;
    for (const p of participants) {
      if (!p.events || p.events.includes(eventType)) {
        dirty.add(p);
        any = true;
      }
    }
    if (any) scheduleFrame();
  };

  const onWindowResize = () => scheduleEvent('resize');
  const onOrientation = () => scheduleEvent('orientationchange');
  const onVvResize = () => scheduleEvent('vv-resize');
  const onVvScroll = () => scheduleEvent('vv-scroll');

  const attachListeners = () => {
    if (listening || typeof window === 'undefined') return;
    listening = true;
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('orientationchange', onOrientation);
    if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
      window.visualViewport.addEventListener('resize', onVvResize);
      window.visualViewport.addEventListener('scroll', onVvScroll);
    }
  };

  const detachListeners = () => {
    if (!listening || typeof window === 'undefined') return;
    listening = false;
    window.removeEventListener('resize', onWindowResize);
    window.removeEventListener('orientationchange', onOrientation);
    if (window.visualViewport && typeof window.visualViewport.removeEventListener === 'function') {
      window.visualViewport.removeEventListener('resize', onVvResize);
      window.visualViewport.removeEventListener('scroll', onVvScroll);
    }
  };

  return {
    register(participant) {
      participants.add(participant);
      attachListeners();
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        participants.delete(participant);
        dirty.delete(participant);
        if (participants.size === 0) {
          detachListeners();
          if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(frame);
            frame = 0;
          }
        }
      };
    },
    schedule(participant) {
      if (!participants.has(participant)) return;
      dirty.add(participant);
      scheduleFrame();
    },
    flush,
    dispose() {
      participants.clear();
      dirty.clear();
      detachListeners();
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// composer-anchor.ts — which element inside the composer is the "ring" readout
// ---------------------------------------------------------------------------

const COMPOSER_ANCHOR_COMPOSER_OR_CONTROL =
  '[data-composer-card], [data-composer-input], [contenteditable], input, textarea, button';

/**
 * True when `element` is, or contains, the composer or a control. A ring is
 * a small readout, so anything that is or contains the composer (the card,
 * the editing surface, or any control) is disqualified by construction
 * rather than by a size threshold.
 */
function carriesComposer(element) {
  const matcher = element.matches;
  if (typeof matcher === 'function' && matcher.call(element, COMPOSER_ANCHOR_COMPOSER_OR_CONTROL)) return true;
  const query = element.querySelector;
  return typeof query === 'function' && query.call(element, COMPOSER_ANCHOR_COMPOSER_OR_CONTROL) !== null;
}

/**
 * True when the element actually draws a progress ring: the host ContextMeter
 * is a 14x14 <svg> whose second <circle> sets stroke-dasharray to the used
 * fraction. That property survives copy/locale changes. Test doubles that
 * lack querySelectorAll/getComputedStyle fall back to the old text test.
 * (Private upstream `hasProgressRing`, prefixed to avoid collisions.)
 */
function composerAnchorHasProgressRing(element) {
  const query = element.querySelectorAll;
  if (typeof query !== 'function' || typeof getComputedStyle !== 'function') {
    return /\d\s*%/.test(element.textContent || '');
  }
  const circles = query.call(element, 'svg circle');
  for (const circle of circles) {
    const dash = getComputedStyle(circle).strokeDasharray;
    if (dash !== '' && dash !== 'none' && !/^(0px?)(\s+0px?)*$/.test(dash)) return true;
  }
  return false;
}

/** First sibling of the stats line that is not the stats line, not composer, and draws a ring. */
function isRingCandidate(child, stats) {
  if (child.contains(stats)) return false;
  if (carriesComposer(child)) return false;
  return composerAnchorHasProgressRing(child);
}

/**
 * Locate the ring by HIERARCHY first, geometry only as a tie-break.
 * The host mounts the stats pills and the ContextMeter ring as siblings in
 * `<div data-composer-dock>`, so the ring is simply the dock's other child.
 * The composer-stack walk stays as a fallback for hosts that render the stats
 * row outside the dock.
 * @returns {{dock: Element, ring: Element}|null}
 */
function locateRing(stats) {
  const dock = stats.closest('[data-composer-dock]');
  if (dock !== null) {
    const siblings = Array.from(dock.children).filter((child) =>
      !child.contains(stats) && !carriesComposer(child) && !child.hasAttribute('data-mobile-nav'),
    );
    const ring = siblings.find(composerAnchorHasProgressRing) || (siblings.length === 1 ? siblings[0] : undefined);
    if (ring !== undefined) return { dock: dock, ring: ring };
  }
  const stack = stats.closest('[class*="_composerStack"]');
  for (let node = stats.parentElement; node !== null; node = node.parentElement) {
    const ring = Array.from(node.children).find((child) => isRingCandidate(child, stats));
    if (ring !== undefined) return { dock: node, ring: ring };
    if (node === stack) break;
  }
  return null;
}
