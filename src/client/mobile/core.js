// core.js — plain-JS port of the `Mobile` component pure core layer.
// Upstream: dsh-web-mobile/src/client/core/ (12 modules, concatenated):
//   attachment-mention-core.ts, composer-clearance.ts, css-rules.ts,
//   icon-compat.ts, image-zoom-core.ts, layout-compat.ts,
//   plugin-card-tap-core.ts, prototype-focus-shadow.ts,
//   question-fullscreen.ts, raf-scheduler.ts, reconciler-core.ts,
//   sessions-compat.ts
// plus src/client/components/file-share-core.ts.
// tools/file-transfer/client-mobile.mjs was checked: it is a bundle string
// transformer with NO pure helpers of its own, so nothing was copied from it
// except its deliverFile nativeShare semantics (see file-share section).
// This file is inlined inside an IIFE/factory by scripts/build.mjs: NO ESM
// import/export. Top-level const/function/class declarations only. Private
// helpers that could collide across upstream modules are prefixed
// (attachmentIsRecord, cssRules*, fileShare*, focusShadow*, ...). Exported
// upstream names are preserved verbatim. NO references to any other
// toolkit component.

// ---------------------------------------------------------------------------
// raf-scheduler.ts — one coalesced frame callback
// ---------------------------------------------------------------------------

function createRafScheduler(raf, caf) {
  let pending = 0;
  let queued = false;
  return {
    schedule(fn) {
      if (queued) return;
      queued = true;
      pending = raf(() => {
        queued = false;
        fn();
      });
    },
    cancel() {
      if (!queued) return;
      caf(pending);
      queued = false;
    },
  };
}

// ---------------------------------------------------------------------------
// reconciler-core.ts — DOM-free reconciler engine (ZERO imports upstream)
// IMPORTANT: this section has NO module-level mutable state. Every call to
// createReconcilerCore() creates fresh closure state (registry, active set,
// dirty keys, pending frame), so each apply(ctx) in the effects layer gets
// an independent instance; deactivate() cancelling `pending` cancels the
// pending rAF via the injected frame request's cancel function.
// ---------------------------------------------------------------------------

/** Tree-change key: sentinel for a childList record (anywhere in the tree). */
const TREE_MUTATION_SCOPE = '*';

/** Text-change key: one characterData record (text rewritten in place). */
const TEXT_MUTATION_SCOPE = 'characterData';

/**
 * Map one observer record onto the dirty key it dirties: attribute records
 * route by attribute name, text records to TEXT_MUTATION_SCOPE, tree records
 * to TREE_MUTATION_SCOPE. Fail-open: unnamed attribute records and unknown
 * record types widen to the tree sentinel (extra wakeups, never missed ones).
 * @param {{type: string, attributeName: string|null}} record
 */
function mutationDirtyKey(record) {
  if (record.type === 'attributes') {
    return record.attributeName === null ? TREE_MUTATION_SCOPE : record.attributeName;
  }
  return record.type === 'characterData' ? TEXT_MUTATION_SCOPE : TREE_MUTATION_SCOPE;
}

/**
 * Create one reconciler core instance. All state is closure-local.
 * @param {{requestFrame: (flush: () => void) => () => void,
 *          onError?: (taskName: string, error: unknown, phase: string) => void}} options
 *   requestFrame schedules `flush` on the next frame and returns a cancel
 *   for a still-pending frame (injected so the core stays DOM-free).
 */
function createReconcilerCore(options) {
  const onError = options.onError || ((taskName, error, phase) => {
    console.error(
      '[dsh-web-mobile] reconciler task ' + taskName + (phase === 'dispose' ? ' dispose' : '') + ' failed',
      error,
    );
  });
  const registered = new Set();
  let active = null;
  let dirty = new Set();
  let forceAll = false;
  let pending = null;

  const runEnsure = (task) => {
    try {
      task.ensure();
    } catch (error) {
      onError(task.name, error, 'ensure');
    }
  };
  const runDispose = (task) => {
    try {
      task.dispose();
    } catch (error) {
      onError(task.name, error, 'dispose');
    }
  };

  const flush = () => {
    if (pending !== null) {
      pending();
      pending = null;
    }
    if (active === null) {
      dirty.clear();
      forceAll = false;
      return;
    }
    // Snapshot and clear BEFORE running tasks: a task that calls note() from
    // inside ensure() must leave its key dirty for the next pass.
    const keys = dirty;
    const all = forceAll;
    dirty = new Set();
    forceAll = false;
    if (all) {
      for (const task of active) runEnsure(task);
    } else if (keys.size > 0) {
      for (const task of active) {
        const scopes = task.scopes;
        if (scopes === undefined || scopes.some((key) => keys.has(key))) runEnsure(task);
      }
    }
  };

  const schedule = () => {
    if (pending !== null) return;
    pending = options.requestFrame(() => {
      pending = null;
      flush();
    });
  };

  const register = (task) => {
    registered.add(task);
    if (active !== null) {
      active.add(task);
      runEnsure(task);
    }
    return () => {
      registered.delete(task);
      // Ownership check: the disposer is idempotent and only disposes a task
      // that is actually active (no double-dispose, no stale-disposer hits).
      if (active !== null && active.delete(task)) runDispose(task);
    };
  };

  const activate = () => {
    if (active !== null) return;
    active = new Set(registered);
    forceAll = true;
    flush();
  };

  const deactivate = () => {
    // Cancel any pending frame first, then dispose every active task.
    if (pending !== null) {
      pending();
      pending = null;
    }
    dirty.clear();
    forceAll = false;
    if (active !== null) {
      const snapshot = active;
      active = null;
      for (const task of snapshot) runDispose(task);
    }
  };

  return {
    get size() {
      return registered.size;
    },
    register: register,
    activate: activate,
    deactivate: deactivate,
    note(keys) {
      for (const key of keys) dirty.add(key);
      schedule();
    },
    flush: flush,
  };
}

// ---------------------------------------------------------------------------
// image-zoom-core.ts — DOM-free math for the image lightbox zoom.
// Conventions: x/y are CSS translate values in the image's own coordinate
// space; transform-origin is 50% 50%, so a centre-relative point p lands at
// (x + s*p, y + s*p); an "anchor" is such a centre-relative point; scale is
// clamped to [MIN_SCALE, MAX_SCALE]; at MIN_SCALE the image is centred.
// ---------------------------------------------------------------------------

const MIN_SCALE = 1;
const MAX_SCALE = 4;
const DOUBLE_TAP_SCALE = 2.5;

/** Clamp a raw scale factor into the supported range (NaN collapses to 1:1). */
function clampScale(n) {
  if (Number.isNaN(n)) return MIN_SCALE;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, n));
}

/** The neutral 1:1 state. A fresh object every call: callers may hold it. */
function identityZoom() {
  return { scale: MIN_SCALE, x: 0, y: 0 };
}

/**
 * Scale by `factor` while keeping `anchor` (centre-relative) at the same
 * screen position: x' + s'*p = x + s*p. Clamping to MIN_SCALE recentres.
 */
function zoomAround(state, factor, anchor) {
  if (!Number.isFinite(factor) || factor <= 0) return Object.assign({}, state);
  if (!(state.scale > 0)) return identityZoom();
  const nextScale = clampScale(state.scale * factor);
  if (nextScale === MIN_SCALE) return identityZoom();
  const ratio = nextScale / state.scale;
  return {
    scale: nextScale,
    x: anchor.x - (anchor.x - state.x) * ratio,
    y: anchor.y - (anchor.y - state.y) * ratio,
  };
}

/** Keep a zoomed image from being dragged off its viewport. */
function clampTranslation(state, viewport) {
  const scale = clampScale(state.scale);
  if (scale === MIN_SCALE) return identityZoom();
  const width = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 0;
  const height = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 0;
  const boundX = ((scale - 1) * width) / 2;
  const boundY = ((scale - 1) * height) / 2;
  const x = Number.isFinite(state.x) ? Math.min(boundX, Math.max(-boundX, state.x)) : 0;
  const y = Number.isFinite(state.y) ? Math.min(boundY, Math.max(-boundY, state.y)) : 0;
  return { scale: scale, x: x, y: y };
}

/** Ratio between two pinch spans (each p2 - p1); degenerate spans return 1. */
function pinchFactor(prev, next) {
  const from = Math.hypot(prev.x, prev.y);
  const to = Math.hypot(next.x, next.y);
  if (from === 0) return 1;
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 1;
  return to / from;
}

/** The double-tap step: 1:1 zooms to DOUBLE_TAP_SCALE, anything else resets. */
function doubleTapTarget(state) {
  return state.scale <= MIN_SCALE ? { scale: DOUBLE_TAP_SCALE, x: 0, y: 0 } : identityZoom();
}

// ---------------------------------------------------------------------------
// composer-clearance.ts — pure geometry + marker hysteresis (no DOM).
// Answers "how many px of the composer seat sit outside the visible band":
// (1) covered by the opaque header, (2) below the visible band. Fail-open:
// an unverified model returns 0 (the status quo costs nothing).
// ---------------------------------------------------------------------------

/** Scroll-channel drift before the screen-space model counts as unverified. */
const SCROLL_CHANNEL_TOLERANCE_PX = 24;

/** Occlusion is only real from 1px on (sub-pixel overlap is rounding). */
const TIGHT_ENTER_PX = 1;

/**
 * Pixels of the composer seat the user cannot see, 0 when not trusted.
 * @param {{visibleHeight: number, headerBottom: number, seatHeight: number,
 *          seatBottom: number, scrollY: number, offsetTop: number}} band
 */
function composerOccludedPx(band) {
  const visibleHeight = band.visibleHeight;
  const headerBottom = band.headerBottom;
  const seatHeight = band.seatHeight;
  const seatBottom = band.seatBottom;
  const scrollY = band.scrollY;
  const offsetTop = band.offsetTop;
  const values = [visibleHeight, headerBottom, seatHeight, seatBottom, scrollY, offsetTop];
  for (const value of values) {
    if (!Number.isFinite(value)) return 0;
  }
  if (Math.abs(scrollY - offsetTop) > SCROLL_CHANNEL_TOLERANCE_PX) return 0;
  const visible = Math.max(0, visibleHeight);
  const seatTop = Math.max(0, visible - Math.max(0, seatHeight));
  const underHeader = Math.max(0, headerBottom - seatTop);
  const belowBand = Math.max(0, seatBottom - visible);
  return underHeader + belowBand;
}

/** Hysteresis: enter on a real overlap, leave only when occlusion is gone. */
function nextComposerTight(previous, occludedPx) {
  if (!Number.isFinite(occludedPx)) return false;
  return previous ? occludedPx > 0 : occludedPx >= TIGHT_ENTER_PX;
}

// ---------------------------------------------------------------------------
// question-fullscreen.ts — ask-question card fullscreen band (pure geometry).
// ---------------------------------------------------------------------------

/** The host card's own height ceiling: max-height min(60vh, 520px). */
const HOST_CARD_HEIGHT_RATIO = 0.6;
const HOST_CARD_HEIGHT_CAP_PX = 520;

/** Gap kept between the answer field and the card body's edges. */
const ANSWER_FIELD_MARGIN_PX = 8;

// Upstream private `USELESS`, prefixed (shared zero band; never mutated).
const QUESTION_BAND_USELESS = { reservePx: 0, bandPx: 0 };

/**
 * The fullscreen band: the visible strip between header bottom and composer
 * top, minus what the card does not own. Fail-open: a wrong 0 means "keep
 * the host's own min(60vh, 520px)".
 * @param {{visibleHeight: number, headerHeight: number, frameBottom: number,
 *          seatBottom: number, framePadding: number}} input
 * @returns {{reservePx: number, bandPx: number}}
 */
function questionBandPx(input) {
  const visibleHeight = input.visibleHeight;
  const headerHeight = input.headerHeight;
  const frameBottom = input.frameBottom;
  const seatBottom = input.seatBottom;
  const framePadding = input.framePadding;
  const values = [visibleHeight, headerHeight, frameBottom, seatBottom, framePadding];
  for (const value of values) {
    if (!Number.isFinite(value)) return QUESTION_BAND_USELESS;
  }
  if (visibleHeight <= 0 || headerHeight < 0) return QUESTION_BAND_USELESS;
  const belowSeatPx = Math.max(0, visibleHeight - seatBottom);
  const belowFramePx = Math.max(0, seatBottom - frameBottom);
  const reservePx = belowSeatPx + belowFramePx + Math.max(0, framePadding);
  const bandPx = Math.max(0, visibleHeight - headerHeight - reservePx);
  return { reservePx: reservePx, bandPx: bandPx };
}

/** The host's own ceiling for the same viewport; 0 when unreadable. */
function hostCardHeightPx(visibleHeight) {
  if (!Number.isFinite(visibleHeight) || visibleHeight <= 0) return 0;
  return Math.min(visibleHeight * HOST_CARD_HEIGHT_RATIO, HOST_CARD_HEIGHT_CAP_PX);
}

/**
 * Whether the fullscreen marker is on. `requested === false` always wins;
 * entering needs proof fullscreen adds room; leaving only happens when the
 * measurement becomes unusable (hysteresis against keyboard shrink frames).
 */
function nextQuestionFull(previous, requested, bandPx, hostDefaultPx) {
  if (!requested) return false;
  if (!Number.isFinite(bandPx) || bandPx <= 0) return false;
  if (previous) return true;
  if (!Number.isFinite(hostDefaultPx) || hostDefaultPx <= 0) return true;
  return bandPx > hostDefaultPx;
}

/**
 * Where the card body has to scroll so the answer field is inside its visible
 * box again, or the current scrollTop when nothing needs to move. The visible
 * box is the body box intersected with the visual viewport when provided.
 * @param {{fieldTop: number, fieldBottom: number, bodyTop: number,
 *          bodyBottom: number, scrollTop: number, scrollHeight: number,
 *          clientHeight: number, visibleTop?: number, visibleBottom?: number}} view
 */
function answerFieldScrollTop(view) {
  const fieldTop = view.fieldTop;
  const fieldBottom = view.fieldBottom;
  const bodyTop = view.bodyTop;
  const bodyBottom = view.bodyBottom;
  const scrollTop = view.scrollTop;
  const scrollHeight = view.scrollHeight;
  const clientHeight = view.clientHeight;
  const visibleTop = view.visibleTop;
  const visibleBottom = view.visibleBottom;
  const values = [fieldTop, fieldBottom, bodyTop, bodyBottom, scrollTop, scrollHeight, clientHeight];
  for (const value of values) {
    if (!Number.isFinite(value)) return scrollTop;
  }
  const top = visibleTop === undefined || !Number.isFinite(visibleTop) ? bodyTop : Math.max(bodyTop, visibleTop);
  const bottom =
    visibleBottom === undefined || !Number.isFinite(visibleBottom) ? bodyBottom : Math.min(bodyBottom, visibleBottom);
  if (bottom - top < 1) return scrollTop;
  const max = Math.max(0, scrollHeight - clientHeight);
  const room = Math.max(0, bottom - top);
  const margin = Math.min(ANSWER_FIELD_MARGIN_PX, room / 2);
  let next = scrollTop;
  if (fieldTop < top + margin) next = scrollTop - (top + margin - fieldTop);
  else if (fieldBottom > bottom - margin) next = scrollTop + (fieldBottom - (bottom - margin));
  return Math.min(Math.max(next, 0), max);
}

// ---------------------------------------------------------------------------
// attachment-mention-core.ts — DOM-free half of the "this turn's attachments"
// @ source: host-shape normalization, candidate building, query filtering,
// pick parsing and model serialization of one chip. ZERO imports upstream.
// ---------------------------------------------------------------------------

/** Source name: routing key the composer uses to find our codec at submit. */
const ATTACHMENT_SOURCE = 'mobile-nav-attachments';

/** Group display order (negative: above the long file listing group). */
const ATTACHMENT_SOURCE_ORDER = -10;

/** Version tag inside the opaque ref. (Upstream private REF_VERSION, prefixed.) */
const ATTACHMENT_REF_VERSION = 1;

// Upstream private `isRecord`, prefixed.
function attachmentIsRecord(value) {
  return typeof value === 'object' && value !== null;
}

/** Ordered draft attachment ids from one input-state snapshot. */
function draftAttachmentIdsOf(state) {
  if (!attachmentIsRecord(state)) return [];
  const ids = Array.isArray(state.attachmentIds) ? state.attachmentIds : [];
  return ids.filter((id) => typeof id === 'string');
}

/**
 * Normalize host draft descriptors ({kind, id, file}) into plain records.
 * `uploads` is the optional host fileUploads snapshot ({[id]: {status}}).
 */
function normalizeDraftAttachments(descriptors, uploads) {
  if (!Array.isArray(descriptors)) return [];
  const out = [];
  for (const raw of descriptors) {
    if (!attachmentIsRecord(raw) || typeof raw.id !== 'string') continue;
    const kind = raw.kind === 'image' || raw.kind === 'file' ? raw.kind : undefined;
    if (kind === undefined) continue;
    const file = attachmentIsRecord(raw.file) ? raw.file : undefined;
    const name = file && typeof file.name === 'string' ? file.name : '';
    const size = file && typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : undefined;
    const upload =
      attachmentIsRecord(uploads) && attachmentIsRecord(uploads[raw.id]) ? uploads[raw.id] : undefined;
    const status =
      upload && (upload.status === 'uploading' || upload.status === 'ready' || upload.status === 'error')
        ? upload.status
        : undefined;
    const entry = { id: raw.id, kind: kind, name: name };
    if (size !== undefined) entry.bytes = size;
    if (kind === 'file' && status !== undefined) entry.status = status;
    out.push(entry);
  }
  return out;
}

/** Compact byte size for the row description. */
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

/** Pick-time refs for the whole rail: ordinal + ambiguity need every sibling. */
function buildRefs(attachments) {
  const counts = new Map();
  for (const a of attachments) counts.set(a.name, (counts.get(a.name) || 0) + 1);
  return attachments.map((a, index) => ({
    v: ATTACHMENT_REF_VERSION,
    id: a.id,
    kind: a.kind,
    name: a.name,
    ordinal: index + 1,
    ambiguous: a.name === '' || (counts.get(a.name) || 0) > 1,
  }));
}

// Upstream private `labelOf`, prefixed.
function attachmentLabelOf(ref, copy) {
  return ref.name === '' ? copy.unnamed(ref.ordinal) : ref.name;
}

/** Whether one attachment survives the live query. Drilled/path-shaped
 *  queries belong to the @file browser, so the section stays out of them. */
function matchesQuery(name, query, drilled) {
  if (drilled || query.includes('/')) return false;
  const q = query.trim().toLowerCase();
  return q === '' || name.toLowerCase().includes(q);
}

/** Menu rows for the current rail. Prefix matches rank before infix ones. */
function buildCandidates(attachments, query, drilled, copy) {
  const q = query.trim().toLowerCase();
  const rows = [];
  const refs = buildRefs(attachments);
  for (let index = 0; index < refs.length; index += 1) {
    const ref = refs[index];
    const attachment = attachments[index];
    if (attachment === undefined) continue;
    const label = attachmentLabelOf(ref, copy);
    if (!matchesQuery(label, query, drilled)) continue;
    const parts = [attachment.kind === 'image' ? copy.kindImage : copy.kindFile];
    if (attachment.bytes !== undefined) parts.push(formatBytes(attachment.bytes));
    if (attachment.status === 'uploading') parts.push(copy.uploading);
    else if (attachment.status === 'error') parts.push(copy.failed);
    rows.push({
      rank: q !== '' && label.toLowerCase().startsWith(q) ? 0 : 1,
      index: index,
      row: {
        name: label,
        description: parts.join(' · '),
        icon: 'file',
        section: copy.section,
        value: JSON.stringify(ref),
      },
    });
  }
  rows.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return rows.map((entry) => entry.row);
}

/** Decode a ref string (candidate value or chip ref); undefined when foreign. */
function parseRef(value) {
  if (typeof value !== 'string') return undefined;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (e) {
    return undefined;
  }
  if (!attachmentIsRecord(parsed) || parsed.v !== ATTACHMENT_REF_VERSION) return undefined;
  const id = parsed.id;
  const kind = parsed.kind;
  const name = parsed.name;
  const ordinal = parsed.ordinal;
  const ambiguous = parsed.ambiguous;
  if (typeof id !== 'string' || (kind !== 'file' && kind !== 'image') || typeof name !== 'string') return undefined;
  if (typeof ordinal !== 'number' || !Number.isInteger(ordinal) || ordinal < 1 || typeof ambiguous !== 'boolean') {
    return undefined;
  }
  return { v: ATTACHMENT_REF_VERSION, id: id, kind: kind, name: name, ordinal: ordinal, ambiguous: ambiguous };
}

/** Clipboard / persistence projection: `@mention:name` (or `@mention:#n`). */
function clipboardTextOf(ref, copy) {
  return `@${copy.mention}:${ref.name === '' ? `#${ref.ordinal}` : ref.name}`;
}

/** Turn one menu pick into the insert outcome; undefined for a foreign value. */
function insertForPick(value, copy) {
  const ref = parseRef(value);
  if (ref === undefined) return undefined;
  return {
    source: ATTACHMENT_SOURCE,
    ref: JSON.stringify(ref),
    label: attachmentLabelOf(ref, copy),
    appearance: 'file',
    clipboardText: clipboardTextOf(ref, copy),
  };
}

/**
 * Model form of one chip, mirroring the host's own identity rendering
 * (`[attachment: File "report.pdf"]`); the `#n` ordinal is added only when
 * the name alone is ambiguous. English on purpose: model-facing, locale-free.
 */
function serializeRef(ref) {
  const parsed = parseRef(ref);
  if (parsed === undefined) throw new Error(`${ATTACHMENT_SOURCE}: unrecognized attachment reference`);
  const kind = parsed.kind === 'image' ? 'Image' : 'File';
  const named = parsed.name === '' ? kind : `${kind} ${JSON.stringify(parsed.name)}`;
  return parsed.ambiguous ? `[attachment #${parsed.ordinal}: ${named}]` : `[attachment: ${named}]`;
}

// ---------------------------------------------------------------------------
// plugin-card-tap-core.ts — whole-card tap decision for the plugin manager.
// 'open' = forward the tap to the card's open button; 'ignore' = let the
// host / the hit control handle it (never double-trigger, never steal).
// ---------------------------------------------------------------------------

function decidePluginCardTap(target) {
  if (target.insideOpen) return 'ignore';
  if (target.onInteractive) return 'ignore';
  return 'open';
}

// ---------------------------------------------------------------------------
// prototype-focus-shadow.ts — shared focus interception on
// HTMLInputElement.prototype.focus, with ownership-aware restoration.
// Hardened port of upstream:
//  - every guard installs a layer on the shared per-owner stack
//    (installFocusLayer), so guards on the same prototype compose instead
//    of overwriting each other — in any mount/flip/dispose order;
//  - disposal is idempotent per layer and splices only that layer out;
//  - the original descriptor is restored exactly once, only when the LAST
//    layer is removed;
//  - restoration is exact: the captured own-property descriptor is put back
//    verbatim, or the own property is deleted when there was none — and only
//    while the installed value is still our dispatch wrapper (a foreign
//    replacement is left untouched instead of being clobbered);
//  - install failures (non-configurable, non-extensible, defineProperty
//    throwing, no DOM) return a no-op disposer and register no layer.
// ---------------------------------------------------------------------------

const focusLayerStacks = new WeakMap();

/**
 * Install one focus layer on a prototype through the shared per-owner stack.
 * Layers dispatch top-down: handler(element, options, next) either calls
 * next() to continue to the layer below (or the captured original), or
 * returns without calling it to swallow the focus. Removing any layer
 * splices it out of the chain; removing the last layer restores the exact
 * original descriptor (or deletes the own property when focus was inherited),
 * and only while the installed value is still our dispatch wrapper — a
 * foreign replacement is never clobbered. This makes independent guards
 * (shadowFocus rules, the focus gesture guard) safe in any arm/dispose
 * order across viewport flips: no guard can resurrect another's wrapper.
 * @param {object} owner prototype object carrying `focus`
 * @param {(element: object, options: object, next: () => void) => void} handler
 * @returns {() => void} idempotent layer disposer
 */
function installFocusLayer(owner, handler) {
  if (owner === null || owner === undefined || typeof owner.focus !== 'function') {
    return function () {};
  }
  let stack = focusLayerStacks.get(owner);
  if (stack === undefined) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, 'focus');
    const previous = owner.focus;
    if (
      typeof previous !== 'function' ||
      (descriptor && descriptor.configurable === false) ||
      (!descriptor && !Object.isExtensible(owner))
    ) {
      return function () {};
    }
    stack = { layers: [], descriptor: descriptor, previous: previous, wrapper: null };
    const dispatch = function focus(options) {
      const layers = stack.layers;
      if (layers.length === 0) return stack.previous.call(this, options);
      const invoke = (index, self, opts) => {
        if (index < 0) return stack.previous.call(self, opts);
        return layers[index].handler.call(self, self, opts, () => invoke(index - 1, self, opts));
      };
      return invoke(layers.length - 1, this, options);
    };
    try {
      Object.defineProperty(owner, 'focus', {
        configurable: true,
        writable: true,
        enumerable: descriptor ? descriptor.enumerable : false,
        value: dispatch,
      });
    } catch (e) {
      return function () {};
    }
    stack.wrapper = dispatch;
    focusLayerStacks.set(owner, stack);
  }
  const layer = { handler: handler };
  stack.layers.push(layer);
  let disposed = false;
  return function disposeFocusLayer() {
    if (disposed) return;
    disposed = true;
    const index = stack.layers.indexOf(layer);
    if (index >= 0) stack.layers.splice(index, 1);
    if (stack.layers.length > 0) return;
    focusLayerStacks.delete(owner);
    const current = Object.getOwnPropertyDescriptor(owner, 'focus');
    if (!current || current.value !== stack.wrapper) return;
    try {
      if (stack.descriptor) Object.defineProperty(owner, 'focus', stack.descriptor);
      else delete owner.focus;
    } catch (e) {
      // An externally frozen wrapper is transparent once its layers are gone.
    }
  };
}

/**
 * Guard input focus: while the returned disposer is live, elements for which
 * shouldSkip(element) is true ignore focus() calls.
 * @param {(element: object) => boolean} shouldSkip
 * @returns {() => void} idempotent disposer
 */
function shadowFocus(shouldSkip) {
  if (typeof HTMLInputElement === 'undefined') return function () {};
  return installFocusLayer(HTMLInputElement.prototype, function (element, options, next) {
    if (shouldSkip(element)) return;
    return next();
  });
}

// ---------------------------------------------------------------------------
// css-rules.ts — DOM-free stylesheet reader for source-level guards.
// NOT a CSS engine: at-rule conditions are dropped (rules inside @media are
// reported with their own selector), @keyframes steps and @import statements
// are dropped, only type / [class*="…"] / :has(<tag>) arms are checkable,
// combinators are dropped, and only the `font-size` longhand is read.
// Private upstream names are prefixed cssRules* / CSS_RULES_*.
// ---------------------------------------------------------------------------

const CSS_RULES_COMMENT = /\/\*[\s\S]*?\*\//g;
/** Keyframe steps (`from`, `50%`) are not selectors; two brace levels deep. */
const CSS_RULES_KEYFRAMES = /@(?:-webkit-)?keyframes\b[^{]*\{(?:[^{}]|\{[^{}]*\})*\}/gi;
/** `@import …;` / `@layer a, b;` leave no block but would land in the next prelude. */
const CSS_RULES_AT_STATEMENT = /@[a-z-]+[^{};]*;/gi;
/** Innermost `prelude { body }` pairs — bodies are brace-free CSS. */
const CSS_RULES_BLOCK = /([^{}]*)\{([^{}]*)\}/g;

/** Selector/body pairs from a stylesheet string, at every nesting level. */
function findRuleBlocks(css) {
  const source = css
    .replace(CSS_RULES_COMMENT, ' ')
    .replace(CSS_RULES_KEYFRAMES, ' ')
    .replace(CSS_RULES_AT_STATEMENT, ' ');
  const blocks = [];
  for (const match of source.matchAll(CSS_RULES_BLOCK)) {
    const selector = (match[1] === undefined ? '' : match[1]).trim().replace(/\s+/g, ' ');
    if (selector === '' || selector.startsWith('@')) continue;
    blocks.push({ selector: selector, body: (match[2] === undefined ? '' : match[2]).trim() });
  }
  return blocks;
}

const CSS_RULES_COMBINATOR = new Set(['>', '+', '~']);
const CSS_RULES_NOT_GROUP = /:not\((?:[^()]|\([^()]*\))*\)/g;
const CSS_RULES_HAS_TAG = /:has\(\s*([a-z][a-z0-9]*)\s*\)/g;
const CSS_RULES_CLASS_FRAGMENT = /\[\s*class\*=\s*["']?([^"'\]\s]+)["']?\s*\]/g;
const CSS_RULES_HAS_CLASS_FRAGMENT = /\[\s*class\*=/
const CSS_RULES_TYPE_SELECTOR = /^[a-z][a-z0-9]*/

/** One compound selector per whitespace-separated token, combinators dropped. */
function cssRulesTokensOf(arm) {
  return arm
    .replace(CSS_RULES_NOT_GROUP, '')
    // Never split inside a `(…)` or `[…]` group (wrapped long class arms).
    .split(/\s+(?![^()]*\))(?![^\[]*\])/)
    .filter((token) => token !== '' && !CSS_RULES_COMBINATOR.has(token));
}

/** Whether the descriptor can falsify this token at all (type / [class*=…]). */
function cssRulesIsCheckable(token) {
  return CSS_RULES_TYPE_SELECTOR.test(token) || CSS_RULES_HAS_CLASS_FRAGMENT.test(token);
}

function cssRulesMatchesToken(token, el, below) {
  const type = token.match(CSS_RULES_TYPE_SELECTOR);
  if (type !== null && (type[0] === undefined ? '' : type[0]) !== el.tag) return false;
  const classes = el.classes || [];
  for (const fragment of token.matchAll(CSS_RULES_CLASS_FRAGMENT)) {
    const needle = fragment[1] === undefined ? '' : fragment[1];
    if (!classes.some((cls) => cls.includes(needle))) return false;
  }
  // `:has(p)` approximated as "a later element on the described path is a p".
  for (const has of token.matchAll(CSS_RULES_HAS_TAG)) {
    const tag = has[1] === undefined ? '' : has[1];
    if (!below.some((descendant) => descendant.tag === tag)) return false;
  }
  return true;
}

function cssRulesMatchesChain(tokens, index, path, from) {
  if (index === tokens.length) return true;
  const token = tokens[index] === undefined ? '' : tokens[index];
  for (let i = from; i < path.length; i += 1) {
    const el = path[i];
    if (el === undefined) continue;
    if (cssRulesMatchesToken(token, el, path.slice(i + 1)) && cssRulesMatchesChain(tokens, index + 1, path, i + 1)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether `el`'s described path (ancestors outermost-first, then itself) can
 * satisfy the selector. Uncheckable leading tokens (frame marker,
 * :first-child, bare [data-…]) describe ancestors above the described path
 * and are dropped; an arm whose subject (rightmost token) is uncheckable is
 * unavailable.
 */
function matchesSelectorText(selector, el) {
  const path = (el.ancestors || []).slice().reverse().concat([el]);
  const arms = selector.split(/,(?![^()]*\))/);
  for (const arm of arms) {
    const tokens = cssRulesTokensOf(arm);
    while (tokens.length > 1 && !cssRulesIsCheckable(tokens[0] === undefined ? '' : tokens[0])) tokens.shift();
    const subject = tokens[tokens.length - 1];
    if (subject === undefined || !cssRulesIsCheckable(subject)) continue;
    if (cssRulesMatchesChain(tokens, 0, path, 0)) return true;
  }
  return false;
}

/** Keywords that resolve against another rule instead of pinning a size. */
const CSS_RULES_SIZE_KEYWORD = /^(?:inherit|unset|revert|revert-layer)$/i;

/**
 * The `font-size` a stylesheet declares for the family `el` stands for, with
 * the selector that declared it, or null. Throws when matching rules disagree.
 */
function fontSizeFor(css, el) {
  const hits = [];
  for (const block of findRuleBlocks(css)) {
    if (!matchesSelectorText(block.selector, el)) continue;
    const declared = block.body.match(/font-size:\s*([^;]+)/);
    if (declared === null) continue;
    const value = (declared[1] === undefined ? '' : declared[1]).trim();
    if (CSS_RULES_SIZE_KEYWORD.test(value.replace(/\s*!important\s*$/, ''))) continue;
    hits.push({ value: value, selector: block.selector });
  }
  if (hits.length === 0) return null;
  const values = new Set(hits.map((hit) => hit.value));
  if (values.size > 1) {
    throw new Error(`conflicting font-size for fixture: ${Array.from(values).join(' | ')}`);
  }
  return hits[0] === undefined ? null : hits[0];
}

// ---------------------------------------------------------------------------
// layout-compat.ts — structural probe for the host panel-selection API.
// DOM-free and dependency-free; inert (null) instead of throwing on hosts
// without `selectPanel`.
// ---------------------------------------------------------------------------

/**
 * The "leave the panel" action, or null when the host has no panel-selection
 * API at all (rc.6). @param {unknown} layout `ctx.layout` as handed to the plugin.
 */
function panelSelectorOf(layout) {
  if (typeof layout !== 'object' || layout === null) return null;
  const select = layout.selectPanel;
  if (typeof select !== 'function') return null;
  return function () {
    select.call(layout, null);
  };
}

// ---------------------------------------------------------------------------
// sessions-compat.ts — structural reads of the host sessions service.
// ---------------------------------------------------------------------------

/** The current session id: the main-view-retained session in the snapshot. */
function currentSessionIdOf(list) {
  if (typeof list !== 'object' || list === null) return undefined;
  const byId = list.byId;
  for (const key in byId) {
    const summary = byId[key];
    if (summary === undefined) continue;
    const mainView = summary.retainedBy ? summary.retainedBy.mainView : undefined;
    if (typeof mainView === 'number' && mainView > 0 && typeof summary.id === 'string') return summary.id;
  }
  return undefined;
}

/** How many times an unanswered delete request is re-checked against the list. */
const DELETE_VERIFY_ATTEMPTS = 4;

/** Delay between two re-checks of the session list. */
const DELETE_VERIFY_INTERVAL_MS = 350;

/**
 * Decide whether a session delete landed even though no HTTP response
 * arrived: re-read the list (via injected deps) a bounded number of times
 * and only conclude failure when the id survives every attempt.
 * @param {{listed: () => boolean, refresh?: () => Promise<void>,
 *          sleep: (ms: number) => Promise<void>, attempts?: number,
 *          intervalMs?: number}} deps
 */
async function verifySessionDeleted(deps) {
  const attempts = deps.attempts === undefined ? DELETE_VERIFY_ATTEMPTS : deps.attempts;
  const intervalMs = deps.intervalMs === undefined ? DELETE_VERIFY_INTERVAL_MS : deps.intervalMs;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if (deps.refresh) await deps.refresh();
    } catch (e) {
      // A failed refresh is not an answer; the snapshot below still is.
    }
    if (!deps.listed()) return true;
    if (attempt + 1 < attempts) await deps.sleep(intervalMs);
  }
  return !deps.listed();
}

// ---------------------------------------------------------------------------
// icon-compat.ts (+ IconShare/Toast required by the toolkit port) — host
// icons are resolved BY NAME at runtime via the enclosing `require`, wrapped
// in try/catch. Host >=0.2.2-rc.1 only exposes `IconXxxOutlineRegular`; the
// candidates below keep older/alternate spellings as extra probes. When a
// name is absent (or the primitives module cannot be required at all), an
// inline SVG React fallback (React.createElement, NO JSX) is used instead of
// throwing "Element type is invalid" and taking down the whole tree; Toast
// falls back to a safe no-op component rendering null.
// Host icon shape: (props: {size?: number, className?: string}) => element|null
// ---------------------------------------------------------------------------

// Resolve React for the SVG fallbacks: prefer the injected require, then the
// enclosing require, then a global React. Returns null when unavailable.
function mobileResolveReact(req) {
  const candidates = [];
  if (typeof req === 'function') candidates.push(req);
  if (typeof require === 'function') candidates.push(require);
  for (const fn of candidates) {
    try {
      const r = fn('react');
      if (r && typeof r.createElement === 'function') return r;
    } catch (e) {
      // fall through to the next candidate / global
    }
  }
  const g = globalThis.React;
  return g && typeof g.createElement === 'function' ? g : null;
}

// Build an SVG icon component from [tag, attrs] path entries (no JSX).
function makeMobileSvgIcon(req, displayName, paths) {
  const iconFn = function (props) {
    const React = mobileResolveReact(req);
    if (!React) return null;
    const p = props || {};
    const size = typeof p.size === 'number' && p.size > 0 ? p.size : 24;
    const attrs = {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    };
    if (p.className) attrs.className = p.className;
    const children = paths.map((entry, i) => {
      const childProps = Object.assign({}, entry[1]);
      childProps.key = displayName + '-' + i;
      return React.createElement(entry[0], childProps);
    });
    return React.createElement('svg', attrs, children);
  };
  iconFn.displayName = displayName;
  return iconFn;
}

// Safe no-op Toast fallback: renders nothing, never throws.
function mobileToastFallback() {
  return null;
}
mobileToastFallback.displayName = 'Toast';

/**
 * Resolve the host UI primitives icons + Toast through `req` (the enclosing
 * factory require when omitted). Never throws: missing module/names degrade
 * to the inline SVG / no-op fallbacks above.
 * @param {(id: string) => unknown} [req] require function
 * @returns {{IconPanelLeft: Function, IconFolderOpen: Function,
 *            IconPaperclip: Function, IconShare: Function, Toast: Function}}
 */
function resolveMobileUiPrimitives(req) {
  const requireFn =
    typeof req === 'function' ? req : typeof require === 'function' ? require : null;
  let primitives = null;
  if (requireFn) {
    try {
      primitives = requireFn('@deepseek-ai/dsh-client-ui-primitives');
    } catch (e) {
      primitives = null;
    }
  }
  const pick = (names, fallback) => {
    if (primitives) {
      for (const name of names) {
        const found = primitives[name];
        if (found !== undefined && found !== null) return found;
      }
    }
    return fallback;
  };
  return {
    IconPanelLeft: pick(
      ['IconPanelLeftOutlineRegular', 'IconPanelLeftOutline16', 'IconPanelLeft'],
      makeMobileSvgIcon(requireFn, 'IconPanelLeft', [
        ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }],
        ['path', { d: 'M9 3v18' }],
      ]),
    ),
    IconFolderOpen: pick(
      ['IconFolderOpenOutlineRegular', 'IconFolderOpenOutline16', 'IconFolderOpen'],
      makeMobileSvgIcon(requireFn, 'IconFolderOpen', [
        ['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }],
        ['path', { d: 'M3 13h18' }],
      ]),
    ),
    IconPaperclip: pick(
      ['IconPaperclipOutlineRegular', 'IconPaperclipOutline16', 'IconPaperclip'],
      makeMobileSvgIcon(requireFn, 'IconPaperclip', [
        [
          'path',
          { d: 'm21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48' },
        ],
      ]),
    ),
    IconShare: pick(
      ['IconShareOutlineRegular', 'IconShareOutline16', 'IconShare', 'IconShare2OutlineRegular'],
      makeMobileSvgIcon(requireFn, 'IconShare', [
        ['circle', { cx: 18, cy: 5, r: 3 }],
        ['circle', { cx: 6, cy: 12, r: 3 }],
        ['circle', { cx: 18, cy: 19, r: 3 }],
        ['path', { d: 'M8.59 13.51l6.83 3.98' }],
        ['path', { d: 'M15.41 6.51l-6.82 3.98' }],
      ]),
    ),
    Toast: pick(['Toast'], mobileToastFallback),
  };
}

// Top-level resolved icons: uses the enclosing factory `require` when the
// build inlines this file inside `(require) => { ... }`, else fallbacks.
const mobileUiPrimitives = resolveMobileUiPrimitives(typeof require === 'function' ? require : undefined);
const IconPanelLeft = mobileUiPrimitives.IconPanelLeft;
const IconFolderOpen = mobileUiPrimitives.IconFolderOpen;
const IconPaperclip = mobileUiPrimitives.IconPaperclip;
const IconShare = mobileUiPrimitives.IconShare;
const Toast = mobileUiPrimitives.Toast;

// ---------------------------------------------------------------------------
// file-share-core.ts (src/client/components/) — how a workspace file's bytes
// are read (windowed host Remote reads until EOF) and delivered (system
// share sheet when the platform can share files, plain download otherwise).
// DOM-free, import-free; platform seams are injected deps.
// tools/file-transfer/client-mobile.mjs check: that file only stamps string
// replacements onto a prebuilt bundle (native bridge shareFile, renamed
// legacy buttons, control injection). It defines NO pure helpers to port.
// Its one load-bearing semantic is absorbed below in deliverFile: an
// explicit nativeShare is a deliberate destination — cancellation is silent,
// but a share failure must throw, never silently become a download.
// ---------------------------------------------------------------------------

/** Above this size the share sheet is skipped and the file is downloaded instead. */
const SHARE_MAX_BYTES = 50 * 1024 * 1024;

/** Above this size nothing is read at all (upstream private READ_MAX_BYTES). */
const FILE_SHARE_READ_MAX_BYTES = 200 * 1024 * 1024;

/** One ranged read; well under the host's default 2 MiB per-call window cap. */
const CHUNK_BYTES = 1024 * 1024;

/** A share-flow failure carrying its stable code: 'too-large'|'not-found'|'read-failed'. */
class FileShareError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = 'FileShareError';
  }
}

// Upstream private `remoteFailure`, prefixed.
function fileShareRemoteFailure(error) {
  const code = (error && error.code) || '';
  if (code === 'workspace-file/too-large') return new FileShareError('too-large', (error && error.message) || code);
  if (code === 'workspace-file/not-found' || code === 'workspace-file/not-regular-file') {
    return new FileShareError('not-found', (error && error.message) || code);
  }
  return new FileShareError('read-failed', (error && error.message) || code || 'read failed');
}

/**
 * Read a whole file in windows until EOF, via the injected bound ranged read
 * `read(path, {offset, length}, signal) => Promise<{ok:true,value}|{ok:false,error}>`.
 * The first window also reports the file size (`bytes`), so an oversized file
 * is refused after one small read. An abort rejects with the signal's reason.
 * @returns {Promise<{parts: Uint8Array[], size: number}>}
 */
async function readWholeFile(read, path, signal, chunk, max) {
  const chunkBytes = chunk === undefined ? CHUNK_BYTES : chunk;
  const maxBytes = max === undefined ? FILE_SHARE_READ_MAX_BYTES : max;
  const parts = [];
  let offset = 0;
  for (;;) {
    signal.throwIfAborted();
    const result = await read(path, { offset: offset, length: chunkBytes }, signal);
    signal.throwIfAborted();
    if (!result.ok) throw fileShareRemoteFailure(result.error);
    const data = result.value.data;
    const eof = result.value.eof;
    const bytes = result.value.bytes;
    if (bytes !== undefined && bytes > maxBytes) {
      throw new FileShareError('too-large', `${path}: ${bytes} bytes exceed the ${maxBytes} byte share cap`);
    }
    // Copy into a fresh ArrayBuffer-backed view (the payload may be a view
    // over a larger transport buffer; Blob parts want ArrayBuffer views).
    parts.push(new Uint8Array(data));
    offset += data.length;
    if (offset > maxBytes) throw new FileShareError('too-large', `${path}: more than ${maxBytes} bytes`);
    // An empty window with eof unset would loop forever; treat it as the end.
    if (eof || data.length === 0) break;
  }
  return { parts: parts, size: offset };
}

/** Whether a rejection is the user dismissing the share sheet. */
function isAbortError(error) {
  return typeof error === 'object' && error !== null && error.name === 'AbortError';
}

/**
 * Whether this platform can deliver a file to another app at all (honest
 * button labelling: a press that can only download must not say "share").
 * A surface probe, not a per-file canShare call. An explicit nativeShare
 * bridge counts as shareable (client-mobile.mjs semantics).
 * @param {{canShare?: Function, share?: Function, download: Function,
 *          nativeShare?: boolean, shareMax?: number}} deps
 */
function canShareFiles(deps) {
  if (deps.nativeShare) return deps.share !== undefined;
  return deps.share !== undefined && deps.canShare !== undefined;
}

/**
 * Deliver one file: the system share sheet when the platform can share it,
 * otherwise a download. A dismissed sheet (AbortError) is a silent cancel;
 * any other share rejection still delivers via the download route — EXCEPT
 * an explicit nativeShare, which throws instead (see header note).
 * @param {{name: string, size: number}} file
 * @param {{canShare?: Function, share?: Function, download: Function,
 *          nativeShare?: boolean, shareMax?: number}} deps
 * @returns {Promise<{kind: string, reason?: string}>}
 */
async function deliverFile(file, deps) {
  // Explicit native bridge share (client-mobile.mjs): a deliberate
  // destination. Cancellation is silent; failure throws — never a download.
  if (deps.nativeShare && deps.share !== undefined) {
    try {
      await deps.share({ files: [file], title: file.name });
      return { kind: 'shared' }; // chooser opened; no recipient-delivery claim
    } catch (error) {
      if (isAbortError(error)) return { kind: 'cancelled' };
      throw error;
    }
  }
  if (file.size > (deps.shareMax === undefined ? SHARE_MAX_BYTES : deps.shareMax)) {
    deps.download(file);
    return { kind: 'downloaded', reason: 'too-large' };
  }
  const share = deps.share;
  if (share === undefined) {
    deps.download(file);
    return { kind: 'downloaded', reason: 'unsupported' };
  }
  let supported = false;
  try {
    supported = deps.canShare ? deps.canShare({ files: [file] }) === true : false;
  } catch (e) {
    supported = false;
  }
  if (!supported) {
    deps.download(file);
    return { kind: 'downloaded', reason: 'unsupported' };
  }
  try {
    await share({ files: [file], title: file.name });
    return { kind: 'shared' };
  } catch (error) {
    if (isAbortError(error)) return { kind: 'cancelled' };
    deps.download(file);
    return { kind: 'downloaded', reason: 'share-failed' };
  }
}

/** Common extensions → MIME type. (Upstream private MIME_BY_EXTENSION, prefixed.) */
const FILE_SHARE_MIME_BY_EXTENSION = {
  txt: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json',
  xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml', html: 'text/html', htm: 'text/html',
  css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', ts: 'text/plain', tsx: 'text/plain',
  py: 'text/plain', sh: 'text/plain', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', heic: 'image/heic', avif: 'image/avif',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** The basename of a host path, in either separator spelling. */
function fileNameOf(path) {
  const segments = path.split(/[/\\]+/).filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : path;
}

/** MIME type guessed from a file name's extension, or application/octet-stream. */
function mimeTypeOf(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return 'application/octet-stream';
  return FILE_SHARE_MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] || 'application/octet-stream';
}


