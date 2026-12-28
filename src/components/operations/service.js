export const EFFICIENCY_SERVICE = 'spigOpsEfficiencyV1';

/**
 * Local contract an adapter may look up with `ctx.get`, never `inject`.
 *
 * Synchronous on purpose: a timeout cannot interrupt CPU work, so there is no
 * promise to wait for. It never throws, also after SPIG Ops is unmounted.
 */
export function createEfficiencyService({ record }) {
  let live = true;
  const service = Object.freeze({
    version: 1,
    /** False once unmounted, for a consumer still holding the reference. */
    get live() { return live; },
    /** Keeps one numeric usage sample. False when paused, invalid or unmounted. */
    record(sample) { return live && record(sample); },
  });
  return { service, close() { live = false; } };
}
