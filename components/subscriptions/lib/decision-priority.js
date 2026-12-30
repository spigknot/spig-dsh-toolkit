/**
 * Shared System One decision model priority & fallback contract.
 *
 * Stored in `$DSH_HOME/plugins/subscriptions/provider-settings.json` under
 * `decisionPriority` and surfaced in `Settings -> Subscriptions -> Decisions`.
 * Serves as the single reference for `systemone_decide` and any future toolkit
 * tools that need the user's preferred decision model and fallback chain.
 */
import { readFileSync } from 'node:fs';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { parseJsonText } from './json-text.js';

export const DECISION_PROVIDER_IDS = ['typesafe', 'aistudio', 'liquid'];

export const DECISION_PROVIDER_NAMES = {
  typesafe: 'TypeSafe Jev',
  aistudio: 'Google AI Studio',
  liquid: 'Liquid AI',
};

export const DEFAULT_DECISION_MODELS = {
  typesafe: 'jev-latest',
  aistudio: 'gemini-decision-2',
  liquid: 'd1',
};

export const KNOWN_DECISION_MODELS = {
  typesafe: ['jev-latest', 'jev-1.16.0'],
  aistudio: ['gemini-decision-2', 'gemini-decision-1'],
  liquid: ['d1', 'd1.3', 'd1.3-ultra'],
};

const DECISION_PROVIDER_SET = new Set(DECISION_PROVIDER_IDS);

function normalizeModelId(provider, value) {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_DECISION_MODELS[provider];
  }
  if (typeof value !== 'string') {
    throw new Error(`decisionPriority model for ${provider} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_DECISION_MODELS[provider];
  if (trimmed.length > 120 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`decisionPriority model for ${provider} must be a single line of at most 120 characters`);
  }
  return trimmed;
}

/**
 * Validate and normalize a decision priority list.
 * Each entry names one unique decision provider (`typesafe`, `aistudio`, `liquid`)
 * and its preferred decision model (defaulting to the provider's default model).
 */
export function validateDecisionPriority(input) {
  if (!Array.isArray(input)) {
    throw new Error('decisionPriority must be an array');
  }
  const seen = new Set();
  const result = [];
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('each decisionPriority entry must be an object');
    }
    const provider = typeof item.provider === 'string' ? item.provider.trim().toLowerCase() : '';
    if (!DECISION_PROVIDER_SET.has(provider)) {
      throw new Error(`decisionPriority provider must be one of ${DECISION_PROVIDER_IDS.join(', ')}`);
    }
    if (seen.has(provider)) {
      throw new Error(`duplicate provider ${provider} in decisionPriority`);
    }
    seen.add(provider);
    result.push({
      provider,
      model: normalizeModelId(provider, item.model),
    });
  }
  return result;
}

/**
 * Merge a UI update of currently configured providers with previously saved
 * entries for providers whose keys are not currently present.
 */
export function mergeDecisionPriorityUpdate(existingSaved, updatedEntries) {
  const next = validateDecisionPriority(updatedEntries);
  const seen = new Set(next.map(entry => entry.provider));
  for (const saved of Array.isArray(existingSaved) ? existingSaved : []) {
    if (!saved || typeof saved.provider !== 'string' || !DECISION_PROVIDER_SET.has(saved.provider)) continue;
    if (seen.has(saved.provider)) continue;
    seen.add(saved.provider);
    next.push({
      provider: saved.provider,
      model: normalizeModelId(saved.provider, saved.model),
    });
  }
  return next;
}

/**
 * Build the effective ordered decision priority list for ONLY the providers
 * that currently have an API key configured (`availableProviders`).
 */
export function resolveDecisionPriority(savedEntries, availableProviders, modelsByProvider = undefined) {
  const available = availableProviders instanceof Set
    ? availableProviders
    : new Set(Array.isArray(availableProviders) ? availableProviders : []);
  const ordered = [];
  const seen = new Set();

  const pushEntry = (provider, preferredModel) => {
    if (!DECISION_PROVIDER_SET.has(provider) || !available.has(provider) || seen.has(provider)) return;
    seen.add(provider);
    const rawModels = modelsByProvider && Object.hasOwn(modelsByProvider, provider)
      ? modelsByProvider[provider]
      : undefined;
    const modelList = Array.isArray(rawModels) && rawModels.length > 0
      ? rawModels.map(m => typeof m === 'string' ? { id: m, name: m } : { id: m.id, name: m.name ?? m.id })
      : KNOWN_DECISION_MODELS[provider].map(id => ({ id, name: id }));
    let model = typeof preferredModel === 'string' && preferredModel.trim().length > 0
      ? preferredModel.trim()
      : DEFAULT_DECISION_MODELS[provider];
    if (!modelList.some(m => m.id === model) && preferredModel === undefined && modelList.length > 0) {
      model = modelList[0].id;
    }
    const modelsWithSelected = modelList.some(m => m.id === model)
      ? modelList
      : [{ id: model, name: model }, ...modelList];
    ordered.push({
      provider,
      name: DECISION_PROVIDER_NAMES[provider],
      model,
      priority: ordered.length + 1,
      ...(modelsByProvider !== undefined ? { models: modelsWithSelected } : {}),
    });
  };

  for (const saved of Array.isArray(savedEntries) ? savedEntries : []) {
    if (saved && typeof saved.provider === 'string') {
      pushEntry(saved.provider, saved.model);
    }
  }
  for (const provider of DECISION_PROVIDER_IDS) {
    pushEntry(provider, undefined);
  }
  return ordered;
}

/**
 * Read the persisted decision priority list directly from disk (read-only).
 * Returns `[]` when the file or field is absent.
 */
export function readDecisionPriorityFromDisk(path = dshHomePath('plugins', 'subscriptions', 'provider-settings.json')) {
  try {
    const raw = parseJsonText(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.decisionPriority)) return [];
    return validateDecisionPriority(raw.decisionPriority);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}
