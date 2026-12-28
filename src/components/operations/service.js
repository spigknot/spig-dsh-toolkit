export const EFFICIENCY_SERVICE = 'spigOpsEfficiencyV1';

/**
 * Local contract an adapter may look up with `ctx.get`, never `inject`.
 *
 * Synchronous on purpose: a timeout cannot interrupt CPU work, so there is no
 * promise to wait for. After SPIG Ops is unmounted every method answers with
 * nothing, which always means "take the conventional path".
 */
export function createEfficiencyService({ record, fastEnabled, fastOffer, fastViews }) {
  let live = true;
  const service = Object.freeze({
    version: 1,
    /** False once unmounted, for a consumer still holding the reference. */
    get live() { return live; },
    /** Keeps one numeric usage sample. False when paused, invalid or unmounted. */
    record(sample) { return live && record(sample); },
    /** Whether a new Antigravity chain should start in Fast Mode. */
    fastEnabled() { return live && fastEnabled(); },
    /** Shortcuts and instructions for a catalog, or undefined for none. */
    fastOffer(request) { return live ? fastOffer(request) : undefined; },
    /** Positions to keep of the results of one step. See `fastViews`. */
    fastViews(step) { return live ? fastViews(step) : undefined; },
  });
  return { service, close() { live = false; } };
}
