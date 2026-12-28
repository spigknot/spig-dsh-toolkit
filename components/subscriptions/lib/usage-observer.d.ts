/** Numbers of one finished provider call. A missing count was not reported. */
export interface UsageSample {
  provider: 'antigravity' | 'codex' | 'claude' | 'muse';
  transport: 'acp' | 'cli' | 'http';
  delegated: boolean;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Antigravity only. */
  fast?: boolean;
  promptBytes?: number;
  savedBytes?: number;
  optimizations?: number;
  rereads?: number;
  /** HTTP providers only. Per-process opaque values, comparable but not readable. */
  requestedAt?: number;
  trace?: { conversation: string; model: string; effort: string };
}

export interface ObserveUsageOptions {
  sink?: (sample: UsageSample) => unknown;
  provider: 'codex' | 'claude' | 'muse';
  options?: { purpose?: unknown; signal?: AbortSignal; sessionId?: unknown; model?: unknown; reasoningEffort?: unknown };
  delegated?: boolean;
  startedAt?: number;
}

export function usageSink(ctx: { get(name: string): unknown }): (sample: UsageSample) => unknown;
export function observeUsage<T>(stream: AsyncIterable<T>, config: ObserveUsageOptions): AsyncGenerator<T>;
