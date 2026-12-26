import { createHash } from 'node:crypto';

export const OPENGATEWAY_API_BASE = 'https://apis.opengateway.ai/v1';

// /models can be public. Only /credits validates the key without a paid inference.
export async function fetchOpenGatewayUsage(session, fetchFn, signal) {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetchFn(`${OPENGATEWAY_API_BASE}/credits`, {
    headers: { Authorization: `Bearer ${session.accessToken}` }, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`OpenGateway credits: HTTP ${response.status}`);
  }
  const data = await response.json().catch(() => null);
  if (data?.object !== 'credits' || data.currency !== 'USD' || !Number.isFinite(data.available_balance)
    || !Array.isArray(data.model_credits) || !['active', 'suspended'].includes(data.key?.status)) {
    throw new Error('OpenGateway returned invalid credits');
  }
  const limits = data.key.spending_limit;
  const windows = [];
  for (const [period, label] of [['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly']]) {
    const budget = limits?.[period];
    if (!budget) continue;
    const { spent, limit } = budget;
    if (!Number.isFinite(spent) || spent < 0 || !Number.isFinite(limit) || limit < 0) {
      throw new Error('OpenGateway returned an invalid spending limit');
    }
    const resetsAt = Date.parse(budget.resets_at);
    windows.push({ kind: period === 'weekly' ? 'weekly' : 'other', label, spent, limit,
      enforcement: limits.enforcement, usedPercent: limit === 0 ? 100 : Math.min(100, spent * 100 / limit),
      ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) });
  }
  const balance = data.available_balance;
  return {
    supported: true, windows, suspended: data.key.status === 'suspended',
    credits: { balance: String(balance), hasCredits: balance > 0, unlimited: false },
    modelCredits: data.model_credits.filter(row => Array.isArray(row?.models) && row.models.every(id => typeof id === 'string')
      && Number.isFinite(row.remaining) && Number.isFinite(Date.parse(row.expires_at)))
      .map(row => ({ models: row.models, remaining: row.remaining, expiresAt: Date.parse(row.expires_at) })),
  };
}

// Stored subscriptions carry only opaque references. Models retains ownership
// of linked keys; manual keys live under the Toolkit's credentials namespace.
export function openGatewayAccounts(ctx, fetchFn) {
  const credentials = () => {
    const service = ctx.get('credentials');
    if (!service) throw new Error('OpenGateway requires the DSH credential service');
    return service;
  };
  const modelsProviders = () => {
    // Read the live entry: settings.describe() reloads every profile layer and
    // blocks the Host for ~0.5 s, and metadata lookups run on every agent step.
    const loader = ctx.get('loader');
    if (typeof loader?.entries === 'function') {
      for (const entry of loader.entries()) {
        if (entry?.id !== 'include:llm-pi-ai' && entry?.id !== 'llm-pi-ai') continue;
        const providers = entry.fiber?.effectiveConfig?.providers;
        return typeof providers?.get === 'function' ? providers.get() : providers;
      }
      return undefined;
    }
    const rows = ctx.get('settings')?.describe({ redactSecrets: true }) ?? [];
    return rows.find(row => row.ns === 'llm-pi-ai' || row.ns === 'include:llm-pi-ai')?.value?.providers;
  };
  const modelProfile = (route) => {
    const matches = Object.entries(modelsProviders() ?? {}).filter(([id, config]) =>
      (route === undefined || id === route) && typeof config?.baseURL === 'string'
      && config.baseURL.replace(/\/$/, '') === OPENGATEWAY_API_BASE && /^[A-Za-z_][A-Za-z_0-9]*$/.test(config.apiKeyEnv ?? ''));
    return matches.length === 1 ? matches[0] : undefined;
  };
  const modelKey = async (route) => {
    const match = modelProfile(route);
    if (!match) throw new Error('Expected one OpenGateway provider with an API key in Settings → Models. Alternatively, use a manual API key.');
    const [id, profile] = match;
    const key = (await credentials().resolve(profile.apiKeyEnv))?.value?.trim();
    if (!key) throw new Error('Configure the OpenGateway API key in Settings → Models first.');
    return { id, key };
  };
  const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
  const reference = (id, account) => ({ accessToken: id, refreshToken: 'opengateway-api-key',
    expiresAt: Number.MAX_SAFE_INTEGER, authMode: 'api_key', account });
  const owned = id => /^og-[a-f0-9]{24}$/.test(id);
  const record = id => `spig-dsh-toolkit/${id}`;
  return {
    reasoningEfforts(route, model) {
      if (!route) return;
      const models = modelProfile(route)?.[1].models;
      if (Array.isArray(models)) return models.find(row => row?.id === model)?.reasoningEfforts;
    },
    async link(signal) {
      const { id, key } = await modelKey();
      await fetchOpenGatewayUsage({ accessToken: key }, fetchFn, signal);
      return { ...reference(`og-models-${hash(id)}`, 'OpenGateway (Models)'), modelsRoute: id };
    },
    async manual(value, label, signal) {
      const key = value.trim();
      if (!key || /\s/.test(key)) throw new Error('Invalid OpenGateway API key');
      await fetchOpenGatewayUsage({ accessToken: key }, fetchFn, signal);
      const id = `og-${hash(key)}`;
      await credentials().modifyRecord(record(id), async () => ({ kind: 'api-key', key }));
      const name = label?.trim();
      return reference(id, name && !name.includes(key) ? name : `OpenGateway · ${id.slice(-6)}`);
    },
    async resolve(session) {
      let accessToken;
      if (session.modelsRoute) accessToken = (await modelKey(session.modelsRoute)).key;
      else if (owned(session.accessToken)) accessToken = (await credentials().readRecord(record(session.accessToken)))?.key;
      if (!accessToken) throw new Error('OpenGateway key unavailable; reconnect the account.');
      return { ...session, accessToken };
    },
    async remove(id) {
      if (owned(id)) await credentials().deleteRecord(record(id));
    },
  };
}
