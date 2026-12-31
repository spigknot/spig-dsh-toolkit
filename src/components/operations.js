import { dirname, join } from 'node:path';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { EFFICIENCY_SERVICE, createEfficiencyService } from './operations/service.js';
import { FastMode } from './operations/fast-mode.js';
import { EfficiencySeries } from './operations/series.js';
import { registerOperationsRpc } from './operations/rpc.js';
import { PowerShell } from './operations/powershell.js';
import { registerPostExecuteEnrichment } from './operations/post-execute.js';
import { AgentTools } from './operations/agent-tools.js';
import { createRunChecksTool } from './operations/run-checks.js';
import { AnswerCheck } from './operations/answer-check.js';
import { ReportCheck } from './operations/report-check.js';
import { ScreenCheck } from './operations/screen-check.js';
import { createHostCapabilities } from './operations/capabilities.js';

/**
 * SPIG Ops: optional efficiency and Windows shell policy. Off by default.
 *
 * The root injects nothing, so the service exists as soon as `apply` returns,
 * also on a Host without a web server. Only the owner routes wait for the web
 * services. The optional pwsh guard never changes access to a model.
 *
 * Files live under DSH_HOME like the rest of the Toolkit. DSH_PROFILE_DIR only
 * reaches the shells DSH starts, so it cannot name a location for the Host.
 */
export const operationsComponent = {
  id: 'operations',
  title: 'SPIG Ops',
  description: 'Optional efficiency for agent work, with the local usage metrics. Turning it off never affects access to models.',
  defaultEnabled: false,
  settingsSectionId: 'spig-operations',
  legacyPluginNames: [],
  resolveConfig: (config) => config?.operations ?? {},
  hostPlugin: {
    name: 'spig-dsh-toolkit:operations',
    inject: [],
    apply(ctx, config = {}) {
      const series = new EfficiencySeries({
        filePath: config.statePath ?? dshHomePath('plugins', 'spig-dsh-toolkit', 'operations-efficiency-metrics.json'),
        legacyPath: config.legacyMetricsPath ?? dshHomePath('plugins', 'subscriptions', 'agy-metrics.json'),
        onWarn: (message) => ctx.logger?.warn?.(message),
      });
      void series.start();
      const fast = new FastMode({
        filePath: config.settingsPath ?? dshHomePath('plugins', 'spig-dsh-toolkit', 'operations-efficiency.json'),
        legacyPath: config.legacySettingsPath ?? dshHomePath('plugins', 'subscriptions', 'provider-settings.json'),
      });
      const { service, close } = createEfficiencyService({ record: series.record, ...fast });
      ctx.reflect.provide(EFFICIENCY_SERVICE, service);
      const capabilities = createHostCapabilities(ctx, {
        platform: config.platform,
        env: config.env,
        hasGit: config.hasGit,
        hasAntigravity: config.hasAntigravity,
        hasShell: config.hasShell,
        snapshotCwd: config.snapshotCwd,
      });
      const powershell = capabilities.snapshot().windows
        ? new PowerShell(ctx, join(dirname(fast.filePath), 'operations-powershell.json')) : null;
      const agentTools = new AgentTools(ctx, join(dirname(fast.filePath), 'operations-agent-tools.json'), {
        extraFullFactories: [(scope) => createRunChecksTool(scope, powershell)],
        snapshotCwd: config.snapshotCwd ?? null,
        capabilities,
      });
      registerPostExecuteEnrichment(ctx);
      const reports = new ReportCheck(ctx, join(dirname(fast.filePath), 'operations-report-check.json'));
      const answers = new AnswerCheck(ctx, join(dirname(fast.filePath), 'operations-answer-check.json'));
      const screens = new ScreenCheck(ctx, join(dirname(fast.filePath), 'operations-screen-check.json'));
      registerOperationsRpc(ctx, series, fast, powershell, agentTools, capabilities, { reports, answers, screens });
      return () => { agentTools.close(); capabilities.close(); close(); return series.close(); };
    },
  },
};
