// Settings-only renderer: no composer writes or slot occupants are forwarded.
function createSettingsPicker(require, Slider, ModelSelect) {
  function SettingsPicker({ ctx, directory, load, set, locked, useThinking, translate }) {
    const h = require("react").createElement;
    if (useThinking && Slider) return h(Slider, { directory, load, select: async selection => set(selection), locked, t: translate, placement: "in-flow" });
    if (!ModelSelect) return null;
    return h(ModelSelect, {
      available: true, directory, load, locked,
      select: async selection => await set(selection) ? { ok: true } : undefined,
      t: ctx.locale.bind("spig-toolkit.subagent-native-model"),
      renderSlot: (_name, _props, options) => options?.fallback ?? null,
      resolveText: text => ctx.locale.resolveText(text),
    });
  }
  return { SettingsPicker };
}
