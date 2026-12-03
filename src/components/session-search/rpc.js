import { SCAN_GLOBAL_MAX_IDS, SCAN_GLOBAL_MAX_LIMIT, SCAN_SESSION_MAX_LIMIT, SearchError } from './scan.js';

/**
 * Host RPC routes for `spig-dsh-toolkit:session-search`.
 *
 * Owner-only exact-scan endpoints over the native session corpus. No index
 * is mounted, nothing is written, and no global provider is reconfigured:
 * the handlers only read through the injected `sessionQuery` service.
 */
export const SCAN_SESSION_METHOD = 'spig-search.scanSession';
export const SCAN_GLOBAL_METHOD = 'spig-search.scanGlobal';
const SCAN_METHODS = [SCAN_SESSION_METHOD, SCAN_GLOBAL_METHOD];

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } };
}

function reply(rpcId, result) {
  return Response.json({ type: 'server-response', rpcId, result });
}

function readEnvelope(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  if (body.type !== 'client-request' || typeof body.rpcId !== 'string' || typeof body.method !== 'string') return undefined;
  return { rpcId: body.rpcId, method: body.method, payload: body.payload };
}

function validLimit(value, max) {
  return Number.isSafeInteger(value) && value >= 1 && value <= max;
}

function validateSessionPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'payload must be an object';
  if (typeof payload.sessionId !== 'string' || payload.sessionId.length === 0) return 'sessionId must be a non-empty string';
  if (typeof payload.term !== 'string' || payload.term.trim().length === 0) return 'term must be a non-empty string';
  if (payload.limit !== undefined && !validLimit(payload.limit, SCAN_SESSION_MAX_LIMIT)) {
    return `limit must be an integer between 1 and ${SCAN_SESSION_MAX_LIMIT}`;
  }
  if (payload.cursor !== undefined && typeof payload.cursor !== 'string') return 'cursor must be a string';
  return null;
}

function validateGlobalPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'payload must be an object';
  if (!Array.isArray(payload.ids) || payload.ids.length === 0 || payload.ids.length > SCAN_GLOBAL_MAX_IDS) {
    return `ids must be a non-empty array of at most ${SCAN_GLOBAL_MAX_IDS} session ids`;
  }
  if (payload.ids.some((id) => typeof id !== 'string' || id.length === 0)) return 'every id must be a non-empty string';
  if (typeof payload.term !== 'string' || payload.term.trim().length === 0) return 'term must be a non-empty string';
  if (payload.limit !== undefined && !validLimit(payload.limit, SCAN_GLOBAL_MAX_LIMIT)) {
    return `limit must be an integer between 1 and ${SCAN_GLOBAL_MAX_LIMIT}`;
  }
  if (payload.cursor !== undefined && typeof payload.cursor !== 'string') return 'cursor must be a string';
  return null;
}

/** Exact Fetch admits only the browser owner; API credentials are not UI authority. */
function admittedOwner(connection, request) {
  try {
    const admission = connection.admit(request);
    return admission?.peer === connection.browserPeer
      && admission?.peer?.principal?.kind === 'owner';
  } catch {
    return false;
  }
}

/**
 * Register the two scan routes.
 * @param calls - `{ scanSessionPage, scanGlobalPage }` async handlers receiving `(payload, signal)`.
 */
export function registerSessionSearchRpc(ctx, connection, calls) {
  for (const method of SCAN_METHODS) {
    const endpoint = method === SCAN_SESSION_METHOD ? 'scanSessionPage' : 'scanGlobalPage';
    const validate = method === SCAN_SESSION_METHOD ? validateSessionPayload : validateGlobalPayload;
    ctx.effect(() => connection.fetch.register({
      path: `/api/${method}`,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
          return new Response('content type must be application/json', { status: 415 });
        }
        let body;
        try {
          body = await request.json();
        } catch {
          return new Response('body is not JSON', { status: 400 });
        }
        const envelope = readEnvelope(body);
        if (envelope === undefined) {
          const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request';
          return reply(rpcId, failure('gateway/bad-request', 'invalid client-request message'));
        }
        if (envelope.method !== method) {
          return reply(envelope.rpcId, failure('gateway/bad-request', `expected method ${method}, got ${envelope.method}`));
        }
        if (!admittedOwner(connection, request)) {
          return reply(envelope.rpcId, failure('search/forbidden', 'Only the authenticated browser owner can search sessions.'));
        }
        const invalid = validate(envelope.payload);
        if (invalid) {
          return reply(envelope.rpcId, failure('search/bad-request', invalid));
        }
        try {
          const value = await calls[endpoint](envelope.payload, request.signal);
          return reply(envelope.rpcId, { ok: true, value });
        } catch (error) {
          if (error instanceof SearchError) {
            return reply(envelope.rpcId, failure(error.code, error.message));
          }
          return reply(envelope.rpcId, failure('search/unavailable', 'The session scan is unavailable.'));
        }
      },
    }), `spig-dsh-toolkit: /api/${method} route`);
  }
}
