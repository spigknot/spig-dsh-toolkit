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
  const MOBILE_STYLE_CSS_ID = "spig-dsh-toolkit/mobile.css";
  const MOBILE_CSS = [
    MOBILE_STYLE_BASE,
    MOBILE_STYLE_LAYOUT,
    MOBILE_STYLE_COMPAT,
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
          const element = document.querySelector('[class*="scrollBody"]');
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

  const scrollPreserver = createScrollPreserver();

  return {
    name: "spig-dsh-toolkit:client:mobile",
    inject: ["slots", "layout", "locale", "sessions"],
    apply(ctx) {
      // 1. Register main English-only locale namespace (ATTACHMENT_NS and
      // FILE_SHARE_NS are registered by installAttachmentMention / installFileShare).
      ctx.effect(
        () => ctx.locale?.register?.(MOBILE_NS, { en: MOBILE_EN_LOCALE }),
        "spig-dsh-toolkit:mobile: dictionaries",
      );

      // 2. Inject mobile stylesheet in strict base -> layout -> compat -> misc order.
      ctx.effect(() => {
        if (typeof document === "undefined" || !document.head) return () => {};
        for (const stale of document.querySelectorAll(`style[data-plugin-css="${MOBILE_STYLE_CSS_ID}"]`)) {
          stale.remove();
        }
        const tag = document.createElement("style");
        tag.dataset.plugin = MOBILE_STYLE_PLUGIN;
        tag.dataset.pluginCss = MOBILE_STYLE_CSS_ID;
        tag.textContent = MOBILE_CSS;
        document.head.appendChild(tag);
        const reorderTimer = setTimeout(() => {
          if (tag.isConnected && document.head) document.head.appendChild(tag);
        }, 0);
        scrollPreserver.restore();
        return () => {
          clearTimeout(reorderTimer);
          scrollPreserver.remember();
          tag.remove();
        };
      }, "spig-dsh-toolkit:mobile: styles");

      // 3. Viewport meta MUST come before phone-chrome and header-metrics.
      ctx.effect(() => installViewportMeta(ctx), "spig-dsh-toolkit:mobile: viewport-meta");

      // 4. Installed plugin list rows.
      ctx.effect(() => installInstalledListRows(ctx), "spig-dsh-toolkit:mobile: installed-list");

      // 5. Per-apply isolated infrastructure (zero module-level singletons).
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
          installHeaderMetrics(ctx, reconciler),
          registerMobileReconcileTasks(ctx, reconciler, panelExit, {
            closeDrawerAnimated: closeDrawerFn,
            guard,
          }),
          installImageLightboxZoom(ctx, reconciler),
          installQuestionFullscreen(ctx, reconciler),
          installStatsLine(ctx, reconciler),
          installPreviewFullscreen(ctx, reconciler),
          installFileViewerMarker(ctx, reconciler),
          installAionuiCompatTasks(ctx, reconciler),
          sidebar,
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
      ctx.effect(() => installComposerClearance(ctx), "spig-dsh-toolkit:mobile: composer-clearance");
      ctx.effect(() => installDocumentScrollLock(ctx), "spig-dsh-toolkit:mobile: document-scroll-lock");
      ctx.effect(() => installComposerPlusToggle(ctx), "spig-dsh-toolkit:mobile: composer-plus-toggle");
      ctx.effect(() => installWorkspaceChipToggle(ctx), "spig-dsh-toolkit:mobile: workspace-chip-toggle");
      ctx.effect(() => installTeamChipToggle(ctx), "spig-dsh-toolkit:mobile: team-chip-toggle");
      ctx.effect(() => installModelMenuAnchor(ctx), "spig-dsh-toolkit:mobile: model-menu-anchor");
      ctx.effect(() => installShortcutModalKeyboardGuard(ctx), "spig-dsh-toolkit:mobile: shortcut-modal-keyboard-guard");
      ctx.effect(() => installModelMenuKeyboardGuard(ctx), "spig-dsh-toolkit:mobile: model-menu-keyboard-guard");
      ctx.effect(() => installPluginCardTap(ctx), "spig-dsh-toolkit:mobile: plugin-card-tap");
      ctx.effect(() => installComposerPasteGuard(ctx), "spig-dsh-toolkit:mobile: composer-paste-guard");
      ctx.effect(() => installComposerEnterNewline(ctx), "spig-dsh-toolkit:mobile: composer-enter-newline");
      ctx.effect(() => installFocusGestureGuard(ctx), "spig-dsh-toolkit:mobile: focus-gesture-guard");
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

      ctx.effect(
        () => mountSlot(
          "conversation.input.left",
          {
            name: "conversation.input.left",
            id: "mobile-nav-file-upload",
            order: 10,
            locale: MOBILE_NS,
            inject: () => ({}),
          },
          ComposerFileButton,
        ),
        "spig-dsh-toolkit:mobile: composer file slot",
      );
    },
  };
}
