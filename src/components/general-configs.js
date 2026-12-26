import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { GeneralConfigsStore, defaultGeneralConfigsPath } from "./general-configs/store.js";
import { registerGeneralRpc } from "./general-configs/rpc.js";

/**
 * General Configs component descriptor.
 * Home of small features that do not justify a component of their own. Each
 * one stays modular: its own client file, its own fork and its own switch in
 * the "General" settings tab (settings gear, to-do reminder).
 * Neither compaction routing nor Antigravity recovery lives here: the
 * toggleable compaction selector owns the summarizer choice and sizes the
 * adapter-owned recovery through the shared budget service, while the
 * adapter owns recovery. Supervised Windows startup and the sidebar
 * restart button live in spig-dsh-supervisor (>= 1.0.0).
 */
export const generalConfigsComponent = {
  id: "general-configs",
  title: "General Configs",
  description:
    "Small independent utilities, each with its own switch.",
  defaultEnabled: true,
  settingsSectionId: "spig-general",
  legacyPluginNames: [],
  resolveConfig(toolkitConfig) {
    return toolkitConfig?.generalConfigs ?? {};
  },
  hostPlugin: {
    name: "spig-dsh-toolkit:general-configs",
    // Generation marker consumed by spig-dsh-supervisor's conflict detector:
    // only a toolkit that exposes generalApiVersion 2 is known to be free of
    // the autostart/restart surface (moved to the supervisor plugin).
    generalApiVersion: 2,
    inject: [],
    apply(ctx, config = {}) {
      const onWarn = (msg) => ctx.logger?.warn?.(msg);
      const store = new GeneralConfigsStore({
        filePath: config.statePath ?? defaultGeneralConfigsPath(dshHomePath),
        onWarn,
      });
      registerGeneralRpc(ctx, { store });
    },
  },
};
