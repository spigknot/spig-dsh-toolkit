/**
 * Google AI Studio (Gemini Developer API) provider for spig-dsh-toolkit.
 *
 * Official REST surface (`https://generativelanguage.googleapis.com/v1beta`):
 * - Auth: `x-goog-api-key: <API_KEY>` header (works for both legacy `AIza...`
 *   and newer `AQ....` keys; never passed in query strings or `Bearer`).
 * - Catalog: `GET /v1beta/models?pageSize=100` (paginated via `nextPageToken`).
 * - Streaming inference: `POST /v1beta/models/{model}:streamGenerateContent?alt=sse`.
 *
 * Uses the native Gemini generateContent wire (not the beta OpenAI proxy) so
 * streaming tool calls, thought signatures, multimodal inputs and thinking
 * budgets/levels work reliably.
 */

import { randomUUID } from 'node:crypto';
import { createAggregatorAdapterClass } from './aggregator-adapter.js';
import { observeUsage } from './usage-observer.js';

export const AISTUDIO_PROVIDER_ID = 'aistudio';
export const AISTUDIO_LLM_ROUTE = 'spig-aistudio';
export const AISTUDIO_DISPLAY_NAME = 'Google AI Studio';
export const AISTUDIO_API_KEY_SENTINEL = 'aistudio-api-key';

export const AISTUDIO_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const AISTUDIO_DECISIONS_PATH = '/decisions';
export const AISTUDIO_DEFAULT_DECISION_MODEL = 'gemini-decision-2';
export const AISTUDIO_DECISION_CONTEXT_WINDOW = 262_144;
export const AISTUDIO_KNOWN_DECISION_MODELS = ['gemini-decision-2', 'gemini-decision-1'];
export const AISTUDIO_CONTEXT_WINDOW = 1_048_576;
export const AISTUDIO_DEFAULT_MAX_TOKENS = 65_536;
/** API keys do not expire: no proactive refresh. */
export const AISTUDIO_PREEMPT_MS = 0;

const MAX_CATALOG_PAGES = 10;
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator';

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function finitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function isAiStudioApiKey(value) {
  if (typeof value !== 'string') return false;
  const key = value.trim();
  return key.length >= 8 && !/[\s\u0000-\u001f\u007f]/.test(key);
}

export function maskAiStudioApiKey(key) {
  if (typeof key !== 'string' || key.length === 0) return '(missing)';
  return `API Key (…${key.slice(-4)})`;
}

export class AiStudioPermanentAuthError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'AiStudioPermanentAuthError';
    this.permanent = true;
    if (status !== undefined) this.status = status;
  }
}

export function isAiStudioPermanentAuthError(error) {
  return error instanceof AiStudioPermanentAuthError || error?.permanent === true;
}

export function buildAiStudioHeaders(apiKey, accept = 'application/json') {
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new Error('aistudio: missing API key for request headers');
  }
  return {
    'x-goog-api-key': apiKey,
    'content-type': 'application/json',
    accept,
  };
}

/**
 * Validate an AI Studio API key against `GET /v1beta/models?pageSize=1`.
 * Google returns 400 (`API_KEY_INVALID`), 401, or 403 for invalid keys.
 */
export async function validateAiStudioApiKey(fetchImpl, apiKey, signal) {
  try {
    const response = await fetchImpl(`${AISTUDIO_API_BASE}/models?pageSize=1`, {
      method: 'GET',
      headers: buildAiStudioHeaders(apiKey),
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    });
    await response.body?.cancel?.().catch(() => undefined);
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      return { valid: false, error: 'invalid_key' };
    }
    if (response.ok) return { valid: true };
    return { valid: false, error: 'server_error' };
  } catch {
    return { valid: false, error: 'network_error' };
  }
}

export async function createAiStudioApiKeySession(rawKey, rawLabel, fetchFn, signal) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!isAiStudioApiKey(key)) {
    throw new Error('API key must be a non-empty string without whitespace or control characters.');
  }
  const verdict = await validateAiStudioApiKey(fetchFn, key, signal);
  if (!verdict.valid) {
    if (verdict.error === 'invalid_key') {
      throw new AiStudioPermanentAuthError('Google AI Studio rejected this API key; verify it in aistudio.google.com.', 401);
    }
    throw new Error('Google AI Studio API key validation failed.');
  }
  const label = text(rawLabel);
  return {
    accessToken: key,
    refreshToken: AISTUDIO_API_KEY_SENTINEL,
    expiresAt: Number.MAX_SAFE_INTEGER,
    authMode: 'api_key',
    account: label ?? maskAiStudioApiKey(key),
  };
}

export async function refreshAiStudio(session) {
  return session;
}

/** Strip the `models/` resource prefix returned by Gemini `ListModels`. */
export function stripAiStudioModelPrefix(name) {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim();
  return trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed;
}

/** Whether a `ListModels` entry is a chat-capable generateContent model. */
export function isAiStudioChatModel(row) {
  if (!isRecord(row)) return false;
  const methods = Array.isArray(row.supportedGenerationMethods) ? row.supportedGenerationMethods : [];
  if (!methods.includes('generateContent')) return false;
  const id = stripAiStudioModelPrefix(row.name ?? row.id);
  if (!id) return false;
  if (/^gemini-decision(?:[.-]|$)/iu.test(id)) return false;
  if (/^(?:embedding|text-embedding|gemini-embedding|aqa|imagen|veo|lyria)/iu.test(id)) return false;
  if (/(?:-tts(?:-|$)|-robotics(?:-|$))/iu.test(id)) return false;
  return true;
}

/** Whether a `ListModels` or `GetModel` entry is a Gemini Decisions API model. */
export function isAiStudioDecisionModel(row) {
  if (!isRecord(row)) return false;
  const id = stripAiStudioModelPrefix(row.name ?? row.id);
  if (!id) return false;
  const methods = Array.isArray(row.supportedGenerationMethods) ? row.supportedGenerationMethods : [];
  if (methods.includes('generateContent')) return false;
  if (methods.some(m => typeof m === 'string' && /^(?:decisions?|createDecision|generateDecision)$/iu.test(m))) {
    return true;
  }
  return /^gemini-decision(?:[.-]|$)/iu.test(id);
}

export function parseAiStudioDecisionModelsPayload(payload) {
  const rawList = isRecord(payload) && Array.isArray(payload.models)
    ? payload.models
    : isRecord(payload) && (payload.name || payload.id) ? [payload] : [];
  const models = [];
  const seen = new Set();
  for (const row of rawList) {
    if (!isAiStudioDecisionModel(row)) continue;
    const id = stripAiStudioModelPrefix(row.name ?? row.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: text(row.displayName) ?? id,
      contextWindow: finitePositive(row.inputTokenLimit) ?? AISTUDIO_DECISION_CONTEXT_WINDOW,
      inputModalities: ['text', 'image', 'audio', 'video', 'document'],
      ...(text(row.description) ? { description: text(row.description) } : {}),
    });
  }
  return models;
}

export function aiStudioReasoning(id, row, ReasoningEffortId = (value) => value) {
  const supportsThinking = row?.thinking === true || /^gemini-(?:2\.5|[34])(?:[.-]|$)/iu.test(id);
  if (!supportsThinking) return undefined;
  const efforts = ['low', 'medium', 'high'].map(level => ({
    id: ReasoningEffortId(level),
    name: level[0].toUpperCase() + level.slice(1),
  }));
  return { efforts };
}

export function aiStudioThinkingConfig(model, effort, maxTokens, LlmError) {
  if (effort === undefined) return undefined;
  if (effort === 'off') return { includeThoughts: false, thinkingBudget: 0 };
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high') {
    throw new LlmError(`Google AI Studio model ${model} does not support reasoning effort ${effort}`, 'UNSUPPORTED_REASONING_EFFORT');
  }
  if (/^gemini-[34](?:[.-]|$)/iu.test(model)) {
    return { includeThoughts: true, thinkingLevel: effort.toUpperCase() };
  }
  const budget = effort === 'high' ? -1 : effort === 'medium' ? 4096 : 1024;
  if (maxTokens !== undefined && budget > 0 && maxTokens <= budget) {
    throw new LlmError(`Google AI Studio maxTokens must exceed the thinking budget (${budget}) for ${model}/${effort}`, 'INVALID_REQUEST');
  }
  return { includeThoughts: true, thinkingBudget: budget };
}

export function parseAiStudioModelsPayload(payload, ReasoningEffortId) {
  const rawList = isRecord(payload) && Array.isArray(payload.models) ? payload.models : [];
  const models = [];
  const seen = new Set();
  for (const row of rawList) {
    if (!isAiStudioChatModel(row)) continue;
    const id = stripAiStudioModelPrefix(row.name ?? row.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const modalities = /^gemini-|^gemma-[34]/iu.test(id) ? ['text', 'image'] : ['text'];
    const reasoning = aiStudioReasoning(id, row, ReasoningEffortId);
    models.push({
      id,
      name: text(row.displayName) ?? id,
      contextWindow: finitePositive(row.inputTokenLimit) ?? AISTUDIO_CONTEXT_WINDOW,
      maxOutputTokens: finitePositive(row.outputTokenLimit),
      inputModalities: modalities,
      ...(reasoning ? { reasoning } : {}),
    });
  }
  return models;
}

export async function fetchAiStudioModels(session, fetchFn, signal, ReasoningEffortId) {
  const all = [];
  const seen = new Set();
  let pageToken;
  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const query = pageToken ? `?pageSize=100&pageToken=${encodeURIComponent(pageToken)}` : '?pageSize=100';
    const response = await fetchFn(`${AISTUDIO_API_BASE}/models${query}`, {
      method: 'GET',
      headers: buildAiStudioHeaders(session.accessToken),
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    });
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new AiStudioPermanentAuthError('Google AI Studio API key is invalid or unauthorized.', response.status);
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(`Google AI Studio model discovery failed (HTTP ${response.status}).`);
    }
    const payload = await response.json();
    for (const model of parseAiStudioModelsPayload(payload, ReasoningEffortId)) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      all.push(model);
    }
    const next = text(payload?.nextPageToken);
    if (!next) break;
    pageToken = next;
  }
  return all;
}

/**
 * Discover Gemini Decisions API models (`gemini-decision-2`, `gemini-decision-1`, …).
 * Reads paginated `GET /v1beta/models` first; if known decision models are
 * omitted from `ListModels`, probes `GET /v1beta/models/{id}` directly so
 * accessible decision models still appear.
 */
export async function fetchAiStudioDecisionModels(session, fetchFn, signal) {
  const all = [];
  const seen = new Set();
  let pageToken;
  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const query = pageToken ? `?pageSize=100&pageToken=${encodeURIComponent(pageToken)}` : '?pageSize=100';
    const response = await fetchFn(`${AISTUDIO_API_BASE}/models${query}`, {
      method: 'GET',
      headers: buildAiStudioHeaders(session.accessToken),
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    });
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new AiStudioPermanentAuthError('Google AI Studio API key is invalid or unauthorized.', response.status);
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(`Google AI Studio decision model discovery failed (HTTP ${response.status}).`);
    }
    const payload = await response.json();
    for (const model of parseAiStudioDecisionModelsPayload(payload)) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      all.push(model);
    }
    const next = text(payload?.nextPageToken);
    if (!next) break;
    pageToken = next;
  }
  const missingKnown = AISTUDIO_KNOWN_DECISION_MODELS.filter(id => !seen.has(id));
  if (missingKnown.length > 0) {
    const probed = await Promise.all(missingKnown.map(async (id) => {
      try {
        const response = await fetchFn(`${AISTUDIO_API_BASE}/models/${encodeURIComponent(id)}`, {
          method: 'GET',
          headers: buildAiStudioHeaders(session.accessToken),
          redirect: 'error',
          ...(signal === undefined ? {} : { signal }),
        });
        if (!response.ok) {
          await response.body?.cancel?.().catch(() => undefined);
          return [];
        }
        return parseAiStudioDecisionModelsPayload(await response.json());
      } catch {
        return [];
      }
    }));
    for (const rows of probed) {
      for (const model of rows) {
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        all.push(model);
      }
    }
  }
  all.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true, sensitivity: 'base' }));
  return all;
}

function parseImageDataUrl(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (match) {
    return { type: 'image', mime_type: match[1].trim(), data: match[2].trim() };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { type: 'image', uri: trimmed };
  }
  return undefined;
}

function isDecisionContentBlock(value) {
  return isRecord(value) && typeof value.type === 'string' && value.type.trim().length > 0;
}

/** Convert System One `state` + optional `images` into Google Decisions API `input`. */
export function buildAiStudioDecisionInput(state, images) {
  const imageBlocks = Array.isArray(images)
    ? images.map(parseImageDataUrl).filter(Boolean)
    : [];
  if (imageBlocks.length === 0) {
    if (typeof state === 'string') return state;
    if (Array.isArray(state) && state.length > 0 && state.every(isDecisionContentBlock)) {
      return state;
    }
    return JSON.stringify(state);
  }
  const blocks = [];
  if (typeof state === 'string') {
    if (state.length > 0) blocks.push({ type: 'text', text: state });
  } else if (Array.isArray(state) && state.length > 0 && state.every(isDecisionContentBlock)) {
    blocks.push(...state);
  } else if (state !== undefined && state !== null) {
    blocks.push({ type: 'text', text: JSON.stringify(state) });
  }
  blocks.push(...imageBlocks);
  return blocks;
}

/** Execute one `POST https://generativelanguage.googleapis.com/v1beta/decisions` call. */
export async function callAiStudioDecision({ apiKey, body, fetchFn, signal }) {
  if (isRecord(body?.questions)) {
    for (const [name, q] of Object.entries(body.questions)) {
      if (isRecord(q) && q.type === 'box') {
        throw new Error(`Google AI Studio Decisions API does not support "box" question ${JSON.stringify(name)} (supported types: noul, choice, score).`);
      }
    }
  }
  const payload = {
    model: text(body?.model) ?? AISTUDIO_DEFAULT_DECISION_MODEL,
    input: body?.input !== undefined ? body.input : buildAiStudioDecisionInput(body?.state, body?.images),
    questions: body?.questions ?? {},
  };
  return fetchFn(`${AISTUDIO_API_BASE}${AISTUDIO_DECISIONS_PATH}`, {
    method: 'POST',
    headers: buildAiStudioHeaders(apiKey),
    body: JSON.stringify(payload),
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  });
}

/** Gemini Developer API publishes no public balance/quota endpoint. */
export async function fetchAiStudioUsage() {
  return { supported: false, windows: [] };
}

function toolResultValue(block) {
  const joined = block.content.map(part => part.type === 'text' ? part.text : '').join('');
  let parsed;
  try {
    parsed = JSON.parse(joined);
  } catch {
    return { output: joined, ...(block.isError === true ? { isError: true } : {}) };
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return { ...parsed, ...(block.isError === true ? { isError: true } : {}) };
  }
  return { output: parsed, ...(block.isError === true ? { isError: true } : {}) };
}

function requiresThoughtSignatures(model) {
  return typeof model === 'string' && /^gemini-[34](?:[.-]|$)/iu.test(model.trim());
}

function replayBlocks(message, model) {
  const source = message.source;
  if (model !== undefined && (source?.kind !== 'model' || (source.provider !== AISTUDIO_LLM_ROUTE && source.provider !== AISTUDIO_PROVIDER_ID) || source.model !== model)) {
    return [];
  }
  if (source?.kind !== 'model' || !isRecord(source.replayState)) return [];
  const envelope = source.replayState;
  const response = envelope.response;
  if (!isRecord(response) || response.kind !== 'aistudio' || response.version !== 1 || !Array.isArray(envelope.blocks)) return [];
  return envelope.blocks.map(entry => {
    if (!isRecord(entry)) return {};
    const signature = entry.thoughtSignature;
    return typeof signature === 'string' && signature.length > 0 ? { thoughtSignature: signature } : {};
  });
}

export function toAiStudioContents(messages, model, deps) {
  const { withToolResultImages, ToolCallId, LlmError } = deps;
  const out = [];
  const callNames = new Map();
  const normalized = typeof withToolResultImages === 'function' ? withToolResultImages(messages) : messages;
  for (const message of normalized) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      const id = message.toolCallId ?? message.tool_call_id
        ?? (message.source?.kind === 'tool' ? String(message.source.callId) : undefined);
      if (id === undefined) throw new LlmError('tool result has no call id', 'INVALID_REQUEST');
      const part = {
        functionResponse: {
          id,
          name: callNames.get(id) ?? '',
          response: toolResultValue({
            type: 'tool-result',
            toolCallId: ToolCallId(id),
            content: message.content,
            ...(message.isError === true ? { isError: true } : {}),
          }),
        },
      };
      const previous = out.at(-1);
      if (previous?.role === 'user') previous.parts.push(part);
      else out.push({ role: 'user', parts: [part] });
      continue;
    }
    const role = message.role === 'assistant' ? 'model' : 'user';
    const metadata = replayBlocks(message, model);
    const parts = [];
    let sawFunctionCall = false;
    for (let index = 0; index < message.content.length; index++) {
      const block = message.content[index];
      switch (block.type) {
        case 'text':
          parts.push({
            text: block.text.trim().length > 0 ? block.text : '.',
            ...(metadata[index]?.thoughtSignature === undefined ? {} : { thoughtSignature: metadata[index].thoughtSignature }),
          });
          break;
        case 'reasoning': {
          const thoughtSignature = metadata[index]?.thoughtSignature;
          if (thoughtSignature !== undefined) parts.push({ thought: true, text: block.text, thoughtSignature });
          break;
        }
        case 'image':
          if ('dataBase64' in block) {
            parts.push({
              inlineData: { mimeType: block.mediaType, data: block.dataBase64 },
              ...(metadata[index]?.thoughtSignature === undefined ? {} : { thoughtSignature: metadata[index].thoughtSignature }),
            });
          }
          break;
        case 'tool-call': {
          callNames.set(String(block.id), block.name);
          let args;
          try {
            args = JSON.parse(block.arguments);
          } catch {
            args = {};
          }
          const replaySignature = metadata[index]?.thoughtSignature;
          const thoughtSignature = replaySignature ?? (!sawFunctionCall && requiresThoughtSignatures(model)
            ? SKIP_THOUGHT_SIGNATURE_VALIDATOR
            : undefined);
          parts.push({
            functionCall: { id: String(block.id), name: block.name, args },
            ...(thoughtSignature === undefined ? {} : { thoughtSignature }),
          });
          sawFunctionCall = true;
          break;
        }
        case 'tool-result': {
          const id = String(block.toolCallId);
          parts.push({
            functionResponse: {
              id,
              name: callNames.get(id) ?? '',
              response: toolResultValue(block),
            },
          });
          break;
        }
        default:
          break;
      }
    }
    if (parts.length === 0) continue;
    const previous = out.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else out.push({ role, parts });
  }
  return out;
}

export function toAiStudioRequest(options, messages, deps) {
  const { toAntigravityTools, LlmError } = deps;
  const tools = typeof toAntigravityTools === 'function'
    ? toAntigravityTools(options.tools ?? [], options.model)
    : (options.tools ?? []).length > 0
      ? [{ functionDeclarations: [...(options.tools ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(t => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }]
      : [];
  const thinkingConfig = aiStudioThinkingConfig(options.model, options.reasoningEffort, options.maxTokens, LlmError);
  const generationConfig = {
    ...(options.maxTokens === undefined ? {} : { maxOutputTokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop === undefined || options.stop.length === 0 ? {} : { stopSequences: options.stop }),
    ...(thinkingConfig === undefined ? {} : { thinkingConfig }),
  };
  const systemTexts = messages.flatMap(message => message.role === 'system'
    ? message.content.filter(block => block.type === 'text').map(block => block.text)
    : []);
  const system = options.system ?? (systemTexts.length > 0 ? systemTexts.join('\n\n') : undefined);
  return {
    contents: toAiStudioContents(messages, options.model, deps),
    ...(system === undefined || system.length === 0 ? {} : { systemInstruction: { parts: [{ text: system }] } }),
    ...(tools.length === 0 ? {} : { tools, toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }),
    ...(Object.keys(generationConfig).length === 0 ? {} : { generationConfig }),
  };
}

export function createAiStudioStreamTranslator(deps, attachments, signal) {
  const { ToolCallId, EMPTY_RESPONSE_CODE, mapAntigravityUsage, AntigravityOutputImages } = deps;
  const blocks = new Map();
  const closed = [];
  let nextIndex = 0;
  let sawContent = false;
  let sawThoughtImage = false;
  let sawReasoning = false;
  let sawToolCall = false;
  let terminated = false;
  let usage;
  const images = typeof AntigravityOutputImages === 'function' ? new AntigravityOutputImages(attachments, signal) : undefined;

  const open = (key, kind, chunks, values = {}) => {
    const block = { index: nextIndex++, kind, text: '', ...values };
    blocks.set(key, block);
    chunks.push({ type: 'block-start', index: block.index, blockType: kind });
    return block;
  };
  const close = (key, chunks) => {
    const block = blocks.get(key);
    if (block === undefined) return;
    blocks.delete(key);
    let content;
    if (block.kind === 'text') content = { type: 'text', text: block.text };
    else if (block.kind === 'reasoning') content = { type: 'reasoning', text: block.text };
    else {
      content = {
        type: 'tool-call',
        id: ToolCallId(block.id ?? `call_${randomUUID().replaceAll('-', '')}`),
        name: block.name ?? '',
        arguments: block.text,
      };
    }
    closed[block.index] = block.thoughtSignature === undefined ? {} : { thoughtSignature: block.thoughtSignature };
    chunks.push({ type: 'block-end', index: block.index, block: content });
  };
  const closeAll = (chunks) => {
    for (const key of [...blocks.keys()]) close(key, chunks);
  };
  const finish = (reason) => {
    const replayState = { response: { kind: 'aistudio', version: 1 }, blocks: closed };
    if (!sawContent && (!sawReasoning || sawThoughtImage)) {
      return { type: 'finish', reason: { kind: 'error', failure: { message: 'Google AI Studio returned no content', code: EMPTY_RESPONSE_CODE } } };
    }
    if (reason === 'MAX_TOKENS') return { type: 'finish', reason: { kind: 'max-tokens' }, replayState };
    if (reason === 'SAFETY' || reason === 'RECITATION' || reason === 'BLOCKLIST') {
      return { type: 'finish', reason: { kind: 'error', failure: { message: `Google AI Studio blocked the response (${reason})`, code: 'CONTENT_FILTER' } } };
    }
    return { type: 'finish', reason: { kind: sawToolCall ? 'tool-calls' : 'stop' }, replayState };
  };
  return {
    async push(event) {
      if (terminated) return [];
      const chunks = [];
      const root = isRecord(event?.response) ? event.response : event;
      if (root?.usageMetadata !== undefined) {
        usage = mapAntigravityUsage(root.usageMetadata);
      }
      const candidate = root?.candidates?.[0];
      for (const [partIndex, part] of (candidate?.content?.parts ?? []).entries()) {
        if (part.thought === true && part.inlineData !== undefined) {
          closeAll(chunks);
          sawThoughtImage = true;
          continue;
        }
        if (part.inlineData !== undefined && images !== undefined) {
          closeAll(chunks);
          const image = await images.store(part.inlineData);
          if (image !== undefined) {
            const index = nextIndex++;
            chunks.push({ type: 'block-start', index, blockType: 'image' });
            chunks.push({ type: 'block-end', index, block: image });
            closed[index] = part.thoughtSignature === undefined ? {} : { thoughtSignature: part.thoughtSignature };
            sawContent = true;
          }
          continue;
        }
        if (part.text !== undefined) {
          const kind = part.thought === true ? 'reasoning' : 'text';
          for (const key of [...blocks.keys()]) {
            if (key !== kind) close(key, chunks);
          }
          const block = blocks.get(kind) ?? open(kind, kind, chunks);
          if (part.text.length > 0) {
            block.text += part.text;
            chunks.push({ type: 'block-delta', index: block.index, delta: part.text });
          }
          if (part.thoughtSignature !== undefined) block.thoughtSignature = part.thoughtSignature;
          if (kind === 'reasoning') sawReasoning = true;
          else if (part.text.length > 0) sawContent = true;
          continue;
        }
        if (part.functionCall !== undefined) {
          closeAll(chunks);
          const id = part.functionCall.id ?? `call_${randomUUID().replaceAll('-', '')}`;
          const args = JSON.stringify(part.functionCall.args ?? {});
          const key = `tool:${partIndex}:${id}`;
          const block = open(key, 'tool-call', chunks, {
            id,
            name: part.functionCall.name,
            ...(part.thoughtSignature === undefined ? {} : { thoughtSignature: part.thoughtSignature }),
          });
          block.text = args;
          if (args.length > 0) chunks.push({ type: 'block-delta', index: block.index, delta: args });
          close(key, chunks);
          sawContent = true;
          sawToolCall = true;
        }
      }
      if (candidate?.finishReason !== undefined) {
        closeAll(chunks);
        if (usage !== undefined) chunks.push({ type: 'usage', usage });
        chunks.push(finish(candidate.finishReason));
        terminated = true;
      }
      return chunks;
    },
    end() {
      if (terminated) return [];
      const chunks = [];
      closeAll(chunks);
      if (usage !== undefined) chunks.push({ type: 'usage', usage });
      chunks.push(finish(undefined));
      terminated = true;
      return chunks;
    },
  };
}

export async function* streamAiStudio(body, deps, attachments, signal, onActivity) {
  const { parseSse } = deps;
  const translator = createAiStudioStreamTranslator(deps, attachments, signal);
  for await (const raw of parseSse(body, onActivity)) {
    signal?.throwIfAborted();
    const data = raw.data.trim();
    if (!data || data === '[DONE]') continue;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    for (const chunk of await translator.push(event)) yield chunk;
  }
  for (const chunk of translator.end()) yield chunk;
}

export function createAiStudioAdapterClass(deps) {
  const {
    LlmError, httpLlmError, idleWatchdog, mapFetchFailure,
    ModelCatalogCache, unionAccountCatalogs, DISCOVERY_TIMEOUT_MS,
    proxiedFetch, resolveImages, ReasoningEffortId,
  } = deps;
  const Base = createAggregatorAdapterClass(deps, {
    name: AISTUDIO_DISPLAY_NAME,
    contextWindow: AISTUDIO_CONTEXT_WINDOW,
    maxTokens: AISTUDIO_DEFAULT_MAX_TOKENS,
    fetchModels: (session, fetchFn, signal) => fetchAiStudioModels(session, fetchFn, signal, ReasoningEffortId),
  });
  return class AiStudioAdapter extends Base {
    constructor(options) {
      super(options);
      this.decisionCatalogs = new Map();
    }
    decisionCatalogFor(account) {
      if (!this.decisionCatalogs.has(account)) {
        this.decisionCatalogs.set(account, new ModelCatalogCache());
      }
      return this.decisionCatalogs.get(account);
    }
    clearAccountCatalog(account) {
      super.clearAccountCatalog(account);
      if (account !== undefined) {
        this.decisionCatalogs.get(account)?.invalidate();
      } else {
        for (const cache of this.decisionCatalogs.values()) cache.invalidate();
      }
    }
    async listDecisionModels(account, signal, preferCached = false) {
      if (account === undefined) {
        const accounts = (await this.options.tokens.list()).map(({ key }) => key);
        return unionAccountCatalogs(
          accounts,
          (key, childSignal) => this.listDecisionModels(key, childSignal, preferCached),
          { timeoutMs: DISCOVERY_TIMEOUT_MS, signal },
        );
      }
      signal?.throwIfAborted();
      const session = await this.options.tokens.peek(account);
      if (!session) return [];
      return this.decisionCatalogFor(account).get(
        async () => fetchAiStudioDecisionModels(await this.options.tokens.session(account), this.options.fetchFn ?? proxiedFetch, signal),
        preferCached,
      );
    }
    async *streamCore(options, account) {
      const fetchFn = this.options.fetchFn ?? proxiedFetch;
      const session = await this.options.tokens.session(account);
      const attachments = this.options.resolveAttachments?.();
      const resolved = typeof resolveImages === 'function'
        ? await resolveImages(options.messages, attachments, options.signal)
        : options.messages;
      const body = toAiStudioRequest(options, resolved, deps);
      const url = `${AISTUDIO_API_BASE}/models/${encodeURIComponent(options.model)}:streamGenerateContent?alt=sse`;
      const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
      try {
        let response;
        try {
          response = await fetchFn(url, {
            method: 'POST',
            headers: buildAiStudioHeaders(session.accessToken, 'text/event-stream'),
            body: JSON.stringify(body),
            redirect: 'error',
            signal: watchdog.signal,
          });
        } catch (error) {
          throw mapFetchFailure('Google AI Studio', error, watchdog, options.signal);
        }
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) {
            await response.body?.cancel?.().catch(() => undefined);
            throw new LlmError('Google AI Studio rejected this API key.', 'INVALID_CREDENTIAL', { status: response.status });
          }
          throw await httpLlmError(response, 'Google AI Studio');
        }
        if (!response.body) {
          throw new LlmError('Google AI Studio returned an empty response body.', 'STREAM_CLOSED');
        }
        yield* observeUsage(streamAiStudio(response.body, deps, attachments, watchdog.signal, watchdog.pulse), {
          sink: this.options.onMetrics,
          provider: 'aistudio',
          options,
          delegated: this.options.isDelegated?.(options.sessionId) === true,
        });
      } catch (error) {
        if (error instanceof LlmError) throw error;
        throw mapFetchFailure('Google AI Studio', error, watchdog, options.signal);
      } finally {
        watchdog.stop();
      }
    }
  };
}
