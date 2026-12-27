/**
 * TypeSafe AI (Jev — System One) provider for spig-dsh-toolkit.
 *
 * Official OpenAPI 0.2.0 (`https://api.typesafe.ai/openapi.json`):
 * - `GET  https://api.typesafe.ai/v1/models`    (Authorization: Bearer <key>)
 * - `POST https://api.typesafe.ai/v1/systemone` (Authorization: Bearer <key>)
 *
 * Jev is a System One decision model (calibrated noul/choice/score/box answers),
 * not a free-form chat LLM. It manages API-key accounts and model discovery here
 * and serves decisions through the `systemone_decide` tool without registering
 * a conversational route on `ctx.llm`.
 */

export const TYPESAFE_PROVIDER_ID = 'typesafe';
export const TYPESAFE_DISPLAY_NAME = 'TypeSafe Jev';
export const TYPESAFE_API_KEY_SENTINEL = 'typesafe-api-key';

export const TYPESAFE_API_BASE = 'https://api.typesafe.ai';
export const TYPESAFE_MODELS_PATH = '/v1/models';
export const TYPESAFE_SYSTEMONE_PATH = '/v1/systemone';
export const TYPESAFE_DEFAULT_MODEL = 'jev-latest';

/** Documented default per-request context window (262k with Danger-Zone header). */
export const TYPESAFE_CONTEXT_WINDOW = 64_000;
/** API keys do not expire: no proactive refresh. */
export const TYPESAFE_PREEMPT_MS = 0;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function isTypeSafeApiKey(value) {
  if (typeof value !== 'string') return false;
  const key = value.trim();
  return key.length >= 8 && !/[\s\u0000-\u001f\u007f]/.test(key);
}

export function maskTypeSafeApiKey(key) {
  if (typeof key !== 'string' || key.length === 0) return '(missing)';
  return `API Key (…${key.slice(-4)})`;
}

export class TypeSafePermanentAuthError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'TypeSafePermanentAuthError';
    this.permanent = true;
    if (status !== undefined) this.status = status;
  }
}

export function isTypeSafePermanentAuthError(error) {
  return error instanceof TypeSafePermanentAuthError || error?.permanent === true;
}

export function buildTypeSafeHeaders(apiKey, { longContext = false, images = false } = {}) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new Error('typesafe: missing API key for request headers');
  }
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...(longContext ? { 'TypeSafe-Danger-Zone-Long-Context': 'true' } : {}),
    ...(images ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {}),
  };
}

/**
 * Validate a TypeSafe API key against `GET https://api.typesafe.ai/v1/models`.
 * Never follows redirects so the bearer token cannot leak to another host.
 */
export async function validateTypeSafeApiKey(fetchImpl, apiKey, signal) {
  try {
    const response = await fetchImpl(`${TYPESAFE_API_BASE}${TYPESAFE_MODELS_PATH}`, {
      method: 'GET',
      headers: buildTypeSafeHeaders(apiKey),
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    });
    await response.body?.cancel?.().catch(() => undefined);
    if (response.status === 401 || response.status === 403) return { valid: false, error: 'invalid_key' };
    if (response.ok) return { valid: true };
    return { valid: false, error: 'server_error' };
  } catch {
    return { valid: false, error: 'network_error' };
  }
}

export async function createTypeSafeApiKeySession(rawKey, rawLabel, fetchFn, signal) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!isTypeSafeApiKey(key)) {
    throw new Error('API key must be a non-empty string without whitespace or control characters.');
  }
  const verdict = await validateTypeSafeApiKey(fetchFn, key, signal);
  if (!verdict.valid) {
    if (verdict.error === 'invalid_key') {
      throw new TypeSafePermanentAuthError('TypeSafe rejected this API key; verify it in console.typesafe.ai.', 401);
    }
    throw new Error('TypeSafe API key validation failed.');
  }
  const label = text(rawLabel);
  return {
    accessToken: key,
    refreshToken: TYPESAFE_API_KEY_SENTINEL,
    expiresAt: Number.MAX_SAFE_INTEGER,
    authMode: 'api_key',
    account: label ?? maskTypeSafeApiKey(key),
  };
}

export async function refreshTypeSafe(session) {
  return session;
}

/** Parse `GET /v1/models` (`{ models: [{ name, description, release_date }] }`). */
export function parseTypeSafeModelsPayload(payload) {
  const rawList = isRecord(payload) && Array.isArray(payload.models)
    ? payload.models
    : Array.isArray(payload) ? payload : [];
  const seen = new Set();
  const models = [];
  for (const row of rawList) {
    if (!isRecord(row)) continue;
    const id = text(row.name) ?? text(row.id);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: id,
      contextWindow: TYPESAFE_CONTEXT_WINDOW,
      inputModalities: ['text', 'image'],
      ...(text(row.description) ? { description: text(row.description) } : {}),
      ...(text(row.release_date) ? { releaseDate: text(row.release_date) } : {}),
    });
  }
  return models;
}

export async function fetchTypeSafeModels(session, fetchFn, signal) {
  const response = await fetchFn(`${TYPESAFE_API_BASE}${TYPESAFE_MODELS_PATH}`, {
    method: 'GET',
    headers: buildTypeSafeHeaders(session.accessToken),
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new TypeSafePermanentAuthError('TypeSafe API key is invalid or revoked.', response.status);
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new Error(`TypeSafe model discovery failed (HTTP ${response.status}).`);
  }
  return parseTypeSafeModelsPayload(await response.json());
}

/** TypeSafe publishes no public account-usage/credit endpoint for API keys. */
export async function fetchTypeSafeUsage() {
  return { supported: false, windows: [] };
}

/** Execute one `POST https://api.typesafe.ai/v1/systemone` call. */
export async function callTypeSafeSystemOne({ apiKey, body, longContext = false, images = false, fetchFn, signal }) {
  const hasBox = isRecord(body?.questions) && Object.values(body.questions).some(q => isRecord(q) && q.type === 'box');
  const hasAssets = isRecord(body?.assets) && Object.keys(body.assets).length > 0;
  const response = await fetchFn(`${TYPESAFE_API_BASE}${TYPESAFE_SYSTEMONE_PATH}`, {
    method: 'POST',
    headers: buildTypeSafeHeaders(apiKey, { longContext, images: images || hasBox || hasAssets }),
    body: JSON.stringify(body),
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  });
  return response;
}

/**
 * Catalog-only adapter for Settings (`Manage accounts & models`) and background
 * discovery. Intentionally not registered on `ctx.llm` because Jev is a
 * System One decision model, not a conversational chat model.
 */
export function createTypeSafeCatalogAdapterClass(deps) {
  const { ModelCatalogCache, unionAccountCatalogs, proxiedFetch, DISCOVERY_TIMEOUT_MS, LlmError } = deps;
  return class TypeSafeCatalogAdapter {
    constructor(options) {
      this.options = options;
      this.catalogs = new Map();
    }
    providerInfo(provider) {
      return { id: provider, name: TYPESAFE_DISPLAY_NAME };
    }
    catalogFor(account) {
      if (!this.catalogs.has(account)) {
        this.catalogs.set(account, new ModelCatalogCache(this.options.accountCatalogStore?.(account), undefined, this.options.onCatalogChanged));
      }
      return this.catalogs.get(account);
    }
    clearAccountCatalog(account) {
      if (account !== undefined) {
        this.catalogFor(account).invalidate();
      } else {
        for (const cache of this.catalogs.values()) cache.invalidate();
      }
    }
    async entries(account, signal, preferCached) {
      signal?.throwIfAborted();
      const session = await this.options.tokens.peek(account);
      if (!session) return [];
      if (!this.options.discovery) return this.options.models ?? [];
      return this.catalogFor(account).get(
        async () => fetchTypeSafeModels(await this.options.tokens.session(account), this.options.fetchFn ?? proxiedFetch, signal),
        preferCached,
      );
    }
    listed(provider, models) {
      return models.map(({ id, name, inputModalities }) => ({ provider, id, name: name ?? id, inputModalities: inputModalities ?? ['text', 'image'] }));
    }
    async listOwnModels(provider, account, signal, preferCached = false) {
      if (account === undefined) {
        const accounts = (await this.options.tokens.list()).map(({ key }) => key);
        return unionAccountCatalogs(accounts, (key, childSignal) => this.listOwnModels(provider, key, childSignal, preferCached), { timeoutMs: DISCOVERY_TIMEOUT_MS, signal });
      }
      return this.listed(provider, await this.entries(account, signal, preferCached));
    }
    listModels(provider) {
      return this.listOwnModels(provider, undefined, undefined, true);
    }
    lastKnownOwnModels(provider, account) {
      return this.listed(provider, this.catalogs.get(account)?.lastKnown() ?? []);
    }
    async resolveOwnModel(provider, model, account) {
      const key = account ?? await this.options.tokens.defaultAccount();
      const row = key === undefined ? undefined : (await this.entries(key, undefined, true)).find(entry => entry.id === model);
      if (!row) throw new LlmError(`Model unavailable on this ${TYPESAFE_DISPLAY_NAME} account`, 'NO_ADAPTER');
      return {
        provider,
        id: model,
        name: row.name ?? model,
        inputModalities: row.inputModalities ?? ['text', 'image'],
        context: { contextWindow: row.contextWindow ?? TYPESAFE_CONTEXT_WINDOW },
      };
    }
    resolveModel(provider, model) {
      return this.resolveOwnModel(provider, model);
    }
  };
}
