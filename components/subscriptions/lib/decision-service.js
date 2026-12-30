export const DECISION_SERVICE = 'spigDecisionV1';

/**
 * Local contract another component may look up with `ctx.get`, never `inject`:
 * without Subscriptions there is simply no service. It answers with the chain
 * set in Settings → Subscriptions → Decisions and never exposes credentials.
 *
 * Whoever calls it decides what leaves this computer, so the caller needs the
 * user's consent for the content it sends.
 */
export function createDecisionService(runner) {
  const stop = new AbortController();
  const service = Object.freeze({
    version: 1,
    /** False once unmounted, for a consumer still holding the reference. */
    get live() { return !stop.signal.aborted; },
    /** The provider and model that would answer first, or undefined for none. */
    async first() { return stop.signal.aborted ? undefined : runner.first(); },
    /**
     * Answers typed questions about `state`, or throws. See `systemone_decide`.
     * @param options.createdAt when the session it is for started
     */
    async decide(request, { signal, createdAt, timeoutMs } = {}) {
      stop.signal.throwIfAborted();
      return runner.decide(request, { createdAt, timeoutMs, signal: signal ? AbortSignal.any([stop.signal, signal]) : stop.signal });
    },
  });
  return { service, close() { stop.abort(new Error('Subscriptions was turned off.')); } };
}
