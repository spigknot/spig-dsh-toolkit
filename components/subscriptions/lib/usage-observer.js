import { createHmac, randomBytes } from 'node:crypto';

/**
 * Optional local usage metrics belong to SPIG Ops. This side only reports what
 * a provider answered, and works the same when nobody is listening.
 */
export const usageSink = (ctx) => (sample) => ctx.get('spigOpsEfficiencyV1')?.record(sample);

const count = (n) => Number.isSafeInteger(n) && n >= 0;

// Comparable within this process, meaningless outside it: the listener can tell
// that a conversation, model or effort changed, never which one it is.
const salt = randomBytes(16);
const opaque = (value) => createHmac('sha256', salt).update(String(value ?? '')).digest('hex').slice(0, 16);

/**
 * Reports the counts of one successful HTTP turn. Auxiliary, failed and aborted
 * calls are not reported. The stream is never changed, delayed or interrupted,
 * and the sample holds no content, model name, account, session or request id.
 * @template T
 * @param {AsyncIterable<T>} stream
 * @param {import('./usage-observer.d.ts').ObserveUsageOptions} config
 * @returns {AsyncGenerator<T>}
 */
export async function* observeUsage(stream, { sink, provider, options, delegated = false, startedAt = performance.now() }) {
  if (typeof sink !== 'function' || options?.purpose !== undefined) {
    yield* stream;
    return;
  }
  const requestedAt = Date.now() - (performance.now() - startedAt);
  let usage;
  let succeeded = false;
  try {
    for await (const chunk of stream) {
      if (chunk?.type === 'usage') usage = chunk.usage;
      else if (chunk?.type === 'finish') succeeded = chunk.reason?.kind !== 'error' && chunk.reason?.kind !== 'aborted';
      yield chunk;
    }
  } finally {
    if (succeeded && !options?.signal?.aborted) {
      try {
        const sample = {
          provider, transport: 'http', delegated: delegated === true, requestedAt,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        };
        for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
          if (count(usage?.[field])) sample[field] = usage[field];
        }
        if (options?.sessionId !== undefined) {
          sample.trace = { conversation: opaque(options.sessionId), model: opaque(options.model), effort: opaque(options.reasoningEffort) };
        }
        sink(sample);
      } catch { /* Observability cannot fail the turn. */ }
    }
  }
}
