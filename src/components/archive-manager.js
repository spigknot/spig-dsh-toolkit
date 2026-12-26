import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { installArchiveManager } from './archive-manager/runtime.js';

export const archiveManagerComponent = {
  id: 'archive-manager',
  title: 'Archive Manager',
  description: 'Search archived conversations by project, unarchive, or hide them in a simulated trash.',
  defaultEnabled: false,
  settingsSectionId: 'spig-archive-manager',
  hostPlugin: {
    name: 'spig-dsh-toolkit:archive-manager',
    inject: ['workspaceRegistry', 'sessionQuery', 'connection', 'connection.authentication', 'loader'],
    async apply(ctx) {
      await installArchiveManager(ctx, { dshHomePath });
    },
  },
};
