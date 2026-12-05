/**
 * Spig DSH Toolkit — General Configs Client Component.
 * Bundled into `lib/client.js` by `scripts/build.mjs`.
 */
function createGeneralConfigsClient(require) {
  const React = require("react");
  const h = React.createElement;

  const NS = "settings.spigGeneralConfigs";
  const GEAR_ICON = "M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.324.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 0 1 1.37.49l1.296 2.247a1.125 1.125 0 0 1-.26 1.431l-1.003.827c-.293.24-.438.613-.431.992a6.759 6.759 0 0 1 0 .255c-.007.378.138.75.43.99l1.005.828c.424.35.534.954.26 1.43l-1.298 2.247a1.125 1.125 0 0 1-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 0 1-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.02-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 0 1-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 0 1-1.369-.49l-1.297-2.247a1.125 1.125 0 0 1 .26-1.431l1.004-.827c.292-.24.437-.613.43-.992a6.932 6.932 0 0 1 0-.255c.007-.378-.138-.75-.43-.99l-1.004-.828a1.125 1.125 0 0 1-.26-1.43l1.297-2.247a1.125 1.125 0 0 1 1.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.281zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z";

  const LOCALES = {
    en: {
      settingsLabel: "Settings",
    },
    "pt-BR": {
      settingsLabel: "Configurações",
    },
  };

  /* -------------------------------------------------------------------------- */
  /* Settings Gear (single settings.launcher slot contribution)               */
  /* -------------------------------------------------------------------------- */
  // Always mounted while General Configs is active, in its own registration
  // on the single `settings.launcher` slot. `wide` and `openSettings` come
  // from the slot host; disposing the component restores the native launcher.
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
            color: "var(--dsw-alias-label-primary, #111)",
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
  /* Settings gear: always on while this component is active                    */
  /* -------------------------------------------------------------------------- */
  // A single `settings.launcher` contribution at priority -100 (lowest priority
  // renders in SlotCore, shadowing the native AccountMenu at priority 0). It no
  // longer has a toggle or a Settings page: the toolkit's Settings entry is the
  // tab host in toolkit-client.js. Disposing this component restores the native
  // launcher. Never mount null: an empty registration would occupy the slot.
  function mountInToolkit(ctx) {
    ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit:general-configs locales");
    const t = ctx.locale.bind(NS);
    ctx.slots.inject("settings.launcher", () => ctx.slots.register({
      name: "settings.launcher",
      priority: -100,
      inject: () => ({ t }),
    }, GearLauncher));
  }
  return {
    name: "spig-dsh-toolkit:client:general-configs",
    inject: ["slots", "locale"],
    mountInToolkit,
    apply(ctx) {
      mountInToolkit(ctx);
    },
  };
}
