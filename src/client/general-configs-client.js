/**
 * Spig DSH Toolkit — General Configs Client Component.
 * Bundled into `lib/client.js` by `scripts/build.mjs`.
 *
 * Shell for small features that do not justify a component of their own. Each
 * feature lives in `general-configs/<feature>.js`, mounts in its own fork and
 * has its own switch in the "General" tab, so none depends on another. To add
 * one: its file, its entry in FEATURES, its build part and its key in
 * `src/components/general-configs/store.js`.
 *
 * Feature: { id, section, key, inject, locales, mount(ctx, t, preferences) },
 * where `section.key` is its boolean in the host settings and `<key>Title` /
 * `<key>Note` are its texts in the tab. An optional `Options` component renders
 * below its switch with { preferences, saving, t }.
 */
function createGeneralConfigsClient(require) {
  const React = require("react");
  const h = React.createElement;
  const FEATURES = [
    createGeneralSettingsGear(React),
    createGeneralTodoReminder(React),
  ];

  const NS = "settings.spigGeneralConfigs";
  const LOCALES = {
    en: {
      intro: "Small independent utilities. Changes apply immediately.",
      loadError: "Saved preferences could not be read; showing the defaults.",
      saveError: "The change could not be saved.",
    },
    "pt-BR": {
      intro: "Pequenas utilidades independentes. As mudanças valem na hora.",
      loadError: "Não foi possível ler as preferências salvas; mostrando o padrão.",
      saveError: "Não foi possível salvar a mudança.",
    },
  };
  for (const feature of FEATURES) {
    for (const language of Object.keys(LOCALES)) Object.assign(LOCALES[language], feature.locales[language]);
  }

  /* -------------------------------------------------------------------------- */
  /* Preferences: host settings seen by the tab and by the feature forks        */
  /* -------------------------------------------------------------------------- */
  function createPreferences(connection) {
    let snapshot = { settings: {}, saving: false, error: null };
    let queue = Promise.resolve();
    const listeners = new Set();
    const publish = (patch) => {
      snapshot = { ...snapshot, ...patch };
      for (const listener of [...listeners]) listener();
    };
    // One request at a time, so an older answer never overwrites a newer one.
    // Resolves to whether it succeeded; the failure itself shows in the tab.
    const request = (endpoint, payload, error, accepted = () => true) => {
      const run = queue.then(async () => {
        try {
          const result = await connection.rpc.call("/api", `spig-general.${endpoint}`, payload);
          if (!result?.ok) throw new Error(result?.error?.message ?? endpoint);
          const settings = result.value?.settings ?? {};
          const ok = accepted(settings);
          publish({ settings, saving: false, error: ok ? null : error });
          return ok;
        } catch {
          publish({ saving: false, error });
          return false;
        }
      });
      queue = run;
      return run;
    };
    return {
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      // Everything is on by default, also before the host answers.
      enabled: (feature) => snapshot.settings[feature.section]?.[feature.key] !== false,
      get: (section, key) => snapshot.settings[section]?.[key],
      load: () => request("get", {}, "loadError"),
      set(section, key, value) {
        publish({ saving: true, error: null });
        // A host still running an older build answers ok but drops new keys.
        return request("update", { [section]: { [key]: value } }, "saveError", (settings) => settings[section]?.[key] === value);
      },
    };
  }

  /* -------------------------------------------------------------------------- */
  /* "General" tab                                                              */
  /* -------------------------------------------------------------------------- */
  function Switch({ checked, disabled, label, onChange }) {
    return h("button", {
      type: "button", role: "switch", "aria-checked": checked, "aria-label": label, disabled,
      onClick: () => onChange(!checked),
      style: {
        display: "inline-flex", alignItems: "center", flexShrink: 0, width: "44px", height: "24px", padding: "2px",
        borderRadius: "999px", border: "1px solid var(--dsh-border, rgba(148,163,184,0.35))",
        background: checked ? "var(--dsh-accent, #38bdf8)" : "var(--dsh-surface-muted, rgba(148,163,184,0.22))",
        cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.6 : 1, transition: "background 150ms ease",
      },
    }, h("span", { style: {
      width: "18px", height: "18px", borderRadius: "50%", background: "#ffffff", boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
      transform: checked ? "translateX(20px)" : "none", transition: "transform 150ms ease",
    } }));
  }

  function GeneralSettingsPage({ preferences, t }) {
    const [state, setState] = React.useState(preferences.getSnapshot());
    React.useEffect(() => {
      const stop = preferences.subscribe(() => setState(preferences.getSnapshot()));
      // Another browser tab may have changed them since this one loaded.
      preferences.load();
      return stop;
    }, [preferences]);
    return h("div", { "data-spig-general-settings": "", style: { display: "flex", flexDirection: "column", gap: "12px", maxWidth: "760px", minWidth: 0 } },
      h("p", { style: { margin: 0, fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary)" } }, t("intro")),
      state.error && h("div", { role: "alert", style: { fontSize: "12px", color: "var(--dsw-alias-state-error-primary, #e5484d)" } }, t(state.error)),
      ...FEATURES.map((feature) => h("section", {
        key: feature.id, "data-spig-general-feature": feature.id,
        style: { display: "flex", flexDirection: "column", gap: "12px", padding: "14px 16px", border: ".5px solid var(--dsw-alias-border-l2)", borderRadius: "10px", minWidth: 0 },
      },
        h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "16px", minWidth: 0 } },
          h("div", { style: { minWidth: 0 } },
            h("h3", { style: { margin: "0 0 4px", fontSize: "14px", fontWeight: 600 } }, t(`${feature.key}Title`)),
            h("p", { style: { margin: 0, fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary)" } }, t(`${feature.key}Note`))),
          h(Switch, {
            checked: preferences.enabled(feature), disabled: state.saving, label: t(`${feature.key}Title`),
            onChange: (value) => preferences.set(feature.section, feature.key, value),
          })),
        feature.Options && h(feature.Options, { preferences, saving: state.saving, t }))));
  }

  /* -------------------------------------------------------------------------- */
  /* Feature forks                                                              */
  /* -------------------------------------------------------------------------- */
  function mountFeatures(ctx, preferences, t) {
    const forks = new Map();
    const retiring = new Set();
    let disposed = false;
    const sync = () => {
      if (disposed) return;
      for (const feature of FEATURES) {
        const wanted = preferences.enabled(feature);
        const fork = forks.get(feature.id);
        if (wanted && !fork && !retiring.has(feature.id)) {
          try {
            forks.set(feature.id, ctx.plugin({
              name: `spig-dsh-toolkit:client:general-configs:${feature.id}`,
              inject: feature.inject,
              apply: (featureCtx) => feature.mount(featureCtx, t, preferences),
            }));
          } catch (error) {
            console.warn("[spig-dsh-toolkit] failed to mount general feature", feature.id, error);
          }
        } else if (!wanted && fork) {
          // Cleanup may be asynchronous; remount only after the slot is free.
          forks.delete(feature.id);
          retiring.add(feature.id);
          Promise.resolve(fork.dispose()).then(
            () => { retiring.delete(feature.id); sync(); },
            (error) => console.warn("[spig-dsh-toolkit] general feature cleanup incomplete; remount blocked", feature.id, error),
          );
        }
      }
    };
    const stop = preferences.subscribe(sync);
    sync();
    // The forks are children of this context and leave with it.
    return () => { disposed = true; stop(); };
  }

  return {
    name: "spig-dsh-toolkit:client:general-configs",
    inject: ["slots", "connection", "locale"],
    apply(ctx, host) {
      ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit:general-configs locales");
      const t = ctx.locale.bind(NS);
      const preferences = createPreferences(ctx.get("connection"));
      ctx.effect(() => mountFeatures(ctx, preferences, t), "spig-dsh-toolkit:general-configs features");
      if (host?.registerSettingsTab) ctx.effect(() => host.registerSettingsTab({
        id: "general", order: 50, label: "General settings", component: GeneralSettingsPage, inject: () => ({ preferences, t }),
      }), "spig-dsh-toolkit:general-configs settings tab");
      preferences.load();
    },
  };
}
