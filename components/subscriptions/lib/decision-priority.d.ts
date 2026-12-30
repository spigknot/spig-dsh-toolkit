export type DecisionProviderId = 'typesafe' | 'aistudio' | 'liquid';

export interface DecisionPriorityEntry {
  provider: DecisionProviderId;
  model: string;
}

export interface DecisionModelOption {
  id: string;
  name: string;
}

export interface ResolvedDecisionPriorityEntry extends DecisionPriorityEntry {
  name: string;
  priority: number;
  models?: DecisionModelOption[];
}

export declare const DECISION_PROVIDER_IDS: readonly DecisionProviderId[];
export declare const DECISION_PROVIDER_NAMES: Readonly<Record<DecisionProviderId, string>>;
export declare const DEFAULT_DECISION_MODELS: Readonly<Record<DecisionProviderId, string>>;
export declare const KNOWN_DECISION_MODELS: Readonly<Record<DecisionProviderId, readonly string[]>>;

export declare function validateDecisionPriority(input: unknown): DecisionPriorityEntry[];
export declare function mergeDecisionPriorityUpdate(
  existingSaved: readonly DecisionPriorityEntry[] | undefined,
  updatedEntries: unknown,
): DecisionPriorityEntry[];
export declare function resolveDecisionPriority(
  savedEntries: readonly DecisionPriorityEntry[] | undefined,
  availableProviders: Iterable<string>,
  modelsByProvider?: Record<string, readonly (string | DecisionModelOption)[]>,
): ResolvedDecisionPriorityEntry[];
export declare function readDecisionPriorityFromDisk(path?: string): DecisionPriorityEntry[];
