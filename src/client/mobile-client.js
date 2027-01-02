/**
 * Spig DSH Toolkit — Mobile component client entrypoint.
 * Inlined inside a `scoped-factory` IIFE by `scripts/build.mjs` after:
 *   locales.js, styles-{base,layout,compat,misc}.js, platform.js, core.js,
 *   components.js, effects-{shell,gestures,composer,compat}.js.
 *
 * Self-contained: zero references to any other toolkit component.
 * 100% English locales; no footer gear; safe-area variables
 * (`--dsha-safe-area-inset-*`) applied across all styles and native controls.
 */
function createMobileClient(require) {
  const MOBILE_SWAP_RESTORE_MS = 10_000;
  const MOBILE_STYLE_PLUGIN = "spig-dsh-toolkit-mobile";
  const MOBILE_STYLE_GUARD_ID = "spig-dsh-toolkit/mobile-desktop-guard.css";
  const MOBILE_STYLE_PROPS_ID = "spig-dsh-toolkit/mobile-properties.css";
  const MOBILE_STYLE_CSS_ID = "spig-dsh-toolkit/mobile.css";
  const MOBILE_STYLE_VIEWPORT_ID = "spig-dsh-toolkit/mobile-viewport.css";
  const MOBILE_CSS = [
    MOBILE_STYLE_BASE,
    MOBILE_STYLE_LAYOUT,
    MOBILE_STYLE_COMPAT,
    MOBILE_STYLE_MISC,
  ].join("\n\n");
  const MOBILE_TABLET_CSS = [
    MOBILE_STYLE_BASE,
    MOBILE_STYLE_MISC,
  ].join("\n\n");

  function mobileConversationScrollers() {
    if (typeof document === "undefined") return [];
    return [...document.querySelectorAll('[data-conversation-scroll], [data-mobile-nav="frame"] [class*="scrollBody"]')];
  }

  function createScrollPreserver() {
    const scrollState = new WeakMap();
    let lastScroll;
    return {
      remember() {
        if (typeof location === "undefined") return;
        for (const element of mobileConversationScrollers()) {
          if (element.scrollTop > 0) {
            const saved = { top: element.scrollTop, savedAt: Date.now(), url: location.href };
            scrollState.set(element, saved);
            lastScroll = saved;
          } else {
            scrollState.delete(element);
          }
        }
      },
      restore() {
        if (typeof location === "undefined" || typeof requestAnimationFrame !== "function") return;
        for (const element of mobileConversationScrollers()) {
          const saved = scrollState.get(element);
          scrollState.delete(element);
          if (!saved || Date.now() - saved.savedAt > MOBILE_SWAP_RESTORE_MS || saved.url !== location.href) continue;
          requestAnimationFrame(() => {
            if (element.isConnected && saved.url === location.href
              && Date.now() - saved.savedAt <= MOBILE_SWAP_RESTORE_MS && element.scrollTop === 0) {
              element.scrollTop = saved.top;
            }
          });
        }
        const saved = lastScroll;
        if (saved === undefined) return;
        let tries = 0;
        const attempt = () => {
          tries += 1;
          if (saved.url !== location.href || Date.now() - saved.savedAt > MOBILE_SWAP_RESTORE_MS) return;
          const element = document.querySelector('[data-conversation-scroll]')
            ?? document.querySelector('[data-mobile-nav="frame"] [data-phase] [class*="scrollBody"]');
          if (element !== null && element.scrollTop === 0 && element.scrollHeight >= saved.top + element.clientHeight) {
            element.scrollTop = saved.top;
            return;
          }
          if (tries < 30) requestAnimationFrame(attempt);
        };
        requestAnimationFrame(attempt);
      },
    };
  }

  const MOBILE_SETTINGS_NS = "settings.spigMobile";
  const MOBILE_HTTP_COMPRESSION_URL = "/api/mobile-nav.http-compression";
  const MOBILE_SETTINGS_LOCALES = {
    en: {
      intro: "Mobile component and host HTTP traffic settings.",
      httpCompressionTitle: "HTTP compression (gzip)",
      httpCompressionDesc: "Uses native DSH Host gzip compression for HTTP responses (1 KiB or larger). Recommended for remote or mobile access; turn it off when running DSH locally on Android to save CPU and battery.",
      hostStatusLabel: "Running host:",
      savedStatusLabel: "Saved in profile:",
      statusOn: "Active",
      statusOff: "Inactive",
      statusEnabled: "On",
      statusDisabled: "Off",
      statusUnknown: "Unknown",
      loading: "Loading...",
      saving: "Saving...",
      refresh: "Refresh",
      restartNotice: "Setting saved. Restart DSH for this change to take effect.",
      unavailable: "Could not edit the active DSH profile configuration from this host.",
      loadError: "Could not read the current HTTP compression status from the host.",
      saveError: "Could not save the HTTP compression change.",
    },
    "pt-BR": {
      intro: "Configurações do componente Mobile e do tráfego HTTP do host.",
      httpCompressionTitle: "Compressão HTTP (gzip)",
      httpCompressionDesc: "Usa a compressão gzip nativa do Host DSH nas respostas HTTP (1 KiB ou mais). Recomendada para acesso remoto ou celular; desligue ao rodar o DSH localmente no Android para economizar CPU e bateria.",
      hostStatusLabel: "Host em execução:",
      savedStatusLabel: "Salvo no perfil:",
      statusOn: "Ativa",
      statusOff: "Inativa",
      statusEnabled: "Ligada",
      statusDisabled: "Desligada",
      statusUnknown: "Desconhecido",
      loading: "Carregando...",
      saving: "Salvando...",
      refresh: "Atualizar",
      restartNotice: "Configuração salva. Reinicie o DSH para que a mudança entre em vigor.",
      unavailable: "Não foi possível editar a configuração do perfil ativo do DSH neste host.",
      loadError: "Não foi possível ler o estado atual da compressão HTTP no host.",
      saveError: "Não foi possível salvar a alteração de compressão HTTP.",
    },
  };
  MOBILE_SETTINGS_LOCALES.pt = MOBILE_SETTINGS_LOCALES["pt-BR"];

  function resolveSettingsReact() {
    try {
      if (typeof require === "function") {
        const mod = require("react");
        if (mod && typeof mod.createElement === "function") return mod;
      }
    } catch {}
    if (typeof componentsReact === "function") {
      const mod = componentsReact();
      if (mod && typeof mod.createElement === "function") return mod;
    }
    return globalThis.React ?? null;
  }

  function MobileSettingsSwitch({ checked, disabled, label, onChange }) {
    const React = resolveSettingsReact();
    if (!React) return null;
    const h = React.createElement;
    return h("button", {
      type: "button",
      role: "switch",
      "aria-checked": Boolean(checked),
      "aria-label": label,
      "data-spig-mobile-http-compression": "1",
      disabled,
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
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.6 : 1,
        transition: "background 150ms ease",
      },
    }, h("span", {
      style: {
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

  function MobileSettingsPage({ t }) {
    const React = resolveSettingsReact();
    if (!React) return null;
    const h = React.createElement;
    const translate = typeof t === "function" ? t : makeEnglishTranslator(MOBILE_SETTINGS_LOCALES.en);
    const [state, setState] = React.useState({
      loading: true,
      saving: false,
      error: null,
      data: null,
      justSaved: false,
    });
    const mountedRef = React.useRef(true);

    const load = React.useCallback(async () => {
      setState((prev) => ({ ...prev, loading: true, error: null }));
      try {
        const fetchFn = globalThis.fetch;
        if (typeof fetchFn !== "function") throw new Error("fetch unavailable");
        const res = await fetchFn(MOBILE_HTTP_COMPRESSION_URL, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!mountedRef.current) return;
        setState((prev) => ({
          loading: false,
          saving: false,
          error: null,
          data,
          justSaved: prev.justSaved && (data?.active === null || data?.configured !== data?.active),
        }));
      } catch {
        if (!mountedRef.current) return;
        setState((prev) => ({ ...prev, loading: false, saving: false, error: "loadError" }));
      }
    }, []);

    React.useEffect(() => {
      mountedRef.current = true;
      load();
      return () => { mountedRef.current = false; };
    }, [load]);

    const handleToggle = React.useCallback(async (nextEnabled) => {
      setState((prev) => ({ ...prev, saving: true, error: null }));
      try {
        const fetchFn = globalThis.fetch;
        if (typeof fetchFn !== "function") throw new Error("fetch unavailable");
        const res = await fetchFn(MOBILE_HTTP_COMPRESSION_URL, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: Boolean(nextEnabled) }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!mountedRef.current) return;
        setState({
          loading: false,
          saving: false,
          error: null,
          data,
          justSaved: data?.active === null ? true : data?.configured !== data?.active,
        });
      } catch {
        if (!mountedRef.current) return;
        setState((prev) => ({ ...prev, saving: false, error: "saveError" }));
      }
    }, []);

    const data = state.data;
    const checked = data?.configured === true;
    const disabled = state.loading || state.saving || !data || data.available === false;
    const showRestartNotice = Boolean(data?.restartRequired || state.justSaved);
    const hostStatusText = data?.active === true
      ? translate("statusOn")
      : data?.active === false
        ? translate("statusOff")
        : translate("statusUnknown");
    const savedStatusText = data?.configured === true
      ? translate("statusEnabled")
      : data?.configured === false
        ? translate("statusDisabled")
        : translate("statusUnknown");

    const badgeStyle = (on) => ({
      display: "inline-block",
      fontSize: "11px",
      fontWeight: 600,
      padding: "1px 8px",
      borderRadius: "999px",
      background: on === true ? "rgba(34,197,94,0.18)" : on === false ? "rgba(148,163,184,0.16)" : "rgba(148,163,184,0.12)",
      color: on === true ? "#22c55e" : "var(--dsw-alias-label-secondary, #94a3b8)",
    });

    return h("div", {
      "data-spig-mobile-settings": "",
      style: { display: "flex", flexDirection: "column", gap: "12px", maxWidth: "760px", minWidth: 0 },
    },
      h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", minWidth: 0 } },
        h("p", { style: { margin: 0, fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary)" } }, translate("intro")),
        h("button", {
          type: "button",
          disabled: state.loading || state.saving,
          onClick: load,
          style: {
            padding: "4px 10px",
            borderRadius: "6px",
            border: ".5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2))",
            background: "transparent",
            color: "inherit",
            font: "inherit",
            fontSize: "12px",
            cursor: state.loading || state.saving ? "default" : "pointer",
            opacity: state.loading || state.saving ? 0.6 : 1,
            flexShrink: 0,
          },
        }, translate("refresh")),
      ),
      state.error && h("div", {
        role: "alert",
        style: {
          padding: "8px 10px",
          borderRadius: "8px",
          background: "rgba(239,68,68,0.12)",
          border: "1px solid rgba(239,68,68,0.35)",
          color: "var(--dsw-alias-state-error-primary, #e5484d)",
          fontSize: "12px",
        },
      }, translate(state.error)),
      h("section", {
        "data-spig-mobile-feature": "http-compression",
        style: {
          display: "flex",
          flexDirection: "column",
          gap: "10px",
          padding: "14px 16px",
          border: ".5px solid var(--dsw-alias-border-l2)",
          borderRadius: "10px",
          minWidth: 0,
        },
      },
        h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "16px", minWidth: 0 } },
          h("div", { style: { minWidth: 0 } },
            h("h3", { style: { margin: "0 0 4px", fontSize: "14px", fontWeight: 600 } }, translate("httpCompressionTitle")),
            h("p", { style: { margin: 0, fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary)" } }, translate("httpCompressionDesc")),
          ),
          h(MobileSettingsSwitch, {
            checked,
            disabled,
            label: translate("httpCompressionTitle"),
            onChange: handleToggle,
          }),
        ),
        h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "12px", fontSize: "12px", color: "var(--dsw-alias-label-secondary)" } },
          state.loading
            ? h("span", null, translate("loading"))
            : state.saving
              ? h("span", null, translate("saving"))
              : data && h(React.Fragment, null,
                h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
                  translate("hostStatusLabel"),
                  h("span", { style: badgeStyle(data.active) }, hostStatusText),
                ),
                h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
                  translate("savedStatusLabel"),
                  h("span", { style: badgeStyle(data.configured) }, savedStatusText),
                ),
              ),
        ),
        !state.loading && data && data.available === false && h("div", {
          style: { fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary)" },
        }, translate("unavailable")),
        showRestartNotice && h("div", {
          role: "status",
          "data-spig-mobile-restart-notice": "1",
          style: {
            padding: "8px 10px",
            borderRadius: "8px",
            background: "rgba(245,158,11,0.12)",
            border: "1px solid rgba(245,158,11,0.35)",
            color: "#f59e0b",
            fontSize: "12px",
            lineHeight: "18px",
          },
        }, translate("restartNotice")),
      ),
    );
  }

  const scrollPreserver = createScrollPreserver();
  const activeStyleTags = new Set();

  return {
    name: "spig-dsh-toolkit:client:mobile",
    inject: ["slots", "layout", "locale", "sessions"],
    apply(ctx, host) {
      // 1. Register main English-only locale namespace (ATTACHMENT_NS and
      // FILE_SHARE_NS are registered by installAttachmentMention / installFileShare).
      ctx.effect(
        () => ctx.locale?.register?.(MOBILE_NS, { en: MOBILE_EN_LOCALE }),
        "spig-dsh-toolkit:mobile: dictionaries",
      );
      ctx.effect(
        () => ctx.locale?.register?.(MOBILE_SETTINGS_NS, MOBILE_SETTINGS_LOCALES),
        "spig-dsh-toolkit:mobile: settings dictionaries",
      );
      if (host?.registerSettingsTab) {
        const settingsT = typeof ctx.locale?.bind === "function"
          ? ctx.locale.bind(MOBILE_SETTINGS_NS)
          : makeEnglishTranslator(MOBILE_SETTINGS_LOCALES.en);
        ctx.effect(
          () => host.registerSettingsTab({
            id: "mobile",
            order: 60,
            label: "Mobile",
            component: MobileSettingsPage,
            inject: () => ({ t: settingsT }),
          }),
          "spig-dsh-toolkit:mobile: settings tab",
        );
      }

      // 2. Media-gated mobile stylesheets:
      //    - Desktop (pointer: fine / none): only the tiny ~6 KB desktop-guard
      //      sheet (0 :has() rules) is mounted; the 190 KB / 300+ :has() mobile
      //      sheet is never injected on desktop.
      //    - Touch mobile (MOBILE_QUERY): mounts mobile-properties.css (@property),
      //      mobile.css (static base -> layout -> compat -> misc without any
      //      max-height/orientation @media), and mobile-viewport.css (~1.6 KB
      //      carrying the 5 height/orientation @media blocks so keyboard resize
      //      never invalidates the 190 KB RuleSet).
      //    - Wide touch tablet (TOUCH_QUERY && !MOBILE_QUERY): mounts only the
      //      base + misc tablet subset instead of the phone layout/compat sheets.
      ctx.effect(() => {
        if (typeof document === "undefined" || !document.head) return () => {};
        const staleSelector = [
          MOBILE_STYLE_GUARD_ID,
          MOBILE_STYLE_PROPS_ID,
          MOBILE_STYLE_CSS_ID,
          MOBILE_STYLE_VIEWPORT_ID,
        ].map((id) => `style[data-plugin-css="${id}"]`).join(", ");
        for (const stale of document.querySelectorAll(staleSelector)) {
          if (!activeStyleTags.has(stale)) stale.remove();
        }

        const makeStyleTag = (cssId, cssText) => {
          const el = document.createElement("style");
          el.dataset.plugin = MOBILE_STYLE_PLUGIN;
          el.dataset.pluginCss = cssId;
          el.textContent = cssText;
          activeStyleTags.add(el);
          document.head.appendChild(el);
          return el;
        };
        const dropStyleTag = (el) => {
          if (!el) return null;
          activeStyleTags.delete(el);
          el.remove();
          return null;
        };

        const guardCss = typeof MOBILE_STYLE_DESKTOP_GUARD === "string" ? MOBILE_STYLE_DESKTOP_GUARD : "";
        const guardTag = makeStyleTag(MOBILE_STYLE_GUARD_ID, guardCss);
        let propsTag = null;
        let mainTag = null;
        let mainKind = "";
        let viewportTag = null;
        let reorderTimer = 0;

        const hasMatchMedia = typeof window !== "undefined" && typeof window.matchMedia === "function";
        const mqMobile = hasMatchMedia ? window.matchMedia(typeof MOBILE_QUERY === "string" ? MOBILE_QUERY : "(max-width: 1023px) and (pointer: coarse)") : null;
        const mqTouch = hasMatchMedia ? window.matchMedia(typeof TOUCH_QUERY === "string" ? TOUCH_QUERY : "(pointer: coarse)") : null;

        const scheduleReorder = () => {
          if (reorderTimer) clearTimeout(reorderTimer);
          reorderTimer = setTimeout(() => {
            reorderTimer = 0;
            if (!document.head) return;
            if (mainTag && mainTag.isConnected) document.head.appendChild(mainTag);
            if (viewportTag && viewportTag.isConnected) document.head.appendChild(viewportTag);
          }, 0);
        };

        const syncStyles = () => {
          const isMobile = mqMobile ? Boolean(mqMobile.matches) : true;
          const isTouch = mqTouch ? Boolean(mqTouch.matches) : isMobile;
          const wantProps = isMobile;
          const wantMainKind = isMobile ? "mobile" : (isTouch ? "tablet" : "");
          const wantViewport = isMobile;

          if (wantProps) {
            if (!propsTag) {
              propsTag = makeStyleTag(
                MOBILE_STYLE_PROPS_ID,
                typeof MOBILE_STYLE_PROPERTIES === "string" ? MOBILE_STYLE_PROPERTIES : "",
              );
            }
          } else {
            propsTag = dropStyleTag(propsTag);
          }

          if (wantMainKind) {
            const nextText = wantMainKind === "mobile" ? MOBILE_CSS : MOBILE_TABLET_CSS;
            if (!mainTag) {
              mainTag = makeStyleTag(MOBILE_STYLE_CSS_ID, nextText);
              mainKind = wantMainKind;
              scheduleReorder();
            } else if (mainKind !== wantMainKind) {
              mainTag.textContent = nextText;
              mainKind = wantMainKind;
              scheduleReorder();
            }
          } else {
            mainTag = dropStyleTag(mainTag);
            mainKind = "";
          }

          if (wantViewport) {
            if (!viewportTag) {
              viewportTag = makeStyleTag(
                MOBILE_STYLE_VIEWPORT_ID,
                typeof MOBILE_STYLE_VIEWPORT_MEDIA === "string" ? MOBILE_STYLE_VIEWPORT_MEDIA : "",
              );
              scheduleReorder();
            }
          } else {
            viewportTag = dropStyleTag(viewportTag);
          }
        };

        syncStyles();
        const listenMq = (mq, fn) => {
          if (!mq) return () => {};
          if (typeof mq.addEventListener === "function") {
            mq.addEventListener("change", fn);
            return () => mq.removeEventListener("change", fn);
          }
          if (typeof mq.addListener === "function") {
            mq.addListener(fn);
            return () => mq.removeListener(fn);
          }
          return () => {};
        };
        const stopMqMobile = listenMq(mqMobile, syncStyles);
        const stopMqTouch = listenMq(mqTouch, syncStyles);
        scrollPreserver.restore();
        return () => {
          if (reorderTimer) clearTimeout(reorderTimer);
          reorderTimer = 0;
          stopMqMobile();
          stopMqTouch();
          scrollPreserver.remember();
          viewportTag = dropStyleTag(viewportTag);
          mainTag = dropStyleTag(mainTag);
          propsTag = dropStyleTag(propsTag);
          dropStyleTag(guardTag);
          if (activeStyleTags.size === 0 && typeof clearComponentsFallbackNotice === "function") {
            clearComponentsFallbackNotice();
          }
        };
      }, "spig-dsh-toolkit:mobile: styles");

      // 3. Shared per-apply Read->Write viewport coordinator (1 rAF per resize/IME frame).
      const viewportCoordinator = typeof createViewportCoordinator === "function"
        ? createViewportCoordinator()
        : null;
      ctx.effect(() => () => viewportCoordinator?.dispose(), "spig-dsh-toolkit:mobile: viewport-coordinator");

      // 4. Viewport meta MUST come before phone-chrome and header-metrics.
      ctx.effect(() => installViewportMeta(ctx, viewportCoordinator), "spig-dsh-toolkit:mobile: viewport-meta");

      // 5. Installed plugin list rows.
      ctx.effect(() => installInstalledListRows(ctx), "spig-dsh-toolkit:mobile: installed-list");

      // 6. Per-apply isolated infrastructure (zero module-level singletons).
      const guard = createGestureGuard();
      const reconciler = createMobileReconciler(ctx);
      const panelExit = createPanelExit(shellLayoutOf(ctx));
      let closeDrawerFn;

      ctx.effect(() => {
        const sidebar = installSidebarSwipe(ctx, openFilesPanel, { guard, reconciler });
        closeDrawerFn = sidebar?.closeDrawerAnimated;
        const stops = [
          installPhoneFrameController(reconciler, ctx),
          installMobileReconciler(ctx, reconciler),
          registerMobileReconcileTasks(ctx, reconciler, panelExit, {
            closeDrawerAnimated: closeDrawerFn,
            guard,
          }),
          installImageLightboxZoom(ctx, reconciler),
          installQuestionFullscreen(ctx, reconciler, viewportCoordinator),
          installStatsLine(ctx, reconciler, viewportCoordinator),
          installPreviewFullscreen(ctx, reconciler),
          installFileViewerMarker(ctx, reconciler),
          installAionuiCompatTasks(ctx, reconciler),
          sidebar,
          () => cancelPendingDrawerOpen(),
          () => panelExit.dispose(),
          () => reconciler.deactivateReconciler?.(),
        ];
        return () => {
          closeDrawerFn = undefined;
          for (let i = stops.length - 1; i >= 0; i--) {
            try { stops[i]?.(); } catch { /* best-effort teardown */ }
          }
        };
      }, "spig-dsh-toolkit:mobile: reconciler infrastructure");

      // 6. Shell, gestures, composer, and compat effects.
      ctx.effect(() => installSelectionChromeYield(ctx), "spig-dsh-toolkit:mobile: selection-chrome");
      ctx.effect(
        () => installOverlayInteractions(ctx, {
          guard,
          closeDrawerAnimated: (...args) => closeDrawerFn?.(...args),
        }),
        "spig-dsh-toolkit:mobile: overlay-interactions",
      );
      ctx.effect(() => installPanelRowExit(ctx, panelExit.exit), "spig-dsh-toolkit:mobile: panel-row-exit");
      ctx.effect(() => installSessionMenuDelete(ctx), "spig-dsh-toolkit:mobile: session-menu");
      ctx.effect(() => installSubagentChipTouch(ctx), "spig-dsh-toolkit:mobile: subagent-chip-touch");
      ctx.effect(() => installComposerKeyboardGuard(ctx), "spig-dsh-toolkit:mobile: composer-keyboard-guard");
      // Kept available for parity with upstream (disabled by default; fights native scroll).
      void installComposerKeyboardLift;
      ctx.effect(() => installComposerClearance(ctx, viewportCoordinator), "spig-dsh-toolkit:mobile: composer-clearance");
      ctx.effect(() => installDocumentScrollLock(ctx), "spig-dsh-toolkit:mobile: document-scroll-lock");
      ctx.effect(() => installComposerPlusToggle(ctx), "spig-dsh-toolkit:mobile: composer-plus-toggle");
      ctx.effect(() => installWorkspaceChipToggle(ctx), "spig-dsh-toolkit:mobile: workspace-chip-toggle");
      ctx.effect(() => installTeamChipToggle(ctx), "spig-dsh-toolkit:mobile: team-chip-toggle");
      ctx.effect(() => installModelMenuAnchor(ctx), "spig-dsh-toolkit:mobile: model-menu-anchor");
      // Register the broad gesture guard BEFORE specific focus guards so
      // installFocusLayer's LIFO stack lets shortcut-modal and model-menu
      // handlers run their fallbacks before the generic guard swallows focus.
      ctx.effect(() => installFocusGestureGuard(ctx), "spig-dsh-toolkit:mobile: focus-gesture-guard");
      ctx.effect(() => installShortcutModalKeyboardGuard(ctx), "spig-dsh-toolkit:mobile: shortcut-modal-keyboard-guard");
      ctx.effect(() => installModelMenuKeyboardGuard(ctx), "spig-dsh-toolkit:mobile: model-menu-keyboard-guard");
      ctx.effect(() => installPluginCardTap(ctx), "spig-dsh-toolkit:mobile: plugin-card-tap");
      ctx.effect(() => installComposerPasteGuard(ctx), "spig-dsh-toolkit:mobile: composer-paste-guard");
      ctx.effect(() => installComposerEnterNewline(ctx), "spig-dsh-toolkit:mobile: composer-enter-newline");
      ctx.effect(() => installComposerFilePicker(ctx), "spig-dsh-toolkit:mobile: composer-file-picker");
      ctx.effect(() => installAttachmentMention(ctx), "spig-dsh-toolkit:mobile: attachment-mention");
      ctx.effect(() => installPhoneChrome(ctx, reconciler), "spig-dsh-toolkit:mobile: phone-chrome");
      ctx.effect(() => installAionuiCompat(ctx), "spig-dsh-toolkit:mobile: aionui-compat");
      ctx.effect(() => installFileShare(ctx), "spig-dsh-toolkit:mobile: file-share");
      ctx.effect(() => installDebugBadge(ctx), "spig-dsh-toolkit:mobile: debug-badge");

      // 7. Slots: header drawer toggle + composer paperclip upload button.
      const mountSlot = (slotName, def, Component) => {
        if (typeof ctx.slots?.inject === "function") {
          return ctx.slots.inject(slotName, () => ctx.slots.register(def, Component));
        }
        if (typeof ctx.slots?.register === "function") {
          return ctx.slots.register(def, Component);
        }
        return () => {};
      };

      ctx.effect(
        () => mountSlot(
          "conversation.session.header.actions",
          {
            name: "conversation.session.header.actions",
            id: "mobile-nav-toggle",
            order: 10,
            locale: MOBILE_NS,
            inject: () => ({
              toggleSidebar: () => toggleDrawer(ctx, { guard, closeDrawerAnimated: closeDrawerFn }),
            }),
          },
          MobileNavToggle,
        ),
        "spig-dsh-toolkit:mobile: header toggle slot",
      );

      const serviceOf = (name) => {
        try {
          if (typeof ctx.get === "function") {
            const found = ctx.get(name);
            if (found !== undefined) return found;
          }
        } catch {}
        try { return ctx[name]; } catch { return undefined; }
      };
      const directoriesOf = () => {
        const candidates = [];
        const ui = serviceOf("uiWorkspace");
        if (ui !== undefined) candidates.push(ui);
        const workspaces = serviceOf("workspaces");
        if (workspaces !== undefined) {
          candidates.push(workspaces);
          if (workspaces.host !== undefined) candidates.push(workspaces.host);
        }
        for (const candidate of candidates) {
          if (candidate !== undefined && typeof candidate.listDirectory === "function") {
            return { list: (path, signal) => candidate.listDirectory(path, signal) };
          }
        }
        try {
          const remote = ctx.remote === undefined ? undefined : ctx.remote.directoryPicker;
          if (remote !== undefined && typeof remote.list === "function") {
            return { list: (path, signal) => remote.list(path, signal) };
          }
        } catch {}
        return undefined;
      };
      const rootOf = (sessionId) => {
        try {
          const workspaces = serviceOf("workspaces");
          const source = workspaces === undefined ? undefined : workspaces.list;
          const snapshot = source !== undefined && typeof source.getSnapshot === "function"
            ? source.getSnapshot()
            : (workspaces !== undefined && typeof workspaces.getSnapshot === "function" ? workspaces.getSnapshot() : undefined);
          const items = (snapshot && snapshot.items) || [];
          for (const item of items) {
            if (item === undefined || typeof item.path !== "string" || item.path === "") continue;
            if (item.sessionIds !== undefined && item.sessionIds.indexOf(sessionId) >= 0) return item.path;
          }
        } catch {}
        try {
          const sessions = serviceOf("sessions");
          const list = sessions === undefined ? undefined : sessions.list;
          const sessionSnapshot = list !== undefined && typeof list.getSnapshot === "function"
            ? list.getSnapshot()
            : (sessions !== undefined && typeof sessions.getSnapshot === "function"
              ? sessions.getSnapshot()
              : (sessions !== undefined && sessions.store !== undefined && typeof sessions.store.getSnapshot === "function" ? sessions.store.getSnapshot() : undefined));
          let record = sessionSnapshot !== undefined && sessionSnapshot.byId !== undefined ? sessionSnapshot.byId[sessionId] : undefined;
          if (record === undefined && sessions !== undefined && typeof sessions.get === "function") record = sessions.get(sessionId);
          if (record !== undefined && typeof record.cwd === "string" && record.cwd !== "") return record.cwd;
        } catch {}
        return undefined;
      };

      // `remote.workspaceFiles` is not in the root inject list so mobile still
      // loads on hosts without it; capture it through a child fiber when available.
      let injectedWorkspaceFiles;
      if (typeof ctx.inject === "function") {
        ctx.inject(["remote", "remote.workspaceFiles"], (scope) => {
          scope.effect(() => {
            injectedWorkspaceFiles = scope.remote?.workspaceFiles;
            return () => {
              injectedWorkspaceFiles = undefined;
            };
          }, "spig-dsh-toolkit:mobile: host-file-picker remote");
        });
      }

      ctx.effect(
        () => mountSlot(
          "conversation.input.left",
          {
            name: "conversation.input.left",
            id: "mobile-nav-file-upload",
            order: 10,
            locale: MOBILE_NS,
            inject: (sessionId) => ({
              remoteOf: () => injectedWorkspaceFiles ?? ctx.remote?.workspaceFiles,
              directoriesOf,
              rootOf: () => rootOf(sessionId),
            }),
          },
          ComposerFileButton,
        ),
        "spig-dsh-toolkit:mobile: composer file slot",
      );
    },
  };
}
