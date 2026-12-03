import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { installAgyOverflowRecovery } from "../../components/subscriptions/lib/antigravity-cli-recovery.js";
import { agyBudgetLog, lifecycleLog, newMountId } from "../../components/subscriptions/lib/lifecycle-journal.js";
import { summaryChunkBudget } from "./compaction-selector/routing.js";
import { readPublishedSelection } from "./compaction-selector/store.js";
import { GeneralConfigsStore, defaultGeneralConfigsPath } from "./general-configs/store.js";
import { registerGeneralRpc } from "./general-configs/rpc.js";

/**
 * General Configs component descriptor.
 * Expandable layout & general behavior menu (Sidebar Bottom, Session Search).
 * Registers the Antigravity CLI overflow recovery over a read-only view of the
 * `compaction-selector` singleton (no writes, no choice when toggled off).
 * Context Compaction selection itself lives in the toggleable
 * `compaction-selector` component. Supervised Windows startup and the sidebar
 * restart button live in spig-dsh-supervisor (>= 1.0.0).
 */
export const generalConfigsComponent = {
  id: "general-configs",
  title: "General Configs",
  description:
    "Layout and general PC behavior: Sidebar Bottom (session search, settings gear).",
  defaultEnabled: false,
  settingsSectionId: "spig-general-configs",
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
      // Size the Antigravity CLI overflow recovery for the chosen summarizer, so a
      // non-CLI compaction model still summarizes the whole history in few spans.
      // Read-only published singleton: no disk reads, no store instances here.
      // Toggle off (released facade) or no saved choice keeps the CLI ceiling.
      ctx.effect(() => {
        const owner = { component: "general-configs", provider: "antigravity", mountId: newMountId() };
        const dispose = installAgyOverflowRecovery(ctx, {
          provider: owner.provider,
          onWarn,
          onBudget: agyBudgetLog,
          chunkBudgetFor: (_agent, signal) => summaryChunkBudget({
            store: { get: () => readPublishedSelection() },
            llm: ctx.get?.("llm") ?? ctx.llm,
            signal,
          }),
        });
        void lifecycleLog({ event: "recovery:installed", ...owner });
        return () => {
          dispose();
          void lifecycleLog({ event: "recovery:disposed", ...owner });
        };
      }, "spig-dsh-toolkit:general-configs antigravity overflow recovery");
    },
  },
};
