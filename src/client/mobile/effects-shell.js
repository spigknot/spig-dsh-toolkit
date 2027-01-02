// effects-shell.js — plain-JS port of the `Mobile` component shell effects.
// Upstream: dsh-web-mobile/src/client/effects/ (phone-chrome.ts,
// viewport-meta.ts, header-metrics.ts, reconciler-adapter.ts, drawer-layer.ts,
// drawer-close.ts, drawer-session-log.ts, panel-exit.ts, selection-chrome.ts,
// document-scroll-lock.ts) plus src/client/debug.ts (no effects/debug.ts
// exists upstream). This file is inlined inside the scoped-factory IIFE of
// lib/client.js AFTER locales.js, platform.js and core.js: NO ESM
// import/export. Top-level const/function declarations only.
//
// Scope already provided by earlier files (do NOT redeclare):
//   locales.js:  MOBILE_NS, MOBILE_EN_LOCALE, makeEnglishTranslator
//   platform.js: MOBILE_QUERY, DESKTOP_QUERY, TOUCH_QUERY,
//     TABLET_TOUCH_QUERY, installMobileEffect, detectIosWebKit, findFrame,
//     getFrame, getDrawer, foreignModalOpen, onDrawerOpening, drawerOpening,
//     softKeyboardUp, releaseTextFocus, openDrawerAfterKeyboard,
//     VISIBLE_BAND_EVENT
//   core.js:     createRafScheduler, TREE_MUTATION_SCOPE,
//     TEXT_MUTATION_SCOPE, mutationDirtyKey, createReconcilerCore,
//     MIN_SCALE, MAX_SCALE, DOUBLE_TAP_SCALE, clampScale, identityZoom,
//     zoomAround, clampTranslation, pinchFactor, doubleTapTarget,
//     panelSelectorOf, currentSessionIdOf
//
// Refactors vs upstream (behaviour preserved, structure adapted):
// - reconciler-adapter is a FACTORY: createMobileReconciler(ctx?) returns a
//   fresh isolated instance { registerReconcilerTask, flushReconcilerNow,
//   deactivateReconciler } (plus register/addReconcilerTask/flush/activate/
//   deactivate/dispose/note/core aliases). ZERO module-level singleton state:
//   each apply(ctx) creates its own instance and passes it to every effect
//   that needs it, e.g. installHeaderMetrics(ctx, reconciler).
// - Every install* returns a clean disposer that removes all listeners,
//   observers, classes, attributes and inline styles it added, so repeated
//   ON <-> OFF hot-toggle is safe. Breakpoint gating mirrors
//   installMobileEffect (MOBILE_QUERY unless noted) without registering
//   hidden ctx effects; callers may wrap in ctx.effect(() => installX(ctx)).
// - drawer-session-log is 100% English (MOBILE_EN_LOCALE via
//   makeEnglishTranslator, or ctx.locale.bind(MOBILE_NS) when the host
//   provides it) with NO live locale subscription; the session-log service
//   is optional and resolved via ctx.get('sessionLogDownload') first.
// - panel-exit leaving flag is per-instance state (createPanelExitState),
//   not a module variable; header-metrics observer state lives in its task
//   closure; drawer-layer fade hook lives on its task (task.fadeDimOut).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Shared shell helpers
// ---------------------------------------------------------------------------

/** Inline English fallback for the few shell keys (used only when neither a
 *  host-bound translator nor locales.js is available). */
const SHELL_EN_FALLBACK = {
  open: 'Open menu',
  back: 'Back',
  backToConversation: 'Back to conversation',
  downloadMenu: 'Downloads',
  sessionLog: 'Export session log',
  downloads: 'Download records',
};

/**
 * Pick a translator: explicit t, else ctx.locale.bind(MOBILE_NS) when the
 * host ctx offers it, else an English translator over MOBILE_EN_LOCALE,
 * else the inline English fallback above.
 * @param {object} [ctx] client context (may be null)
 * @param {Function} [t] explicit translator (key, params?) => string
 * @returns {Function} translator (key, params?) => string
 */
function shellTranslator(ctx, t) {
  if (typeof t === 'function') return t;
  if (ctx && ctx.locale && typeof ctx.locale.bind === 'function' &&
      typeof MOBILE_NS !== 'undefined') {
    try {
      const bound = ctx.locale.bind(MOBILE_NS);
      if (typeof bound === 'function') return bound;
    } catch (e) {
      // fall through to the English dictionary
    }
  }
  if (typeof MOBILE_EN_LOCALE !== 'undefined' && MOBILE_EN_LOCALE &&
      typeof makeEnglishTranslator === 'function') {
    try {
      const made = makeEnglishTranslator(MOBILE_EN_LOCALE);
      if (typeof made === 'function') return made;
    } catch (e) {
      // fall through to the inline fallback
    }
  }
  return function (key, params) {
    let text = Object.prototype.hasOwnProperty.call(SHELL_EN_FALLBACK, key)
      ? SHELL_EN_FALLBACK[key]
      : String(key);
    if (params) {
      for (const name of Object.keys(params)) {
        text = text.split('{' + name + '}').join(String(params[name]));
      }
    }
    return text;
  };
}

/** The host layout face: ctx.layout, else ctx.get('layout'), else null. */
function shellLayoutOf(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  if (ctx.layout && typeof ctx.layout === 'object') return ctx.layout;
  if (typeof ctx.get === 'function') {
    try {
      const layout = ctx.get('layout');
      if (layout && typeof layout === 'object') return layout;
    } catch (e) {
      // absent service: inert
    }
  }
  return null;
}

/** Toggle the sidebar through whatever layout face the ctx exposes. */
function shellToggleSidebar(ctx) {
  const layout = shellLayoutOf(ctx);
  if (layout && typeof layout.toggleSidebar === 'function') {
    layout.toggleSidebar();
  }
}

/**
 * Breakpoint gate returning a real disposer (the disposer-returning twin of
 * platform.js installMobileEffect, which registers through ctx.effect and
 * therefore cannot hand its cleanup back). `start` runs while the query
 * matches and returns its own cleanup; flips and dispose run cleanup first.
 * @param {Function} start () => (void|Function)
 * @param {string} [query] media query, defaults to MOBILE_QUERY
 * @returns {Function} disposer
 */
function shellGateMobileEffect(start, query) {
  const q = query || (typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : '(max-width: 1023px) and (pointer: coarse)');
  let cleanup = null;
  let mq = null;
  let disposed = false;
  const arm = () => {
    if (cleanup !== null) {
      const run = cleanup;
      cleanup = null;
      try { run(); } catch (e) { /* a throwing cleanup must not strand the flip */ }
    }
    if (disposed) return;
    if (mq !== null && !mq.matches) return;
    const next = start();
    cleanup = typeof next === 'function' ? next : null;
  };
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mq = window.matchMedia(q);
    arm();
    mq.addEventListener('change', arm);
  } else {
    arm();
  }
  return () => {
    if (disposed) return;
    disposed = true;
    if (mq !== null) mq.removeEventListener('change', arm);
    if (cleanup !== null) {
      const run = cleanup;
      cleanup = null;
      try { run(); } catch (e) { /* best-effort teardown */ }
    }
  };
}

/**
 * Register `task` on a reconciler instance, accepting the primary
 * registerReconcilerTask face or the register/addReconcilerTask aliases.
 * @returns {Function} disposer removing the task
 */
function shellRegisterTask(reconciler, task) {
  if (reconciler && typeof reconciler.registerReconcilerTask === 'function') {
    return reconciler.registerReconcilerTask(task);
  }
  if (reconciler && typeof reconciler.register === 'function') {
    return reconciler.register(task);
  }
  if (reconciler && typeof reconciler.addReconcilerTask === 'function') {
    return reconciler.addReconcilerTask(task);
  }
  return function () {};
}

/**
 * Resolve a usable reconciler: the given instance when it can register
 * tasks, else a fresh factory instance (owned by the caller, who must
 * dispose it through the returned install disposer).
 * @returns {{reconciler: object, owned: boolean}}
 */
function shellReconcilerOrCreate(reconciler, ctx) {
  if (reconciler && (typeof reconciler.registerReconcilerTask === 'function' ||
      typeof reconciler.register === 'function' ||
      typeof reconciler.addReconcilerTask === 'function')) {
    return { reconciler: reconciler, owned: false };
  }
  return { reconciler: createMobileReconciler(ctx || null), owned: true };
}

// ---------------------------------------------------------------------------
// viewport-meta.ts — viewport meta ownership, iOS marker, stable height.
// Mandatory arming order (owned exclusively by installViewportMeta):
//   viewport meta -> iOS marker -> stable viewport height
// (the stable height reads window.innerHeight, so the meta that can change
// the viewport must be claimed first). Teardown order is the fixed original:
//   stable height -> viewport meta -> iOS marker.
// ---------------------------------------------------------------------------

/** Marker the iOS-only zoom-guard CSS is scoped to (html element). */
const VIEWPORT_IOS_MARKER = 'data-mobile-nav-ios';

/**
 * Viewport content the plugin owns while the mobile branch is armed.
 * Deliberately zoom-free and free of interactive-widget hints: the iOS
 * focus-zoom fix is the >=16px field floor (data-mobile-nav-ios), and the
 * keyboard model is the visualViewport band, not a layout resize.
 */
const VIEWPORT_META_CONTENT = 'width=device-width, initial-scale=1, viewport-fit=cover';

/** CSS custom property carrying the keyboard-less viewport height (px). */
const STABLE_VIEWPORT_VAR = '--dsh-web-mobile-vh';

/** Visible-band height consumed directly by the frame and the question card.
 *  Registered non-inherited in MOBILE_STYLE_PROPERTIES, so writers must target
 *  those DOM consumers rather than relying on inheritance from <html>. */
const VISIBLE_BAND_VAR = '--dsha-mobile-visible-vh';

/** Copy the root-published band to the frame's own inline style. The frame is
 *  a direct consumer once the property is registered non-inherited, so a
 *  replacement frame cannot rely on inheritance from <html>. */
function syncVisibleBandFrame(frame) {
  if (frame === null || frame === undefined || !frame.style) return;
  const value = document.documentElement.style.getPropertyValue(VISIBLE_BAND_VAR);
  if (value === '') {
    if (frame.style.getPropertyValue(VISIBLE_BAND_VAR) !== '') {
      frame.style.removeProperty(VISIBLE_BAND_VAR);
    }
    return;
  }
  if (frame.style.getPropertyValue(VISIBLE_BAND_VAR) !== value) {
    frame.style.setProperty(VISIBLE_BAND_VAR, value);
  }
}

/** The current viewport meta element, or null. */
function viewportMetaFind() {
  return document.querySelector('meta[name="viewport"]');
}

/** Viewport meta ownership: re-assert our content on every host rewrite,
 *  node replacement, or late injection while armed. Returns a disposer
 *  that hands the meta back to the host's own content. */
function preserveViewportMeta() {
  let originalViewport = null;
  let observedMeta = null;
  const assertViewport = () => {
    if (observedMeta === null || observedMeta.content === VIEWPORT_META_CONTENT) return;
    originalViewport = observedMeta.content;
    observedMeta.content = VIEWPORT_META_CONTENT;
  };
  const metaObserver = new MutationObserver(assertViewport);
  const releaseMeta = () => {
    metaObserver.disconnect();
    // Restore only the node we changed, never its replacement.
    if (observedMeta !== null && originalViewport !== null && observedMeta.content === VIEWPORT_META_CONTENT) {
      observedMeta.content = originalViewport;
    }
    observedMeta = null;
    originalViewport = null;
  };
  const attachMetaObserver = () => {
    const viewport = viewportMetaFind();
    if (viewport === observedMeta) return;
    releaseMeta();
    observedMeta = viewport;
    if (viewport !== null) {
      metaObserver.observe(viewport, { attributes: true, attributeFilter: ['content'] });
    }
  };
  const headObserver = new MutationObserver(() => {
    attachMetaObserver();
    assertViewport();
  });
  headObserver.observe(document.head, { childList: true });
  attachMetaObserver();
  assertViewport();
  return () => {
    headObserver.disconnect();
    releaseMeta();
  };
}

/** The keyboard-less viewport height (STABLE_VIEWPORT_VAR): publishes the
 *  stable height immediately, and the visible band height only once it
 *  stops moving (plus the first step-change), dispatching
 *  VISIBLE_BAND_EVENT on publish. Returns a disposer removing every
 *  listener, pending frame and custom property. */
function syncStableViewportHeight(coordinator) {
  const root = document.documentElement;
  let stableVh = 0;
  let stableWidth = 0;
  let stableValue = '';
  let pendingVisible = '';
  let pendingVisibleFrames = 0;
  let pendingVisibleFrame = 0;
  let publishedFrame = null;
  const findCurrentFrame = () =>
    typeof getFrame === 'function'
      ? getFrame()
      : document.querySelector('[data-mobile-nav="frame"]');
  const readStep = (snap) => {
    const height = snap ? snap.innerHeight : window.innerHeight;
    const width = snap ? snap.innerWidth : window.innerWidth;
    const vvHeight = snap ? snap.vvHeight : (window.visualViewport ? window.visualViewport.height : height);
    const vvOffsetTop = snap ? snap.vvOffsetTop : (window.visualViewport ? window.visualViewport.offsetTop : 0);
    const available = Math.max(1, Math.min(height, vvHeight));
    const visibleValue = available + 'px';
    const topValue = vvOffsetTop + 'px';
    const atRest = pendingVisibleFrames >= 2;
    pendingVisibleFrames = visibleValue === pendingVisible ? pendingVisibleFrames + 1 : 0;
    pendingVisible = visibleValue;
    const frame = findCurrentFrame();
    const staleFrame = frame !== publishedFrame ? publishedFrame : null;
    const shouldPublish = (atRest || pendingVisibleFrames >= 2) &&
      (root.style.getPropertyValue(VISIBLE_BAND_VAR) !== visibleValue ||
       (frame !== null && frame.style.getPropertyValue(VISIBLE_BAND_VAR) !== visibleValue));
    const shouldUpdateTop = root.style.getPropertyValue('--dsha-mobile-viewport-top') !== topValue;
    let nextStable = null;
    if (stableVh === 0 || height > stableVh || width !== stableWidth) {
      stableVh = height;
      stableWidth = width;
      const next = height + 'px';
      if (next !== stableValue) {
        stableValue = next;
        nextStable = next;
      }
    }
    return {
      frame,
      staleFrame,
      visibleValue,
      shouldPublish,
      topValue,
      shouldUpdateTop,
      nextStable,
      needsSettle: pendingVisibleFrames < 2,
    };
  };
  let participant = null;
  const scheduleNext = () => {
    if (coordinator && participant) {
      coordinator.schedule(participant);
      return;
    }
    if (pendingVisibleFrame === 0) {
      pendingVisibleFrame = requestAnimationFrame(() => {
        pendingVisibleFrame = 0;
        writeStep(readStep(null));
      });
    }
  };
  const writeStep = (plan) => {
    if (!plan) return;
    if (plan.staleFrame !== null) {
      plan.staleFrame.style.removeProperty(VISIBLE_BAND_VAR);
    }
    publishedFrame = plan.frame;
    if (plan.shouldPublish) {
      root.style.setProperty(VISIBLE_BAND_VAR, plan.visibleValue);
      if (plan.frame !== null) plan.frame.style.setProperty(VISIBLE_BAND_VAR, plan.visibleValue);
      document.dispatchEvent(new CustomEvent(VISIBLE_BAND_EVENT));
    }
    if (plan.shouldUpdateTop) {
      root.style.setProperty('--dsha-mobile-viewport-top', plan.topValue);
    }
    if (plan.nextStable !== null) {
      root.style.setProperty(STABLE_VIEWPORT_VAR, plan.nextStable);
    }
    if (plan.needsSettle) {
      scheduleNext();
    }
  };
  let stopCoordinator = null;
  if (coordinator && typeof coordinator.register === 'function') {
    participant = {
      events: ['resize', 'vv-resize', 'vv-scroll'],
      read: readStep,
      write: writeStep,
    };
    stopCoordinator = coordinator.register(participant);
    writeStep(readStep(null));
  } else {
    const onViewportEvent = () => { scheduleNext(); };
    writeStep(readStep(null));
    window.addEventListener('resize', onViewportEvent);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', onViewportEvent);
      window.visualViewport.addEventListener('scroll', onViewportEvent);
    }
    stopCoordinator = () => {
      window.removeEventListener('resize', onViewportEvent);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', onViewportEvent);
        window.visualViewport.removeEventListener('scroll', onViewportEvent);
      }
    };
  }
  return () => {
    if (stopCoordinator) stopCoordinator();
    stopCoordinator = null;
    participant = null;
    if (pendingVisibleFrame !== 0) cancelAnimationFrame(pendingVisibleFrame);
    pendingVisibleFrame = 0;
    const current = findCurrentFrame();
    if (current !== null && current !== publishedFrame) {
      current.style.removeProperty(VISIBLE_BAND_VAR);
    }
    root.style.removeProperty(VISIBLE_BAND_VAR);
    if (publishedFrame !== null) publishedFrame.style.removeProperty(VISIBLE_BAND_VAR);
    publishedFrame = null;
    root.style.removeProperty('--dsha-mobile-viewport-top');
    stableValue = '';
    root.style.removeProperty(STABLE_VIEWPORT_VAR);
  };
}

/** iOS-only: mark documentElement so text fields stay >=16px (no focus
 *  zoom). Returns a disposer, or undefined when not iOS. */
function applyIosMarker(isIosWebKit) {
  if (!isIosWebKit) return undefined;
  const root = document.documentElement;
  root.setAttribute(VIEWPORT_IOS_MARKER, '');
  return () => {
    root.removeAttribute(VIEWPORT_IOS_MARKER);
  };
}

/**
 * Arm the three viewport pieces in the mandatory order (meta -> iOS marker
 * -> stable height), mobile-gated. Also usable standalone; installPhoneChrome
 * interleaves the theme-color cleanup in the original fixed teardown order.
 * @param {object} [ctx] client context (only for completeness; gating is by media query)
 * @returns {Function} disposer
 */
function installViewportMeta(ctx, coordinator) {
  return shellGateMobileEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const cssSupports =
      typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
        ? (condition) => CSS.supports(condition)
        : null;
    const stopViewportMeta = preserveViewportMeta();
    const stopIosMarker = applyIosMarker(detectIosWebKit(navigator, cssSupports));
    const stopStableViewport = syncStableViewportHeight(coordinator);
    return () => {
      stopStableViewport();
      stopViewportMeta();
      if (stopIosMarker) stopIosMarker();
    };
  }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
}

// ---------------------------------------------------------------------------
// header-metrics.ts — phone conversation header height -> CSS variable.
// Observer state lives in the task closure (one task = one lifecycle).
// ---------------------------------------------------------------------------

const HEADER_METRICS_VAR = '--mobile-nav-header-h';
const HEADER_METRICS_SELECTOR = '[data-mobile-nav="frame"] [data-phase] header:has([class*="_headerLeading"])';

/** Reconciler task face for the header-height variable. ensure() takes the
 *  structure path (layout work only when the header node was swapped);
 *  geometry comes from the ResizeObserver. dispose() disconnects the
 *  observer and removes the CSS variable. */
function createHeaderMetricsTask() {
  let observedHeader = null;
  let headerObserver = null;
  const publish = (next) => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (root.style.getPropertyValue(HEADER_METRICS_VAR) !== next) {
      root.style.setProperty(HEADER_METRICS_VAR, next);
    }
  };
  const measureHeaderHeight = () => {
    const frame = getFrame();
    const header = observedHeader;
    if (header === null || frame === null || !(header instanceof HTMLElement)) return '0px';
    return Math.round(Math.max(0, header.getBoundingClientRect().bottom - frame.getBoundingClientRect().top)) + 'px';
  };
  const publishGeometry = () => {
    publish(measureHeaderHeight());
  };
  const publishStructure = () => {
    const header = observedHeader;
    publish(header instanceof HTMLElement && header.offsetHeight === 0 ? '0px' : measureHeaderHeight());
  };
  const syncHeaderHeight = () => {
    if (typeof document === 'undefined') return;
    let header = null;
    try {
      header = document.querySelector(HEADER_METRICS_SELECTOR);
    } catch {
      for (const candidate of document.querySelectorAll('[data-mobile-nav="frame"] [data-phase] header')) {
        if (candidate.querySelector?.('[class*="_headerLeading"]') !== null) {
          header = candidate;
          break;
        }
      }
    }
    if (header === observedHeader) {
      if (header !== null && typeof ResizeObserver === 'undefined') publishGeometry();
      return;
    }
    if (headerObserver !== null) headerObserver.disconnect();
    observedHeader = header;
    if (header !== null && typeof ResizeObserver !== 'undefined') {
      if (headerObserver === null) {
        headerObserver = new ResizeObserver(() => { publishGeometry(); });
      }
      headerObserver.observe(header);
    }
    publishStructure();
  };
  return {
    name: 'header-metrics',
    scopes: ['*'],
    ensure: () => {
      syncHeaderHeight();
    },
    dispose: () => {
      if (headerObserver !== null) {
        headerObserver.disconnect();
        headerObserver = null;
      }
      observedHeader = null;
      if (typeof document !== 'undefined') {
        document.documentElement.style.removeProperty(HEADER_METRICS_VAR);
      }
    },
  };
}

/** Register the header-metrics task on `reconciler` (a fresh factory
 *  instance is created and owned when omitted). @returns {Function} disposer */
function installHeaderMetrics(ctx, reconciler) {
  const resolved = shellReconcilerOrCreate(reconciler, ctx);
  const remove = shellRegisterTask(resolved.reconciler, createHeaderMetricsTask());
  return () => {
    remove();
    if (resolved.owned) resolved.reconciler.deactivateReconciler();
  };
}

// ---------------------------------------------------------------------------
// reconciler-adapter.ts — FACTORY. One full-tree MutationObserver feeding a
// DOM-free reconciler core; every instance is isolated (no module state).
// ---------------------------------------------------------------------------

/**
 * Create one mobile reconciler instance.
 * @param {object} [ctx] when given, the observer is mobile-gated
 *   (MOBILE_QUERY) and torn down by deactivateReconciler(); when omitted
 *   the observer activates immediately (still torn down by
 *   deactivateReconciler()).
 * @returns {object} instance with registerReconcilerTask(task)->disposer,
 *   flushReconcilerNow(forceAll?), deactivateReconciler(), plus aliases
 *   register/addReconcilerTask/flush/activate/deactivate/dispose/note and
 *   the underlying `core`. A settable `fadeDimOut` slot lets the drawer
 *   layer publish its fade hook on this instance for other effects.
 */
function createMobileReconciler(ctx) {
  const core = createReconcilerCore({
    requestFrame: (flush) => {
      let id = 0;
      const run = () => {
        id = 0;
        flush();
      };
      id = requestAnimationFrame(run);
      return () => {
        if (id !== 0) cancelAnimationFrame(id);
      };
    },
  });
  const knownTasks = new Set();
  let observer = null;
  let active = false;
  let gateDispose = null;

  const registerReconcilerTask = (task) => {
    knownTasks.add(task);
    const remove = core.register(task);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      knownTasks.delete(task);
      remove();
    };
  };

  const flushReconcilerNow = (forceAll) => {
    if (forceAll) {
      const keys = new Set([TREE_MUTATION_SCOPE]);
      for (const task of knownTasks) {
        if (task && Array.isArray(task.scopes)) {
          for (const key of task.scopes) keys.add(key);
        }
      }
      core.note(keys);
    }
    core.flush();
  };

  const startObserver = () => {
    if (active || typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver((records) => {
      const keys = new Set();
      const inChatFlow = new Map();
      for (const record of records) {
        // Only aionui explorer/preview columns subscribe to inline `style`
        // mutations (preview-close-sync, sheet-rise-replay). Filtering out
        // every other element's style writes (e.g. <html>/frame CSS vars,
        // stats overlays, host animations) prevents self-reentrancy storms.
        if (record.type === 'attributes' && record.attributeName === 'style') {
          const el = record.target;
          if (!(el instanceof Element) ||
              (!el.hasAttribute('data-aionui-preview-col') && !el.hasAttribute('data-aionui-explorer-col'))) {
            continue;
          }
          keys.add('style');
          continue;
        }
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        if (target === null || target === undefined) continue;
        let inside = inChatFlow.get(target);
        if (inside === undefined) {
          inside = target.closest('[data-chat-flow]') !== null;
          inChatFlow.set(target, inside);
        }
        if (inside) continue;
        keys.add(mutationDirtyKey(record));
      }
      if (keys.size > 0) core.note(keys);
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: [
        'style',
        'class',
        'data-phase',
        'data-sidebar-collapsed',
        'data-aionui-explorer-open',
        'data-aionui-preview-open',
        'data-mobile-preview-full',
      ],
    });
    core.activate();
    active = true;
  };

  const stopObserver = () => {
    if (observer !== null) {
      observer.disconnect();
      observer = null;
    }
    if (active) {
      core.deactivate();
      active = false;
    }
  };

  const deactivateReconciler = () => {
    if (gateDispose !== null) {
      const stop = gateDispose;
      gateDispose = null;
      stop();
      return;
    }
    stopObserver();
  };

  const instance = {
    core: core,
    registerReconcilerTask: registerReconcilerTask,
    flushReconcilerNow: flushReconcilerNow,
    deactivateReconciler: deactivateReconciler,
    // Aliases so install*(ctx, reconciler) wrappers in sibling files can use
    // whichever face they were written against.
    register: registerReconcilerTask,
    addReconcilerTask: registerReconcilerTask,
    flush: flushReconcilerNow,
    activate: () => {
      if (gateDispose === null && !active) startObserver();
      else if (!active) core.activate();
    },
    deactivate: deactivateReconciler,
    dispose: deactivateReconciler,
    note: (keys) => { core.note(keys); },
    /** Slot for the drawer layer's dim fade hook (wired by the installer). */
    fadeDimOut: null,
  };

  if (ctx) {
    gateDispose = shellGateMobileEffect(() => {
      startObserver();
      return () => { stopObserver(); };
    }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
  } else {
    startObserver();
  }
  return instance;
}

/**
 * Create (or adopt) a reconciler and return a disposer for the observer
 * lifecycle. With an explicit instance the disposer only tears down a
 * factory-owned gate; without one it deactivates the fresh instance.
 * @returns {Function} disposer with `.reconciler` attached
 */
function installMobileReconciler(ctx, reconciler) {
  const resolved = shellReconcilerOrCreate(reconciler, ctx);
  const dispose = () => {
    if (resolved.owned) resolved.reconciler.deactivateReconciler();
  };
  dispose.reconciler = resolved.reconciler;
  return dispose;
}

/**
 * Register the shell-owned reconciler tasks (drawer layer, panel back-exit,
 * drawer session log). Composer/gesture tasks are registered by their own
 * files' install*(ctx, reconciler) wrappers against the same instance.
 * @param {object} ctx client context
 * @param {object} reconciler instance from createMobileReconciler()
 * @param {object} panelExit PanelExit from createPanelExit()
 * @param {object} [deps] optional { toggleDrawer(ctx-deps), guard, closeDrawerAnimated }
 * @returns {Function} disposer with `.drawerLayerTask` attached
 */
function registerMobileReconcileTasks(ctx, reconciler, panelExit, deps) {
  const resolved = shellReconcilerOrCreate(reconciler, ctx);
  const rec = resolved.reconciler;
  const t = shellTranslator(ctx);
  const drawerDeps = deps || {};
  const drawerLayerTask = createDrawerLayerTask(
    t,
    () => toggleDrawer(ctx, drawerDeps),
    panelExit || null,
  );
  if (typeof rec.fadeDimOut !== 'undefined') rec.fadeDimOut = drawerLayerTask.fadeDimOut;
  const removeTasks = [
    shellRegisterTask(rec, drawerLayerTask),
    panelExit ? shellRegisterTask(rec, panelExit.task) : function () {},
    shellRegisterTask(rec, createDrawerSessionLogTask(ctx)),
  ];
  const dispose = () => {
    for (const remove of removeTasks) remove();
    if (resolved.owned) rec.deactivateReconciler();
  };
  dispose.drawerLayerTask = drawerLayerTask;
  dispose.reconciler = rec;
  return dispose;
}

// ---------------------------------------------------------------------------
// phone-chrome.ts — dismiss shadow, frame marker controller, startup
// sidebar collapse, status-bar theme-color + viewport ownership.
// ---------------------------------------------------------------------------

const PHONE_CHROME_HOST_TOGGLE_SELECTOR = '[data-dsh-responsive-part="sidebar-toggle"]:not([data-mobile-nav])';
const PHONE_CHROME_DISMISS_SHADOW_SELECTOR = '[data-mobile-nav="dismiss-shadow"]';

/** Plant an inert sidebar-toggle stamp earlier in tree order so a
 *  third-party shim's dismiss clicks become no-ops (ownership stays here).
 *  No-op once in place (the reconciler observes the whole tree). */
function ensurePhoneChromeDismissShadow() {
  if (typeof document === 'undefined') return;
  const shadow = document.querySelector(PHONE_CHROME_DISMISS_SHADOW_SELECTOR);
  const real = document.querySelector(PHONE_CHROME_HOST_TOGGLE_SELECTOR);
  const pane = real && real.closest ? real.closest('[data-pane="sidebar"]') : null;
  if (real === null || pane === null) {
    if (shadow) shadow.remove();
    return;
  }
  if (shadow !== null && shadow.parentElement === pane && pane.firstElementChild === shadow) return;
  const element = shadow || document.createElement('span');
  if (shadow === null) {
    element.setAttribute('data-mobile-nav', 'dismiss-shadow');
    element.setAttribute('data-dsh-responsive-part', 'sidebar-toggle');
    element.setAttribute('aria-hidden', 'true');
    element.style.setProperty('display', 'none', 'important');
  }
  pane.insertBefore(element, pane.firstElementChild);
}

/**
 * Frame marker controller: owns data-mobile-nav="frame" plus the header
 * metrics task. Registers on the given reconciler (fresh owned instance
 * when omitted). @returns {Function} disposer removing both tasks and
 * every marker they planted.
 */
function installPhoneFrameController(reconciler, ctx) {
  const resolved = shellReconcilerOrCreate(reconciler, ctx || null);
  const rec = resolved.reconciler;
  let frame = null;
  const removeTask = shellRegisterTask(rec, {
    name: 'frame-marker',
    scopes: ['*'],
    ensure: () => {
      const previous = frame;
      frame = findFrame();
      if (previous !== null && previous !== frame) {
        previous.style.removeProperty(VISIBLE_BAND_VAR);
      }
      if (frame !== null && !frame.hasAttribute('data-mobile-nav')) {
        frame.setAttribute('data-mobile-nav', 'frame');
      }
      syncVisibleBandFrame(frame);
      ensurePhoneChromeDismissShadow();
    },
    dispose: () => {
      if (frame !== null) {
        frame.removeAttribute('data-mobile-nav');
        frame.removeAttribute('data-mobile-preview-full');
        frame.removeAttribute('data-aionui-explorer-open');
        frame.removeAttribute('data-aionui-preview-open');
        frame.style.removeProperty(VISIBLE_BAND_VAR);
      }
      if (typeof document !== 'undefined') {
        const shadow = document.querySelector(PHONE_CHROME_DISMISS_SHADOW_SELECTOR);
        if (shadow) shadow.remove();
      }
      frame = null;
    },
  });
  const removeHeaderMetrics = shellRegisterTask(rec, createHeaderMetricsTask());
  return () => {
    removeHeaderMetrics();
    removeTask();
    if (resolved.owned) rec.deactivateReconciler();
  };
}

/** Phone startup: collapse the host sidebar once (first arming only). */
function phoneChromeCollapseSidebarOnStartup(ctx, reconciler) {
  const resolved = shellReconcilerOrCreate(reconciler, ctx);
  let done = false;
  const remove = shellRegisterTask(resolved.reconciler, {
    name: 'collapse-sidebar-on-startup',
    scopes: ['*', 'data-sidebar-collapsed'],
    ensure: () => {
      if (done) return;
      const frame = findFrame();
      if (frame === null) return;
      done = true;
      if (frame.hasAttribute('data-sidebar-collapsed')) return;
      shellToggleSidebar(ctx);
    },
    dispose: () => {},
  });
  return () => {
    remove();
    if (resolved.owned) resolved.reconciler.deactivateReconciler();
  };
}

/**
 * Phone chrome: theme-color meta tracking the shell background.
 * Viewport ownership belongs to installViewportMeta, before measurement.
 * Also arms the one-time startup
 * sidebar collapse on `reconciler` when given (or a fresh owned instance).
 * @returns {Function} disposer
 */
function installPhoneChrome(ctx, reconciler) {
  const removeCollapse = phoneChromeCollapseSidebarOnStartup(ctx, reconciler || null);
  const removeGate = shellGateMobileEffect(() => {
    if (typeof document === 'undefined' || !document.body) return undefined;
    const existingMeta = document.head.querySelector('meta[name="theme-color"]');
    const ownedMeta = existingMeta === null;
    const themeMeta = existingMeta || document.createElement('meta');
    const prevContent = ownedMeta ? null : themeMeta.getAttribute('content');
    if (ownedMeta) themeMeta.name = 'theme-color';
    const bodyBg = () => getComputedStyle(document.body).backgroundColor;
    const syncThemeColor = () => {
      const next = bodyBg();
      if (themeMeta.content !== next) themeMeta.content = next;
    };
    syncThemeColor();
    if (ownedMeta && themeMeta.parentElement === null) document.head.appendChild(themeMeta);
    let themeRaf = 0;
    const observer = new MutationObserver(() => {
      if (themeRaf !== 0) return;
      if (typeof requestAnimationFrame === 'function') {
        themeRaf = requestAnimationFrame(() => {
          themeRaf = 0;
          syncThemeColor();
        });
      } else {
        syncThemeColor();
      }
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'data-ds-theme-source', 'style'] });
    return () => {
      observer.disconnect();
      if (themeRaf !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(themeRaf);
        themeRaf = 0;
      }
      if (ownedMeta) {
        themeMeta.remove();
      } else if (prevContent === null) {
        themeMeta.removeAttribute('content');
      } else {
        themeMeta.setAttribute('content', prevContent);
      }
    };
  }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    removeGate();
    removeCollapse();
  };
}

// ---------------------------------------------------------------------------
// drawer-layer.ts — FAB, hit layer and dim marker owned by one task.
// The fade hook lives on the returned task (task.fadeDimOut), wired by the
// installer — no module-level hook variable.
// ---------------------------------------------------------------------------

const DRAWER_LAYER_DIM_FADE_MS = 280;
const DRAWER_LAYER_BAND_RELEASE_MS = DRAWER_LAYER_DIM_FADE_MS + 60;
const DRAWER_LAYER_OPEN_CONFIRM_MS = 120;

const DRAWER_LAYER_FAB_BACK_ICON =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" width="18" height="18">' +
  '<path d="M9.8 3.4 5.2 8l4.6 4.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

const DRAWER_LAYER_FAB_DRAWER_ICON =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" width="18" height="18">' +
  '<path fill-rule="evenodd" clip-rule="evenodd" d="M9.67272 0.522841C10.8339 0.522841 11.76 0.522714 12.4963 0.602493C13.2453 0.683657 13.8789 0.854248 14.4264 1.25197C14.7504 1.48739 15.0355 1.77247 15.2709 2.0965C15.6686 2.64394 15.8392 3.27758 15.9204 4.02655C16.0002 4.7629 16 5.68895 16 6.85014V9.14986C16 10.3111 16.0002 11.2371 15.9204 11.9735C15.8392 12.7224 15.6686 13.3561 15.2709 13.9035C15.0355 14.2275 14.7504 14.5126 14.4264 14.748C13.8789 15.1458 13.2453 15.3163 12.4963 15.3975C11.76 15.4773 10.8339 15.4772 9.67272 15.4772H6.3273C5.16611 15.4772 4.24006 15.4773 3.50371 15.3975C2.75474 15.3163 2.1211 15.1458 1.57366 14.748C1.24963 14.5126 0.964549 14.2275 0.729131 13.9035C0.331407 13.3561 0.160817 12.7224 0.0796529 11.9735C-0.000126137 11.2371 1.25338e-09 10.3111 1.25338e-09 9.14986V6.85014C1.25329e-09 5.68895 -0.000126137 4.7629 0.0796529 4.02655C0.160817 3.27758 0.331407 2.64394 0.729131 2.0965C0.964549 1.77247 1.24963 1.48739 1.57366 1.25197C2.1211 0.854248 2.75474 0.683657 3.50371 0.602493C4.24006 0.522714 5.16611 0.522841 6.3273 0.522841H9.67272ZM5.54303 1.88715V14.1118C5.78636 14.1128 6.04709 14.1169 6.3273 14.1169H9.67272C10.8639 14.1169 11.7032 14.1164 12.3493 14.0465C12.9824 13.9779 13.3497 13.8494 13.6268 13.6482C13.8354 13.4966 14.0195 13.3125 14.1711 13.1039C14.3723 12.8268 14.5007 12.4595 14.5693 11.8264C14.6393 11.1803 14.6398 10.341 14.6398 9.14986V6.85014C14.6398 5.65896 14.6393 4.81967 14.5693 4.1736C14.5007 3.54048 14.3723 3.17318 14.1711 2.89609C14.0195 2.68747 13.8354 2.50337 13.6268 2.35179C13.3497 2.1506 12.9824 2.02212 12.3493 1.95353C11.7032 1.88358 10.8639 1.88307 9.67272 1.88307H6.3273C6.04709 1.88307 5.78636 1.8862 5.54303 1.88715ZM4.1828 1.91166C3.99125 1.9216 3.8148 1.93577 3.65076 1.95353C3.01764 2.02212 2.65034 2.1506 2.37325 2.35179C2.16463 2.50337 1.98052 2.68747 1.82895 2.89609C1.62776 3.17318 1.49928 3.54048 1.43069 4.1736C1.36074 4.81967 1.36023 5.65896 1.36023 6.85014V9.14986C1.36023 10.341 1.36074 11.1803 1.43069 11.8264C1.49928 12.4595 1.62776 12.8268 1.82895 13.1039C1.98052 13.3125 2.16463 13.4966 2.37325 13.6482C2.65034 13.8494 3.01764 13.9779 3.65076 14.0465C4.29683 14.1164 5.13612 14.1169 6.3273 14.1169H9.67272C10.8639 14.1169 11.7032 14.1164 12.3493 14.0465C12.9824 13.9779 13.3497 13.8494 13.6268 13.6482C13.8354 13.4966 14.0195 13.3125 14.1711 13.1039C14.3723 12.8268 14.5007 12.4595 14.5693 11.8264C14.6393 11.1803 14.6398 10.341 14.6398 9.14986V6.85014C14.6398 5.65896 14.6393 4.81967 14.5693 4.1736C14.5007 3.54048 14.3723 3.17318 14.1711 2.89609C14.0195 2.68747 13.8354 2.50337 13.6268 2.35179C13.3497 2.1506 12.9824 2.02212 12.3493 1.95353C11.7032 1.88358 10.8639 1.88307 9.67272 1.88307H6.3273C5.13612 1.88307 4.29683 1.88358 3.65076 1.95353C3.47672 1.97129 3.30027 1.98546 3.10872 1.9954L4.1828 1.91166Z" fill="currentColor"/>' +
  '</svg>'
;
/**
 * Drawer layer task: FAB, persistent hit layer and dim marker.
 * @param {Function} t translator (key) => string
 * @param {Function} toggleSidebar opens/closes the drawer
 * @param {object|null} panelExit PanelExit face or null
 * The returned task carries `fadeDimOut()` for the gesture layer.
 */
function createDrawerLayerTask(t, toggleSidebar, panelExit) {
  const translate = typeof t === 'function' ? t : shellTranslator(null, t);
  let fab = null;
  let hitLayer = null;
  let openConfirmTimer = null;
  let activeReleaseTimer = null;
  let dimHeldOff = false;
  let removeOpeningHook = null;

  const ensureHitLayer = (frame) => {
    if (hitLayer === null) {
      hitLayer = document.createElement('div');
      hitLayer.dataset.mobileNav = 'hit';
      hitLayer.setAttribute('aria-hidden', 'true');
      hitLayer.style.pointerEvents = 'none';
      frame.appendChild(hitLayer);
    }
    return hitLayer;
  };
  const setDim = (frame, on) => {
    frame.setAttribute('data-mobile-nav-dim', on ? '1' : '0');
  };
  const cancelOpenConfirm = () => {
    if (openConfirmTimer === null) return;
    window.clearTimeout(openConfirmTimer);
    openConfirmTimer = null;
  };
  const cancelActiveRelease = () => {
    if (activeReleaseTimer === null) return;
    window.clearTimeout(activeReleaseTimer);
    activeReleaseTimer = null;
  };
  const releaseActiveAfter = (ms) => {
    cancelActiveRelease();
    activeReleaseTimer = window.setTimeout(() => {
      activeReleaseTimer = null;
      if (hitLayer !== null) delete hitLayer.dataset.active;
    }, ms);
  };
  const drawerOpen = () => {
    const frame = getFrame();
    if (frame === null) return false;
    return !frame.hasAttribute('data-sidebar-collapsed');
  };
  const heroPhase = () => document.querySelector('[data-phase="active"]') === null;
  const onFabClick = (event) => {
    if (panelExit !== null && panelExit.panelOpen()) {
      event.preventDefault();
      event.stopPropagation();
      panelExit.back();
      return;
    }
    toggleSidebar();
  };
  const syncFab = () => {
    if (fab === null) return;
    const onPanel = panelExit !== null && panelExit.panelOpen();
    const onSubpage = onPanel && panelExit !== null && panelExit.subpageOpen();
    const mode = onSubpage ? 'back-level' : onPanel ? 'exit-panel' : 'open-drawer';
    if (fab.dataset.mobileNavFabMode === mode) return;
    fab.dataset.mobileNavFabMode = mode;
    const label = onSubpage ? translate('back') : onPanel ? translate('backToConversation') : translate('open');
    fab.setAttribute('aria-label', label);
    fab.title = label;
    fab.innerHTML = onPanel ? DRAWER_LAYER_FAB_BACK_ICON : DRAWER_LAYER_FAB_DRAWER_ICON;
  };
  const fadeDimOut = () => {
    const frame = getFrame();
    dimHeldOff = true;
    if (frame !== null) setDim(frame, false);
    if (hitLayer !== null) hitLayer.style.pointerEvents = 'none';
    releaseActiveAfter(DRAWER_LAYER_BAND_RELEASE_MS);
  };
  const showNow = () => {
    const frame = getFrame();
    if (frame === null || !frame.hasAttribute('data-sidebar-collapsed')) return;
    dimHeldOff = false;
    ensureHitLayer(frame);
    setDim(frame, true);
    cancelOpenConfirm();
    openConfirmTimer = window.setTimeout(() => {
      openConfirmTimer = null;
      sync();
    }, DRAWER_LAYER_OPEN_CONFIRM_MS);
  };
  const sync = () => {
    if (removeOpeningHook === null) removeOpeningHook = onDrawerOpening(showNow);
    const frame = getFrame();
    if (frame === null) return;
    const hit = ensureHitLayer(frame);
    if (drawerOpen()) {
      cancelOpenConfirm();
      if (!dimHeldOff) {
        cancelActiveRelease();
        setDim(frame, true);
        hit.dataset.active = '';
        hit.style.pointerEvents = 'auto';
      }
    } else if (openConfirmTimer === null) {
      dimHeldOff = false;
      setDim(frame, false);
      if (hit.style.pointerEvents !== 'none') {
        hit.style.pointerEvents = 'none';
        releaseActiveAfter(DRAWER_LAYER_BAND_RELEASE_MS);
      }
    }
    const onSubpage = panelExit !== null && panelExit.subpageOpen();
    if (heroPhase() && !drawerOpen() && !onSubpage && fab === null) {
      fab = document.createElement('button');
      fab.type = 'button';
      fab.dataset.mobileNav = 'fab';
      fab.setAttribute('aria-label', translate('open'));
      fab.title = translate('open');
      fab.addEventListener('click', onFabClick);
      frame.appendChild(fab);
    } else if ((!heroPhase() || drawerOpen() || onSubpage) && fab !== null) {
      fab.remove();
      fab = null;
    }
    syncFab();
  };
  return {
    name: 'drawer-layer',
    scopes: ['*', 'data-sidebar-collapsed', 'data-phase'],
    ensure: sync,
    fadeDimOut: fadeDimOut,
    dispose: () => {
      cancelOpenConfirm();
      cancelActiveRelease();
      if (removeOpeningHook !== null) {
        removeOpeningHook();
        removeOpeningHook = null;
      }
      const frame = getFrame();
      if (frame !== null) frame.removeAttribute('data-mobile-nav-dim');
      if (hitLayer !== null) {
        hitLayer.remove();
        hitLayer = null;
      }
      if (fab !== null) {
        fab.remove();
        fab = null;
      }
    },
  };
}

/**
 * Register a drawer-layer task on `reconciler` and publish its fade hook
 * there. @returns {Function} disposer with `.task` attached
 */
function installDrawerLayer(ctx, reconciler, panelExit, deps) {
  const resolved = shellReconcilerOrCreate(reconciler, ctx);
  const rec = resolved.reconciler;
  const drawerDeps = deps || {};
  const task = createDrawerLayerTask(
    shellTranslator(ctx, drawerDeps.t),
    drawerDeps.toggleSidebar || (() => toggleDrawer(ctx, drawerDeps)),
    panelExit || null,
  );
  if (typeof rec.fadeDimOut !== 'undefined') rec.fadeDimOut = task.fadeDimOut;
  const remove = shellRegisterTask(rec, task);
  const dispose = () => {
    remove();
    if (resolved.owned) rec.deactivateReconciler();
  };
  dispose.task = task;
  dispose.reconciler = rec;
  return dispose;
}

// ---------------------------------------------------------------------------
// drawer-close.ts — Escape + navigation-tap closing, shared drawer toggle.
// Gesture-guard and animated-close deps are injected per apply (one shared
// guard instance from createGestureGuard() in effects-gestures.js, and the
// sidebar instance's closeDrawerAnimated); both default gracefully.
// ---------------------------------------------------------------------------

const DRAWER_CLOSE_TAP_NAV_SLOP_PX = 12;

const TAP_CLOSE_NAV_SELECTOR =
  'button[data-dsh-taskboard-entry], button[data-dsh-ssh-entry], [data-spig-gear-btn], [class*="newSession"], [class*="sessionRow"], [class*="searchResultRow"], [class*="searchResultWorkspace"], [class*="panelRow"]';

/** Max-norm tap slop test (per-axis), ported from session-row-fiber.ts. */
function shellIsTapWithinSlop(from, to, slopPx) {
  return Math.abs(to.x - from.x) <= slopPx && Math.abs(to.y - from.y) <= slopPx;
}

/** Resolve the animated close face from deps (function, sidebar instance
 *  disposer/object with .closeDrawerAnimated, or reconciler slot). */
function shellCloseDrawerAnimated(deps) {
  if (!deps) return null;
  if (typeof deps.closeDrawerAnimated === 'function') return deps.closeDrawerAnimated;
  if (typeof deps.sidebarClose === 'function') return deps.sidebarClose;
  if (deps.sidebar && typeof deps.sidebar.closeDrawerAnimated === 'function') {
    return deps.sidebar.closeDrawerAnimated;
  }
  if (deps.reconciler && typeof deps.reconciler.closeDrawerAnimated === 'function') {
    return deps.reconciler.closeDrawerAnimated;
  }
  return null;
}

/** Resolve the shared gesture guard from deps (guard object with
 *  isStrokeLocked/consumeIfGestured, or a sidebar instance carrying one). */
function shellGestureGuardOf(deps) {
  if (!deps) return null;
  if (deps.guard && typeof deps.guard.consumeIfGestured === 'function') return deps.guard;
  if (deps.sidebar && deps.sidebar.guard) return deps.sidebar.guard;
  return null;
}

/**
 * The one drawer toggle every non-gesture entry point shares: a CLOSE
 * animates into the closed slot and flips only once landed (when the
 * injected closeDrawerAnimated is available), an OPEN goes through
 * openDrawerAfterKeyboard with the opening hook first.
 * @param {object} ctx client context
 * @param {object} [deps] { closeDrawerAnimated, sidebar, reconciler }
 */
function toggleDrawer(ctx, deps) {
  const animated = shellCloseDrawerAnimated(deps);
  if (animated && animated(ctx)) return;
  const frame = getFrame();
  if (frame !== null && frame.hasAttribute('data-sidebar-collapsed')) {
    openDrawerAfterKeyboard(() => {
      drawerOpening();
      shellToggleSidebar(ctx);
    });
    return;
  }
  shellToggleSidebar(ctx);
}

/**
 * Escape + navigation-tap drawer-close interactions, mobile-gated.
 * @param {object} ctx client context
 * @param {object} [deps] { guard, closeDrawerAnimated, sidebar, reconciler }
 * @returns {Function} disposer with `.toggleDrawer` attached
 */
function installOverlayInteractions(ctx, deps) {
  const drawerDeps = deps || {};
  const guard = shellGestureGuardOf(drawerDeps);
  const isStrokeLocked = guard ? () => guard.isStrokeLocked() : () => false;
  const consumeIfGestured = guard ? (event) => guard.consumeIfGestured(event) : () => false;
  const boundToggleDrawer = () => toggleDrawer(ctx, drawerDeps);
  const gateDispose = shellGateMobileEffect(() => {
    if (typeof document === 'undefined') return undefined;
    let touchDownAt = null;
    const drawerOpen = () => {
      const frame = getFrame();
      return frame !== null && !frame.hasAttribute('data-sidebar-collapsed');
    };
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (foreignModalOpen()) return;
      if (document.querySelector('[role="menu"], [role="listbox"]') !== null) return;
      if (drawerOpen()) boundToggleDrawer();
    };
    const drawerRoot = () => getDrawer();
    const isDrawerNavTarget = (target) => {
      if (foreignModalOpen()) return false;
      if (!drawerOpen()) return false;
      if (!(target instanceof Element)) return false;
      const drawer = drawerRoot();
      if (drawer === null || !drawer.contains(target)) return false;
      if (target.closest('[class*="sessionRow"] button') !== null) return false;
      if (target.closest('button[class*="panelRow"][aria-haspopup="menu"]') !== null) return false;
      return target.closest(TAP_CLOSE_NAV_SELECTOR) !== null;
    };
    const shouldCloseOnTapInsideDrawer = (target) =>
      !(target instanceof Element && target.closest('[data-dsha-session-select]') !== null) &&
      isDrawerNavTarget(target);
    let lastTouchNavAt = 0;
    let navSignatureAtArm = '';
    let navObserver = null;
    let navTimer = null;
    const onDrawerDoubleClick = (event) => {
      if (!event.isTrusted) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[class*="sessionRow"] [class*="_title"]') === null) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const selectedRowSignature = () => {
      const drawer = drawerRoot();
      const selected = drawer ? drawer.querySelector('[role="treeitem"][aria-selected="true"]') : null;
      const title = selected ? selected.querySelector('[class*="_title"]') : null;
      return title && title.textContent ? title.textContent.trim() : null;
    };
    const disarmNav = () => {
      if (navObserver !== null) {
        navObserver.disconnect();
        navObserver = null;
      }
      if (navTimer !== null) window.clearTimeout(navTimer);
      navTimer = null;
      navSignatureAtArm = '';
    };
    const armNav = () => {
      disarmNav();
      navSignatureAtArm = selectedRowSignature() || '';
      const root = drawerRoot();
      if (root === null) return;
      navObserver = new MutationObserver(() => {
        if (!drawerOpen()) {
          disarmNav();
          return;
        }
        const signature = selectedRowSignature();
        if (signature !== null && signature !== navSignatureAtArm) {
          disarmNav();
          boundToggleDrawer();
        }
      });
      navObserver.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-selected'],
      });
      navTimer = window.setTimeout(disarmNav, 2000);
    };
    let touchStartedAt = 0;
    const onDrawerPointerDown = (event) => {
      touchStartedAt = performance.now();
      touchDownAt = event.pointerType === 'touch' || event.pointerType === 'pen'
        ? { x: event.clientX, y: event.clientY }
        : null;
    };
    const onDrawerClick = (event) => {
      const target = event.target;
      if (isStrokeLocked() || consumeIfGestured(event)) return;
      if (target instanceof Element && target.closest('[data-mobile-nav="hit"]') !== null) {
        if (drawerOpen()) boundToggleDrawer();
        return;
      }
      const dshaRow = target instanceof Element
        ? target.closest('[role="treeitem"][data-dsha-session-select]')
        : null;
      if (dshaRow !== null && event.detail > 0 && isDrawerNavTarget(target)) {
        if (event.defaultPrevented || (touchDownAt !== null &&
          (performance.now() - touchStartedAt >= 500 ||
           !shellIsTapWithinSlop(touchDownAt, { x: event.clientX, y: event.clientY }, DRAWER_CLOSE_TAP_NAV_SLOP_PX)))) return;
        event.preventDefault();
        event.stopPropagation();
        disarmNav();
        lastTouchNavAt = performance.now();
        dshaRow.dispatchEvent(new MouseEvent('click', {
          bubbles: true, cancelable: true, view: window, detail: 0,
        }));
        return;
      }
      if (performance.now() - lastTouchNavAt < 500) return;
      if (shouldCloseOnTapInsideDrawer(target)) boundToggleDrawer();
    };
    const onDrawerPointerUp = (event) => {
      if (isStrokeLocked() || consumeIfGestured(event)) return;
      if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
      if (touchDownAt !== null &&
        (performance.now() - touchStartedAt >= 500 ||
         !shellIsTapWithinSlop(touchDownAt, { x: event.clientX, y: event.clientY }, DRAWER_CLOSE_TAP_NAV_SLOP_PX))) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (!shouldCloseOnTapInsideDrawer(target)) return;
      const row = target.closest('[role="treeitem"]');
      if (row !== null) {
        lastTouchNavAt = performance.now();
        if (row.getAttribute('aria-selected') === 'true') {
          boundToggleDrawer();
        } else {
          armNav();
        }
        return;
      }
    };
    const onDshaSessionOpen = () => {
      if (drawerOpen()) boundToggleDrawer();
    };
    document.addEventListener('dsha-session-open', onDshaSessionOpen);
    document.addEventListener('dblclick', onDrawerDoubleClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('click', onDrawerClick, true);
    document.addEventListener('pointerdown', onDrawerPointerDown, true);
    document.addEventListener('pointerup', onDrawerPointerUp, true);
    return () => {
      cancelPendingDrawerOpen();
      disarmNav();
      touchDownAt = null;
      document.removeEventListener('dsha-session-open', onDshaSessionOpen);
      document.removeEventListener('dblclick', onDrawerDoubleClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('click', onDrawerClick, true);
      document.removeEventListener('pointerdown', onDrawerPointerDown, true);
      document.removeEventListener('pointerup', onDrawerPointerUp, true);
    };
  }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
  gateDispose.toggleDrawer = boundToggleDrawer;
  gateDispose.guard = guard;
  return gateDispose;
}

// ---------------------------------------------------------------------------
// drawer-session-log.ts — brand-row download menu, 100% English.
// Service resolution: ctx.get('sessionLogDownload') when available, else
// ctx.sessionLogDownload (optional in both shapes). No locale subscription:
// labels are re-read through the translator on each menu open.
// ---------------------------------------------------------------------------

const SESSION_LOG_DOWNLOAD_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M8 1.95317V10.0469" stroke="currentColor" stroke-width="1"/>'
  + '<path d="M4.25 6.29688L8 10.0469L11.75 6.29688" stroke="currentColor" stroke-width="1"/>'
  + '<path d="M1.5 10.0469V13.158C1.5 13.3937 1.60536 13.6198 1.79289 13.7865C1.98043 13.9532 2.23478 14.0469 2.5 14.0469H13.5C13.7652 14.0469 14.0196 13.9532 14.2071 13.7865C14.3946 13.6198 14.5 13.3937 14.5 13.158V10.0469" stroke="currentColor" stroke-width="1"/>'
  + '</svg>';

const SESSION_LOG_DOWNLOADS_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1"/>'
  + '<path d="M8 4.6V8l2.2 1.6" stroke="currentColor" stroke-width="1" stroke-linecap="round"/>'
  + '</svg>';

/** Optional sessionLogDownload service: ctx.get first, then direct field. */
function shellSessionLogService(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get('sessionLogDownload');
      if (service && typeof service === 'object') return service;
    } catch (e) {
      // absent service: fall through to the direct field
    }
  }
  return ctx.sessionLogDownload && typeof ctx.sessionLogDownload === 'object'
    ? ctx.sessionLogDownload
    : null;
}

/** Current session id through core currentSessionIdOf, tolerating ctx
 *  shapes without a sessions list. */
function shellCurrentSessionId(ctx) {
  try {
    const list = ctx && ctx.sessions && ctx.sessions.list;
    const snapshot = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null;
    return currentSessionIdOf(snapshot);
  } catch (e) {
    return undefined;
  }
}

/**
 * Drawer brand-row download menu reconciler task (English copy only).
 * @param {object} ctx client context (locale/sessions/sessionLogDownload optional)
 * @param {Function} [t] translator override (key) => string
 */
function createDrawerSessionLogTask(ctx, t) {
  const translate = shellTranslator(ctx, t);
  const sessionId = () => shellCurrentSessionId(ctx);
  let wrapper = null;
  let button = null;
  let unsubscribe = null;
  let menu = null;
  let exportItem = null;
  let onDocPointerDown = null;
  let onKeyDown = null;
  let frameObserver = null;
  let onViewportChange = null;

  const closeMenu = () => {
    if (menu !== null) {
      menu.remove();
      menu = null;
    }
    exportItem = null;
    if (onDocPointerDown !== null) document.removeEventListener('pointerdown', onDocPointerDown, true);
    onDocPointerDown = null;
    if (onKeyDown !== null) document.removeEventListener('keydown', onKeyDown, true);
    onKeyDown = null;
    if (frameObserver !== null) {
      frameObserver.disconnect();
      frameObserver = null;
    }
    if (onViewportChange !== null) {
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('orientationchange', onViewportChange);
    }
    onViewportChange = null;
    if (button !== null) button.setAttribute('aria-expanded', 'false');
  };
  const placeMenu = () => {
    if (menu === null || button === null) return;
    const rect = button.getBoundingClientRect();
    menu.style.top = Math.round(rect.bottom + 4) + 'px';
    menu.style.right = Math.round(window.innerWidth - rect.right) + 'px';
  };
  const makeItem = (label, marker, icon) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.dataset.mobileNav = marker;
    item.innerHTML = icon;
    const text = document.createElement('span');
    text.textContent = label;
    item.appendChild(text);
    return item;
  };
  const openMenu = () => {
    if (button === null) return;
    if (menu !== null) {
      closeMenu();
      return;
    }
    const panel = document.createElement('div');
    panel.dataset.mobileNav = 'session-log-menu';
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', translate('downloadMenu'));
    const exportButton = makeItem(translate('sessionLog'), 'session-log-export', SESSION_LOG_DOWNLOAD_SVG);
    const service = shellSessionLogService(ctx);
    const canDownload = service !== null && typeof service.download === 'function';
    exportButton.disabled = !canDownload || sessionId() === undefined;
    exportButton.addEventListener('click', () => {
      const id = sessionId();
      const svc = shellSessionLogService(ctx);
      closeMenu();
      if (id === undefined || svc === null || typeof svc.download !== 'function') return;
      svc.download(id);
    });
    panel.appendChild(exportButton);
    exportItem = exportButton;
    const bridge = typeof window !== 'undefined' ? window.DSHA : null;
    if (bridge && typeof bridge.openDownloads === 'function') {
      const downloadsButton = makeItem(translate('downloads'), 'session-log-downloads', SESSION_LOG_DOWNLOADS_SVG);
      downloadsButton.addEventListener('click', () => {
        const pending = bridge.openDownloads();
        closeMenu();
        if (pending !== undefined && pending !== null && typeof pending.catch === 'function') {
          pending.catch(() => {});
        }
      });
      panel.appendChild(downloadsButton);
    }
    document.body.appendChild(panel);
    menu = panel;
    placeMenu();
    button.setAttribute('aria-expanded', 'true');
    onDocPointerDown = (event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel.contains(target)) return;
      if (button !== null && (target === button || button.contains(target))) return;
      closeMenu();
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    onKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    };
    document.addEventListener('keydown', onKeyDown, true);
    const frame = getFrame();
    if (frame !== null) {
      frameObserver = new MutationObserver(() => {
        if (frame.hasAttribute('data-sidebar-collapsed')) closeMenu();
      });
      frameObserver.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] });
    }
    onViewportChange = () => { placeMenu(); };
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('orientationchange', onViewportChange);
    window.setTimeout(() => { exportButton.focus({ preventScroll: true }); }, 0);
  };
  const syncDisabled = () => {
    if (exportItem === null) return;
    const service = shellSessionLogService(ctx);
    const canDownload = service !== null && typeof service.download === 'function';
    exportItem.disabled = !canDownload || sessionId() === undefined;
  };
  const logoRow = () => {
    const frame = getFrame();
    if (frame === null) return null;
    return frame.querySelector('[class*="sidebarCol"] [class*="logoRow"]') ||
      frame.querySelector('[class*="logoRow"]');
  };
  const mount = (row, target) => {
    if (target.parentElement !== row) row.appendChild(target);
  };
  return {
    name: 'drawer-session-log',
    scopes: ['*'],
    ensure: () => {
      const row = logoRow();
      if (row === null) return;
      if (button === null) {
        wrapper = document.createElement('span');
        wrapper.dataset.mobileNav = 'session-log-wrap';
        button = document.createElement('button');
        button.type = 'button';
        button.dataset.mobileNav = 'session-log';
        button.setAttribute('aria-haspopup', 'menu');
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-label', translate('downloadMenu'));
        button.title = translate('downloadMenu');
        button.innerHTML = SESSION_LOG_DOWNLOAD_SVG;
        button.addEventListener('click', openMenu);
        wrapper.appendChild(button);
        const list = ctx && ctx.sessions && ctx.sessions.list;
        if (list && typeof list.subscribe === 'function') {
          unsubscribe = list.subscribe(() => { syncDisabled(); });
        }
      }
      if (wrapper !== null) mount(row, wrapper);
      syncDisabled();
    },
    dispose: () => {
      closeMenu();
      if (unsubscribe !== null) {
        unsubscribe();
        unsubscribe = null;
      }
      if (wrapper !== null) {
        wrapper.remove();
        wrapper = null;
      }
      button = null;
    },
  };
}

/** Register the drawer-session-log task. @returns {Function} disposer */
function installDrawerSessionLog(ctx, reconciler) {
  const resolved = shellReconcilerOrCreate(reconciler, ctx);
  const remove = shellRegisterTask(resolved.reconciler, createDrawerSessionLogTask(ctx));
  return () => {
    remove();
    if (resolved.owned) resolved.reconciler.deactivateReconciler();
  };
}

// ---------------------------------------------------------------------------
// panel-exit.ts — leaving a sidebar panel (system back, row re-tap, FAB
// back). The in-flight-exit flag is per-apply state created by
// createPanelExitState() and shared between createPanelExit and its
// back-exit task; nothing module-level is mutated.
// ---------------------------------------------------------------------------

const PANEL_EXIT_ROW_ACTIVE_SELECTOR = '[class*="panelRow"][aria-current="page"]';
const PANEL_EXIT_ATTR = 'data-mobile-panel-exit';
const PANEL_EXIT_FALLBACK_MS = 2000;
const PANEL_EXIT_GHOST_VALUE = 'panel-ghost';
const PANEL_EXIT_GHOST_MS = 280;
const PANEL_EXIT_ELEMENT_SELECTOR = '[data-mobile-nav="frame"] [class*="_centerCol"] > * > *';
const PANEL_EXIT_SUBPAGE_BACK_SELECTOR =
  'section[data-plugin-panel] button[class*="_moreBack"],' +
  'section[data-plugin-panel] [data-plugin-detail] button[class*="_crumb"],' +
  'section[data-plugin-panel] [data-plugin-item-detail] button[class*="_crumb"],' +
  'section[data-plugin-panel] [data-plugin-row-detail] button[class*="_crumb"]';

/** Whether a panel owns the main area (DOM truth, ignoring exit window). */
function panelOwnsMainArea() {
  return document.querySelector(PANEL_EXIT_ROW_ACTIVE_SELECTOR) !== null;
}

/**
 * Per-apply leaving state shared by one PanelExit instance and its task.
 * `owner` is an identity token: only the arming instance may clear it, so a
 * torn-down instance can never blank a newer instance's flag.
 */
function createPanelExitState() {
  return {
    leaving: false,
    owner: null,
    viewOpen() {
      return !this.leaving && panelOwnsMainArea();
    },
  };
}

/**
 * Leave the panel: freeze it into a sliding ghost clone, swap to the
 * conversation on the same tick, clean up on animation end / fallback.
 * @param {object} layout host layout face (ctx.layout); probed via
 *   panelSelectorOf, never assumed. Null-safe: unsupported hosts go inert.
 * @param {object} [state] from createPanelExitState() (fresh when omitted)
 * @returns {object} PanelExit { exit, back, subpageOpen, panelOpen, task, dispose, state }
 */
function createPanelExit(layout, state) {
  const exitState = state || createPanelExitState();
  const selectPanel = panelSelectorOf(layout);
  const supported = selectPanel !== null;
  let leaving = false;
  let disposed = false;
  let exitTimer = null;
  let settleRaf = 0;
  let ghost = null;
  let ghostTimer = null;
  let ghostEnd = null;
  const owner = Symbol('panel-exit');

  function revealAnimations() {
    const frame = getFrame();
    if (frame === null) return [];
    const running = [];
    const centers = frame.querySelectorAll('[class*="_centerCol"]');
    for (const center of centers) {
      const target = center.firstElementChild ? center.firstElementChild.firstElementChild : null;
      if (!(target instanceof HTMLElement)) continue;
      const animations = target.getAnimations();
      for (const animation of animations) {
        if (animation.playState !== 'idle') running.push(animation);
      }
    }
    return running;
  }
  function finishMain() {
    if (!leaving) return;
    if (exitTimer !== null) {
      window.clearTimeout(exitTimer);
      exitTimer = null;
    }
    if (settleRaf !== 0) {
      cancelAnimationFrame(settleRaf);
      settleRaf = 0;
    }
    if (exitState.owner === owner) {
      const frame = getFrame();
      if (frame !== null) frame.removeAttribute(PANEL_EXIT_ATTR);
      exitState.leaving = false;
      exitState.owner = null;
    }
    leaving = false;
  }
  function finishGhost() {
    if (ghostTimer !== null) {
      window.clearTimeout(ghostTimer);
      ghostTimer = null;
    }
    const el = ghost;
    ghost = null;
    if (el === null) return;
    if (ghostEnd !== null) el.removeEventListener('animationend', ghostEnd, true);
    ghostEnd = null;
    el.remove();
  }
  function armExit(attempt) {
    if (disposed || !leaving) return;
    const animations = revealAnimations();
    if (animations.length === 0) {
      if (attempt < 2) {
        settleRaf = requestAnimationFrame(() => {
          settleRaf = 0;
          armExit(attempt + 1);
        });
        return;
      }
      finishMain();
      return;
    }
    let longest = 0;
    for (const animation of animations) {
      const timing = animation.effect ? animation.effect.getTiming() : null;
      const delay = timing && typeof timing.delay === 'number' ? timing.delay : 0;
      const duration = timing && typeof timing.duration === 'number' ? timing.duration : 0;
      const iterations = timing && typeof timing.iterations === 'number' ? timing.iterations : 1;
      longest = Math.max(longest, delay + duration * iterations);
      animation.finished.then(
        () => finishMain(),
        () => finishMain(),
      );
    }
    exitTimer = window.setTimeout(
      finishMain,
      Math.min(PANEL_EXIT_FALLBACK_MS, Math.max(250, longest + 200)),
    );
  }
  function panelElement() {
    if (!panelOwnsMainArea()) return null;
    const el = document.querySelector(PANEL_EXIT_ELEMENT_SELECTOR);
    return el instanceof HTMLElement ? el : null;
  }
  function subpageControl(open) {
    if (!open && !panelOwnsMainArea()) return null;
    const el = document.querySelector(PANEL_EXIT_SUBPAGE_BACK_SELECTOR);
    return el instanceof HTMLElement ? el : null;
  }
  function subpageOpen() {
    return subpageControl(false) !== null;
  }
  function freezePanel(panel) {
    finishGhost();
    const clone = document.createElement('div');
    clone.dataset.mobileNav = PANEL_EXIT_GHOST_VALUE;
    clone.setAttribute('aria-hidden', 'true');
    const copy = panel.cloneNode(true);
    if (copy instanceof Element) {
      copy.removeAttribute('id');
      for (const el of copy.querySelectorAll('[id]')) el.removeAttribute('id');
      for (const el of copy.querySelectorAll('script')) el.remove();
      for (const el of copy.querySelectorAll('iframe')) {
        el.removeAttribute('src');
        el.removeAttribute('srcdoc');
      }
      for (const el of copy.querySelectorAll('video, audio')) {
        el.removeAttribute('autoplay');
        el.removeAttribute('src');
      }
    }
    clone.appendChild(copy);
    document.body.appendChild(clone);
    return clone;
  }
  const exit = () => {
    if (disposed || !supported || leaving) return;
    leaving = true;
    exitState.leaving = true;
    exitState.owner = owner;
    const frame = getFrame();
    if (frame !== null) frame.setAttribute(PANEL_EXIT_ATTR, '');
    const panel = panelElement();
    ghost = panel === null ? null : freezePanel(panel);
    try {
      selectPanel();
    } finally {
      settleRaf = requestAnimationFrame(() => {
        settleRaf = 0;
        armExit(0);
      });
      if (ghost !== null) {
        const owned = ghost;
        ghostEnd = (event) => {
          if (event.animationName === 'dsh-web-mobile-panel-ghost-out') finishGhost();
        };
        owned.addEventListener('animationend', ghostEnd, true);
        ghostTimer = window.setTimeout(finishGhost, PANEL_EXIT_GHOST_MS + 120);
      }
    }
  };
  const back = () => {
    if (disposed || !supported || leaving) return;
    const control = subpageControl(false);
    if (control !== null) {
      control.click();
      return;
    }
    exit();
  };
  function dispose() {
    disposed = true;
    finishMain();
    finishGhost();
  }
  return {
    exit: exit,
    back: back,
    panelOpen: panelOwnsMainArea,
    subpageOpen: subpageOpen,
    viewOpen: () => exitState.viewOpen(),
    state: exitState,
    task: createPanelBackExitTask(exit, supported, back, subpageControl, () => exitState.viewOpen()),
    dispose: dispose,
  };
}

/**
 * System-back reconciler task: arm one history entry while a panel is open
 * (plus one per host subpage level), exit/climb when it is popped.
 * @param {Function} exitPanel shared exit action
 * @param {boolean} supported host has a panel-selection API
 * @param {Function} backOneLevel shared one-level back action
 * @param {Function} subpageControl (open?) => HTMLElement|null
 * @param {Function} [viewOpen] () => boolean counting in-flight exit as
 *   closed (defaults to panelOwnsMainArea)
 */
function createPanelBackExitTask(exitPanel, supported, backOneLevel, subpageControl, viewOpen) {
  const isViewOpen = typeof viewOpen === 'function' ? viewOpen : panelOwnsMainArea;
  let rootArmed = false;
  let extraArmed = 0;
  let lastControl = null;
  let justClimbed = false;
  let listening = false;
  let selfBackPending = false;
  let selfBackTimer = null;

  function clearSelfBack() {
    selfBackPending = false;
    if (selfBackTimer !== null) {
      window.clearTimeout(selfBackTimer);
      selfBackTimer = null;
    }
  }
  function selfBack(steps = 1) {
    if (steps <= 0) return;
    if (history.state?.mobilePanelExit !== true) return;
    selfBackPending = true;
    if (selfBackTimer !== null) window.clearTimeout(selfBackTimer);
    selfBackTimer = window.setTimeout(clearSelfBack, 1200);
    try {
      if (steps === 1) history.back();
      else history.go(-steps);
    } catch (e) {
      clearSelfBack();
    }
  }
  function pushEntry() {
    try {
      history.pushState({ mobilePanelExit: true }, '');
      return true;
    } catch (e) {
      return false;
    }
  }
  function armRoot() {
    if (!supported || rootArmed) return;
    if (pushEntry()) rootArmed = true;
  }
  function armExtra() {
    if (!supported) return;
    if (pushEntry()) extraArmed += 1;
  }
  function levelOf(control) {
    if (control === null) return 0;
    const cls = typeof control.className === 'string' ? control.className : '';
    return cls.includes('_moreBack') ? 1 : 2;
  }
  function onPopState() {
    if (selfBackPending) {
      clearSelfBack();
      return;
    }
    if (extraArmed > 0) extraArmed -= 1;
    else if (rootArmed) rootArmed = false;
    else return;
    if (isViewOpen() && subpageControl() !== null) {
      justClimbed = true;
      backOneLevel();
      return;
    }
    if (isViewOpen()) exitPanel();
  }
  function listen() {
    if (listening) return;
    window.addEventListener('popstate', onPopState);
    listening = true;
  }
  function unlisten() {
    if (!listening) return;
    window.removeEventListener('popstate', onPopState);
    listening = false;
  }
  return {
    name: 'panel-back-exit',
    scopes: ['*'],
    ensure: () => {
      if (!supported) return;
      listen();
      if (!isViewOpen()) {
        const total = (rootArmed ? 1 : 0) + extraArmed;
        rootArmed = false;
        extraArmed = 0;
        if (total > 0) selfBack(total);
        lastControl = null;
        justClimbed = false;
        return;
      }
      armRoot();
      const control = subpageControl(true);
      const previous = levelOf(lastControl);
      const current = levelOf(control);
      if (current === previous) return;
      const climbed = justClimbed;
      justClimbed = false;
      lastControl = control;
      if (current > previous) {
        if (!climbed) armExtra();
        return;
      }
      if (!climbed && extraArmed > 0) {
        extraArmed -= 1;
        selfBack();
      }
    },
    dispose: () => {
      unlisten();
      clearSelfBack();
      const hadArmed = rootArmed || extraArmed > 0;
      rootArmed = false;
      extraArmed = 0;
      if (hadArmed && history.state?.mobilePanelExit === true) {
        try { history.replaceState(null, ''); } catch (e) { /* best-effort */ }
      }
    },
  };
}

/**
 * Tapping the already-selected panel row again returns to the conversation
 * (capture phase, stops the host click). Mobile-gated.
 * @returns {Function} disposer
 */
function installPanelRowExit(ctx, exitPanel) {
  return shellGateMobileEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onClick = (event) => {
      const target = event.target;
      if (!(target instanceof Element) || typeof target.closest !== 'function') return;
      const row = target.closest('[class*="panelRow"]');
      if (row === null) return;
      if (row.getAttribute('aria-current') !== 'page') return;
      event.preventDefault();
      event.stopPropagation();
      exitPanel();
    };
    document.addEventListener('click', onClick, true);
    return () => { document.removeEventListener('click', onClick, true); };
  }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
}

/**
 * Convenience wiring: build a PanelExit from ctx.layout, register its task
 * on `reconciler`, arm the row-exit listener. @returns {Function} disposer
 * with `.panelExit` and `.reconciler` attached. Teardown order: row exits
 * and task first, panel instance last.
 */
function installPanelExit(ctx, reconciler, layout) {
  const resolved = shellReconcilerOrCreate(reconciler, ctx);
  const panelExit = createPanelExit(layout !== undefined ? layout : shellLayoutOf(ctx));
  const removeTask = shellRegisterTask(resolved.reconciler, panelExit.task);
  const removeRow = installPanelRowExit(ctx, panelExit.exit);
  const dispose = () => {
    removeRow();
    removeTask();
    panelExit.dispose();
    if (resolved.owned) resolved.reconciler.deactivateReconciler();
  };
  dispose.panelExit = panelExit;
  dispose.reconciler = resolved.reconciler;
  return dispose;
}

// ---------------------------------------------------------------------------
// selection-chrome.ts — drop the header out of hit-testing while a
// conversation selection is live.
// ---------------------------------------------------------------------------

const SELECTION_CHROME_ATTR = 'data-mobile-nav-selecting';

/** True while the document selection is a non-collapsed range inside the
 *  conversation (composer selections do not count). */
function selectionChromeLivesInConversation() {
  const selection = window.getSelection();
  if (selection === null || selection.isCollapsed) return false;
  const node = selection.anchorNode;
  if (node === null) return false;
  const element = node instanceof HTMLElement ? node : node.parentElement;
  if (element === null) return false;
  if (element.closest('[data-composer-card]') !== null) return false;
  return element.closest('[data-phase]') !== null;
}

/** Toggle the selection marker for the duration of a conversation
 *  selection. Mobile-gated. @returns {Function} disposer (removes the
 *  listener and the marker) */
function installSelectionChromeYield(ctx) {
  return shellGateMobileEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const root = document.documentElement;
    const sync = () => {
      const wanted = selectionChromeLivesInConversation();
      if (wanted === root.hasAttribute(SELECTION_CHROME_ATTR)) return;
      if (wanted) root.setAttribute(SELECTION_CHROME_ATTR, '');
      else root.removeAttribute(SELECTION_CHROME_ATTR);
    };
    document.addEventListener('selectionchange', sync);
    sync();
    return () => {
      document.removeEventListener('selectionchange', sync);
      root.removeAttribute(SELECTION_CHROME_ATTR);
    };
  }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
}

// ---------------------------------------------------------------------------
// document-scroll-lock.ts — pin the document at scroll 0 (the shell's
// geometry is only correct there) by refusing window.scrollBy/scrollTo.
// ---------------------------------------------------------------------------

/** Document scroll lock, mobile-gated. @returns {Function} disposer that
 *  restores the native scroll functions and removes the pin listeners. */
function installDocumentScrollLock(ctx) {
  return shellGateMobileEffect(() => {
    if (typeof window === 'undefined') return undefined;
    let active = true;
    const ownScrollBy = Object.getOwnPropertyDescriptor(window, 'scrollBy');
    const ownScrollTo = Object.getOwnPropertyDescriptor(window, 'scrollTo');
    const rawScrollBy = window.scrollBy;
    const rawScrollTo = window.scrollTo;
    const nativeScrollTo = (...args) => rawScrollTo.apply(window, args);
    const pin = (event) => {
      if (!active) return;
      if (event && event.target && event.target !== window && event.target !== document &&
          event.target !== document.documentElement && event.target !== document.body) return;
      if (window.scrollX !== 0 || window.scrollY !== 0) nativeScrollTo(0, 0);
    };
    const patchedScrollBy = function (...args) {
      if (!active) return rawScrollBy.apply(this, args);
      pin();
    };
    const patchedScrollTo = function (...args) {
      if (!active) return rawScrollTo.apply(this, args);
      pin();
    };
    window.scrollBy = patchedScrollBy;
    window.scrollTo = patchedScrollTo;
    window.addEventListener('scroll', pin, { passive: true });
    document.addEventListener('scroll', pin, true);
    pin();
    return () => {
      active = false;
      if (window.scrollBy === patchedScrollBy) {
        if (ownScrollBy) Object.defineProperty(window, 'scrollBy', ownScrollBy);
        else delete window.scrollBy;
      }
      if (window.scrollTo === patchedScrollTo) {
        if (ownScrollTo) Object.defineProperty(window, 'scrollTo', ownScrollTo);
        else delete window.scrollTo;
      }
      window.removeEventListener('scroll', pin);
      document.removeEventListener('scroll', pin, true);
    };
  }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
}

// ---------------------------------------------------------------------------
// debug.ts — ?mobile-nav-debug=1 live state badge (no-op without the param).
// ---------------------------------------------------------------------------

const DEBUG_BADGE_BUNDLE_RE = /[?,]dsh-web-mobile\/client\.js/;

/** Revision from a plugin bundle URL, or null when it carries none. */
function parseBundleRev(url) {
  if (typeof url !== 'string' || url === '') return null;
  try {
    const rev = new URL(url, 'http://x').searchParams.get('rev');
    return rev === null || rev === '' ? null : rev;
  } catch (e) {
    return null;
  }
}

/** Revision of the bundle serving this plugin, read off the injected head
 *  element whose URL carries the bundle id boundary. */
function readBundleRev() {
  const nodes = document.head.querySelectorAll('script[src], link[rel="preload"]');
  for (const el of nodes) {
    const url = el.getAttribute('src') || el.getAttribute('href');
    if (url !== null && DEBUG_BADGE_BUNDLE_RE.test(url)) return parseBundleRev(url);
  }
  return null;
}

/**
 * Debug badge: live overlay (viewport, media queries, shell markers,
 * captured errors, optional POST beacon). Armed only with
 * ?mobile-nav-debug=1 (query or hash). @returns {Function} disposer
 * removing the badge, listeners, observer and timers.
 */
function installDebugBadge(ctx) {
  let disposed = false;
  let cleanup = null;
  const params = typeof location !== 'undefined' ? new URLSearchParams(location.search || '') : null;
  const enabled = params !== null &&
    (params.has('mobile-nav-debug') || String(location.hash || '').includes('mobile-nav-debug'));
  if (!enabled || typeof document === 'undefined' || !document.body) {
    return () => {};
  }
  const errors = [];
  const onError = (event) => { errors.push('ERR ' + String(event.message).slice(0, 120)); };
  const onRejection = (event) => { errors.push('REJ ' + String(event.reason).slice(0, 120)); };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  const badge = document.createElement('div');
  badge.style.cssText = [
    'position:fixed', 'top:40px', 'right:6px', 'z-index:2147483000',
    'background:rgba(0,0,0,.82)', 'color:#fff', 'font:11px/1.5 ui-monospace,monospace',
    'padding:8px 10px', 'border-radius:8px', 'max-width:94vw', 'max-height:70vh',
    'overflow:auto', 'white-space:pre-wrap', 'pointer-events:none',
  ].join(';');
  const insetProbe = document.createElement('div');
  insetProbe.style.cssText = 'position:fixed;top:0;left:0;width:0;height:var(--dsha-safe-area-inset-top,env(safe-area-inset-top,0px));pointer-events:none;visibility:hidden';
  badge.appendChild(insetProbe);
  const read = () => {
    const q = (sel) => !!document.querySelector(sel);
    const vis = (sel) => {
      const el = document.querySelector(sel);
      return el === null ? 'absent' : getComputedStyle(el).visibility;
    };
    const frame = document.querySelector('[data-mobile-nav="frame"]');
    const rightPanel = () => {
      const el = document.querySelector('[data-sidebar-right-panel]');
      if (el === null) return 'absent';
      const b = el.getBoundingClientRect();
      return el.getAttribute('data-sidebar-right-panel') + ' pad ' + getComputedStyle(el).paddingTop +
        ' rect ' + Math.round(b.top) + ',' + Math.round(b.left) + ' ' + Math.round(b.width) + 'x' + Math.round(b.height);
    };
    const envInset = () => Math.round(insetProbe.getBoundingClientRect().height) + 'px';
    const rev = readBundleRev();
    return [
      'build rev ' + (rev === null ? '?' : rev) + ' (diag chips)',
      'URL ' + location.pathname + location.search,
      'W ' + window.innerWidth + ' x ' + window.innerHeight + ' dpr ' + window.devicePixelRatio,
      'mq mobile ' + window.matchMedia(typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : '(max-width: 1023px) and (pointer: coarse)').matches +
        '  mq desktop ' + window.matchMedia(typeof DESKTOP_QUERY !== 'undefined' ? DESKTOP_QUERY : '(min-width: 1024px)').matches,
      'safeTop ' + (frame === null ? 'n/a' : (getComputedStyle(frame).getPropertyValue('--dsha-safe-area-inset-top').trim() || 'unset')) +
        '  framePad ' + (frame === null ? 'n/a' : getComputedStyle(frame).paddingTop) + '  rightPanel ' + rightPanel(),
      'env(inset) ' + envInset() + '  vvOffsetTop ' + Math.round(window.visualViewport ? window.visualViewport.offsetTop : -1) +
        '  standalone ' + window.matchMedia('(display-mode: standalone)').matches +
        '  dsha ' + (typeof window.DSHA !== 'undefined'),
      'css ' + q('style[data-plugin-css*="mobile"]') + '  frame ' + !!frame,
      'previewCol ' + vis('[data-aionui-preview-col]') + '  explorerCol ' + vis('[data-aionui-explorer-col]'),
      'previewOpen ' + (frame ? frame.getAttribute('data-aionui-preview-open') : '?') +
        '  explorerOpen ' + (frame ? frame.getAttribute('data-aionui-explorer-open') : '?') +
        '  previewFull ' + (frame ? frame.getAttribute('data-mobile-preview-full') : '?'),
      'header ' + vis('[data-phase] header') + '  composer ' + q('textarea, [data-composer-input]'),
      'genui cards ' + document.querySelectorAll('[data-genui]').length + '  panel ' + q('[data-genui-panel]'),
      'phase ' + ((document.querySelector('[data-phase]') || {}).getAttribute ? document.querySelector('[data-phase]').getAttribute('data-phase') : '?'),
      'errs ' + (errors.slice(-5).join(' | ') || 'none'),
    ].join('\n');
  };
  const badgeText = document.createElement('pre');
  badgeText.style.cssText = 'margin:0;font:inherit;white-space:pre-wrap';
  badge.appendChild(badgeText);
  let paintRaf = 0;
  const paint = () => {
    paintRaf = 0;
    badgeText.textContent = read();
  };
  const schedulePaint = () => {
    if (paintRaf !== 0) return;
    paintRaf = requestAnimationFrame(paint);
  };
  paint();
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.target === badge || badge.contains(record.target)) continue;
      schedulePaint();
      return;
    }
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true });
  const timer = setInterval(paint, 1500);
  document.body.appendChild(badge);
  const marker = (sel) => {
    const el = document.querySelector(sel);
    if (el === null) return 'absent';
    const b = el.getBoundingClientRect();
    return Math.round(b.x) + ',' + Math.round(b.y) + ' ' + Math.round(b.width) + 'x' + Math.round(b.height);
  };
  const payload = () => [
    read(),
    'rects toggle ' + marker('[data-mobile-nav="toggle"]') + ' files ' + marker('[data-mobile-nav="files"]') +
      ' header ' + marker('[data-phase] header') + ' titleCluster ' + marker('[class*="_titleCluster"]'),
    'chips crea ' + marker('[class*="SVAs4q_"]') + ' team ' + marker('[data-team-action]') +
      ' model ' + marker('[class*="_7KE1Ra_trigger"]') + ' crumbs ' + marker('[class*="_crumbs"]') +
      ' crumbCurrent ' + marker('[class*="_crumbCurrent"]'),
    'ua ' + navigator.userAgent,
    'screen ' + screen.width + 'x' + screen.height + ' standalone ' + window.matchMedia('(display-mode: standalone)').matches,
    'vv ' + (window.visualViewport === null || typeof window.visualViewport === 'undefined'
      ? 'n/a'
      : Math.round(window.visualViewport.width) + 'x' + Math.round(window.visualViewport.height) + '@' + Math.round(window.visualViewport.offsetTop)),
  ].join('\n');
  const beacon = params.get('beacon') || 'http://127.0.0.1:3199/diag';
  const beaconTimer = setInterval(() => {
    fetch(beacon, { method: 'POST', mode: 'no-cors', body: payload() }).catch(() => {});
  }, 2000);
  cleanup = () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
    if (paintRaf !== 0) cancelAnimationFrame(paintRaf);
    observer.disconnect();
    clearInterval(timer);
    clearInterval(beaconTimer);
    badge.remove();
  };
  return () => {
    if (disposed) return;
    disposed = true;
    if (cleanup !== null) cleanup();
  };
}



