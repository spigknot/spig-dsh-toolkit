/** Shared account/catalog contract for aggregators. AccountPreferencesAdapter owns
 * routing and rotation; subclasses implement only their authenticated wire. */
export function createAggregatorAdapterClass(deps, spec) {
  const { LlmAdapter, LlmError, ModelCatalogCache, unionAccountCatalogs, proxiedFetch,
    subscriptionRetryPolicy, DEFAULT_RETRY, DEFAULT_RATE_LIMIT_WAIT, DISCOVERY_TIMEOUT_MS, mergeReasoning } = deps;
  return class AggregatorAdapter extends LlmAdapter {
    constructor(options) {
      super();
      this.options = options;
      this.catalogs = new Map();
    }
    providerInfo(provider) { return { id: provider, name: spec.name }; }
    providerRetryPolicy(provider) {
      return subscriptionRetryPolicy(DEFAULT_RETRY, this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT, `${provider} retryPolicy`);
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
        // Keep invalidated instances: re-creating one can seed stale rows from
        // disk while ModelCatalogCache's asynchronous clear is still pending.
        for (const cache of this.catalogs.values()) cache.invalidate();
      }
    }
    async entries(account, signal, preferCached) {
      signal?.throwIfAborted();
      const session = await this.options.tokens.peek(account);
      if (!session) return [];
      if (!this.options.discovery) {
        return (this.options.models ?? []).filter(model => !spec.acceptsModel || spec.acceptsModel(session, model.id));
      }
      const rows = await this.catalogFor(account).get(async () => spec.fetchModels(await this.options.tokens.session(account), this.options.fetchFn ?? proxiedFetch, signal), preferCached);
      // Apply the same billing boundary to disk snapshots as to manual rows.
      return spec.acceptsModel ? rows.filter(row => spec.acceptsModel(session, row.id)) : rows;
    }
    listed(provider, models) {
      return models.map(({ id, name, inputModalities }) => ({ provider, id, name: name ?? id, inputModalities: inputModalities ?? ['text'] }));
    }
    async listOwnModels(provider, account, signal, preferCached = false) {
      if (account === undefined) {
        const accounts = (await this.options.tokens.list()).map(({ key }) => key);
        return unionAccountCatalogs(accounts, (key, childSignal) => this.listOwnModels(provider, key, childSignal, preferCached), { timeoutMs: DISCOVERY_TIMEOUT_MS, signal });
      }
      return this.listed(provider, await this.entries(account, signal, preferCached));
    }
    listModels(provider) { return this.listOwnModels(provider, undefined, undefined, true); }
    lastKnownOwnModels(provider, account) { return this.listed(provider, this.catalogs.get(account)?.lastKnown() ?? []); }
    async findModel(account, model, signal) {
      const key = account ?? await this.options.tokens.defaultAccount();
      const row = key === undefined ? undefined : (await this.entries(key, signal, true)).find(entry => entry.id === model);
      if (!row) throw new LlmError(`Model unavailable on this ${spec.name} account`, 'NO_ADAPTER');
      return row;
    }
    async resolveOwnModel(provider, model, account) {
      const row = await this.findModel(account, model);
      const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), row.reasoning);
      return { provider, id: model, name: row.name ?? model, inputModalities: row.inputModalities ?? ['text'],
        context: { contextWindow: row.contextWindow ?? spec.contextWindow },
        defaultMaxTokens: row.maxOutputTokens ?? row.maxTokens ?? spec.maxTokens ?? Math.min(4096, row.contextWindow), ...(reasoning ? { reasoning } : {}) };
    }
    resolveModel(provider, model) { return this.resolveOwnModel(provider, model); }
    async *stream(options) {
      // Pin once: changing the default during discovery must not switch the
      // billing account between model resolution and the authenticated POST.
      const account = await this.options.tokens.defaultAccount();
      if (account === undefined) throw new LlmError(`No ${spec.name} account selected`, 'NO_ADAPTER');
      yield* this.streamCore(options, account);
    }
    streamAccount(options, account) { return this.streamCore(options, account); }
  };
}
