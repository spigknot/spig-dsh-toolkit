/**
 * Liquid AI provider for spig-dsh-toolkit.
 *
 * Official origin (`https://api.liquid.ai`) serves two surfaces with the same
 * `Authorization: Bearer <LIQUID_API_KEY>` credential (console.liquid.ai):
 * 1. Chat & Agents (LFM — OpenAI-compatible):
 *    - `GET  /openai/v1/models`
 *    - `POST /openai/v1/chat/completions` (omit `top_p`; Liquid rejects it)
 * 2. Decisions (d1 / d1.1 / d1.2 / d1.3 — System One):
 *    - `GET  /decisions/v1/models` (verifies the API key)
 *    - `POST /decisions/v1/systemone` (used by the `systemone_decide` tool)
 */

import { createAggregatorAdapterClass } from './aggregator-adapter.js';
import { observeUsage } from './usage-observer.js';

export const LIQUID_PROVIDER_ID = 'liquid';
export const LIQUID_LLM_ROUTE = 'spig-liquid';
export const LIQUID_DISPLAY_NAME = 'Liquid AI';
export const LIQUID_API_KEY_SENTINEL = 'liquid-api-key';

export const LIQUID_API_BASE = 'https://api.liquid.ai';
export const LIQUID_OPENAI_MODELS_PATH = '/openai/v1/models';
export const LIQUID_CHAT_PATH = '/openai/v1/chat/completions';
export const LIQUID_DECISIONS_MODELS_PATH = '/decisions/v1/models';
export const LIQUID_DECISIONS_PATH = '/decisions/v1/systemone';
export const LIQUID_DEFAULT_DECISION_MODEL = 'd1';
export const LIQUID_DECISION_CONTEXT_WINDOW = 65_536;

export const LIQUID_CONTEXT_WINDOW = 128_000;
/** API keys do not expire: no proactive refresh. */
export const LIQUID_PREEMPT_MS = 0;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function finitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function isLiquidApiKey(value) {
  if (typeof value !== 'string') return false;
  const key = value.trim();
  return key.length >= 8 && !/[\s\u0000-\u001f\u007f]/.test(key);
}

export function maskLiquidApiKey(key) {
  if (typeof key !== 'string' || key.length === 0) return '(missing)';
  return `API Key (…${key.slice(-4)})`;
}

export class LiquidPermanentAuthError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'LiquidPermanentAuthError';
    this.permanent = true;
    if (status !== undefined) this.status = status;
  }
}

export function isLiquidPermanentAuthError(error) {
  return error instanceof LiquidPermanentAuthError || error?.permanent === true;
}

export function buildLiquidHeaders(apiKey, accept = 'application/json') {
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new Error('liquid: missing API key for request headers');
  }
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: accept,
  };
}

/**
 * Validate a Liquid AI API key. `/decisions/v1/models` authenticates the key;
 * if that route returns 404, fall back to `/openai/v1/models`.
 */
export async function validateLiquidApiKey(fetchImpl, apiKey, signal) {
  const urls = [
    `${LIQUID_API_BASE}${LIQUID_DECISIONS_MODELS_PATH}`,
    `${LIQUID_API_BASE}${LIQUID_OPENAI_MODELS_PATH}`,
  ];
  for (let i = 0; i < urls.length; i++) {
    try {
      const response = await fetchImpl(urls[i], {
        method: 'GET',
        headers: buildLiquidHeaders(apiKey),
        redirect: 'error',
        ...(signal === undefined ? {} : { signal }),
      });
      await response.body?.cancel?.().catch(() => undefined);
      if (response.status === 401 || response.status === 403) return { valid: false, error: 'invalid_key' };
      if (response.ok) return { valid: true };
      if (response.status === 404 && i < urls.length - 1) continue;
      return { valid: false, error: 'server_error' };
    } catch {
      return { valid: false, error: 'network_error' };
    }
  }
  return { valid: false, error: 'server_error' };
}

export async function createLiquidApiKeySession(rawKey, rawLabel, fetchFn, signal) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!isLiquidApiKey(key)) {
    throw new Error('API key must be a non-empty string without whitespace or control characters.');
  }
  const verdict = await validateLiquidApiKey(fetchFn, key, signal);
  if (!verdict.valid) {
    if (verdict.error === 'invalid_key') {
      throw new LiquidPermanentAuthError('Liquid AI rejected this API key; verify it in console.liquid.ai.', 401);
    }
    throw new Error('Liquid AI API key validation failed.');
  }
  const label = text(rawLabel);
  return {
    accessToken: key,
    refreshToken: LIQUID_API_KEY_SENTINEL,
    expiresAt: Number.MAX_SAFE_INTEGER,
    authMode: 'api_key',
    account: label ?? maskLiquidApiKey(key),
  };
}

export async function refreshLiquid(session) {
  return session;
}

/** Whether a row from `/openai/v1/models` is a chat-capable LFM model. */
export function isLiquidChatModelId(id) {
  if (typeof id !== 'string' || !id.trim()) return false;
  if (/^d1(?:[.:-]|$)/iu.test(id)) return false;
  if (/(?:embed|embedding|whisper|tts|rerank)/iu.test(id)) return false;
  return true;
}

export function parseLiquidChatModelsPayload(payload) {
  const rawList = isRecord(payload) && Array.isArray(payload.data)
    ? payload.data
    : isRecord(payload) && Array.isArray(payload.models) ? payload.models : [];
  const seen = new Set();
  const models = [];
  for (const row of rawList) {
    if (!isRecord(row)) continue;
    const id = text(row.id) ?? text(row.name);
    if (id === undefined || seen.has(id) || !isLiquidChatModelId(id)) continue;
    seen.add(id);
    const modalities = /(?:vl|vision|omni)/iu.test(id) ? ['text', 'image'] : ['text'];
    models.push({
      id,
      name: text(row.display_name) ?? text(row.name) ?? id,
      contextWindow: finitePositive(row.context_window ?? row.context_length ?? row.max_context_length) ?? LIQUID_CONTEXT_WINDOW,
      maxOutputTokens: finitePositive(row.max_output_tokens ?? row.max_tokens),
      inputModalities: modalities,
    });
  }
  return models;
}

export async function fetchLiquidModels(session, fetchFn, signal) {
  const response = await fetchFn(`${LIQUID_API_BASE}${LIQUID_OPENAI_MODELS_PATH}`, {
    method: 'GET',
    headers: buildLiquidHeaders(session.accessToken),
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new LiquidPermanentAuthError('Liquid AI API key is invalid or revoked.', response.status);
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new Error(`Liquid AI model discovery failed (HTTP ${response.status}).`);
  }
  return parseLiquidChatModelsPayload(await response.json());
}

export function parseLiquidDecisionModelsPayload(payload) {
  const rawList = isRecord(payload) && Array.isArray(payload.models)
    ? payload.models
    : isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
  const seen = new Set();
  const models = [];
  for (const row of rawList) {
    if (!isRecord(row)) continue;
    const id = text(row.name) ?? text(row.id);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: text(row.display_name) ?? id,
      contextWindow: finitePositive(row.context_window ?? row.context_length ?? row.max_context_length) ?? LIQUID_DECISION_CONTEXT_WINDOW,
      inputModalities: ['text', 'image'],
      ...(text(row.description) ? { description: text(row.description) } : {}),
      ...(text(row.release_date) ? { releaseDate: text(row.release_date) } : {}),
    });
  }
  return models;
}

export async function fetchLiquidDecisionCatalog(session, fetchFn, signal) {
  const response = await fetchFn(`${LIQUID_API_BASE}${LIQUID_DECISIONS_MODELS_PATH}`, {
    method: 'GET',
    headers: buildLiquidHeaders(session.accessToken),
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new LiquidPermanentAuthError('Liquid AI API key is invalid or revoked.', response.status);
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new Error(`Liquid AI decision model discovery failed (HTTP ${response.status}).`);
  }
  return parseLiquidDecisionModelsPayload(await response.json());
}

export async function fetchLiquidDecisionModels(session, fetchFn, signal) {
  const rows = await fetchLiquidDecisionCatalog(session, fetchFn, signal);
  return rows.map(row => row.id);
}

/** Liquid AI publishes no public account-balance API endpoint. */
export async function fetchLiquidUsage() {
  return { supported: false, windows: [] };
}

/** Execute one `POST https://api.liquid.ai/decisions/v1/systemone` call. */
export async function callLiquidSystemOne({ apiKey, body, fetchFn, signal }) {
  return fetchFn(`${LIQUID_API_BASE}${LIQUID_DECISIONS_PATH}`, {
    method: 'POST',
    headers: buildLiquidHeaders(apiKey),
    body: JSON.stringify(body),
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * Build the Chat Completions body for `POST /openai/v1/chat/completions`.
 * Deliberately omits `top_p` because Liquid AI rejects requests carrying it.
 */
export function liquidChatRequestBody(options, messages, deps) {
  const { toChatMessages, toChatTools } = deps;
  const body = {
    model: options.model,
    messages: toChatMessages(messages, options.system),
    stream: true,
    stream_options: { include_usage: true },
  };
  const tools = toChatTools(options.tools ?? []);
  if (tools.length > 0) body.tools = tools;
  if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.stop !== undefined && options.stop.length > 0) body.stop = options.stop;
  return body;
}

export function createLiquidAdapterClass(deps) {
  const {
    LlmError, QUOTA_EXCEEDED_CODE, httpLlmError, idleWatchdog, mapFetchFailure,
    ModelCatalogCache, unionAccountCatalogs, DISCOVERY_TIMEOUT_MS,
    proxiedFetch, resolveImages, streamChatCompletions,
  } = deps;
  const Base = createAggregatorAdapterClass(deps, {
    name: LIQUID_DISPLAY_NAME,
    contextWindow: LIQUID_CONTEXT_WINDOW,
    fetchModels: (session, fetchFn, signal) => fetchLiquidModels(session, fetchFn, signal),
  });
  return class LiquidAdapter extends Base {
    constructor(options) {
      super(options);
      this.decisionCatalogs = new Map();
    }
    decisionCatalogFor(account) {
      if (!this.decisionCatalogs.has(account)) {
        this.decisionCatalogs.set(account, new ModelCatalogCache());
      }
      return this.decisionCatalogs.get(account);
    }
    clearAccountCatalog(account) {
      super.clearAccountCatalog(account);
      if (account !== undefined) {
        this.decisionCatalogs.get(account)?.invalidate();
      } else {
        for (const cache of this.decisionCatalogs.values()) cache.invalidate();
      }
    }
    async listDecisionModels(account, signal, preferCached = false) {
      if (account === undefined) {
        const accounts = (await this.options.tokens.list()).map(({ key }) => key);
        return unionAccountCatalogs(
          accounts,
          (key, childSignal) => this.listDecisionModels(key, childSignal, preferCached),
          { timeoutMs: DISCOVERY_TIMEOUT_MS, signal },
        );
      }
      signal?.throwIfAborted();
      const session = await this.options.tokens.peek(account);
      if (!session) return [];
      return this.decisionCatalogFor(account).get(
        async () => fetchLiquidDecisionCatalog(await this.options.tokens.session(account), this.options.fetchFn ?? proxiedFetch, signal),
        preferCached,
      );
    }
    async *streamCore(options, account) {
      const fetchFn = this.options.fetchFn ?? proxiedFetch;
      const session = await this.options.tokens.session(account);
      const attachments = this.options.resolveAttachments?.();
      const resolved = typeof resolveImages === 'function'
        ? await resolveImages(options.messages, attachments, options.signal)
        : options.messages;
      const body = liquidChatRequestBody(options, resolved, deps);
      const url = `${LIQUID_API_BASE}${LIQUID_CHAT_PATH}`;
      const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
      try {
        let response;
        try {
          response = await fetchFn(url, {
            method: 'POST',
            headers: buildLiquidHeaders(session.accessToken, 'text/event-stream'),
            body: JSON.stringify(body),
            redirect: 'error',
            signal: watchdog.signal,
          });
        } catch (error) {
          throw mapFetchFailure('Liquid AI', error, watchdog, options.signal);
        }
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) {
            await response.body?.cancel?.().catch(() => undefined);
            throw new LlmError('Liquid AI rejected this API key.', 'INVALID_CREDENTIAL', { status: response.status });
          }
          if (response.status === 402) {
            await response.body?.cancel?.().catch(() => undefined);
            throw new LlmError('Liquid AI account has insufficient quota or credits.', QUOTA_EXCEEDED_CODE, { status: 402 });
          }
          throw await httpLlmError(response, 'Liquid AI');
        }
        if (!response.body) {
          throw new LlmError('Liquid AI returned an empty response body.', 'STREAM_CLOSED');
        }
        yield* observeUsage(streamChatCompletions(response.body, watchdog.pulse), {
          sink: this.options.onMetrics,
          provider: 'liquid',
          options,
          delegated: this.options.isDelegated?.(options.sessionId) === true,
        });
      } catch (error) {
        if (error instanceof LlmError) throw error;
        throw mapFetchFailure('Liquid AI', error, watchdog, options.signal);
      } finally {
        watchdog.stop();
      }
    }
  };
}
