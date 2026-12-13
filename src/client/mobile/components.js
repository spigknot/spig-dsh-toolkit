// components.js — plain-JS port of the dsh-web-mobile client components:
//   MobileNavToggle.tsx, ComposerFileButton.tsx, open-files-panel.ts,
//   file-share-controls.tsx (FilePreviewShareButton / FilesRowShare)
// plus the native file-transfer controls from
//   tools/file-transfer/client-controls.js
// as integrated by tools/file-transfer/client-mobile.mjs
// (native bridge dispatch, 32 MiB native share limit, downloads sheet,
// save-image hold gesture). This file is inlined inside the scoped-factory
// IIFE of lib/client.js AFTER locales.js, styles-*.js, platform.js and
// core.js: NO module syntax, top-level declarations only, and every name
// below is already in scope from those earlier parts:
//   locales.js:  MOBILE_NS, FILE_SHARE_NS, NATIVE_FILE_COPY,
//                MOBILE_EN_LOCALE, FILE_SHARE_EN_LOCALE, makeEnglishTranslator
//   platform.js: getFrame (used by openFilesPanel)
//   core.js:     IconPanelLeft, IconFolderOpen, IconPaperclip, IconShare,
//                Toast, mobileResolveReact, SHARE_MAX_BYTES (unused here),
//                FileShareError, readWholeFile, isAbortError, canShareFiles,
//                deliverFile (nativeShare semantics included), fileNameOf,
//                mimeTypeOf
// React is resolved lazily through the factory `require` (see
// componentsReact below); all elements are built with React.createElement.
// Copy is English-only: slot `t` props win, then the English dictionaries
// from locales.js (via makeEnglishTranslator), then the small inline
// English fallbacks at the top of this file.

// ---------------------------------------------------------------------------
// React resolution + translator helpers
// ---------------------------------------------------------------------------

let componentsReactCache = null;

/**
 * Resolve the host React object: factory require first, then the core
 * resolver (mobileResolveReact), then a global React. Cached after the
 * first successful resolution; null only when no React exists at all.
 * @returns {object|null} React-like object with createElement + hooks
 */
function componentsReact() {
  if (componentsReactCache) return componentsReactCache;
  let React = null;
  try {
    if (typeof require === 'function') React = require('react');
  } catch (e) {
    React = null;
  }
  if (!React || typeof React.createElement !== 'function') {
    if (typeof mobileResolveReact === 'function') {
      try {
        React = mobileResolveReact();
      } catch (e) {
        React = null;
      }
    }
  }
  if (!React && globalThis.React && typeof globalThis.React.createElement === 'function') {
    React = globalThis.React;
  }
  if (React && typeof React.createElement === 'function') componentsReactCache = React;
  return componentsReactCache;
}

// Inline English fallbacks, used only when the matching locales.js
// dictionary is unavailable in scope. Keys mirror the upstream English sets.
const COMPONENTS_MOBILE_FALLBACK = {
  open: 'Open directory',
  files: 'Files',
  fileUpload: 'Add files',
};

const COMPONENTS_FILE_SHARE_FALLBACK = {
  shareFile: 'Share "{name}"',
  downloadFile: 'Download "{name}"',
  sharing: 'Preparing file...',
  downloadedUnsupported: 'Direct sharing is unavailable here; a download has started - confirm it at the location your system shows',
  downloadedTooLarge: 'The file is over 50 MB; a download has started - confirm it at the location your system shows',
  downloadedShareFailed: 'Sharing did not finish; a download has started - confirm it at the location your system shows',
  errorTooLarge: 'The file is too large (over 200 MB) to share or download on mobile',
  errorNotFound: 'The file no longer exists or was moved',
  errorGeneric: 'Share failed: {message}',
};

const COMPONENTS_NATIVE_COPY_FALLBACK = {
  download: 'Download',
  more: 'More file actions',
  saveas: 'Save as...',
  share: 'Share',
  gallery: 'Save to gallery',
  records: 'Downloads',
  close: 'Cancel',
  queued: 'Added to downloads. View progress in Downloads.',
  preparing: 'Preparing file...',
  sharing: 'Preparing to share. The system share picker will open when ready.',
  saving: 'Preparing Save as. Choose a destination when ready.',
  shareLimit: 'System sharing is limited to 32 MiB. Use Download or Save as for larger files.',
  failed: 'File action failed: ',
};

/**
 * Pick the translator for one component: the slot `t` prop when present,
 * else an English translator over the locales.js dictionary, else a local
 * {key} interpolation over the inline fallback dictionary.
 * @param {Function} [t] slot-provided translator (key, params?) => string
 * @param {object} [dict] locales.js English dictionary for the namespace
 * @param {object} fallback inline English dictionary
 * @returns {Function} translator (key, params?) => string
 */
function componentsTranslator(t, dict, fallback) {
  if (typeof t === 'function') return t;
  const effective = dict && typeof dict === 'object' ? dict : fallback;
  if (dict && typeof makeEnglishTranslator === 'function') {
    try {
      const made = makeEnglishTranslator(dict);
      if (typeof made === 'function') return made;
    } catch (e) {
      // fall through to the local interpolation below
    }
  }
  return function (key, params) {
    let text = effective && typeof effective[key] === 'string' ? effective[key] : String(key);
    if (params) {
      for (const name of Object.keys(params)) {
        text = text.split('{' + name + '}').join(String(params[name]));
      }
    }
    return text;
  };
}

/** English translator for the MOBILE_NS keys (open / files / fileUpload). */
function componentsMobileT(t) {
  return componentsTranslator(
    t,
    typeof MOBILE_EN_LOCALE !== 'undefined' ? MOBILE_EN_LOCALE : null,
    COMPONENTS_MOBILE_FALLBACK,
  );
}

/** English translator for the FILE_SHARE_NS keys. */
function componentsFileShareT(t) {
  return componentsTranslator(
    t,
    typeof FILE_SHARE_EN_LOCALE !== 'undefined' ? FILE_SHARE_EN_LOCALE : null,
    COMPONENTS_FILE_SHARE_FALLBACK,
  );
}

/**
 * The native file-action copy (download / saveas / share / gallery /
 * records / queued / sharing / saving / shareLimit / failed / ...).
 * Tolerates NATIVE_FILE_COPY being either the dictionary itself or a
 * zero-argument function returning it; falls back to inline English.
 * @returns {object} native copy dictionary
 */
function nativeFileCopyOf() {
  if (typeof NATIVE_FILE_COPY !== 'undefined') {
    if (typeof NATIVE_FILE_COPY === 'function') {
      try {
        const value = NATIVE_FILE_COPY();
        if (value && typeof value === 'object') return value;
      } catch (e) {
        // fall through to the inline fallback
      }
    } else if (NATIVE_FILE_COPY && typeof NATIVE_FILE_COPY === 'object') {
      return NATIVE_FILE_COPY;
    }
  }
  return COMPONENTS_NATIVE_COPY_FALLBACK;
}

// ---------------------------------------------------------------------------
// open-files-panel.ts — open the file browser from a mobile control
// ---------------------------------------------------------------------------

/** The host's own right-sidebar opener (ui-sidebar-right: ExpandButton). */
const HOST_FILES_OPENER = '[data-sidebar-right-expand]';
/** The host's collapse control, mounted while the right sidebar is open. */
const HOST_FILES_CLOSER = '[data-sidebar-right-toggle]';

/**
 * Open the file browser from a mobile control, preferring the surface the
 * user actually has: (1) the host right sidebar, whose opener the desktop
 * layout hides but whose click still runs programmatically (toggle
 * semantics: closed -> expand control, open -> collapse control, and a
 * disabled expand control on mobile counts as absent); (2) only when that
 * surface is absent, the third-party explorer column marker on the frame,
 * yielding the preview sheet first (CSS gives preview precedence).
 * @param {object} [doc] document-like surface (injectable for tests)
 * @param {object} [frame] frame element-like surface; defaults to getFrame()
 * @returns {boolean} true when the host sidebar took the action
 */
function openFilesPanel(doc, frame) {
  const docEl = doc === undefined ? document : doc;
  const frameEl = frame === undefined ? getFrame() : frame;
  const closer = docEl.querySelector(HOST_FILES_CLOSER);
  const opener = docEl.querySelector(HOST_FILES_OPENER);
  const openerUsable = !!opener && typeof opener.click === 'function' && opener.disabled !== true;
  const hostControl = openerUsable ? opener : closer;
  if (hostControl && typeof hostControl.click === 'function') {
    hostControl.click();
    return true;
  }
  if (frameEl === null || frameEl === undefined) return false;
  frameEl.removeAttribute('data-aionui-preview-open');
  frameEl.setAttribute('data-aionui-explorer-open', '');
  return false;
}

// ---------------------------------------------------------------------------
// MobileNavToggle.tsx — session-header drawer + files buttons
// ---------------------------------------------------------------------------

/**
 * Mobile-only icon buttons next to the session title: `toggle` opens the
 * directory drawer on narrow screens; `files` opens the file browser
 * directly (see openFilesPanel). Hidden entirely on wide screens by CSS.
 * @param {{toggleSidebar?: Function, t?: Function}} props slot props
 * @returns {object|null} React element (fragment) or null without React
 */
function MobileNavToggle(props) {
  const React = componentsReact();
  if (!React) return null;
  const h = React.createElement;
  const p = props || {};
  const t = componentsMobileT(p.t);
  const toggleSidebar = typeof p.toggleSidebar === 'function' ? p.toggleSidebar : function () {};
  return h(
    React.Fragment,
    null,
    h(
      'button',
      {
        type: 'button',
        'data-mobile-nav': 'toggle',
        'aria-label': t('open'),
        title: t('open'),
        onClick: function () {
          toggleSidebar();
        },
      },
      h(IconPanelLeft, { size: 16 }),
    ),
    h(
      'button',
      {
        type: 'button',
        'data-mobile-nav': 'files',
        'aria-label': t('files'),
        title: t('files'),
        onClick: function () {
          openFilesPanel();
        },
      },
      h(IconFolderOpen, { size: 16 }),
    ),
  );
}

/**
 * Bind MobileNavToggle defaults from a ctx object (values under props win).
 * @param {{toggleSidebar?: Function, t?: Function}} [ctx]
 * @returns {Function} MobileNavToggle component
 */
function createMobileNavToggle(ctx) {
  const defaults = ctx || {};
  return function MobileNavToggleWithCtx(props) {
    const p = props || {};
    return MobileNavToggle({
      toggleSidebar: p.toggleSidebar !== undefined ? p.toggleSidebar : defaults.toggleSidebar,
      t: p.t !== undefined ? p.t : defaults.t,
    });
  };
}

// ---------------------------------------------------------------------------
// ComposerFileButton.tsx — permanent composer file entry
// ---------------------------------------------------------------------------

/**
 * Mobile-only composer file entry, kept visible outside the "+" command
 * menu. The button only renders and carries the disabled arms; the tap
 * itself is intercepted by the composer file picker effect through the
 * `data-mobile-nav="file-upload"` seat (so intake stays host-owned).
 * Availability mirrors the host's observable policy: a non-plain input
 * phase (machine busy) or a subagent session refuses attachments.
 * @param {{useInput?: Function, useSession?: Function, t?: Function,
 *          onClick?: Function}} props slot props; useInput/useSession are
 *          host selector hooks and are called unconditionally when given
 * @returns {object|null} React element or null without React
 */
function ComposerFileButton(props) {
  const React = componentsReact();
  if (!React) return null;
  const h = React.createElement;
  const p = props || {};
  const t = componentsMobileT(p.t);
  const busy = typeof p.useInput === 'function' ? p.useInput(function (state) { return state.phase !== 'plain'; }) : false;
  const subagent = typeof p.useSession === 'function' ? p.useSession(function (state) { return state.subagent !== null; }) : false;
  const buttonProps = {
    type: 'button',
    'data-mobile-nav': 'file-upload',
    'aria-label': t('fileUpload'),
    title: t('fileUpload'),
    disabled: !!(busy || subagent),
  };
  if (typeof p.onClick === 'function') buttonProps.onClick = p.onClick;
  return h('button', buttonProps, h(IconPaperclip, { size: 16 }));
}

/**
 * Bind ComposerFileButton defaults from a ctx object (props win).
 * @param {{useInput?: Function, useSession?: Function, t?: Function}} [ctx]
 * @returns {Function} ComposerFileButton component
 */
function createComposerFileButton(ctx) {
  const defaults = ctx || {};
  return function ComposerFileButtonWithCtx(props) {
    const p = props || {};
    return ComposerFileButton({
      useInput: p.useInput !== undefined ? p.useInput : defaults.useInput,
      useSession: p.useSession !== undefined ? p.useSession : defaults.useSession,
      t: p.t !== undefined ? p.t : defaults.t,
      onClick: p.onClick !== undefined ? p.onClick : defaults.onClick,
    });
  };
}

// ---------------------------------------------------------------------------
// file-share-controls.tsx (legacy path) — read bytes, share sheet or download
// ---------------------------------------------------------------------------

/** Inline share glyph for injected DOM rows and hosts without a share icon. */
const componentsShareSvg =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M8 1.5v8.5M8 1.5 5 4.5M8 1.5l3 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M5 7H4a1.5 1.5 0 0 0-1.5 1.5v4A1.5 1.5 0 0 0 4 14h8a1.5 1.5 0 0 0 1.5-1.5v-4A1.5 1.5 0 0 0 12 7h-1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

const componentsDownloadSvg =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M8 1.5v8.5M8 10 5 7M8 10l3-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M5 12.5H4A1.5 1.5 0 0 0 2.5 14v.5h11V14A1.5 1.5 0 0 0 12 12.5h-1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

/** Download-direction glyph, used when the platform has no Web Share. */
function ComponentsDownloadGlyph() {
  const React = componentsReact();
  if (!React) return null;
  return React.createElement('span', {
    'aria-hidden': 'true',
    dangerouslySetInnerHTML: { __html: componentsDownloadSvg },
  });
}

/** Share glyph: the core-resolved share icon, else the inline SVG. */
function ComponentsShareGlyph() {
  const React = componentsReact();
  if (!React) return null;
  if (typeof IconShare === 'function') return React.createElement(IconShare, { size: 16 });
  return React.createElement('span', {
    'aria-hidden': 'true',
    dangerouslySetInnerHTML: { __html: componentsShareSvg },
  });
}

/**
 * Minimal self-built notice for hosts without a working primitives Toast:
 * one body-level status line, replaced by the next one, gone after 3s.
 * Mounted on <body> so no transformed sheet ancestor can mis-place it.
 * @param {string} text notice text
 */
function showComponentsFallbackNotice(text) {
  const prior = document.querySelector('[data-mobile-nav="file-share-toast"]');
  if (prior) prior.remove();
  const node = document.createElement('div');
  node.dataset.mobileNav = 'file-share-toast';
  node.setAttribute('role', 'status');
  node.textContent = text;
  document.body.appendChild(node);
  setTimeout(function () {
    node.remove();
  }, 3000);
}

let componentsWarningIconCache = undefined;

/**
 * Lazily resolve the host warning icon for the Toast, or null when the
 * host primitives do not provide one (the Toast then renders text-only).
 * @returns {Function|null} warning icon component
 */
function componentsWarningIcon() {
  if (componentsWarningIconCache !== undefined) return componentsWarningIconCache;
  let found = null;
  try {
    if (typeof require === 'function') {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      if (primitives && typeof primitives.IconWarningOutlineRegular === 'function') {
        found = primitives.IconWarningOutlineRegular;
      } else if (primitives && typeof primitives.IconWarning === 'function') {
        found = primitives.IconWarning;
      }
    }
  } catch (e) {
    found = null;
  }
  componentsWarningIconCache = found;
  return found;
}

/** Whether the core Toast is the safe no-op fallback (notices go to DOM). */
function componentsToastIsFallback() {
  return typeof Toast !== 'function' || (typeof mobileToastFallback === 'function' && Toast === mobileToastFallback);
}

/**
 * The button label: "Share" only when the platform really has a share
 * route, else "Download" — the press can only end in a download there.
 * @param {Function} t file-share translator
 * @param {string} name displayed file name
 * @returns {string} label for the current state
 */
function componentsShareLabel(t, name) {
  return canShareFiles(componentsPlatformDeps()) ? t('shareFile', { name: name }) : t('downloadFile', { name: name });
}

/** Copy for one deliverFile outcome; null when it speaks for itself. */
function componentsOutcomeText(outcome, t) {
  if (!outcome || outcome.kind !== 'downloaded') return null;
  if (outcome.reason === 'too-large') return t('downloadedTooLarge');
  if (outcome.reason === 'share-failed') return t('downloadedShareFailed');
  return t('downloadedUnsupported');
}

/** Copy for one share-flow failure. */
function componentsFailureText(error, t) {
  if (error instanceof FileShareError) {
    if (error.code === 'too-large') return t('errorTooLarge');
    if (error.code === 'not-found') return t('errorNotFound');
  }
  return t('errorGeneric', { message: error instanceof Error ? error.message : String(error) });
}

/** Anchor download, revoked once the browser has had time to start it. */
function downloadComponentsFile(file) {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(function () {
    URL.revokeObjectURL(url);
  }, 30000);
}

/** Native bridge share size ceiling (client-mobile.mjs integration). */
const NATIVE_SHARE_LIMIT_BYTES = 32 * 1024 * 1024;

/**
 * The live platform seams for deliverFile. An explicit native bridge
 * (window.DSHA.shareFile) is a deliberate destination: nativeShare is set,
 * oversized files are refused with the share-limit copy before any native
 * admission, and a picker that did not open is an error — never a silent
 * download. Otherwise navigator.canShare/share, else anchor download.
 * @returns {object} deliverFile deps {canShare?, share?, download, nativeShare?}
 */
function componentsPlatformDeps() {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const bridge = typeof window !== 'undefined' ? window.DSHA : undefined;
  const hasBridgeShare = !!bridge && typeof bridge.shareFile === 'function';
  return {
    nativeShare: hasBridgeShare,
    canShare:
      bridge && typeof bridge.canShareFile === 'function'
        ? function (data) {
            return data.files.length === 1 && bridge.canShareFile(data.files[0]);
          }
        : nav && typeof nav.canShare === 'function'
          ? function (data) {
              return nav.canShare(data);
            }
          : undefined,
    share: hasBridgeShare
      ? async function (data) {
          if (data.files[0].size > NATIVE_SHARE_LIMIT_BYTES) {
            throw new Error(nativeFileCopyOf().shareLimit);
          }
          const result = await bridge.shareFile(data.files[0]);
          if (!result || result.status !== 'chooser-opened') {
            throw new Error('The system share picker did not open');
          }
        }
      : nav && typeof nav.share === 'function'
        ? function (data) {
            return nav.share(data);
          }
        : undefined,
    download: downloadComponentsFile,
  };
}

/**
 * Shared legacy share-flow state: single flight, busy path, failure notice.
 * Reads the whole file through the session-bound ranged read, then hands
 * it to deliverFile. Notices render through the primitives Toast when it
 * is a real component, else through the DOM fallback notice.
 * @param {string} sessionId session whose workspace authorizes reads
 * @param {Function} readFileRange (sessionId, path, range, signal) => Promise
 * @param {Function} t file-share translator
 * @returns {{busyPath: string|null, share: Function, toast: object|null}}
 */
function useComponentsFileShare(sessionId, readFileRange, t) {
  const React = componentsReact();
  if (!React) {
    return { busyPath: null, share: function () {}, toast: null };
  }
  const h = React.createElement;
  const useState = React.useState;
  const useEffect = React.useEffect;
  const useRef = React.useRef;
  const useCallback = React.useCallback;
  const state = useState(null);
  const busyPath = state[0];
  const setBusyPath = state[1];
  const noticeState = useState(null);
  const notice = noticeState[0];
  const setNotice = noticeState[1];
  const inFlight = useRef(null);
  const seq = useRef(0);
  const latest = useRef({ sessionId: sessionId, readFileRange: readFileRange, t: t });
  latest.current = { sessionId: sessionId, readFileRange: readFileRange, t: t };

  useEffect(function () {
    return function () {
      if (inFlight.current) inFlight.current.abort();
    };
  }, []);

  const announce = useCallback(function (text) {
    if (componentsToastIsFallback()) {
      showComponentsFallbackNotice(text);
      return;
    }
    seq.current += 1;
    setNotice({ seq: seq.current, text: text });
  }, []);

  const share = useCallback(
    function (path) {
      if (inFlight.current !== null) return;
      const controller = new AbortController();
      inFlight.current = controller;
      setBusyPath(path);
      const locked = latest.current;
      const id = locked.sessionId;
      const read = locked.readFileRange;
      const tr = locked.t;
      const run = async function () {
        const whole = await readWholeFile(
          function (p, range, signal) {
            return read(id, p, range, signal);
          },
          path,
          controller.signal,
        );
        const name = fileNameOf(path);
        const file = new File(whole.parts, name, { type: mimeTypeOf(name) });
        const outcome = await deliverFile(file, componentsPlatformDeps());
        const text = componentsOutcomeText(outcome, tr);
        if (text !== null) announce(text);
      };
      run()
        .catch(function (error) {
          if (controller.signal.aborted) return;
          console.warn('[dsh-web-mobile] file share failed:', error);
          announce(componentsFailureText(error, tr));
        })
        .finally(function () {
          if (inFlight.current === controller) inFlight.current = null;
          if (!controller.signal.aborted) setBusyPath(null);
        });
    },
    [announce],
  );

  let toast = null;
  if (notice !== null && !componentsToastIsFallback()) {
    const warningIcon = componentsWarningIcon();
    const toastProps = {
      key: notice.seq,
      text: notice.text,
      onDone: function () {
        setNotice(null);
      },
    };
    if (warningIcon) toastProps.icon = h(warningIcon, null);
    toast = h(Toast, toastProps);
  }
  return { busyPath: busyPath, share: share, toast: toast };
}

/**
 * Legacy preview-header share button (browser-read path). Used when the
 * native bridge is absent; see FilePreviewShareButton for the dispatch.
 * @param {{absolutePath: string, sessionId: string, readFileRange: Function,
 *          t?: Function}} props slot props
 * @returns {object|null} React element or null without React
 */
function LegacyFilePreviewShareButton(props) {
  const React = componentsReact();
  if (!React) return null;
  const h = React.createElement;
  const p = props || {};
  const t = componentsFileShareT(p.t);
  const flow = useComponentsFileShare(p.sessionId, p.readFileRange, t);
  const busy = flow.busyPath !== null;
  return h(
    React.Fragment,
    null,
    h(
      'button',
      {
        type: 'button',
        'data-mobile-nav': 'file-share-preview',
        'aria-label': busy ? t('sharing') : componentsShareLabel(t, fileNameOf(p.absolutePath || '')),
        'aria-busy': busy,
        disabled: busy,
        onClick: function () {
          flow.share(p.absolutePath);
        },
      },
      canShareFiles(componentsPlatformDeps()) ? h(ComponentsShareGlyph, null) : h(ComponentsDownloadGlyph, null),
    ),
    flow.toast,
  );
}

/** Marker on each injected legacy row button (idempotence + CSS + probe). */
const FILE_ROW_BUTTON = 'file-share-row';

/**
 * Legacy row-end share buttons for the Files tree. The button decorates
 * that one tree's file rows by appending a plugin-owned button after the
 * host's button (host nodes are never moved or wrapped); directories get
 * none. Busy state and locale switches re-label existing buttons in place.
 * @param {{sessionId: string, readFileRange: Function, t?: Function}} props
 * @returns {object|null} React element or null without React
 */
function LegacyFilesRowShare(props) {
  const React = componentsReact();
  if (!React) return null;
  const h = React.createElement;
  const p = props || {};
  const t = componentsFileShareT(p.t);
  const flow = useComponentsFileShare(p.sessionId, p.readFileRange, t);
  const anchorRef = React.useRef(null);
  const latest = React.useRef({ busyPath: flow.busyPath, share: flow.share, t: t });
  latest.current = { busyPath: flow.busyPath, share: flow.share, t: t };
  const decorateRef = React.useRef(null);

  React.useEffect(function () {
    const anchor = anchorRef.current;
    const root = anchor && typeof anchor.closest === 'function' ? anchor.closest('[data-files-state="tree"]') : null;
    const body = root ? root.querySelector('[data-files-body]') : null;
    if (!body) return undefined;

    const onClick = function (event) {
      event.preventDefault();
      event.stopPropagation();
      const button = event.currentTarget;
      const path = button && button.parentElement ? button.parentElement.getAttribute('data-files-path') : null;
      if (path) latest.current.share(path);
    };

    const decorate = function () {
      const busy = latest.current.busyPath;
      const tr = latest.current.t;
      const staleList = body.querySelectorAll('[data-mobile-nav="' + FILE_ROW_BUTTON + '"]');
      for (const stale of staleList) {
        if (!stale.parentElement || stale.parentElement.getAttribute('data-files-entry') !== 'file') stale.remove();
      }
      const rows = body.querySelectorAll('li[data-files-entry="file"]');
      for (const row of rows) {
        let button = row.querySelector(':scope > [data-mobile-nav="' + FILE_ROW_BUTTON + '"]');
        if (!button) {
          button = document.createElement('button');
          button.type = 'button';
          button.dataset.mobileNav = FILE_ROW_BUTTON;
          button.innerHTML = canShareFiles(componentsPlatformDeps()) ? componentsShareSvg : componentsDownloadSvg;
          button.addEventListener('click', onClick);
          row.appendChild(button);
        }
        const path = row.getAttribute('data-files-path') || '';
        const active = busy !== null && busy === path;
        const label = active ? tr('sharing') : componentsShareLabel(tr, fileNameOf(path));
        if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
        const blocked = busy !== null;
        if (button.disabled !== blocked) button.disabled = blocked;
        if (active) button.setAttribute('aria-busy', 'true');
        else button.removeAttribute('aria-busy');
      }
    };
    decorateRef.current = decorate;

    let raf = 0;
    const schedule = function () {
      if (raf !== 0) return;
      raf = requestAnimationFrame(function () {
        raf = 0;
        decorate();
      });
    };
    const observer = new MutationObserver(schedule);
    observer.observe(body, { childList: true, subtree: true });
    decorate();
    return function () {
      observer.disconnect();
      if (raf !== 0) cancelAnimationFrame(raf);
      decorateRef.current = null;
      const injected = body.querySelectorAll('[data-mobile-nav="' + FILE_ROW_BUTTON + '"]');
      for (const button of injected) {
        button.removeEventListener('click', onClick);
        button.remove();
      }
    };
  }, []);

  React.useEffect(
    function () {
      if (decorateRef.current) decorateRef.current();
    },
    [flow.busyPath, t],
  );

  return h(
    React.Fragment,
    null,
    h('span', { hidden: true, 'data-mobile-nav': 'file-share-anchor', ref: anchorRef }),
    flow.toast,
  );
}

// ---------------------------------------------------------------------------
// client-controls.js (native path) — prepare metadata, native streaming
// ---------------------------------------------------------------------------

/** Whether the native DSHA bridge can stream persistent files. */
function nativeFileBridgeAvailable() {
  return typeof window !== 'undefined' && !!window.DSHA && typeof window.DSHA.downloadArtifact === 'function';
}

/** Whether a path names a raster/vector image the gallery can take. */
function componentsImagePath(path) {
  return /\.(?:avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|webp)$/i.test(path);
}

/** Validate prepared-artifact metadata before handing it to the bridge. */
function checkedNativeArtifact(value) {
  if (
    !value ||
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.name !== 'string' ||
    typeof value.mime !== 'string' ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 0 ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(value.sha256) ||
    typeof value.version !== 'string' ||
    !value.version
  ) {
    throw new Error('Invalid prepared file metadata');
  }
  return value;
}

/**
 * Prepare a persistent workspace file natively: POST metadata preparation,
 * then hand the artifact to the bridge streamer for `destination`
 * ('downloads' | 'saveas' | 'share' | 'gallery'). Never reads bytes into a
 * browser Blob. A share over the 32 MiB native limit retires the unused
 * descriptor and fails with the share-limit copy.
 */
async function prepareNativeFile(sessionId, path, destination, signal) {
  if (!nativeFileBridgeAvailable() || typeof sessionId !== 'string' || !sessionId || typeof path !== 'string' || !path) {
    throw new Error('File transfer is unavailable');
  }
  const response = await fetch('/api/dsha/files/prepare', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: sessionId, path: path }),
    signal: signal,
  });
  if (!response.ok) throw new Error('Unable to prepare file (' + response.status + ')');
  const artifact = checkedNativeArtifact(await response.json());
  if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
  if (destination === 'share' && artifact.bytes > NATIVE_SHARE_LIMIT_BYTES) {
    fetch('/api/dsha/files/release', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: artifact.id }),
    }).catch(function () {});
    throw new Error(nativeFileCopyOf().shareLimit);
  }
  const result = await window.DSHA.downloadArtifact(artifact, destination);
  if (!result || result.status !== 'queued' || typeof result.taskId !== 'string' || !result.taskId) {
    throw new Error('The download task was not accepted');
  }
  return result;
}

let nativeFileSheetClose = null;

/**
 * Show the native file-action sheet: one open at a time, backdrop click or
 * Escape closes, Tab is trapped inside the panel, focus returns to the
 * opener on close. A trailing close action is always appended.
 * @param {string} name sheet title (also its aria-label)
 * @param {Array<{label: string, run: Function}>} actions sheet actions
 * @returns {Function} close function
 */
function showNativeFileSheet(name, actions) {
  if (nativeFileSheetClose) nativeFileSheetClose();
  const copy = nativeFileCopyOf();
  const previous = document.activeElement;
  const backdrop = document.createElement('div');
  backdrop.dataset.dshaFileSheet = '';
  const panel = document.createElement('div');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', name);
  const title = document.createElement('div');
  title.textContent = name;
  panel.appendChild(title);
  let closed = false;
  const close = function () {
    if (closed) return;
    closed = true;
    backdrop.remove();
    document.removeEventListener('keydown', key);
    if (nativeFileSheetClose === close) nativeFileSheetClose = null;
    if (previous && previous.isConnected && typeof previous.focus === 'function') {
      previous.focus({ preventScroll: true });
    }
  };
  const key = function (event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
    if (event.key === 'Tab') {
      const buttons = Array.from(panel.querySelectorAll('button'));
      const index = buttons.indexOf(document.activeElement);
      if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === buttons.length - 1)) {
        event.preventDefault();
        const target = buttons[event.shiftKey ? buttons.length - 1 : 0];
        if (target) target.focus();
      }
    }
  };
  const allActions = actions.concat([{ label: copy.close, run: function () {} }]);
  for (const action of allActions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = action.label;
    button.addEventListener('click', function () {
      close();
      action.run();
    });
    panel.appendChild(button);
  }
  backdrop.addEventListener('click', function (event) {
    if (event.target === backdrop) close();
  });
  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);
  document.addEventListener('keydown', key);
  nativeFileSheetClose = close;
  const first = panel.querySelector('button');
  if (first) first.focus();
  return close;
}

/**
 * Native transfer state: single flight per session identity; aborts and
 * closes the sheet when the session changes or the component unmounts.
 * @param {string} sessionId session whose workspace authorizes transfers
 * @returns {{busy: boolean, transfer: Function}} transfer(path, destination)
 */
function useNativeFileTransfer(sessionId) {
  const React = componentsReact();
  if (!React) return { busy: false, transfer: function () {} };
  const busyState = React.useState(false);
  const busy = busyState[0];
  const setBusy = busyState[1];
  const flight = React.useRef(null);
  const lifetime = React.useRef(null);

  React.useEffect(
    function () {
      const identity = { sessionId: sessionId };
      lifetime.current = identity;
      if (flight.current) flight.current.abort();
      flight.current = null;
      setBusy(false);
      return function () {
        if (lifetime.current === identity) {
          lifetime.current = null;
          if (flight.current) flight.current.abort();
          flight.current = null;
          if (nativeFileSheetClose) nativeFileSheetClose();
        }
      };
    },
    [sessionId],
  );

  const transfer = function (path, destination) {
    const identity = lifetime.current;
    if (!identity || identity.sessionId !== sessionId || flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true);
    const copy = nativeFileCopyOf();
    prepareNativeFile(sessionId, path, destination, controller.signal)
      .then(function () {
        if (!controller.signal.aborted && lifetime.current === identity) {
          showComponentsFallbackNotice(
            destination === 'share' ? copy.sharing : destination === 'saveas' ? copy.saving : copy.queued,
          );
        }
      })
      .catch(function (error) {
        if (!controller.signal.aborted && lifetime.current === identity && error.name !== 'AbortError') {
          showComponentsFallbackNotice(copy.failed + error.message);
        }
      })
      .finally(function () {
        if (lifetime.current === identity && flight.current === controller) {
          flight.current = null;
          setBusy(false);
        }
      });
  };
  return { busy: busy, transfer: transfer };
}

/**
 * Open the native action menu for one file: download, save as, share, and
 * (for images) save to gallery, under the file name as the sheet title.
 * @param {string} path workspace path of the file
 * @param {Function} transfer transfer(path, destination) from the hook
 * @param {boolean} [image] force the image arm; defaults to path sniffing
 * @returns {Function} sheet close function
 */
function openNativeFileMenu(path, transfer, image) {
  const isImage = image === undefined ? componentsImagePath(path) : image;
  const copy = nativeFileCopyOf();
  const actions = [
    {
      label: copy.download + ' · Download/DSHA',
      run: function () {
        transfer(path, 'downloads');
      },
    },
    {
      label: copy.saveas,
      run: function () {
        transfer(path, 'saveas');
      },
    },
    {
      label: copy.share,
      run: function () {
        transfer(path, 'share');
      },
    },
  ];
  if (isImage) {
    actions.push({
      label: copy.gallery,
      run: function () {
        transfer(path, 'gallery');
      },
    });
  }
  return showNativeFileSheet(fileNameOf(path), actions);
}

/**
 * The native download + more-actions button pair for one file path.
 * @param {{path: string, transfer: Function, busy: boolean}} props
 * @returns {object|null} React element or null without React
 */
function NativeFileButtons(props) {
  const React = componentsReact();
  if (!React) return null;
  const h = React.createElement;
  const p = props || {};
  const copy = nativeFileCopyOf();
  const path = p.path;
  const transfer = p.transfer;
  return h('span', { 'data-dsha-file-actions': true }, [
    h(
      'button',
      {
        key: 'downloads',
        type: 'button',
        disabled: p.busy,
        'aria-busy': p.busy,
        'aria-label': copy.download,
        title: copy.download + ' · Download/DSHA',
        onClick: function (event) {
          event.stopPropagation();
          transfer(path, 'downloads');
        },
      },
      h(ComponentsDownloadGlyph, null),
    ),
    h(
      'button',
      {
        key: 'more',
        type: 'button',
        disabled: p.busy,
        'aria-label': copy.more,
        onClick: function (event) {
          event.stopPropagation();
          openNativeFileMenu(path, transfer);
        },
      },
      '⋯',
    ),
  ]);
}

/** Native button pair bound to one absolute path + session. */
function NativeFileActions(props) {
  const React = componentsReact();
  if (!React) return null;
  const p = props || {};
  const flow = useNativeFileTransfer(p.sessionId);
  return React.createElement(NativeFileButtons, {
    path: p.absolutePath,
    transfer: flow.transfer,
    busy: flow.busy,
  });
}

/**
 * Native preview actions: the button pair in the preview header slot, a
 * gallery button for images, and a long-press (contextmenu) menu on the
 * owned preview image body only — never arbitrary images.
 * @param {{absolutePath: string, sessionId: string}} props
 * @returns {object|null} React element or null without React
 */
function NativePreviewActions(props) {
  const React = componentsReact();
  if (!React) return null;
  const h = React.createElement;
  const p = props || {};
  const copy = nativeFileCopyOf();
  const flow = useNativeFileTransfer(p.sessionId);
  const anchor = React.useRef(null);
  const latest = React.useRef(null);
  latest.current = { transfer: flow.transfer, busy: flow.busy, path: p.absolutePath };

  React.useEffect(
    function () {
      const anchorEl = anchor.current;
      const root = anchorEl && typeof anchorEl.closest === 'function' ? anchorEl.closest('[data-textpreview-state]') : null;
      if (!root) return undefined;
      const open = function (event) {
        const target = event.target;
        if (!target || typeof target.closest !== 'function' || !target.closest('[data-image-preview] img')) return;
        if (latest.current.busy) return;
        event.preventDefault();
        event.stopPropagation();
        openNativeFileMenu(latest.current.path, latest.current.transfer, true);
      };
      root.addEventListener('contextmenu', open);
      return function () {
        root.removeEventListener('contextmenu', open);
        if (nativeFileSheetClose) nativeFileSheetClose();
      };
    },
    [p.sessionId, p.absolutePath],
  );

  const children = [h(NativeFileButtons, { key: 'pair', path: p.absolutePath, transfer: flow.transfer, busy: flow.busy })];
  if (componentsImagePath(p.absolutePath || '')) {
    children.push(
      h(
        'button',
        {
          key: 'gallery',
          type: 'button',
          disabled: flow.busy,
          onClick: function () {
            flow.transfer(p.absolutePath, 'gallery');
          },
        },
        copy.gallery,
      ),
    );
  }
  return h('span', { ref: anchor, 'data-dsha-preview-actions': true }, children);
}

/**
 * Native Files-tree rows: a downloads-history button in the tree header
 * slot, plus per-row download/more controls appended to file rows of its
 * own tree (click delegation, attribute-aware observer, full cleanup).
 * @param {{sessionId: string}} props
 * @returns {object|null} React element or null without React
 */
function NativeFilesRows(props) {
  const React = componentsReact();
  if (!React) return null;
  const h = React.createElement;
  const p = props || {};
  const copy = nativeFileCopyOf();
  const anchor = React.useRef(null);
  const flow = useNativeFileTransfer(p.sessionId);
  const latest = React.useRef(null);
  latest.current = { busy: flow.busy, transfer: flow.transfer };
  const decorateRef = React.useRef(null);

  React.useEffect(
    function () {
      const anchorEl = anchor.current;
      const rootEl = anchorEl && typeof anchorEl.closest === 'function' ? anchorEl.closest('[data-files-state="tree"]') : null;
      const body = rootEl ? rootEl.querySelector('[data-files-body]') : null;
      if (!body) return undefined;

      const click = function (event) {
        const target = event.target;
        const button = target && typeof target.closest === 'function' ? target.closest('[data-dsha-row-action]') : null;
        if (!button || !body.contains(button) || latest.current.busy) return;
        const row = button.parentElement ? button.parentElement.parentElement : null;
        if (!row || row.getAttribute('data-files-entry') !== 'file') return;
        const path = row.getAttribute('data-files-path');
        if (!path) return;
        event.preventDefault();
        event.stopPropagation();
        if (button.dataset.dshaRowAction === 'downloads') latest.current.transfer(path, 'downloads');
        else openNativeFileMenu(path, latest.current.transfer);
      };

      const decorate = function () {
        const copyNow = nativeFileCopyOf();
        const staleList = body.querySelectorAll('[data-dsha-row-actions]');
        for (const stale of staleList) {
          if (!stale.parentElement || stale.parentElement.getAttribute('data-files-entry') !== 'file') stale.remove();
        }
        const rows = body.querySelectorAll('li[data-files-entry="file"]');
        for (const row of rows) {
          let controls = row.querySelector(':scope > [data-dsha-row-actions]');
          if (!controls) {
            controls = document.createElement('span');
            controls.dataset.dshaRowActions = '';
            for (const action of ['downloads', 'more']) {
              const button = document.createElement('button');
              button.type = 'button';
              button.dataset.dshaRowAction = action;
              if (action === 'downloads') button.innerHTML = componentsDownloadSvg;
              else button.textContent = '⋯';
              controls.appendChild(button);
            }
            row.appendChild(controls);
          }
          const buttons = controls.querySelectorAll('button');
          for (const button of buttons) {
            button.disabled = latest.current.busy;
            button.setAttribute(
              'aria-label',
              button.dataset.dshaRowAction === 'downloads' ? copyNow.download : copyNow.more,
            );
          }
        }
      };

      let raf = 0;
      const observer = new MutationObserver(function () {
        if (!raf) {
          raf = requestAnimationFrame(function () {
            raf = 0;
            decorate();
          });
        }
      });
      observer.observe(body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-files-entry', 'data-files-path'],
      });
      body.addEventListener('click', click);
      decorateRef.current = decorate;
      decorate();
      return function () {
        observer.disconnect();
        if (raf) cancelAnimationFrame(raf);
        body.removeEventListener('click', click);
        const injected = body.querySelectorAll('[data-dsha-row-actions]');
        for (const controls of injected) controls.remove();
        decorateRef.current = null;
        if (nativeFileSheetClose) nativeFileSheetClose();
      };
    },
    [p.sessionId],
  );

  React.useEffect(
    function () {
      if (decorateRef.current) decorateRef.current();
    },
    [flow.busy, copy],
  );

  return h(
    'button',
    {
      ref: anchor,
      type: 'button',
      'data-dsha-downloads': true,
      onClick: function () {
        const bridge = typeof window !== 'undefined' ? window.DSHA : undefined;
        if (!bridge || typeof bridge.openDownloads !== 'function') {
          showComponentsFallbackNotice(nativeFileCopyOf().failed + 'Downloads are unavailable');
          return;
        }
        Promise.resolve(bridge.openDownloads()).catch(function (error) {
          showComponentsFallbackNotice(nativeFileCopyOf().failed + error.message);
        });
      },
    },
    copy.records,
  );
}

// ---------------------------------------------------------------------------
// Dispatchers + factories (native bridge present -> native, else legacy)
// ---------------------------------------------------------------------------

/**
 * Preview header share entry: native actions when the bridge can stream
 * persistent files, the legacy read-and-share button otherwise.
 * @param {{absolutePath: string, sessionId: string, readFileRange: Function,
 *          t?: Function}} props slot props
 * @returns {object|null} React element or null without React
 */
function FilePreviewShareButton(props) {
  const React = componentsReact();
  if (!React) return null;
  const p = props || {};
  return nativeFileBridgeAvailable()
    ? React.createElement(NativePreviewActions, p)
    : React.createElement(LegacyFilePreviewShareButton, p);
}

/**
 * Files-tree share entry: native row controls when the bridge is present,
 * the legacy row decoration otherwise.
 * @param {{sessionId: string, readFileRange: Function, t?: Function}} props
 * @returns {object|null} React element or null without React
 */
function FilesRowShare(props) {
  const React = componentsReact();
  if (!React) return null;
  const p = props || {};
  return nativeFileBridgeAvailable()
    ? React.createElement(NativeFilesRows, p)
    : React.createElement(LegacyFilesRowShare, p);
}

/**
 * Deliverables-slot file actions (download / save as / share / gallery):
 * native only, and only with a known absolute path; null otherwise.
 * @param {{absolutePath: string, sessionId: string}} props slot props
 * @returns {object|null} React element, or null when inapplicable
 */
function FileDeliveryActions(props) {
  const React = componentsReact();
  if (!React) return null;
  const p = props || {};
  if (!nativeFileBridgeAvailable() || typeof p.absolutePath !== 'string') return null;
  return React.createElement(NativeFileActions, p);
}

/**
 * Bind FilePreviewShareButton defaults from a ctx object (props win).
 * @param {{readFileRange?: Function, t?: Function}} [ctx]
 * @returns {Function} FilePreviewShareButton component
 */
function createFilePreviewShareButton(ctx) {
  const defaults = ctx || {};
  return function FilePreviewShareButtonWithCtx(props) {
    const p = props || {};
    return FilePreviewShareButton({
      absolutePath: p.absolutePath !== undefined ? p.absolutePath : defaults.absolutePath,
      sessionId: p.sessionId !== undefined ? p.sessionId : defaults.sessionId,
      readFileRange: p.readFileRange !== undefined ? p.readFileRange : defaults.readFileRange,
      t: p.t !== undefined ? p.t : defaults.t,
    });
  };
}

/**
 * Bind FilesRowShare defaults from a ctx object (props win).
 * @param {{readFileRange?: Function, t?: Function}} [ctx]
 * @returns {Function} FilesRowShare component
 */
function createFilesRowShare(ctx) {
  const defaults = ctx || {};
  return function FilesRowShareWithCtx(props) {
    const p = props || {};
    return FilesRowShare({
      absolutePath: p.absolutePath !== undefined ? p.absolutePath : defaults.absolutePath,
      sessionId: p.sessionId !== undefined ? p.sessionId : defaults.sessionId,
      readFileRange: p.readFileRange !== undefined ? p.readFileRange : defaults.readFileRange,
      t: p.t !== undefined ? p.t : defaults.t,
    });
  };
}

/**
 * Bind FileDeliveryActions defaults from a ctx object (props win).
 * @param {{absolutePath?: string, sessionId?: string}} [ctx]
 * @returns {Function} FileDeliveryActions component
 */
function createFileDeliveryActions(ctx) {
  const defaults = ctx || {};
  return function FileDeliveryActionsWithCtx(props) {
    const p = props || {};
    return FileDeliveryActions({
      absolutePath: p.absolutePath !== undefined ? p.absolutePath : defaults.absolutePath,
      sessionId: p.sessionId !== undefined ? p.sessionId : defaults.sessionId,
    });
  };
}

// ---------------------------------------------------------------------------
// installNativeFileActions — sheet/row styles + long-press image save
// ---------------------------------------------------------------------------

/**
 * Install the native file-action styles and the long-press image-save
 * gesture face (window.DSHAFileTransfer.imageDown/Move/End/Click plus the
 * gallery sheet for same-origin blob images, capped at 5 GB with the
 * declared content length cross-checked against the fetched blob).
 * @returns {Function} cleanup function (immediate no-op without a bridge)
 */
function installNativeFileActions() {
  if (!nativeFileBridgeAvailable()) return function () {};
  const style = document.createElement('style');
  style.dataset.dshaFileActions = '';
  style.textContent = [
    '[data-dsha-file-actions],[data-dsha-preview-actions],[data-dsha-row-actions]{display:inline-flex;align-items:center;gap:2px;flex:none;position:relative;z-index:2}',
    '[data-dsha-file-actions] button,[data-dsha-preview-actions]>button,[data-dsha-row-actions] button,[data-dsha-downloads]{font:inherit;color:inherit;background:transparent;border:0;border-radius:8px;min-width:36px;min-height:36px;padding:6px;cursor:pointer}',
    '[data-dsha-file-actions] button:hover,[data-dsha-row-actions] button:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '[data-files-body] li[data-files-entry="file"]:has(>[data-dsha-row-actions]){display:flex;align-items:center}',
    '[data-files-body] li[data-files-entry="file"]:has(>[data-dsha-row-actions])>button:first-child{flex:1;min-width:0}',
    '[data-dsha-file-sheet]{position:fixed;inset:0;z-index:1600;background:#0007;display:flex;align-items:flex-end;justify-content:center;padding:16px;box-sizing:border-box}',
    '[data-dsha-file-sheet]>div{background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#222);width:min(100%,440px);border-radius:18px;padding:12px;max-height:80dvh;overflow:auto;box-shadow:0 8px 40px #0005;padding-bottom:max(12px,var(--dsha-safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)))}',
    '[data-dsha-file-sheet]>div>div{padding:8px 12px;overflow-wrap:anywhere;font-weight:600}',
    '[data-dsha-file-sheet] button{display:block;text-align:start;width:100%;font:inherit;color:inherit;background:transparent;border:0;border-radius:8px;padding:12px;min-height:44px}',
    '[data-dsha-file-sheet] button:hover{background:var(--dsw-alias-interactive-bg-hover,#8882)}',
    '[data-dsha-image-save]{position:fixed;bottom:calc(18px + var(--dsha-safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));left:50%;transform:translateX(-50%);z-index:1510;border:0;border-radius:20px;padding:10px 20px;background:#fff;color:#222;font:inherit}',
    '',
  ].join('\n');
  document.head.appendChild(style);

  const imageLifetime = new AbortController();
  let hold = null;
  let consumed = null;
  let imageFlight = false;

  const imageMenu = function (url, name) {
    const bridge = typeof window !== 'undefined' ? window.DSHA : undefined;
    if (!bridge || typeof bridge.saveImage !== 'function') return false;
    if (typeof url !== 'string' || !url.startsWith('blob:' + location.origin + '/')) return false;
    showNativeFileSheet(name || 'image', [
      {
        label: nativeFileCopyOf().gallery,
        run: async function () {
          if (imageFlight || imageLifetime.signal.aborted) return;
          imageFlight = true;
          try {
            const response = await fetch(url, { signal: imageLifetime.signal });
            if (!response.ok) throw new Error('Original image is unavailable');
            const mime = (response.headers.get('content-type') || '').split(';')[0] || '';
            const maximum = 5000000000;
            const header = response.headers.get('content-length');
            const length = header === null ? NaN : Number(header);
            if (!mime.startsWith('image/') || !Number.isSafeInteger(length) || length < 0 || length > maximum || !response.body) {
              if (response.body) await response.body.cancel();
              throw new Error('Original image is unsupported or exceeds 5 GB');
            }
            const blob = await response.blob();
            imageLifetime.signal.throwIfAborted();
            if (blob.size !== length || blob.size > maximum || blob.type.split(';')[0] !== mime) {
              throw new Error('Original image metadata changed');
            }
            const result = await bridge.saveImage(new File([blob], name || 'image', { type: blob.type }));
            if (!result || result.status !== 'queued' || !result.taskId) {
              throw new Error('The image task was not accepted');
            }
            if (!imageLifetime.signal.aborted) showComponentsFallbackNotice(nativeFileCopyOf().queued);
          } catch (error) {
            if (!imageLifetime.signal.aborted && error.name !== 'AbortError') {
              showComponentsFallbackNotice(nativeFileCopyOf().failed + error.message);
            }
          } finally {
            imageFlight = false;
          }
        },
      },
    ]);
    return true;
  };

  const cancelHold = function () {
    if (hold) clearTimeout(hold.timer);
    hold = null;
  };

  const face = {
    imageMenu: imageMenu,
    imageDown: function (event, url, name) {
      cancelHold();
      consumed = null;
      if (event.pointerType === 'mouse' || event.isPrimary === false) return;
      const node = event.currentTarget;
      const x = event.clientX;
      const y = event.clientY;
      hold = {
        x: x,
        y: y,
        timer: setTimeout(function () {
          hold = null;
          if (node.isConnected && imageMenu(url, name)) {
            consumed = { node: node, expires: performance.now() + 1000 };
          }
        }, 550),
      };
    },
    imageMove: function (event) {
      if (hold && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > 8) cancelHold();
    },
    imageEnd: cancelHold,
    imageClick: function (event) {
      cancelHold();
      const prior = consumed;
      consumed = null;
      if (prior && prior.node === event.currentTarget && performance.now() <= prior.expires) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      return false;
    },
  };
  window.DSHAFileTransfer = face;
  return function () {
    imageLifetime.abort();
    cancelHold();
    if (nativeFileSheetClose) nativeFileSheetClose();
    style.remove();
    if (window.DSHAFileTransfer === face) delete window.DSHAFileTransfer;
  };
}
