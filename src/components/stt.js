import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { SttSettingsStore } from "./stt/store.js";
import { registerSttRpc } from "./stt/rpc.js";

/**
 * Spig STT component descriptor: live dictation into the composer.
 *
 * The browser that opened DSH owns the microphone and the provider WebSocket;
 * this host half only keeps the API keys (DSH credential store), the selected
 * provider/language, and issues one connection ticket per WebSocket. Audio
 * never passes through here.
 */
export const sttComponent = {
  id: "stt",
  title: "Spig STT",
  description: "Live dictation: a microphone in the composer streams straight from this device to the chosen speech-to-text provider.",
  defaultEnabled: true,
  settingsSectionId: "spig-stt",
  legacyPluginNames: [],
  resolveConfig(toolkitConfig) {
    return toolkitConfig?.stt ?? {};
  },
  hostPlugin: {
    name: "spig-dsh-toolkit:stt",
    inject: [],
    apply(ctx, config = {}) {
      const store = new SttSettingsStore({
        filePath: config.statePath ?? dshHomePath("plugins", "spig-dsh-toolkit", "stt.json"),
        onWarn: (message) => ctx.logger?.warn?.(message),
      });
      registerSttRpc(ctx, { store, credentials: () => ctx.get("credentials"), fetch: globalThis.fetch });
    },
  },
};
