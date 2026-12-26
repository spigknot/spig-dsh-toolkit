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
      if (useChat && sessionId) {
        try { directory = ctx.get("modelDirectories")?.directoryFor(sessionId); } catch { /* no chat binding */ }
      }
      if (directory?.store) {
        unsubscribeInputs = directory.store.subscribe(syncDirectory);
        syncDirectory();
      } else {
        directory = undefined;
        projection = sessionId ? ctx.get("sessions")?.binding(sessionId)?.session?.projections?.faceOf("modelSelection") : undefined;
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
      global: selectionOf(value.global), globalFallback: selectionOf(value.globalFallback),
      rootSessionId: typeof value.rootSessionId === "string" ? value.rootSessionId : undefined,
    };
  }

  const GLOBAL_KEY = Symbol("spig-subagent-global");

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

    function publishGlobal(fields, invalidateRead = false) {
      for (const entry of sessions.values()) {
        if (invalidateRead) entry.invalidateRead();
        entry.patch(fields);
      }
    }

    async function flush(root, queue, finish) {
      while (queue.queued.size) {
        const item = queue.queued.values().next().value;
        queue.queued.delete(item.role);
        let saved;
        let err;
        try {
          saved = preferenceFields(responseValue(await rpc("set", { sessionId: item.sessionId, expectedRootSessionId: root, selection: item.selection, ...(item.role === "fallback" ? { role: item.role } : {}) })));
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

    async function flushGlobal(queue, finish) {
      while (queue.queued.size) {
        const item = queue.queued.values().next().value;
        queue.queued.delete(item.role);
        let saved;
        let err;
        try {
          saved = preferenceFields(responseValue(await rpc("set", { scope: "global", selection: item.selection, ...(item.role === "fallback" ? { role: item.role } : {}) })));
        } catch (error) {
          err = error;
        }
        if (saved) publishGlobal({ global: saved.global, globalFallback: saved.globalFallback });
        const drained = queue.queued.size === 0;
        if (drained) {
          queue.drain = undefined;
          publishGlobal({ savingGlobal: false, pendingGlobal: null, pendingGlobalRole: null });
          if (err) item.patch({ error: err?.message ?? String(err), errorAction: "set" });
          finish();
        }
        item.resolve(Boolean(saved));
        if (drained) return;
      }
    }

    function forSession(sessionId) {
      const key = sessionId ?? GLOBAL_KEY;
      if (sessions.has(key)) return sessions.get(key).view;
      const state = observable({ loaded: false, supported: false, loading: false, saving: false, savingGlobal: false,
        selection: null, fallback: null, global: null, globalFallback: null,
        pending: null, pendingRole: null, pendingGlobal: null, pendingGlobalRole: null,
        error: null, errorAction: null,
      });
      const root = () => sessionId === undefined ? GLOBAL_KEY : (state.getSnapshot().rootSessionId ?? sessionId);
      let readRevision = 0;
      function patch(fields) { state.publish({ ...state.getSnapshot(), ...fields }); }

      async function reload() {
        const pendingSession = sessionId !== undefined ? writes.get(root())?.drain : undefined;
        const pendingGlobal = writes.get(GLOBAL_KEY)?.drain;
        if (pendingSession || pendingGlobal) { await Promise.all([pendingSession, pendingGlobal]); return reload(); }
        const read = ++readRevision;
        const beforeWrites = writeRevision;
        patch({ loading: true, error: null, errorAction: null });
        try {
          const value = preferenceFields(responseValue(await rpc("get", sessionId === undefined ? { scope: "global" } : { sessionId })));
          if (read !== readRevision) return;
          const globalQueue = writes.get(GLOBAL_KEY);
          if (globalQueue?.drain || (globalQueue?.revision ?? 0) > beforeWrites) return reload();
          if (sessionId !== undefined) {
            const actualRoot = value.rootSessionId ?? sessionId;
            const queue = value.supported ? writes.get(actualRoot) : undefined;
            if (queue?.drain || (queue?.revision ?? 0) > beforeWrites) {
              // This Session had not identified its root when the write was queued.
              patch({ rootSessionId: actualRoot });
              return reload();
            }
          }
          patch({ ...value, loading: false });
        } catch (error) {
          if (read === readRevision) patch({ loading: false, error: error?.message ?? String(error), errorAction: "get" });
        }
      }

      function set(value, role = "primary", scope = "session") {
        const selection = selectionOf(value);
        if (selection === null && value !== null) return Promise.resolve(false);
        if (scope === "global") {
          let queue = writes.get(GLOBAL_KEY);
          if (!queue) writes.set(GLOBAL_KEY, queue = { queued: new Map() });
          queue.revision = ++writeRevision;
          queue.queued.get(role)?.resolve(false);
          const result = new Promise(resolve => { queue.queued.set(role, { role, selection, resolve, patch }); });
          let finish;
          if (!queue.drain) queue.drain = new Promise(resolve => { finish = resolve; });
          publishGlobal({ loading: false, savingGlobal: true, pendingGlobalRole: role, pendingGlobal: selection, error: null, errorAction: null }, true);
          if (finish) void flushGlobal(queue, finish);
          return result;
        }
        if (sessionId === undefined || !state.getSnapshot().supported) return Promise.resolve(false);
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
      sessions.set(key, { view, root, patch, invalidateRead: () => { readRevision++; } });
      return view;
    }
    function resetViews() {
      for (const entry of sessions.values()) entry.invalidateRead();
      sessions.clear();
      // Keep only the barriers still needed by a remount during Save.
      for (const [key, queue] of writes) if (!queue.drain) writes.delete(key);
    }
    return { forSession, forGlobal: () => forSession(undefined), resetViews };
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

  /** Unsaved picker edits per scope; a role key present means "edited" (null = clear). */
  function createDraftStore() {
    const state = observable({ session: {}, global: {} });
    const write = (scope, update, root) => {
      const current = state.getSnapshot();
      const next = { ...current, [scope]: update({ ...current[scope] }) };
      if (scope === 'session') next.root = Object.keys(next.session).length ? current.root ?? root : undefined;
      state.publish(next);
    };
    return {
      getSnapshot: state.getSnapshot,
      subscribe: state.subscribe,
      edit(scope, role, value, root) { write(scope, draft => ({ ...draft, [role]: value }), root); },
      drop(scope, role) { write(scope, draft => { delete draft[role]; return draft; }); },
      reset(scope) { write(scope, () => ({})); },
    };
  }

  function sameSelection(a, b) {
    if (!a || !b) return a === b || (!a && !b);
    return a.provider === b.provider && a.model === b.model && (a.reasoningEffort ?? undefined) === (b.reasoningEffort ?? undefined);
  }

  function inheritedRoute(preference, role) {
    if (role === "primary") return preference.global;
    return !preference.selection && preference.global ? preference.globalFallback : null;
  }

  function sliderDirectory(catalog, preference, explicitOnly = false, role = "primary", scope = "session", drafts) {
    let latestCatalog, latestPreference, latestDrafts, snapshot;
    return {
      subscribe(listener) {
        const unbindCatalog = catalog.subscribe(listener);
        const unbindPreference = preference.subscribe(listener);
        const unbindDrafts = drafts?.subscribe(listener) ?? (() => {});
        return () => { unbindCatalog(); unbindPreference(); unbindDrafts(); };
      },
      getSnapshot() {
        const nextCatalog = catalog.getSnapshot();
        const nextPreference = preference.getSnapshot();
        const nextDrafts = drafts?.getSnapshot();
        if (nextCatalog !== latestCatalog || nextPreference !== latestPreference || nextDrafts !== latestDrafts) {
          latestCatalog = nextCatalog;
          latestPreference = nextPreference;
          latestDrafts = nextDrafts;
          const isGlobal = scope === "global";
          const draft = nextDrafts?.[scope];
          const edited = draft !== undefined && Object.hasOwn(draft, role);
          const selection = edited ? draft[role] : isGlobal
            ? (role === "primary" ? nextPreference.global : nextPreference.globalFallback)
            : (role === "primary" ? nextPreference.selection : nextPreference.fallback);
          const saving = !edited && (isGlobal
            ? nextPreference.savingGlobal && (nextPreference.pendingGlobalRole ?? "primary") === role
            : nextPreference.saving && (nextPreference.pendingRole ?? "primary") === role);
          const pending = isGlobal ? nextPreference.pendingGlobal : nextPreference.pending;
          const inherited = isGlobal ? null : inheritedRoute(nextPreference, role);
          const effectiveCatalog = role === "primary" && inherited ? { ...nextCatalog, current: inherited } : nextCatalog;
          snapshot = sliderState(effectiveCatalog, { ...nextPreference, selection, saving, pending });
          if (role === "fallback") snapshot.current = saving ? pending : edited ? selection : selection ?? inherited;
          else if (explicitOnly) snapshot.current = saving ? pending : selection;
        }
        return snapshot;
      },
    };
  }

  function formatRouteLabel(models, selection, translate) {
    if (!selection) return "";
    const entry = findModel(models, selection);
    const effort = entry?.model.reasoning?.efforts.find(level => level.id === selection.reasoningEffort)?.name
      ?? selection.reasoningEffort;
    const provider = selection.provider === "deepseek-account" ? translate("providerAccount") : entry?.group.name ?? selection.provider;
    return `${provider}: ${entry?.model.name ?? selection.model}${effort ? ` · ${effort}` : ""}`;
  }

  const namespace = "spig-toolkit.subagent-selection";
  const dictionaries = {
    en: {
      primaryLabel: "Primary model", fallbackLabel: "Fallback model (optional)", noFallback: "No fallback selected", clearFallback: "Clear fallback",
      fallbackHint: "If the route is unavailable when creating a subagent, tries session fallback, profile default, profile fallback, then the session model. Errors during the response follow DSH policy.",
      fallbackHintGlobal: "If the profile default is unavailable when creating a subagent, tries this fallback, then the session model. Errors during the response follow DSH policy.",
      title: "Subagent model and reasoning",
      scope: "Save sets the preference for new subagents. Apply to all also updates existing subagents, including archived ones.",
      tabSession: "This session",
      tabGlobal: "Global",
      globalScope: "Applies to new subagents in any session without its own override.",
      rootScope: "This preference belongs to the root session of this subagent.",
      noSession: "Open a chat session to set a session-specific override, or configure the profile default.",
      sessionSourceUnavailable: "The current session could not be determined in this client.",
      unsupported: "This session does not support custom subagent selection.",
      loadingPreference: "Loading subagent preferences…",
      loadingCatalog: "Loading the model catalog…",
      saving: "Saving selection…",
      inherit: "Inheriting from chat",
      usingGlobal: "Using profile default: {route}",
      saved: "Saved selection: {route}",
      savedGlobal: "Profile default: {route}",
      pickerHint: "Choose a model and reasoning level to override this session.",
      pickerHintGlobal: "Choose a model and reasoning level as the default for all sessions.",
      clear: "Inherit from chat",
      clearToGlobal: "Use profile default",
      clearGlobal: "Clear profile default",
      refresh: "Reload",
      empty: "No models are currently available.",
      missingModel: "The saved model is not currently available. Choose another model or clear this selection.",
      missingEffort: "The saved reasoning level is not available for this model. Choose another level or clear this selection.",
      providersUnavailable: "Some providers could not be loaded: {providers}.",
      catalogError: "Could not load the model catalog: {error}",
      getError: "Could not load the preference: {error}",
      setError: "Could not save the selection: {error}",
      save: "Save",
      discard: "Discard changes",
      unsaved: "Unsaved: {route}",
      unsavedClear: "Unsaved: clear this selection",
      unsavedNote: "You have unsaved changes.",
      draftRootChanged: "The root session changed. This draft belongs to the previous session. Discard changes to edit the new session.",
      applyAll: "Apply to all", confirm: "Confirm?", yes: "Yes", cancel: "Cancel",
      applying: "Applying…", applied: "Updated: {changed} · skipped: {skipped} · failed: {failed}",
      switchError: "Could not switch the subagent model: {error}",
    },
    pt: {
      primaryLabel: "Modelo principal", fallbackLabel: "Modelo reserva (opcional)", noFallback: "Nenhuma reserva selecionada", clearFallback: "Limpar reserva",
      fallbackHint: "Se a rota não estiver disponível ao criar o subagente, tenta a reserva da sessão, o padrão do perfil, a reserva do perfil e depois o modelo da sessão. Erros durante a resposta seguem a política do DSH.",
      fallbackHintGlobal: "Se o padrão do perfil não estiver disponível ao criar o subagente, tenta esta reserva e depois o modelo da sessão. Erros durante a resposta seguem a política do DSH.",
      title: "Modelo e raciocínio dos subagentes",
      scope: "Salvar define a preferência para novos subagentes. Aplicar a todos também atualiza os existentes, inclusive os arquivados.",
      tabSession: "Esta sessão",
      tabGlobal: "Global",
      globalScope: "Aplica-se a novos subagentes em qualquer sessão sem escolha própria.",
      rootScope: "Esta preferência pertence à sessão raiz deste subagente.",
      noSession: "Abra uma sessão de chat para definir uma exceção por sessão, ou configure o padrão do perfil.",
      sessionSourceUnavailable: "Não foi possível identificar a sessão atual neste cliente.",
      unsupported: "Esta sessão não aceita uma seleção personalizada para subagentes.",
      loadingPreference: "Carregando preferências de subagentes…",
      loadingCatalog: "Carregando o catálogo de modelos…",
      saving: "Salvando seleção…",
      inherit: "Herdando do chat",
      usingGlobal: "Usando padrão do perfil: {route}",
      saved: "Seleção salva: {route}",
      savedGlobal: "Padrão do perfil: {route}",
      pickerHint: "Escolha um modelo e um nível de raciocínio para esta sessão.",
      pickerHintGlobal: "Escolha um modelo e um nível de raciocínio como padrão para todas as sessões.",
      clear: "Herdar do chat",
      clearToGlobal: "Usar padrão do perfil",
      clearGlobal: "Limpar padrão do perfil",
      refresh: "Recarregar",
      empty: "Nenhum modelo disponível no momento.",
      missingModel: "O modelo salvo não está disponível no momento. Escolha outro modelo ou limpe esta seleção.",
      missingEffort: "O nível de raciocínio salvo não está disponível para este modelo. Escolha outro nível ou limpe esta seleção.",
      providersUnavailable: "Não foi possível carregar alguns provedores: {providers}.",
      catalogError: "Não foi possível carregar o catálogo de modelos: {error}",
      getError: "Não foi possível carregar a preferência: {error}",
      setError: "Não foi possível salvar a seleção: {error}",
      save: "Salvar",
      discard: "Descartar alterações",
      unsaved: "Não salvo: {route}",
      unsavedClear: "Não salvo: limpar esta seleção",
      unsavedNote: "Há alterações não salvas.",
      draftRootChanged: "A sessão raiz mudou. O rascunho pertence à sessão anterior. Descarte as alterações para editar a nova sessão.",
      applyAll: "Aplicar a todos", confirm: "Confirmar?", yes: "Sim", cancel: "Cancelar",
      applying: "Aplicando…", applied: "Atualizados: {changed} · ignorados: {skipped} · falhas: {failed}",
      switchError: "Não foi possível trocar o modelo do subagente: {error}",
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

  const tabStyle = (active) => ({
    padding: "5px 10px", borderRadius: "7px", fontSize: "12px", cursor: "pointer",
    border: active ? "1px solid var(--dsw-alias-state-business-primary, currentColor)" : "1px solid var(--dsw-alias-border-l2)",
    background: active ? "var(--dsw-alias-interactive-bg-hover, transparent)" : "transparent",
    color: "inherit", fontWeight: active ? 600 : 400,
  });

  function ActiveSession({ ctx, connection, sessionId, translate, t, useThinking }) {
    const { createElement: h, Fragment, useMemo, useEffect, useState, useSyncExternalStore } = require("react");
    const defaultScope = sessionId ? "session" : "global";
    const [view, setView] = typeof useState === 'function' ? useState({ scope: defaultScope }) : [{ scope: defaultScope }, () => {}];
    const { scope, confirming, applying, feedback } = view;
    const setScope = next => { if (!applying) setView({ scope: next }); };
    const setConfirming = confirming => setView({ scope, confirming });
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
    const isGlobal = scope === "global";
    const busy = applying || (isGlobal ? pref.savingGlobal : pref.saving);
    const retryDisabled = pref.loading || pref.saving || pref.savingGlobal;
    const clearDisabled = pref.loading || pref.errorAction === "get" || busy;
    const retry = h("button", { type: "button", style: buttonStyle(retryDisabled), disabled: retryDisabled, onClick: refresh }, t("refresh"));
    const issue = pref.error && h("p", { style: errorStyle, role: "alert" }, t(pref.errorAction === "set" ? "setError" : "getError", { error: pref.error }));
    const note = (key, params, { alert = false, error = false } = {}) =>
      h("p", { style: error || alert ? errorStyle : captionStyle, role: alert ? "alert" : undefined }, t(key, params));
    const canEdit = isGlobal ? pref.loaded : (Boolean(sessionId) && pref.loaded && pref.supported);

    // Picker edits stay local until Save; unmounting (leaving the page) drops them.
    const drafts = useMemo(() => createDraftStore(), [preference]);
    const draftState = useSyncExternalStore(drafts.subscribe, drafts.getSnapshot);
    const draft = draftState[scope];
    const dirty = Object.keys(draft).length > 0;
    const rootChanged = !isGlobal && dirty && draftState.root !== catalogSessionId;
    const matchesRoot = () => isGlobal || (preference.getSnapshot().rootSessionId ?? sessionId) === catalogSessionId;
    const saveDisabled = !dirty || clearDisabled || rootChanged;
    const discard = () => {
      const latest = preference.getSnapshot();
      // A callback captured before Save must not erase the next draft.
      if (busy || (isGlobal ? latest.savingGlobal : latest.saving)) return;
      drafts.reset(scope);
    };
    const save = async () => {
      const latest = preference.getSnapshot();
      if (busy || !matchesRoot() || latest.loading || latest.errorAction === "get" || (isGlobal ? latest.savingGlobal : latest.saving)) return false;
      if (!isGlobal && drafts.getSnapshot().root && drafts.getSnapshot().root !== catalogSessionId) return false;
      // Only persist edits present at the click. Later picker edits belong to the next Save.
      const submitted = drafts.getSnapshot()[scope];
      for (const role of ["primary", "fallback"]) {
        if (!Object.hasOwn(submitted, role)) continue;
        if (!await preference.set(submitted[role], role, scope) || !matchesRoot()) return false;
        if (drafts.getSnapshot()[scope][role] === submitted[role]) drafts.drop(scope, role);
      }
      return true;
    };
    const primary = Object.hasOwn(draft, 'primary') ? draft.primary : isGlobal ? pref.global : pref.selection;
    const to = primary ?? (isGlobal ? null : pref.global ?? models.current);
    const applyDisabled = !to || clearDisabled || rootChanged;
    const applyAll = async () => {
      setConfirming(false);
      if (applyDisabled) return;
      setView({ scope, applying: true });
      try {
        const payload = { scope: isGlobal ? 'allChildren' : 'children', nested: true, archived: true, to,
          ...(!isGlobal && { sessionId: pref.rootSessionId ?? sessionId }) };
        const result = await applySubagentModels(connection, payload, save, responseValue);
        setView({ scope, feedback: result && { scope, result } });
      } catch (error) {
        setView({ scope, feedback: { scope, error: error.message } });
      }
    };
    const primaryButton = (disabled) => ({
      ...buttonStyle(disabled), border: "none", fontWeight: 600,
      background: "var(--dsh-accent, #38bdf8)", color: "#0f172a",
    });

    return h(Fragment, null,
      h("div", { style: flexRow },
        h("div", { role: "tablist", style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
          h("button", { type: "button", role: "tab", "aria-selected": !isGlobal, "data-spig-subagent-scope": "session",
            style: tabStyle(!isGlobal), onClick: () => setScope("session") }, t("tabSession")),
          h("button", { type: "button", role: "tab", "aria-selected": isGlobal, "data-spig-subagent-scope": "global",
            style: tabStyle(isGlobal), onClick: () => setScope("global") }, t("tabGlobal")),
        ),

        retry,
      ),
      !isGlobal && !sessionId ? note("noSession") : null,
      !isGlobal && sessionId && pref.rootSessionId && pref.rootSessionId !== sessionId ? note("rootScope") : null,
      isGlobal ? note("globalScope") : null,
      (!pref.loaded || (!isGlobal && sessionId && !pref.supported))
        ? h("div", { role: "status" }, t(pref.loaded ? "unsupported" : "loadingPreference")) : null,
      issue,
      canEdit && h(Fragment, null,
        models.status === "loading" || models.status === "idle" ? note("loadingCatalog") : null,
        models.error ? note("catalogError", { error: models.error }, { alert: true }) : null,
        models.status === "ready" && models.groups.length === 0 ? note("empty") : null,
        models.failures.length > 0 ? note("providersUnavailable", { providers: models.failures.map(provider => provider.name).join(", ") }) : null,
        ...["primary", "fallback"].map(role => h(RolePicker, { key: `${scope}:${role}`, ctx, preference, catalog, pref, models, translate, t, role, scope, useThinking, clearDisabled: clearDisabled || rootChanged, drafts, draft, catalogSessionId, rootChanged })),
        rootChanged ? note('draftRootChanged', {}, { alert: true }) : dirty ? note("unsavedNote") : null,
        h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
          h("button", { type: "button", "data-spig-subagent-save": scope, disabled: saveDisabled, style: primaryButton(saveDisabled), onClick: () => { void save(); } },
            busy && !applying ? t("saving") : t("save")),
          h("button", { type: "button", "data-spig-subagent-discard": scope, disabled: !dirty || busy, style: buttonStyle(!dirty || busy), onClick: discard },
            t("discard")),
          h('button', { type: 'button', 'data-spig-subagent-apply': scope, disabled: applyDisabled,
            style: { ...buttonStyle(applyDisabled), marginLeft: 'auto' }, onClick: () => setConfirming(true) },
            applying ? t('applying') : t('applyAll')),
        ),
        feedback?.scope === scope && (feedback.error ? note('switchError', feedback, { alert: true })
          : note('applied', feedback.result, { alert: !!feedback.result.failed })),
        confirming && subagentConfirmation(h, t, applyAll, () => setConfirming(false), buttonStyle),
      ),
    );
  }

  function RolePicker({ ctx, preference, catalog, pref, models, translate, t, role, scope = "session", useThinking, clearDisabled, drafts, draft = {}, catalogSessionId, rootChanged }) {
    const { createElement: h, useMemo } = require("react");
    const isGlobal = scope === "global";
    const directory = useMemo(() => sliderDirectory(catalog, preference, !useThinking, role, scope, drafts), [catalog, preference, useThinking, role, scope, drafts]);
    const saved = isGlobal ? (role === "primary" ? pref.global : pref.globalFallback) : (role === "primary" ? pref.selection : pref.fallback);
    const edited = Object.hasOwn(draft, role);
    const shown = edited ? draft[role] : saved;
    const savedLabel = formatRouteLabel(models, saved, translate);
    const missing = unavailableSelection(models, shown);
    // Edits only touch the local draft; returning to the saved value cancels the edit.
    const set = selection => {
      const next = selectionOf(selection);
      if (next === null && selection !== null) return Promise.resolve(false);
      if (!drafts) return preference.set(next, role, scope);
      if (!isSaving && sameSelection(next, saved)) drafts.drop(scope, role);
      else drafts.edit(scope, role, next, catalogSessionId);
      return Promise.resolve(true);
    };
    const isSaving = isGlobal ? (pref.savingGlobal && pref.pendingGlobalRole === role) : (pref.saving && pref.pendingRole === role);
    const effectiveGlobal = !isGlobal && !saved ? inheritedRoute(pref, role) : null;
    const statusText = isSaving ? t("saving")
      : edited ? (shown ? t("unsaved", { route: formatRouteLabel(models, shown, translate) }) : t("unsavedClear"))
      : saved ? t(isGlobal ? "savedGlobal" : "saved", { route: savedLabel })
      : effectiveGlobal ? t("usingGlobal", { route: formatRouteLabel(models, effectiveGlobal, translate) })
      : t(role === "primary" ? "inherit" : "noFallback");
    const hintKey = role === "primary" ? (isGlobal ? "pickerHintGlobal" : "pickerHint") : (isGlobal ? "fallbackHintGlobal" : "fallbackHint");
    const clearKey = role === "primary" ? (isGlobal ? "clearGlobal" : (pref.global ? "clearToGlobal" : "clear")) : "clearFallback";
    return h("fieldset", { style: { minWidth: 0, margin: 0 } },
      h("legend", null, t(role === "primary" ? "primaryLabel" : "fallbackLabel")),
      h("div", { role: "status" }, statusText),
      missing && h("p", { style: errorStyle }, t(missing === "model" ? "missingModel" : "missingEffort")),
      h(SettingsPicker, { ctx, useThinking, directory, load: () => catalog.load(true), set, translate,
        locked: rootChanged || pref.loading || pref.errorAction === "get" || models.groups.length === 0 }),
      h("p", { style: captionStyle }, t(hintKey)),
      shown && h("button", { type: "button", disabled: clearDisabled, style: buttonStyle(clearDisabled), onClick: () => set(null) }, t(clearKey)),
    );
  }
  function SessionScope({ ctx, connection, useSessions, translate, t, useThinking }) {
    const { createElement: h } = require("react");
    const sessionId = useSessions(mainSessionId);
    return h(ActiveSession, { key: sessionId ?? "__global__", ctx, connection, sessionId, translate, t, useThinking });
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

  function apply(ctx, host) {
    mountLocales(ctx);
    const connection = ctx.get('connection');
    ctx.effect(() => () => modelStores.get(connection)?.resetViews(), 'spig-dsh-toolkit: reset subagent views');
    const t = ctx.locale.bind(namespace);
    if (host?.registerSettingsTab) {
      ctx.effect(() => host.registerSettingsTab({
        id: "subagent", order: 30, label: "Subagents",
        inject: () => ({ ctx, connection: ctx.get("connection") }), component: Section,
      }), "spig-dsh-toolkit: subagent settings tab");
    } else {
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section", id: "spig-subagent-selection", order: 86,
        label: () => t("title"), inject: () => ({ ctx, connection: ctx.get("connection") }),
      }, Section));
    }

  }

  return { inject: ["slots", "connection", "locale"], apply, Section, mountLocales, mainSessionId, createCatalogSource, createPreferenceStore, sliderState, unavailableSelection, nativePickerSelection };
}
