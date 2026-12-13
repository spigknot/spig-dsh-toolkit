import { compactionSelectorComponent } from "./compaction-selector.js";
import { sessionSearchComponent } from "./session-search.js";
import { subscriptionsComponent } from "./subscriptions.js";
import { thinkingProviderComponent } from "./thinking-provider.js";

import { generalConfigsComponent } from './general-configs.js';
import { subagentSelectionComponent } from './subagent-selection.js';
import { archiveManagerComponent } from './archive-manager.js';
import { mobileComponent } from './mobile.js';

/** Every feature is owned by a separately disposable component. */
export const DEFAULT_COMPONENTS = [
  subscriptionsComponent,
  thinkingProviderComponent,
  sessionSearchComponent,
  generalConfigsComponent,
  subagentSelectionComponent,
  archiveManagerComponent,
  compactionSelectorComponent,
  mobileComponent,
];
