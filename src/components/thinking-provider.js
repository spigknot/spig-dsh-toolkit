import * as coreEntry from "../../components/thinking-provider/lib/index.js";
import * as opencodeEntry from "../../components/thinking-provider/lib/entries/opencode.js";
import * as compactionEntry from "../../components/thinking-provider/lib/entries/compaction.js";
import * as migrationEntry from "../../components/thinking-provider/lib/entries/migration.js";

/**
 * Model Picker component definition. The id stays `thinking-provider`: saved
 * switches, settings and legacy detection depend on it.
 *
 * Mounts the default levels auto-fill, OpenCode session header, compaction
 * policy and legacy migration. Subagent selection belongs to the Toolkit's
 * separate delegation component.
 *
 * Disposing this component's fork cleanly unmounts every sub-entry.
 */
export const thinkingProviderComponent = {
  id: "thinking-provider",
  title: "Model Picker",
  description: "Seletor de modelos e slider de raciocínio no chat, níveis para modelos de terceiros, política de compactação e headers OpenCode.",
  defaultEnabled: true,
  settingsSectionId: "thinking-provider",
  legacyPluginNames: ["spig-dsh-thinking-provider", "@hytime/dsh-thinking-effort"],
  resolveConfig(toolkitConfig) {
    return toolkitConfig?.thinkingProvider ?? {};
  },
  hostPlugin: {
    name: "spig-dsh-toolkit:thinking-provider",
    inject: ["settings", "timer"],
    apply(ctx, config = {}) {
      ctx.plugin({
        name: "spig-dsh-toolkit:thinking-provider:core",
        inject: coreEntry.inject ?? ["settings", "timer"],
        apply: (subCtx) => coreEntry.apply(subCtx, config),
      });
      ctx.plugin({
        name: "spig-dsh-toolkit:thinking-provider:opencode",
        inject: opencodeEntry.inject ?? ["settings", "llm"],
        apply: (subCtx) => opencodeEntry.apply(subCtx, config),
      });
      ctx.plugin({
        name: "spig-dsh-toolkit:thinking-provider:compaction",
        inject: compactionEntry.inject ?? ["settings", "llm", "timer"],
        apply: (subCtx) => compactionEntry.apply(subCtx, config),
      });
      ctx.plugin({
        name: "spig-dsh-toolkit:thinking-provider:migration",
        inject: migrationEntry.inject ?? ["settings", "timer"],
        apply: (subCtx) => migrationEntry.apply(subCtx),
      });
    },
  },
};
