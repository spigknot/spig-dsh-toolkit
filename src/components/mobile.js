import { installMobileHost } from './mobile/runtime.js';

export const mobileComponent = {
  id: 'mobile',
  title: 'Mobile',
  description: 'Mobile-friendly web UI, session deletion, and native file transfer.',
  defaultEnabled: true,
  settingsSectionId: 'spig-mobile',
  legacyPluginNames: ['dsh-web-mobile'],
  // The integrated Mobile owns the same routes, gestures and styles as
  // the legacy plugin, so it may only mount on a confirmed inventory.
  inventoryRequired: true,
  hostPlugin: {
    name: 'spig-dsh-toolkit:mobile',
    inject: [],
    apply(ctx) {
      installMobileHost(ctx);
    },
  },
};
