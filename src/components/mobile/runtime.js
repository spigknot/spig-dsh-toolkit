/** Mobile host: lifecycle capture, authenticated deletion and native transfers. */
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { deleteSession, installSessionDeletionLifecycle } from './delete-session.js';
import { installFileTransfers } from './file-transfer.js';
import { installHostFilePickerRoute } from './host-file-picker.js';

const MAX_BODY_BYTES = 1_048_576;

class PayloadTooLargeError extends Error {}
class BodyTimeoutError extends Error {}

async function readBody(request) {
  const decoder = new TextDecoder();
  let data = '';
  let bytes = 0;
  if (!request.body) return data;
  const reader = request.body.getReader();
  let timer, expired = false;
  const deadline = Promise.withResolvers();
  function expire() {
    expired = true;
    deadline.reject(new BodyTimeoutError());
    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
  }
  async function consume() {
    for (;;) {
      const { done, value } = await reader.read();
      if (expired || done) break;
      if (bytes > MAX_BODY_BYTES) continue;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        // Cancelling mid-upload can reset the proxy connection before it sees 413.
        // Drop the buffered prefix and bound the time spent discarding the tail.
        data = '';
        clearTimeout(timer);
        timer = setTimeout(expire, 5000);
        continue;
      }
      data += decoder.decode(value, { stream: true });
    }
  }
  try {
    timer = setTimeout(expire, 15000);
    await Promise.race([consume(), deadline.promise]);
  } catch (error) {
    if (bytes <= MAX_BODY_BYTES) throw error;
    // A failed tail cannot undo an already observed overflow.
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  if (bytes > MAX_BODY_BYTES) throw new PayloadTooLargeError();
  return data + decoder.decode();
}

function failure(status, code, message) {
  return Response.json({ error: { code, message } }, { status });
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

async function deleteRequest(ctx, request) {
  // Browser admission is owned by Connection, not the raw Web server.
  if (!admittedBrowserOwner(ctx.get('connection'), request)) {
    return failure(403, 'forbidden', 'Browser owner session required');
  }
  const origin = request.headers.get('origin');
  if (origin) {
    try {
      const host = request.headers.get('host') ?? new URL(request.url).host;
      if (new URL(origin).host !== host) return failure(403, 'cross-origin', 'Origin host mismatch');
    } catch {
      return failure(403, 'cross-origin', 'Invalid Origin');
    }
  }
  let body;
  try {
    body = JSON.parse(await readBody(request));
  } catch (error) {
    if (error instanceof BodyTimeoutError) return failure(408, 'request-timeout', 'request body timed out');
    if (error instanceof PayloadTooLargeError) {
      return failure(413, 'payload-too-large', `request body exceeds the ${MAX_BODY_BYTES}-byte limit`);
    }
    return failure(400, 'invalid-body', 'expected a JSON body of the form { "sessionId": string }');
  }
  if (typeof body?.sessionId !== 'string' || !body.sessionId) {
    return failure(400, 'invalid-session-id', 'sessionId must be a non-empty string');
  }
  const persistence = ctx.get('sessionPersistence');
  if (!persistence) return failure(503, 'persistence-unavailable', 'session persistence is not configured');
  try {
    const { status, ...payload } = await deleteSession({
      dshHomePath,
      persistence,
      sessions: ctx.get('sessions'),
      agents: ctx.get('agents'),
      workspaceRegistry: ctx.get('workspaceRegistry'),
      spillStore: ctx.get('spillStore'),
      sessionProjectionCache: ctx.get('sessionProjectionCache'),
      emitRemoved: (id) => ctx.emit?.('api-session/removed', id),
      logger: ctx.logger,
    }, body.sessionId);
    return Response.json(payload, { status });
  } catch {
    ctx.logger?.warn?.('spig-dsh-toolkit:mobile delete-session failed unexpectedly');
    return failure(500, 'delete-failed', 'Session deletion failed');
  }
}

export function installMobileHost(ctx) {
  ctx.inject(['agents'], (agentCtx) => {
    agentCtx.effect(
      () => installSessionDeletionLifecycle(agentCtx.agents),
      'spig-dsh-toolkit:mobile: session deletion lifecycle',
    );
  });
  ctx.inject(['connection'], (scope) => {
    const connection = scope.get('connection');
    if (typeof connection?.fetch?.register !== 'function') return;
    scope.effect(() => connection.fetch.register({
      path: '/api/mobile-nav.session.delete',
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: (request) => deleteRequest(scope, request),
    }), 'spig-dsh-toolkit:mobile: delete-session route');
  });
  installHostFilePickerRoute(ctx);
  installFileTransfers(ctx);
}
