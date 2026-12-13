import { installMobileHost } from './mobile/runtime.js';

export const mobileComponent = {
  id: 'mobile',
  title: 'Mobile',
  description: 'Mobile-friendly web UI, response compression, session deletion, and native file transfer.',
  defaultEnabled: true,
  settingsSectionId: null,
  legacyPluginNames: ['dsh-web-mobile'],
  hostPlugin: {
    name: 'spig-dsh-toolkit:mobile',
    inject: [],
    apply(ctx) {
      installMobileHost(ctx);
    },
  },
};
