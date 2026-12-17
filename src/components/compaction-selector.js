import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { loadCompactionJournal, newMountId as fallbackNewMountId } from "../core/compaction-journal.js";

// Optional journal: resolves in the background (no top-level await); until
// it lands, mounts use the silent fallback instead of a sibling import.
let journal = { lifecycleLog: async () => {}, newMountId: fallbackNewMountId };
function refreshJournal() {
  if (journal.newMountId !== fallbackNewMountId) return;
  void loadCompactionJournal().then(loaded => {
    if (loaded.newMountId !== fallbackNewMountId) journal = loaded;
  });
}
refreshJournal();
const lifecycleLog = (record) => journal.lifecycleLog(record);
const newMountId = () => journal.newMountId();
import { installCompactionRouting, summaryChunkBudget, RECOVERY_MAX_CALLS, RECOVERY_PRESSURE_BYTES } from "./compaction-selector/routing.js";
import {
  CompactionSelectorStore,
  defaultCompactionSelectorPath,
  legacySubscriptionsCompactionPath,
  legacyToolkitCompactionPath,
  migrateOnce,
} from "./compaction-selector/store.js";
import { createNoticeBoard } from "./compaction-selector/notices.js";
import { registerCompactionRpc } from "./compaction-selector/rpc.js";

/**
 * Compaction Selector component descriptor.
 *
 * Owns the summarizer choice (`{ primary, fallback, scope, useAntigravity? }`),
 * one-time migration from both legacy files, the routing wiring, and the
 * `spig-compaction.*` RPC with ephemeral per-session notices. Sizes the
 * adapter-owned Antigravity recovery through the `spigCompactionBudget`
 * service; toggle off (or no saved choice) leaves the CLI ceiling in place.
 * When the toggle is off this host plugin never mounts, so summaries use the
 * conversation's own model and no choice is advertised.
 */
export const compactionSelectorComponent = {
  id: "compaction-selector",
  title: "Compaction Selector",
  description: "Model that summarizes history when a conversation is compacted. Primary with optional fallback, for all or Antigravity-only conversations.",
  defaultEnabled: true,
  settingsSectionId: "spig-compaction-selector",
  legacyPluginNames: [],
  resolveConfig(toolkitConfig) {
    return toolkitConfig?.compactionSelector ?? {};
  },
  hostPlugin: {
    name: "spig-dsh-toolkit:compaction-selector",
    inject: [],
    apply(ctx, config = {}) {
      refreshJournal();
      const mountId = newMountId();
      const onWarn = (msg) => ctx.logger?.warn?.(msg);
      void lifecycleLog({ event: "compaction-selector-mount:begin", component: "compaction-selector", mountId });

      const filePath = config.statePath ?? defaultCompactionSelectorPath(dshHomePath);
      const lifetime = new AbortController();
      const store = new CompactionSelectorStore(filePath, lifetime.signal, onWarn);
      // One-time migration from both legacy files; a persisted clear
      // (tombstone) counts as migrated and is never reimported.
      void migrateOnce(store, {
        toolkitPath: legacyToolkitCompactionPath(dshHomePath),
        subscriptionsPath: legacySubscriptionsCompactionPath(dshHomePath),
        onWarn,
      });

      const board = createNoticeBoard();
      const llmOf = () => ctx.get?.("llm") ?? ctx.llm;
      // Diagnostics are not accepted summaries: no lifecycle success event.
      const onHealth = ({ sessionId, ...notice }) => board.push(sessionId, notice);

      // Allowlisted outcome handler. The journal receives only outcome and
      // reasonCode — never session id, model, component, mountId, prompts,
      // paths, or exception text (also enforced sink-side). The per-session
      // board keeps outcome metadata (including model) for the client
      // `notices` endpoint.
      const onOutcome = ({ sessionId, outcome, reasonCode, model, failedAttempts, sessionEqualsPrimary, turn, recovery } = {}) => {
        if (typeof sessionId === "string" && sessionId) {
          board.push(sessionId, { outcome, reasonCode, model, failedAttempts, sessionEqualsPrimary, turn, recovery });
        }
        void lifecycleLog({
          event: "compaction-outcome",
          outcome: typeof outcome === "string" ? outcome : "unknown",
          ...(typeof reasonCode === "string" ? { reasonCode } : {}),
        });
      };

      const disposeRouting = installCompactionRouting(ctx, { store, onWarn, onOutcome, onHealth });

      // Size the adapter-owned Antigravity recovery from the chosen
      // summarizer. Absent (toggle off or no saved choice) the adapter keeps
      // its own CLI ceiling. The flag below also gates the service after
      // unmount, so a stale budget is never served.
      let mounted = true;
      ctx.reflect?.provide?.("spigCompactionBudget", {
        forSummary: (signal) => (mounted ? summaryChunkBudget({ store, llm: llmOf(), signal }) : undefined),
        forPrevention() {
          const selection = mounted && store.get();
          if (selection?.useAntigravity !== true) return undefined;
          return {
            thresholdBytes: RECOVERY_PRESSURE_BYTES,
            selectionKey: JSON.stringify(selection),
            report(sessionId, reasonCode, bytes, turn) {
              const health = { bytes, limit: RECOVERY_MAX_CALLS };
              if (reasonCode === "no-safe-range") health.calls = 0;
              if (mounted) onHealth({ sessionId, outcome: "health", reasonCode, turn, health });
            },
          };
        },
      });

      registerCompactionRpc(ctx, { store, board, ctx, llm: llmOf });

      void lifecycleLog({ event: "compaction-selector-mount:returned", component: "compaction-selector", mountId });
      return () => {
        mounted = false;
        lifetime.abort();
        try { disposeRouting?.(); } catch {}
        void lifecycleLog({ event: "compaction-selector-unmount", component: "compaction-selector", mountId });
      };
    },
  },
};
