import { TrashError } from '../../core/trash-registry.js';
import { LIST_MAX_LIMIT, VALID_SORTS } from './catalog.js';
import { ARCHIVE_SEARCH_MAX_LIMIT } from './search.js';
import { IDLE_MAX_DAYS, IDLE_MIN_DAYS } from './idle.js';
import { CACHE_REBUILD_MAX_BATCH } from './cache-rebuild.js';

export const ARCHIVE_METHODS = [
  'spig-archive.capabilities',
  'spig-archive.projects',
  'spig-archive.listArchived',
  'spig-archive.listUnarchived',
  'spig-archive.searchArchived',
  'spig-archive.preview',
  'spig-archive.archive',
  'spig-archive.idleCandidates',
  'spig-archive.listFavorites',
  'spig-archive.setFavorite',
  'spig-archive.getSettings',
  'spig-archive.updateSettings',
  'spig-archive.openWorkspaceFolder',
  'spig-archive.diagnoseOrphans',
  'spig-archive.cleanOrphans',
  'spig-archive.diagnoseCaches',
  'spig-archive.rebuildCaches',
  'spig-archive.moveSession',
  'spig-archive.renameSession',
  'spig-archive.listTrash',
  'spig-archive.trash',
  'spig-archive.trashAll',
  'spig-archive.restore',
  'spig-archive.preparePurge',
  'spig-archive.confirmPurge',
  'spig-archive.unarchive',
  'spig-archive.listFolders',
  'spig-archive.createFolder',
  'spig-archive.updateFolder',
  'spig-archive.moveToFolder',
  'spig-archive.setDescription',
  'spig-archive.folderToTrash',
  'spig-archive.listSafe',
  'spig-archive.moveToSafe',
  'spig-archive.safeToArchive',
  'spig-archive.safeUnarchive',
];

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } };
}

function reply(rpcId, result) {
  return Response.json({ type: 'server-response', rpcId, result });
}

function readEnvelope(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  if (body.type !== 'client-request' || typeof body.rpcId !== 'string' || typeof body.method !== 'string') return undefined;
  return { rpcId: body.rpcId, method: body.method, payload: body.payload ?? {} };
}

import { admittedBrowserOwner as admittedOwner } from '../../core/browser-owner.js';

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const isLimit = (v, max) => v === undefined || (Number.isSafeInteger(v) && v >= 1 && v <= max);

function validateListFilters(p) {
  if (!isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
  if (!isLimit(p.limit, LIST_MAX_LIMIT)) return `limit must be between 1 and ${LIST_MAX_LIMIT}`;
  if (p.cursor !== undefined && typeof p.cursor !== 'string') return 'cursor must be a string';
  if (p.dateFrom !== undefined && typeof p.dateFrom !== 'string') return 'dateFrom must be a string';
  if (p.dateTo !== undefined && typeof p.dateTo !== 'string') return 'dateTo must be a string';
  if (p.favoritesOnly !== undefined && typeof p.favoritesOnly !== 'boolean') return 'favoritesOnly must be a boolean';
  if (p.sort !== undefined && (typeof p.sort !== 'string' || !VALID_SORTS.has(p.sort))) return 'invalid sort value';
  return null;
}

function validate(method, p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'payload must be an object';
  switch (method) {
    case 'spig-archive.capabilities':
    case 'spig-archive.projects':
    case 'spig-archive.listFavorites':
    case 'spig-archive.getSettings':
    case 'spig-archive.diagnoseOrphans':
    case 'spig-archive.diagnoseCaches':
    case 'spig-archive.listFolders':
      return null;
    case 'spig-archive.listTrash':
      if (p.idsOnly !== undefined && typeof p.idsOnly !== 'boolean') return 'idsOnly must be a boolean';
      if (p.term !== undefined && typeof p.term !== 'string') return 'invalid term';
      if (!isLimit(p.limit, ARCHIVE_SEARCH_MAX_LIMIT)) return 'invalid search limit';
      if (p.cursor !== undefined && (typeof p.cursor !== 'string' || !p.term?.trim())) return 'invalid cursor';
      if (p.idsOnly === true && (p.term !== undefined || p.cursor !== undefined)) return 'invalid listTrash options';
      return null;
    case 'spig-archive.setDescription':
      if (!isNonEmptyString(p.sessionId) || !isNonEmptyString(p.entryId)) return 'invalid session or entry';
      if (!Number.isSafeInteger(p.revision) || p.revision < 1) return 'invalid revision';
      if (typeof p.previous !== 'string' || typeof p.description !== 'string' || p.description.length > 10000) return 'invalid description';
      return null;
    case 'spig-archive.moveToFolder': {
      if (!isNonEmptyString(p.folderId)) return 'invalid folderId';
      if (!Array.isArray(p.items) || !p.items.length) return 'items must be a non-empty array';
      const seen = new Set();
      for (const item of p.items) {
        if (!isNonEmptyString(item?.sessionId) || seen.has(item.sessionId)) return 'invalid or duplicate sessionId';
        seen.add(item.sessionId);
        if (item.entryId === undefined) {
          if (!isNonEmptyString(item.workspaceId)) return 'invalid workspaceId';
        } else if (!isNonEmptyString(item.entryId) || !Number.isSafeInteger(item.revision) || item.revision < 1) return 'invalid entry';
      }
      return null;
    }
    case 'spig-archive.updateFolder':
      if (!isNonEmptyString(p.folderId) || !isNonEmptyString(p.previous)) return 'invalid folder';
      if (p.action === 'delete') return null;
      return p.action === 'rename' && isNonEmptyString(p.name) ? null : 'invalid folder action';
    case 'spig-archive.createFolder':
      if (!isNonEmptyString(p.name)) return 'name must be a non-empty string';
      if (p.parentId !== undefined && !isNonEmptyString(p.parentId)) return 'invalid parentId';
      return null;
    case 'spig-archive.listSafe':
      if (p.folderId !== undefined && !isNonEmptyString(p.folderId)) return 'invalid folderId';
      if (p.term !== undefined && typeof p.term !== 'string') return 'invalid term';
      if (!isLimit(p.limit, ARCHIVE_SEARCH_MAX_LIMIT)) return 'invalid search limit';
      if (p.cursor !== undefined && (typeof p.cursor !== 'string' || !p.term?.trim())) return 'invalid cursor';
      return null;
    case 'spig-archive.listArchived':
    case 'spig-archive.listUnarchived':
      return validateListFilters(p);
    case 'spig-archive.searchArchived':
      if (!isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
      if (typeof p.term !== 'string' || p.term.trim().length === 0) return 'term must be a non-empty string';
      if (!isLimit(p.limit, ARCHIVE_SEARCH_MAX_LIMIT)) return `limit must be between 1 and ${ARCHIVE_SEARCH_MAX_LIMIT}`;
      if (p.cursor !== undefined && typeof p.cursor !== 'string') return 'cursor must be a string';
      if (p.dateFrom !== undefined && typeof p.dateFrom !== 'string') return 'dateFrom must be a string';
      if (p.dateTo !== undefined && typeof p.dateTo !== 'string') return 'dateTo must be a string';
      if (p.favoritesOnly !== undefined && typeof p.favoritesOnly !== 'boolean') return 'favoritesOnly must be a boolean';
      if (p.sort !== undefined && (typeof p.sort !== 'string' || !VALID_SORTS.has(p.sort))) return 'invalid sort value';
      return null;
    case 'spig-archive.preview':
      if (!isNonEmptyString(p.sessionId)) return 'sessionId must be a non-empty string';
      if (p.term !== undefined && typeof p.term !== 'string') return 'term must be a string';
      return null;
    case 'spig-archive.archive':
      if (!isNonEmptyString(p.sessionId)) return 'sessionId must be a non-empty string';
      if (p.workspaceId !== undefined && !isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
      if (p.idleOnly !== undefined && typeof p.idleOnly !== 'boolean') return 'idleOnly must be a boolean';
      if (p.days !== undefined && (!Number.isInteger(p.days) || p.days < IDLE_MIN_DAYS || p.days > IDLE_MAX_DAYS)) {
        return `days must be an integer between ${IDLE_MIN_DAYS} and ${IDLE_MAX_DAYS}`;
      }
      if (p.currentSessionId !== undefined && typeof p.currentSessionId !== 'string') return 'currentSessionId must be a string';
      return null;
    case 'spig-archive.unarchive':
      if (!isNonEmptyString(p.sessionId)) return 'sessionId must be a non-empty string';
      return null;
    case 'spig-archive.idleCandidates':
      if (p.workspaceId !== undefined && !isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
      if (!Number.isInteger(p.days) || p.days < IDLE_MIN_DAYS || p.days > IDLE_MAX_DAYS) {
        return `days must be an integer between ${IDLE_MIN_DAYS} and ${IDLE_MAX_DAYS}`;
      }
      if (p.currentSessionId !== undefined && typeof p.currentSessionId !== 'string') return 'currentSessionId must be a string';
      return null;
    case 'spig-archive.setFavorite':
      if (!isNonEmptyString(p.sessionId)) return 'sessionId must be a non-empty string';
      if (typeof p.favorite !== 'boolean') return 'favorite must be a boolean';
      return null;
    case 'spig-archive.updateSettings':
      if ('sidebarEntry' in p && typeof p.sidebarEntry !== 'boolean') return 'sidebarEntry must be a boolean';
      return null;
    case 'spig-archive.openWorkspaceFolder':
      if (!isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
      return null;
    case 'spig-archive.cleanOrphans':
      if (p.sessionIds !== undefined && (!Array.isArray(p.sessionIds) || p.sessionIds.some((id) => !isNonEmptyString(id)))) {
        return 'sessionIds must be an array of non-empty strings';
      }
      return null;
    case 'spig-archive.rebuildCaches':
      if (!Array.isArray(p.items) || p.items.length === 0 || p.items.length > CACHE_REBUILD_MAX_BATCH) {
        return `items must contain 1 to ${CACHE_REBUILD_MAX_BATCH} entries`;
      }
      for (const item of p.items) {
        if (!item || typeof item !== 'object' || !isNonEmptyString(item.sessionId) || !isNonEmptyString(item.identity)) {
          return 'each item must have non-empty sessionId and identity';
        }
      }
      return null;
    case 'spig-archive.moveSession':
      if (!isNonEmptyString(p.sessionId)) return 'sessionId must be a non-empty string';
      if (!isNonEmptyString(p.targetWorkspaceId)) return 'targetWorkspaceId must be a non-empty string';
      return null;
    case 'spig-archive.renameSession': {
      if (!isNonEmptyString(p.sessionId)) return 'sessionId must be a non-empty string';
      if (typeof p.title !== 'string') return 'title must be a string';
      const trimmed = p.title.trim();
      if (trimmed.length === 0 || trimmed.length > 200) return 'title must be a non-empty string up to 200 characters';
      return null;
    }
    case 'spig-archive.trash':
    case 'spig-archive.moveToSafe':
      if (!isNonEmptyString(p.sessionId)) return 'sessionId must be a non-empty string';
      if (!isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
      return null;
    case 'spig-archive.trashAll':
      if (!isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
      return null;
    case 'spig-archive.restore':
    case 'spig-archive.preparePurge':
    case 'spig-archive.folderToTrash':
    case 'spig-archive.safeToArchive':
    case 'spig-archive.safeUnarchive':
      if (!isNonEmptyString(p.entryId)) return 'entryId must be a non-empty string';
      if (!Number.isSafeInteger(p.revision) || p.revision < 1) return 'revision must be a positive integer';
      return null;
    case 'spig-archive.confirmPurge':
      if (!isNonEmptyString(p.token)) return 'token must be a non-empty string';
      return null;
    default:
      return 'unknown method';
  }
}

const HANDLER_KEY = {
  'spig-archive.capabilities': 'capabilities',
  'spig-archive.projects': 'projects',
  'spig-archive.listArchived': 'listArchived',
  'spig-archive.listUnarchived': 'listUnarchived',
  'spig-archive.searchArchived': 'searchArchived',
  'spig-archive.preview': 'previewSession',
  'spig-archive.archive': 'archive',
  'spig-archive.idleCandidates': 'idleCandidates',
  'spig-archive.listFavorites': 'listFavorites',
  'spig-archive.setFavorite': 'setFavorite',
  'spig-archive.getSettings': 'getSettings',
  'spig-archive.updateSettings': 'updateSettings',
  'spig-archive.openWorkspaceFolder': 'openWorkspaceFolder',
  'spig-archive.diagnoseOrphans': 'diagnoseOrphans',
  'spig-archive.cleanOrphans': 'cleanOrphans',
  'spig-archive.diagnoseCaches': 'diagnoseCaches',
  'spig-archive.rebuildCaches': 'rebuildCaches',
  'spig-archive.moveSession': 'moveSession',
  'spig-archive.renameSession': 'renameSession',
  'spig-archive.listTrash': 'listTrash',
  'spig-archive.trash': 'trash',
  'spig-archive.trashAll': 'trashAll',
  'spig-archive.restore': 'restore',
  'spig-archive.preparePurge': 'preparePurge',
  'spig-archive.confirmPurge': 'confirmPurge',
  'spig-archive.unarchive': 'unarchive',
  'spig-archive.listFolders': 'listFolders',
  'spig-archive.createFolder': 'createFolder',
  'spig-archive.updateFolder': 'updateFolder',
  'spig-archive.moveToFolder': 'moveToFolder',
  'spig-archive.setDescription': 'setDescription',
  'spig-archive.folderToTrash': 'folderToTrash',
  'spig-archive.listSafe': 'listSafe',
  'spig-archive.moveToSafe': 'moveToSafe',
  'spig-archive.safeToArchive': 'safeToArchive',
  'spig-archive.safeUnarchive': 'safeUnarchive',
};

export function registerArchiveManagerRpc(ctx, connection, host) {
  for (const method of ARCHIVE_METHODS) {
    const key = HANDLER_KEY[method];
    ctx.effect(() => connection.fetch.register({
      path: `/api/${method}`,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        let body;
        try { body = await request.json(); } catch {
          return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
        }
        const env = readEnvelope(body);
        if (!env || env.method !== method) {
          return Response.json({ error: 'Invalid RPC envelope.' }, { status: 400 });
        }
        if (!admittedOwner(connection, request)) {
          return reply(env.rpcId, failure('archive/forbidden', 'Archive manager is restricted to the workspace owner.'));
        }
        const invalid = validate(method, env.payload);
        if (invalid) {
          return reply(env.rpcId, failure('archive/bad-request', invalid));
        }
        try {
          const value = await host[key](env.payload, request.signal);
          return reply(env.rpcId, { ok: true, value });
        } catch (error) {
          if (error instanceof TrashError) {
            return reply(env.rpcId, failure(error.code, error.message));
          }
          return reply(env.rpcId, failure('archive/internal', error?.message ?? 'Archive manager error.'));
        }
      },
    }), `spig-dsh-toolkit: ${method}`);
  }
}
