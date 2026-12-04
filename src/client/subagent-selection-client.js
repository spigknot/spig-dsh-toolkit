function createSubagentSelectionClient(require, Slider, ModelSelect, { modelPickerCss, SettingsPicker } = {}) {


  async function nativePickerSelection(preference, selection) {
    // The card already announces failed saves. A superseded write must not
    // dismiss the picker or announce an error as if it had been committed.
    return await preference.set(selection) ? { ok: true } : undefined;
  }
  const EMPTY = [];
  const EMPTY_CATALOG = { groups: EMPTY, failures: EMPTY, current: null, status: "idle", error: null };

  function mainSessionId(state) {
    return Object.values(state?.byId ?? {}).find(row => (row?.retainedBy?.mainView ?? 0) > 0)?.id;
  }

  function observable(initial) {
    let snapshot = initial;
    const listeners = new Set();
    return {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      publish(next) {
        if (Object.keys(next).every(key => Object.is(snapshot[key], next[key]))) return;
        snapshot = next;
        for (const listener of listeners) listener();
      },
    };
  }

  function selectionOf(value) {
    if (typeof value?.provider !== "string" || !value.provider || typeof value.model !== "string" || !value.model) return null;
    return { provider: value.provider, model: value.model,
      ...typeof value.reasoningEffort === "string" && value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {},
    };
  }

  function responseValue(reply) {
    if (reply?.ok !== true) {
      const error = new Error(reply?.error?.message ?? "Invalid Host response");
      error.code = reply?.error?.code;
      throw error;
    }
    return reply.value;
  }

  function createCatalogSource(ctx, sessionId) {
    const state = observable(EMPTY_CATALOG);
    let running = false;
    let generation = 0;
    let request;
    let directory;
    let projection;
    let defaultSelection = null;
    let unsubscribeInputs = () => {};

    function patch(fields) {
      state.publish({ ...state.getSnapshot(), ...fields });
    }

    function projectionSelection() {
      const observed = projection?.getSnapshot();
      // A deployment default only describes the chat when its projection is present
      // and has explicitly reported that the Session has not selected a model.
      return observed ? observed.next ?? defaultSelection : null;
    }

    function syncDirectory() {
      const source = directory.store.getSnapshot();
      // Pending selections and selection failures belong to the main chat only.
      // When load itself fails, load() below handles the catalog error.
      patch({
        groups: source.groups,
        failures: source.failures ?? EMPTY,
        current: source.current ?? null,
        status: source.status === "idle" ? "idle" : source.status === "loading" && source.groups.length === 0 ? "loading" : "ready",
        error: null,
      });
    }

    function bindInputs(useChat = true) {
      unsubscribeInputs();
      directory = undefined;
      projection = undefined;
      if (useChat) {
        try { directory = ctx.get("modelDirectories")?.directoryFor(sessionId); } catch { /* no chat binding */ }
      }
      if (directory?.store) {
        unsubscribeInputs = directory.store.subscribe(syncDirectory);
        syncDirectory();
      } else {
        directory = undefined;
        projection = ctx.get("sessions")?.binding(sessionId)?.session?.projections?.faceOf("modelSelection");
        const read = () => patch({ current: projectionSelection() });
        unsubscribeInputs = projection?.subscribe(read) ?? (() => {});
        read();
      }
    }

    async function fetchCatalog(token) {
      if (directory) {
        try {
          await directory.load();
          if (running && generation === token) syncDirectory();
          return;
        } catch (error) {
          if (!running || generation !== token) return;
          if (typeof ctx.get("remote.session")?.modelCatalog !== "function") throw error;
          bindInputs(false);
        }
      }
      const remote = ctx.get("remote.session");
      if (typeof remote?.modelCatalog !== "function") throw new Error("The Host model catalogue is unavailable");
      const value = responseValue(await remote.modelCatalog());
      if (!running || generation !== token) return;
      if (!Array.isArray(value?.groups)) throw new Error("Invalid model catalogue");
      defaultSelection = value.default ?? null;
      patch({ groups: value.groups, failures: value.failures ?? EMPTY, current: projectionSelection(), status: "ready", error: null });
    }

    function load(force = false) {
      if (!running) return Promise.resolve();
      if (request) return request;
      if (!force && !directory && state.getSnapshot().status === "ready") return Promise.resolve();
      const token = ++generation;
      if (!directory || state.getSnapshot().status !== "ready") patch({ status: "loading", error: null });
      request = Promise.resolve().then(() => {
        if (running && generation === token) return fetchCatalog(token);
      }).catch(error => {
        if (running && generation === token) patch({ status: "error", error: error?.message ?? String(error) });
      }).finally(() => {
        if (generation === token) request = undefined;
      });
      return request;
    }

    function rebind(reset = false) {
      ++generation;
      request = undefined;
      if (reset) {
        defaultSelection = null;
        state.publish(EMPTY_CATALOG);
      }
      bindInputs();
      void load(true);
    }

    return {
      getSnapshot: state.getSnapshot,
      subscribe: state.subscribe,
      load,
      start() {
        running = true;
        bindInputs();
        const stops = [
          ctx.on?.("connection/reset", () => rebind(true)),
          ctx.on?.("internal/service", (key) => {
            if (key === "modelDirectories" || key === "remote.session" || key === "sessions") rebind();
          }),
        ];
        const remote = ctx.get("remote");
        for (const event of ["llm/adapters-updated", "llm/models-updated", "settings/document-updated", "credentials/record-updated", "credentials/reference-updated"]) {
          stops.push(remote?.$on?.(event, () => { if (!directory) void load(true); }));
        }
        return () => {
          running = false;
          generation++;
          request = undefined;
          unsubscribeInputs();
          for (const stop of stops) stop?.();
        };
      },
    };
  }

  function preferenceFields(value) {
    if (!value || (value.selection !== null && !selectionOf(value.selection))) {
      throw new Error("Invalid subagent preference response");
    }
    return {
      loaded: true, supported: value.supported !== false,
      selection: selectionOf(value.selection), fallback: selectionOf(value.fallback),
      rootSessionId: typeof value.rootSessionId === "string" ? value.rootSessionId : undefined,
    };
  }

  function createPreferenceStore(connection) {
    const sessions = new Map();
    const writes = new Map();
    let writeRevision = 0;
    const rpc = (operation, payload) => connection.rpc.call("/api", `spig-subagent.${operation}`, payload);

    function publishForRoot(root, fields, invalidateRead = false) {
      for (const entry of sessions.values()) {
        if (entry.view.getSnapshot().supported && entry.root() === root) {
          if (invalidateRead) entry.invalidateRead();
          entry.patch(fields);
        }
      }
    }

    async function flush(root, queue, finish) {
      while (queue.queued.size) {
        const item = queue.queued.values().next().value;
        queue.queued.delete(item.role);
        let saved;
        let err;
        try {
          saved = preferenceFields(responseValue(await rpc("set", { sessionId: item.sessionId, selection: item.selection, ...(item.role === "fallback" ? { role: item.role } : {}) })));
        } catch (error) {
          err = error;
        }
        const unsupported = saved?.supported === false || err?.code === "spig-subagent/session-unsupported";
        const rebound = saved?.supported && saved.rootSessionId && saved.rootSessionId !== root;
        for (const [role, next] of queue.queued) if ((unsupported || rebound) && next.sessionId === item.sessionId) {
          next.resolve(false);
          queue.queued.delete(role);
        }
        if (rebound) {
          // The child now belongs to another root. Its stale queue must not
          // publish this owner's preferences into the former root's views.
          item.patch({ ...saved, saving: false, pending: null });
          for (const entry of sessions.values()) {
            if (entry.root() === saved.rootSessionId) void entry.view.reload();
          }
        } else if (saved?.supported) publishForRoot(root, { selection: saved.selection, fallback: saved.fallback });
        const drained = queue.queued.size === 0;
        if (drained) {
          // Release before publishing or resolving: either can start the next drain.
          queue.drain = undefined;
          publishForRoot(root, { saving: false, pending: null });
          if (err && !unsupported) item.patch({ error: err?.message ?? String(err), errorAction: "set" });
          finish();
        }
        if (unsupported) item.patch({ supported: false, saving: false, pending: null });
        item.resolve(saved?.supported === true);
        if (drained) return;
      }
    }

    function forSession(sessionId) {
      if (sessions.has(sessionId)) return sessions.get(sessionId).view;
      const state = observable({ loaded: false, supported: false, loading: false, saving: false,
        selection: null, fallback: null, pending: null, error: null, errorAction: null,
      });
      const root = () => state.getSnapshot().rootSessionId ?? sessionId;
      let readRevision = 0;
      function patch(fields) { state.publish({ ...state.getSnapshot(), ...fields }); }

      async function reload() {
        const pending = writes.get(root())?.drain;
        if (pending) { await pending; return reload(); }
        const read = ++readRevision;
        const beforeWrites = writeRevision;
        patch({ loading: true, error: null, errorAction: null });
        try {
          const value = preferenceFields(responseValue(await rpc("get", { sessionId })));
          if (read !== readRevision) return;
          const actualRoot = value.rootSessionId ?? sessionId;
          const queue = value.supported ? writes.get(actualRoot) : undefined;
          if (queue?.drain || (queue?.revision ?? 0) > beforeWrites) {
            // This Session had not identified its root when the write was queued.
            patch({ rootSessionId: actualRoot });
            return reload();
          }
          patch({ ...value, loading: false });
        } catch (error) {
          if (read === readRevision) patch({ loading: false, error: error?.message ?? String(error), errorAction: "get" });
        }
      }

      function set(value, role = "primary") {
        const selection = selectionOf(value);
        if ((selection === null && value !== null) || !state.getSnapshot().supported) return Promise.resolve(false);
        const id = root();
        let queue = writes.get(id);
        if (!queue) writes.set(id, queue = { queued: new Map() });
        queue.revision = ++writeRevision;
        queue.queued.get(role)?.resolve(false);
        const result = new Promise(resolve => { queue.queued.set(role, { role, selection, resolve, sessionId, patch }); });
        let finish;
        if (!queue.drain) queue.drain = new Promise(resolve => { finish = resolve; });
        publishForRoot(id, { loading: false, saving: true, pendingRole: role, pending: selection, error: null, errorAction: null }, true);
        if (finish) void flush(id, queue, finish);
        return result;
      }

      const view = { getSnapshot: state.getSnapshot, subscribe: state.subscribe, reload, set };
      sessions.set(sessionId, { view, root, patch, invalidateRead: () => { readRevision++; } });
      return view;
    }
    return { forSession };
  }

  function findModel(catalog, selection) {
    if (!selection) return undefined;
    const group = catalog.groups.find(group => group.id === selection.provider);
    const model = group?.models.find(model => model.id === selection.model);
    return model && { group, model };
  }

  function unavailableSelection(catalog, selection) {
    if (!selection || catalog.status !== "ready") return null;
    const entry = findModel(catalog, selection);
    if (!entry) return "model";
    if (selection.reasoningEffort !== undefined && !entry.model.reasoning?.efforts.some(level => level.id === selection.reasoningEffort)) return "effort";
    return null;
  }

  function sliderState(catalog, preference) {
    const pending = preference.saving ? preference.pending : null;
    return {
      groups: catalog.groups,
      failures: catalog.failures,
      current: (preference.saving ? pending : preference.selection) ?? catalog.current,
      pending,
      status: preference.saving ? "selecting" : catalog.status,
      error: catalog.error ?? null,
    };
  }

  function sliderDirectory(catalog, preference, explicitOnly = false, role = "primary") {
    let latestCatalog, latestPreference, snapshot;
    return {
      subscribe(listener) {
        const unbindCatalog = catalog.subscribe(listener);
        const unbindPreference = preference.subscribe(listener);
        return () => { unbindCatalog(); unbindPreference(); };
      },
      getSnapshot() {
        const nextCatalog = catalog.getSnapshot();
        const nextPreference = preference.getSnapshot();
        if (nextCatalog !== latestCatalog || nextPreference !== latestPreference) {
          latestCatalog = nextCatalog;
          latestPreference = nextPreference;
          const selection = role === "primary" ? nextPreference.selection : nextPreference.fallback;
          const saving = nextPreference.saving && (nextPreference.pendingRole ?? "primary") === role;
          snapshot = sliderState(nextCatalog, { ...nextPreference, selection, saving });
          if (explicitOnly || role === "fallback") snapshot.current = saving ? nextPreference.pending : selection;
        }
        return snapshot;
      },
    };
  }

  const namespace = "spig-toolkit.subagent-selection";
  const dictionaries = {
    en: {
      primaryLabel: "Primary model", fallbackLabel: "Fallback model (optional)", noFallback: "No fallback selected", clearFallback: "Clear fallback",
      fallbackHint: "If the route is unavailable when creating a subagent, the fallback is tried, then the session model. Errors during the response follow DSH policy.",
      title: "Subagent model and reasoning",
      scope: "Applies only to new subagents of this session. It does not change the chat model or subagents already created.",
      rootScope: "This preference belongs to the root session of this subagent.",
      noSession: "Open a chat session to choose its subagent model.",
      sessionSourceUnavailable: "The current session could not be determined in this client.",
      unsupported: "This session does not support custom subagent selection.",
      loadingPreference: "Loading the preference for this session…",
      loadingCatalog: "Loading the chat's model catalog…",
      saving: "Saving selection…",
      inherit: "Inheriting from chat",
      saved: "Saved selection: {route}",
      pickerHint: "Choose a model and reasoning level to save them for this session.",
      clear: "Inherit from chat",
      refresh: "Reload",
      empty: "No models are currently available.",
      missingModel: "The saved model is not currently available. Choose another model or inherit from chat.",
      missingEffort: "The saved reasoning level is not available for this model. Choose another level or inherit from chat.",
      providersUnavailable: "Some providers could not be loaded: {providers}.",
      catalogError: "Could not load the model catalog: {error}",
      getError: "Could not load the preference: {error}",
      setError: "Could not save the selection: {error}",
    },
    pt: {
      primaryLabel: "Modelo principal", fallbackLabel: "Modelo reserva (opcional)", noFallback: "Nenhuma reserva selecionada", clearFallback: "Limpar reserva",
      fallbackHint: "Se a rota não estiver disponível ao criar o subagente, tenta a reserva e depois o modelo da sessão. Erros durante a resposta seguem a política do DSH.",
      title: "Modelo e raciocínio dos subagentes",
      scope: "Aplica-se só a novos subagentes desta sessão. Não altera o modelo do chat nem subagentes já criados.",
      rootScope: "Esta preferência pertence à sessão raiz deste subagente.",
      noSession: "Abra uma sessão de chat para escolher o modelo dos subagentes.",
      sessionSourceUnavailable: "Não foi possível identificar a sessão atual neste cliente.",
      unsupported: "Esta sessão não aceita uma seleção personalizada para subagentes.",
      loadingPreference: "Carregando a preferência desta sessão…",
      loadingCatalog: "Carregando o catálogo de modelos do chat…",
      saving: "Salvando seleção…",
      inherit: "Herdando do chat",
      saved: "Seleção salva: {route}",
      pickerHint: "Escolha um modelo e um nível de raciocínio para salvá-los nesta sessão.",
      clear: "Herdar do chat",
      refresh: "Recarregar",
      empty: "Nenhum modelo disponível no momento.",
      missingModel: "O modelo salvo não está disponível no momento. Escolha outro modelo ou herde do chat.",
      missingEffort: "O nível de raciocínio salvo não está disponível para este modelo. Escolha outro nível ou herde do chat.",
      providersUnavailable: "Não foi possível carregar alguns provedores: {providers}.",
      catalogError: "Não foi possível carregar o catálogo de modelos: {error}",
      getError: "Não foi possível carregar a preferência: {error}",
      setError: "Não foi possível salvar a seleção: {error}",
    },
  };
  dictionaries["pt-BR"] = dictionaries.pt;

  function mountLocales(ctx) {
    ctx.effect(() => ctx.locale.register(namespace, dictionaries), "spig-dsh-toolkit: subagent selection locale");

  }

  const cardStyle = {
    padding: "14px 16px", borderRadius: "10px", border: "1px solid var(--dsw-alias-border-l2)",
    background: "var(--dsw-alias-bg-layer-1)", display: "flex", flexDirection: "column", gap: "12px", minWidth: 0,
  };
  const captionStyle = { margin: "2px 0 0", fontSize: "12px", color: "var(--dsw-alias-label-secondary)" };
  const errorStyle = { margin: "2px 0 0", fontSize: "12px", color: "var(--dsw-alias-state-error-primary)" };
  const buttonStyle = (disabled = false) => ({
    padding: "6px 12px", borderRadius: "8px", border: "1px solid var(--dsw-alias-border-l2)",
    background: "transparent", color: "inherit", fontSize: "12px",
    cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1,
  });
  const flexRow = { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" };
  const modelStores = new WeakMap();

  function preferencesFor(connection) {
    if (!modelStores.has(connection)) modelStores.set(connection, createPreferenceStore(connection));
    return modelStores.get(connection);
  }

  function ActiveSession({ ctx, connection, sessionId, translate, t, useThinking }) {
    const { createElement: h, Fragment, useMemo, useEffect, useSyncExternalStore } = require("react");
    const preference = preferencesFor(connection).forSession(sessionId);
    const pref = useSyncExternalStore(preference.subscribe, preference.getSnapshot);
    const catalogSessionId = pref.rootSessionId ?? sessionId;
    const catalog = useMemo(() => createCatalogSource(ctx, catalogSessionId), [ctx, catalogSessionId]);
    const models = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot);


    useEffect(() => {
      void preference.reload();
      return ctx.on?.("connection/reset", () => { void preference.reload(); });
    }, [ctx, preference]);
    useEffect(() => {
      const stop = catalog.start();
      void catalog.load();
      return stop;
    }, [catalog]);

    const refresh = () => {
      void preference.reload();
      void catalog.load(true);
    };
    const retryDisabled = pref.loading || pref.saving;
    const clearDisabled = pref.errorAction === "get" || pref.saving;
    const retry = h("button", { type: "button", style: buttonStyle(retryDisabled), disabled: retryDisabled, onClick: refresh }, t("refresh"));
    const issue = pref.error && h("p", { style: errorStyle, role: "alert" }, t(pref.errorAction === "set" ? "setError" : "getError", { error: pref.error }));
    const note = (key, params, { alert = false, error = false } = {}) =>
      h("p", { style: error || alert ? errorStyle : captionStyle, role: alert ? "alert" : undefined }, t(key, params));

    return h(Fragment, null,
      pref.rootSessionId && pref.rootSessionId !== sessionId ? note("rootScope") : null,
      h("div", { style: flexRow },
        h("div", { style: { minWidth: 0, overflowWrap: "anywhere" } },
          !pref.loaded || !pref.supported ? h("div", { role: "status" }, t(pref.loaded ? "unsupported" : "loadingPreference")) : null,
          issue,
        ),
        retry,
      ),
      pref.loaded && pref.supported && h(Fragment, null,
        models.status === "loading" || models.status === "idle" ? note("loadingCatalog") : null,
        models.error ? note("catalogError", { error: models.error }, { alert: true }) : null,
        models.status === "ready" && models.groups.length === 0 ? note("empty") : null,
        models.failures.length > 0 ? note("providersUnavailable", { providers: models.failures.map(provider => provider.name).join(", ") }) : null,
        ...["primary", "fallback"].map(role => h(RolePicker, { key: role, ctx, preference, catalog, pref, models, translate, t, role, useThinking, clearDisabled })),
      ),
    );
  }

  function RolePicker({ ctx, preference, catalog, pref, models, translate, t, role, useThinking, clearDisabled }) {
    const { createElement: h, useMemo } = require("react");
    const directory = useMemo(() => sliderDirectory(catalog, preference, !useThinking, role), [catalog, preference, useThinking, role]);
    const saved = role === "primary" ? pref.selection : pref.fallback;
    const savedEntry = findModel(models, saved);
    const savedEffort = savedEntry?.model.reasoning?.efforts.find(level => level.id === saved?.reasoningEffort)?.name
      ?? saved?.reasoningEffort;
    const savedProvider = saved?.provider === "deepseek-account" ? translate("providerAccount") : savedEntry?.group.name ?? saved?.provider;
    const savedLabel = saved ? `${savedProvider}: ${savedEntry?.model.name ?? saved.model}${savedEffort ? ` · ${savedEffort}` : ""}` : "";
    const missing = unavailableSelection(models, saved);
    const set = selection => preference.set(selection, role);
    return h("fieldset", { style: { minWidth: 0, margin: 0 } },
      h("legend", null, t(role === "primary" ? "primaryLabel" : "fallbackLabel")),
      h("div", { role: "status" }, pref.saving && pref.pendingRole === role ? t("saving") : saved ? t("saved", { route: savedLabel }) : t(role === "primary" ? "inherit" : "noFallback")),
      missing && h("p", { style: errorStyle }, t(missing === "model" ? "missingModel" : "missingEffort")),
      h(SettingsPicker, { ctx, useThinking, directory, load: () => catalog.load(true), set, translate,
        locked: pref.errorAction === "get" || models.groups.length === 0 }),
      h("p", { style: captionStyle }, t(role === "primary" ? "pickerHint" : "fallbackHint")),
      saved && h("button", { type: "button", disabled: clearDisabled, style: buttonStyle(clearDisabled), onClick: () => set(null) }, t(role === "primary" ? "clear" : "clearFallback")),
    );
  }
  function SessionScope({ ctx, connection, useSessions, translate, t, useThinking }) {
    const { createElement: h } = require("react");
    const sessionId = useSessions(mainSessionId);
    return sessionId ? h(ActiveSession, { key: sessionId, ctx, connection, sessionId, translate, t, useThinking })
      : h("p", { style: captionStyle }, t("noSession"));
  }

  const emptyLocale = () => undefined;
  function LocalizedSection({ ctx, connection, useSessions, translate, useThinking }) {
    const { createElement: h, useSyncExternalStore } = require("react");
    const locale = ctx.get("locale");
    useSyncExternalStore(listener => locale?.subscribe(listener) ?? (() => {}), () => locale?.getSnapshot(), emptyLocale);
    const t = locale?.bind(namespace) ?? (key => dictionaries.en[key] ?? key);
    const sliderText = translate ?? locale?.bind("settings.thinkingEffort") ?? (key => key);
    return h("section", { "aria-label": t("title"), "data-spig-subagent-card": "", style: cardStyle },
      !useThinking && modelPickerCss ? h("style", null, modelPickerCss) : null,
      h("div", null,
        h("strong", { style: { fontSize: "14px" } }, t("title")),
        h("p", { style: captionStyle }, t("scope")),
      ),
      typeof useSessions === "function" && connection
        ? h(SessionScope, { ctx, connection, useSessions, translate: sliderText, t, useThinking })
        : h("p", { style: captionStyle }, t("sessionSourceUnavailable")),
    );
  }

  const defaultThinkingPicker = () => true;
  function Section({ useThinkingPicker = defaultThinkingPicker, ...props }) {
    const prefersThinking = useThinkingPicker();
    const useThinking = typeof Slider === "function" && (prefersThinking || !ModelSelect);
    return useThinking || ModelSelect ? require("react").createElement(LocalizedSection, { ...props, useThinking }) : null;
  }

  function apply(ctx) {
    mountLocales(ctx);
    const t = ctx.locale.bind(namespace);
    ctx.slots.inject("settings.section", () => ctx.slots.register({
      name: "settings.section", id: "spig-subagent-selection", order: 86,
      label: () => t("title"), inject: () => ({ ctx, connection: ctx.get("connection") }),
    }, Section));
  }

  return { inject: ["slots", "connection", "locale"], apply, Section, mountLocales, mainSessionId, createCatalogSource, createPreferenceStore, sliderState, unavailableSelection, nativePickerSelection };
}
