import { installSubagentSelection } from './subagent-selection/runtime.js';

export const subagentSelectionComponent = {
  id: 'subagent-selection',
  title: 'Subagents',
  description: 'Choose a model and reasoning effort for delegations from a session.',
  defaultEnabled: true,
  settingsSectionId: 'spig-subagent-selection',
  hostPlugin: {
    name: 'spig-dsh-toolkit:subagent-selection',
    inject: ['subagents', 'llm', 'agents', 'agentPresets', 'connection', 'connection.authentication', 'sessionQuery', 'sessionProjections', 'workspaceRegistry'],
    apply(ctx) { installSubagentSelection(ctx); },
  },
};
