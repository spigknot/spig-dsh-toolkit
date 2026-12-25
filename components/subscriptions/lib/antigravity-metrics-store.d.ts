export interface AgyMetricsSample {
  fast: boolean;
  transport: 'acp' | 'cli';
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  promptBytes: number;
  savedBytes: number;
  optimizations: number;
  rereads: number;
  durationMs: number;
  delegated: boolean;
}

export interface AgyMetricsDay {
  date: string;
  fast: boolean;
  transport: 'acp' | 'cli';
  requests: number;
  measured: number;
  inputTokens: number;
  cacheReadTokens: number;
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

export function createAgyMetricsStore(options: CreateAgyMetricsStoreOptions): AgyMetricsStore;
