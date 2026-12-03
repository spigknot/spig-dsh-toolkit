/**
 * Spig DSH Toolkit — General Configs Client Component.
 * Bundled into `lib/client.js` by `scripts/build.mjs`.
 */
function createGeneralConfigsClient(require) {
  const React = require("react");
  const h = React.createElement;
  const { useState, useEffect, useCallback } = React;

  const NS = "settings.spigGeneralConfigs";
  const GEAR_ICON = "M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.324.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 0 1 1.37.49l1.296 2.247a1.125 1.125 0 0 1-.26 1.431l-1.003.827c-.293.24-.438.613-.431.992a6.759 6.759 0 0 1 0 .255c-.007.378.138.75.43.99l1.005.828c.424.35.534.954.26 1.43l-1.298 2.247a1.125 1.125 0 0 1-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 0 1-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.02-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 0 1-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 0 1-1.369-.49l-1.297-2.247a1.125 1.125 0 0 1 .26-1.431l1.004-.827c.292-.24.437-.613.43-.992a6.932 6.932 0 0 1 0-.255c.007-.378-.138-.75-.43-.99l-1.004-.828a1.125 1.125 0 0 1-.26-1.43l1.297-2.247a1.125 1.125 0 0 1 1.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.281zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z";

  const LOCALES = {
    en: {
      nav: "Spig Toolkit",
      title: "Spig Toolkit",
      subtitle: "Expandable PC layout and general behavior settings. All toggles are persisted atomically and preserved if disabled.",
      refresh: "Refresh",
      sidebarBottomTitle: "Sidebar Bottom",
      sidebarBottomHint: "Customize the left sidebar footer.",
      settingsGearLabel: "Settings gear button",
      settingsGearHint: "Replaces the '... More' account menu with a direct Settings gear icon on the right.",
      settingsLabel: "Settings",
    },
    "pt-BR": {
      nav: "Spig Toolkit",
      title: "Spig Toolkit",
      subtitle: "Layout e funcionamento geral do DSH no PC. Todas as opções são salvas atomicamente e preservadas ao desativar.",
      refresh: "Atualizar",
      sidebarBottomTitle: "Sidebar Bottom",
      sidebarBottomHint: "Personalize o rodapé da barra lateral esquerda.",
      settingsGearLabel: "Botão engrenagem configurações",
      settingsGearHint: "Substitui o menu '... More' por um ícone de engrenagem à direita que abre Configurações direto.",
      settingsLabel: "Configurações",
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

  /* -------------------------------------------------------------------------- */
  /* Settings Gear (single settings.launcher slot contribution)               */
  /* -------------------------------------------------------------------------- */
  // Rendered only while the gear toggle is on, inside a dedicated Cordis fork
  // on the single `settings.launcher` slot. `wide` and `openSettings` come
  // from the slot host; disposing the fork restores the native launcher.
  function GearLauncher({ openSettings, wide, t }) {
    return h(
      "div",
      {
        "data-spig-gear-launcher": "1",
        style: {
          display: "flex",
          alignItems: "center",
          justifyContent: wide === false ? "center" : "space-between",
          width: "100%",
          minHeight: "36px",
          padding: wide === false ? "0" : "0 4px",
          boxSizing: "border-box",
          gap: "8px",
        },
      },
      wide !== false && h("span", { style: { flex: 1 } }),
      h(
        "button",
        {
          type: "button",
          "data-spig-gear-btn": "1",
          title: t("settingsLabel"),
          "aria-label": t("settingsLabel"),
          onClick: () => typeof openSettings === "function" && openSettings(),
          style: {
            flex: "0 0 auto",
            width: "36px",
            height: "36px",
            padding: 0,
            borderRadius: "8px",
            border: "none",
            background: "transparent",
            color: "var(--dsh-text, #e6e7ea)",
            display: "grid",
            placeItems: "center",
            cursor: "pointer",
            marginLeft: wide === false ? "0" : "auto",
          },
        },
        h(
          "svg",
          { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.9", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
          h("path", { d: GEAR_ICON }),
        ),
      ),
    );
  }


  /* -------------------------------------------------------------------------- */
  /* General Configs Settings Page                                              */
  /* -------------------------------------------------------------------------- */
  function GeneralConfigsPage({ controller, connection, t }) {
    const [settings, setSettings] = useState(controller.getSettings());
    const [busyKey, setBusyKey] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
      const unsub = controller.subscribe((next) => setSettings(next));
      controller.refresh().catch((err) => setError(err instanceof Error ? err.message : String(err)));
      return unsub;
    }, [controller]);

    const toggleSidebarBottom = async (key, nextVal) => {
      setBusyKey(key);
      setError(null);
      try {
        await controller.update({ sidebarBottom: { [key]: nextVal } });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    };

    const cardStyle = {
      padding: "14px 16px",
      borderRadius: "10px",
      border: "1px solid var(--dsh-border, rgba(148,163,184,0.22))",
      background: "var(--dsh-surface, rgba(15,23,42,0.04))",
      display: "flex",
      flexDirection: "column",
      gap: "12px",
    };

    const rowStyle = {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      gap: "12px",
    };

    const sb = settings.sidebarBottom || {};

    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: "16px", maxWidth: "760px" } },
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
            onClick: () => { controller.refresh().catch(() => {}); },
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
      // Section 1: Sidebar Bottom
      h(
        "div",
        { style: cardStyle },
        h(
          "div",
          null,
          h("strong", { style: { fontSize: "14px" } }, t("sidebarBottomTitle")),
          h("p", { style: { margin: "2px 0 0 0", fontSize: "12px", opacity: 0.75 } }, t("sidebarBottomHint")),
        ),
        h(
          "div",
          { style: rowStyle },
          h(
            "div",
            null,
            h("div", { style: { fontSize: "13px", fontWeight: 500 } }, t("settingsGearLabel")),
            h("div", { style: { fontSize: "12px", opacity: 0.72 } }, t("settingsGearHint")),
          ),
          h(ToggleSwitch, {
            checked: Boolean(sb.settingsGear),
            disabled: busyKey === "settingsGear",
            label: t("settingsGearLabel"),
            onChange: (next) => toggleSidebarBottom("settingsGear", next),
          }),
        ),
      ),
    );
  }

  /* -------------------------------------------------------------------------- */
  /* Controller & dynamic feature effects                                       */
  /* -------------------------------------------------------------------------- */
  function createGeneralConfigsController(ctx, connection, t) {
    let settings = { sidebarBottom: { settingsGear: false } };
    const listeners = new Set();
    let gearFork = null;
    let disposed = false;
    const notify = () => {
      for (const fn of listeners) fn(settings);
    };

    // Settings gear: single `settings.launcher` slot contribution in its own
    // Cordis fork. Registered only while the toggle is on at priority -100
    // (lowest priority renders in SlotCore, shadowing the native AccountMenu
    // at priority 0); disposing the fork restores the native launcher. Never
    // mount null: an empty registration would occupy the single slot.
    const syncGearFork = (enabled) => {
      if (enabled && !gearFork) {
        try {
          gearFork = ctx.plugin({
            name: "spig-dsh-toolkit:client:settings-gear",
            inject: ["slots"],
            apply: (slotCtx) => {
              slotCtx.slots.inject("settings.launcher", () => slotCtx.slots.register({
                name: "settings.launcher",
                priority: -100,
                inject: () => ({ t }),
              }, GearLauncher));
            },
          });
        } catch (err) {
          console.warn("[spig-dsh-toolkit:general-configs] failed to mount settings gear", err);
          gearFork = null;
        }
      } else if (!enabled && gearFork) {
        const fork = gearFork;
        gearFork = null;
        try { fork.dispose?.(); } catch {}
      }
    };

    const syncEffects = (next) => syncGearFork(next.sidebarBottom?.settingsGear === true);

    const refresh = async () => {
      const res = await connection.rpc.call("/api", "spig-general.get", {});
      if (!disposed && res && res.ok && res.value?.settings) {
        settings = res.value.settings;
        syncEffects(settings);
        notify();
      }
      return settings;
    };

    const update = async (patch) => {
      const res = await connection.rpc.call("/api", "spig-general.update", patch);
      if (!res || !res.ok) throw new Error(res?.error?.message ?? "Failed to update general configs");
      if (!disposed && res.value?.settings) {
        settings = res.value.settings;
        syncEffects(settings);
        notify();
      }
      return settings;
    };

    const dispose = () => {
      disposed = true;
      listeners.clear();
      if (gearFork) { const fork = gearFork; gearFork = null; try { fork.dispose?.(); } catch {} }
    };

    return {
      getSettings: () => settings,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      refresh,
      update,
      dispose,
    };
  }

  function mountInToolkit(ctx, connection) {
    ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit:general-configs locales");
    const t = ctx.locale.bind(NS);
    const controller = createGeneralConfigsController(ctx, connection, t);

    ctx.effect(() => () => controller.dispose(), "spig-dsh-toolkit:general-configs effects");

    ctx.slots.inject("settings.section", () => ctx.slots.register({
      name: "settings.section",
      id: "spig-toolkit",
      order: 85,
      label: () => t("nav"),
      inject: () => ({ controller, connection, t }),
    }, GeneralConfigsPage));

    controller.refresh().catch((err) => {
      console.warn("[spig-dsh-toolkit:general-configs] initial load failed:", err);
    });
    return controller;
  }

  return {
    name: "spig-dsh-toolkit:client:general-configs",
    inject: ["slots", "connection", "locale"],
    mountInToolkit,
    apply(ctx) {
      mountInToolkit(ctx, ctx.get("connection"));
    },
  };
}
