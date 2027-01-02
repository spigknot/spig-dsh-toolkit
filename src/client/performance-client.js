/**
 * Spig DSH Toolkit — Performance client component.
 * Bundled into `lib/client.js` by `scripts/build.mjs`.
 *
 * Provides:
 * - Runtime CSS rendering fixes (`chatContentVisibility`,
 *   `sidebarContentVisibility`, `containToolBlocks`) with instant apply and
 *   clean teardown on toggle or component unmount (zero MutationObserver, zero
 *   setInterval).
 * - Settings tab `Performance` with 1-click presets (Recommended / Defaults),
 *   a browser-section master switch, individual per-fix toggles/selectors, and
 *   on-demand environment diagnostics.
 */
function createPerformanceClient(require) {
  const React = require("react");
  const h = React.createElement;
  const { useState, useEffect } = React;
  const NS = "settings.spigPerformance";

  const STYLE_RULES = Object.freeze([
    Object.freeze({
      key: "chatContentVisibility",
      id: "chat-cv",
      css: [
        "[data-chat-flow] { content-visibility: visible !important; contain-intrinsic-size: none !important; }",
        "[data-chat-flow]:not([data-step-process-content]) > [data-slot=\"conversation.chat.flow\"] > [data-chat-flow-key]:not([hidden]):not(:focus-within), [data-chat-flow]:not([data-step-process-content]) > [data-chat-flow-key]:not([hidden]):not(:focus-within) { content-visibility: auto; contain-intrinsic-size: auto 120px; }",
        "[data-chat-flow]:not([data-step-process-content]) > [data-slot=\"conversation.chat.flow\"] > [data-chat-flow-key][data-chat-flow-kind=\"turn-tail\"]:not([hidden]):not(:focus-within), [data-chat-flow]:not([data-step-process-content]) > [data-chat-flow-key][data-chat-flow-kind=\"turn-tail\"]:not([hidden]):not(:focus-within) { contain-intrinsic-size: auto 36px; }",
      ].join("\n"),
    }),
    Object.freeze({
      key: "sidebarContentVisibility",
      id: "sidebar-cv",
      css: "[class*=\"_sidebarCol\"] [role=\"tree\"] [role=\"treeitem\"][data-row-key^=\"session:\"]:not([aria-selected=\"true\"]):not(:focus-within) { content-visibility: auto; contain-intrinsic-size: auto 32px; }",
    }),
    Object.freeze({
      key: "containToolBlocks",
      id: "contain-tools",
      css: "[data-chat-flow] [class*=\"_bodyWrap\"] { contain: layout style; }",
    }),
  ]);

  const DEFAULT_UI = Object.freeze({
    masterEnabled: true,
    chatContentVisibility: false,
    sidebarContentVisibility: false,
    containToolBlocks: false,
  });

  const LOCALES = {
    en: {
      tab: "Performance",
      intro: "Optional rendering and host optimizations. Nothing changes until you turn a fix on or apply the recommended preset.",
      tabsLabel: "Performance sections",
      tabFixes: "Optimizations",
      tabDiagnostics: "Diagnostics",
      summaryTitle: "Quick profile",
      summaryCount: "{active} of {total} optimizations active",
      summaryPaused: "Browser fixes are paused by the master switch (your selections are kept).",
      applyRecommended: "Enable recommended",
      restoreDefaults: "Restore defaults",
      working: "Applying…",
      presetApplied: "Recommended profile applied.",
      presetRestored: "Default settings restored.",
      presetPartial: "Applied with skipped/unavailable items ({count}).",
      uiSectionTitle: "Interface (Browser)",
      uiSectionNote: "Applies immediately without restarting DSH. Disabling the Performance component removes every injected stylesheet cleanly.",
      uiMasterLabel: "Enable browser optimizations",
      uiMasterNote: "Pause or resume all browser fixes below in one click to compare before/after without losing your choices.",
      badgeImmediate: "Instant",
      badgeLive: "Live · no restart",
      badgeReloadService: "Reloads query service",
      badgeOptional: "Optional",
      badgeNotInstalled: "Not installed",
      badgeDisabledPlugin: "Plugin off (zero overhead)",
      badgeUnavailable: "Unavailable",
      chatCvTitle: "Lazy-render chat messages (content-visibility)",
      chatCvImpact: "−14% to −40% open/switch · −49% mobile keyboard",
      chatCvNote: "Skips layout and paint for off-screen conversation items on both Desktop and Mobile, and resets the outer chat column so nested items skip properly.",
      sidebarCvTitle: "Lazy-render sidebar session rows",
      sidebarCvImpact: "Long session lists",
      sidebarCvNote: "Skips off-screen session rows in the workspace sidebar while keeping the active and focused rows fully rendered.",
      containToolsTitle: "Isolate layout in expanded tool cards (contain)",
      containToolsImpact: "Experimental",
      containToolsNote: "Applies CSS layout and style containment on expanded tool bodies to limit reflow propagation when expanding or streaming outputs.",
      hostSectionTitle: "Host & DSH Profile",
      hostSectionNote: "Edits native DSH settings safely via configEditor while preserving all sibling keys. Restoring a default removes the override from cordis.patch.yml.",
      hostUnavailable: "Host configEditor is unavailable on this runtime, so Host profile tweaks are read-only here.",
      inspectorFetchTitle: "Disable Inspector fetch capture outside debugging",
      inspectorFetchImpact: "−57% fetch latency · −76 MiB RSS",
      inspectorFetchNote: "Sets experimental-inspector captureFetch to false live. Turn off anytime you need Inspector to record HTTP requests.",
      inspectorStallsTitle: "Disable Inspector continuous CPU profiler (200 Hz)",
      inspectorStallsImpact: "−50% Host CPU · −59 MiB",
      inspectorStallsNote: "Sets experimental-inspector profileStalls to false live. Turn off anytime you want to capture CPU stall profiles.",
      inspectorStateOff: "capture: off (optimized)",
      inspectorStateOn: "capture: on (default)",
      stallsStateOff: "profiler: off (optimized)",
      stallsStateOn: "profiler: on (default)",
      cacheSizeTitle: "Prepared session cache size (session-query-sqlite)",
      cacheSizeImpact: "29.9 ms → 1.6 ms session switch · ~60 MiB",
      cacheSizeNote: "Raises the Host LRU cache for prepared sessions so alternating between 12–20+ sessions avoids repeated decompression.",
      recentViewsTitle: "Recent session views retained in memory (ui-workspace)",
      recentViewsImpact: "Lower browser RAM",
      recentViewsNote: "Controls how many inactive sessions stay retained in the browser. Lowering to 3 or 5 saves memory on mobile or low-RAM devices.",
      presetTagDefault: "default",
      presetTagRec: "rec.",
      presetTagEco: "eco",
      loadError: "Could not read Performance settings from the Host.",
      saveError: "Could not save the change.",
      errOverridden: "This setting is overridden by a home patch or CLI --patch overlay and cannot be changed here.",
      errNotInstalled: "That DSH plugin is not installed in this profile.",
      errPluginDisabled: "That DSH plugin is currently disabled.",
      errEditorUnavailable: "Host configEditor is unavailable on this runtime.",
      errReadOnly: "Saved UI settings are damaged or from a newer version (read-only). Fix or remove performance-settings.json to save changes.",
      diagIntro: "Runs only when you click Analyze — zero background polling or idle cost.",
      diagRun: "Analyze environment",
      diagRunning: "Analyzing…",
      diagEmpty: "Click Analyze environment to inspect active Host overhead, storage footprint, and heavy optional plugins.",
      diagAdvisoriesTitle: "Findings & recommendations",
      diagNoAdvisories: "No high-priority performance bottlenecks detected in the checked areas.",
      diagStorageTitle: "Local storage footprint",
      diagSessions: "Sessions",
      diagSessionsVal: "{count} files · {total} total · largest {largest}",
      diagSearchDb: "Session search DB",
      diagSearchDbVal: "DB {db} · WAL {wal}",
      diagProjCache: "Projection cache",
      diagPluginsTitle: "Heavy optional plugins detected",
      diagPluginsNone: "No known heavy optional plugins detected as active.",
      sevHigh: "High",
      sevMedium: "Medium",
      sevInfo: "Info",
      adv_inspector_fetch: "experimental-inspector has captureFetch enabled (adds ~135% fetch latency and retains up to ~76 MiB RSS). Disable it in Optimizations when not debugging.",
      adv_inspector_stalls: "experimental-inspector has profileStalls enabled (continuous 200 Hz V8 CPU sampling, ~2× Host CPU). Disable it in Optimizations when not profiling stalls.",
      adv_chat_cv_off: "Lazy-rendering for chat messages (content-visibility) is currently off. Enabling it cuts session open/switch time by 14–40% and mobile keyboard lag by ~49%.",
      adv_cache_small: "preparedSessionCacheSize is {current} (recommended: {recommended}), causing cache thrashing when switching across more than {current} sessions.",
      adv_better_sidebar: "dsh-better-sidebar is active (~3.25 MB client bundle plus a continuous 500 ms layout poll). Keep it only if you rely on its sidebar customizations.",
      adv_stats_active: "experimental-client-ui-stats is active and folds session events in the background even when its panel is closed.",
      adv_search_wal: "session-search.db WAL is {wal}. Note: benchmarks confirmed WAL truncation does not speed up FTS5 search latency — this is disk space only.",
      adv_large_sessions: "Large session history ({count} sessions, {total}). Keeping chat content-visibility and preparedSessionCacheSize ≥ 32 active yields the highest benefit here.",
    },
    "pt-BR": {
      tab: "Performance",
      intro: "Otimizações opcionais de interface e do Host. Nada muda até você ativar um fix ou aplicar o perfil recomendado.",
      tabsLabel: "Seções de Performance",
      tabFixes: "Otimizações",
      tabDiagnostics: "Diagnóstico",
      summaryTitle: "Controle geral",
      summaryCount: "{active} de {total} otimizações ativas",
      summaryPaused: "Os fixes de interface estão pausados pelo interruptor mestre (suas escolhas continuam salvas).",
      applyRecommended: "Ativar recomendados",
      restoreDefaults: "Restaurar padrões",
      working: "Aplicando…",
      presetApplied: "Perfil recomendado aplicado.",
      presetRestored: "Padrões restaurados.",
      presetPartial: "Aplicado com itens ignorados ou indisponíveis ({count}).",
      uiSectionTitle: "Interface (Browser)",
      uiSectionNote: "Efeito imediato, sem reiniciar o DSH. Desligar o componente Performance remove todos os estilos injetados de forma limpa.",
      uiMasterLabel: "Ativar otimizações de interface",
      uiMasterNote: "Pausa ou retoma todos os fixes de browser abaixo em 1 clique para comparar antes/depois sem perder o que você marcou.",
      badgeImmediate: "Imediato",
      badgeLive: "Ao vivo · sem reinício",
      badgeReloadService: "Recarrega serviço de busca",
      badgeOptional: "Opcional",
      badgeNotInstalled: "Não instalado",
      badgeDisabledPlugin: "Plugin desligado (sem custo)",
      badgeUnavailable: "Indisponível",
      chatCvTitle: "Renderização preguiçosa no chat (content-visibility)",
      chatCvImpact: "−14% a −40% abertura/troca · −49% teclado mobile",
      chatCvNote: "Evita layout e pintura de mensagens fora da tela no Desktop e Mobile, e reseta a coluna externa para que os itens individuais sejam pulados corretamente.",
      sidebarCvTitle: "Renderização preguiçosa na sidebar de sessões",
      sidebarCvImpact: "Listas longas de sessões",
      sidebarCvNote: "Pula o layout de linhas fora da tela na árvore de sessões, mantendo sempre renderizadas a sessão ativa e a linha em foco.",
      containToolsTitle: "Isolar layout em blocos de ferramentas expandidos (contain)",
      containToolsImpact: "Experimental",
      containToolsNote: "Aplica contain: layout style nos corpos expandidos de ferramentas para limitar a propagação de reflow durante expansão ou streaming.",
      hostSectionTitle: "Host e Perfil DSH",
      hostSectionNote: "Edita configurações nativas do DSH via configEditor preservando todas as chaves irmãs. Voltar ao padrão remove o override de cordis.patch.yml.",
      hostUnavailable: "O serviço configEditor do Host está indisponível neste runtime; ajustes de perfil ficam somente leitura aqui.",
      inspectorFetchTitle: "Desativar captura de fetch do Inspector fora de depuração",
      inspectorFetchImpact: "−57% latência de fetch · −76 MiB RSS",
      inspectorFetchNote: "Define captureFetch como false ao vivo no experimental-inspector. Desligue este fix sempre que quiser gravar requisições HTTP.",
      inspectorStallsTitle: "Desativar profiler contínuo de CPU (200 Hz)",
      inspectorStallsImpact: "−50% CPU do Host · −59 MiB",
      inspectorStallsNote: "Define profileStalls como false ao vivo no experimental-inspector. Desligue este fix sempre que precisar capturar um trace de stalls.",
      inspectorStateOff: "captura: off (otimizado)",
      inspectorStateOn: "captura: on (padrão)",
      stallsStateOff: "profiler: off (otimizado)",
      stallsStateOn: "profiler: on (padrão)",
      cacheSizeTitle: "Tamanho do cache de sessões preparadas (session-query-sqlite)",
      cacheSizeImpact: "29,9 ms → 1,6 ms na troca · ~60 MiB",
      cacheSizeNote: "Aumenta o cache LRU do Host para evitar descompressão repetida ao alternar entre 12–20+ sessões.",
      recentViewsTitle: "Sessões recentes mantidas em memória (ui-workspace)",
      recentViewsImpact: "Menor RAM no browser",
      recentViewsNote: "Define quantas sessões inativas ficam retidas no navegador. Reduzir para 3 ou 5 economiza RAM no celular ou máquinas mais leves.",
      presetTagDefault: "padrão",
      presetTagRec: "rec.",
      presetTagEco: "econ.",
      loadError: "Não foi possível ler as configurações de Performance do Host.",
      saveError: "Não foi possível salvar a alteração.",
      errOverridden: "Esta configuração está sobrescrita por um home patch ou overlay --patch e não pode ser alterada aqui.",
      errNotInstalled: "Esse plugin do DSH não está instalado neste perfil.",
      errPluginDisabled: "Esse plugin do DSH está desativado no momento.",
      errEditorUnavailable: "O serviço configEditor do Host está indisponível neste runtime.",
      errReadOnly: "O arquivo de preferências de UI está corrompido ou veio de uma versão mais nova (somente leitura). Corrija ou remova performance-settings.json para salvar.",
      diagIntro: "Roda apenas quando você clica em Analisar — zero polling ou custo em segundo plano.",
      diagRun: "Analisar ambiente",
      diagRunning: "Analisando…",
      diagEmpty: "Clique em Analisar ambiente para inspecionar overhead do Host, uso de disco e plugins pesados ativos.",
      diagAdvisoriesTitle: "Achados e recomendações",
      diagNoAdvisories: "Nenhum gargalo prioritário detectado nas áreas verificadas.",
      diagStorageTitle: "Pegada de armazenamento local",
      diagSessions: "Sessões",
      diagSessionsVal: "{count} arquivos · {total} no total · maior {largest}",
      diagSearchDb: "Banco de busca (SQLite)",
      diagSearchDbVal: "DB {db} · WAL {wal}",
      diagProjCache: "Cache de projeções",
      diagPluginsTitle: "Plugins opcionais pesados detectados",
      diagPluginsNone: "Nenhum plugin pesado opcional conhecido foi detectado ativo.",
      sevHigh: "Alto",
      sevMedium: "Médio",
      sevInfo: "Info",
      adv_inspector_fetch: "experimental-inspector está com captureFetch ligado (+135% de latência em fetch e ~76 MiB RSS retidos). Desative na aba Otimizações fora de depuração.",
      adv_inspector_stalls: "experimental-inspector está com profileStalls ligado (profiler V8 contínuo a 200 Hz, ~2× CPU do Host). Desative na aba Otimizações fora de depuração.",
      adv_chat_cv_off: "A renderização preguiçosa no chat (content-visibility) está desligada. Ativá-la reduz em 14–40% a abertura/troca de sessões e em ~49% o atraso do teclado mobile.",
      adv_cache_small: "preparedSessionCacheSize está em {current} (recomendado: {recommended}), gerando thrashing de cache ao alternar entre mais de {current} sessões.",
      adv_better_sidebar: "dsh-better-sidebar está ativo (~3,25 MB de bundle client + poll contínuo de layout a cada 500 ms). Mantenha apenas se depender das personalizações dele.",
      adv_stats_active: "experimental-client-ui-stats está ativo e processa eventos de conversa em segundo plano mesmo com a aba fechada.",
      adv_search_wal: "O WAL de session-search.db está em {wal}. Nota: benchmarks confirmaram que truncar o WAL não acelera buscas FTS5 — é apenas espaço em disco.",
      adv_large_sessions: "Histórico grande de sessões ({count} sessões, {total}). Manter content-visibility no chat e preparedSessionCacheSize ≥ 32 traz o maior ganho neste perfil.",
    },
  };

  function fmt(template, vars = {}) {
    return String(template).replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));
  }

  function formatBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KiB", "MiB", "GiB"];
    let value = bytes;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx += 1;
    }
    return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
  }

  function mapErrorKey(code, fallbackKey) {
    switch (code) {
      case "performance/overridden": return "errOverridden";
      case "performance/not-installed": return "errNotInstalled";
      case "performance/plugin-disabled": return "errPluginDisabled";
      case "performance/config-editor-unavailable": return "errEditorUnavailable";
      case "performance/read-only": return "errReadOnly";
      default: return fallbackKey;
    }
  }

  function createStyleManager() {
    const mounted = new Map();
    const sync = (ui) => {
      if (typeof document === "undefined" || !document.head) return;
      const activeMaster = ui?.masterEnabled !== false;
      for (const rule of STYLE_RULES) {
        const want = activeMaster && ui?.[rule.key] === true;
        const existing = mounted.get(rule.id);
        if (want) {
          if (existing && existing.isConnected) continue;
          const stale = document.querySelector?.(`style[data-spig-perf="${rule.id}"]`);
          if (stale && stale !== existing) stale.remove();
          const tag = document.createElement("style");
          tag.dataset.spigPerf = rule.id;
          tag.textContent = rule.css;
          document.head.appendChild(tag);
          mounted.set(rule.id, tag);
        } else {
          if (existing) {
            existing.remove();
            mounted.delete(rule.id);
          }
          const stale = document.querySelector?.(`style[data-spig-perf="${rule.id}"]`);
          if (stale) stale.remove();
        }
      }
    };
    const dispose = () => {
      for (const tag of mounted.values()) tag.remove();
      mounted.clear();
    };
    return { sync, dispose };
  }

  function createPerformanceController(connection, styles) {
    let snapshot = {
      loaded: false,
      busy: false,
      ui: { ...DEFAULT_UI },
      readOnly: false,
      problem: null,
      host: null,
      diagnostics: null,
      diagLoading: false,
      notice: null,
      error: null,
    };
    let queue = Promise.resolve();
    let stateVersion = 0;
    let disposed = false;
    const listeners = new Set();
    const emit = () => {
      for (const listener of [...listeners]) listener();
    };
    const publish = (patch) => {
      if (disposed) return;
      snapshot = { ...snapshot, ...patch };
      styles.sync(snapshot.ui);
      emit();
    };

    const enqueue = (task) => {
      const run = queue.catch(() => {}).then(task);
      queue = run.catch(() => {});
      return run;
    };

    const callRpc = async (endpoint, payload) => {
      const res = await connection.rpc.call("/api", `spig-performance.${endpoint}`, payload);
      if (!res?.ok) {
        const err = new Error(res?.error?.message ?? endpoint);
        err.code = res?.error?.code;
        throw err;
      }
      return res.value;
    };

    const load = () => enqueue(async () => {
      if (disposed) return false;
      try {
        const value = await callRpc("status", {});
        publish({
          loaded: true,
          busy: false,
          ui: { ...DEFAULT_UI, ...(value?.ui ?? {}) },
          readOnly: Boolean(value?.readOnly),
          problem: value?.problem ?? null,
          host: value?.host ?? null,
          error: null,
        });
        return true;
      } catch (err) {
        publish({ loaded: true, busy: false, error: mapErrorKey(err?.code, "loadError") });
        return false;
      }
    });

    const updateUi = (patch) => enqueue(async () => {
      if (disposed) return false;
      stateVersion += 1;
      publish({ busy: true, error: null, notice: null });
      try {
        const value = await callRpc("updateUi", patch);
        publish({
          loaded: true,
          busy: false,
          ui: { ...DEFAULT_UI, ...(value?.ui ?? {}) },
          readOnly: Boolean(value?.readOnly),
          problem: value?.problem ?? null,
          host: value?.host ?? snapshot.host,
          error: null,
        });
        return true;
      } catch (err) {
        publish({ busy: false, error: mapErrorKey(err?.code, "saveError") });
        return false;
      }
    });

    const updateHost = (patch) => enqueue(async () => {
      if (disposed) return false;
      stateVersion += 1;
      publish({ busy: true, error: null, notice: null });
      try {
        const value = await callRpc("updateHost", patch);
        publish({
          loaded: true,
          busy: false,
          ui: { ...DEFAULT_UI, ...(value?.ui ?? snapshot.ui) },
          readOnly: Boolean(value?.readOnly),
          problem: value?.problem ?? null,
          host: value?.host ?? snapshot.host,
          error: null,
        });
        return true;
      } catch (err) {
        publish({ busy: false, error: mapErrorKey(err?.code, "saveError") });
        return false;
      }
    });

    const applyPreset = (preset) => enqueue(async () => {
      if (disposed) return false;
      stateVersion += 1;
      publish({ busy: true, error: null, notice: null });
      try {
        const value = await callRpc("applyPreset", { preset });
        const outcomes = Object.values(value?.results ?? {});
        const nonApplied = outcomes.filter((item) => item?.status !== "applied").length + (value?.uiError ? 1 : 0);
        const notice = nonApplied > 0
          ? { key: "presetPartial", vars: { count: nonApplied } }
          : { key: preset === "recommended" ? "presetApplied" : "presetRestored", vars: {} };
        publish({
          loaded: true,
          busy: false,
          ui: { ...DEFAULT_UI, ...(value?.ui ?? snapshot.ui) },
          readOnly: Boolean(value?.readOnly),
          problem: value?.problem ?? null,
          host: value?.host ?? snapshot.host,
          notice,
          error: value?.uiError ? mapErrorKey(value.uiError, "saveError") : null,
        });
        return true;
      } catch (err) {
        publish({ busy: false, error: mapErrorKey(err?.code, "saveError") });
        return false;
      }
    });

    const loadDiagnostics = async () => {
      if (disposed || snapshot.diagLoading) return false;
      const startVersion = stateVersion;
      publish({ diagLoading: true, error: null });
      try {
        const value = await callRpc("diagnostics", {});
        const patch = {
          diagLoading: false,
          diagnostics: value?.diagnostics ?? null,
          error: null,
        };
        // Never overwrite ui/host with pre-collect status if a toggle ran while
        // diagnostics was in flight.
        if (!snapshot.loaded && stateVersion === startVersion) {
          patch.loaded = true;
          patch.ui = { ...DEFAULT_UI, ...(value?.ui ?? snapshot.ui) };
          patch.readOnly = Boolean(value?.readOnly);
          patch.problem = value?.problem ?? null;
          patch.host = value?.host ?? snapshot.host;
        }
        publish(patch);
        return true;
      } catch (err) {
        publish({ diagLoading: false, error: mapErrorKey(err?.code, "loadError") });
        return false;
      }
    };

    const dispose = () => {
      disposed = true;
      listeners.clear();
      styles.dispose();
    };

    return {
      getSnapshot: () => snapshot,
      subscribe(fn) {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      load,
      updateUi,
      updateHost,
      applyPreset,
      loadDiagnostics,
      dispose,
    };
  }

  const cardStyle = {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    padding: "14px 16px",
    border: "0.5px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.25))",
    borderRadius: "10px",
    minWidth: 0,
  };
  const mutedStyle = {
    margin: 0,
    fontSize: "12px",
    lineHeight: "18px",
    color: "var(--dsw-alias-label-secondary, rgba(148,163,184,0.85))",
  };
  const alertStyle = {
    margin: 0,
    padding: "8px 10px",
    borderRadius: "8px",
    fontSize: "12px",
    lineHeight: "18px",
    background: "rgba(239,68,68,0.12)",
    border: "1px solid rgba(239,68,68,0.32)",
    color: "var(--dsw-alias-state-error-primary, #ef4444)",
  };
  const noticeStyle = {
    margin: 0,
    padding: "8px 10px",
    borderRadius: "8px",
    fontSize: "12px",
    lineHeight: "18px",
    background: "rgba(56,189,248,0.12)",
    border: "1px solid rgba(56,189,248,0.32)",
    color: "inherit",
  };

  function Switch({ checked, disabled, label, dataAttr, onChange }) {
    return h("button", {
      type: "button",
      role: "switch",
      "aria-checked": Boolean(checked),
      "aria-label": label,
      disabled: Boolean(disabled),
      ...(dataAttr ? { [dataAttr.name]: dataAttr.value } : {}),
      onClick: () => !disabled && onChange(!checked),
      style: {
        display: "inline-flex",
        alignItems: "center",
        flexShrink: 0,
        width: "44px",
        height: "24px",
        padding: "2px",
        borderRadius: "999px",
        border: "1px solid var(--dsh-border, rgba(148,163,184,0.35))",
        background: checked ? "var(--dsh-accent, #38bdf8)" : "var(--dsh-surface-muted, rgba(148,163,184,0.22))",
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.55 : 1,
        transition: "background 150ms ease",
      },
    }, h("span", {
      style: {
        display: "block",
        width: "18px",
        height: "18px",
        borderRadius: "50%",
        background: "#ffffff",
        boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
        transform: checked ? "translateX(20px)" : "none",
        transition: "transform 150ms ease",
      },
    }));
  }

  function Badge({ text, tone = "neutral" }) {
    const palette = {
      neutral: { bg: "rgba(148,163,184,0.16)", color: "var(--dsw-alias-label-secondary, #94a3b8)" },
      accent: { bg: "rgba(56,189,248,0.16)", color: "var(--dsh-accent, #38bdf8)" },
      success: { bg: "rgba(34,197,94,0.16)", color: "#22c55e" },
      warn: { bg: "rgba(245,158,11,0.16)", color: "#f59e0b" },
      danger: { bg: "rgba(239,68,68,0.16)", color: "#ef4444" },
    }[tone] ?? { bg: "rgba(148,163,184,0.16)", color: "inherit" };
    return h("span", {
      style: {
        display: "inline-block",
        fontSize: "11px",
        fontWeight: 600,
        padding: "1px 7px",
        borderRadius: "999px",
        background: palette.bg,
        color: palette.color,
        whiteSpace: "nowrap",
      },
    }, text);
  }

  function actionButton(label, onClick, { primary = false, disabled = false, dataAttr } = {}) {
    return h("button", {
      type: "button",
      disabled,
      onClick,
      ...(dataAttr ? { [dataAttr.name]: dataAttr.value } : {}),
      style: {
        padding: "6px 12px",
        borderRadius: "8px",
        border: primary ? "1px solid var(--dsh-accent, #38bdf8)" : "1px solid var(--dsw-alias-border-l3, rgba(148,163,184,0.3))",
        background: primary ? "var(--dsh-accent, #38bdf8)" : "transparent",
        color: primary ? "#0b1120" : "inherit",
        fontSize: "12px",
        fontWeight: primary ? 600 : 500,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.55 : 1,
        whiteSpace: "nowrap",
      },
    }, label);
  }

  function countActiveOptimizations(ui, host) {
    let active = 0;
    let total = 3;
    const uiOn = ui?.masterEnabled !== false;
    if (uiOn && ui?.chatContentVisibility) active += 1;
    if (uiOn && ui?.sidebarContentVisibility) active += 1;
    if (uiOn && ui?.containToolBlocks) active += 1;
    const targets = host?.targets ?? {};
    if (targets.inspectorCaptureFetch?.active) {
      total += 1;
      if (targets.inspectorCaptureFetch.live === false) active += 1;
    }
    if (targets.inspectorProfileStalls?.active) {
      total += 1;
      if (targets.inspectorProfileStalls.live === false) active += 1;
    }
    if (targets.preparedSessionCacheSize?.active) {
      total += 1;
      if (typeof targets.preparedSessionCacheSize.live === "number" && targets.preparedSessionCacheSize.live >= 16) active += 1;
    }
    return { active, total };
  }

  function advisoryMessage(adv, t) {
    const m = adv.metrics ?? {};
    switch (adv.id) {
      case "inspector-capture-fetch-on": return t("adv_inspector_fetch");
      case "inspector-profile-stalls-on": return t("adv_inspector_stalls");
      case "chat-cv-off": return t("adv_chat_cv_off");
      case "session-cache-small": return fmt(t("adv_cache_small"), { current: m.current ?? 5, recommended: m.recommended ?? 32 });
      case "better-sidebar-active": return t("adv_better_sidebar");
      case "stats-active": return t("adv_stats_active");
      case "search-wal-large": return fmt(t("adv_search_wal"), { wal: formatBytes(m.walBytes ?? 0) });
      case "large-session-store": return fmt(t("adv_large_sessions"), { count: m.count ?? 0, total: formatBytes(m.totalBytes ?? 0) });
      default: return adv.id;
    }
  }

  function PerformanceSettingsPage({ controller, t }) {
    const [state, setState] = useState(controller.getSnapshot());
    const [subTab, setSubTab] = useState("fixes");

    useEffect(() => {
      const stop = controller.subscribe(() => setState(controller.getSnapshot()));
      void controller.load();
      return stop;
    }, [controller]);

    const ui = state.ui ?? DEFAULT_UI;
    const host = state.host;
    const targets = host?.targets ?? {};
    const counts = countActiveOptimizations(ui, host);
    const uiPaused = ui.masterEnabled === false;

    const subTabBar = h("div", {
      role: "tablist",
      "aria-label": t("tabsLabel"),
      style: { display: "flex", flexWrap: "wrap", gap: "6px" },
    }, ...[["fixes", t("tabFixes")], ["diagnostics", t("tabDiagnostics")]].map(([id, label]) => h("button", {
      key: id,
      type: "button",
      role: "tab",
      id: `spig-perf-tab-${id}`,
      "aria-controls": `spig-perf-panel-${id}`,
      "aria-selected": subTab === id,
      "data-spig-perf-subtab": id,
      onClick: () => setSubTab(id),
      style: {
        padding: "5px 11px",
        borderRadius: "6px",
        border: subTab === id
          ? "1px solid var(--dsh-accent, #38bdf8)"
          : "0.5px solid var(--dsw-alias-border-l3, rgba(148,163,184,0.3))",
        background: subTab === id ? "rgba(56,189,248,0.14)" : "transparent",
        color: "inherit",
        fontSize: "12px",
        fontWeight: subTab === id ? 600 : 400,
        cursor: "pointer",
      },
    }, label)));

    const toggleRow = ({ id, title, note, badges, checked, disabled, onChange, dataAttr, dimmed = false }) => h("div", {
      key: id,
      "data-spig-perf-item": id,
      style: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "14px",
        paddingTop: "10px",
        borderTop: "0.5px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.18))",
        opacity: dimmed ? 0.6 : 1,
        minWidth: 0,
      },
    },
      h("div", { style: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: "1 1 auto" } },
        h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" } },
          h("strong", { style: { fontSize: "13px", fontWeight: 600 } }, title),
          ...(badges ?? []).map((b, i) => h(Badge, { key: i, text: b.text, tone: b.tone })),
        ),
        h("p", { style: mutedStyle }, note),
      ),
      h(Switch, { checked, disabled, label: title, dataAttr, onChange }),
    );

    const hostReasonBadge = (target) => {
      if (!target) return { text: t("badgeUnavailable"), tone: "neutral" };
      if (target.reason === "not-installed") return { text: t("badgeNotInstalled"), tone: "neutral" };
      if (target.reason === "plugin-disabled") return { text: t("badgeDisabledPlugin"), tone: "success" };
      if (!target.available) return { text: t("badgeUnavailable"), tone: "neutral" };
      return null;
    };

    const segmentedRow = ({ id, title, note, impact, target, targetKey, optionLabel }) => {
      const reasonBadge = hostReasonBadge(target);
      const presets = target?.presets ?? [];
      const currentVal = target?.live ?? target?.configured;
      const disabled = state.busy || !target?.available;
      return h("div", {
        key: id,
        "data-spig-perf-item": id,
        style: {
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          paddingTop: "10px",
          borderTop: "0.5px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.18))",
          minWidth: 0,
        },
      },
        h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" } },
          h("strong", { style: { fontSize: "13px", fontWeight: 600 } }, title),
          h(Badge, { text: target?.volatile ? t("badgeLive") : t("badgeReloadService"), tone: target?.volatile ? "accent" : "neutral" }),
          impact && h(Badge, { text: impact, tone: "success" }),
          reasonBadge && h(Badge, reasonBadge),
        ),
        h("p", { style: mutedStyle }, note),
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
          ...presets.map((val) => {
            const selected = currentVal === val;
            return h("button", {
              key: String(val),
              type: "button",
              disabled,
              "aria-pressed": selected,
              "data-spig-perf-choice": `${targetKey}:${val}`,
              onClick: () => void controller.updateHost({ [targetKey]: val }),
              style: {
                padding: "4px 10px",
                borderRadius: "6px",
                border: selected
                  ? "1px solid var(--dsh-accent, #38bdf8)"
                  : "1px solid var(--dsw-alias-border-l3, rgba(148,163,184,0.3))",
                background: selected ? "rgba(56,189,248,0.16)" : "transparent",
                color: "inherit",
                fontSize: "12px",
                fontWeight: selected ? 600 : 400,
                cursor: disabled ? "not-allowed" : "pointer",
                opacity: disabled ? 0.55 : 1,
              },
            }, optionLabel(val));
          }),
        ),
      );
    };

    const renderFixes = () => {
      const fetchTarget = targets.inspectorCaptureFetch;
      const stallsTarget = targets.inspectorProfileStalls;
      const fetchReason = hostReasonBadge(fetchTarget);
      const stallsReason = hostReasonBadge(stallsTarget);
      const fetchOptimized = Boolean(fetchTarget?.available && fetchTarget.live === false);
      const stallsOptimized = Boolean(stallsTarget?.available && stallsTarget.live === false);

      return [
        h("section", { key: "summary", style: cardStyle, "data-spig-perf-summary": "" },
          h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "10px" } },
            h("div", { style: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 } },
              h("strong", { style: { fontSize: "14px", fontWeight: 600 } }, t("summaryTitle")),
              h("p", { style: mutedStyle }, fmt(t("summaryCount"), counts)),
            ),
            h("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px" } },
              actionButton(state.busy ? t("working") : t("applyRecommended"), () => void controller.applyPreset("recommended"), {
                primary: true,
                disabled: state.busy,
                dataAttr: { name: "data-spig-perf-preset", value: "recommended" },
              }),
              actionButton(t("restoreDefaults"), () => void controller.applyPreset("defaults"), {
                disabled: state.busy,
                dataAttr: { name: "data-spig-perf-preset", value: "defaults" },
              }),
            ),
          ),
          uiPaused && h("p", { role: "status", style: mutedStyle }, t("summaryPaused")),
          state.notice && h("p", { role: "status", style: noticeStyle }, fmt(t(state.notice.key), state.notice.vars)),
        ),

        h("section", { key: "ui", style: cardStyle, "data-spig-perf-section": "ui" },
          h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "14px", minWidth: 0 } },
            h("div", { style: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: "1 1 auto" } },
              h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" } },
                h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("uiSectionTitle")),
                h(Badge, { text: t("badgeImmediate"), tone: "accent" }),
              ),
              h("p", { style: mutedStyle }, t("uiSectionNote")),
            ),
            h(Switch, {
              checked: ui.masterEnabled !== false,
              disabled: state.busy || state.readOnly,
              label: t("uiMasterLabel"),
              dataAttr: { name: "data-spig-perf-toggle", value: "masterEnabled" },
              onChange: (next) => void controller.updateUi({ masterEnabled: next }),
            }),
          ),
          h("p", { style: mutedStyle }, t("uiMasterNote")),
          state.readOnly && h("p", { role: "alert", style: alertStyle }, t("errReadOnly")),
          toggleRow({
            id: "chatContentVisibility",
            title: t("chatCvTitle"),
            note: t("chatCvNote"),
            badges: [{ text: t("chatCvImpact"), tone: "success" }],
            checked: ui.chatContentVisibility,
            disabled: state.busy || state.readOnly,
            dimmed: uiPaused,
            dataAttr: { name: "data-spig-perf-toggle", value: "chatContentVisibility" },
            onChange: (next) => void controller.updateUi({ chatContentVisibility: next }),
          }),
          toggleRow({
            id: "sidebarContentVisibility",
            title: t("sidebarCvTitle"),
            note: t("sidebarCvNote"),
            badges: [{ text: t("sidebarCvImpact"), tone: "accent" }],
            checked: ui.sidebarContentVisibility,
            disabled: state.busy || state.readOnly,
            dimmed: uiPaused,
            dataAttr: { name: "data-spig-perf-toggle", value: "sidebarContentVisibility" },
            onChange: (next) => void controller.updateUi({ sidebarContentVisibility: next }),
          }),
          toggleRow({
            id: "containToolBlocks",
            title: t("containToolsTitle"),
            note: t("containToolsNote"),
            badges: [{ text: t("containToolsImpact"), tone: "neutral" }, { text: t("badgeOptional"), tone: "neutral" }],
            checked: ui.containToolBlocks,
            disabled: state.busy || state.readOnly,
            dimmed: uiPaused,
            dataAttr: { name: "data-spig-perf-toggle", value: "containToolBlocks" },
            onChange: (next) => void controller.updateUi({ containToolBlocks: next }),
          }),
        ),

        h("section", { key: "host", style: cardStyle, "data-spig-perf-section": "host" },
          h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } },
            h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("hostSectionTitle")),
            h("p", { style: mutedStyle }, t("hostSectionNote")),
          ),
          host && !host.available && h("p", { role: "status", style: mutedStyle }, t("hostUnavailable")),
          toggleRow({
            id: "inspectorCaptureFetch",
            title: t("inspectorFetchTitle"),
            note: t("inspectorFetchNote"),
            badges: [
              { text: t("badgeLive"), tone: "accent" },
              { text: t("inspectorFetchImpact"), tone: "success" },
              fetchReason ?? { text: t(fetchOptimized ? "inspectorStateOff" : "inspectorStateOn"), tone: fetchOptimized ? "success" : "warn" },
            ],
            checked: fetchOptimized,
            disabled: state.busy || !fetchTarget?.available,
            dataAttr: { name: "data-spig-perf-host", value: "inspectorCaptureFetch" },
            onChange: (disableCapture) => void controller.updateHost({ inspectorCaptureFetch: !disableCapture }),
          }),
          toggleRow({
            id: "inspectorProfileStalls",
            title: t("inspectorStallsTitle"),
            note: t("inspectorStallsNote"),
            badges: [
              { text: t("badgeLive"), tone: "accent" },
              { text: t("inspectorStallsImpact"), tone: "success" },
              stallsReason ?? { text: t(stallsOptimized ? "stallsStateOff" : "stallsStateOn"), tone: stallsOptimized ? "success" : "warn" },
            ],
            checked: stallsOptimized,
            disabled: state.busy || !stallsTarget?.available,
            dataAttr: { name: "data-spig-perf-host", value: "inspectorProfileStalls" },
            onChange: (disableProfiler) => void controller.updateHost({ inspectorProfileStalls: !disableProfiler }),
          }),
          segmentedRow({
            id: "preparedSessionCacheSize",
            title: t("cacheSizeTitle"),
            note: t("cacheSizeNote"),
            impact: t("cacheSizeImpact"),
            target: targets.preparedSessionCacheSize,
            targetKey: "preparedSessionCacheSize",
            optionLabel: (v) => v === 5 ? `${v} (${t("presetTagDefault")})` : (v === 32 ? `${v} (${t("presetTagRec")})` : String(v)),
          }),
          segmentedRow({
            id: "recentViewLimit",
            title: t("recentViewsTitle"),
            note: t("recentViewsNote"),
            impact: t("recentViewsImpact"),
            target: targets.recentViewLimit,
            targetKey: "recentViewLimit",
            optionLabel: (v) => v === 3 ? `${v} (${t("presetTagEco")})` : (v === 10 ? `${v} (${t("presetTagDefault")})` : String(v)),
          }),
        ),
      ];
    };

    const renderDiagnostics = () => {
      const diag = state.diagnostics;
      return [
        h("section", { key: "diag-head", style: cardStyle },
          h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "10px" } },
            h("p", { style: mutedStyle }, t("diagIntro")),
            actionButton(state.diagLoading ? t("diagRunning") : t("diagRun"), () => void controller.loadDiagnostics(), {
              primary: true,
              disabled: state.diagLoading,
              dataAttr: { name: "data-spig-perf-diag-run", value: "1" },
            }),
          ),
          !diag && h("p", { style: mutedStyle }, t("diagEmpty")),
        ),
        diag && h("section", { key: "diag-adv", style: cardStyle },
          h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("diagAdvisoriesTitle")),
          diag.advisories.length === 0
            ? h("p", { style: mutedStyle }, t("diagNoAdvisories"))
            : h("ul", { style: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "8px" } },
              ...diag.advisories.map((adv) => h("li", {
                key: adv.id,
                style: { display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "12px", lineHeight: "18px" },
              },
                h(Badge, {
                  text: t(adv.severity === "high" ? "sevHigh" : (adv.severity === "medium" ? "sevMedium" : "sevInfo")),
                  tone: adv.severity === "high" ? "danger" : (adv.severity === "medium" ? "warn" : "accent"),
                }),
                h("span", null, advisoryMessage(adv, t)),
              )),
            ),
        ),
        diag && h("section", { key: "diag-storage", style: cardStyle },
          h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("diagStorageTitle")),
          h("div", { style: { display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", gap: "6px 14px", fontSize: "12px" } },
            h("strong", null, t("diagSessions")),
            h("span", null, fmt(t("diagSessionsVal"), {
              count: diag.storage.sessions.count,
              total: formatBytes(diag.storage.sessions.totalBytes),
              largest: formatBytes(diag.storage.sessions.largestBytes),
            })),
            h("strong", null, t("diagSearchDb")),
            h("span", null, fmt(t("diagSearchDbVal"), {
              db: formatBytes(diag.storage.searchDb.dbBytes),
              wal: formatBytes(diag.storage.searchDb.walBytes),
            })),
            h("strong", null, t("diagProjCache")),
            h("span", null, formatBytes(diag.storage.projCacheBytes)),
          ),
        ),
        diag && h("section", { key: "diag-plugins", style: cardStyle },
          h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("diagPluginsTitle")),
          diag.heavyPlugins.length === 0
            ? h("p", { style: mutedStyle }, t("diagPluginsNone"))
            : h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
              ...diag.heavyPlugins.map((id) => h(Badge, { key: id, text: id, tone: "warn" })),
            ),
        ),
      ];
    };

    return h("div", {
      "data-spig-performance-settings": "",
      style: { display: "flex", flexDirection: "column", gap: "12px", maxWidth: "760px", minWidth: 0, fontSize: "13px" },
    },
      h("p", { style: mutedStyle }, t("intro")),
      state.error && h("p", { role: "alert", style: alertStyle }, t(state.error)),
      subTabBar,
      h("div", {
        key: subTab,
        role: "tabpanel",
        id: `spig-perf-panel-${subTab}`,
        "aria-labelledby": `spig-perf-tab-${subTab}`,
        style: { display: "flex", flexDirection: "column", gap: "12px", minWidth: 0 },
      }, ...(subTab === "fixes" ? renderFixes() : renderDiagnostics())),
    );
  }

  return {
    name: "spig-dsh-toolkit:performance",
    inject: ["connection", "locale"],
    apply(ctx, settingsHost) {
      ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit:performance: locales");
      const t = ctx.locale.bind(NS);
      const connection = ctx.get("connection");
      const styles = createStyleManager();
      const controller = createPerformanceController(connection, styles);
      ctx.effect(() => {
        void controller.load();
        return () => controller.dispose();
      }, "spig-dsh-toolkit:performance: runtime");
      if (settingsHost && typeof settingsHost.registerSettingsTab === "function") {
        ctx.effect(
          () => settingsHost.registerSettingsTab({
            id: "performance",
            order: 75,
            label: () => t("tab"),
            component: PerformanceSettingsPage,
            inject: () => ({ controller, t }),
          }),
          "spig-dsh-toolkit:performance: settings tab",
        );
      }
    },
  };
}
