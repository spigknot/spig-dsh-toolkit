// Stable infrastructure for the isolated native tool/workflow consumers. Look up
// the current receiver on every call: toggling the optional policy must not
// dispose the preset (or a child activation already returned by the provider).
export const name = 'spig-subagent-routing-bridge';
export const inject = [];

export function apply(ctx) {
  const target = () => ctx.get('spigSubagentSelection')?.bridge ?? ctx.root.get('subagents');
  ctx.reflect.provide('subagents', Object.freeze({
    get spigSubagentRouting() { return ctx.get('spigSubagentSelection') !== undefined; },
    getProvider(name) { return target().getProvider(name); },
    resolveMaxDepth(depth) { return target().resolveMaxDepth(depth); },
    startActivation(spec) { return target().startActivation(spec); },
  }));
}
