// Loader entry for the isolated realm of the native delegation consumers.
// Keep the host subagent registry (including lifecycle events) untouched.
export const name = 'spig-subagent-routing-bridge';
export const inject = ['spigSubagentSelection'];

export function apply(ctx) {
  ctx.reflect.provide('subagents', ctx.get('spigSubagentSelection').bridge);
}
