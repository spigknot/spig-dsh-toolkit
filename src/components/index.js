// Every feature is owned by a separately disposable component (A7/A9 T6).
// Physical absence is decided by existence BEFORE importing (never by
// parsing error messages): a removed wrapper is skipped so survivors load
// untouched. A wrapper that exists but fails to load is NOT silenced and
// does not drop its siblings: it surfaces as an unavailable descriptor
// with the original id whose apply throws a sanitized error (no raw
// message, stack, or path from the underlying failure).
import { existsSync } from "node:fs";

function unavailableComponent(id, defaultEnabled) {
  return {
    id,
    title: id,
    description: `Component ${id} is unavailable (failed to load).`,
    defaultEnabled,
    hostPlugin: {
      name: `spig-dsh-toolkit:${id}`,
      inject: [],
      apply() {
        throw new Error(`Component ${id} unavailable: failed to load.`);
      },
    },
  };
}

async function loadComponent(specifier, pick, id, fallbackEnabled = true) {
  if (!existsSync(new URL(specifier, import.meta.url))) return null;
  try {
    const mod = await import(specifier);
    const component = mod[pick];
    if (!component) throw new TypeError(`${specifier} does not export ${pick}`);
    return component;
  } catch {
    return unavailableComponent(id, fallbackEnabled);
  }
}

// Some wrappers enter the same dependency via both ESM and CommonJS.
// Concurrent cold imports can fail with ERR_REQUIRE_ESM_RACE_CONDITION.
// Resolve each wrapper once, in registration order; never retry an import.
const loaded = [
  await loadComponent("./subscriptions.js", "subscriptionsComponent", "subscriptions"),
  await loadComponent("./thinking-provider.js", "thinkingProviderComponent", "thinking-provider"),
  await loadComponent("./session-search.js", "sessionSearchComponent", "session-search"),
  await loadComponent("./general-configs.js", "generalConfigsComponent", "general-configs"),
  await loadComponent("./subagent-selection.js", "subagentSelectionComponent", "subagent-selection"),
  await loadComponent("./archive-manager.js", "archiveManagerComponent", "archive-manager"),
  await loadComponent("./compaction-selector.js", "compactionSelectorComponent", "compaction-selector"),
  await loadComponent("./mobile.js", "mobileComponent", "mobile"),
  await loadComponent("./stt.js", "sttComponent", "stt"),
  await loadComponent("./operations.js", "operationsComponent", "operations", false),
  await loadComponent("./performance.js", "performanceComponent", "performance", false),
];

export const DEFAULT_COMPONENTS = loaded.filter((component) => component !== null);
