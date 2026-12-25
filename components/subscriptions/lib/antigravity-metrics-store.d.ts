export type MetricsProviderId = 'antigravity' | 'codex' | 'claude' | 'muse';
export type MetricsTransport = 'acp' | 'cli' | 'http';

export interface AgyMetricsSample {
  /** Defaults to `'antigravity'` when omitted. */
  provider?: MetricsProviderId;
  fast?: boolean;
  transport: MetricsTransport;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  promptBytes?: number;
  savedBytes?: number;
  optimizations?: number;
  rereads?: number;
  durationMs?: number;
  delegated?: boolean;
}

export interface AgyMetricsDay {
  date: string;
  provider: MetricsProviderId;
  fast: boolean;
  transport: MetricsTransport;
  requests: number;
  measured: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  promptBytes: number;
  savedBytes: number;
  optimizations: number;
  rereads: number;
  durationMs: number;
  delegated: number;
}

export interface AgyMetricsSnapshot {
  paused: boolean;
  storageError: boolean;
  days: AgyMetricsDay[];
}

export interface AgyMetricsStore {
  record(sample: AgyMetricsSample): void;
  snapshot(): AgyMetricsSnapshot;
  setPaused(paused: boolean): Promise<AgyMetricsSnapshot>;
  clear(): Promise<AgyMetricsSnapshot>;
  flush(): Promise<void>;
}

export interface CreateAgyMetricsStoreOptions {
  file: string;
  now?: () => number;
}

export interface ObserveProviderMetricsOptions {
  sink?: (sample: AgyMetricsSample) => void;
  provider: Exclude<MetricsProviderId, 'antigravity'>;
  options?: { purpose?: unknown; signal?: AbortSignal };
  delegated?: boolean;
  startedAt?: number;
}

export function createAgyMetricsStore(options: CreateAgyMetricsStoreOptions): AgyMetricsStore;
export function observeProviderMetrics<T>(stream: AsyncIterable<T>, config: ObserveProviderMetricsOptions): AsyncGenerator<T>;
