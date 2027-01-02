import { admittedBrowserOwner } from '../../core/browser-owner.js';
import { validateUiPatch } from './store.js';
import { validateHostPatch } from './host-tuning.js';

export const PERFORMANCE_RPC_PREFIX = 'spig-performance.';
export const PERFORMANCE_RPC_ENDPOINTS = Object.freeze([
  'status',
  'updateUi',
  'updateHost',
  'applyPreset',
  'diagnostics',
]);

const MAX_BODY_BYTES = 16_384;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOnlyKeys = (v, keys) => isPlainObject(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } });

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

function jsonEnvelope(rpcId, result, status = 200) {
  return new Response(JSON.stringify({ type: 'server-response', rpcId, result }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function buildStatus(store, tuner) {
  const uiSnap = store.snapshot();
  return {
    ui: uiSnap.ui,
    readOnly: uiSnap.readOnly,
    problem: uiSnap.problem,
    host: tuner.readStatus(),
  };
}

export async function dispatchPerformanceRpc(store, tuner, diagnostics, endpoint, payload) {
  if (endpoint === 'status') {
    if (!hasOnlyKeys(payload, [])) return failure('performance/bad-request', 'Expected an empty payload.');
    return { ok: true, value: buildStatus(store, tuner) };
  }

  if (endpoint === 'updateUi') {
    if (!validateUiPatch(payload)) {
      return failure('performance/bad-request', 'Invalid UI performance settings payload.');
    }
    try {
      await store.updateUi(payload);
      return { ok: true, value: buildStatus(store, tuner) };
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code.startsWith('performance/') ? error.code : 'performance/save-failed';
      return failure(code, code === 'performance/read-only' ? 'Performance settings are read-only.' : 'Could not save UI performance settings.');
    }
  }

  if (endpoint === 'updateHost') {
    if (!validateHostPatch(payload)) {
      return failure('performance/bad-request', 'Invalid host tuning payload.');
    }
    try {
      const { host, results } = await tuner.applyUpdates(payload);
      const uiSnap = store.snapshot();
      return {
        ok: true,
        value: {
          ui: uiSnap.ui,
          readOnly: uiSnap.readOnly,
          problem: uiSnap.problem,
          host,
          results,
        },
      };
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code.startsWith('performance/') ? error.code : 'performance/save-failed';
      return failure(code, 'Could not update host performance setting.');
    }
  }

  if (endpoint === 'applyPreset') {
    if (!hasOnlyKeys(payload, ['preset']) || (payload.preset !== 'recommended' && payload.preset !== 'defaults')) {
      return failure('performance/bad-request', 'Expected preset to be "recommended" or "defaults".');
    }
    let uiError = null;
    try {
      if (payload.preset === 'recommended') await store.applyRecommendedUi();
      else await store.resetUi();
    } catch (error) {
      uiError = typeof error?.code === 'string' && error.code.startsWith('performance/') ? error.code : 'performance/save-failed';
    }
    const hostOutcome = payload.preset === 'recommended'
      ? await tuner.applyRecommended()
      : await tuner.resetDefaults();
    const uiSnap = store.snapshot();
    return {
      ok: true,
      value: {
        preset: payload.preset,
        ui: uiSnap.ui,
        readOnly: uiSnap.readOnly,
        problem: uiSnap.problem,
        uiError,
        host: hostOutcome.host,
        results: hostOutcome.results,
      },
    };
  }

  if (endpoint === 'diagnostics') {
    if (!hasOnlyKeys(payload, [])) return failure('performance/bad-request', 'Expected an empty payload.');
    const current = buildStatus(store, tuner);
    const report = await diagnostics.collect({ ui: current.ui, host: current.host });
    return {
      ok: true,
      value: {
        ...current,
        diagnostics: report,
      },
    };
  }

  return failure('performance/bad-request', 'Unknown performance endpoint.');
}

export function registerPerformanceRpc(ctx, store, tuner, diagnostics) {
  ctx.inject(['connection', 'connection.authentication'], (web) => {
    const connection = web.get('connection');
    if (typeof connection?.fetch?.register !== 'function') return;
    for (const endpoint of PERFORMANCE_RPC_ENDPOINTS) {
      const method = `${PERFORMANCE_RPC_PREFIX}${endpoint}`;
      web.effect(() => connection.fetch.register({
        path: `/api/${method}`,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          if (!admittedBrowserOwner(connection, request)) {
            return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
          }
          if (!sameOrigin(request)) {
            return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
          }
          if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
            return new Response('content type must be application/json', { status: 415, headers: { 'cache-control': 'no-store' } });
          }
          let rawText;
          try {
            rawText = await request.text();
          } catch {
            return new Response('body read failed', { status: 400, headers: { 'cache-control': 'no-store' } });
          }
          if (Buffer.byteLength(rawText, 'utf8') > MAX_BODY_BYTES) {
            return new Response('payload too large', { status: 413, headers: { 'cache-control': 'no-store' } });
          }
          let body;
          try {
            body = JSON.parse(rawText);
          } catch {
            return new Response('body is not JSON', { status: 400, headers: { 'cache-control': 'no-store' } });
          }
          const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request';
          if (body?.type !== 'client-request' || body.method !== method) {
            return jsonEnvelope(rpcId, failure('gateway/bad-request', `expected method ${method}`));
          }
          const result = await dispatchPerformanceRpc(store, tuner, diagnostics, endpoint, body.payload);
          return jsonEnvelope(rpcId, result);
        },
      }), `spig-dsh-toolkit:performance: rpc ${endpoint}`);
    }
  });
}
