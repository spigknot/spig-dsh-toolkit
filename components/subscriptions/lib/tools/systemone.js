/**
 * `systemone_decide` tool: run calibrated System One decisions (noul, choice,
 * score, box) against TypeSafe Jev (`https://api.typesafe.ai/v1/systemone`),
 * Google AI Studio (`https://generativelanguage.googleapis.com/v1beta/decisions`),
 * or Liquid AI d1 (`https://api.liquid.ai/decisions/v1/systemone`).
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { httpLlmError } from '../providers/common.js';
import { proxiedFetch } from '../http.js';
import { callTypeSafeSystemOne, TYPESAFE_DEFAULT_MODEL } from '../typesafe-provider.js';
import { callAiStudioDecision, buildAiStudioDecisionInput, AISTUDIO_DEFAULT_DECISION_MODEL } from '../aistudio-provider.js';
import { callLiquidSystemOne, LIQUID_DEFAULT_DECISION_MODEL } from '../liquid-provider.js';
import { resolveDecisionPriority } from '../decision-priority.js';

const VALID_PROVIDERS = new Set(['typesafe', 'aistudio', 'liquid']);
const VALID_QUESTION_TYPES = new Set(['noul', 'choice', 'score', 'box']);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate and normalize arguments for one System One decision call. */
export function buildSystemOneRequest(args) {
  if (!isRecord(args)) throw new Error('systemone_decide: arguments must be an object');
  const provider = args.provider === undefined ? undefined : String(args.provider).trim().toLowerCase();
  if (provider !== undefined && !VALID_PROVIDERS.has(provider)) {
    throw new Error('systemone_decide: provider must be "typesafe", "aistudio", or "liquid"');
  }
  if (args.state === undefined || args.state === null) {
    throw new Error('systemone_decide: state is required');
  }
  if (!isRecord(args.questions) || Object.keys(args.questions).length === 0) {
    throw new Error('systemone_decide: questions must be a non-empty object');
  }
  for (const [name, q] of Object.entries(args.questions)) {
    if (!isRecord(q) || typeof q.type !== 'string' || !VALID_QUESTION_TYPES.has(q.type)) {
      throw new Error(`systemone_decide: question ${JSON.stringify(name)} must have type noul, choice, score, or box`);
    }
    if (q.type === 'choice' && (!isRecord(q.criteria) || Object.keys(q.criteria).length === 0)) {
      throw new Error(`systemone_decide: choice question ${JSON.stringify(name)} requires a non-empty criteria object`);
    }
    if (q.type === 'score' && (!Array.isArray(q.criteria) || q.criteria.length === 0)) {
      throw new Error(`systemone_decide: score question ${JSON.stringify(name)} requires a non-empty criteria array`);
    }
  }
  const model = typeof args.model === 'string' && args.model.trim().length > 0 ? args.model.trim() : undefined;
  const longContext = args.long_context === true;
  const assets = isRecord(args.assets) && Object.keys(args.assets).length > 0 ? args.assets : undefined;
  const images = Array.isArray(args.images) && args.images.length > 0 ? args.images.filter(v => typeof v === 'string' && v.length > 0) : undefined;
  return { provider, model, state: args.state, questions: args.questions, longContext, assets, images };
}

export function parseSystemOneResponse(provider, payload, fallbackModel = '') {
  const body = isRecord(payload) ? payload : {};
  let usage = { input_tokens: 0, output_tokens: 0 };
  if (isRecord(body.usage)) {
    usage = { ...body.usage };
    if (typeof usage.input_tokens !== 'number' && typeof usage.total_input_tokens === 'number') {
      usage.input_tokens = usage.total_input_tokens;
    }
    if (typeof usage.output_tokens !== 'number') {
      usage.output_tokens = typeof usage.total_output_tokens === 'number' ? usage.total_output_tokens : 0;
    }
  }
  return {
    provider,
    model: typeof body.model === 'string' && body.model.length > 0 ? body.model : fallbackModel,
    answers: isRecord(body.answers) ? body.answers : {},
    usage,
  };
}

function inferProviderFromModel(model) {
  if (typeof model !== 'string') return undefined;
  if (/^jev(?:[-:]|$)/iu.test(model)) return 'typesafe';
  if (/^gemini-decision(?:[.-]|$)/iu.test(model)) return 'aistudio';
  if (/^d1(?:[.:-]|$)/iu.test(model)) return 'liquid';
  return undefined;
}

async function resolveCandidates({ requested, model, typesafeTokens, aistudioTokens, liquidTokens, providerEnabled, decisionPriority }) {
  const isAllowed = (id) => providerEnabled === undefined || providerEnabled(id) !== false;
  const tokensByProvider = { typesafe: typesafeTokens, aistudio: aistudioTokens, liquid: liquidTokens };
  const defaultModelFor = (id) => (
    id === 'typesafe' ? TYPESAFE_DEFAULT_MODEL
      : id === 'aistudio' ? AISTUDIO_DEFAULT_DECISION_MODEL
        : LIQUID_DEFAULT_DECISION_MODEL
  );
  const saved = typeof decisionPriority === 'function' ? decisionPriority() : decisionPriority;
  const savedByProvider = new Map((Array.isArray(saved) ? saved : []).map(entry => [entry.provider, entry.model]));
  const inferred = inferProviderFromModel(model);
  const target = requested ?? inferred;
  if (target !== undefined) {
    if (isAllowed(target)) {
      const tokens = tokensByProvider[target];
      if (tokens) {
        const accounts = await tokens.list();
        if (accounts.length > 0) {
          return [{ id: target, tokens, model: model ?? savedByProvider.get(target) ?? defaultModelFor(target) }];
        }
      }
    }
    throw new Error(`systemone_decide: no active ${target} account configured (add an API key in Settings → Subscriptions → Decisions)`);
  }
  const available = new Set();
  for (const id of ['typesafe', 'aistudio', 'liquid']) {
    if (!isAllowed(id)) continue;
    const tokens = tokensByProvider[id];
    if (!tokens) continue;
    const accounts = await tokens.list();
    if (accounts.length > 0) available.add(id);
  }
  const ordered = resolveDecisionPriority(saved, available);
  if (ordered.length > 0) {
    return ordered.map(entry => ({
      id: entry.provider,
      tokens: tokensByProvider[entry.provider],
      model: entry.model || defaultModelFor(entry.provider),
    }));
  }
  throw new Error('systemone_decide: no TypeSafe Jev, Google AI Studio, or Liquid AI account configured (add an API key in Settings → Subscriptions → Decisions)');
}

export function createSystemOneTool(options) {
  const fetchFn = options.fetchFn ?? proxiedFetch;
  return defineTool({
    name: 'systemone_decide',
    description: 'Run fast, calibrated System One structured decisions (yes/no noul, choice, score, or bounding box) via TypeSafe Jev, Google AI Studio (gemini-decision-2), or Liquid AI d1.',
    parameters: {
      provider: {
        type: 'string',
        enum: ['typesafe', 'aistudio', 'liquid'],
        description: 'Optional backend provider: "typesafe" (TypeSafe Jev), "aistudio" (Google AI Studio Decisions), or "liquid" (Liquid AI d1). Auto-selected when omitted.',
      },
      model: {
        type: 'string',
        description: 'Optional model ID (e.g. "jev-latest", "jev-1.16.0", "gemini-decision-2", "d1", "d1.3", "d1.3-ultra"). Defaults to the provider default.',
      },
      state: {
        type: 'json',
        description: 'The text, JSON object, or array to evaluate.',
        required: true,
      },
      questions: {
        type: 'json',
        required: true,
        description: 'Named typed questions keyed by id. Each entry has type "noul" | "choice" | "score" | "box", instructions, and criteria where required.',
      },
      assets: {
        type: 'json',
        description: 'Optional TypeSafe image assets keyed by placeholder name.',
      },
      images: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional image data URLs (base64) for Liquid AI or Google AI Studio Decisions.',
      },
      long_context: {
        type: 'boolean',
        description: 'TypeSafe only: set true to opt into 262k long-context mode.',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          provider: { type: 'string', required: true },
          model: { type: 'string', required: true },
          answers: { type: 'json', required: true },
          usage: { type: 'json', required: true },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: JSON.stringify(value, null, 2),
      }],
      presentationMeta: (_args, value) => value,
    },
    presentCall: args => {
      const count = isRecord(args.questions) ? Object.keys(args.questions).length : 0;
      const target = args.provider ?? args.model ?? 'System One';
      return {
        card: 'generic',
        title: `systemone_decide (${target}): ${count} question${count === 1 ? '' : 's'}`,
        kind: 'other',
      };
    },
    async execute(args, exec) {
      const req = buildSystemOneRequest(args);
      const candidates = await resolveCandidates({
        requested: req.provider,
        model: req.model,
        typesafeTokens: options.typesafeTokens,
        aistudioTokens: options.aistudioTokens,
        liquidTokens: options.liquidTokens,
        providerEnabled: options.providerEnabled,
        decisionPriority: options.decisionPriority,
      });
      const failures = [];
      for (let i = 0; i < candidates.length; i++) {
        const chosen = candidates[i];
        const model = chosen.model;
        try {
          const session = await chosen.tokens.session();
          if (chosen.id === 'aistudio') {
            const body = {
              model,
              input: buildAiStudioDecisionInput(req.state, req.images),
              questions: req.questions,
            };
            const response = await callAiStudioDecision({ apiKey: session.accessToken, body, fetchFn, signal: exec.signal });
            if (!response.ok) {
              throw await httpLlmError(response, 'Google AI Studio');
            }
            return parseSystemOneResponse('aistudio', await response.json(), model);
          }
          const body = {
            model,
            state: req.state,
            questions: req.questions,
            ...(chosen.id === 'typesafe' && req.assets ? { assets: req.assets } : {}),
            ...(chosen.id === 'liquid' && req.images ? { images: req.images } : {}),
          };
          const response = chosen.id === 'typesafe'
            ? await callTypeSafeSystemOne({ apiKey: session.accessToken, body, longContext: req.longContext, fetchFn, signal: exec.signal })
            : await callLiquidSystemOne({ apiKey: session.accessToken, body, fetchFn, signal: exec.signal });
          if (!response.ok) {
            throw await httpLlmError(response, chosen.id === 'typesafe' ? 'TypeSafe Jev' : 'Liquid AI');
          }
          return parseSystemOneResponse(chosen.id, await response.json(), model);
        } catch (error) {
          if (exec?.signal?.aborted || i === candidates.length - 1) {
            if (failures.length === 0) throw error;
            const lastMessage = error instanceof Error ? error.message : String(error);
            failures.push(`${chosen.id} (${model}): ${lastMessage}`);
            throw new Error(`systemone_decide: all configured decision providers failed — ${failures.join('; ')}`, { cause: error });
          }
          const message = error instanceof Error ? error.message : String(error);
          failures.push(`${chosen.id} (${model}): ${message}`);
        }
      }
    },
  });
}
