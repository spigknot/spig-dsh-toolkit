import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { installSessionSearch } from './session-search/runtime.js';

export const sessionSearchComponent = {
  id: 'session-search',
  title: 'Session Search',
  description: 'Search message content across sessions and find text in the current conversation.',
  defaultEnabled: false,
  hostPlugin: {
    name: 'spig-dsh-toolkit:session-search',
    inject: ['sessionQuery', 'connection', 'loader'],
    async apply(ctx) {
      // Read-only exact scan over the native session corpus. No search
      // provider is mounted, no index is opened, and the global sessionQuery
      // service (and SessionController) is never reconfigured.
      await installSessionSearch(ctx, { dshHomePath });
    },
  },
};
