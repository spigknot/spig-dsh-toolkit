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
const PROVIDER_LABELS = { typesafe: 'TypeSafe Jev', aistudio: 'Google AI Studio', liquid: 'Liquid AI' };
/** What each API reads. Anything else would be dropped without a word. */
const CAPABILITIES = {
  typesafe: new Set(['assets', 'box']),
  aistudio: new Set(['images']),
  liquid: new Set(['images', 'box']),
};
const IMAGE_RE = /^(?:data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+|https?:\/\/\S+)$/iu;
const ATTEMPT_TIMEOUT_MS = 20_000;
const TOTAL_TIMEOUT_MS = 45_000;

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
  const images = Array.isArray(args.images) && args.images.length > 0 ? args.images : undefined;
  const badImage = images?.findIndex(v => typeof v !== 'string' || !IMAGE_RE.test(v.trim())) ?? -1;
  if (badImage >= 0) {
    throw new Error(`systemone_decide: images[${badImage}] must be a base64 image data URL or an http(s) URL, not a file path`);
  }
  return { provider, model, state: args.state, questions: args.questions, longContext, assets, images };
}

export function parseSystemOneResponse(provider, payload, fallbackModel = '') {
  const body = isRecord(payload) ? payload : {};
  // An API that reports nothing did not necessarily charge nothing.
  const usage = isRecord(body.usage) ? { ...body.usage } : { reported: false };
  for (const [key, total] of [['input_tokens', 'total_input_tokens'], ['output_tokens', 'total_output_tokens']]) {
    if (typeof usage[key] !== 'number' && typeof usage[total] === 'number') usage[key] = usage[total];
  }
  return {
    provider,
    model: typeof body.model === 'string' && body.model.length > 0 ? body.model : fallbackModel,
    answers: isRecord(body.answers) ? body.answers : {},
    usage,
  };
}

const probability = value => typeof value === 'number' && value >= 0 && value <= 1;

/** Why an answer cannot be used, or undefined when it can. */
function answerProblem(question, answer) {
  if (!isRecord(answer)) return 'missing';
  if (answer.type !== undefined && answer.type !== question.type) return `answered as ${JSON.stringify(answer.type)}`;
  if (question.type === 'noul' && !probability(answer.noul)) return 'without a probability';
  if (question.type === 'choice' && !(typeof answer.choice === 'string' && Object.hasOwn(question.criteria, answer.choice))) return 'outside the given options';
  if (question.type === 'score' && !(Number.isFinite(answer.score) && answer.score >= 0 && answer.score <= question.criteria.length)) return 'outside the scale';
  if (question.type === 'box' && !Object.keys(answer).some(key => key !== 'type' && key !== 'confidence')) return 'without a box';
  return undefined;
}

/** A 200 without usable answers is a provider failure, never a negative answer. */
function assertAnswered(questions, answers, label) {
  const problems = Object.entries(questions).flatMap(([name, question]) => {
    const problem = answerProblem(question, answers[name]);
    return problem === undefined ? [] : [`${JSON.stringify(name)} ${problem}`];
  });
  if (problems.length > 0) throw new Error(`${label} returned an unusable answer: ${problems.join(', ')}`);
}

/**
 * Whether the provider refused this content. Another provider would refuse it
 * too, and sending it there only spreads the data. Google answers 400 for an
 * invalid key, which says nothing about the content.
 */
function isInputError(error) {
  if (![400, 413, 422].includes(error?.failure?.status)) return false;
  return !/api[ _-]?key/iu.test(error.message ?? '');
}

/** Input kinds of a request that not every provider reads. */
function requiredCapabilities(req) {
  return [
    ...(req.images ? ['images'] : []),
    ...(req.assets ? ['assets'] : []),
    ...(Object.values(req.questions).some(q => q.type === 'box') ? ['box'] : []),
  ];
}

const missingCapabilities = (id, needed) => needed.filter(kind => !CAPABILITIES[id].has(kind));

function inferProviderFromModel(model) {
  if (typeof model !== 'string') return undefined;
  if (/^jev(?:[-:]|$)/iu.test(model)) return 'typesafe';
  if (/^gemini-decision(?:[.-]|$)/iu.test(model)) return 'aistudio';
  if (/^d1(?:[.:-]|$)/iu.test(model)) return 'liquid';
  return undefined;
}

async function resolveCandidates({ requested, model, needed = [], isAllowed, typesafeTokens, aistudioTokens, liquidTokens, decisionPriority }) {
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
    const missing = missingCapabilities(target, needed);
    if (missing.length > 0) {
      throw new Error(`systemone_decide: ${PROVIDER_LABELS[target]} does not support ${missing.join(' or ')}; nothing was sent`);
    }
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
  const configured = resolveDecisionPriority(saved, available);
  const ordered = configured.filter(entry => missingCapabilities(entry.provider, needed).length === 0);
  if (configured.length > 0 && ordered.length === 0) {
    throw new Error(`systemone_decide: no configured decision provider supports ${needed.join(' with ')}; nothing was sent`);
  }
  if (ordered.length > 0) {
    return ordered.map(entry => ({
      id: entry.provider,
      tokens: tokensByProvider[entry.provider],
      model: entry.model || defaultModelFor(entry.provider),
    }));
  }
  throw new Error('systemone_decide: no TypeSafe Jev, Google AI Studio, or Liquid AI account configured (add an API key in Settings → Subscriptions → Decisions)');
}

/** Settles with `work`, or rejects as soon as `signal` aborts, even if the work ignores it. */
function untilAborted(work, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** One attempt against one provider. Throws unless every question has a usable answer. */
async function decideWith({ id, tokens, model }, req, fetchFn, signal) {
  const { accessToken: apiKey } = await tokens.session();
  let response;
  if (id === 'aistudio') {
    const body = { model, input: buildAiStudioDecisionInput(req.state, req.images), questions: req.questions };
    response = await callAiStudioDecision({ apiKey, body, fetchFn, signal });
  } else if (id === 'typesafe') {
    const body = { model, state: req.state, questions: req.questions, ...(req.assets ? { assets: req.assets } : {}) };
    response = await callTypeSafeSystemOne({ apiKey, body, longContext: req.longContext, fetchFn, signal });
  } else {
    const body = { model, state: req.state, questions: req.questions, ...(req.images ? { images: req.images } : {}) };
    response = await callLiquidSystemOne({ apiKey, body, fetchFn, signal });
  }
  if (!response.ok) throw await httpLlmError(response, PROVIDER_LABELS[id]);
  const result = parseSystemOneResponse(id, await response.json(), model);
  assertAnswered(req.questions, result.answers, PROVIDER_LABELS[id]);
  return result;
}

/**
 * The decision chain set in Settings → Subscriptions → Decisions, shared by the
 * tool and by the `spigDecisionV1` service.
 *
 * A provider the caller names is the only one tried. Otherwise the next one is
 * tried after a failure, except when the content itself was refused.
 */
export function createDecisionRunner(options) {
  const fetchFn = options.fetchFn ?? proxiedFetch;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS;
  const { providerEnabled } = options;
  // Allowed when the session started and still allowed now, so a revocation applies at once.
  const allowedFor = (createdAt) => (id) => providerEnabled === undefined
    || (providerEnabled(id) !== false && (createdAt === undefined || providerEnabled(id, createdAt) !== false));
  const candidatesFor = (req, isAllowed) => resolveCandidates({
    requested: req.provider, model: req.model, needed: requiredCapabilities(req), isAllowed,
    typesafeTokens: options.typesafeTokens, aistudioTokens: options.aistudioTokens, liquidTokens: options.liquidTokens,
    decisionPriority: options.decisionPriority,
  });
  return {
    /** The provider and model that would answer first, or undefined for none. */
    async first() {
      try {
        const [{ id, model }] = await candidatesFor({ questions: {} }, allowedFor());
        return { provider: id, model };
      } catch { return undefined; }
    },
    async decide(args, { signal, createdAt, timeoutMs = TOTAL_TIMEOUT_MS } = {}) {
      const req = buildSystemOneRequest(args);
      const isAllowed = allowedFor(createdAt);
      const deadline = AbortSignal.timeout(timeoutMs);
      const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
      const candidates = await untilAborted(candidatesFor(req, isAllowed), stop);
      const failures = [];
      for (const [i, candidate] of candidates.entries()) {
        const attempt = AbortSignal.any([stop, AbortSignal.timeout(attemptTimeoutMs)]);
        try {
          if (!isAllowed(candidate.id)) throw new Error('turned off meanwhile');
          return await untilAborted(decideWith(candidate, req, fetchFn, attempt), attempt);
        } catch (error) {
          signal?.throwIfAborted();
          const last = i === candidates.length - 1 || deadline.aborted || isInputError(error);
          if (last && failures.length === 0) throw error;
          failures.push(`${candidate.id} (${candidate.model}): ${error instanceof Error ? error.message : String(error)}`);
          if (last) throw new Error(`systemone_decide: all attempted decision providers failed — ${failures.join('; ')}`, { cause: error });
        }
      }
    },
  };
}

export function createSystemOneTool(options) {
  const runner = options.runner ?? createDecisionRunner(options);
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
        description: 'Optional image assets keyed by placeholder name. TypeSafe only.',
      },
      images: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional image data URLs (base64), not file paths. Google AI Studio and Liquid AI only.',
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
    execute: (args, exec) => runner.decide(args, { signal: exec?.signal, createdAt: exec?.agent?.session?.header?.createdAt }),
  });
}
