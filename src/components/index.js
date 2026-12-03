import { compactionSelectorComponent } from "./compaction-selector.js";
import { sessionSearchComponent } from "./session-search.js";
import { subscriptionsComponent } from "./subscriptions.js";
import { thinkingProviderComponent } from "./thinking-provider.js";

/**
 * Default toggleable components bundled with spig-dsh-toolkit.
 * General Configs is always active inside the Spig Toolkit settings section.
 */
export const DEFAULT_COMPONENTS = [
  subscriptionsComponent,
  thinkingProviderComponent,
  sessionSearchComponent,
  compactionSelectorComponent,
];
