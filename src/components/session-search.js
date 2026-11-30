import { registerGeneralRpc } from './general-configs/rpc.js';

export const sessionSearchComponent = {
  id: 'session-search',
  title: 'Session Search',
  description: 'Search message content across sessions and find text in the current conversation.',
  defaultEnabled: false,
  hostPlugin: {
    name: 'spig-dsh-toolkit:session-search',
    inject: ['sessionQuery'],
    apply(ctx) {
      registerGeneralRpc(ctx, { sessionQuery: () => ctx.get('sessionQuery') }, ['ftsSearch']);
    },
  },
};
