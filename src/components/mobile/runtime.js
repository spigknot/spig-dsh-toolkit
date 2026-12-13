/**
 * Mobile component host runtime.
 * Installs:
 *  1. Async gzip/brotli compression for large JSON responses (no port filter).
 *  2. Public AgentHandle lifecycle capture for safe live-session deletion.
 *  3. POST /api/mobile-nav.session.delete (same-origin, no host auth gate).
 *  4. /api/dsha/files/{prepare,resolve,content,release} native file transfer.
 */
import { installResponseCompression } from './compress.js';
import { deleteSession, installSessionDeletionLifecycle } from './delete-session.js';
import { installFileTransfers } from './file-transfer.js';

const MAX_BODY_BYTES = 1_048_576;

class PayloadTooLargeError extends Error {}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let bytes = 0;
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        data = '';
        return;
      }
      if (!tooLarge) data += chunk;
    });
    req.on('end', () => {
      if (tooLarge) reject(new PayloadTooLargeError());
      else resolve(data);
    });
    req.on('error', reject);
  });
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined || origin === '') return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function respond(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function installMobileHost(ctx) {
  ctx.effect(() => installResponseCompression(), 'spig-dsh-toolkit:mobile: response compression');

  ctx.inject(['agents'], (agentCtx) => {
    agentCtx.effect(
      () => installSessionDeletionLifecycle(agentCtx.agents),
      'spig-dsh-toolkit:mobile: session deletion lifecycle',
    );
  });

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: '/api/mobile-nav.session.delete',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            respond(res, 405, { error: { code: 'method-not-allowed', message: 'POST required' } });
            return;
          }
          if (!sameOrigin(req)) {
            respond(res, 403, {
              error: { code: 'cross-origin', message: 'cross-origin request rejected: Origin host does not match the request host' },
            });
            return;
          }
          let body;
          try {
            body = JSON.parse(await readBody(req));
          } catch (error) {
            if (error instanceof PayloadTooLargeError) {
              respond(res, 413, {
                error: { code: 'payload-too-large', message: `request body exceeds the ${MAX_BODY_BYTES}-byte limit` },
              });
              return;
            }
            respond(res, 400, {
              error: { code: 'invalid-body', message: 'expected a JSON body of the form { "sessionId": string }' },
            });
            return;
          }
          const sessionId = body && typeof body === 'object' ? body.sessionId : undefined;
          if (typeof sessionId !== 'string' || sessionId === '') {
            respond(res, 400, {
              error: { code: 'invalid-session-id', message: 'sessionId must be a non-empty string' },
            });
            return;
          }
          const persistence = ctx.get('sessionPersistence');
          if (persistence === undefined) {
            respond(res, 503, {
              error: { code: 'persistence-unavailable', message: 'session persistence is not configured' },
            });
            return;
          }
          let result;
          try {
            result = await deleteSession({
              persistence,
              sessions: ctx.get('sessions'),
              agents: ctx.get('agents'),
              workspaceRegistry: ctx.get('workspaceRegistry'),
              logger: ctx.logger,
            }, sessionId);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.logger?.warn?.(`spig-dsh-toolkit:mobile delete-session failed unexpectedly: ${message}`);
            respond(res, 500, { error: { code: 'delete-failed', message } });
            return;
          }
          const { status, ...payload } = result;
          respond(res, status, payload);
        },
      }),
      'spig-dsh-toolkit:mobile: delete-session route',
    );
  });

  installFileTransfers(ctx);
}
