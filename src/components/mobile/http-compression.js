/**
 * Host HTTP compression settings route for the Mobile component.
 *
 * Reads the active DSH Host `webServer` compression state and reads/updates the
 * native `webserver` compression keys (`compression`, `compressionLevel`,
 * `compressionThresholdBytes`) in the active profile's `cordis.patch.yml`.
 *
 * Preserves existing `host`/`port`/`tls` overrides (and uses dynamic `!!js`
 * `ctx.webStartup` expressions when creating a new `webserver` override so
 * launch-time `--host`/`--port`/`--tls` flags are never pinned). Never exposes
 * raw host filesystem paths.
 */
import { randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isMap, isSeq, parseDocument } from 'yaml';
import { admittedBrowserOwner } from '../../core/browser-owner.js';

export const HTTP_COMPRESSION_PATH = '/api/mobile-nav.http-compression';
export const DEFAULT_COMPRESSION_LEVEL = 1;
export const DEFAULT_COMPRESSION_THRESHOLD_BYTES = 1024;

const MAX_BODY_BYTES = 16_384;
const JS_TAG = { tag: 'tag:yaml.org,2002:js', resolve: (value) => value };
const DEFAULT_DYNAMIC_HOST_EXPR = "ctx.webStartup?.host ?? '127.0.0.1'";
const DEFAULT_DYNAMIC_PORT_EXPR = 'ctx.webStartup?.port ?? 3080';
const DEFAULT_DYNAMIC_TLS_EXPR = 'ctx.webStartup?.tls';
const writeQueues = new Map();

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function failure(status, code, message) {
  return jsonResponse({ error: { code, message } }, status);
}

function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const host = request.headers.get('host') ?? new URL(request.url).host;
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function parsePatchYaml(rawText) {
  const doc = parseDocument(rawText, { customTags: [JS_TAG] });
  if (doc.errors.length > 0) {
    throw new Error('Profile patch file has invalid YAML syntax.');
  }
  return doc;
}

function findLastWebserverOverride(doc) {
  if (!isSeq(doc.contents)) return undefined;
  let match;
  for (const item of doc.contents.items) {
    if (isMap(item) && item.get('id') === 'webserver') {
      match = item;
    }
  }
  return match;
}

function createJsExprNode(doc, expression) {
  const node = doc.createNode(expression);
  node.tag = 'tag:yaml.org,2002:js';
  return node;
}

function createDynamicWebserverConfig(doc, enabled) {
  const config = doc.createNode({});
  config.set('host', createJsExprNode(doc, DEFAULT_DYNAMIC_HOST_EXPR));
  config.set('port', createJsExprNode(doc, DEFAULT_DYNAMIC_PORT_EXPR));
  config.set('tls', createJsExprNode(doc, DEFAULT_DYNAMIC_TLS_EXPR));
  config.set('compression', enabled ? 'gzip' : 'none');
  if (enabled) {
    config.set('compressionLevel', DEFAULT_COMPRESSION_LEVEL);
    config.set('compressionThresholdBytes', DEFAULT_COMPRESSION_THRESHOLD_BYTES);
  }
  return config;
}

function readPositiveInt(value, fallback) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** Resolve the active profile's `cordis.patch.yml` path from Cordis services. */
export function resolvePatchPath(ctx) {
  const profile = ctx?.get?.('profileContext');
  if (typeof profile?.patchPath === 'string' && profile.patchPath.trim() !== '') {
    return profile.patchPath;
  }
  if (typeof profile?.dir === 'string' && profile.dir.trim() !== '') {
    return join(profile.dir, 'cordis.patch.yml');
  }
  const editor = ctx?.get?.('configEditor');
  if (typeof editor?.documentPath === 'string' && editor.documentPath.trim() !== '') {
    return editor.documentPath;
  }
  return null;
}

/** Inspect the live DSH Host WebServer instance for active HTTP gzip state. */
export function readLiveHttpCompression(ctx) {
  const webServer = ctx?.get?.('webServer');
  if (!webServer || typeof webServer !== 'object') {
    return { active: null, level: DEFAULT_COMPRESSION_LEVEL, thresholdBytes: DEFAULT_COMPRESSION_THRESHOLD_BYTES, liveConfig: null };
  }
  const config = webServer.config && typeof webServer.config === 'object' ? webServer.config : null;
  let active = null;
  if (config?.compression === 'gzip' || typeof webServer.gzip === 'function') {
    active = true;
  } else if (config?.compression === 'none' || ('gzip' in webServer && webServer.gzip === undefined)) {
    active = false;
  }
  const level = readPositiveInt(config?.compressionLevel, DEFAULT_COMPRESSION_LEVEL);
  const thresholdBytes = readPositiveInt(config?.compressionThresholdBytes, DEFAULT_COMPRESSION_THRESHOLD_BYTES);
  const host = typeof config?.host === 'string' && config.host ? config.host
    : (typeof webServer.host === 'string' && webServer.host ? webServer.host : undefined);
  const port = typeof config?.port === 'number' && Number.isInteger(config.port) && config.port >= 0 && config.port <= 65535
    ? config.port
    : (typeof webServer.port === 'number' && Number.isInteger(webServer.port) && webServer.port >= 0 && webServer.port <= 65535 ? webServer.port : undefined);
  const tls = config?.tls && typeof config.tls === 'object' && typeof config.tls.certFile === 'string' && typeof config.tls.keyFile === 'string'
    ? { certFile: config.tls.certFile, keyFile: config.tls.keyFile }
    : undefined;
  const liveConfig = host !== undefined && port !== undefined ? { host, port, ...(tls ? { tls } : {}) } : null;
  return { active, level, thresholdBytes, liveConfig };
}

/** Read the configured HTTP compression state from a `cordis.patch.yml` text. */
export function readPatchHttpCompression(rawText, { fallbackEnabled = null, fallbackLevel = DEFAULT_COMPRESSION_LEVEL, fallbackThresholdBytes = DEFAULT_COMPRESSION_THRESHOLD_BYTES } = {}) {
  if (typeof rawText !== 'string' || rawText.trim() === '') {
    return {
      configured: fallbackEnabled,
      hasOverride: false,
      level: fallbackLevel,
      thresholdBytes: fallbackThresholdBytes,
    };
  }
  const doc = parsePatchYaml(rawText);
  const row = findLastWebserverOverride(doc);
  if (!row) {
    return {
      configured: fallbackEnabled,
      hasOverride: false,
      level: fallbackLevel,
      thresholdBytes: fallbackThresholdBytes,
    };
  }
  const config = row.get('config', true);
  if (!isMap(config)) {
    return {
      configured: false,
      hasOverride: true,
      level: fallbackLevel,
      thresholdBytes: fallbackThresholdBytes,
    };
  }
  const mode = config.get('compression');
  const configured = mode === 'gzip';
  const level = readPositiveInt(config.get('compressionLevel'), fallbackLevel);
  const thresholdBytes = readPositiveInt(config.get('compressionThresholdBytes'), fallbackThresholdBytes);
  return { configured, hasOverride: true, level, thresholdBytes };
}

/**
 * Pure comment-preserving update of `cordis.patch.yml` for `webserver` HTTP gzip.
 * Preserves existing `host`, `port`, `tls`, comments, and `!!js` tags. When no
 * `webserver` override exists yet, writes dynamic `!!js ctx.webStartup` entries
 * instead of pinning live launch-time host/port/tls values.
 */
export function updatePatchHttpCompression(rawText, enabled, { liveConfig = null } = {}) {
  const text = typeof rawText === 'string' ? rawText : '';
  const useCrlf = text.includes('\r\n');
  const normalized = useCrlf ? text.replaceAll('\r\n', '\n') : text;
  const doc = normalized.trim() === '' ? parsePatchYaml('[]\n') : parsePatchYaml(normalized);
  if (doc.contents === null) {
    doc.contents = doc.createNode([]);
  }
  if (!isSeq(doc.contents)) {
    throw new Error('Profile patch root must be a YAML sequence.');
  }
  let row = findLastWebserverOverride(doc);
  if (row) {
    let config = row.get('config', true);
    if (!isMap(config)) {
      config = createDynamicWebserverConfig(doc, enabled);
      row.set('config', config);
    } else if (enabled) {
      config.set('compression', 'gzip');
      if (!config.has('compressionLevel')) config.set('compressionLevel', DEFAULT_COMPRESSION_LEVEL);
      if (!config.has('compressionThresholdBytes')) config.set('compressionThresholdBytes', DEFAULT_COMPRESSION_THRESHOLD_BYTES);
    } else {
      config.set('compression', 'none');
    }
  } else {
    if (liveConfig === false) {
      throw new Error('Cannot add webserver override without known host and port.');
    }
    const entry = doc.createNode({ id: 'webserver' });
    entry.set('config', createDynamicWebserverConfig(doc, enabled));
    doc.contents.add(entry);
  }
  const rendered = doc.toString({ lineWidth: 0 });
  return useCrlf ? rendered.replaceAll('\n', '\r\n') : rendered;
}

async function readOptionalFile(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

async function writeFileAtomic(filePath, content) {
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tempPath, content, 'utf8');
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

function serializeByPath(filePath, task) {
  const previous = writeQueues.get(filePath) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const settled = run.finally(() => {
    if (writeQueues.get(filePath) === settled) writeQueues.delete(filePath);
  });
  writeQueues.set(filePath, settled);
  return run;
}

/** Read combined live + configured HTTP compression status for the active Host profile. */
export async function readHttpCompressionStatus(ctx, overrides = {}) {
  const patchPath = overrides.patchPath !== undefined ? overrides.patchPath : resolvePatchPath(ctx);
  const live = overrides.live !== undefined ? overrides.live : readLiveHttpCompression(ctx);
  if (!patchPath) {
    return {
      available: false,
      reason: 'profile-unavailable',
      active: live.active,
      configured: live.active,
      restartRequired: false,
      level: live.level,
      thresholdBytes: live.thresholdBytes,
    };
  }
  const raw = await readOptionalFile(patchPath);
  const patch = readPatchHttpCompression(raw, {
    fallbackEnabled: live.active,
    fallbackLevel: live.level,
    fallbackThresholdBytes: live.thresholdBytes,
  });
  const canWrite = patch.hasOverride || live.liveConfig !== null;
  return {
    available: canWrite,
    ...(canWrite ? {} : { reason: 'webserver-config-unavailable' }),
    active: live.active,
    configured: patch.configured,
    restartRequired: live.active !== null && patch.configured !== null && live.active !== patch.configured,
    level: patch.level,
    thresholdBytes: patch.thresholdBytes,
  };
}

/** Persist the desired HTTP compression setting in the active profile's `cordis.patch.yml`. */
export async function setHttpCompressionEnabled(ctx, enabled, overrides = {}) {
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled must be a boolean.');
  }
  const patchPath = overrides.patchPath !== undefined ? overrides.patchPath : resolvePatchPath(ctx);
  if (!patchPath) {
    const error = new Error('Active DSH profile patch is unavailable on this host.');
    error.code = 'profile-unavailable';
    throw error;
  }
  const live = overrides.live !== undefined ? overrides.live : readLiveHttpCompression(ctx);
  return serializeByPath(patchPath, async () => {
    const raw = await readOptionalFile(patchPath);
    const next = updatePatchHttpCompression(raw, enabled, { liveConfig: live.liveConfig });
    await writeFileAtomic(patchPath, next);
    return readHttpCompressionStatus(ctx, { patchPath, live });
  });
}

async function readJsonBody(request) {
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
    const error = new Error('Request body too large.');
    error.code = 'payload-too-large';
    throw error;
  }
  return JSON.parse(text);
}

/** Handle authenticated GET/POST requests for `/api/mobile-nav.http-compression`. */
export async function handleHttpCompressionRequest(ctx, request, overrides = {}) {
  if (!admittedBrowserOwner(ctx?.get?.('connection'), request)) {
    return failure(403, 'forbidden', 'Browser owner session required.');
  }
  if (request.method === 'GET') {
    try {
      return jsonResponse(await readHttpCompressionStatus(ctx, overrides));
    } catch {
      return failure(500, 'read-failed', 'Could not read HTTP compression configuration.');
    }
  }
  if (request.method === 'POST') {
    if (!sameOrigin(request)) {
      return failure(403, 'cross-origin', 'Origin host mismatch.');
    }
    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      if (error?.code === 'payload-too-large') return failure(413, 'payload-too-large', 'Request body too large.');
      return failure(400, 'invalid-body', 'Expected a JSON body of the form { "enabled": boolean }.');
    }
    if (typeof body?.enabled !== 'boolean') {
      return failure(400, 'invalid-body', 'Expected a JSON body of the form { "enabled": boolean }.');
    }
    try {
      return jsonResponse(await setHttpCompressionEnabled(ctx, body.enabled, overrides));
    } catch (error) {
      const code = error?.code === 'profile-unavailable' ? 'profile-unavailable' : 'save-failed';
      const status = code === 'profile-unavailable' ? 503 : 500;
      return failure(status, code, 'Could not update HTTP compression configuration.');
    }
  }
  return failure(405, 'method-not-allowed', 'GET or POST required.');
}

/** Register `/api/mobile-nav.http-compression` on Connection Fetch. */
export function installHttpCompressionRoute(ctx) {
  ctx.inject(['connection', 'connection.authentication'], (scope) => {
    const connection = scope.get('connection');
    if (typeof connection?.fetch?.register !== 'function') return;
    scope.effect(() => connection.fetch.register({
      path: HTTP_COMPRESSION_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: (request) => handleHttpCompressionRequest(scope, request),
    }), 'spig-dsh-toolkit:mobile: http-compression route');
  });
}
