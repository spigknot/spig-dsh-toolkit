// effects-gestures.js — plain-JS port of the `Mobile` component gesture
// effects. Upstream: dsh-web-mobile/src/client/effects/gesture-guard.ts,
// sidebar-swipe.ts, subagent-chip-touch.ts, workspace-chip-toggle.ts,
// team-chip-toggle.ts, image-lightbox-zoom.ts. Inlined inside the
// scoped-factory IIFE of lib/client.js AFTER locales.js, platform.js,
// core.js and effects-shell.js: NO ESM import/export. Top-level
// const/function declarations only; every name here is prefixed or
// upstream-export-shaped so it cannot collide with platform.js/core.js.
//
// Scope already provided by earlier files (do NOT redeclare):
//   platform.js: MOBILE_QUERY, DESKTOP_QUERY, TOUCH_QUERY,
//     TABLET_TOUCH_QUERY, installMobileEffect, detectIosWebKit, findFrame,
//     getFrame, getDrawer, foreignModalOpen, onDrawerOpening, drawerOpening,
//     softKeyboardUp, releaseTextFocus, openDrawerAfterKeyboard,
//     VISIBLE_BAND_EVENT
//   core.js:     createReconcilerCore, mutationDirtyKey, MIN_SCALE,
//     MAX_SCALE, DOUBLE_TAP_SCALE, clampScale, identityZoom, zoomAround,
//     clampTranslation, pinchFactor, doubleTapTarget
//   effects-shell.js: createMobileReconciler, createDrawerLayerTask, ...
//
// Refactors vs upstream (behaviour preserved, structure adapted):
// - gesture-guard is a FACTORY: createGestureGuard() returns one isolated
//   guard { markStrokeLocked, clearStrokeLocked, isStrokeLocked,
//   markGestureConsumed, consumeIfGestured, isGestureConsumed }. The
//   sidebar swipe and the drawer-close overlay MUST share one guard per
//   apply (pass it via installSidebarSwipe/installOverlayInteractions
//   opts); there is no module-level guard singleton.
// - sidebar-swipe stroke state lives in a createSidebarSwipeCore() closure;
//   installSidebarSwipe(ctx, filesToggle, opts?) returns a disposer with
//   .guard/.closeDrawerAnimated/.core attached so drawer-close can route
//   its animated close through the same pending-commit state. The drawer
//   layer dim fade is injected (opts.fadeDimOut / opts.drawerLayerTask /
//   opts.reconciler.fadeDimOut / core.setFadeDimOut(fn)), never a module
//   hook variable.
// - Every install* returns a clean disposer removing all listeners,
//   observers, attributes and inline styles it added (hot-toggle safe).
//   image-lightbox-zoom listeners attach ONLY to the lightbox dialog node,
//   never to document.
// ---------------------------------------------------------------------------

/**
 * Breakpoint gate returning a real disposer (twin of the shell file's
 * helper, kept local so this file is self-contained in any concat order).
 * @param {Function} start () => (void|Function)
 * @param {string} [query] media query, defaults to MOBILE_QUERY
 * @returns {Function} disposer
 */
function gestureGateMobileEffect(start, query) {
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

/** Toggle the sidebar through ctx.layout / ctx.get('layout') when present. */
function gestureCtxToggleSidebar(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  let layout = ctx.layout && typeof ctx.layout === 'object' ? ctx.layout : null;
  if (!layout && typeof ctx.get === 'function') {
    try {
      const found = ctx.get('layout');
      if (found && typeof found === 'object') layout = found;
    } catch (e) {
      layout = null;
    }
  }
  if (layout && typeof layout.toggleSidebar === 'function') layout.toggleSidebar();
}

/** Register a task on a reconciler instance (any known face), else no-op. */
function gestureRegisterTask(reconciler, task) {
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

// ---------------------------------------------------------------------------
// gesture-guard.ts — FACTORY. Two signals between the swipe layer and every
// other document listener: the axis-lock flag (written at lock time, read
// on the release event itself) and consume marks (written at release,
// read by the synthetic click after it).
// ---------------------------------------------------------------------------

/** True when the value looks like a DOM node carrying an ancestor chain.
 *  Feature-detected (no instanceof Element) so the guard is testable
 *  without a DOM. */
function gestureGuardIsElementLike(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    'parentElement' in value &&
    value.parentElement !== undefined
  );
}

/**
 * Create one isolated gesture guard. Share one instance per apply between
 * installSidebarSwipe and installOverlayInteractions.
 * @returns {object} { markStrokeLocked, clearStrokeLocked, isStrokeLocked,
 *   markGestureConsumed(target, windowMs, upTo?), consumeIfGestured(event),
 *   isGestureConsumed(target), reset() }
 */
function createGestureGuard() {
  const consumed = new WeakMap();
  let strokeLocked = false;
  return {
    markStrokeLocked() {
      strokeLocked = true;
    },
    clearStrokeLocked() {
      strokeLocked = false;
    },
    isStrokeLocked() {
      return strokeLocked;
    },
    markGestureConsumed(target, windowMs, upTo) {
      const until = performance.now() + windowMs;
      if (!gestureGuardIsElementLike(target)) {
        if ((typeof target !== 'object' && typeof target !== 'function') || target === null) return;
        consumed.set(target, until);
        return;
      }
      let el = target;
      while (el !== null) {
        consumed.set(el, until);
        if (el === upTo) break;
        el = gestureGuardIsElementLike(el.parentElement) ? el.parentElement : null;
      }
    },
    consumeIfGestured(event) {
      const now = performance.now();
      const target = event.target;
      if (!gestureGuardIsElementLike(target)) {
        if ((typeof target !== 'object' && typeof target !== 'function') || target === null) return false;
        const until = consumed.get(target);
        if (until === undefined) return false;
        if (until <= now) {
          consumed.delete(target);
          return false;
        }
        return true;
      }
      let el = target;
      while (el !== null) {
        const until = consumed.get(el);
        if (until !== undefined) {
          if (until <= now) {
            consumed.delete(el);
          } else {
            return true;
          }
        }
        el = gestureGuardIsElementLike(el.parentElement) ? el.parentElement : null;
      }
      return false;
    },
    isGestureConsumed(target) {
      const until = consumed.get(target);
      if (until === undefined) return false;
      if (until <= performance.now()) {
        consumed.delete(target);
        return false;
      }
      return true;
    },
    reset() {
      strokeLocked = false;
    },
  };
}

// ---------------------------------------------------------------------------
// sidebar-swipe.ts (pure parts) — classifiers and geometry, no state.
// ---------------------------------------------------------------------------

const SIDEBAR_SWIPE_LOCK_PX = 8;
const SIDEBAR_SWIPE_OPEN_DISTANCE_RATIO = 0.16;
const SIDEBAR_SWIPE_CLOSE_DISTANCE_RATIO = 0.13;
const SIDEBAR_SWIPE_VELOCITY_WINDOW_MS = 60;
const SIDEBAR_SWIPE_OPEN_VELOCITY = 0.45;
const SIDEBAR_SWIPE_CLOSE_VELOCITY = 0.45;
const SIDEBAR_SWIPE_COOLDOWN_MS = 350;
const SIDEBAR_SWIPE_CONSUME_WINDOW_MS = 300;
const SIDEBAR_SWIPE_OPEN_FOLLOW_ARM_PX = 8;
const SIDEBAR_SWIPE_CLOSED_SLOT_PCT = 110;
const SIDEBAR_SWIPE_COMMIT_ANIM_MS = 280;
const SIDEBAR_SWIPE_OPEN_FOLLOW_BASE_PCT = 101;
const SIDEBAR_SWIPE_FILES_DISTANCE_RATIO = 0.16;
const SIDEBAR_SWIPE_FILES_VELOCITY = 0.45;
const SIDEBAR_SWIPE_FLOATING_WIDGET_MAX_PX = 200;

/**
 * Pure decision: what does this stroke do, given the drawer state?
 * @param {object} t thresholds { openDistanceRatio, closeDistanceRatio,
 *   openVelocity, closeVelocity, lockPx, viewportWidthPx, drawerOpen }
 * @param {object} m { dx, dy, velX } raw pointer deltas + recent velocity
 * @param {boolean} rtl mirrors X when true
 * @returns {string} 'open' | 'close' | 'none'
 */
function classifySwipe(t, m, rtl) {
  const dx = rtl ? -m.dx : m.dx;
  if (Math.abs(dx) <= t.lockPx) return 'none';
  if (Math.abs(dx) <= Math.abs(m.dy)) return 'none';
  if (t.drawerOpen) {
    const travel = Math.abs(dx);
    if (travel / t.viewportWidthPx >= t.closeDistanceRatio) return 'close';
    const velX = rtl ? -m.velX : m.velX;
    if ((velX > 0) !== (dx > 0)) return 'none';
    return Math.abs(velX) >= t.closeVelocity ? 'close' : 'none';
  }
  if (dx <= 0) return 'none';
  if (dx / t.viewportWidthPx >= t.openDistanceRatio) return 'open';
  const velX = rtl ? -m.velX : m.velX;
  return velX >= t.openVelocity ? 'open' : 'none';
}

/**
 * Pure decision for the files-panel gesture (mirror twin of classifySwipe).
 * @param {object} t { distanceRatio, velocity, lockPx, viewportWidthPx,
 *   panelOpen, drawerOpen, drawerCloseDistanceRatio? }
 * @param {object} m { dx, dy, velX }
 * @param {boolean} rtl
 * @returns {string} 'open' | 'close' | 'files' | 'none'
 */
function classifyFilesSwipe(t, m, rtl) {
  const dx = rtl ? -m.dx : m.dx;
  if (Math.abs(dx) <= t.lockPx) return 'none';
  if (Math.abs(dx) <= Math.abs(m.dy)) return 'none';
  const velX = rtl ? -m.velX : m.velX;
  if (dx < 0) {
    if (t.panelOpen || t.drawerOpen) return 'none';
    if (-dx / t.viewportWidthPx >= t.distanceRatio) return 'files';
    if ((velX > 0) !== (dx > 0)) return 'none';
    return -velX >= t.velocity ? 'files' : 'none';
  }
  if (t.drawerOpen) {
    const closeRatio = typeof t.drawerCloseDistanceRatio === 'number'
      ? t.drawerCloseDistanceRatio
      : t.distanceRatio;
    if (dx / t.viewportWidthPx >= closeRatio) return 'close';
    if (velX <= 0) return 'none';
    return velX >= t.velocity ? 'close' : 'none';
  }
  if (t.panelOpen) {
    if (dx / t.viewportWidthPx >= t.distanceRatio) return 'files';
    if ((velX > 0) !== (dx > 0)) return 'none';
    return velX >= t.velocity ? 'files' : 'none';
  }
  return 'none';
}

/** Recent-window instantaneous velocity (px/ms) from the last two
 *  in-window samples. Fewer than two in-window samples -> 0. */
function slidingVelocity(samples, windowMs, now) {
  const cutoff = now - windowMs;
  const inWindow = samples.filter((s) => s.t >= cutoff);
  if (inWindow.length < 2) return 0;
  const a = inWindow[inWindow.length - 2];
  const b = inWindow[inWindow.length - 1];
  const dt = b.t - a.t;
  if (dt <= 0) return 0;
  return (b.x - a.x) / dt;
}

/** Family owning a stroke begun while a panel is open: top-most open panel. */
function openStateStartMode(drawerOpen, panelOpen) {
  return !drawerOpen && panelOpen ? 'files' : 'drawer';
}

/** Family for a closed-state stroke: rightward-logical -> drawer, else files. */
function closedStateStrokeMode(rightward) {
  return rightward ? 'drawer' : 'files';
}

/** Pure follow mapping (px baseline reference semantics). */
function followTranslate(closedTx, dx, rtl, drawerOpen) {
  const dir = closedTx <= 0 ? -1 : 1;
  const slot = Math.abs(closedTx);
  const d = rtl ? -dx : dx;
  if (drawerOpen) {
    if (d >= 0) return null;
    return dir * Math.min(slot, -d) + 0;
  }
  if (d <= 0) return null;
  return dir * (slot - Math.min(slot, d)) + 0;
}

/** Pure open-direction follow: percentage-baseline transform string, or
 *  null when this sample has no follow. */
function followOpenTransform(travelPx, rtl) {
  const t = rtl ? -travelPx : travelPx;
  if (t <= 0) return null;
  return rtl
    ? 'translateX(max(0px, calc(' + SIDEBAR_SWIPE_OPEN_FOLLOW_BASE_PCT + '% - ' + t + 'px)))'
    : 'translateX(min(0px, calc(-' + SIDEBAR_SWIPE_OPEN_FOLLOW_BASE_PCT + '% + ' + t + 'px)))';
}

/** Pure walk: innermost genuinely horizontally scrollable chain node. */
function findHorizontalScroller(node) {
  let cur = node;
  while (cur !== null) {
    if (
      (cur.overflowX === 'auto' || cur.overflowX === 'scroll') &&
      cur.scrollWidth > cur.clientWidth + 1
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return null;
}

/** True when the host right-sidebar files panel is currently open. */
function filesPanelOpen() {
  const panel = document.querySelector('[data-sidebar-right-panel]');
  return panel !== null && panel.hasAttribute('data-sidebar-right-open');
}

/** Whether a live non-collapsed text selection owns the pointer stroke
 *  (document selection OR text-control element selection). */
function selectionOwnsStroke() {
  if (typeof window === 'undefined') return false;
  const sel = window.getSelection();
  if (sel !== null && !sel.isCollapsed) return true;
  if (typeof document === 'undefined') return false;
  const el = document.activeElement;
  if (el === null) return false;
  const tag = el.tagName;
  if (tag !== 'TEXTAREA' && tag !== 'INPUT') return false;
  try {
    const start = el.selectionStart;
    const end = el.selectionEnd;
    return typeof start === 'number' && typeof end === 'number' && start !== end;
  } catch (e) {
    return false;
  }
}

/** Named/virtual floating-widget root for a stroke target, or null.
 *  The named pet root is claimed first; anything else inside our own
 *  frame subtree is excluded; small fixed/absolute ancestors yield. */
function findFloatingWidget(target) {
  const pet = target.closest('.dsh-pet-root');
  if (pet !== null) return pet;
  if (target.closest('[data-mobile-nav="frame"]') !== null) return null;
  let el = target;
  while (el !== null) {
    if (el instanceof HTMLElement) {
      const cs = getComputedStyle(el);
      if (
        (cs.position === 'fixed' || cs.position === 'absolute') &&
        el.offsetWidth <= SIDEBAR_SWIPE_FLOATING_WIDGET_MAX_PX &&
        el.offsetHeight <= SIDEBAR_SWIPE_FLOATING_WIDGET_MAX_PX
      ) {
        return el;
      }
    }
    el = el.parentElement;
  }
  return null;
}

// ---------------------------------------------------------------------------
// sidebar-swipe.ts (stateful core) — FACTORY. All stroke state lives in
// this closure; one core per apply. install() attaches the document
// listeners (mobile-gated) and returns a disposer that removes them,
// cancels pending frames/timers and aborts any live stroke's styles.
// ---------------------------------------------------------------------------

/** Resolve the drawer-layer fade hook from install options. */
function gestureResolveFadeDimOut(opts) {
  if (!opts) return null;
  if (typeof opts.fadeDimOut === 'function') return opts.fadeDimOut;
  if (typeof opts.fade === 'function') return opts.fade;
  if (opts.drawerLayerTask && typeof opts.drawerLayerTask.fadeDimOut === 'function') {
    return opts.drawerLayerTask.fadeDimOut;
  }
  if (opts.drawerLayer && typeof opts.drawerLayer.fadeDimOut === 'function') {
    return opts.drawerLayer.fadeDimOut;
  }
  if (opts.reconciler && typeof opts.reconciler.fadeDimOut === 'function') {
    return opts.reconciler.fadeDimOut;
  }
  return null;
}

/** Resolve a shared gesture guard from install options. */
function gestureResolveGuard(opts) {
  if (!opts) return null;
  if (opts.guard && typeof opts.guard.consumeIfGestured === 'function') return opts.guard;
  if (opts.sidebar && opts.sidebar.guard) return opts.sidebar.guard;
  return null;
}

/**
 * Create one sidebar-swipe core.
 * @param {object} [opts] { guard, fadeDimOut, drawerLayerTask, reconciler,
 *   filesToggle } — all optional; filesToggle can also be given to install().
 * @returns {object} { guard, install(ctx, filesToggle), closeDrawerAnimated(ctx),
 *   setFadeDimOut(fn), dispose() }
 */
function createSidebarSwipeCore(opts) {
  const options = opts || {};
  const guard = gestureResolveGuard(options) || createGestureGuard();
  let fadeFn = gestureResolveFadeDimOut(options);
  let filesToggleFn = typeof options.filesToggle === 'function'
    ? options.filesToggle
    : function () { return false; };

  let trackingPointer = 0;
  let tracking = false;
  let samples = [];
  let startX = 0;
  let startY = 0;
  let lockDrawerOpen = false;
  let cooldownUntil = 0;
  let consumedEl = null;
  let followDrawer = null;
  let followEngaged = false;
  let strokeClosedTx = 0;
  let strokeRtl = false;
  let openFollowArmed = false;
  let openFollowRefused = false;
  let strokeMode = 'drawer';
  let coveredSettings = null;
  let lockFilesOpen = false;
  let cvDeferred = false;
  let armRevealRaf = 0;
  let pendingCommit = null;
  let installedCtx = null;

  const fadeDimOut = () => {
    if (fadeFn === null) return;
    try {
      fadeFn();
    } catch (e) {
      // a broken fade hook must never break the gesture commit
    }
  };
  const findDrawer = () => getDrawer();
  const drawerOpenNow = () => {
    const frame = getFrame();
    return frame !== null && !frame.hasAttribute('data-sidebar-collapsed');
  };
  const modalOpenNow = () =>
    (coveredSettings !== null && !drawerOpenNow()) || foreignModalOpen(coveredSettings);
  const takeoverActive = () =>
    document.documentElement.hasAttribute('data-dsh-taskboard-active') ||
    document.documentElement.hasAttribute('data-dsh-ssh-active') ||
    document.querySelector('[data-conversation-composer-overlay]') !== null;
  const onCooldown = () => performance.now() < cooldownUntil;
  const frameRtl = () => {
    const frame = getFrame();
    return frame !== null && getComputedStyle(frame).direction === 'rtl';
  };
  const chainFrom = (target) => {
    let node = null;
    let el = target;
    while (el !== null) {
      node = {
        parent: node,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        overflowX: getComputedStyle(el).overflowX,
      };
      el = el.parentElement;
    }
    return node;
  };
  const dragMarkYields = (event) => {
    if (document.documentElement.hasAttribute('data-mobile-nav-dragging')) return true;
    if (document.body && document.body.hasAttribute('data-mobile-nav-dragging')) return true;
    return (
      event.target instanceof Element &&
      event.target.closest('[data-mobile-nav-dragging]') !== null
    );
  };
  const floatingWidgetYields = (event) =>
    event.target instanceof Element && findFloatingWidget(event.target) !== null;

  const savedDrawerStyles = new WeakMap();
  const captureDrawerProp = (el, prop) => {
    let map = savedDrawerStyles.get(el);
    if (!map) {
      map = new Map();
      savedDrawerStyles.set(el, map);
    }
    if (!map.has(prop)) {
      map.set(prop, {
        value: el.style.getPropertyValue(prop),
        priority: el.style.getPropertyPriority(prop),
      });
    }
  };
  const restoreDrawerProp = (el, prop) => {
    const map = savedDrawerStyles.get(el);
    const prev = map?.get(prop);
    if (prev === undefined) return;
    map.delete(prop);
    if (prev.value !== '') {
      el.style.setProperty(prop, prev.value, prev.priority);
    } else {
      el.style.removeProperty(prop);
    }
  };
  const setDrawerProp = (el, prop, value, priority) => {
    captureDrawerProp(el, prop);
    el.style.setProperty(prop, value, priority);
  };

  const revealDrawerContent = () => {
    if (!cvDeferred) return;
    cvDeferred = false;
    if (followDrawer !== null) restoreDrawerProp(followDrawer, 'content-visibility');
    const el = findDrawer();
    if (el !== null && el !== followDrawer) restoreDrawerProp(el, 'content-visibility');
  };

  const startFollow = () => {
    followDrawer = null;
    followEngaged = false;
    openFollowArmed = false;
    openFollowRefused = false;
    strokeRtl = frameRtl();
    const drawer = findDrawer();
    if (drawer === null) return;
    if (!lockDrawerOpen) return;
    followDrawer = drawer;
    const slot = (drawer.getBoundingClientRect().width * SIDEBAR_SWIPE_CLOSED_SLOT_PCT) / 100;
    strokeClosedTx = strokeRtl ? slot : -slot;
  };

  const armOpenFollow = (ctx) => {
    if (openFollowArmed || openFollowRefused) return;
    const drawer = findDrawer();
    if (drawer === null || modalOpenNow() || takeoverActive()) {
      openFollowRefused = true;
      return;
    }
    followDrawer = drawer;
    followEngaged = true;
    setDrawerProp(drawer, 'transition', 'none', 'important');
    const pinned = followOpenTransform(0.0001, strokeRtl);
    setDrawerProp(
      drawer,
      'transform',
      pinned !== null ? pinned : 'translateX(-' + SIDEBAR_SWIPE_CLOSED_SLOT_PCT + '%)',
      'important',
    );
    setDrawerProp(drawer, 'content-visibility', 'hidden', 'important');
    cvDeferred = true;
    openFollowArmed = true;
    releaseTextFocus();
    drawerOpening();
    gestureCtxToggleSidebar(ctx);
    armRevealRaf = requestAnimationFrame(() => {
      armRevealRaf = requestAnimationFrame(() => {
        armRevealRaf = 0;
        revealDrawerContent();
      });
    });
  };

  const applyFollow = (ctx, dx) => {
    if (!tracking || strokeMode !== 'drawer') return;
    if (!lockDrawerOpen) {
      const travel = strokeRtl ? -dx : dx;
      if (!openFollowArmed) {
        if (travel < SIDEBAR_SWIPE_OPEN_FOLLOW_ARM_PX) return;
        armOpenFollow(ctx);
        if (!openFollowArmed) return;
      }
      const value = followOpenTransform(dx, strokeRtl);
      if (value === null) {
        if (followDrawer !== null) {
          setDrawerProp(
            followDrawer,
            'transform',
            'translateX(-' + SIDEBAR_SWIPE_CLOSED_SLOT_PCT + '%)',
            'important',
          );
        }
        return;
      }
      if (followDrawer !== null) setDrawerProp(followDrawer, 'transform', value, 'important');
      return;
    }
    if (followDrawer === null) return;
    const tx = followTranslate(strokeClosedTx, dx, strokeRtl, lockDrawerOpen);
    if (tx === null) {
      followEngaged = true;
      setDrawerProp(followDrawer, 'transition', 'none', 'important');
      setDrawerProp(followDrawer, 'transform', 'translateX(0px)', 'important');
      return;
    }
    followEngaged = true;
    setDrawerProp(followDrawer, 'transition', 'none', 'important');
    setDrawerProp(followDrawer, 'transform', 'translateX(' + tx + 'px)', 'important');
  };

  const releaseFollowStyles = () => {
    const el = followDrawer;
    if (!followEngaged || el === null) return;
    followEngaged = false;
    restoreDrawerProp(el, 'transition');
    restoreDrawerProp(el, 'transform');
  };

  function finishPendingCommit() {
    const pending = pendingCommit;
    if (pending === null) return;
    pendingCommit = null;
    if (pending.timer) window.clearTimeout(pending.timer);
    restoreDrawerProp(pending.el, 'transition');
    restoreDrawerProp(pending.el, 'transform');
    const frame = getFrame();
    if (frame !== null && !frame.hasAttribute('data-sidebar-collapsed')) {
      gestureCtxToggleSidebar(pending.ctx);
    }
  }

  function commitWithAnimation(ctx, el, targetTx) {
    const inFlight = pendingCommit;
    if (inFlight !== null && inFlight.el === el && inFlight.target === targetTx) return;
    finishPendingCommit();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      fadeDimOut();
      cooldownUntil = performance.now() + SIDEBAR_SWIPE_COOLDOWN_MS;
      pendingCommit = { el: el, ctx: ctx, timer: 0, target: targetTx };
      finishPendingCommit();
      return;
    }
    setDrawerProp(el, 'transition', 'transform ' + SIDEBAR_SWIPE_COMMIT_ANIM_MS + 'ms ease-in-out', 'important');
    if (el.style.getPropertyValue('transform') !== '') void el.getBoundingClientRect();
    setDrawerProp(el, 'transform', targetTx, 'important');
    fadeDimOut();
    cooldownUntil = performance.now() + SIDEBAR_SWIPE_COOLDOWN_MS;
    pendingCommit = {
      el: el,
      ctx: ctx,
      timer: window.setTimeout(finishPendingCommit, SIDEBAR_SWIPE_COMMIT_ANIM_MS + 40),
      target: targetTx,
    };
  }

  function commitFollowClose(ctx) {
    const el = followDrawer;
    followDrawer = null;
    followEngaged = false;
    if (el === null) {
      releaseFollowStyles();
      gestureCtxToggleSidebar(ctx);
      cooldownUntil = performance.now() + SIDEBAR_SWIPE_COOLDOWN_MS;
      return;
    }
    const target = strokeRtl
      ? 'translateX(' + SIDEBAR_SWIPE_CLOSED_SLOT_PCT + '%)'
      : 'translateX(-' + SIDEBAR_SWIPE_CLOSED_SLOT_PCT + '%)';
    commitWithAnimation(ctx, el, target);
  }

  function closeDrawerAnimated(ctx) {
    if (!drawerOpenNow()) return false;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    const drawer = findDrawer();
    if (drawer === null) return false;
    const target = frameRtl()
      ? 'translateX(' + SIDEBAR_SWIPE_CLOSED_SLOT_PCT + '%)'
      : 'translateX(-' + SIDEBAR_SWIPE_CLOSED_SLOT_PCT + '%)';
    commitWithAnimation(ctx, drawer, target);
    return true;
  }

  let attachTouchMoveHook = null;
  let detachTouchMoveHook = null;

  function resetStroke() {
    trackingPointer = 0;
    tracking = false;
    samples = [];
    strokeMode = 'drawer';
    coveredSettings = null;
    lockFilesOpen = false;
    guard.clearStrokeLocked();
    if (detachTouchMoveHook !== null) detachTouchMoveHook();
  }

  function abortStroke(ctx, immediate) {
    if (pendingCommit !== null) {
      if (immediate) finishPendingCommit();
      return;
    }
    const wasArmed = openFollowArmed;
    openFollowArmed = false;
    openFollowRefused = false;
    revealDrawerContent();
    if (wasArmed && ctx && followDrawer !== null && !immediate) {
      resetStroke();
      commitFollowClose(ctx);
      return;
    }
    releaseFollowStyles();
    resetStroke();
    if (wasArmed && ctx) {
      gestureCtxToggleSidebar(ctx);
      cooldownUntil = performance.now() + SIDEBAR_SWIPE_COOLDOWN_MS;
    }
  }

  const SWIPE_EXCLUDED_TARGET_SELECTOR =
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"], [role="menu"], [role="listbox"], [data-seat-panel], [data-team-panel], [data-trigger-menu], canvas, [draggable="true"]';

  const targetOwnsHorizontalGesture = (target) => {
    if (typeof target.closest === 'function') {
      if (target.closest(SWIPE_EXCLUDED_TARGET_SELECTOR) !== null) return true;
      const dialog = target.closest('[role="dialog"]');
      if (dialog !== null && dialog.closest('[class*="_sidebarCol"]') === null) return true;
    }
    const frame = getFrame();
    let el = target;
    while (el !== null && el !== frame && el !== document.body && el !== document.documentElement) {
      const ta = getComputedStyle(el).touchAction;
      if (ta === 'none' || (typeof ta === 'string' && /\bpan-x\b/.test(ta))) return true;
      el = el.parentElement;
    }
    return false;
  };

  function beginStroke(event) {
    if (onCooldown()) return false;
    if (!(event.target instanceof Element)) return false;
    const open = drawerOpenNow();
    // DSH 0.3 can portal Settings behind the drawer. Trust the initial hit
    // target, not a z-index or the moving pointer. Other dialogs still block.
    const onDrawer = open && (getDrawer()?.contains(event.target) ||
      (event.target.parentElement === getFrame() && event.target.matches('[data-mobile-nav="hit"][data-active]')));
    const settings = onDrawer
      ? document.querySelector('[role="dialog"][aria-modal="true"][data-shortcut-modal="settings"]')
      : null;
    if (foreignModalOpen(settings)) return false;
    if (takeoverActive()) return false;
    if (selectionOwnsStroke()) return false;
    if (dragMarkYields(event)) return false;
    if (floatingWidgetYields(event)) return false;
    if (targetOwnsHorizontalGesture(event.target)) return false;
    if (findHorizontalScroller(chainFrom(event.target)) !== null) return false;
    const panelOpen = filesPanelOpen();
    if (open || panelOpen) {
      const frame = getFrame();
      if (frame === null) return false;
      const rect = frame.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right) return false;
      if (event.clientY < rect.top || event.clientY > rect.bottom) return false;
      if (event.target.closest('[class*="sessionRow"] button') !== null) return false;
      strokeMode = openStateStartMode(open, panelOpen);
    } else {
      strokeMode = 'pending';
    }
    coveredSettings = settings;
    trackingPointer = event.pointerId;
    tracking = false;
    startX = event.clientX;
    startY = event.clientY;
    samples = [{ t: event.timeStamp, x: event.clientX }];
    if (attachTouchMoveHook !== null) attachTouchMoveHook();
    return true;
  }

  function tryLock(event, rtl) {
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SIDEBAR_SWIPE_LOCK_PX) return false;
    if (dragMarkYields(event) || floatingWidgetYields(event)) {
      resetStroke();
      return false;
    }
    if (Math.abs(dx) <= Math.abs(dy)) {
      resetStroke();
      return false;
    }
    tracking = true;
    lockDrawerOpen = drawerOpenNow();
    if (strokeMode === 'pending') {
      const rightward = rtl ? dx < 0 : dx > 0;
      strokeMode = closedStateStrokeMode(rightward);
    }
    if (strokeMode === 'files') {
      lockFilesOpen = filesPanelOpen();
      if (lockDrawerOpen) startFollow();
      guard.markStrokeLocked();
      return true;
    }
    guard.markStrokeLocked();
    startFollow();
    return true;
  }

  function pushSample(event) {
    samples.push({ t: event.timeStamp, x: event.clientX });
    const cutoff = event.timeStamp - SIDEBAR_SWIPE_VELOCITY_WINDOW_MS;
    let i = 0;
    while (i < samples.length - 1 && samples[i].t < cutoff) i += 1;
    if (i > 0) samples = samples.slice(i);
  }

  function markStrokeConsumedLocal(target) {
    guard.markGestureConsumed(target, SIDEBAR_SWIPE_CONSUME_WINDOW_MS, target);
    consumedEl = target;
  }

  function endStroke(ctx, event, rtl, viewportWidthPx) {
    const wasTracking = tracking;
    const armedOpen = openFollowArmed;
    openFollowArmed = false;
    openFollowRefused = false;
    const filesMode = strokeMode === 'files';
    const filesOpenAtLock = lockFilesOpen;
    const vel = slidingVelocity(samples, SIDEBAR_SWIPE_VELOCITY_WINDOW_MS, event.timeStamp);
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    const wasLockDrawerOpen = lockDrawerOpen;
    const modal = wasTracking && modalOpenNow();
    resetStroke();
    if (!wasTracking) {
      if (armedOpen) commitFollowClose(ctx);
      return;
    }
    const verdict = modal || (!armedOpen && onCooldown())
      ? 'none'
      : filesMode
        ? classifyFilesSwipe({
            distanceRatio: SIDEBAR_SWIPE_FILES_DISTANCE_RATIO,
            velocity: SIDEBAR_SWIPE_FILES_VELOCITY,
            lockPx: SIDEBAR_SWIPE_LOCK_PX,
            viewportWidthPx: viewportWidthPx,
            panelOpen: filesOpenAtLock,
            drawerOpen: wasLockDrawerOpen,
            drawerCloseDistanceRatio: SIDEBAR_SWIPE_CLOSE_DISTANCE_RATIO,
          }, { dx: dx, dy: dy, velX: vel }, rtl)
        : classifySwipe({
            openDistanceRatio: SIDEBAR_SWIPE_OPEN_DISTANCE_RATIO,
            closeDistanceRatio: SIDEBAR_SWIPE_CLOSE_DISTANCE_RATIO,
            openVelocity: SIDEBAR_SWIPE_OPEN_VELOCITY,
            closeVelocity: SIDEBAR_SWIPE_CLOSE_VELOCITY,
            lockPx: SIDEBAR_SWIPE_LOCK_PX,
            viewportWidthPx: viewportWidthPx,
            drawerOpen: wasLockDrawerOpen,
          }, { dx: dx, dy: dy, velX: vel }, rtl);
    revealDrawerContent();
    if (armedOpen) {
      if (verdict === 'open') {
        releaseFollowStyles();
        cooldownUntil = performance.now() + SIDEBAR_SWIPE_COOLDOWN_MS;
      } else {
        commitFollowClose(ctx);
      }
      if (event.target instanceof Element) markStrokeConsumedLocal(event.target);
      return;
    }
    if (!(event.target instanceof Element)) return;
    if (verdict === 'close') {
      markStrokeConsumedLocal(event.target);
      commitFollowClose(ctx);
      return;
    }
    releaseFollowStyles();
    if (verdict === 'open') {
      markStrokeConsumedLocal(event.target);
      gestureCtxToggleSidebar(ctx);
      cooldownUntil = performance.now() + SIDEBAR_SWIPE_COOLDOWN_MS;
    }
    if (verdict === 'files') {
      filesToggleFn();
      markStrokeConsumedLocal(event.target);
      cooldownUntil = performance.now() + SIDEBAR_SWIPE_COOLDOWN_MS;
    }
    if (filesMode && verdict === 'none') {
      markStrokeConsumedLocal(event.target);
    }
  }

  function install(ctx, filesToggle) {
    if (typeof filesToggle === 'function') filesToggleFn = filesToggle;
    installedCtx = ctx;
    const gateDispose = gestureGateMobileEffect(() => {
      if (typeof document === 'undefined') return undefined;
      const viewportWidth = () =>
        window.innerWidth || document.documentElement.clientWidth || 0;
      const onPointerDown = (event) => {
        consumedEl = null;
        guard.clearStrokeLocked();
        if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
        if (trackingPointer !== 0 && trackingPointer !== event.pointerId) {
          abortStroke(ctx, false);
          return;
        }
        beginStroke(event);
      };
      const onPointerMove = (event) => {
        if (event.pointerId !== trackingPointer) return;
        if (modalOpenNow() || takeoverActive()) {
          abortStroke(ctx, false);
          return;
        }
        if (!tracking) {
          if (selectionOwnsStroke()) {
            resetStroke();
            return;
          }
          if (tryLock(event, frameRtl())) {
            pushSample(event);
            applyFollow(ctx, event.clientX - startX);
          }
        } else {
          pushSample(event);
          applyFollow(ctx, event.clientX - startX);
        }
      };
      const onPointerUp = (event) => {
        if (event.pointerId !== trackingPointer) return;
        endStroke(ctx, event, frameRtl(), viewportWidth());
      };
      const onPointerCancel = (event) => {
        if (event.pointerId !== trackingPointer) return;
        abortStroke(ctx, false);
      };
      const onClick = (event) => {
        if (consumedEl === null) return;
        if (!(event.target instanceof Element)) return;
        const overlay = event.target.closest('[data-mobile-nav="hit"], [data-mobile-nav="fab"]');
        if (overlay !== null && !overlay.contains(consumedEl)) return;
        if (!guard.consumeIfGestured(event)) return;
        event.stopPropagation();
        event.preventDefault();
        consumedEl = null;
      };
      const onVisibility = () => {
        if (document.hidden) abortStroke(ctx, false);
      };
      const onTouchMove = (event) => {
        if (trackingPointer === 0) return;
        if (event.touches.length !== 1 || !event.cancelable || document.hidden) {
          abortStroke(ctx, false);
          return;
        }
        if (!tracking) return;
        event.preventDefault();
      };
      let touchMoveAttached = false;
      const attachTouchMove = () => {
        if (touchMoveAttached) return;
        touchMoveAttached = true;
        document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
      };
      const detachTouchMove = () => {
        if (!touchMoveAttached) return;
        touchMoveAttached = false;
        document.removeEventListener('touchmove', onTouchMove, { capture: true });
      };
      attachTouchMoveHook = attachTouchMove;
      detachTouchMoveHook = detachTouchMove;
      const onBlur = () => { abortStroke(ctx, false); };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('pointermove', onPointerMove, true);
      document.addEventListener('pointerup', onPointerUp, true);
      document.addEventListener('pointercancel', onPointerCancel, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('blur', onBlur);
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('pointermove', onPointerMove, true);
        document.removeEventListener('pointerup', onPointerUp, true);
        document.removeEventListener('pointercancel', onPointerCancel, true);
        document.removeEventListener('click', onClick, true);
        detachTouchMove();
        attachTouchMoveHook = null;
        detachTouchMoveHook = null;
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('blur', onBlur);
        if (armRevealRaf !== 0) {
          cancelAnimationFrame(armRevealRaf);
          armRevealRaf = 0;
        }
        abortStroke(ctx, true);
      };
    }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      gateDispose();
    };
    dispose.guard = guard;
    dispose.closeDrawerAnimated = closeDrawerAnimated;
    dispose.core = core;
    dispose.fadeDimOut = fadeDimOut;
    return dispose;
  }

  function disposeCore() {
    if (armRevealRaf !== 0) {
      cancelAnimationFrame(armRevealRaf);
      armRevealRaf = 0;
    }
    abortStroke(installedCtx, true);
    guard.clearStrokeLocked();
  }

  const core = {
    guard: guard,
    install: install,
    closeDrawerAnimated: closeDrawerAnimated,
    setFadeDimOut(fn) {
      fadeFn = typeof fn === 'function' ? fn : null;
    },
    fadeDimOut: fadeDimOut,
    dispose: disposeCore,
    abortStroke: abortStroke,
  };
  return core;
}

/** Alias factory name for discoverability (same isolated core). */
function createSidebarSwipe(opts) {
  return createSidebarSwipeCore(opts);
}

/**
 * Install the sidebar swipe gestures (mobile-gated) on a fresh core, or on
 * opts.core when given. @param {object} ctx client context
 * @param {Function} [filesToggle] files-panel toggle () => boolean
 * @param {object} [opts] { guard, fadeDimOut, drawerLayerTask, reconciler, core, filesToggle }
 * @returns {Function} disposer with .guard/.closeDrawerAnimated/.core/.fadeDimOut
 */
function installSidebarSwipe(ctx, filesToggle, opts) {
  const options = opts || {};
  const core = options.core && typeof options.core.install === 'function'
    ? options.core
    : createSidebarSwipeCore(options);
  if (typeof core.setFadeDimOut === 'function') {
    const fade = gestureResolveFadeDimOut(options);
    if (fade !== null) core.setFadeDimOut(fade);
  }
  const effectiveToggle = typeof filesToggle === 'function'
    ? filesToggle
    : (typeof options.filesToggle === 'function' ? options.filesToggle : undefined);
  return core.install(ctx, effectiveToggle);
}

/**
 * Standalone animated drawer close on a fresh ephemeral core (fallback for
 * bare upstream-style calls; prefer the install disposer's
 * .closeDrawerAnimated so pending-commit dedup is shared per apply).
 * @returns {boolean} true when the animated close was claimed
 */
function closeDrawerAnimated(ctx) {
  return createSidebarSwipeCore(null).closeDrawerAnimated(ctx);
}

// ---------------------------------------------------------------------------
// subagent-chip-touch.ts — lineage-count chip becomes tap-toggle on touch
// (keyboard path + swallow the follow-up click + suppress synthetic hover).
// ---------------------------------------------------------------------------

const SUBAGENT_CHIP_TRIGGER_SELECTOR =
  '[data-mobile-nav="frame"] button[class*="_trigger"][aria-haspopup="tree"][aria-expanded]:not([class*="_switcherTrigger"])';
const SUBAGENT_CHIP_HOVER_SUBTREE_SELECTOR = '[class*="l8Yn8G_root"], [class*="l8Yn8G_menu"]';
const SUBAGENT_CHIP_SWALLOW_WINDOW_MS = 800;
const SUBAGENT_CHIP_CLICK_GRACE_MS = 1000;
const SUBAGENT_CHIP_SWALLOWED_TYPES = [
  'mouseover',
  'mouseout',
  'mouseenter',
  'mouseleave',
  'pointerout',
  'pointerleave',
];

/** Lineage chip touch toggle, mobile-gated. @returns {Function} disposer */
function installSubagentChipTouch(ctx) {
  return gestureGateMobileEffect(() => {
    if (typeof document === 'undefined' || typeof PointerEvent === 'undefined') return undefined;
    let swallowUntil = 0;
    const armSwallowWindow = () => {
      swallowUntil = Date.now() + SUBAGENT_CHIP_SWALLOW_WINDOW_MS;
    };
    let toggledTrigger = null;
    let toggledUntil = 0;
    const isSubagentScopeTarget = (target) =>
      target instanceof Element &&
      (target.closest(SUBAGENT_CHIP_TRIGGER_SELECTOR) !== null ||
        target.closest(SUBAGENT_CHIP_HOVER_SUBTREE_SELECTOR) !== null);
    const onPointerUp = (event) => {
      if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
      const target = event.target;
      if (!isSubagentScopeTarget(target)) return;
      armSwallowWindow();
      const trigger = target.closest(SUBAGENT_CHIP_TRIGGER_SELECTOR);
      if (trigger === null) return;
      const open = trigger.getAttribute('aria-expanded') === 'true';
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: open ? 'Escape' : 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
      toggledTrigger = trigger;
      toggledUntil = Date.now() + SUBAGENT_CHIP_CLICK_GRACE_MS;
    };
    const onClick = (event) => {
      if (toggledTrigger === null) return;
      if (Date.now() >= toggledUntil) {
        toggledTrigger = null;
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(SUBAGENT_CHIP_TRIGGER_SELECTOR) !== toggledTrigger) return;
      toggledTrigger = null;
      event.stopPropagation();
    };
    const onAnyPointerActivity = (event) => {
      if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
      if (!isSubagentScopeTarget(event.target)) return;
      armSwallowWindow();
    };
    const swallowSyntheticHover = (event) => {
      if (Date.now() >= swallowUntil) return;
      if (!event.isTrusted) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest(SUBAGENT_CHIP_HOVER_SUBTREE_SELECTOR) === null) return;
      event.stopImmediatePropagation();
    };
    document.addEventListener('pointerdown', onAnyPointerActivity, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('click', onClick, true);
    for (const type of SUBAGENT_CHIP_SWALLOWED_TYPES) {
      document.addEventListener(type, swallowSyntheticHover, true);
    }
    return () => {
      document.removeEventListener('pointerdown', onAnyPointerActivity, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('click', onClick, true);
      for (const type of SUBAGENT_CHIP_SWALLOWED_TYPES) {
        document.removeEventListener(type, swallowSyntheticHover, true);
      }
    };
  }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
}

// ---------------------------------------------------------------------------
// workspace-chip-toggle.ts — second tap on the hero workspace chip closes
// (swallow the click that would re-open after the host's outside-close).
// ---------------------------------------------------------------------------

const WORKSPACE_CHIP_SELECTOR = '[class*="heroWorkspaceRow"] > button[aria-haspopup="menu"]';
const WORKSPACE_CHIP_OPEN_MENU_SELECTOR = '[role="menu"]';

/** Workspace chip re-tap close, mobile-gated. @returns {Function} disposer */
function installWorkspaceChipToggle(ctx) {
  return gestureGateMobileEffect(() => {
    if (typeof document === 'undefined') return undefined;
    let armed = null;
    const chipFrom = (target) =>
      target instanceof Element ? target.closest(WORKSPACE_CHIP_SELECTOR) : null;
    const onPointerDownCapture = (event) => {
      armed = null;
      const chip = chipFrom(event.target);
      if (chip === null) return;
      if (chip.getAttribute('aria-expanded') !== 'true') return;
      if (document.querySelector(WORKSPACE_CHIP_OPEN_MENU_SELECTOR) === null) return;
      armed = chip;
    };
    const onClickCapture = (event) => {
      const chip = armed;
      armed = null;
      if (chip === null || chipFrom(event.target) !== chip) return;
      event.stopPropagation();
    };
    document.addEventListener('pointerdown', onPointerDownCapture, true);
    document.addEventListener('click', onClickCapture, true);
    return () => {
      armed = null;
      document.removeEventListener('pointerdown', onPointerDownCapture, true);
      document.removeEventListener('click', onClickCapture, true);
    };
  }, typeof MOBILE_QUERY !== 'undefined' ? MOBILE_QUERY : undefined);
}

// ---------------------------------------------------------------------------
// team-chip-toggle.ts — second tap on the team chip closes by dispatching
// the host's own outside-pointerdown dismiss. Gated on TOUCH_QUERY (wide
// touch screens included, mouse-driven windows never).
// ---------------------------------------------------------------------------

const TEAM_CHIP_ROOT_SELECTOR = '[data-team-action]';
const TEAM_CHIP_TRIGGER_SELECTOR = '[data-team-action] > button[aria-haspopup="dialog"]';
const TEAM_CHIP_PANEL_SELECTOR = '[data-team-panel]';

/** Team chip re-tap close, touch-gated. @returns {Function} disposer */
function installTeamChipToggle(ctx) {
  return gestureGateMobileEffect(() => {
    if (typeof document === 'undefined') return undefined;
    let armed = null;
    const triggerFrom = (target) =>
      target instanceof Element ? target.closest(TEAM_CHIP_TRIGGER_SELECTOR) : null;
    const onPointerDownCapture = (event) => {
      armed = null;
      const trigger = triggerFrom(event.target);
      if (trigger === null) return;
      if (trigger.getAttribute('aria-expanded') !== 'true') return;
      if (document.querySelector(TEAM_CHIP_ROOT_SELECTOR) === null) return;
      if (document.querySelector(TEAM_CHIP_PANEL_SELECTOR) === null) return;
      armed = trigger;
    };
    const onClickCapture = (event) => {
      const trigger = armed;
      armed = null;
      if (trigger === null || triggerFrom(event.target) !== trigger) return;
      const panel = document.querySelector(TEAM_CHIP_PANEL_SELECTOR);
      if (panel !== null && typeof KeyboardEvent !== 'undefined') {
        panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      }
      if (document.querySelector(TEAM_CHIP_PANEL_SELECTOR) !== null && typeof PointerEvent !== 'undefined') {
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
      }
      event.stopPropagation();
    };
    document.addEventListener('pointerdown', onPointerDownCapture, true);
    document.addEventListener('click', onClickCapture, true);
    return () => {
      armed = null;
      document.removeEventListener('pointerdown', onPointerDownCapture, true);
      document.removeEventListener('click', onClickCapture, true);
    };
  }, typeof TOUCH_QUERY !== 'undefined' ? TOUCH_QUERY : undefined);
}

// ---------------------------------------------------------------------------
// image-lightbox-zoom.ts — image pinch/pan/double-tap zoom. Listeners attach
// ONLY to the lightbox dialog node (never document). Math from core.js
// (identityZoom, clampTranslation, pinchFactor, zoomAround, doubleTapTarget).
// ---------------------------------------------------------------------------

/** Reconciler task face for lightbox zoom (all state in this closure). */
function createImageLightboxZoomTask() {
  let root = null;
  let image = null;
  let zoom = identityZoom();
  const pointers = new Map();
  let pan = null;
  let pinch = null;
  let lastTap = null;

  const viewport = () => ({
    width: window.innerWidth,
    height: window.innerHeight,
  });
  let savedRootAttr = null;
  let savedImageStyles = null;
  const findLightbox = () => {
    if (!document.body) return null;
    const candidates = document.body.querySelectorAll(':scope > [role="dialog"][aria-modal="true"]');
    for (const candidate of candidates) {
      if (!(candidate instanceof HTMLElement)) continue;
      if (candidate.querySelector('form, input, textarea, select') !== null) continue;
      if (candidate.querySelectorAll('button, a[href]').length > 2) continue;
      const found = candidate.querySelector(':scope > :first-child > img');
      if (found instanceof HTMLImageElement) return { root: candidate, image: found };
    }
    return null;
  };
  const clearImage = () => {
    if (image === null) return;
    if (savedImageStyles !== null) {
      image.style.transform = savedImageStyles.transform;
      image.style.transformOrigin = savedImageStyles.transformOrigin;
      image.style.willChange = savedImageStyles.willChange;
      savedImageStyles = null;
    } else {
      image.style.transform = '';
      image.style.transformOrigin = '';
      image.style.willChange = '';
    }
    image = null;
  };
  const detach = () => {
    if (root !== null) {
      root.removeEventListener('pointerdown', onPointerDown);
      root.removeEventListener('pointermove', onPointerMove);
      root.removeEventListener('pointerup', onPointerUp);
      root.removeEventListener('pointercancel', onPointerCancel);
      root.removeEventListener('gesturestart', onGestureStart);
      root.removeEventListener('touchmove', onTouchMove);
      if (root.getAttribute('data-mobile-nav') === 'image-lightbox') {
        if (savedRootAttr !== null) {
          root.setAttribute('data-mobile-nav', savedRootAttr);
        } else {
          root.removeAttribute('data-mobile-nav');
        }
      }
      savedRootAttr = null;
    }
    clearImage();
    pointers.clear();
    pan = null;
    pinch = null;
    lastTap = null;
    zoom = identityZoom();
    root = null;
  };
  const baseCentre = () => {
    if (image === null) return { x: 0, y: 0 };
    const rect = image.getBoundingClientRect();
    return { x: rect.left + rect.width / 2 - zoom.x, y: rect.top + rect.height / 2 - zoom.y };
  };
  const paint = () => {
    if (image === null) return;
    image.style.transform = 'translate3d(' + zoom.x + 'px, ' + zoom.y + 'px, 0) scale(' + zoom.scale + ')';
  };
  const startPinch = () => {
    const points = Array.from(pointers.values());
    const first = points[0];
    const second = points[1];
    if (first === undefined || second === undefined) return;
    const startMid = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
    const centre = baseCentre();
    pinch = {
      startSpan: { x: second.x - first.x, y: second.y - first.y },
      startMid: startMid,
      startZoom: { scale: zoom.scale, x: zoom.x, y: zoom.y },
      anchor: { x: startMid.x - centre.x, y: startMid.y - centre.y },
    };
    pan = null;
  };
  const onPointerDown = (event) => {
    if (event.pointerType === 'mouse') return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size >= 2) {
      startPinch();
      return;
    }
    pan = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: zoom.x,
      originY: zoom.y,
      moved: false,
      startedOnImage: event.target === image,
    };
  };
  const onPointerMove = (event) => {
    if (!pointers.has(event.pointerId)) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.set(event.pointerId, point);
    if (pointers.size >= 2) {
      if (pinch === null) {
        startPinch();
        return;
      }
      const points = Array.from(pointers.values());
      const first = points[0];
      const second = points[1];
      if (first === undefined || second === undefined) return;
      const mid = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
      const factor = pinchFactor(pinch.startSpan, { x: second.x - first.x, y: second.y - first.y });
      const scaled = zoomAround(pinch.startZoom, factor, pinch.anchor);
      zoom = clampTranslation({
        scale: scaled.scale,
        x: scaled.x + (mid.x - pinch.startMid.x),
        y: scaled.y + (mid.y - pinch.startMid.y),
      }, viewport());
      paint();
      return;
    }
    if (pan === null || pan.pointerId !== event.pointerId || !pan.startedOnImage) return;
    const dx = point.x - pan.startX;
    const dy = point.y - pan.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) pan.moved = true;
    zoom = clampTranslation({ scale: zoom.scale, x: pan.originX + dx, y: pan.originY + dy }, viewport());
    paint();
  };
  const onPointerUp = (event) => {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size >= 2) {
      startPinch();
      return;
    }
    if (pointers.size === 1) {
      const remaining = Array.from(pointers.entries())[0];
      pinch = null;
      pan = null;
      if (remaining !== undefined) {
        pan = {
          pointerId: remaining[0],
          startX: remaining[1].x,
          startY: remaining[1].y,
          originX: zoom.x,
          originY: zoom.y,
          moved: true,
          startedOnImage: true,
        };
      }
      return;
    }
    const tap = pan;
    pan = null;
    pinch = null;
    if (tap === null || tap.pointerId !== event.pointerId || !tap.startedOnImage || tap.moved) {
      lastTap = null;
      return;
    }
    const at = Date.now();
    if (
      lastTap !== null &&
      at - lastTap.at <= 320 &&
      Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) <= 28
    ) {
      zoom = clampTranslation(doubleTapTarget(zoom), viewport());
      lastTap = null;
      paint();
      return;
    }
    lastTap = { at: at, x: event.clientX, y: event.clientY };
  };
  const onPointerCancel = (event) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) {
      pan = null;
      lastTap = null;
    }
  };
  const onGestureStart = (event) => {
    event.preventDefault();
  };
  const onTouchMove = (event) => {
    if (event.touches.length > 1) event.preventDefault();
  };
  const attach = (nextRoot, nextImage) => {
    root = nextRoot;
    image = nextImage;
    zoom = identityZoom();
    pointers.clear();
    pan = null;
    pinch = null;
    lastTap = null;
    savedRootAttr = root.getAttribute('data-mobile-nav');
    savedImageStyles = {
      transform: image.style.transform,
      transformOrigin: image.style.transformOrigin,
      willChange: image.style.willChange,
    };
    root.setAttribute('data-mobile-nav', 'image-lightbox');
    image.style.transformOrigin = '50% 50%';
    image.style.willChange = 'transform';
    root.addEventListener('pointerdown', onPointerDown);
    root.addEventListener('pointermove', onPointerMove);
    root.addEventListener('pointerup', onPointerUp);
    root.addEventListener('pointercancel', onPointerCancel);
    root.addEventListener('gesturestart', onGestureStart);
    root.addEventListener('touchmove', onTouchMove, { passive: false });
  };
  return {
    name: 'image-lightbox-zoom',
    scopes: ['*'],
    ensure: () => {
      const found = findLightbox();
      if (found === null) {
        detach();
        return;
      }
      if (root === found.root) {
        if (image !== found.image) {
          clearImage();
          image = found.image;
          zoom = identityZoom();
          image.style.transformOrigin = '50% 50%';
          image.style.willChange = 'transform';
        }
        return;
      }
      detach();
      attach(found.root, found.image);
    },
    dispose: () => {
      detach();
    },
  };
}

/** Register the lightbox zoom task on `reconciler` (fresh owned instance
 *  when omitted). @returns {Function} disposer */
function installImageLightboxZoom(ctx, reconciler) {
  let rec = reconciler;
  let owned = false;
  if (!rec && typeof createMobileReconciler === 'function') {
    rec = createMobileReconciler(ctx || null);
    owned = true;
  }
  const remove = gestureRegisterTask(rec, createImageLightboxZoomTask());
  return () => {
    remove();
    if (owned && rec && typeof rec.deactivateReconciler === 'function') {
      rec.deactivateReconciler();
    }
  };
}


