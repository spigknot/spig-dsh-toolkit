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
let componentsReactDomCache = null;

function componentsReactDom() {
  if (componentsReactDomCache) return componentsReactDomCache;
  let ReactDOM = null;
  try {
    if (typeof require === 'function') ReactDOM = require('react-dom');
  } catch (e) {
    ReactDOM = null;
  }
  if (!ReactDOM && globalThis.ReactDOM && typeof globalThis.ReactDOM.createPortal === 'function') {
    ReactDOM = globalThis.ReactDOM;
  }
  if (ReactDOM && typeof ReactDOM.createPortal === 'function') componentsReactDomCache = ReactDOM;
  return componentsReactDomCache;
}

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
const HOST_PICKER_ROUTES = ['api/mobile-nav.host-files.list', 'api/host-file-picker/list'];
const HOST_PICKER_LONG_PRESS_MS = 200;
const HOST_PICKER_MOVE_SLOP_PX = 10;

function hostPickerCopyOf() {
  if (typeof HOST_FILE_PICKER_COPY !== 'undefined' && HOST_FILE_PICKER_COPY) return HOST_FILE_PICKER_COPY;
  return {
    title: 'Host files',
    project: 'Project',
    close: 'Close',
    loading: 'Loading…',
    empty: 'Nothing here.',
    insert: 'Insert',
    placeholder: 'File (insert) or absolute folder (navigate)…',
    directoriesOnlyNote: 'On this host, listing outside the workspace shows folders only. Open a folder and use the field below for the filename.',
    volumeRootHint: 'This is the volume root; there is no parent folder.',
    projectVolumeRootHint: 'The project root is the volume root; there is no parent folder.',
    fallbackHomeHint: 'Could not determine the project parent folder; opened the host home directory.',
    unavailableEditor: 'Editor is unavailable in this session.',
    copiedHint: 'Could not insert directly; copied path: ',
    listFailedPrefix: 'Could not list ',
    hostHomeLabel: 'the host home directory',
    workspaceUnavailable: 'workspaceFiles service is unavailable on this host.',
    queryFailed: 'Failed to query the host.',
    datesPrefix: 'dates ',
    buttonHint: 'Add files (hold for host files)',
  };
}

function hostPickerValueOf(response) {
  if (response === undefined || response === null) return undefined;
  if (response.ok === true) return response.value;
  if (response.result !== undefined) return response.result.ok === true ? response.result.value : undefined;
  if (response.value !== undefined) return response.value;
  return undefined;
}

function hostPickerErrorOf(response, fallback) {
  const err = response && (response.error || (response.result && response.result.error));
  if (err === undefined || err === null) return fallback;
  return String(err.code || '') + (err.message ? ': ' + err.message : '');
}

function hostPickerHumanSize(bytes) {
  if (typeof bytes !== 'number') return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function hostPickerJoinPath(base, name) {
  if (base === undefined || base === null || base === '' || base === '.') return name;
  const sep = base.indexOf('\\') >= 0 && base.indexOf('/') < 0 ? '\\' : '/';
  const trimmed = base.replace(/[\\/]+$/, '');
  if (trimmed === '') return sep + name;
  return trimmed + sep + name;
}

function hostPickerParentOf(target) {
  if (target === undefined || target === null || target === '' || target === '.') return undefined;
  const clean = target.replace(/[\\/]+$/, '');
  const at = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (at < 0) return undefined;
  const parent = clean.slice(0, at);
  if (parent === '') return clean.indexOf('/') === 0 ? '/' : undefined;
  if (/^[A-Za-z]:$/.test(parent)) return parent + '\\';
  return parent;
}

function hostPickerIsAbsolutePath(target) {
  return /^[A-Za-z]:[\\/]/.test(target) || target.indexOf('\\\\') === 0 || target.indexOf('/') === 0;
}

function hostPickerMtimeOf(version) {
  if (typeof version !== 'string') return undefined;
  const parts = version.split(':');
  if (parts.length !== 5) return undefined;
  const ns = parts[3];
  if (!/^[0-9]+$/.test(ns)) return undefined;
  try { return Number(BigInt(ns) / 1000000n); } catch (e) { return undefined; }
}

function hostPickerStampText(ms) {
  if (typeof ms !== 'number' || !isFinite(ms)) return '';
  const date = new Date(ms);
  const pad = function (value) { return value < 10 ? '0' + value : String(value); };
  return pad(date.getDate()) + '/' + pad(date.getMonth() + 1) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function hostPickerMentionOf(target) {
  return /\s/.test(target) ? '@"' + target + '"' : '@' + target;
}

function hostPickerSortRows(rows) {
  return rows.slice().sort(function (a, b) {
    const da = a.type === 'directory' ? 0 : 1;
    const db = b.type === 'directory' ? 0 : 1;
    if (da !== db) return da - db;
    if (da === 0) return String(a.name).localeCompare(String(b.name));
    const ma = typeof a.mtime === 'number' ? a.mtime : -1;
    const mb = typeof b.mtime === 'number' ? b.mtime : -1;
    if (ma !== mb) return mb - ma;
    return String(a.name).localeCompare(String(b.name));
  });
}

/**
 * Host filesystem browser modal triggered by a long-press on the mobile
 * composer paperclip button. Opens at the session workspace root and climbs
 * above it via `/api/mobile-nav.host-files.list` (falling back to the legacy
 * route and `directoriesOf`), inserting `@path` mentions into the draft.
 */
function HostFilePickerModal(props) {
  const React = componentsReact();
  if (!React || typeof React.useState !== 'function') return null;
  const h = React.createElement;
  const copy = hostPickerCopyOf();
  const actions = props.inputActions;
  const remoteOf = props.remoteOf;
  const directoriesOf = props.directoriesOf;
  const rootOf = props.rootOf;
  const onClose = props.onClose;

  const scopeState = React.useState('project'); const scope = scopeState[0]; const setScope = scopeState[1];
  const relState = React.useState('.'); const relPath = relState[0]; const setRel = relState[1];
  const absState = React.useState(null); const absPath = absState[0]; const setAbs = absState[1];
  const crumbsState = React.useState([]); const crumbs = crumbsState[0]; const setCrumbs = crumbsState[1];
  const entriesState = React.useState([]); const entries = entriesState[0]; const setEntries = entriesState[1];
  const statusState = React.useState('idle'); const status = statusState[0]; const setStatus = statusState[1];
  const errorState = React.useState(''); const error = errorState[0]; const setError = errorState[1];
  const hintState = React.useState(''); const hint = hintState[0]; const setHint = hintState[1];
  const manualState = React.useState(''); const manual = manualState[0]; const setManual = manualState[1];
  const progressState = React.useState(null); const progress = progressState[0]; const setProgress = progressState[1];
  const narrowState = React.useState(false); const narrow = narrowState[0]; const setNarrow = narrowState[1];
  const generation = React.useRef(0);
  const rootRef = React.useRef(null);
  const routeIdxRef = React.useRef(0);
  const decorating = React.useRef(-1);

  function fail(message) { setStatus('error'); setError(message); }
  function remoteInstance() {
    try { return typeof remoteOf === 'function' ? remoteOf() : undefined; } catch (e) { return undefined; }
  }
  function listingPath(value, fallback) {
    return value.path === undefined || value.path === '' ? fallback : value.path;
  }

  function listViaRoute(target) {
    if (typeof fetch !== 'function' || routeIdxRef.current >= HOST_PICKER_ROUTES.length) return Promise.resolve(undefined);
    const tryIndex = function (idx) {
      if (idx >= HOST_PICKER_ROUTES.length) {
        routeIdxRef.current = HOST_PICKER_ROUTES.length;
        return Promise.resolve(undefined);
      }
      const baseRoute = HOST_PICKER_ROUTES[idx];
      const url = baseRoute + (target === undefined || target === '' ? '' : '?path=' + encodeURIComponent(target));
      return fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } }).then(function (response) {
        const type = response.headers && typeof response.headers.get === 'function' ? (response.headers.get('content-type') || '') : '';
        const isJson = type.indexOf('application/json') >= 0;
        if (isJson && response.status !== 404) routeIdxRef.current = idx;
        if (response.ok && isJson) {
          return response.json().then(function (body) {
            if (body && Array.isArray(body.entries)) return body;
            return undefined;
          }, function () { return undefined; });
        }
        if (response.status === 404 || !isJson) return tryIndex(idx + 1);
        return undefined;
      }, function () {
        return tryIndex(idx + 1);
      });
    };
    return tryIndex(routeIdxRef.current);
  }

  function listViaDirectories(target) {
    const directories = typeof directoriesOf === 'function' ? directoriesOf() : undefined;
    if (!directories) return Promise.resolve(undefined);
    const call = typeof directories.list === 'function'
      ? directories.list
      : (typeof directories.listDirectory === 'function' ? function (p, s) { return directories.listDirectory(p, s); } : null);
    if (!call) return Promise.resolve(undefined);
    return Promise.resolve(call.call(directories, target, undefined)).then(function (result) {
      const direct = result !== undefined && result !== null && (result.entries !== undefined || result.directories !== undefined);
      const value = direct ? result : hostPickerValueOf(result);
      if (value === undefined) return undefined;
      return {
        path: value.path === undefined ? target : value.path,
        parent: value.parent,
        crumbs: value.crumbs || [],
        entries: (value.entries || value.directories || []).map(function (entry) {
          return { name: entry.name, type: 'directory', size: undefined, mtime: undefined, path: entry.path };
        }),
        directoriesOnly: true,
      };
    }, function () { return undefined; });
  }

  function hostList(target) {
    return listViaRoute(target).then(function (value) {
      if (value !== undefined) {
        const base = listingPath(value, target);
        return {
          path: base,
          parent: value.parent,
          crumbs: value.crumbs || [],
          entries: (value.entries || []).map(function (entry) {
            return { name: entry.name, type: entry.type, size: entry.size, mtime: entry.mtime, path: hostPickerJoinPath(base, entry.name) };
          }),
          directoriesOnly: false,
        };
      }
      return listViaDirectories(target);
    });
  }

  function applyHostListing(value, target) {
    setScope('host');
    setAbs(value.path === undefined || value.path === '' ? target : value.path);
    setCrumbs(value.crumbs || []);
    setEntries(hostPickerSortRows(value.entries || []));
    setNarrow(value.directoriesOnly === true);
    setStatus('ready');
  }

  function decorateWithMtime(remote, list, pathOf, gen) {
    if (remote === undefined || typeof remote.stat !== 'function' || pathOf === undefined) return;
    if (decorating.current === gen) return;
    const files = list.filter(function (entry) { return entry.type !== 'directory'; }).slice(0, 2000);
    if (files.length === 0) { setProgress(null); return; }
    decorating.current = gen;
    setProgress({ done: 0, total: files.length });
    const stamps = {};
    let index = 0;
    let done = 0;
    const worker = function () {
      if (index >= files.length) return Promise.resolve();
      const entry = files[index++];
      return Promise.resolve(remote.stat(props.sessionId, pathOf(entry), undefined)).then(function (response) {
        const value = hostPickerValueOf(response);
        if (value !== undefined) {
          const ms = hostPickerMtimeOf(value.version);
          if (ms !== undefined) stamps[entry.name] = ms;
          if (typeof value.bytes === 'number' && entry.size === undefined) entry.size = value.bytes;
        }
        done += 1;
        if (done % 20 === 0 && gen === generation.current) setProgress({ done: done, total: files.length });
      }, function () {}).then(worker);
    };
    const lanes = [];
    for (let lane = 0; lane < 16; lane++) lanes.push(worker());
    Promise.all(lanes).then(function () {
      if (gen !== generation.current) return;
      setProgress(null);
      setEntries(function (current) {
        return hostPickerSortRows(current.map(function (entry) {
          if (entry.type === 'directory') return entry;
          return Object.assign({}, entry, {
            mtime: entry.mtime !== undefined ? entry.mtime : stamps[entry.name],
          });
        }));
      });
    });
  }

  function loadHost(target) {
    const gen = ++generation.current;
    setStatus('loading'); setError(''); setHint('');
    hostList(target).then(function (value) {
      if (gen !== generation.current) return;
      if (value === undefined) { fail(copy.listFailedPrefix + (target === undefined ? copy.hostHomeLabel : target) + '.'); return; }
      applyHostListing(value, target);
      decorateWithMtime(remoteInstance(), value.entries || [], function (entry) { return entry.path; }, gen);
    });
  }

  function resolveKnownRoot() {
    let known = rootRef.current;
    if (known === null && typeof rootOf === 'function') {
      try {
        const fromProps = rootOf();
        if (fromProps !== undefined && fromProps !== '') known = fromProps;
      } catch (e) { known = null; }
    }
    if (known !== null) rootRef.current = known;
    return known;
  }

  function loadProject(target) {
    const remote = remoteInstance();
    if (remote === undefined || typeof remote.list !== 'function') {
      const known = resolveKnownRoot();
      if (known !== null) {
        const sub = target && target !== '.' ? hostPickerJoinPath(known, target) : known;
        loadHost(sub);
        return;
      }
      fail(copy.workspaceUnavailable);
      return;
    }
    const gen = ++generation.current;
    setStatus('loading'); setError(''); setHint('');
    Promise.resolve(remote.list(props.sessionId, target, undefined)).then(function (response) {
      if (gen !== generation.current) return;
      const value = hostPickerValueOf(response);
      if (value === undefined) { fail(hostPickerErrorOf(response, copy.queryFailed)); return; }
      const base = listingPath(value, target);
      const list = value.entries || [];
      setEntries(hostPickerSortRows(list.map(function (entry) {
        return { name: entry.name, type: entry.type, size: entry.size, mtime: undefined, path: undefined };
      })));
      setScope('project'); setRel(base); setAbs(null); setCrumbs([]); setNarrow(false);
      setStatus('ready');
      decorateWithMtime(remote, list, function (entry) { return hostPickerJoinPath(base === '.' ? '' : base, entry.name); }, gen);
    }, function (cause) {
      if (gen === generation.current) fail(cause && cause.message ? cause.message : String(cause));
    });
  }

  function deriveRoot() {
    if (rootRef.current !== null) return Promise.resolve(rootRef.current);
    const remote = remoteInstance();
    if (remote === undefined || typeof remote.stat !== 'function') return Promise.resolve(undefined);
    let candidate = null;
    for (let k = 0; k < entries.length; k++) {
      if (entries[k].type !== 'directory') { candidate = entries[k]; break; }
    }
    if (candidate === null) return Promise.resolve(undefined);
    const relative = hostPickerJoinPath(relPath === '.' ? '' : relPath, candidate.name).replace(/^\/+/, '');
    const depth = relative.split(/[\\/]+/).filter(function (part) { return part !== ''; }).length;
    return Promise.resolve(remote.stat(props.sessionId, relative, undefined)).then(function (response) {
      const value = hostPickerValueOf(response);
      const absolutePath = value === undefined ? undefined : value.absolutePath;
      if (typeof absolutePath !== 'string' || absolutePath === '') return undefined;
      const parts = absolutePath.split(/[\\/]+/).filter(function (part) { return part !== ''; });
      if (depth >= parts.length) return undefined;
      const kept = parts.slice(0, parts.length - depth);
      if (kept.length === 0) return undefined;
      const prefix = absolutePath.indexOf('\\\\') === 0 ? '\\\\' : (absolutePath.indexOf('/') === 0 ? '/' : '');
      const joined = prefix + kept.join(absolutePath.indexOf('\\') >= 0 && absolutePath.indexOf('/') < 0 ? '\\' : '/');
      rootRef.current = joined;
      return joined;
    }, function () { return undefined; });
  }

  function enterOutside() {
    let known = rootRef.current;
    if (known === null && typeof rootOf === 'function') {
      try {
        const fromProps = rootOf();
        if (fromProps !== undefined && fromProps !== '') known = fromProps;
      } catch (e) { known = null; }
    }
    if (known !== null) rootRef.current = known;
    if (known === null) {
      deriveRoot().then(function (derived) {
        const parent = derived === undefined ? undefined : hostPickerParentOf(derived);
        if (parent === undefined) {
          loadHost(undefined);
          setHint(copy.fallbackHomeHint);
          return;
        }
        loadHost(parent);
      });
      return;
    }
    const outside = hostPickerParentOf(known);
    if (outside === undefined) { setHint(copy.projectVolumeRootHint); return; }
    loadHost(outside);
  }

  function goUp() {
    if (scope === 'host') {
      if (absPath === null) return;
      const up = hostPickerParentOf(absPath);
      if (up === undefined) { setHint(copy.volumeRootHint); return; }
      loadHost(up);
      return;
    }
    const parent = hostPickerParentOf(relPath);
    if (parent !== undefined) { loadProject(parent); return; }
    enterOutside();
  }

  function insert(target) {
    if (actions === undefined || typeof actions.insertText !== 'function') {
      setHint(copy.unavailableEditor);
      return;
    }
    const text = hostPickerMentionOf(target) + ' ';
    try {
      if (actions.insertText(text, typeof actions.captureInsertion === 'function' ? actions.captureInsertion() : undefined)) {
        onClose();
        return;
      }
    } catch (e) { /* fallback to clipboard */ }
    setHint(copy.copiedHint + text.trim());
    try { navigator.clipboard.writeText(text.trim()); } catch (e) { /* clipboard optional */ }
  }

  function submitManual() {
    const raw = manual.trim();
    if (raw === '') return;
    let target = raw;
    if (!hostPickerIsAbsolutePath(raw)) {
      const base = scope === 'host' ? absPath : (relPath === '.' ? '' : relPath);
      target = base === undefined || base === null || base === '' ? raw : hostPickerJoinPath(base, raw);
    }
    const gen = ++generation.current;
    setStatus('loading'); setError('');
    hostList(target).then(function (value) {
      if (gen !== generation.current) return;
      if (value === undefined) { insert(target); return; }
      applyHostListing(value, target);
      setManual('');
      decorateWithMtime(remoteInstance(), value.entries || [], function (entry) { return entry.path; }, gen);
    });
  }

  React.useEffect(function () {
    if (!props.open) return undefined;
    setHint('');
    setManual('');
    loadProject('.');
    const prevOverflow = typeof document !== 'undefined' && document.body ? document.body.style.overflow : '';
    if (typeof document !== 'undefined' && document.body) document.body.style.overflow = 'hidden';
    const onKey = function (event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('keydown', onKey, true);
    return function () {
      generation.current += 1;
      if (typeof document !== 'undefined') {
        document.removeEventListener('keydown', onKey, true);
        if (document.body) document.body.style.overflow = prevOverflow;
      }
    };
  }, [props.open]);

  if (!props.open) return null;

  const rows = entries.map(function (entry) {
    const isDir = entry.type === 'directory';
    const target = entry.path !== undefined ? entry.path : hostPickerJoinPath(relPath, entry.name);
    return h('button', {
      key: entry.name,
      type: 'button',
      className: 'mhp-row',
      title: target,
      onClick: function () {
        if (!isDir) { insert(target); return; }
        if (entry.path !== undefined) loadHost(target); else loadProject(target);
      },
    },
      h('span', { className: 'mhp-icon', key: 'i' }, isDir ? '\uD83D\uDCC1' : '\uD83D\uDCC4'),
      h('span', { className: 'mhp-name', key: 'n' }, entry.name),
      h('span', { className: 'mhp-size', key: 's' }, isDir ? '' : ([hostPickerHumanSize(entry.size), hostPickerStampText(entry.mtime)].filter(Boolean).join(' \u00B7 ') || '\u2014')),
    );
  });

  const body = [
    h('div', { className: 'mhp-head', key: 'head' },
      h('span', { className: 'mhp-title', key: 't' }, copy.title),
      h('span', { className: 'mhp-path', key: 'p', title: absPath !== null ? absPath : 'workspace: ' + relPath }, absPath !== null ? absPath : 'workspace: ' + relPath),
      progress !== null ? h('span', { className: 'mhp-path', key: 'prog' }, copy.datesPrefix + progress.done + '/' + progress.total) : null,
      scope === 'host' ? h('button', {
        className: 'mhp-crumb', key: 'pj', type: 'button', title: copy.project,
        onClick: function () { loadProject('.'); },
      }, copy.project) : null,
      h('button', { className: 'mhp-close', key: 'c', type: 'button', 'aria-label': copy.close, onClick: onClose }, '\u00D7'),
    ),
  ];

  if (scope === 'host' && crumbs.length > 0) {
    const crumbNodes = [];
    crumbs.forEach(function (crumb, index) {
      if (index > 0) crumbNodes.push(h('span', { className: 'mhp-sep', key: 's' + index }, '\u203A'));
      crumbNodes.push(h('button', {
        className: 'mhp-crumb', key: 'c' + index, type: 'button', title: crumb.path,
        onClick: function () { loadHost(crumb.path); },
      }, crumb.name));
    });
    body.push(h('div', { className: 'mhp-crumbs', key: 'crumbs' }, crumbNodes));
  }

  let listChildren = [
    h('button', { className: 'mhp-row', key: 'up', type: 'button', onClick: goUp },
      h('span', { className: 'mhp-icon', key: 'i' }, '\u2B06'),
      h('span', { className: 'mhp-name', key: 'n' }, '..'),
    ),
  ];
  if (scope === 'host' && narrow) listChildren.push(h('div', { className: 'mhp-note', key: 'outside' }, copy.directoriesOnlyNote));
  if (status === 'loading') listChildren.push(h('div', { className: 'mhp-note', key: 'l' }, copy.loading));
  if (status === 'error') listChildren.push(h('div', { className: 'mhp-error', key: 'e' }, error));
  if (status === 'ready' && rows.length === 0) listChildren.push(h('div', { className: 'mhp-note', key: 'empty' }, copy.empty));
  if (status === 'ready') listChildren = listChildren.concat(rows);
  body.push(h('div', { className: 'mhp-list', key: 'list' }, listChildren));
  if (hint !== '') body.push(h('div', { className: 'mhp-note', key: 'hint' }, hint));
  body.push(h('div', { className: 'mhp-foot', key: 'foot' },
    h('input', {
      className: 'mhp-input',
      key: 'in',
      placeholder: copy.placeholder,
      value: manual,
      onChange: function (event) { setManual(event.target.value); },
      onKeyDown: function (event) {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        submitManual();
      },
    }),
    h('button', {
      className: 'mhp-action', key: 'b', type: 'button', disabled: manual.trim() === '',
      onClick: submitManual,
    }, copy.insert),
  ));

  const card = h('div', {
    'data-mobile-nav': 'host-file-picker-card',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': copy.title,
    onClick: function (event) { event.stopPropagation(); },
  }, body);
  const overlay = h('div', {
    'data-mobile-nav': 'host-file-picker-overlay',
    onClick: onClose,
  }, card);
  const ReactDOM = componentsReactDom();
  if (ReactDOM && typeof document !== 'undefined' && document.body) {
    return ReactDOM.createPortal(overlay, document.body);
  }
  return overlay;
}

function hostPickerIsTouchMode() {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const q = typeof TOUCH_QUERY === 'string' ? TOUCH_QUERY : '(pointer: coarse)';
      return window.matchMedia(q).matches === true;
    }
  } catch (e) {}
  return false;
}

function ComposerFileButton(props) {
  const React = componentsReact();
  if (!React) return null;
  const h = React.createElement;
  const p = props || {};
  const t = componentsMobileT(p.t);
  const copy = hostPickerCopyOf();
  const busy = typeof p.useInput === 'function' ? p.useInput(function (state) { return state.phase !== 'plain'; }) : false;
  const subagent = typeof p.useSession === 'function' ? p.useSession(function (state) { return state.subagent !== null; }) : false;
  const disabled = !!(busy || subagent || p.locked === true);
  const hasHooks = typeof React.useState === 'function' && typeof React.useRef === 'function' && typeof React.useEffect === 'function';
  const openPair = hasHooks ? React.useState(false) : [false, function () {}];
  const hostPickerOpen = openPair[0];
  const setHostPickerOpen = openPair[1];
  const holdRef = hasHooks ? React.useRef(null) : { current: null };
  const desktopSuppressedRef = hasHooks ? React.useRef(0) : { current: 0 };

  const cancelLongPress = function () {
    const active = holdRef.current;
    if (active && active.timer) clearTimeout(active.timer);
    holdRef.current = null;
  };

  if (hasHooks) {
    React.useEffect(function () {
      return cancelLongPress;
    }, []);
  }

  const isTouch = hostPickerIsTouchMode();
  const buttonProps = {
    type: 'button',
    'data-mobile-nav': 'file-upload',
    'aria-label': t('fileUpload'),
    title: isTouch ? copy.buttonHint : (copy.desktopButtonHint || copy.title),
    disabled: disabled,
    onPointerDown: function (event) {
      cancelLongPress();
      desktopSuppressedRef.current = 0;
      if (disabled) return;
      if (typeof event.button === 'number' && event.button > 0) return;
      const target = event.currentTarget;
      const startX = typeof event.clientX === 'number' ? event.clientX : 0;
      const startY = typeof event.clientY === 'number' ? event.clientY : 0;
      const pointerId = event.pointerId;
      const touchNow = hostPickerIsTouchMode();
      if (touchNow) {
        const timer = setTimeout(function () {
          holdRef.current = null;
          if (target && target.dataset) target.dataset.mobileHostPickerConsumed = String(Date.now());
          if (typeof filePickerActiveClose === 'function') {
            try { filePickerActiveClose(); } catch (e) {}
          }
          try {
            if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(15);
          } catch (e) {}
          setHostPickerOpen(true);
        }, HOST_PICKER_LONG_PRESS_MS);
        holdRef.current = { timer: timer, x: startX, y: startY, pointerId: pointerId, touch: true, suppressed: false };
      } else {
        // On desktop, long-press must do nothing (suppress the trailing click
        // emitted when the mouse button is released after holding).
        const timer = setTimeout(function () {
          if (holdRef.current) {
            holdRef.current.timer = null;
            holdRef.current.suppressed = true;
          }
        }, HOST_PICKER_LONG_PRESS_MS);
        holdRef.current = { timer: timer, x: startX, y: startY, pointerId: pointerId, touch: false, suppressed: false };
      }
    },
    onPointerMove: function (event) {
      const active = holdRef.current;
      if (!active) return;
      if (active.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== active.pointerId) return;
      if (Math.hypot((event.clientX || 0) - active.x, (event.clientY || 0) - active.y) > HOST_PICKER_MOVE_SLOP_PX) {
        cancelLongPress();
      }
    },
    onPointerUp: function () {
      const active = holdRef.current;
      if (active && !active.touch && active.suppressed) {
        desktopSuppressedRef.current = Date.now();
      }
      cancelLongPress();
    },
    onPointerCancel: cancelLongPress,
    onPointerLeave: cancelLongPress,
    onClick: function (event) {
      if (disabled) return;
      if (hostPickerIsTouchMode()) {
        if (typeof p.onClick === 'function') p.onClick(event);
        return;
      }
      const suppressedAt = desktopSuppressedRef.current;
      if (suppressedAt > 0 && Date.now() - suppressedAt < 1000) {
        desktopSuppressedRef.current = 0;
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        return;
      }
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
      setHostPickerOpen(true);
      if (typeof p.onClick === 'function') p.onClick(event);
    },
    onContextMenu: function (event) {
      if (hostPickerIsTouchMode() && event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
    },
  };
  const button = h('button', buttonProps, h(IconPaperclip, { size: 16 }));
  if (!hostPickerOpen) return button;
  return h(
    React.Fragment,
    null,
    button,
    h(HostFilePickerModal, {
      open: true,
      onClose: function () { setHostPickerOpen(false); },
      sessionId: p.sessionId,
      inputActions: p.inputActions,
      remoteOf: p.remoteOf,
      directoriesOf: p.directoriesOf,
      rootOf: p.rootOf,
    }),
  );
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
let componentsFallbackNoticeTimer = null;

function clearComponentsFallbackNotice() {
  if (componentsFallbackNoticeTimer !== null) {
    clearTimeout(componentsFallbackNoticeTimer);
    componentsFallbackNoticeTimer = null;
  }
  if (typeof document !== 'undefined') {
    const prior = document.querySelector('[data-mobile-nav="file-share-toast"]');
    if (prior) prior.remove();
  }
}

function showComponentsFallbackNotice(text) {
  clearComponentsFallbackNotice();
  const node = document.createElement('div');
  node.dataset.mobileNav = 'file-share-toast';
  node.setAttribute('role', 'status');
  node.textContent = text;
  document.body.appendChild(node);
  componentsFallbackNoticeTimer = setTimeout(function () {
    componentsFallbackNoticeTimer = null;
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
    const root = anchor && typeof anchor.closest === 'function'
      ? (anchor.closest('[data-files-state="tree"]') || anchor.closest('[data-files-page]'))
      : null;
    if (!root) return undefined;

    const onClick = function (event) {
      event.preventDefault();
      event.stopPropagation();
      const button = event.currentTarget;
      const path = button && button.parentElement ? button.parentElement.getAttribute('data-files-path') : null;
      if (path) latest.current.share(path);
    };

    const decorate = function () {
      const body = root.querySelector('[data-files-body]');
      if (!body) return;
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
    observer.observe(root, { childList: true, subtree: true });
    decorate();
    return function () {
      observer.disconnect();
      if (raf !== 0) cancelAnimationFrame(raf);
      decorateRef.current = null;
      const injected = root.querySelectorAll('[data-mobile-nav="' + FILE_ROW_BUTTON + '"]');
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
function parseDeliveryActionUrl(actionUrl) {
  if (typeof actionUrl !== 'string' || !actionUrl) return null;
  try {
    const url = new URL(actionUrl, 'http://dsha.invalid/');
    const pathname = url.pathname.replace(/^\/+/, '');
    let kind = null;
    if (pathname === 'api/present.open') kind = 'presented';
    else if (pathname === 'api/changes.open') kind = 'changed';
    else return null;
    const sessionId = url.searchParams.get('sessionId');
    const seqRaw = url.searchParams.get('seq');
    const indexRaw = url.searchParams.get('index');
    if (!sessionId || !/^\d+$/.test(seqRaw || '') || !/^\d+$/.test(indexRaw || '')) return null;
    return { kind: kind, sessionId: sessionId, seq: Number(seqRaw), index: Number(indexRaw) };
  } catch {
    return null;
  }
}

async function prepareNativeFile(sessionId, pathOrTarget, destination, signal) {
  const isActionTarget = pathOrTarget && typeof pathOrTarget === 'object' && typeof pathOrTarget.actionUrl === 'string';
  const resolvedSessionId = typeof sessionId === 'string' && sessionId
    ? sessionId
    : (isActionTarget ? (parseDeliveryActionUrl(pathOrTarget.actionUrl) || {}).sessionId : '');
  if (!nativeFileBridgeAvailable() || typeof resolvedSessionId !== 'string' || !resolvedSessionId) {
    throw new Error('File transfer is unavailable');
  }
  if (!isActionTarget && (typeof pathOrTarget !== 'string' || !pathOrTarget)) {
    throw new Error('File transfer is unavailable');
  }
  const payload = isActionTarget
    ? { sessionId: resolvedSessionId, actionUrl: pathOrTarget.actionUrl }
    : { sessionId: resolvedSessionId, path: pathOrTarget };
  const response = await fetch('/api/dsha/files/prepare', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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
let nativeFileSheetOwner = null;

function closeNativeFileSheetFor(owner) {
  if (nativeFileSheetClose && (owner === undefined || (owner !== null && nativeFileSheetOwner === owner))) {
    nativeFileSheetClose();
  }
}

/**
 * Show the native file-action sheet: one open at a time, backdrop click or
 * Escape closes, Tab is trapped inside the panel, background scroll is locked,
 * focus returns to the opener on close. A trailing close action is always appended.
 * @param {string} name sheet title (also its aria-label)
 * @param {Array<{label: string, run: Function}>} actions sheet actions
 * @param {object} [owner] optional ownership token for scoped teardown
 * @returns {Function} close function
 */
function showNativeFileSheet(name, actions, owner) {
  if (nativeFileSheetClose) nativeFileSheetClose();
  const copy = nativeFileCopyOf();
  const previous = document.activeElement;
  const prevBodyOverflow = document.body ? document.body.style.overflow : '';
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
  const blockBackdropScroll = function (event) {
    if (!panel.contains(event.target)) event.preventDefault();
  };
  const close = function () {
    if (closed) return;
    closed = true;
    backdrop.removeEventListener('touchmove', blockBackdropScroll);
    backdrop.removeEventListener('wheel', blockBackdropScroll);
    backdrop.remove();
    document.removeEventListener('keydown', key);
    if (document.body) document.body.style.overflow = prevBodyOverflow;
    if (nativeFileSheetClose === close) {
      nativeFileSheetClose = null;
      nativeFileSheetOwner = null;
    }
    if (previous && previous.isConnected && typeof previous.focus === 'function') {
      previous.focus({ preventScroll: true });
    }
  };
  const key = function (event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (event.key === 'Tab') {
      const buttons = Array.from(panel.querySelectorAll('button'));
      if (buttons.length === 0) return;
      const index = buttons.indexOf(document.activeElement);
      if (index === -1 || (event.shiftKey && index <= 0) || (!event.shiftKey && index === buttons.length - 1)) {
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
  backdrop.addEventListener('touchmove', blockBackdropScroll, { passive: false });
  backdrop.addEventListener('wheel', blockBackdropScroll, { passive: false });
  backdrop.appendChild(panel);
  if (document.body) document.body.style.overflow = 'hidden';
  document.body.appendChild(backdrop);
  document.addEventListener('keydown', key);
  nativeFileSheetClose = close;
  nativeFileSheetOwner = owner || null;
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
          closeNativeFileSheetFor(identity);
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
  return { busy: busy, transfer: transfer, ownerRef: lifetime };
}

/**
 * Open the native action menu for one file or delivery actionUrl: download,
 * save as, share, and (for images) save to gallery, under the file name.
 * @param {string|object} pathOrTarget workspace path or `{ actionUrl, label }`
 * @param {Function} transfer transfer(target, destination) from the hook
 * @param {boolean} [image] force the image arm; defaults to path sniffing
 * @param {object} [owner] optional ownership token for scoped teardown
 * @returns {Function} sheet close function
 */
function openNativeFileMenu(pathOrTarget, transfer, image, owner) {
  const titleName = typeof pathOrTarget === 'string'
    ? fileNameOf(pathOrTarget)
    : (pathOrTarget && typeof pathOrTarget.label === 'string' && pathOrTarget.label ? pathOrTarget.label : 'file');
  const isImage = image === undefined
    ? (typeof pathOrTarget === 'string' ? componentsImagePath(pathOrTarget) : componentsImagePath(titleName))
    : image;
  const copy = nativeFileCopyOf();
  const actions = [
    {
      label: copy.download + ' · Download/DSHA',
      run: function () {
        transfer(pathOrTarget, 'downloads');
      },
    },
    {
      label: copy.saveas,
      run: function () {
        transfer(pathOrTarget, 'saveas');
      },
    },
    {
      label: copy.share,
      run: function () {
        transfer(pathOrTarget, 'share');
      },
    },
  ];
  if (isImage) {
    actions.push({
      label: copy.gallery,
      run: function () {
        transfer(pathOrTarget, 'gallery');
      },
    });
  }
  return showNativeFileSheet(titleName, actions, owner);
}

/**
 * Best-effort filename lookup from surrounding DSH 0.2.2+ deliverables DOM
 * when a slot provides only `{ actionUrl }` without `absolutePath` or `label`.
 * Enables accurate sheet titles and image/gallery detection on Android DSHA.
 * @param {Element|null} node clicked action button
 * @returns {string} inferred basename or empty string
 */
function inferDeliveryLabel(node) {
  if (!node || typeof node.closest !== 'function') return '';
  const presented = node.closest('[data-presented-file]');
  if (presented && typeof presented.querySelector === 'function') {
    const nameEl = presented.querySelector('[class*="_fileName"]');
    const text = nameEl && typeof nameEl.textContent === 'string' ? nameEl.textContent.trim() : '';
    if (text) return fileNameOf(text);
    const previewBtn = presented.querySelector('button[title]');
    const title = previewBtn && typeof previewBtn.getAttribute === 'function' ? previewBtn.getAttribute('title') : '';
    if (title) return fileNameOf(title);
  }
  const review = node.closest('[data-changes-review]');
  if (review && typeof review.querySelector === 'function') {
    const fileBtn = review.querySelector('[data-review-file]');
    const raw = fileBtn && typeof fileBtn.getAttribute === 'function'
      ? (fileBtn.getAttribute('data-review-file') || fileBtn.getAttribute('title') || '')
      : '';
    if (raw) return fileNameOf(raw);
  }
  return '';
}

/**
 * The native download + more-actions button pair for one file path or action target.
 * @param {{path: string|object, transfer: Function, busy: boolean, ownerRef?: object}} props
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
  const ownerRef = p.ownerRef;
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
          if (p.busy) return;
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
          if (p.busy) return;
          let target = path;
          if (target && typeof target === 'object' && typeof target.actionUrl === 'string' && !target.label) {
            const inferred = inferDeliveryLabel(event.currentTarget || event.target);
            if (inferred) target = { actionUrl: target.actionUrl, label: inferred };
          }
          // Read ownerRef at click time (never during initial render, before useEffect runs).
          openNativeFileMenu(target, transfer, undefined, ownerRef ? ownerRef.current : undefined);
        },
      },
      '⋯',
    ),
  ]);
}

/**
 * Native button pair bound to one absolute path or delivery actionUrl + session.
 * Note: DSH 0.2.2+ `deliverables.*.actions` passes `available` for the Host
 * desktop opener (`workspaceDesktop().available`, used by `open-in-app`), NOT
 * for mobile HTTP downloads via `/api/dsha/files/prepare` — headless/remote
 * Hosts report `available: false` while Android DSHA downloads remain valid.
 * `pending` IS respected so buttons disable while a card action is in flight.
 */
function NativeFileActions(props) {
  const React = componentsReact();
  if (!React) return null;
  const p = props || {};
  const parsed = typeof p.absolutePath === 'string' && p.absolutePath ? null : parseDeliveryActionUrl(p.actionUrl);
  const sessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : (parsed ? parsed.sessionId : '');
  const target = typeof p.absolutePath === 'string' && p.absolutePath
    ? p.absolutePath
    : { actionUrl: p.actionUrl, label: typeof p.label === 'string' ? p.label : '' };
  const flow = useNativeFileTransfer(sessionId);
  return React.createElement(NativeFileButtons, {
    path: target,
    transfer: flow.transfer,
    busy: flow.busy || p.pending === true,
    ownerRef: flow.ownerRef,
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
        openNativeFileMenu(latest.current.path, latest.current.transfer, true, flow.ownerRef ? flow.ownerRef.current : undefined);
      };
      root.addEventListener('contextmenu', open);
      return function () {
        root.removeEventListener('contextmenu', open);
        closeNativeFileSheetFor(flow.ownerRef ? flow.ownerRef.current : undefined);
      };
    },
    [p.sessionId, p.absolutePath],
  );

  const children = [h(NativeFileButtons, { key: 'pair', path: p.absolutePath, transfer: flow.transfer, busy: flow.busy, ownerRef: flow.ownerRef })];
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
      const rootEl = anchorEl && typeof anchorEl.closest === 'function'
        ? (anchorEl.closest('[data-files-state="tree"]') || anchorEl.closest('[data-files-page]'))
        : null;
      if (!rootEl) return undefined;

      const click = function (event) {
        const body = rootEl.querySelector('[data-files-body]');
        if (!body) return;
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
        else openNativeFileMenu(path, latest.current.transfer, undefined, flow.ownerRef ? flow.ownerRef.current : undefined);
      };

      const decorate = function () {
        const body = rootEl.querySelector('[data-files-body]');
        if (!body) return;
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
      observer.observe(rootEl, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-files-state', 'data-files-entry', 'data-files-path'],
      });
      rootEl.addEventListener('click', click);
      decorateRef.current = decorate;
      decorate();
      return function () {
        observer.disconnect();
        if (raf) cancelAnimationFrame(raf);
        rootEl.removeEventListener('click', click);
        const injected = rootEl.querySelectorAll('[data-dsha-row-actions]');
        for (const controls of injected) controls.remove();
        decorateRef.current = null;
        closeNativeFileSheetFor(flow.ownerRef ? flow.ownerRef.current : undefined);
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
  if (!nativeFileBridgeAvailable()) return null;
  const hasPath = typeof p.absolutePath === 'string' && p.absolutePath.length > 0;
  const hasAction = parseDeliveryActionUrl(p.actionUrl) !== null;
  if (!hasPath && !hasAction) return null;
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
      actionUrl: p.actionUrl !== undefined ? p.actionUrl : defaults.actionUrl,
      available: p.available !== undefined ? p.available : defaults.available,
      pending: p.pending !== undefined ? p.pending : defaults.pending,
      onAction: p.onAction !== undefined ? p.onAction : defaults.onAction,
      label: p.label !== undefined ? p.label : defaults.label,
    });
  };
}

// ---------------------------------------------------------------------------
// installNativeFileActions — sheet/row styles + long-press image save
// ---------------------------------------------------------------------------

const nativeFileTransferStack = [];
let nativeFileTransferInitial = null;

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
    '[data-files-body] li[data-files-entry="file"]:has(>[data-dsha-row-actions])>button:first-child,[data-files-body] li[data-files-entry="file"]:has(>[data-dsha-row-actions])>div:first-child{flex:1;min-width:0}',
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
            // Gallery materializes the original in the WebView, unlike streamed host transfers.
            const maximum = FILE_SHARE_READ_MAX_BYTES;
            const header = response.headers.get('content-length');
            const length = header == null || !header.trim() ? null : Number(header);
            if (!mime.startsWith('image/') || (length !== null && (!Number.isSafeInteger(length) || length < 0 || length > maximum)) || !response.body) {
              if (response.body) await response.body.cancel();
              throw new Error('Original image is unsupported or exceeds 200 MiB');
            }
            const reader = response.body.getReader();
            const chunks = [];
            let bytes = 0;
            try {
              for (;;) {
                const { done, value } = await reader.read();
                imageLifetime.signal.throwIfAborted();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > maximum || (length !== null && bytes > length)) {
                  throw new Error('Original image exceeds the allowed size');
                }
                if (value.byteLength) chunks.push(value);
              }
            } catch (error) {
              try { await reader.cancel(); } catch {}
              throw error;
            } finally {
              reader.releaseLock();
            }
            if (!bytes || (length !== null && bytes !== length)) throw new Error('Original image metadata changed');
            const file = new File(chunks, name || 'image', { type: mime });
            if (file.size !== bytes || file.type !== mime) throw new Error('Original image metadata changed');
            const result = await bridge.saveImage(file);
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
    ], imageLifetime);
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
  if (nativeFileTransferStack.length === 0) {
    nativeFileTransferInitial = {
      hadOwn: Object.prototype.hasOwnProperty.call(window, 'DSHAFileTransfer'),
      value: window.DSHAFileTransfer,
    };
  }
  nativeFileTransferStack.push(face);
  window.DSHAFileTransfer = face;
  let disposed = false;
  return function () {
    if (disposed) return;
    disposed = true;
    imageLifetime.abort();
    cancelHold();
    closeNativeFileSheetFor(imageLifetime);
    style.remove();
    const idx = nativeFileTransferStack.lastIndexOf(face);
    if (idx !== -1) nativeFileTransferStack.splice(idx, 1);
    if (nativeFileTransferStack.length === 0) {
      clearComponentsFallbackNotice();
      const initial = nativeFileTransferInitial;
      nativeFileTransferInitial = null;
      if (window.DSHAFileTransfer === face) {
        if (initial && initial.hadOwn) window.DSHAFileTransfer = initial.value;
        else delete window.DSHAFileTransfer;
      }
    } else if (window.DSHAFileTransfer === face) {
      window.DSHAFileTransfer = nativeFileTransferStack[nativeFileTransferStack.length - 1];
    }
  };
}
