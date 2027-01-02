import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { PerformanceStore, defaultPerformancePath } from './performance/store.js';
import { createHostTuner } from './performance/host-tuning.js';
import { createDiagnosticsCollector } from './performance/diagnostics.js';
import { registerPerformanceRpc } from './performance/rpc.js';

/**
 * Performance: opt-in UI rendering optimizations, safe Host tuning via
 * `configEditor`, and on-demand environment diagnostics. Off by default.
 *
 * Root injects nothing so the component activates cleanly even on a Host
 * without a web server; only the owner-authenticated RPC routes wait on the
 * web services.
 */
export const performanceComponent = {
  id: 'performance',
  title: 'Performance',
  description: 'Optional UI rendering and host tuning fixes with individual switches, 1-click presets, and on-demand diagnostics. Off by default.',
  defaultEnabled: false,
  settingsSectionId: 'spig-performance',
  legacyPluginNames: [],
  resolveConfig: (config) => config?.performance ?? {},
  hostPlugin: {
    name: 'spig-dsh-toolkit:performance',
    inject: [],
    apply(ctx, config = {}) {
      const store = new PerformanceStore({
        filePath: config.settingsPath ?? defaultPerformancePath(dshHomePath),
        onWarn: (message) => ctx.logger?.warn?.(message),
      });
      const tuner = createHostTuner(ctx, {
        configEditor: config.configEditor,
      });
      const diagnostics = createDiagnosticsCollector(ctx, {
        dshHomePathFn: dshHomePath,
        dshHomeDir: config.dshHomeDir,
        configEditor: config.configEditor,
      });
      registerPerformanceRpc(ctx, store, tuner, diagnostics);
    },
  },
};
