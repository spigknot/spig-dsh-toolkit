/**
 * Spig DSH Toolkit — Client orchestrator & Settings UI.
 * Bundled into `lib/client.js` by `scripts/build.mjs` alongside the isolated
 * client factories of each registered component.
 */
function createToolkitClient(require, componentFactories, clientIdentity = null) {
  const React = require("react");
  const h = React.createElement;
  const { useState, useEffect, useCallback } = React;

  const NS = "settings.spigToolkit";

  const LOCALES = {
    en: {
      nav: "Spig Toolkit",
      title: "Spig DSH Toolkit",
      subtitle: "Enable or disable individual toolkit components independently. Disabling a component unmounts its hooks and UI while preserving all saved settings.",
      generalConfigsTitle: "General settings",
      generalConfigsDescription: "Configure the sidebar settings button and general utilities.",
      compactionSelectorTitle: "Compaction selector",
      compactionSelectorDescription: "Choose the model that summarizes history when a conversation is compacted, with an optional fallback.",
      subagentSelectionTitle: "Subagent selection",
      subagentSelectionDescription: "Choose the model and reasoning effort for new subagents in a session.",
      sessionSearchTitle: "Session Search",
      sessionSearchDescription: "Search message content across sessions and find text in the current conversation.",
      archiveManagerTitle: "Archive Manager",
      archiveManagerDescription: "Search archived conversations by project, unarchive, or hide them in a simulated trash.",
      active: "Active",
      disabled: "Disabled",
      conflict: "Conflict",
      error: "Error",
      loading: "Loading components...",
      refresh: "Refresh",
      openSettings: "Open settings",
      preservedNote: "Component settings are preserved when disabled.",
      allDisabledNote: "All components are currently disabled. The toolkit remains idle with no active hooks or providers.",
      buildMismatchWarning: "This browser tab is running a different client build than the host. Reload the tab to synchronize.",
      buildUnknown: "unknown",
    },
    "pt-BR": {
      nav: "Spig Toolkit",
      title: "Spig DSH Toolkit",
      subtitle: "Ative ou desative cada componente independentemente. Ao desativar, os hooks, provedores e interfaces do componente são desmontados, preservando todas as configurações salvas.",
      generalConfigsTitle: "Configurações gerais",
      generalConfigsDescription: "Configure o botão de ajustes da barra lateral e utilidades gerais.",
      compactionSelectorTitle: "Seletor de compactação",
      compactionSelectorDescription: "Escolha o modelo que resume o histórico ao compactar uma conversa, com fallback opcional.",
      subagentSelectionTitle: "Seleção de subagentes",
      subagentSelectionDescription: "Escolha o modelo e o nível de raciocínio para novos subagentes de uma sessão.",
      sessionSearchTitle: "Busca em sessões",
      sessionSearchDescription: "Busca no conteúdo das sessões e adiciona uma lupa na conversa atual.",
      archiveManagerTitle: "Gerenciador de Arquivadas",
      archiveManagerDescription: "Busque conversas arquivadas por projeto, desarquive ou oculte na lixeira simulada.",
      active: "Ativo",
      disabled: "Desativado",
      conflict: "Conflito",
      error: "Erro",
      loading: "Carregando componentes...",
      refresh: "Atualizar",
      openSettings: "Abrir configurações",
      preservedNote: "As configurações individuais são preservadas mesmo com o componente desativado.",
      allDisabledNote: "Todos os componentes estão desativados. O toolkit permanece ocioso sem hooks ou provedores ativos.",
      buildMismatchWarning: "Esta aba está rodando um build de cliente diferente do host. Recarregue a aba para sincronizar.",
      buildUnknown: "desconhecido",
    },
  };

  function ToggleSwitch({ checked, disabled, onChange, label }) {
    return h(
      "button",
      {
        type: "button",
        role: "switch",
        "aria-checked": checked,
        "aria-label": label,
        disabled,
        onClick: () => !disabled && onChange(!checked),
        style: {
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          width: "44px",
          height: "24px",
          borderRadius: "999px",
          border: "1px solid var(--dsh-border, rgba(148,163,184,0.35))",
          background: checked ? "var(--dsh-accent, #38bdf8)" : "var(--dsh-surface-muted, rgba(148,163,184,0.22))",
          cursor: disabled ? "not-allowed" : "pointer",
          opacity: disabled ? 0.6 : 1,
          transition: "background 150ms ease",
          padding: "2px",
          flexShrink: 0,
        },
      },
      h("span", {
        style: {
          display: "block",
          width: "18px",
          height: "18px",
          borderRadius: "50%",
          background: "#ffffff",
          transform: checked ? "translateX(20px)" : "translateX(0px)",
          transition: "transform 150ms ease",
          boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
        },
      }),
    );
  }

  function StatusBadge({ component, t }) {
    let text = t("disabled");
    let bg = "rgba(148,163,184,0.16)";
    let color = "var(--dsh-text-muted, #94a3b8)";
    if (component.conflict) {
      text = t("conflict");
      bg = "rgba(245,158,11,0.18)";
      color = "#f59e0b";
    } else if (component.error) {
      text = t("error");
      bg = "rgba(239,68,68,0.18)";
      color = "#ef4444";
    } else if (component.active) {
      text = t("active");
      bg = "rgba(34,197,94,0.18)";
      color = "#22c55e";
    }
    return h(
      "span",
      {
        style: {
          display: "inline-block",
          fontSize: "11px",
          fontWeight: 600,
          padding: "2px 8px",
          borderRadius: "999px",
          background: bg,
          color,
        },
      },
      text,
    );
  }

  function openSettingsSection(sectionId) {
    if (typeof document === "undefined" || !sectionId) return;
    // This bundle slot has no openSettings callback. Only click the settings
    // shell's own navigation; never scan buttons in the plugin panel or chat.
    const navItems = document.querySelectorAll('[data-shortcut-modal="settings"] nav button');
    const targetLabels = {
      "spig-toolkit": ["Spig Toolkit"],
      "spig-subagent-selection": ["Subagent model and reasoning", "Modelo e raciocínio dos subagentes"],
      "spig-archive-manager": ["Archive Manager", "Gerenciador de Arquivadas"],
      "subscriptions": ["Subscriptions", "Assinaturas"],
      "thinking-provider": ["Thinking Provider"],
    }[sectionId] ?? [sectionId];
    for (const el of navItems) {
      const attr = el.getAttribute?.("data-settings-section");
      const txt = (el.textContent || "").trim();
      if (attr === sectionId || targetLabels.includes(txt)) {
        el.click();
        return;
      }
    }
  }

  function SpigToolkitSection({ controller, t }) {
    const [components, setComponents] = useState(controller.getComponents());
    const [busyId, setBusyId] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
      const unsub = controller.subscribe((next) => setComponents(next));
      controller.refresh().catch((err) => setError(err instanceof Error ? err.message : String(err)));
      return unsub;
    }, [controller]);

    const handleToggle = useCallback(async (id, nextEnabled) => {
      setBusyId(id);
      setError(null);
      try {
        await controller.setEnabled(id, nextEnabled);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    }, [controller]);

    const textFor = (component, field) => {
      const prefix = { "session-search": "sessionSearch", "subagent-selection": "subagentSelection", "general-configs": "generalConfigs", "archive-manager": "archiveManager", "compaction-selector": "compactionSelector" }[component.id];
      return prefix ? t(prefix + (field === "title" ? "Title" : "Description")) : component[field];
    };
    const allDisabled = components.length > 0 && components.every((c) => !c.enabled);

    return h(
      "div",
      { "data-spig-toolkit-components": "", style: { display: "flex", flexDirection: "column", gap: "16px", maxWidth: "760px" } },
      // DSH also renders its loader rows beside the bundle panel. Suppress the
      // singleton infrastructure row only; keep other bundles, errors and extra rows visible.
      components.length > 0 && !error && h("style", null, 'section[data-plugin-config]:has([data-spig-toolkit-components]) + section[data-plugin-rows]:has(> ul > li[data-plugin-row="include:spig-dsh-toolkit"]:only-child):not(:has([data-state="failed"], [data-state="off"], [role="alert"], input[type="search"], [data-plugin-runtime-error], [data-package-meta-error])) { display: none; }'),
      h(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px" } },
        h(
          "div",
          null,
          h("h2", { style: { margin: "0 0 6px 0", fontSize: "18px", fontWeight: 600 } }, t("title")),
          h("p", { style: { margin: 0, fontSize: "13px", opacity: 0.78, lineHeight: 1.5 } }, t("subtitle")),
        ),
        h(
          "button",
          {
            type: "button",
            onClick: () => controller.refresh().catch(() => {}),
            style: {
              padding: "6px 12px",
              borderRadius: "8px",
              border: "1px solid var(--dsh-border, rgba(148,163,184,0.3))",
              background: "transparent",
              color: "inherit",
              fontSize: "12px",
              cursor: "pointer",
              flexShrink: 0,
            },
          },
          t("refresh"),
        ),
      ),
      error && h(
        "div",
        {
          style: {
            padding: "10px 12px",
            borderRadius: "8px",
            background: "rgba(239,68,68,0.12)",
            border: "1px solid rgba(239,68,68,0.35)",
            color: "#ef4444",
            fontSize: "13px",
          },
        },
        error,
      ),
      components.length === 0
        ? h("div", { style: { fontSize: "13px", opacity: 0.7 } }, t("loading"))
        : h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "12px" } },
          components.map((component) =>
            h(
              "div",
              {
                key: component.id,
                style: {
                  padding: "14px 16px",
                  borderRadius: "10px",
                  border: "1px solid var(--dsh-border, rgba(148,163,184,0.22))",
                  background: "var(--dsh-surface, rgba(15,23,42,0.04))",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                },
              },
              h(
                "div",
                { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" } },
                h(
                  "div",
                  { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                  h("strong", { style: { fontSize: "14px" } }, textFor(component, "title")),
                  h(StatusBadge, { component, t }),
                  component.active && component.settingsSectionId && h(
                    "button",
                    {
                      type: "button",
                      onClick: () => openSettingsSection(component.settingsSectionId),
                      style: {
                        padding: "2px 8px",
                        borderRadius: "6px",
                        border: "1px solid var(--dsh-border, rgba(148,163,184,0.3))",
                        background: "transparent",
                        color: "inherit",
                        fontSize: "11px",
                        cursor: "pointer",
                      },
                    },
                    t("openSettings"),
                  ),
                ),
                h(ToggleSwitch, {
                  checked: component.enabled,
                  disabled: busyId === component.id,
                  label: textFor(component, "title"),
                  onChange: (next) => handleToggle(component.id, next),
                }),
              ),
              h("p", { style: { margin: 0, fontSize: "13px", opacity: 0.8, lineHeight: 1.45 } }, textFor(component, "description")),
              component.conflict && h(
                "div",
                {
                  style: {
                    fontSize: "12px",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "rgba(245,158,11,0.12)",
                    border: "1px solid rgba(245,158,11,0.3)",
                    color: "#f59e0b",
                  },
                },
                component.conflict.message,
              ),
              component.error && h(
                "div",
                {
                  style: {
                    fontSize: "12px",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "rgba(239,68,68,0.12)",
                    border: "1px solid rgba(239,68,68,0.3)",
                    color: "#ef4444",
                  },
                },
                component.error,
              ),
            ),
          ),
        ),
      allDisabled && h(
        "div",
        {
          style: {
            fontSize: "12px",
            opacity: 0.75,
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px dashed var(--dsh-border, rgba(148,163,184,0.3))",
          },
        },
        t("allDisabledNote"),
      ),
      h("div", { style: { fontSize: "12px", opacity: 0.65 } }, t("preservedNote")),
      (() => {
        const diag = typeof controller.getDiagnostics === "function" ? controller.getDiagnostics() : null;
        if (!diag || (!diag.host && !diag.client)) return null;
        const fmt = (id) => id && id.buildId ? `v${id.version ?? "?"} (${id.buildId})` : t("buildUnknown");
        return h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "6px", marginTop: "4px" } },
          diag.parity.status === "mismatch" && h(
            "div",
            {
              role: "alert",
              style: {
                fontSize: "12px",
                padding: "8px 10px",
                borderRadius: "6px",
                background: "rgba(245,158,11,0.12)",
                border: "1px solid rgba(245,158,11,0.35)",
                color: "#f59e0b",
              },
            },
            t("buildMismatchWarning"),
          ),
          h(
            "div",
            { style: { fontSize: "11px", opacity: 0.55, fontFamily: "monospace" } },
            `Host: ${fmt(diag.host)} · Client: ${fmt(diag.client)} · ${diag.parity.status}`,
          ),
        );
      })(),
    );
  }

  function compareClientIdentity(host, client) {
    const hasHost = typeof host?.buildId === "string" && host.buildId.length > 0;
    const hasClient = typeof client?.buildId === "string" && client.buildId.length > 0;
    if (!hasHost || !hasClient) return { status: "unknown", match: false, action: "reload" };
    if (host.buildId !== client.buildId || host.version !== client.version) {
      return { status: "mismatch", match: false, action: "reload" };
    }
    return { status: "matched", match: true, action: "none" };
  }

  function createToolkitClientController(ctx, connection) {
    let components = [];
    let hostIdentity = null;
    let requestNumber = 0;
    let acceptedNumber = 0;
    let acceptedRevision = -1;
    let disposed = false;
    const listeners = new Set();
    const clientForks = new Map();
    let selectorLocaleFork;
    const loadedModules = new Map();
    let lastThinkingActive;
    const loadComponent = (id) => {
      if (loadedModules.has(id)) return loadedModules.get(id);
      const factory = componentFactories[id];
      if (typeof factory !== "function") return undefined;
      // The subagent section renders the Thinking slider only while the
      // Thinking provider is active; otherwise it falls back to the native
      // model picker (which needs no Thinking service).
      const thinkingActive = components.some((c) => c.id === "thinking-provider" && c.enabled === true && c.active === true && !c.conflict);
      const needsPicker = id === "subagent-selection" || id === "compaction-selector";
      const nativePicker = needsPicker ? loadComponent("native-model-picker") : undefined;
      const Slider = needsPicker && thinkingActive ? loadComponent("thinking-provider").Slider : undefined;
      const shared = needsPicker ? componentFactories["settings-picker"]?.(require, Slider, nativePicker?.ModelSelect) : undefined;
      const mod = needsPicker ? factory(require, Slider, nativePicker?.ModelSelect, { ...nativePicker, ...shared }) : factory(require);
      loadedModules.set(id, mod);
      return mod;
    };

    const notify = () => {
      for (const listener of listeners) listener(components);
    };

    const syncClientForks = (list) => {
      const active = new Set(list.filter(c => c.enabled === true && c.active === true && !c.conflict).map(c => c.id));
      // The subagent renderer depends on Thinking being active: a Thinking
      // toggle flips the cached factory args, so drop the fork and the cached
      // module to remount the section with the other picker.
      const thinkingNow = active.has("thinking-provider");
      if (lastThinkingActive !== undefined && thinkingNow !== lastThinkingActive) {
        for (const id of ["subagent-selection", "compaction-selector"]) {
          clientForks.get(id)?.dispose?.();
          clientForks.delete(id);
          loadedModules.delete(id);
        }
      }
      lastThinkingActive = thinkingNow;
      for (const [id, fork] of clientForks) {
        if (active.has(id)) continue;
        clientForks.delete(id);
        fork.dispose();
      }
      // Both selectors use one dictionary, but neither owns the other's lifetime.
      if (active.has("subagent-selection") || active.has("compaction-selector")) {
        selectorLocaleFork ??= ctx.plugin({
          name: "spig-dsh-toolkit:client:selector-locale", inject: ["locale"],
          apply(subCtx) {
            const locales = loadComponent("native-model-picker")?.modelPickerLocales;
            if (locales) subCtx.effect(() => subCtx.locale.register("spig-toolkit.subagent-native-model", locales), "spig-dsh-toolkit: settings native picker locale");
          },
        });
      } else {
        selectorLocaleFork?.dispose();
        selectorLocaleFork = undefined;
      }
      for (const comp of list) {
        if (active.has(comp.id) && !clientForks.has(comp.id)) {
          try {
            const mod = loadComponent(comp.id);
            if (mod && typeof mod.apply === "function") {
              const fork = ctx.plugin({
                name: `spig-dsh-toolkit:client:${comp.id}`,
                inject: mod.inject ?? [],
                apply: (subCtx) => comp.id === "thinking-provider"
                  ? (mod.mountSelectorLocale(subCtx), mod.apply(subCtx, { sharedLocale: true }))
                  : mod.apply(subCtx),
              });
              clientForks.set(comp.id, fork);
            }
          } catch (error) {
            console.warn("[spig-dsh-toolkit] failed to mount client component", comp.id, error);
          }
        }
      }
    };

    const accept = (rows, number, revision, identity) => {
      if (disposed) return;
      if (typeof revision === "number") {
        if (revision < acceptedRevision) return;
        acceptedRevision = revision;
      }
      if (typeof number === "number") {
        if (number < acceptedNumber) return;
        acceptedNumber = number;
      }
      if (identity && typeof identity === "object") hostIdentity = identity;
      components = rows;
      syncClientForks(rows);
      notify();
    };

    const applyStatus = (snapshot) => {
      if (!snapshot || !Array.isArray(snapshot.components)) return;
      accept(snapshot.components, undefined, typeof snapshot.revision === "number" ? snapshot.revision : undefined, snapshot.identity);
    };

    const refresh = async () => {
      const number = ++requestNumber;
      const res = await connection.rpc.call("/api", "spig-toolkit.status", {});
      if (res && res.ok && Array.isArray(res.value?.components)) {
        accept(res.value.components, number, typeof res.value.revision === "number" ? res.value.revision : undefined, res.value.identity);
      } else if (res && !res.ok) {
        throw new Error(res.error?.message ?? "Failed to load toolkit status");
      }
      return components;
    };

    const setEnabled = async (id, enabled) => {
      const number = ++requestNumber;
      const res = await connection.rpc.call("/api", "spig-toolkit.setComponent", { id, enabled });
      if (!res || !res.ok) {
        throw new Error(res?.error?.message ?? "Failed to update component");
      }
      if (Array.isArray(res.value?.status?.components)) {
        accept(res.value.status.components, number, typeof res.value.status.revision === "number" ? res.value.status.revision : undefined, res.value.status.identity);
      }
      return res.value;
    };

    const disposeAll = () => {
      disposed = true;
      listeners.clear();
      for (const fork of clientForks.values()) {
        try { fork.dispose?.(); } catch {}
      }
      clientForks.clear();
      selectorLocaleFork?.dispose();
      selectorLocaleFork = undefined;
    };

    return {
      getComponents: () => components,
      getDiagnostics: () => ({
        host: hostIdentity,
        client: clientIdentity,
        parity: compareClientIdentity(hostIdentity, clientIdentity),
      }),
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      applyStatus,
      refresh,
      setEnabled,
      disposeAll,
    };
  }

  const name = "spig-dsh-toolkit";
  const inject = ["slots", "connection", "locale"];

  function apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit: locales");
    const connection = ctx.get("connection");
    const t = ctx.locale.bind(NS);
    const controller = createToolkitClientController(ctx, connection);

    ctx.effect(() => () => controller.disposeAll(), "spig-dsh-toolkit: client component forks");

    // Component toggles live in Plugins -> Spig DSH Toolkit
    ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
      name: "plugins.bundle.config",
      key: "spig-dsh-toolkit",
      inject: () => ({ controller, t }),
    }, SpigToolkitSection));

    // Subscribe to host-pushed status changes (e.g., late service arrival/removal) without polling.
    if (typeof EventSource === "function") {
      ctx.effect(() => {
        const source = new EventSource("/api/spig-toolkit.events");
        let needsResync = false;
        const onStatus = (event) => {
          try {
            const snapshot = JSON.parse(event.data);
            controller.applyStatus(snapshot);
          } catch {}
        };
        const onError = () => { needsResync = true; };
        const onOpen = () => {
          if (!needsResync) return;
          needsResync = false;
          controller.refresh().catch(() => {});
        };
        source.addEventListener("status", onStatus);
        source.addEventListener("error", onError);
        source.addEventListener("open", onOpen);
        return () => {
          source.removeEventListener("status", onStatus);
          source.removeEventListener("error", onError);
          source.removeEventListener("open", onOpen);
          source.close();
        };
      }, "spig-dsh-toolkit: status events");
    }

    // Kick off initial component sync immediately so enabled components mount on load
    controller.refresh().catch((err) => {
      console.warn("[spig-dsh-toolkit] initial status sync failed:", err);
    });
  }

  return { name, inject, apply };
}
