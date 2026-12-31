import { admittedBrowserOwner } from '../../core/browser-owner.js';

export const OPERATIONS_RPC_PREFIX = 'spig-operations.';

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } });

async function change(series, fast, agentTools, checks, endpoint, payload) {
  if (endpoint === 'status' && only(payload, [])) return series.status();
  if (endpoint === 'fast' && only(payload, ['enabled']) && typeof payload.enabled === 'boolean') {
    await fast.setEnabled(payload.enabled);
    return series.status();
  }
  if (endpoint === 'tools' && agentTools && record(payload)) {
    const keys = Object.keys(payload);
    if (keys.length >= 1 && keys.length <= 2 && keys.every((k) => k === 'profile' || k === 'snapshot')) {
      await agentTools.setConfig(payload);
      return series.status();
    }
  }
  if (Object.hasOwn(checks, endpoint) && only(payload, ['enabled']) && typeof payload.enabled === 'boolean') {
    await checks[endpoint].setEnabled(payload.enabled);
    return series.status();
  }
  if (endpoint === 'metrics' && only(payload, ['action'])) {
    if (payload.action === 'pause' || payload.action === 'resume') return series.setPaused(payload.action === 'pause');
    if (payload.action === 'clear') return series.clear();
    if (payload.action === 'forget-legacy') return series.forgetLegacy();
  }
  throw Object.assign(new Error('invalid request'), { code: 'operations/bad-request' });
}

/** Owner-only routes. `checks` are the ones answered by a decision model, by endpoint. They exist only while the web services do. */
export function registerOperationsRpc(ctx, series, fast, powershell, agentTools = null, capabilities = null, checks = {}) {
  ctx.inject(['connection', 'connection.authentication'], (web) => {
    const connection = web.get('connection');
    for (const endpoint of ['status', 'metrics', 'fast', 'powershell', 'tools', ...Object.keys(checks)]) {
      const method = `${OPERATIONS_RPC_PREFIX}${endpoint}`;
      web.effect(() => connection.fetch.register({
        path: `/api/${method}`,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          if (!admittedBrowserOwner(connection, request)) return new Response('Forbidden', { status: 403 });
          if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
            return new Response('content type must be application/json', { status: 415 });
          }
          let body;
          try { body = await request.json(); } catch { return new Response('body is not JSON', { status: 400 }); }
          const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request';
          let result;
          if (body?.type !== 'client-request' || body.method !== method) {
            result = failure('gateway/bad-request', `expected method ${method}`);
          } else {
            try {
              if (endpoint === 'powershell') {
                const save = only(body.payload, ['enabled']) && typeof body.payload.enabled === 'boolean';
                if (!save && !only(body.payload, [])) result = failure('operations/bad-request', 'Invalid PowerShell request.');
                else if (!powershell) result = failure('operations/unsupported', 'Windows only.');
                else {
                  if (save) await powershell.setEnabled(body.payload.enabled);
                  result = { ok: true, value: await powershell.status(request.signal) };
                }
              } else {
                const caps = capabilities?.snapshot?.() ?? {
                  platform: process.platform,
                  windows: Boolean(powershell),
                  android: false,
                  antigravity: true,
                  shell: true,
                  git: true,
                  snapshot: true,
                };
                result = {
                  ok: true,
                  value: {
                    ...await change(series, fast, agentTools, checks, endpoint, body.payload),
                    fast: fast.status(),
                    agentTools: agentTools?.status?.() ?? null,
                    ...Object.fromEntries(await Promise.all(Object.entries(checks).map(async ([id, check]) => [id, await check.status()]))),
                    windows: Boolean(powershell),
                    capabilities: caps,
                  },
                };
              }
            } catch (error) {
              result = error?.code?.startsWith?.('operations/')
                ? failure(error.code, error.message)
                : failure('operations/unavailable', 'SPIG Ops is unavailable.');
            }
          }
          return Response.json({ type: 'server-response', rpcId, result });
        },
      }), `spig-dsh-toolkit: /api/${method} route`);
    }
  });
}
