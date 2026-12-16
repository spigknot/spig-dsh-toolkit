/**
 * Host directory listing route for the Mobile composer long-press host file picker.
 *
 * Registers one exact, owner-authenticated Fetch route on the Connection `/api`
 * channel:
 *
 *   GET /api/mobile-nav.host-files.list?path=<absolute directory>
 *
 * Only the browser owner Peer reaches this route (when Connection exposes
 * `admit` + `browserPeer`). It returns directory listings only — never file
 * contents — so the composer picker can navigate above the Session workspace.
 */
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve } from 'node:path';

export const HOST_FILES_LIST_PATH = '/api/mobile-nav.host-files.list';
export const HOST_FILES_MAX_ENTRIES = 1000;

/** Ancestor chain from the filesystem root to `target` inclusive. */
export function crumbsFor(target) {
  const crumbs = [];
  let current = target;
  for (;;) {
    const parent = dirname(current);
    crumbs.unshift({ name: parent === current ? current : basename(current), path: current });
    if (parent === current) return crumbs;
    current = parent;
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function admittedBrowserOwner(connection, request) {
  if (typeof connection?.admit !== 'function' || connection?.browserPeer === undefined) return true;
  try {
    const admission = connection.admit(request);
    return admission?.peer === connection.browserPeer
      && admission?.peer?.principal?.kind === 'owner';
  } catch {
    return false;
  }
}

/**
 * List one directory level of the Host filesystem: direct child names and
 * their kind, sorted directories-first then alphabetically.
 * @param {string|undefined|null} target absolute directory path, or omitted for homedir
 */
export async function listHostDirectory(target) {
  const requested = target === undefined || target === null || target === '' ? homedir() : String(target);
  if (!isAbsolute(requested)) throw new Error(`path must be absolute: ${requested}`);
  const directory = resolve(requested);
  const info = await stat(directory);
  if (!info.isDirectory()) throw new Error(`not a directory: ${directory}`);
  const dirents = await readdir(directory, { withFileTypes: true });
  const entries = [];
  for (const dirent of dirents) {
    const type = dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : 'other';
    entries.push({ name: dirent.name, type });
  }
  entries.sort((a, b) => {
    const da = a.type === 'directory' ? 0 : 1;
    const db = b.type === 'directory' ? 0 : 1;
    if (da !== db) return da - db;
    return a.name.localeCompare(b.name);
  });
  const parent = dirname(directory);
  return {
    path: directory,
    parent: parent === directory ? null : parent,
    crumbs: crumbsFor(directory),
    entries: entries.slice(0, HOST_FILES_MAX_ENTRIES),
    truncated: entries.length > HOST_FILES_MAX_ENTRIES,
    directoriesOnly: false,
  };
}

/** Handle one authenticated GET /api/mobile-nav.host-files.list request. */
export async function handleHostFilesList(ctx, request) {
  if (!admittedBrowserOwner(ctx?.get?.('connection'), request)) {
    return jsonResponse({ error: { code: 'forbidden', message: 'Browser owner session required' } }, 403);
  }
  try {
    const url = new URL(request.url);
    const target = url.searchParams.get('path');
    return jsonResponse(await listHostDirectory(target === null || target === '' ? undefined : target));
  } catch (error) {
    return jsonResponse({ error: messageOf(error) }, 400);
  }
}

/** Register the host directory listing route on Connection Fetch. */
export function installHostFilePickerRoute(ctx) {
  ctx.inject(['connection'], (scope) => {
    const connection = scope.get('connection');
    if (typeof connection?.fetch?.register !== 'function') return;
    scope.effect(() => connection.fetch.register({
      path: HOST_FILES_LIST_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: (request) => handleHostFilesList(scope, request),
    }), 'spig-dsh-toolkit:mobile: host-file-picker route');
  });
}
