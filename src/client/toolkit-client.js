/**
 * Spig DSH Toolkit — Client orchestrator & Settings UI.
 * Bundled into `lib/client.js` by `scripts/build.mjs` alongside the isolated
 * client factories of each registered component.
 */
function createToolkitClient(require, componentFactories, clientIdentity = null) {
  const React = require("react");
  const h = React.createElement;
  const { useState, useEffect, useCallback } = React;
  const useRef = React.useRef ?? ((initial) => ({ current: initial }));

  const NS = "settings.spigToolkit";

  const LOCALES = {
    en: {
      nav: "Spig Toolkit",
      title: "Spig DSH Toolkit",
      subtitle: "Enable or disable individual toolkit components independently. Disabling a component unmounts its hooks and UI while preserving all saved settings.",
      generalConfigsTitle: "General settings",
      generalConfigsDescription: "Small utilities, each with its own switch: sidebar settings gear and to-do list reminder.",
      operationsTitle: "SPIG Ops",
      operationsDescription: "Optional efficiency for agent work, with the local usage metrics. Turning it off never affects access to models.",
      performanceTitle: "Performance",
      performanceDescription: "Optional UI rendering and host tuning fixes with individual switches, 1-click presets, and on-demand diagnostics. Off by default.",
      compactionSelectorTitle: "Compaction",
      compactionSelectorDescription: "Choose the model that summarizes history when a conversation is compacted, with an optional fallback.",
      subagentSelectionTitle: "Subagents",
      subagentSelectionDescription: "Choose the model and reasoning effort for new subagents in a session.",
      sessionSearchTitle: "Session Search",
      sessionSearchDescription: "Search message content across sessions and find text in the current conversation.",
      archiveManagerTitle: "Archive Manager",
      archiveManagerDescription: "Search archived conversations by project, unarchive, or hide them in a simulated trash.",
      mobileTitle: "Mobile",
      mobileDescription: "Mobile-friendly web UI, response compression, session deletion, and native file transfer.",
      sttTitle: "Spig STT",
      sttDescription: "Dictate into the composer with this device's microphone, streamed straight to the chosen speech-to-text provider.",
      active: "Active",
      disabled: "Disabled",
      waiting: "Waiting",
      conflict: "Conflict",
      unavailable: "Unavailable",
      unavailableTimeout: "We could not verify that no legacy plugin is active (the inventory check timed out). Your setting stays on — turn this component off and on again to retry the check.",
      unavailableError: "We could not verify that no legacy plugin is active (the inventory check failed). Your setting stays on — turn this component off and on again to retry the check.",
      unavailableUnknown: "We could not verify that no legacy plugin is active (the inventory check could not be completed). Your setting stays on — turn this component off and on again to retry the check.",
      error: "Error",
      loading: "Loading components...",
      refresh: "Refresh",
      openSettings: "Open settings",
      preservedNote: "Component settings are preserved when disabled.",
      allDisabledNote: "All components are currently disabled. The toolkit remains idle with no active hooks or providers.",
      buildMismatchWarning: "This browser tab is running a different client build than the host. Reload the tab to synchronize.",
      buildUnknown: "unknown",
      noTabs: "No toolkit component with settings is active. Enable components in Plugins → Spig DSH Toolkit.",
      versionsTitle: "Versions",
      versionsRecheck: "Check again",
      versionsChecking: "Checking for updates...",
      versionsLatest: "Up to date",
      versionsAvailable: "Update available: v{version}",
      versionsPublished: "Published {date}",
      versionsCheckedAt: "Checked at {time}",
      versionsNewerCount: "{count} newer",
      versionsCollapse: "Hide",
      versionsInstalledTag: "Installed",
      versionsPrereleaseTag: "Pre-release",
      versionsViewRelease: "Release",
      versionsFailedNetwork: "Could not reach GitHub",
      versionsFailedRateLimit: "GitHub rate limit reached",
      versionsFailedOther: "Update check failed",
      versionsRetry: "Retry",
      versionsSourceLabel: "Source: GitHub",
      versionsInstall: "Install",
      versionsInstalling: "Installing v{version}...",
      versionsConfirmTitle: "Install v{version}?",
      versionsConfirmBody: "Replace v{from} with v{to} from GitHub Releases. A DSH restart is recommended afterward so all changes take effect cleanly.",
      versionsConfirmLinkWarning: "Current installation uses a local development link (link:). Installing will replace it with the published release package.",
      versionsConfirmAction: "Confirm install",
      versionsCancel: "Cancel",
      versionsInstalledRebootTitle: "v{version} installed — restart DSH",
      versionsInstalledRebootBody: "Restart DeepSeek Harness to ensure all host, preset, and UI changes take full effect.",
      versionsInstallFailed: "Failed to install v{version}",
      versionsInstallRestored: "The previous version (v{from}) was restored.",
      versionsNoTarball: "No .tgz attached",
    },
    "pt-BR": {
      nav: "Spig Toolkit",
      title: "Spig DSH Toolkit",
      subtitle: "Ative ou desative cada componente independentemente. Ao desativar, os hooks, provedores e interfaces do componente são desmontados, preservando todas as configurações salvas.",
      generalConfigsTitle: "Configurações gerais",
      generalConfigsDescription: "Pequenas utilidades, cada uma com seu próprio interruptor: engrenagem na barra lateral e lembrete da to-do list.",
      operationsTitle: "SPIG Ops",
      operationsDescription: "Eficiência opcional para o trabalho do agente, com as métricas locais de uso. Desligar nunca afeta o acesso aos modelos.",
      performanceTitle: "Performance",
      performanceDescription: "Otimizações opcionais de interface e do Host com interruptores individuais, presets de 1 clique e diagnóstico sob demanda. Desligado por padrão.",
      compactionSelectorTitle: "Compaction",
      compactionSelectorDescription: "Escolha o modelo que resume o histórico ao compactar uma conversa, com fallback opcional.",
      subagentSelectionTitle: "Subagents",
      subagentSelectionDescription: "Escolha o modelo e o nível de raciocínio para novos subagentes de uma sessão.",
      sessionSearchTitle: "Busca em sessões",
      sessionSearchDescription: "Busca no conteúdo das sessões e adiciona uma lupa na conversa atual.",
      archiveManagerTitle: "Gerenciador de Arquivadas",
      archiveManagerDescription: "Busque conversas arquivadas por projeto, desarquive ou oculte na lixeira simulada.",
      mobileTitle: "Mobile",
      mobileDescription: "Mobile-friendly web UI, response compression, session deletion, and native file transfer.",
      sttTitle: "Spig STT",
      sttDescription: "Dite na caixa de texto com o microfone deste aparelho, enviado direto ao provedor de transcrição escolhido.",
      active: "Ativo",
      disabled: "Desativado",
      waiting: "Aguardando",
      conflict: "Conflito",
      unavailable: "Indisponível",
      unavailableTimeout: "Não foi possível verificar se nenhum plugin legado está ativo (a verificação de inventário expirou). Sua configuração permanece ativada — desligue e ligue este componente novamente para repetir a verificação.",
      unavailableError: "Não foi possível verificar se nenhum plugin legado está ativo (a verificação de inventário falhou). Sua configuração permanece ativada — desligue e ligue este componente novamente para repetir a verificação.",
      unavailableUnknown: "Não foi possível verificar se nenhum plugin legado está ativo (a verificação de inventário não pôde ser concluída). Sua configuração permanece ativada — desligue e ligue este componente novamente para repetir a verificação.",
      error: "Erro",
      loading: "Carregando componentes...",
      refresh: "Atualizar",
      openSettings: "Abrir configurações",
      preservedNote: "As configurações individuais são preservadas mesmo com o componente desativado.",
      allDisabledNote: "Todos os componentes estão desativados. O toolkit permanece ocioso sem hooks ou provedores ativos.",
      buildMismatchWarning: "Esta aba está rodando um build de cliente diferente do host. Recarregue a aba para sincronizar.",
      buildUnknown: "desconhecido",
      noTabs: "Nenhum componente do toolkit com configurações está ativo. Ative componentes em Plugins → Spig DSH Toolkit.",
      versionsTitle: "Versões",
      versionsRecheck: "Verificar novamente",
      versionsChecking: "Verificando atualizações...",
      versionsLatest: "Atualizado",
      versionsAvailable: "Atualização disponível: v{version}",
      versionsPublished: "Publicado em {date}",
      versionsCheckedAt: "Verificado às {time}",
      versionsNewerCount: "{count} mais recente(s)",
      versionsCollapse: "Ocultar",
      versionsInstalledTag: "Instalada",
      versionsPrereleaseTag: "Pré-lançamento",
      versionsViewRelease: "Release",
      versionsFailedNetwork: "Não foi possível conectar ao GitHub",
      versionsFailedRateLimit: "Limite de requisições do GitHub atingido",
      versionsFailedOther: "Falha ao verificar atualizações",
      versionsRetry: "Tentar novamente",
      versionsSourceLabel: "Fonte: GitHub",
      versionsInstall: "Instalar",
      versionsInstalling: "Instalando v{version}...",
      versionsConfirmTitle: "Instalar v{version}?",
      versionsConfirmBody: "Substituir v{from} por v{to} via GitHub Releases. É recomendado reiniciar o DSH após a instalação para garantir que tudo entre em vigor.",
      versionsConfirmLinkWarning: "A instalação atual usa um link local de desenvolvimento (link:). Instalar vai substituí-lo pelo pacote publicado da release.",
      versionsConfirmAction: "Confirmar instalação",
      versionsCancel: "Cancelar",
      versionsInstalledRebootTitle: "v{version} instalada — reinicie o DSH",
      versionsInstalledRebootBody: "Reinicie o DeepSeek Harness para garantir que todas as alterações no host, presets e interface entrem em vigor.",
      versionsInstallFailed: "Falha ao instalar v{version}",
      versionsInstallRestored: "A versão anterior (v{from}) foi restaurada.",
      versionsNoTarball: "Sem .tgz anexado",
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

  // The host's unavailable message is diagnostic text and may carry raw
  // errors or paths; the UI only maps the machine-readable reason to a
  // generic, localized explanation and never renders the host string.
  function unavailableText(component, t) {
    const reason = component.unavailable?.reason;
    const key = reason === "timeout"
      ? "unavailableTimeout"
      : reason === "error"
        ? "unavailableError"
        : "unavailableUnknown";
    return t(key);
  }

  function StatusBadge({ component, t }) {
    let text = t("disabled");
    let bg = "rgba(148,163,184,0.16)";
    let color = "var(--dsh-text-muted, #94a3b8)";
    if (component.conflict) {
      text = t("conflict");
      bg = "rgba(245,158,11,0.18)";
      color = "#f59e0b";
    } else if (component.unavailable) {
      text = t("unavailable");
      bg = "rgba(167,139,250,0.18)";
      color = "#a78bfa";
    } else if (component.error) {
      text = t("error");
      bg = "rgba(239,68,68,0.18)";
      color = "#ef4444";
    } else if (component.active) {
      text = t("active");
      bg = "rgba(34,197,94,0.18)";
      color = "#22c55e";
    } else if (component.state === "waiting") {
      text = t("waiting");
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

  // Component pages are tabs inside the single "Spig Toolkit" Settings entry.
  const SECTION_TABS = {
    "subscriptions": "subscriptions",
    "thinking-provider": "thinking-provider",
    "spig-compaction-selector": "compaction",
    "spig-subagent-selection": "subagent",
    "spig-archive-manager": "archive",
    "spig-stt": "stt",
    "spig-general": "general",
    "spig-operations": "operations",
    "spig-performance": "performance",
    "spig-mobile": "mobile",
  };

  let pendingSettingsCleanup = null;

  function triggerOpenSettingsModal() {
    if (typeof document === "undefined") return false;
    const gear = document.querySelector?.('[data-spig-gear-btn="1"]');
    if (gear && typeof gear.click === "function") {
      gear.click();
      return true;
    }
    const nativeTrigger = document.querySelector?.('button[aria-haspopup="dialog"][aria-expanded="false"]');
    if (nativeTrigger && typeof nativeTrigger.click === "function") {
      nativeTrigger.click();
      return true;
    }
    if (typeof window !== "undefined" && typeof KeyboardEvent === "function") {
      const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
      const isDesktop = typeof globalThis !== "undefined" && globalThis.dshDesktop !== undefined;
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: ",",
        code: "Comma",
        ctrlKey: !isMac,
        metaKey: isMac,
        altKey: !isDesktop,
        bubbles: true,
        cancelable: true,
      }));
      return true;
    }
    return false;
  }

  function openSettingsSection(sectionId, settingsTabs) {
    if (typeof document === "undefined" || !sectionId) return;
    const tab = SECTION_TABS[sectionId];
    if (tab) {
      lastSelectedTab = tab;
      settingsTabs?.select?.(tab);
      sectionId = "spig-toolkit";
    }
    const targetLabels = {
      "spig-toolkit": ["Spig Toolkit"],
      "spig-subagent-selection": ["Subagent model and reasoning", "Modelo e raciocínio dos subagentes"],
      "spig-archive-manager": ["Archive Manager", "Gerenciador de Arquivadas"],
      "subscriptions": ["Subscriptions", "Assinaturas"],
      "thinking-provider": ["Model Picker"],
    }[sectionId] ?? [sectionId];
    // Only click the settings shell's own navigation; never scan buttons in the plugin panel or chat.
    const clickNav = () => {
      const navItems = document.querySelectorAll('[data-shortcut-modal="settings"] nav button');
      for (const el of navItems) {
        const attr = el.getAttribute?.("data-settings-section");
        const txt = (el.textContent || "").trim();
        if (attr === sectionId || targetLabels.includes(txt)) {
          el.click();
          return true;
        }
      }
      return false;
    };
    if (clickNav()) return;
    // Plugins runs in the main panel while Settings is a closed modal: open Settings first, then select the section.
    if (pendingSettingsCleanup) {
      pendingSettingsCleanup();
      pendingSettingsCleanup = null;
    }
    if (!triggerOpenSettingsModal()) return;
    if (clickNav()) return;
    let observer = null;
    let interval = null;
    let timeout = null;
    const stop = () => {
      observer?.disconnect?.();
      observer = null;
      if (interval !== null) clearInterval(interval);
      interval = null;
      if (timeout !== null) clearTimeout(timeout);
      timeout = null;
      if (pendingSettingsCleanup === stop) pendingSettingsCleanup = null;
    };
    pendingSettingsCleanup = stop;
    const trySelect = () => { if (clickNav()) stop(); };
    if (typeof MutationObserver === "function" && document.body) {
      observer = new MutationObserver(trySelect);
      observer.observe(document.body, { childList: true, subtree: true });
    }
    interval = setInterval(trySelect, 50);
    timeout = setTimeout(stop, 2000);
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
      const prefix = { "session-search": "sessionSearch", "subagent-selection": "subagentSelection", "general-configs": "generalConfigs", "operations": "operations", "performance": "performance", "archive-manager": "archiveManager", "compaction-selector": "compactionSelector", "mobile": "mobile", "stt": "stt" }[component.id];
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
                  component.active && SECTION_TABS[component.settingsSectionId] && h(
                    "button",
                    {
                      type: "button",
                      onClick: () => openSettingsSection(component.settingsSectionId, controller.settingsTabs),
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
              component.unavailable && h(
                "div",
                {
                  style: {
                    fontSize: "12px",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "rgba(167,139,250,0.12)",
                    border: "1px solid rgba(167,139,250,0.35)",
                    color: "#a78bfa",
                  },
                },
                unavailableText(component, t),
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

  /* Settings host: the single "Spig Toolkit" page and its inner tabs.          */
  // Components register here instead of `settings.section`; disposing a
  // component fork removes its tab, exactly like the old section lifetime.
  function createSettingsTabs() {
    let tabs = [];
    let selectedId = lastSelectedTab;
    const listeners = new Set();
    const emit = () => { for (const listener of listeners) listener(); };
    return {
      getSnapshot: () => tabs,
      getSelected: () => selectedId,
      select(id) {
        selectedId = id;
        lastSelectedTab = id;
        emit();
      },
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      register(tab) {
        const entry = { ...tab };
        tabs = [...tabs.filter(existing => existing.id !== entry.id), entry]
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        emit();
        return () => {
          if (!tabs.includes(entry)) return;
          tabs = tabs.filter(existing => existing !== entry);
          emit();
        };
      },
    };
  }

  const TABS_CSS = `
.spig-toolkit-tabs{overflow-x:auto;scrollbar-width:none;margin-bottom:12px;min-width:0}
.spig-toolkit-tabs::-webkit-scrollbar{display:none}
.spig-toolkit-tabs-track{display:grid;grid-template-columns:repeat(4,max-content);gap:6px;padding:4px 4px 10px;justify-content:start}
.spig-toolkit-tabs button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:28px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));border-radius:var(--dsw-radius-sm, 6px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease}
.spig-toolkit-tabs button:hover{background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-3))}
.spig-toolkit-tabs button[aria-selected="true"]{background:var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-3));border-color:var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary))}
.spig-toolkit-tabs button:focus-visible{outline-offset:-2px}
@media (prefers-reduced-motion: reduce){.spig-toolkit-tabs button{transition:none}}`;

  let lastSelectedTab;
  const labelOf = (tab) => typeof tab.label === "function" ? tab.label() : (tab.label ?? tab.id);

  function ToolkitSettingsPage(props) {
    const { tabs: registry, t, ...ownerProps } = props;
    const [tabs, setTabs] = useState(registry.getSnapshot());
    const [selected, setSelected] = useState(registry.getSelected?.() ?? lastSelectedTab);
    useEffect(() => {
      setTabs(registry.getSnapshot());
      const sync = () => {
        setTabs(registry.getSnapshot());
        const next = registry.getSelected?.();
        if (next !== undefined) setSelected(next);
      };
      return registry.subscribe(sync);
    }, [registry]);
    const active = tabs.find(tab => tab.id === selected) ?? tabs[0];
    const select = (id) => { lastSelectedTab = id; registry.select?.(id); setSelected(id); };
    const prefix = "spig-toolkit-settings";
    return h("div", { "data-spig-toolkit-settings": "", style: { minWidth: 0 } },
      h("style", null, TABS_CSS),
      tabs.length === 0
        ? h("p", { style: { margin: 0, fontSize: "13px", opacity: 0.75 } }, t("noTabs"))
        : h("div", { className: "spig-toolkit-tabs", role: "tablist", "aria-label": t("nav") },
          h("div", { className: "spig-toolkit-tabs-track", role: "presentation" },
            ...tabs.map((tab, index) => h("button", {
              key: tab.id, type: "button", role: "tab",
              id: `${prefix}-tab-${tab.id}`, "aria-controls": `${prefix}-panel-${tab.id}`,
              "aria-selected": active?.id === tab.id, tabIndex: active?.id === tab.id ? 0 : -1,
              "data-spig-toolkit-tab": tab.id,
              onClick: () => select(tab.id),
              onKeyDown: (event) => {
                let next = index;
                if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
                else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
                else if (event.key === "Home") next = 0;
                else if (event.key === "End") next = tabs.length - 1;
                else return;
                event.preventDefault();
                select(tabs[next].id);
                event.currentTarget.parentElement?.children[next]?.focus?.();
              },
            }, labelOf(tab))),
          ),
        ),
      active && h("div", {
        key: active.id, role: "tabpanel", id: `${prefix}-panel-${active.id}`,
        "aria-labelledby": `${prefix}-tab-${active.id}`, style: { minWidth: 0 },
      }, h(active.component, { ...ownerProps, ...(active.inject?.() ?? {}) })),
    );
  }

  function fmtTemplate(template, vars = {}) {
    return String(template).replace(/\{(\w+)\}/g, (_, key) => (key in vars ? String(vars[key]) : `{${key}}`));
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatDay(ts) {
    if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function formatTime(ts) {
    if (typeof ts !== "number" || !Number.isFinite(ts)) return "--:--";
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function SpigToolkitVersionsSection({ subject, controller, t }) {
    if (subject?.kind !== "bundle" || subject?.pkg?.name !== "spig-dsh-toolkit") return null;
    const [state, setState] = useState({ phase: "idle", data: null });
    const [expanded, setExpanded] = useState(false);
    const [confirmEntry, setConfirmEntry] = useState(null);
    const [installState, setInstallState] = useState({ phase: "idle", version: null, result: null, error: null });
    const mountedRef = useRef(true);

    useEffect(() => {
      mountedRef.current = true;
      return () => { mountedRef.current = false; };
    }, []);

    const runCheck = useCallback(async (force) => {
      setState((prev) => ({ phase: "checking", data: prev.data }));
      try {
        const data = await controller.checkVersions({ force });
        if (mountedRef.current) setState({ phase: "done", data });
      } catch (err) {
        if (mountedRef.current) {
          setState({
            phase: "done",
            data: {
              status: "refused",
              installed: subject.pkg?.version ?? "0.0.0",
              checkedAt: Date.now(),
              problem: "unknown",
              reason: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }
    }, [controller, subject.pkg?.version]);

    useEffect(() => {
      void runCheck(false);
    }, [runCheck]);

    const handleConfirmInstall = useCallback(async () => {
      const target = confirmEntry;
      if (!target || installState.phase === "installing") return;
      setConfirmEntry(null);
      setInstallState({ phase: "installing", version: target.version, result: null, error: null });
      try {
        const res = await controller.installVersion(target.version);
        if (mountedRef.current) {
          setInstallState({ phase: "done", version: target.version, result: res, error: null });
          void runCheck(true);
        }
      } catch (err) {
        if (mountedRef.current) {
          setInstallState({
            phase: "error",
            version: target.version,
            result: null,
            error: {
              message: err instanceof Error ? err.message : String(err),
              restored: Boolean(err?.details?.restored),
              from: err?.details?.from ?? state.data?.installed ?? subject.pkg?.version ?? "0.0.0",
            },
          });
        }
      }
    }, [confirmEntry, controller, installState.phase, runCheck, state.data?.installed, subject.pkg?.version]);

    const checking = state.phase === "idle" || state.phase === "checking";
    const installing = installState.phase === "installing";
    const data = state.data;
    const refused = !checking && data?.status === "refused" ? data : null;
    const listed = !checking && data?.status === "listed" ? data : null;
    const newer = listed?.versions ?? [];
    const latest = newer[0] ?? null;
    const pendingRestart = (installState.phase === "done" && installState.result)
      ? installState.result
      : (data?.pendingRestart ?? null);
    const isLocalLink = data?.installKind === "link" || String(subject.pkg?.source ?? "").startsWith("link:");
    const installedVersion = data?.installed ?? subject.pkg?.version ?? "0.0.0";

    let dotColor = "var(--dsh-text-muted, #94a3b8)";
    let summaryTitle = t("versionsChecking");
    let summarySub = null;
    if (installing) {
      dotColor = "var(--dsh-accent, #38bdf8)";
      summaryTitle = fmtTemplate(t("versionsInstalling"), { version: installState.version });
      summarySub = t("versionsSourceLabel");
    } else if (refused) {
      dotColor = "#ef4444";
      const key = refused.problem === "network"
        ? "versionsFailedNetwork"
        : refused.problem === "rate-limit"
          ? "versionsFailedRateLimit"
          : "versionsFailedOther";
      summaryTitle = t(key);
      summarySub = refused.reason || null;
    } else if (listed && latest) {
      dotColor = "var(--dsh-accent, #38bdf8)";
      summaryTitle = fmtTemplate(t("versionsAvailable"), { version: latest.version });
      const day = formatDay(latest.publishedAt);
      summarySub = day ? fmtTemplate(t("versionsPublished"), { date: day }) : t("versionsSourceLabel");
    } else if (listed) {
      dotColor = "#22c55e";
      summaryTitle = `${t("versionsLatest")} (v${listed.installed})`;
      summarySub = `${fmtTemplate(t("versionsCheckedAt"), { time: formatTime(listed.checkedAt) })} · ${t("versionsSourceLabel")}`;
    }

    const installBtnStyle = (disabled) => ({
      padding: "4px 10px",
      borderRadius: "6px",
      border: "1px solid var(--dsh-accent, #38bdf8)",
      background: "var(--dsh-accent, #38bdf8)",
      color: "#0f172a",
      fontSize: "12px",
      fontWeight: 600,
      cursor: disabled ? "default" : "pointer",
      opacity: disabled ? 0.55 : 1,
      flexShrink: 0,
    });

    const outlineBtnStyle = (disabled) => ({
      padding: "4px 10px",
      borderRadius: "6px",
      border: "1px solid var(--dsh-border, rgba(148,163,184,0.3))",
      background: "transparent",
      color: "inherit",
      fontSize: "12px",
      cursor: disabled ? "default" : "pointer",
      opacity: disabled ? 0.6 : 1,
      flexShrink: 0,
    });

    return h(
      "section",
      {
        "data-spig-toolkit-versions": "",
        style: { display: "flex", flexDirection: "column", gap: "10px", maxWidth: "760px", marginTop: "4px" },
      },
      // If DSH renders its own native registry Versions section, hide this custom fallback.
      h("style", null, "section[data-plugin-versions] ~ section[data-spig-toolkit-versions], section[data-plugin-versions] ~ * section[data-spig-toolkit-versions] { display: none; }"),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" } },
        h("h4", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("versionsTitle")),
        !refused && h(
          "button",
          {
            type: "button",
            disabled: checking || installing,
            onClick: () => void runCheck(true),
            style: outlineBtnStyle(checking || installing),
          },
          t("versionsRecheck"),
        ),
      ),
      pendingRestart && h(
        "div",
        {
          role: "status",
          "data-spig-reboot-notice": pendingRestart.to ?? "",
          style: {
            padding: "10px 14px",
            borderRadius: "10px",
            border: "1px solid rgba(245,158,11,0.45)",
            background: "rgba(245,158,11,0.12)",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            fontSize: "12px",
          },
        },
        h("strong", { style: { fontSize: "13px" } }, fmtTemplate(t("versionsInstalledRebootTitle"), { version: pendingRestart.to })),
        h("span", { style: { opacity: 0.9 } }, t("versionsInstalledRebootBody")),
      ),
      installState.phase === "error" && installState.error && h(
        "div",
        {
          role: "alert",
          "data-spig-install-error": "",
          style: {
            padding: "10px 14px",
            borderRadius: "10px",
            border: "1px solid rgba(239,68,68,0.45)",
            background: "rgba(239,68,68,0.1)",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            fontSize: "12px",
          },
        },
        h("strong", { style: { fontSize: "13px" } }, fmtTemplate(t("versionsInstallFailed"), { version: installState.version })),
        h("span", null, installState.error.message),
        installState.error.restored && h("span", { style: { opacity: 0.85 } }, fmtTemplate(t("versionsInstallRestored"), { from: installState.error.from })),
      ),
      h(
        "div",
        {
          style: {
            borderRadius: "10px",
            border: "1px solid var(--dsh-border, rgba(148,163,184,0.22))",
            background: "var(--dsh-surface, rgba(15,23,42,0.04))",
            overflow: "hidden",
          },
        },
        h(
          "div",
          {
            role: "status",
            style: {
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              padding: "12px 14px",
            },
          },
          h(
            "div",
            { style: { display: "flex", alignItems: "center", gap: "10px", minWidth: 0 } },
            h("span", {
              "aria-hidden": "true",
              style: {
                width: "8px",
                height: "8px",
                borderRadius: "50%",
                background: dotColor,
                flexShrink: 0,
              },
            }),
            h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 } },
              h("span", { style: { fontSize: "13px", fontWeight: 500 } }, summaryTitle),
              summarySub && h("span", { style: { fontSize: "12px", opacity: 0.7 } }, summarySub),
            ),
          ),
          refused
            ? h(
              "button",
              {
                type: "button",
                onClick: () => void runCheck(true),
                style: outlineBtnStyle(false),
              },
              t("versionsRetry"),
            )
            : newer.length > 0 && h(
              "span",
              { style: { display: "inline-flex", alignItems: "center", gap: "8px", flexShrink: 0 } },
              latest?.assetUrl && pendingRestart?.to !== latest.version && h(
                "button",
                {
                  type: "button",
                  "data-spig-install-latest": latest.version,
                  disabled: installing,
                  onClick: () => setConfirmEntry(latest),
                  style: installBtnStyle(installing),
                },
                t("versionsInstall"),
              ),
              h(
                "button",
                {
                  type: "button",
                  "aria-expanded": expanded,
                  onClick: () => setExpanded((v) => !v),
                  style: outlineBtnStyle(false),
                },
                expanded ? t("versionsCollapse") : fmtTemplate(t("versionsNewerCount"), { count: newer.length }),
              ),
            ),
        ),
        confirmEntry && !installing && h(
          "div",
          {
            "data-spig-install-confirm": confirmEntry.version,
            style: {
              padding: "10px 14px",
              borderTop: "1px solid var(--dsh-border, rgba(148,163,184,0.16))",
              background: "rgba(56,189,248,0.06)",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              fontSize: "12px",
            },
          },
          h("strong", null, fmtTemplate(t("versionsConfirmTitle"), { version: confirmEntry.version })),
          h("span", { style: { opacity: 0.85 } }, fmtTemplate(t("versionsConfirmBody"), { from: installedVersion, to: confirmEntry.version })),
          isLocalLink && h("span", { style: { color: "#f59e0b" } }, t("versionsConfirmLinkWarning")),
          h(
            "div",
            { style: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "8px" } },
            h("button", { type: "button", onClick: () => setConfirmEntry(null), style: outlineBtnStyle(false) }, t("versionsCancel")),
            h("button", { type: "button", "data-spig-install-confirm-btn": confirmEntry.version, onClick: () => void handleConfirmInstall(), style: installBtnStyle(false) }, t("versionsConfirmAction")),
          ),
        ),
        expanded && listed && newer.length > 0 && h(
          "ul",
          {
            style: {
              listStyle: "none",
              margin: 0,
              padding: "0 14px 10px",
              borderTop: "1px solid var(--dsh-border, rgba(148,163,184,0.16))",
              display: "flex",
              flexDirection: "column",
              gap: "6px",
            },
          },
          ...newer.map((entry) => h(
            "li",
            {
              key: entry.version,
              "data-spig-version": entry.version,
              style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", paddingTop: "8px", fontSize: "12px" },
            },
            h(
              "span",
              { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
              h("strong", null, `v${entry.version}`),
              entry.prerelease && h("span", { style: { fontSize: "11px", opacity: 0.75, padding: "1px 6px", borderRadius: "999px", border: "1px solid var(--dsh-border, rgba(148,163,184,0.3))" } }, t("versionsPrereleaseTag")),
            ),
            h(
              "span",
              { style: { display: "inline-flex", alignItems: "center", gap: "10px" } },
              formatDay(entry.publishedAt) && h("span", { style: { opacity: 0.65 } }, formatDay(entry.publishedAt)),
              entry.url && h("a", { href: entry.url, target: "_blank", rel: "noreferrer", style: { color: "var(--dsh-accent, #38bdf8)", textDecoration: "none" } }, t("versionsViewRelease")),
              entry.assetUrl
                ? h(
                  "button",
                  {
                    type: "button",
                    "data-spig-install-version": entry.version,
                    disabled: installing || pendingRestart?.to === entry.version,
                    onClick: () => setConfirmEntry(entry),
                    style: installBtnStyle(installing || pendingRestart?.to === entry.version),
                  },
                  t("versionsInstall"),
                )
                : h("span", { style: { opacity: 0.55, fontSize: "11px" } }, t("versionsNoTarball")),
            ),
          )),
          h(
            "li",
            {
              key: `installed:${listed.installed}`,
              style: { display: "flex", alignItems: "center", gap: "6px", paddingTop: "8px", fontSize: "12px", opacity: 0.75 },
            },
            h("span", null, `v${listed.installed}`),
            h("span", { style: { fontSize: "11px", padding: "1px 6px", borderRadius: "999px", background: "rgba(148,163,184,0.16)" } }, t("versionsInstalledTag")),
          ),
        ),
      ),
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

  function createToolkitClientController(ctx, connection, settingsTabs = createSettingsTabs()) {
    // Second argument of every component's apply: where its settings page goes.
    const settingsHost = Object.freeze({ registerSettingsTab: (tab) => settingsTabs.register(tab) });
    let components = [];
    let hostIdentity = null;
    let requestNumber = 0;
    let acceptedNumber = 0;
    let acceptedRevision = -1;
    let instanceId = null;
    const retiredInstances = new Set();
    let instanceBarrier = 0;
    let disposed = false;
    const listeners = new Set();
    const defaultOrder = { enabled: false, ids: [] };
    let confirmedOrder = defaultOrder;
    const providerOrder = {
      getSnapshot: () => confirmedOrder,
      // Follow the optional tab's lifetime without loading an inactive factory.
      getSubscriptionRoutes: () => settingsTabs.getSnapshot().find(tab => tab.id === 'subscriptions')?.providerRoutes,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async save(payload) {
        const number = ++requestNumber;
        const result = await connection.rpc.call('/api', 'spig-toolkit.setProviderOrder', payload);
        if (!result?.ok || !result.value?.providerOrder) throw new Error(result?.error?.message ?? 'Provider order unavailable');
        accept(result.value, number);
      },
    };
    const clientForks = new Map();
    let selectorLocaleFork;
    const loadedModules = new Map();
    let lastThinkingActive;
    const addressedPicks = new Map();
    async function selectAddressed(sessionId, selection) {
      const previewHost = instanceId;
      const selector = clientForks.get('subagent-selection');
      if (!selector) throw new Error('Enable Subagent Selection in Spig Toolkit.');
      const { provider, model, reasoningEffort } = selection;
      const payload = { sessionId, scope: 'self', to: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } };
      const call = async (body) => {
        const result = await connection.rpc.call('/api', 'spig-subagent.switch', body);
        if (!result?.ok) throw new Error(result?.error?.message ?? 'Model switch failed');
        return result.value;
      };
      // Supersede previews, not commits. A newer preview must observe the
      // result of any commit already sent for this session on this Host.
      const previous = addressedPicks.get(sessionId);
      const pick = { host: previewHost, commit: previous?.host === previewHost ? previous?.commit : undefined };
      addressedPicks.set(sessionId, pick);
      const assertCurrent = () => {
        if (disposed || previewHost !== instanceId || clientForks.get('subagent-selection') !== selector
          || addressedPicks.get(sessionId) !== pick) {
          throw new DOMException('Model selection preview expired', 'AbortError');
        }
      };
      try {
        if (pick.commit) await pick.commit.catch(() => {});
        assertCurrent();
        const preview = await call(payload);
        assertCurrent();
        if (!preview.count) return;
        pick.commit = call({ ...payload, token: preview.token });
        const result = await pick.commit;
        if (result.changed !== 1) throw new Error('Model switch failed. Check the session and retry.');
      } finally {
        if (addressedPicks.get(sessionId) === pick) addressedPicks.delete(sessionId);
      }
    }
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
      const Slider = needsPicker && thinkingActive ? loadComponent("thinking-provider")?.Slider : undefined;
      const shared = needsPicker ? componentFactories["settings-picker"]?.(require, Slider, nativePicker?.ModelSelect) : undefined;
      const mod = needsPicker ? factory(require, Slider, nativePicker?.ModelSelect, { ...nativePicker, ...shared }) : factory(require);
      loadedModules.set(id, mod);
      return mod;
    };

    const notify = () => {
      for (const listener of listeners) listener(components);
    };

    // Retain ownership until cleanup actually succeeds. A failed disposal is
    // quarantined for this controller's lifetime, never retried on each push.
    const retiring = new Map();
    const retire = (id, fork) => {
      if (!fork || retiring.has(id)) return;
      retiring.set(id, fork);
      const failed = () => console.warn('[spig-dsh-toolkit] client cleanup incomplete; remount blocked', id);
      try {
        const result = fork.dispose();
        if (typeof result?.then !== 'function') {
          retiring.delete(id);
          return;
        }
        Promise.resolve(result).then(() => {
          retiring.delete(id);
          if (!disposed) syncClientForks(components);
        }).catch(failed);
      } catch { failed(); }
    };

    const syncClientForks = (list) => {
      const active = new Set(list.filter(c => c.enabled === true && c.active === true && !c.conflict).map(c => c.id));
      // The subagent renderer depends on Thinking being active: a Thinking
      // toggle flips the cached factory args, so drop the fork and the cached
      // module to remount the section with the other picker.
      const thinkingNow = active.has("thinking-provider");
      if (lastThinkingActive !== undefined && thinkingNow !== lastThinkingActive) {
        for (const id of ["subagent-selection", "compaction-selector"]) {
          const fork = clientForks.get(id);
          clientForks.delete(id);
          retire(id, fork);
          loadedModules.delete(id);
        }
      }
      lastThinkingActive = thinkingNow;
      for (const [id, fork] of clientForks) {
        if (active.has(id)) continue;
        clientForks.delete(id);
        // Archive shares sidebar state between its panels. A new mount must not
        // inherit that state or receive late settings from the previous panels.
        if (id === "archive-manager") loadedModules.delete(id);
        retire(id, fork);
      }
      // Both selectors use one dictionary, but neither owns the other's lifetime.
      if (active.has("subagent-selection") || active.has("compaction-selector")) {
        if (!retiring.has('selector-locale')) selectorLocaleFork ??= ctx.plugin({
          name: "spig-dsh-toolkit:client:selector-locale", inject: ["locale"],
          apply(subCtx) {
            const locales = loadComponent("native-model-picker")?.modelPickerLocales;
            if (locales) subCtx.effect(() => subCtx.locale.register("spig-toolkit.subagent-native-model", locales), "spig-dsh-toolkit: settings native picker locale");
          },
        });
      } else {
        retire('selector-locale', selectorLocaleFork);
        selectorLocaleFork = undefined;
      }
      for (const comp of list) {
        if (active.has(comp.id) && !clientForks.has(comp.id) && !retiring.has(comp.id)) {
          try {
            const mod = loadComponent(comp.id);
            if (mod && typeof mod.apply === "function") {
              const fork = ctx.plugin({
                name: `spig-dsh-toolkit:client:${comp.id}`,
                inject: mod.inject ?? [],
                apply: (subCtx) => comp.id === "thinking-provider"
                  ? (mod.mountSelectorLocale(subCtx), mod.apply(subCtx, { ...settingsHost, sharedLocale: true, selectAddressed, providerOrder }))
                  : mod.apply(subCtx, settingsHost),
              });
              clientForks.set(comp.id, fork);
            }
          } catch (error) {
            console.warn("[spig-dsh-toolkit] failed to mount client component", comp.id, error);
          }
        }
      }
    };

    const accept = (snapshot, number) => {
      if (disposed || !Array.isArray(snapshot?.components)) return;
      const { instanceId: incoming, revision, identity } = snapshot;
      const changed = incoming && incoming !== instanceId;
      if (instanceId && !incoming) return;
      if (changed) {
        // A late RPC cannot undo a newer handshake, even if the old instance
        // had never sent us a snapshot before that handshake.
        if (retiredInstances.has(incoming) || (number !== undefined && number <= instanceBarrier)) return;
        if (instanceId) retiredInstances.add(instanceId);
        instanceId = incoming;
        instanceBarrier = number ?? requestNumber;
        acceptedRevision = -1;
        acceptedNumber = 0;
        hostIdentity = null;
      }
      // Within one instance server revisions order both SSE and RPC. A
      // request issued earlier can actually observe a more recent state.
      if (Number.isSafeInteger(revision)) {
        if (revision < acceptedRevision) return;
        acceptedRevision = revision;
      } else if (acceptedRevision >= 0 || number < acceptedNumber) {
        return;
      }
      if (number !== undefined) {
        acceptedNumber = Math.max(number, acceptedNumber);
        instanceBarrier = Math.max(number, instanceBarrier);
      }
      if (identity && typeof identity === "object") hostIdentity = identity;
      confirmedOrder = snapshot.providerOrder ?? defaultOrder;
      components = snapshot.components;
      syncClientForks(components);
      notify();
    };

    const applyStatus = (snapshot) => {
      if (!snapshot || !Array.isArray(snapshot.components)) return;
      accept(snapshot);
    };

    const refresh = async () => {
      const number = ++requestNumber;
      const res = await connection.rpc.call("/api", "spig-toolkit.status", {});
      if (res && res.ok && Array.isArray(res.value?.components)) {
        accept(res.value, number);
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
        accept(res.value.status, number);
      }
      return res.value;
    };

    const checkVersions = async ({ force = false } = {}) => {
      const res = await connection.rpc.call("/api", "spig-toolkit.checkVersions", { force: Boolean(force) });
      if (!res || !res.ok) {
        throw new Error(res?.error?.message ?? "Failed to check versions");
      }
      return res.value;
    };

    const installVersion = async (version) => {
      const res = await connection.rpc.call("/api", "spig-toolkit.installVersion", { version: String(version) });
      if (!res || !res.ok) {
        const err = new Error(res?.error?.message ?? "Failed to install version");
        err.code = res?.error?.code;
        err.details = res?.error?.details ?? {};
        throw err;
      }
      return res.value;
    };

    const disposeAll = () => {
      disposed = true;
      if (pendingSettingsCleanup) {
        pendingSettingsCleanup();
        pendingSettingsCleanup = null;
      }
      listeners.clear();
      for (const [id, fork] of clientForks) retire(id, fork);
      clientForks.clear();
      retire('selector-locale', selectorLocaleFork);
      selectorLocaleFork = undefined;
    };

    return {
      settingsTabs,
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
      checkVersions,
      installVersion,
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

    // The toolkit owns exactly one Settings entry; component pages are its tabs.
    ctx.slots.inject("settings.section", () => ctx.slots.register({
      name: "settings.section",
      id: "spig-toolkit",
      order: 85,
      label: () => t("nav"),
      inject: () => ({ tabs: controller.settingsTabs, t }),
    }, ToolkitSettingsPage));

    // Component toggles live in Plugins -> Spig DSH Toolkit
    ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
      name: "plugins.bundle.config",
      key: "spig-dsh-toolkit",
      inject: () => ({ controller, t }),
    }, SpigToolkitSection));

    // Versions & GitHub update check live under Plugins -> Spig DSH Toolkit
    ctx.slots.inject("plugins.detail.section", () => ctx.slots.register({
      name: "plugins.detail.section",
      id: "spig-dsh-toolkit-versions",
      order: 10,
      inject: () => ({ controller, t }),
    }, SpigToolkitVersionsSection));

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
        let generation = 0, retryTimer, refreshing = false;
        const onError = () => {
          generation++;
          clearTimeout(retryTimer);
          retryTimer = undefined;
          refreshing = false;
          needsResync = true;
        };
        const resync = async (attempt) => {
          const current = generation;
          refreshing = true;
          try {
            await controller.refresh();
            if (current === generation) needsResync = false;
          } catch {
            if (current !== generation || attempt >= 3) return;
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (current === generation) void resync(attempt + 1);
            }, 500 * 2 ** attempt);
          } finally {
            if (current === generation) refreshing = false;
          }
        };
        const onOpen = () => {
          if (needsResync && !refreshing && retryTimer === undefined) void resync(0);
        };
        source.addEventListener("status", onStatus);
        source.addEventListener("error", onError);
        source.addEventListener("open", onOpen);
        return () => {
          generation++;
          clearTimeout(retryTimer);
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
