// locales.js — English-only copy for the Mobile component (spigToolkit.mobile).
// Plain-JS part inlined inside an IIFE by scripts/build.mjs: top-level
// declarations only, no module syntax.
// Sources (upstream dsh-web-mobile client + DSHA tools):
//   MOBILE_EN_LOCALE      <- i18n/locales.ts (English dict, footer settings entry removed)
//   FILE_SHARE_EN_LOCALE  <- components/file-share-locale.ts (English dict)
//   ATTACHMENT_EN_LOCALE  <- effects/attachment-mention.ts (English dict)
//   NATIVE_FILE_COPY      <- tools/mobile-locales.json (fileActions English strings)
// All dictionaries are flat { key: englishString } maps. Registering with the
// host locale service, when needed, wraps one as { en: DICT }.

const MOBILE_NS = 'spigToolkit.mobile';

const MOBILE_EN_LOCALE = {
  open: 'Open directory',
  back: 'Back',
  backToConversation: 'Back to conversation',
  sessionLog: 'Session log',
  downloadMenu: 'Downloads',
  downloads: 'Downloads history',
  files: 'Files',
  fileUpload: 'Add files',
  fileUploadImage: 'Upload image',
  fileUploadAttachment: 'Upload attachment',
  previewFullscreen: 'Fullscreen preview',
  previewExitFullscreen: 'Exit fullscreen',
  questionExpand: 'Expand answer',
  questionCollapse: 'Collapse answer',
  deleteSession: 'Delete session',
  deleteConfirmTitle: 'Delete session?',
  deleteConfirmDesc: 'The session “{title}” will be closed first. Its logs move to the physical trash (.sessions-trash) on the Host. They cannot be restored through the Archive interface and need manual recovery on the Host. This cannot be undone.',
  deleteConfirmYes: 'Delete',
  deleteConfirmNo: 'Cancel',
  deletePending: 'Deleting…',
  deleteErrorBusy: 'This session is running and could not be stopped. Try again later.',
  deleteErrorNotFound: 'The session does not exist or was already deleted.',
  deleteErrorResolve: 'Could not identify the session to delete. Please try again.',
  deleteErrorProtected: 'This session is protected in the Safe and cannot be deleted. Unprotect it first, then try again.',
  deleteErrorProtectionUnknown: 'Protection could not be verified, so nothing was deleted and the original logs are retained. Try again later.',
  deleteErrorRecoveryRequired: 'Delete did not finish cleanly and the logs need manual recovery on the Host. Open the Host trash and recover them manually.',
  deleteErrorGeneric: 'Delete failed: {message}',
  deletePartialWarning: 'Delete completed, but attention is required: {warnings} The logs are in the physical trash (.sessions-trash); verify them on the Host.',
};

const FILE_SHARE_NS = 'spigToolkit.mobile.fileShare';

const FILE_SHARE_EN_LOCALE = {
  shareFile: 'Share "{name}"',
  downloadFile: 'Download "{name}"',
  sharing: 'Preparing file…',
  downloadedUnsupported: 'Direct sharing is unavailable here; a download has started — confirm it at the location your system shows',
  downloadedTooLarge: 'The file is over 50 MB; a download has started — confirm it at the location your system shows',
  downloadedShareFailed: 'Sharing did not finish; a download has started — confirm it at the location your system shows',
  errorTooLarge: 'The file is too large (over 200 MB) to share or download on mobile',
  errorNotFound: 'The file no longer exists or was moved',
  errorGeneric: 'Share failed: {message}',
};

const ATTACHMENT_NS = 'spigToolkit.mobile.attachments';

const ATTACHMENT_EN_LOCALE = {
  section: 'Attachments in this message',
  'kind.file': 'File',
  'kind.image': 'Image',
  'status.uploading': 'Uploading',
  'status.failed': 'Upload failed',
  unnamed: 'Attachment {n}',
  mention: 'attachment',
};

const NATIVE_FILE_COPY = Object.freeze({
  download: 'Download',
  more: 'More file actions',
  saveas: 'Save as…',
  share: 'Share',
  gallery: 'Save to gallery',
  records: 'Downloads',
  close: 'Cancel',
  queued: 'Added to downloads. View progress in Downloads.',
  preparing: 'Preparing file…',
  sharing: 'Preparing to share. The system share picker will open when ready.',
  saving: 'Preparing Save as. Choose a destination when ready.',
  shareLimit: 'System sharing is limited to 32 MiB. Use Download or Save as for larger files.',
  failed: 'File action failed: ',
});

const HOST_FILE_PICKER_COPY = Object.freeze({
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
  desktopButtonHint: 'Browse host files',
});

/**
 * Build an English translator over a flat { key: template } dictionary.
 * Canonical call: makeEnglishTranslator(MOBILE_EN_LOCALE). The two-argument
 * form makeEnglishTranslator(ns, dict) is tolerated (the namespace argument
 * is ignored; the dictionary wins), matching call sites ported from code
 * that binds translators per namespace.
 * @param {object|string} dictOrNs flat English dictionary, or a namespace id
 * @param {object} [maybeDict] flat English dictionary (namespace form only)
 * @returns {(key: string, params?: object) => string} translator that reads
 *   dict[key] ?? key and interpolates {name} placeholders from params
 */
function makeEnglishTranslator(dictOrNs, maybeDict) {
  const dict = maybeDict && typeof maybeDict === 'object' ? maybeDict : dictOrNs;
  const source = dict && typeof dict === 'object' ? dict : {};
  return function englishTranslator(key, params) {
    const template = source[key] ?? key;
    if (!params) return template;
    return String(template).replace(/\{([^{}]+)\}/g, (match, name) =>
      params[name] !== undefined ? String(params[name]) : match);
  };
}
