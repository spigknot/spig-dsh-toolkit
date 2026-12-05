import { TrashError } from '../../core/trash-registry.js';
import { LIST_MAX_LIMIT } from './catalog.js';
import { ARCHIVE_SEARCH_MAX_LIMIT } from './search.js';

export const ARCHIVE_METHODS = [
  'spig-archive.capabilities',
  'spig-archive.projects',
  'spig-archive.listArchived',
  'spig-archive.searchArchived',
  'spig-archive.listTrash',
  'spig-archive.trash',
  'spig-archive.trashAll',
  'spig-archive.restore',
  'spig-archive.preparePurge',
  'spig-archive.confirmPurge',
  'spig-archive.unarchive',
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

function admittedOwner(connection, request) {
  try {
    const admission = connection.admit(request);
    return admission?.peer === connection.browserPeer
      && admission?.peer?.principal?.kind === 'owner';
  } catch {
    return false;
  }
}

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const isLimit = (v, max) => v === undefined || (Number.isSafeInteger(v) && v >= 1 && v <= max);

function validate(method, p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'payload must be an object';
  switch (method) {
    case 'spig-archive.capabilities':
    case 'spig-archive.projects':
    case 'spig-archive.listTrash':
    case 'spig-archive.listSafe':
      return null;
    case 'spig-archive.listArchived':
      if (!isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
      if (!isLimit(p.limit, LIST_MAX_LIMIT)) return `limit must be between 1 and ${LIST_MAX_LIMIT}`;
      if (p.cursor !== undefined && typeof p.cursor !== 'string') return 'cursor must be a string';
      return null;
    case 'spig-archive.searchArchived':
      if (!isNonEmptyString(p.workspaceId)) return 'workspaceId must be a non-empty string';
      if (typeof p.term !== 'string' || p.term.trim().length === 0) return 'term must be a non-empty string';
      if (!isLimit(p.limit, ARCHIVE_SEARCH_MAX_LIMIT)) return `limit must be between 1 and ${ARCHIVE_SEARCH_MAX_LIMIT}`;
      if (p.cursor !== undefined && typeof p.cursor !== 'string') return 'cursor must be a string';
      return null;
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
    case 'spig-archive.safeToArchive':
    case 'spig-archive.safeUnarchive':
      if (!isNonEmptyString(p.entryId)) return 'entryId must be a non-empty string';
      if (!Number.isSafeInteger(p.revision) || p.revision < 1) return 'revision must be a positive integer';
      return null;
    case 'spig-archive.confirmPurge':
      if (!isNonEmptyString(p.token)) return 'token must be a non-empty string';
      return null;
    case 'spig-archive.unarchive':
      if (!isNonEmptyString(p.sessionId)) return 'sessionId must be a non-empty string';
      return null;
    default:
      return 'unknown method';
  }
}

const HANDLER_KEY = {
  'spig-archive.capabilities': 'capabilities',
  'spig-archive.projects': 'projects',
  'spig-archive.listArchived': 'listArchived',
  'spig-archive.searchArchived': 'searchArchived',
  'spig-archive.listTrash': 'listTrash',
  'spig-archive.trash': 'trash',
  'spig-archive.trashAll': 'trashAll',
  'spig-archive.restore': 'restore',
  'spig-archive.preparePurge': 'preparePurge',
  'spig-archive.confirmPurge': 'confirmPurge',
  'spig-archive.unarchive': 'unarchive',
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
        if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
          return new Response('content type must be application/json', { status: 415 });
        }
        let body;
        try { body = await request.json(); } catch { return new Response('body is not JSON', { status: 400 }); }
        const envelope = readEnvelope(body);
        if (envelope === undefined) {
          return reply(typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request', failure('gateway/bad-request', 'invalid client-request message'));
        }
        if (envelope.method !== method) {
          return reply(envelope.rpcId, failure('gateway/bad-request', `expected method ${method}, got ${envelope.method}`));
        }
        if (!admittedOwner(connection, request)) {
          return reply(envelope.rpcId, failure('archive/forbidden', 'Only the authenticated browser owner can manage archived sessions.'));
        }
        const invalid = validate(method, envelope.payload);
        if (invalid) {
          return reply(envelope.rpcId, failure('archive/bad-request', invalid));
        }
        try {
          const value = await host[key](envelope.payload, request.signal);
          return reply(envelope.rpcId, { ok: true, value });
        } catch (error) {
          if (error instanceof TrashError) {
            return reply(envelope.rpcId, failure(error.code, error.message));
          }
          return reply(envelope.rpcId, failure('archive/unavailable', 'Archive Manager is temporarily unavailable.'));
        }
      },
    }), `spig-dsh-toolkit: /api/${method} route`);
  }
}
