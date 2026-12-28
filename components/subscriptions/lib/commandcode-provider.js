/**
 * CommandCode subscription & API-key provider for spig-dsh-toolkit (independent module).
 *
 * Slim protocol module for the shared aggregator base
 * (`./aggregator-adapter.js`): pure auth/model/quota/failure helpers plus the
 * `streamCore(options, account)` protocol hook. The base owns catalogs,
 * accounts, resolve, pool and `stream`/`streamAccount`.
 *
 * Real capabilities only: official `https://api.commandcode.ai`, public
 * Provider catalog `GET /provider/v1/models` (no key required), Provider
 * wires `/provider/v1/chat/completions`, `/provider/v1/responses` and
 * `/provider/v1/messages`, private account API `/v1/{whoami,billing/*}`
 * with `?orgId=` scope from whoami, browser sign-in via Studio + loopback
 * `/callback` with state, 5h/weekly quota windows (plus a monthly window
 * only when the endpoint reports one). No file/env reads (never auto-reads
 * `~/.commandcode.auth.json`), no web-search/ZDR/staging hosts, no own SSE
 * parser (toolkit translators injected via `deps`), no upstream response
 * text interpolated into throws/logs. Reasoning levels come only from the
 * client catalog's `reasoningEfforts`; a missing or malformed list publishes
 * none.
 */

import { createAggregatorAdapterClass } from './aggregator-adapter.js';
import { clampPromptCacheKey as defaultClampPromptCacheKey } from './translate/responses.js';
import { observeUsage } from './usage-observer.js';

export const COMMANDCODE_PROVIDER_ID = 'commandcode';
export const COMMANDCODE_DISPLAY_NAME = 'CommandCode';
export const COMMANDCODE_API_KEY_SENTINEL = 'commandcode-api-key';

export const COMMANDCODE_API_BASE = 'https://api.commandcode.ai';
export const COMMANDCODE_STUDIO_BASE = 'https://commandcode.ai';
export const COMMANDCODE_STUDIO_AUTH_PATH = '/studio/auth/cli';

export const COMMANDCODE_MODELS_PATH = '/provider/v1/models?view=client';
export const COMMANDCODE_CHAT_PATH = '/provider/v1/chat/completions';
export const COMMANDCODE_RESPONSES_PATH = '/provider/v1/responses';
export const COMMANDCODE_MESSAGES_PATH = '/provider/v1/messages';

export const COMMANDCODE_LOGIN_TIMEOUT_MS = 120_000;
export const COMMANDCODE_LOGIN_START_PORT = 5959;
export const COMMANDCODE_LOGIN_MAX_PORT_ATTEMPTS = 10;
export const COMMANDCODE_LOGIN_BODY_LIMIT_BYTES = 10_000;
export const COMMANDCODE_LOGIN_ALLOWED_ORIGINS = Object.freeze([
  'https://commandcode.ai',
]);

/** Documented ceiling; never auto-applied — omitted whenever uncapped. */
export const COMMANDCODE_DEFAULT_MAX_TOKENS = 131_072;
/** Anthropic requires `max_tokens`; this conservative default fits any budget. */
export const COMMANDCODE_MESSAGES_DEFAULT_MAX_TOKENS = 4096;

/** API keys do not expire: refresh on demand / after 401 only. */
export const COMMANDCODE_PREEMPT_MS = 0;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Official HTTPS base only; anything else falls back to the default. */
export function normalizeCommandCodeApiBase(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\/+$/, '');
  if (trimmed !== COMMANDCODE_API_BASE) return undefined;
  return COMMANDCODE_API_BASE;
}

export function commandCodeApiBaseOrDefault(value) {
  return normalizeCommandCodeApiBase(value) ?? COMMANDCODE_API_BASE;
}

export function buildCommandCodeAuthUrl({ port, state, studioBase = COMMANDCODE_STUDIO_BASE }) {
  const callback = `http://localhost:${Number(port)}/callback`;
  return `${studioBase}${COMMANDCODE_STUDIO_AUTH_PATH}?callback=${encodeURIComponent(callback)}&state=${encodeURIComponent(state)}`;
}

export function isCommandCodeApiKey(value) {
  if (typeof value !== 'string') return false;
  const key = value.trim();
  return key.length >= 8 && !/[\s\u0000-\u001f\u007f]/.test(key);
}

export function maskCommandCodeApiKey(key) {
  if (typeof key !== 'string' || key.length === 0) return '(missing)';
  return `API Key (…${key.slice(-4)})`;
}

export class CommandCodePermanentAuthError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'CommandCodePermanentAuthError';
    this.permanent = true;
    if (status !== undefined) this.status = status;
  }
}

export function isCommandCodePermanentAuthError(error) {
  return error instanceof CommandCodePermanentAuthError || error?.permanent === true;
}

function bearerHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    'accept-encoding': 'identity',
    Authorization: `Bearer ${apiKey}`,
  };
}

/**
 * Validate one key against private `GET /v1/whoami` (official base, bearer
 * never follows redirects). Verdicts mirror the official CLI.
 */
export async function validateCommandCodeApiKey(fetchImpl, apiBase, apiKey, signal) {
  const base = commandCodeApiBaseOrDefault(apiBase);
  try {
    const response = await fetchImpl(`${base}/v1/whoami`, {
      method: 'GET',
      headers: bearerHeaders(apiKey),
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    });
    await response.body?.cancel?.().catch(() => undefined);
    if (response.status === 401) return { valid: false, error: 'invalid_key' };
    if (response.ok) return { valid: true };
    return { valid: false, error: 'server_error' };
  } catch {
    return { valid: false, error: 'network_error' };
  }
}

/**
 * Validate a loopback `/callback` payload against the expected state.
 * Denials map to stable reasons; upstream descriptions are never echoed.
 */
export function parseLoginCallback(payload, expectedState) {
  if (!isRecord(payload)) return { ok: false, status: 400, error: 'Missing required fields' };
  if ('error' in payload) {
    if (payload.state !== expectedState) return { ok: false, status: 403, error: 'Invalid state token' };
    return {
      ok: false,
      status: 200,
      error: 'Authorization failed',
      reason: payload.error === 'access_denied' ? 'denied' : 'error',
    };
  }
  const credentials = {
    apiKey: typeof payload.apiKey === 'string' ? payload.apiKey : undefined,
    state: typeof payload.state === 'string' ? payload.state : undefined,
    userId: typeof payload.userId === 'string' ? payload.userId : undefined,
    userName: typeof payload.userName === 'string' ? payload.userName : undefined,
    keyName: typeof payload.keyName === 'string' ? payload.keyName : undefined,
  };
  if (Object.values(credentials).some((field) => field === undefined || field.length === 0)) {
    return { ok: false, status: 400, error: 'Missing required fields' };
  }
  if (credentials.state !== expectedState) return { ok: false, status: 403, error: 'Invalid state token' };
  return { ok: true, credentials };
}

/**
 * Explicit pay-as-you-go key. The public catalog never validates a key, so
 * validation runs against private whoami.
 */
export async function createCommandCodeApiKeySession(rawKey, rawLabel, fetchFn, signal) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!isCommandCodeApiKey(key)) throw new Error('API key must be a non-empty string without whitespace or control characters.');
  const verdict = await validateCommandCodeApiKey(fetchFn, COMMANDCODE_API_BASE, key, signal);
  if (!verdict.valid) {
    if (verdict.error === 'invalid_key') throw new CommandCodePermanentAuthError('CommandCode rejected this key; generate a new one or sign in again.', 401);
    throw new Error('CommandCode API key validation failed.');
  }
  const label = text(rawLabel);
  return {
    accessToken: key,
    refreshToken: COMMANDCODE_API_KEY_SENTINEL,
    expiresAt: Number.MAX_SAFE_INTEGER,
    authMode: 'api_key',
    account: label ?? maskCommandCodeApiKey(key),
    plan: 'API Key',
  };
}

/** Subscription key (user-pasted sign-in key): validated via whoami. */
export async function createCommandCodeSubscriptionSession(rawKey, rawLabel, fetchFn, signal) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!isCommandCodeApiKey(key)) throw new Error('Subscription key must be a non-empty string without whitespace or control characters.');
  const verdict = await validateCommandCodeApiKey(fetchFn, COMMANDCODE_API_BASE, key, signal);
  if (!verdict.valid) {
    if (verdict.error === 'invalid_key') throw new CommandCodePermanentAuthError('CommandCode rejected this key; generate a new one or sign in again.', 401);
    throw new Error('CommandCode subscription validation failed.');
  }
  const usage = await fetchCommandCodeUsage({ accessToken: key, refreshToken: key }, fetchFn, signal).catch(() => undefined);
  return {
    accessToken: key,
    refreshToken: key,
    expiresAt: Date.now() + 24 * 3600 * 1000,
    authMode: 'subscription',
    account: text(rawLabel) ?? maskCommandCodeApiKey(key),
    ...(usage?.plan === undefined ? {} : { plan: usage.plan }),
  };
}

/** `api_key` never refreshes; `subscription` re-runs whoami (401 → permanent). */
export async function refreshCommandCode(session, fetchFn, signal) {
  if (!isRecord(session)) throw new Error('refreshCommandCode: invalid session');
  if (session.authMode === 'api_key') return session;
  const key = typeof session.refreshToken === 'string' && session.refreshToken !== COMMANDCODE_API_KEY_SENTINEL
    ? session.refreshToken
    : session.accessToken;
  const verdict = await validateCommandCodeApiKey(fetchFn, COMMANDCODE_API_BASE, key, signal);
  if (!verdict.valid) {
    if (verdict.error === 'invalid_key') throw new CommandCodePermanentAuthError('CommandCode session expired; sign in again.', 401);
    throw new Error('CommandCode subscription refresh failed.');
  }
  return { ...session, accessToken: key, refreshToken: key, expiresAt: Date.now() + 24 * 3600 * 1000, authMode: 'subscription' };
}

/* ------------------------------- models ------------------------------ */

const NON_CHAT_HINTS = ['embedding', 'whisper', 'tts-', 'image-', 'voice-'];

export function isCommandCodeChatModelId(id) {
  if (typeof id !== 'string' || id.length === 0) return false;
  const lower = id.toLowerCase();
  return !NON_CHAT_HINTS.some((hint) => lower.startsWith(hint) || lower.includes(`/${hint}`));
}

function endpointList(entry) {
  if (!isRecord(entry) || !Array.isArray(entry.supportedEndpoints)) return undefined;
  const list = entry.supportedEndpoints.filter((item) => typeof item === 'string');
  return list.length > 0 ? list : undefined;
}

/**
 * Whether the catalog serves this model only through `/provider/v1/messages`.
 * The catalog's `supported_endpoints` is authoritative; the `claude-` prefix
 * is only the fallback for entries without a route list.
 */
export function isCommandCodeMessagesOnly(modelId, entry) {
  const endpoints = endpointList(entry);
  if (endpoints !== undefined) {
    return endpoints.includes('/messages') && !endpoints.includes('/chat/completions');
  }
  return typeof modelId === 'string' && /^claude[-/]/i.test(modelId);
}

/** Aggregator wire persisted per row: 'chat-completions' | 'responses' | 'messages'. */
export function commandCodeWireFor(modelId, entry) {
  const endpoints = endpointList(entry);
  if (endpoints === undefined) return isCommandCodeMessagesOnly(modelId) ? 'messages' : 'chat-completions';
  const hasChat = endpoints.includes('/chat/completions');
  const hasResponses = endpoints.includes('/responses');
  const hasMessages = endpoints.includes('/messages');
  // Route list present but nothing known: filter the row instead of leaking
  // an unsupported family onto a guessed wire.
  if (!hasChat && !hasResponses && !hasMessages) return undefined;
  if (hasMessages && !hasChat && !hasResponses) return 'messages';
  if (hasResponses && !hasChat && !hasMessages) return 'responses';
  if (hasChat) return 'chat-completions';
  if (hasResponses) return 'responses';
  return 'messages';
}

/**
 * Real catalog shape: `{object:"list",data:[{id,name,context_length,
 * max_output_tokens?,supported_endpoints?}]}`. Rows missing id, name, a
 * positive context window, or a known wire are dropped. The published
 * `max_output_tokens` (when present and positive) persists as
 * `maxOutputTokens`; otherwise no default budget is advertised to DSH.
 * The Messages wire supplies its required budget at dispatch. Reasoning levels are the client
 * view's `reasoningEfforts` only; anything else publishes none.
 */
const COMMANDCODE_EFFORT_PATTERN = /^[a-z][a-z0-9]{0,15}$/;

/**
 * The selected level, only when this model's catalog advertised it.
 * `off` is a chat/responses level; Messages refuses it, so that wire omits it.
 */
export function commandCodeWireEffort(intent, row) {
  if (typeof intent !== 'string' || intent.length === 0) return undefined;
  const known = row?.reasoning?.efforts;
  if (!Array.isArray(known) || !known.some((effort) => effort?.id === intent)) return undefined;
  if (row?.aggregatorWire === 'messages' && intent === 'off') return undefined;
  return intent;
}

export function commandCodeReasoning(rawEfforts, ReasoningEffortId = (value) => value) {
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) return undefined;
  const seen = new Set();
  const efforts = [];
  for (const entry of rawEfforts) {
    if (typeof entry !== 'string' || !COMMANDCODE_EFFORT_PATTERN.test(entry) || seen.has(entry)) continue;
    seen.add(entry);
    efforts.push({
      id: ReasoningEffortId(entry),
      name: entry === 'xhigh' ? 'Extra High' : entry.charAt(0).toUpperCase() + entry.slice(1),
    });
  }
  return efforts.length === 0 ? undefined : { efforts };
}

function modelEntryFromCatalog(raw) {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.length === 0) return undefined;
  if (!isCommandCodeChatModelId(raw.id)) return undefined;
  const name = text(raw.name);
  const contextWindow = finiteNumber(raw.context_length);
  if (name === undefined || contextWindow === undefined || contextWindow <= 0) return undefined;
  const publishedMax = finiteNumber(raw.max_output_tokens ?? raw.maxOutputTokens);
  const supportedEndpoints = Array.isArray(raw.supported_endpoints)
    ? raw.supported_endpoints.filter((item) => typeof item === 'string')
    : [];
  const reasoning = commandCodeReasoning(raw.reasoningEfforts);
  const modalities = Array.isArray(raw.inputModalities)
    ? raw.inputModalities.filter((item) => item === 'text' || item === 'image')
    : [];
  const wire = commandCodeWireFor(raw.id, supportedEndpoints.length === 0 ? undefined : { supportedEndpoints });
  if (wire === undefined) return undefined;
  return {
    id: raw.id,
    name,
    contextWindow,
    ...(publishedMax === undefined || publishedMax <= 0 ? {} : { maxOutputTokens: Math.min(contextWindow, publishedMax) }),
    ...(supportedEndpoints.length === 0 ? {} : { supportedEndpoints }),
    ...(reasoning === undefined ? {} : { reasoning }),
    catalogView: 'client',
    inputModalities: modalities.includes('image') ? ['text', 'image'] : ['text'],
    aggregatorWire: wire,
  };
}

/**
 * Public catalog fetch: `fetchModels(session, fetchFn, signal)`.
 * The endpoint is public — no key is sent, nothing is required of `session`.
 */
export async function fetchCommandCodeModels(session, fetchFn, signal) {
  void session;
  const response = await fetchFn(`${COMMANDCODE_API_BASE}${COMMANDCODE_MODELS_PATH}`, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw new Error('CommandCode models request failed.');
  const payload = await response.json().catch(() => undefined);
  const list = isRecord(payload) && Array.isArray(payload.data) ? payload.data : undefined;
  if (list === undefined) throw new Error('CommandCode models endpoint returned no data array');
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const entry = modelEntryFromCatalog(raw);
    if (entry === undefined || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  if (out.length === 0) throw new Error('CommandCode models endpoint returned an empty chat catalog');
  return out;
}

/* -------------------------------- quota -------------------------------- */

/**
 * Real credits shape: `{credits:{monthlyCredits,purchasedCredits,
 * freeCredits,planId?},windowLimits:{fiveHour?,weekly?}}`, plus an optional
 * reported `monthly` window. Returns reported balances (absences stay
 * `*Reported:false` → UI renders "—", never 0 — the card and composer read
 * `credits.monthlyCredits`) and the pool-scored window limits.
 */
export function parseCommandCodeCredits(payload) {
  if (!isRecord(payload)) throw new Error('CommandCode credits: invalid payload');
  const balances = isRecord(payload.credits) ? payload.credits : undefined;
  const windowLimits = isRecord(payload.windowLimits) ? payload.windowLimits : undefined;
  if (balances === undefined && windowLimits === undefined) throw new Error('CommandCode credits: invalid payload');
  const parseWindowLimit = (raw) => {
    if (!isRecord(raw)) return undefined;
    const used = finiteNumber(raw.used);
    const cap = finiteNumber(raw.cap);
    if (used === undefined || cap === undefined) return undefined;
    return {
      used,
      cap,
      exceeded: raw.exceeded === true,
      ...(finiteNumber(raw.resetAt) === undefined ? {} : { resetAt: finiteNumber(raw.resetAt) }),
    };
  };
  const windows = {};
  for (const [field, raw] of [
    ['fiveHour', windowLimits?.fiveHour],
    ['weekly', windowLimits?.weekly],
    ['monthly', windowLimits?.monthly],
  ]) {
    const limit = parseWindowLimit(raw);
    if (limit !== undefined) windows[field] = limit;
  }
  return {
    credits: {
      monthlyCredits: finiteNumber(balances?.monthlyCredits) ?? 0,
      purchasedCredits: finiteNumber(balances?.purchasedCredits) ?? 0,
      freeCredits: finiteNumber(balances?.freeCredits) ?? 0,
      monthlyReported: finiteNumber(balances?.monthlyCredits) !== undefined,
      purchasedReported: finiteNumber(balances?.purchasedCredits) !== undefined,
      freeReported: finiteNumber(balances?.freeCredits) !== undefined,
    },
    windows,
  };
}

function usageWindow(kind, limit, durationMs) {
  if (limit === undefined) return undefined;
  const total = limit.cap > 0 ? limit.cap : undefined;
  return {
    kind,
    usedPercent: total === undefined ? (limit.exceeded ? 100 : 0) : Math.min(100, Math.max(0, (limit.used / total) * 100)),
    durationMs,
    ...(limit.resetAt === undefined ? {} : { resetsAt: limit.resetAt }),
  };
}

/**
 * Base-compatible usage fetch: `fetchUsage(session, fetchFn, signal)`.
 * whoami first (org scope; 401/403 → permanent, other failures throw);
 * then credits + subscriptions scoped with `?orgId=`. Returns the RPC shape
 * UI/Pool read: `{supported:true,windows,credits,plan?}` — reported balances
 * are kept even when no window is metered; when credits carry no usable
 * quota the answer is `{supported:false}`, never an empty `supported:true`.
 */
export async function fetchCommandCodeUsage(session, fetchFn, signal) {
  const key = text(session?.accessToken);
  if (key === undefined) throw new Error('fetchCommandCodeUsage: missing access token');
  const get = async (path) => {
    try {
      const response = await fetchFn(`${COMMANDCODE_API_BASE}/v1${path}`, {
        method: 'GET',
        headers: bearerHeaders(key),
        redirect: 'error',
        ...(signal === undefined ? {} : { signal }),
      });
      return { response, payload: await response.json().catch(() => undefined) };
    } catch {
      return { error: 'network' };
    }
  };
  const whoami = await get('/whoami');
  if (whoami.response?.status === 401 || whoami.response?.status === 403) {
    throw new CommandCodePermanentAuthError('CommandCode session expired; sign in again.', whoami.response.status);
  }
  if (!whoami.response?.ok) throw new Error('CommandCode account lookup failed.');
  const orgId = text(isRecord(whoami.payload?.org) ? whoami.payload.org.id : undefined);
  const scoped = (path) => (orgId === undefined ? path : `${path}?orgId=${encodeURIComponent(orgId)}`);
  const [creditsRes, subs] = await Promise.all([get(scoped('/billing/credits')), get(scoped('/billing/subscriptions'))]);
  if (!creditsRes.response?.ok) return { supported: false };
  let parsed;
  try {
    parsed = parseCommandCodeCredits(creditsRes.payload);
  } catch {
    return { supported: false };
  }
  const subData = subs.response?.ok && isRecord(subs.payload?.data) ? subs.payload.data : undefined;
  const planId = text(subData?.planId) ?? text(isRecord(creditsRes.payload?.credits) ? creditsRes.payload.credits.planId : undefined);
  const list = [
    usageWindow('session', parsed.windows.fiveHour, 5 * 3600 * 1000),
    usageWindow('weekly', parsed.windows.weekly, 7 * 86400 * 1000),
    usageWindow('monthly', parsed.windows.monthly, 30 * 86400 * 1000),
  ].filter((window) => window !== undefined);
  const anyReported = parsed.credits.monthlyReported || parsed.credits.purchasedReported || parsed.credits.freeReported;
  if (list.length === 0 && !anyReported && planId === undefined) return { supported: false };
  return {
    supported: true,
    windows: list,
    credits: parsed.credits,
    ...(planId === undefined ? {} : { plan: planId }),
  };
}

/* ------------------------------- failures ------------------------------ */

/**
 * Grade one failed attempt by evidence (used by `streamCore` for the plan
 * case; the pool maps the resulting codes). `unavailable` = the account's
 * plan cannot serve this model — surfaced as HTTP_402 so another member
 * whose plan supports it can rotate in.
 */
export function classifyCommandCodeFailure(status, bodyText) {
  const body = typeof bodyText === 'string' ? bodyText : '';
  if (status === 401) return 'invalid-credential';
  if (/upgrade_required/i.test(body) || status === 402) return 'unavailable';
  if (status === 429) {
    const named = /"(fiveHour|weekly|monthly)"|fiveHour|weekly|monthly/i.test(body) || /usage limit for your plan/i.test(body);
    return named ? 'rate-limit' : 'throttled';
  }
  return 'transient';
}

/* --------------------------- adapter protocol -------------------------- */

export const COMMANDCODE_SPEC = Object.freeze({
  name: COMMANDCODE_DISPLAY_NAME,
  fetchModels: fetchCommandCodeModels,
});

/**
 * Protocol factory for the shared aggregator base: `new (createCommandCodeAdapterClass(deps))(options)`
 * with `options = {tokens, discovery, models?, streamIdleTimeoutMs?, rateLimit?, onWarn?,
 * resolveAttachments?, catalogStore?, accountCatalogStore?, defaultEffortOf?, pool?, fetchFn?, apiBase?}`.
 * The base (same `deps` set the host injects for Muse, plus `toChatMessages`,
 * `toChatTools`, `streamChatCompletions`, `toResponsesInput`,
 * `toResponsesTools`, `streamResponses`, `toAnthropicMessages`,
 * `toAnthropicSystem`, `toAnthropicTools`, `streamAnthropic`,
 * `resolveImages`) owns catalogs, accounts, resolve, pool and
 * `stream`/`streamAccount`, and calls this `streamCore(options, account)`.
 */
export function createCommandCodeAdapterClass(deps) {
  const Base = createAggregatorAdapterClass(deps, COMMANDCODE_SPEC);
  return class CommandCodeAdapter extends Base {
    /** One client-view fetch per account when a saved catalog predates it. */
    async entries(account, signal, preferCached) {
      const rows = await super.entries(account, signal, preferCached);
      if (this.clientCatalogSeen?.has(account) || rows.length === 0 || rows.every((row) => row.catalogView === 'client')) return rows;
      this.clientCatalogSeen ??= new Set();
      this.clientCatalogSeen.add(account);
      this.catalogFor(account).invalidate();
      return super.entries(account, signal, false);
    }

    /**
     * One transport attempt down the catalog-persisted `aggregatorWire`
     * (`await this.findModel(...)`; the base throws NO_ADAPTER when the
     * model is unknown — no paid-fallback guessing here). No 401 resend:
     * CommandCode keys are non-renewable, so a rejected key stays rejected
     * and the pool parks the account instead.
     *
     * Error mapping never passes the live response to `httpLlmError` and
     * never scans raw body text: upstream bodies may echo the key, so only
     * the status plus structured `code`/`type` fields decide the code, and
     * every message below is generic.
     */
    async *streamCore(options, account) {
      const watchdog = deps.idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
      try {
        const row = await this.findModel(account, options.model, watchdog.signal);
        const wire = row?.aggregatorWire;
        const effort = commandCodeWireEffort(options.reasoningEffort, row);
        const session = await this.options.tokens.session(account);
        const fetchFn = this.options.fetchFn ?? deps.proxiedFetch ?? fetch;
        const fail = (code, status) => new deps.LlmError(`commandcode API error (HTTP ${status})`, code, { status });
        const send = async (active) => {
          const resolved = await deps.resolveImages(options.messages, this.options.resolveAttachments?.(), watchdog.signal);
          if (wire === 'messages') {
            const body = {
              model: options.model,
              messages: deps.toAnthropicMessages(resolved),
              system: deps.toAnthropicSystem(options.system, resolved),
              ...(options.tools !== undefined && options.tools.length > 0 ? { tools: deps.toAnthropicTools(options.tools) } : {}),
              max_tokens: options.maxTokens ?? COMMANDCODE_MESSAGES_DEFAULT_MAX_TOKENS,
              ...(effort === undefined ? {} : { output_config: { effort } }),
              stream: true,
            };
            return fetchFn(`${COMMANDCODE_API_BASE}${COMMANDCODE_MESSAGES_PATH}`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${active.accessToken}`,
                'anthropic-version': '2023-06-01',
                accept: 'text/event-stream',
                'content-type': 'application/json',
                ...deps.attributionHeaders?.(),
              },
              body: JSON.stringify(body),
              redirect: 'error',
              signal: watchdog.signal,
            });
          }
          if (wire === 'responses') {
            const converted = deps.toResponsesInput(resolved, options.system, undefined, { provider: options.provider, model: options.model });
            const input = typeof deps.reconcileResponsesInputToolCalls === 'function'
              ? deps.reconcileResponsesInputToolCalls(converted.input)
              : converted.input;
            const clampKey = typeof deps.clampPromptCacheKey === 'function' ? deps.clampPromptCacheKey : defaultClampPromptCacheKey;
            const cacheKey = clampKey(options.sessionId);
            const body = {
              model: options.model,
              ...(converted.instructions === undefined ? {} : { instructions: converted.instructions }),
              input,
              ...(options.tools !== undefined && options.tools.length > 0 ? { tools: deps.toResponsesTools(options.tools, { strict: false }), tool_choice: 'auto', parallel_tool_calls: true } : {}),
              ...(options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
              ...(effort === undefined ? {} : { reasoning: { effort, summary: 'auto' } }),
              include: ['reasoning.encrypted_content'],
              ...(cacheKey === undefined ? {} : { prompt_cache_key: cacheKey }),
              store: false,
              stream: true,
            };
            return fetchFn(`${COMMANDCODE_API_BASE}${COMMANDCODE_RESPONSES_PATH}`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${active.accessToken}`,
                accept: 'text/event-stream',
                'content-type': 'application/json',
                ...deps.attributionHeaders?.(),
              },
              body: JSON.stringify(body),
              redirect: 'error',
              signal: watchdog.signal,
            });
          }
          if (wire !== 'chat-completions') {
            throw new deps.LlmError('commandcode model wire is not supported by this host', 'UNSUPPORTED_CONTENT');
          }
          const chatOptions = row?.reasoning !== undefined || /deepseek|glm|kimi|moonshot/i.test(options.model)
            ? { reasoningField: 'reasoning_content' }
            : undefined;
          const body = {
            model: options.model,
            messages: deps.toChatMessages(resolved, options.system, chatOptions),
            ...(options.tools !== undefined && options.tools.length > 0 ? { tools: deps.toChatTools(options.tools), tool_choice: 'auto' } : {}),
            ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
            ...(effort === undefined ? {} : { reasoning_effort: effort }),
            stream: true,
            stream_options: { include_usage: true },
          };
          return fetchFn(`${COMMANDCODE_API_BASE}${COMMANDCODE_CHAT_PATH}`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${active.accessToken}`,
              accept: 'text/event-stream',
              'content-type': 'application/json',
              ...deps.attributionHeaders?.(),
            },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: watchdog.signal,
          });
        };
        const response = await send(session);
        if (!response.ok) {
          const status = response.status;
          if (status === 401) throw fail('INVALID_CREDENTIAL', status);
          if (status === 402) throw fail('HTTP_402', status);
          if (status === 403) {
            // Plan gate is 403 + structured code/type `upgrade_required`
            // (single JSON read; raw text is never scanned or echoed).
            let upgrade = false;
            try {
              const parsed = await response.json();
              const nested = isRecord(parsed?.error) ? parsed.error : undefined;
              const code = text(parsed?.code ?? parsed?.type ?? nested?.code ?? nested?.type);
              upgrade = classifyCommandCodeFailure(status, code ?? '') === 'unavailable';
            } catch {
              upgrade = false;
            }
            throw upgrade ? fail('HTTP_402', status) : fail('HTTP_403', status);
          }
          if (status === 429) throw fail('RATE_LIMIT', status);
          if (status === 408 || status === 504) throw fail('TIMEOUT', status);
          if (status >= 500) throw fail('SERVER', status);
          throw fail(`HTTP_${status}`, status);
        }
        if (response.body === null) throw new deps.LlmError('commandcode API returned no response body', deps.EMPTY_RESPONSE_CODE);
        const pulse = () => watchdog.pulse();
        const rawStream = wire === 'messages'
          ? deps.streamAnthropic(response.body, pulse)
          : wire === 'responses'
            ? deps.streamResponses(response.body, pulse)
            : deps.streamChatCompletions(response.body, pulse);
        yield* observeUsage(rawStream, {
          sink: this.options.onMetrics,
          provider: 'commandcode',
          options,
          delegated: this.options.isDelegated?.(options.sessionId) === true,
        });
      } catch (error) {
        throw deps.mapFetchFailure('commandcode API', error, watchdog, options.signal);
      } finally {
        watchdog.stop();
      }
    }
  };
}
