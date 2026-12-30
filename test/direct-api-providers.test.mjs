/**
 * Unit & contract tests for the 2nd-row Direct providers (TypeSafe Jev,
 * Google AI Studio, Liquid AI), the Google -> Antigravity tab rename, the
 * two-row Direct tab layout, and the shared `systemone_decide` tool.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LlmAdapter, LlmError, EMPTY_RESPONSE_CODE, QUOTA_EXCEEDED_CODE, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { parseSse } from '../components/subscriptions/lib/translate/sse.js';
import { toChatMessages, toChatTools, streamChatCompletions } from '../components/subscriptions/lib/translate/chat-completions.js';
import { toAntigravityTools, mapAntigravityUsage } from '../components/subscriptions/lib/translate/antigravity.js';
import { withToolResultImages } from '../components/subscriptions/lib/translate/resolved.js';
import { ToolCallId } from '../components/subscriptions/lib/compat.js';
import { ModelCatalogCache, httpLlmError, idleWatchdog, mapFetchFailure, mergeReasoning } from '../components/subscriptions/lib/providers/common.js';
import { unionAccountCatalogs, DISCOVERY_TIMEOUT_MS } from '../components/subscriptions/lib/providers/accounts.js';
import { DEFAULT_RATE_LIMIT_WAIT, DEFAULT_RETRY, subscriptionRetryPolicy } from '../components/subscriptions/lib/providers/rate-limit.js';
import { PROVIDER_IDS, LLM_ROUTE_FOR, accountKeyOf, llmRouteFor } from '../components/subscriptions/lib/auth/store.js';
import { PROVIDER_TOOLS, ProviderSettingsStore, validatePreferences } from '../components/subscriptions/lib/provider-settings.js';
import {
  DECISION_PROVIDER_IDS,
  DEFAULT_DECISION_MODELS,
  validateDecisionPriority,
  mergeDecisionPriorityUpdate,
  resolveDecisionPriority,
  readDecisionPriorityFromDisk,
} from '../components/subscriptions/lib/decision-priority.js';
import { TOOL_ALIASES } from '../components/subscriptions/lib/tools/registration.js';
import {
  TYPESAFE_API_BASE,
  createTypeSafeApiKeySession,
  fetchTypeSafeModels,
  fetchTypeSafeUsage,
  callTypeSafeSystemOne,
  createTypeSafeCatalogAdapterClass,
} from '../components/subscriptions/lib/typesafe-provider.js';
import {
  AISTUDIO_API_BASE,
  AISTUDIO_DECISIONS_PATH,
  createAiStudioApiKeySession,
  fetchAiStudioModels,
  fetchAiStudioDecisionModels,
  fetchAiStudioUsage,
  buildAiStudioDecisionInput,
  callAiStudioDecision,
  toAiStudioRequest,
  streamAiStudio,
  createAiStudioAdapterClass,
} from '../components/subscriptions/lib/aistudio-provider.js';
import {
  LIQUID_API_BASE,
  createLiquidApiKeySession,
  fetchLiquidModels,
  fetchLiquidDecisionModels,
  fetchLiquidDecisionCatalog,
  fetchLiquidUsage,
  liquidChatRequestBody,
  createLiquidAdapterClass,
} from '../components/subscriptions/lib/liquid-provider.js';
import {
  buildSystemOneRequest,
  parseSystemOneResponse,
  createSystemOneTool,
} from '../components/subscriptions/lib/tools/systemone.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const clientBundle = readFileSync(join(root, 'components', 'subscriptions', 'lib', 'client.js'), 'utf8');
const hostBundle = readFileSync(join(root, 'components', 'subscriptions', 'lib', 'index.js'), 'utf8');

function sseResponse(events) {
  const text = events.map(ev => `data: ${typeof ev === 'string' ? ev : JSON.stringify(ev)}\n\n`).join('');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function fakeTokens(session, key = 'acct-1') {
  return {
    async list() { return session ? [{ key, session }] : []; },
    async peek() { return session; },
    async session() {
      if (!session) throw new Error('missing session');
      return session;
    },
    async defaultAccount() { return session ? key : undefined; },
  };
}

const sharedDeps = {
  LlmAdapter,
  LlmError,
  EMPTY_RESPONSE_CODE,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
  ModelCatalogCache,
  unionAccountCatalogs,
  DISCOVERY_TIMEOUT_MS,
  httpLlmError,
  idleWatchdog,
  mapFetchFailure,
  mergeReasoning,
  subscriptionRetryPolicy,
  DEFAULT_RETRY,
  DEFAULT_RATE_LIMIT_WAIT,
  ToolCallId,
  parseSse,
  toChatMessages,
  toChatTools,
  streamChatCompletions,
  toAntigravityTools,
  mapAntigravityUsage,
  withToolResultImages,
};

describe('Decisions UI tab: Antigravity rename and TypeSafe / AI Studio / Liquid in Decisions', () => {
  it('keeps 6 subscriptions on Direct and moves TypeSafe Jev, Google AI Studio, Liquid AI to Decisions', () => {
    const match = clientBundle.match(/const PROVIDERS = (\[[\s\S]*?\n\]);/u);
    assert.ok(match, 'PROVIDERS array found in client bundle');
    const providers = new Function(`return ${match[1]}`)();
    const direct = providers.filter(p => p.category === 'direct');
    const decisions = providers.filter(p => p.category === 'decisions');
    const agg = providers.filter(p => p.category === 'providers');
    assert.deepEqual(direct.map(p => [p.id, p.name]), [
      ['codex', 'Codex'],
      ['claude', 'Claude'],
      ['antigravity', 'Antigravity'],
      ['muse', 'Muse'],
      ['grok', 'Grok'],
      ['copilot', 'Copilot'],
    ]);
    assert.deepEqual(decisions.map(p => [p.id, p.name]), [
      ['typesafe', 'TypeSafe Jev'],
      ['aistudio', 'Google AI Studio'],
      ['liquid', 'Liquid AI'],
    ]);
    assert.deepEqual(agg.map(p => p.id), ['commandcode', 'opencode', 'opengateway']);
    assert.ok(clientBundle.includes('providerCategoryDecisions'));
    assert.ok(clientBundle.includes('data-decision-priority'));
    assert.ok(clientBundle.includes('"decisionPriority"'));
    assert.ok(clientBundle.includes('"setDecisionPriority"'));
    assert.ok(clientBundle.includes('"spig-aistudio": "aistudio"'));
    assert.ok(clientBundle.includes('"spig-liquid": "liquid"'));
    assert.ok(!clientBundle.includes('"spig-typesafe"'), 'typesafe is not a chat LLM route');
  });

  it('registers store ids, isolated routes, tools, and rotation validation consistently', () => {
    for (const id of ['typesafe', 'aistudio', 'liquid']) {
      assert.ok(PROVIDER_IDS.includes(id), `${id} in PROVIDER_IDS`);
      assert.ok(hostBundle.includes(`"${id}"`), `${id} in host bundle`);
    }
    assert.equal(llmRouteFor('aistudio'), 'spig-aistudio');
    assert.equal(llmRouteFor('liquid'), 'spig-liquid');
    assert.equal(LLM_ROUTE_FOR.typesafe, undefined);
    assert.deepEqual(PROVIDER_TOOLS.typesafe, ['systemone_decide']);
    assert.deepEqual(PROVIDER_TOOLS.liquid, ['systemone_decide']);
    assert.deepEqual(PROVIDER_TOOLS.aistudio, ['systemone_decide']);
    assert.equal(TOOL_ALIASES.systemone_decide, 'dsh_subscriptions_systemone_decide');
    assert.ok(clientBundle.includes('modelsDecisionSection'));
    assert.ok(clientBundle.includes('modelsChatSection'));
    assert.ok(clientBundle.includes('"data-model-group": "decisions"'));
    assert.ok(clientBundle.includes('"data-model-group": "chat"'));
    assert.ok(clientBundle.includes('dsh-subscription-model-box'));
    assert.ok(hostBundle.includes('listDecisionModels'));
    assert.equal(validatePreferences('aistudio', { rotationAllowed: true }).rotationAllowed, true);
    assert.equal(validatePreferences('liquid', { rotationAllowed: true }).rotationAllowed, true);
    assert.throws(() => validatePreferences('typesafe', { rotationAllowed: true }));
    assert.match(accountKeyOf('typesafe', { accessToken: 'ts_live_12345678' }), /^ts-[0-9a-f]{16}$/);
    assert.match(accountKeyOf('aistudio', { accessToken: 'AQ.Ab8RN6-12345678' }), /^ais-[0-9a-f]{16}$/);
    assert.match(accountKeyOf('liquid', { accessToken: 'liquid_12345678' }), /^liq-[0-9a-f]{16}$/);
  });
});

describe('TypeSafe Jev provider', () => {
  it('validates API key against GET /v1/models and discovers models', async () => {
    const seen = [];
    const fetchFn = async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({
        models: [
          { name: 'jev-latest', description: 'General-purpose system one model.', release_date: '2026-10-14' },
          { name: 'jev-1.16.0', description: 'LTSafe decision model.', release_date: '2026-12-16' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const session = await createTypeSafeApiKeySession('ts_live_secret1234', 'Work', fetchFn);
    assert.equal(session.account, 'Work');
    assert.equal(seen[0].url, `${TYPESAFE_API_BASE}/v1/models`);
    assert.equal(seen[0].init.headers.Authorization, 'Bearer ts_live_secret1234');
    assert.equal(seen[0].init.redirect, 'error');

    const models = await fetchTypeSafeModels(session, fetchFn);
    assert.deepEqual(models.map(m => m.id), ['jev-latest', 'jev-1.16.0']);
    assert.deepEqual(await fetchTypeSafeUsage(), { supported: false, windows: [] });

    const CatalogAdapter = createTypeSafeCatalogAdapterClass(sharedDeps);
    const adapter = new CatalogAdapter({ tokens: fakeTokens(session), discovery: true, fetchFn });
    const listed = await adapter.listModels('typesafe');
    assert.deepEqual(listed.map(m => m.id), ['jev-latest', 'jev-1.16.0']);
  });

  it('sends Danger-Zone headers when box questions or longContext are requested', async () => {
    let captured;
    const fetchFn = async (url, init) => {
      captured = { url, init };
      return new Response(JSON.stringify({ model: 'jev-1.16.0', answers: {}, usage: { input_tokens: 10, output_tokens: 0 } }), { status: 200 });
    };
    await callTypeSafeSystemOne({
      apiKey: 'ts_live_secret1234',
      body: { model: 'jev-1.16.0', state: 'photo', questions: { box1: { type: 'box', instructions: 'find box' } } },
      longContext: true,
      fetchFn,
    });
    assert.equal(captured.url, `${TYPESAFE_API_BASE}/v1/systemone`);
    assert.equal(captured.init.headers['TypeSafe-Danger-Zone-Images'], 'true');
    assert.equal(captured.init.headers['TypeSafe-Danger-Zone-Long-Context'], 'true');
  });
});

describe('Google AI Studio provider', () => {
  it('validates AQ./AIza keys via x-goog-api-key and paginates ListModels', async () => {
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push({ url, init });
      const parsedUrl = new URL(url);
      if (parsedUrl.searchParams.get('pageSize') === '1') {
        return new Response(JSON.stringify({ models: [{ name: 'models/gemini-3.5-flash' }] }), { status: 200 });
      }
      if (!parsedUrl.searchParams.has('pageToken')) {
        return new Response(JSON.stringify({
          models: [
            { name: 'models/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576, outputTokenLimit: 65536 },
            { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-flash-tts', displayName: 'TTS', supportedGenerationMethods: ['generateContent'] },
          ],
          nextPageToken: 'p2',
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576, outputTokenLimit: 65536 },
        ],
      }), { status: 200 });
    };
    const session = await createAiStudioApiKeySession('AQ.Ab8RN6-secret1234', 'Personal', fetchFn);
    assert.equal(session.account, 'Personal');
    assert.equal(calls[0].init.headers['x-goog-api-key'], 'AQ.Ab8RN6-secret1234');
    assert.equal(calls[0].init.headers.Authorization, undefined);
    assert.ok(!calls[0].url.includes('key='));

    const models = await fetchAiStudioModels(session, fetchFn, undefined, ReasoningEffortId);
    assert.deepEqual(models.map(m => m.id), ['gemini-3.5-flash', 'gemini-2.5-pro']);
    assert.equal(models[0].reasoning.efforts.length, 3);
    assert.deepEqual(await fetchAiStudioUsage(), { supported: false, windows: [] });
  });

  it('builds native GenerateContent requests and streams text, thinking, and tool calls', async () => {
    const body = toAiStudioRequest(
      {
        model: 'gemini-3.5-flash',
        system: 'Be concise.',
        reasoningEffort: 'medium',
        maxTokens: 2048,
        tools: [{ name: 'get_time', description: 'Get time', parameters: { type: 'object', properties: {} } }],
      },
      [{ role: 'user', content: [{ type: 'text', text: 'What time is it?' }] }],
      sharedDeps,
    );
    assert.equal(body.systemInstruction.parts[0].text, 'Be concise.');
    assert.deepEqual(body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: 'MEDIUM' });
    assert.equal(body.tools[0].functionDeclarations[0].name, 'get_time');

    const sse = sseResponse([
      { candidates: [{ content: { parts: [{ thought: true, text: 'checking...', thoughtSignature: 'sig_1' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'Hello!' }, { functionCall: { id: 'fc_1', name: 'get_time', args: {} }, thoughtSignature: 'sig_2' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, thoughtsTokenCount: 3 } },
    ]);
    const chunks = [];
    for await (const chunk of streamAiStudio(sse.body, sharedDeps)) chunks.push(chunk);
    const finish = chunks.at(-1);
    assert.equal(finish.type, 'finish');
    assert.equal(finish.reason.kind, 'tool-calls');
    assert.equal(finish.replayState.response.kind, 'aistudio');
    assert.equal(finish.replayState.blocks[0].thoughtSignature, 'sig_1');
    assert.equal(finish.replayState.blocks[2].thoughtSignature, 'sig_2');

    const AiStudioAdapter = createAiStudioAdapterClass(sharedDeps);
    let postedUrl;
    const adapter = new AiStudioAdapter({
      tokens: fakeTokens({ accessToken: 'AIzaSyTestKey1234', account: 'Test' }),
      discovery: false,
      models: [{ id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' }],
      fetchFn: async (url) => {
        postedUrl = url;
        return sseResponse([{ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }]);
      },
    });
    const out = [];
    for await (const chunk of adapter.stream({ model: 'gemini-3.5-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) out.push(chunk);
    assert.equal(postedUrl, `${AISTUDIO_API_BASE}/models/gemini-3.5-flash:streamGenerateContent?alt=sse`);
    assert.ok(out.some(c => c.type === 'block-delta' && c.delta === 'OK'));
  });

  it('discovers gemini-decision-2 separately from chat models (including direct GetModel probe) and calls POST /v1beta/decisions', async () => {
    let listCalls = 0;
    const probeUrls = [];
    const fetchFn = async (url, init) => {
      const parsedUrl = new URL(url);
      if (parsedUrl.pathname === '/v1beta/models') {
        listCalls++;
        return new Response(JSON.stringify({
          models: [
            { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576 },
            { name: 'models/gemini-decision-1', displayName: 'Gemini Decision 1', supportedGenerationMethods: ['decisions'], inputTokenLimit: 262144 },
          ],
        }), { status: 200 });
      }
      if (parsedUrl.pathname === '/v1beta/models/gemini-decision-2') {
        probeUrls.push(url);
        return new Response(JSON.stringify({
          name: 'models/gemini-decision-2',
          displayName: 'Gemini Decision 2',
          description: 'Frontier multimodal decision model.',
          supportedGenerationMethods: ['decisions'],
          inputTokenLimit: 262144,
        }), { status: 200 });
      }
      if (parsedUrl.pathname === '/v1beta/decisions') {
        assert.equal(init.headers['x-goog-api-key'], 'AQ.Ab8RN6-secret1234');
        const req = JSON.parse(init.body);
        assert.equal(req.model, 'gemini-decision-2');
        assert.equal(req.input, 'The mug arrived cracked.');
        return new Response(JSON.stringify({
          answers: { is_damaged: { type: 'noul', noul: 0.99, confidence: 0.99 } },
          usage: { total_input_tokens: 42, total_output_tokens: 0, total_tokens: 42 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('Not found', { status: 404 });
    };

    const session = { accessToken: 'AQ.Ab8RN6-secret1234', account: 'Personal' };
    const chatModels = await fetchAiStudioModels(session, fetchFn, undefined, ReasoningEffortId);
    assert.deepEqual(chatModels.map(m => m.id), ['gemini-3.8-flash']);

    const decisionModels = await fetchAiStudioDecisionModels(session, fetchFn);
    assert.deepEqual(decisionModels.map(m => m.id), ['gemini-decision-2', 'gemini-decision-1']);
    assert.equal(decisionModels[0].contextWindow, 262144);
    assert.equal(probeUrls.length, 1, 'probes gemini-decision-2 when omitted from ListModels');

    const AiStudioAdapter = createAiStudioAdapterClass(sharedDeps);
    const adapter = new AiStudioAdapter({ tokens: fakeTokens(session), discovery: true, fetchFn });
    const cachedFirst = await adapter.listDecisionModels(undefined, undefined, true);
    assert.deepEqual(cachedFirst.map(m => m.id), ['gemini-decision-2', 'gemini-decision-1']);
    const callsBeforeInvalidate = listCalls;
    await adapter.listDecisionModels(undefined, undefined, true);
    assert.equal(listCalls, callsBeforeInvalidate, 'reuses cached decision catalog when preferCached is true');
    adapter.clearAccountCatalog();
    await adapter.listDecisionModels(undefined, undefined, false);
    assert.ok(listCalls > callsBeforeInvalidate, 're-fetches decision catalog after clearAccountCatalog');

    assert.deepEqual(
      buildAiStudioDecisionInput('Check image', ['data:image/png;base64,AAAA']),
      [{ type: 'text', text: 'Check image' }, { type: 'image', mime_type: 'image/png', data: 'AAAA' }],
    );
    await assert.rejects(
      () => callAiStudioDecision({
        apiKey: 'AQ.Ab8RN6-secret1234',
        body: { model: 'gemini-decision-2', state: 'img', questions: { b: { type: 'box', instructions: 'box' } } },
        fetchFn,
      }),
      /does not support "box"/i,
    );
    const res = await callAiStudioDecision({
      apiKey: 'AQ.Ab8RN6-secret1234',
      body: { model: 'gemini-decision-2', state: 'The mug arrived cracked.', questions: { is_damaged: { type: 'noul', instructions: 'Damaged?' } } },
      fetchFn,
    });
    assert.equal(res.status, 200);
  });
});

describe('Liquid AI provider', () => {
  it('validates key, filters chat models, omits top_p, and maps HTTP 402 to QUOTA_EXCEEDED', async () => {
    const fetchFn = async (url) => {
      if (url.endsWith('/decisions/v1/models')) {
        return new Response(JSON.stringify({ models: [{ name: 'd1' }, { name: 'd1.3-ultra' }] }), { status: 200 });
      }
      if (url.endsWith('/openai/v1/models')) {
        return new Response(JSON.stringify({
          data: [
            { id: 'lfm3-1.7b', context_window: 131072 },
            { id: 'lfm2.5-24b-a2b', context_window: 131072 },
            { id: 'd1.3', context_window: 65536 },
          ],
        }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };
    const session = await createLiquidApiKeySession('liquid_secret1234', 'Main', fetchFn);
    assert.equal(session.account, 'Main');
    const chatModels = await fetchLiquidModels(session, fetchFn);
    assert.deepEqual(chatModels.map(m => m.id), ['lfm3-1.7b', 'lfm2.5-24b-a2b']);
    const decisionModels = await fetchLiquidDecisionModels(session, fetchFn);
    assert.deepEqual(decisionModels, ['d1', 'd1.3-ultra']);
    const decisionCatalog = await fetchLiquidDecisionCatalog(session, fetchFn);
    assert.deepEqual(decisionCatalog.map(m => m.id), ['d1', 'd1.3-ultra']);
    assert.equal(decisionCatalog[1].contextWindow, 65536);
    assert.deepEqual(await fetchLiquidUsage(), { supported: false, windows: [] });

    const reqBody = liquidChatRequestBody(
      { model: 'lfm3-1.7b', temperature: 0.2, topP: 0.9, maxTokens: 512 },
      [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      sharedDeps,
    );
    assert.equal(reqBody.model, 'lfm3-1.7b');
    assert.equal('top_p' in reqBody, false, 'Liquid AI rejects top_p');

    const LiquidAdapter = createLiquidAdapterClass(sharedDeps);
    const adapter = new LiquidAdapter({
      tokens: fakeTokens(session),
      discovery: false,
      models: [{ id: 'lfm3-1.7b', name: 'LFM3 1.7B' }],
      fetchFn: async (url) => {
        assert.equal(url, `${LIQUID_API_BASE}/openai/v1/chat/completions`);
        return new Response(JSON.stringify({ error: { type: 'insufficient_quota' } }), { status: 402 });
      },
    });
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({ model: 'lfm3-1.7b', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {}
      },
      (err) => err instanceof LlmError && err.code === QUOTA_EXCEEDED_CODE,
    );

    const discoveryAdapter = new LiquidAdapter({ tokens: fakeTokens(session), discovery: true, fetchFn });
    const adapterDecisions = await discoveryAdapter.listDecisionModels(undefined, undefined, true);
    assert.deepEqual(adapterDecisions.map(m => m.id), ['d1', 'd1.3-ultra']);
    discoveryAdapter.clearAccountCatalog();
  });
});

describe('systemone_decide tool', () => {
  it('validates questions and routes to TypeSafe Jev, Google AI Studio, or Liquid AI d1', async () => {
    assert.throws(() => buildSystemOneRequest({ state: 'hi', questions: {} }));
    assert.throws(() => buildSystemOneRequest({ state: 'hi', questions: { a: { type: 'choice' } } }));
    const parsed = parseSystemOneResponse('typesafe', { model: 'jev-1.16.0', answers: { ok: { type: 'noul', noul: 0.95 } }, usage: { input_tokens: 12, output_tokens: 0 } });
    assert.equal(parsed.answers.ok.noul, 0.95);

    const called = [];
    const fetchFn = async (url, init) => {
      const body = JSON.parse(init.body);
      called.push({ url, headers: init.headers, body });
      if (url.endsWith(AISTUDIO_DECISIONS_PATH)) {
        return new Response(JSON.stringify({
          answers: { spam: { type: 'noul', noul: 0.01, confidence: 0.99 } },
          usage: { total_input_tokens: 33, total_output_tokens: 0, total_tokens: 33 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        model: body.model,
        answers: { spam: { type: 'noul', noul: 0.02 } },
        usage: { input_tokens: 20, output_tokens: 0 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const tool = createSystemOneTool({
      typesafeTokens: fakeTokens({ accessToken: 'ts_live_12345678' }),
      aistudioTokens: fakeTokens({ accessToken: 'AQ.Ab8RN6-secret1234' }),
      liquidTokens: fakeTokens({ accessToken: 'liquid_12345678' }),
      fetchFn,
    });
    const tsResult = await tool.execute(
      { state: 'Hello team', questions: { spam: { type: 'noul', instructions: 'Is this spam?' } } },
      { signal: undefined },
    );
    assert.equal(tsResult.provider, 'typesafe');
    assert.equal(called[0].url, `${TYPESAFE_API_BASE}/v1/systemone`);
    assert.equal(called[0].body.model, 'jev-latest');

    const liqResult = await tool.execute(
      { model: 'd1.3-ultra', state: 'Hello team', questions: { spam: { type: 'noul', instructions: 'Is this spam?' } } },
      { signal: undefined },
    );
    assert.equal(liqResult.provider, 'liquid');
    assert.equal(called[1].url, `${LIQUID_API_BASE}/decisions/v1/systemone`);
    assert.equal(called[1].body.model, 'd1.3-ultra');

    const aisResult = await tool.execute(
      { model: 'gemini-decision-2', state: 'Hello team', questions: { spam: { type: 'noul', instructions: 'Is this spam?' } } },
      { signal: undefined },
    );
    assert.equal(aisResult.provider, 'aistudio');
    assert.equal(aisResult.model, 'gemini-decision-2');
    assert.equal(aisResult.usage.input_tokens, 33);
    assert.equal(aisResult.usage.output_tokens, 0);
    assert.equal(called[2].url, `${AISTUDIO_API_BASE}${AISTUDIO_DECISIONS_PATH}`);
    assert.equal(called[2].headers['x-goog-api-key'], 'AQ.Ab8RN6-secret1234');
    assert.equal(called[2].body.model, 'gemini-decision-2');
    assert.equal(called[2].body.input, 'Hello team');
  });

  it('honors configured decision priority, only lists configured API keys, and falls back on failure', async () => {
    assert.deepEqual(DECISION_PROVIDER_IDS, ['typesafe', 'aistudio', 'liquid']);
    assert.throws(() => validateDecisionPriority([{ provider: 'codex' }]));
    assert.throws(() => validateDecisionPriority([{ provider: 'liquid' }, { provider: 'liquid' }]));

    const normalized = validateDecisionPriority([
      { provider: 'liquid', model: 'd1.3-ultra' },
      { provider: 'aistudio' },
    ]);
    assert.deepEqual(normalized, [
      { provider: 'liquid', model: 'd1.3-ultra' },
      { provider: 'aistudio', model: DEFAULT_DECISION_MODELS.aistudio },
    ]);

    // Only providers with a configured API key appear in resolved priority.
    const onlyAiStudio = resolveDecisionPriority(normalized, ['aistudio']);
    assert.deepEqual(onlyAiStudio.map(e => [e.provider, e.model, e.priority]), [
      ['aistudio', 'gemini-decision-2', 1],
    ]);
    assert.deepEqual(resolveDecisionPriority(normalized, []), []);

    // Updating UI order for configured providers preserves hidden saved preferences.
    const merged = mergeDecisionPriorityUpdate(
      [{ provider: 'typesafe', model: 'jev-1.16.0' }, { provider: 'liquid', model: 'd1.3' }],
      [{ provider: 'aistudio', model: 'gemini-decision-1' }],
    );
    assert.deepEqual(merged, [
      { provider: 'aistudio', model: 'gemini-decision-1' },
      { provider: 'typesafe', model: 'jev-1.16.0' },
      { provider: 'liquid', model: 'd1.3' },
    ]);

    // Persists through ProviderSettingsStore and can be read directly from disk by other tools.
    const dir = mkdtempSync(join(tmpdir(), 'spig-decision-priority-'));
    try {
      const settingsPath = join(dir, 'provider-settings.json');
      const store = new ProviderSettingsStore(settingsPath);
      await store.setDecisionPriority([
        { provider: 'liquid', model: 'd1.3-ultra' },
        { provider: 'aistudio', model: 'gemini-decision-2' },
        { provider: 'typesafe', model: 'jev-1.16.0' },
      ]);
      assert.deepEqual(readDecisionPriorityFromDisk(settingsPath), [
        { provider: 'liquid', model: 'd1.3-ultra' },
        { provider: 'aistudio', model: 'gemini-decision-2' },
        { provider: 'typesafe', model: 'jev-1.16.0' },
      ]);
      const reloaded = new ProviderSettingsStore(settingsPath);
      assert.deepEqual(reloaded.decisionPriority(), store.decisionPriority());

      // Runtime fallback: #1 liquid fails with 503 -> falls back to #2 aistudio.
      const attempts = [];
      const tool = createSystemOneTool({
        typesafeTokens: fakeTokens({ accessToken: 'ts_live_12345678' }),
        aistudioTokens: fakeTokens({ accessToken: 'AQ.Ab8RN6-secret1234' }),
        liquidTokens: fakeTokens({ accessToken: 'liquid_12345678' }),
        decisionPriority: () => reloaded.decisionPriority(),
        fetchFn: async (url, init) => {
          const body = JSON.parse(init.body);
          attempts.push({ url, model: body.model });
          if (url.includes('api.liquid.ai')) {
            return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
          }
          return new Response(JSON.stringify({
            answers: { ok: { type: 'noul', noul: 0.9 } },
            usage: { total_input_tokens: 10, total_output_tokens: 0 },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      const result = await tool.execute(
        { state: 'test payload', questions: { ok: { type: 'noul', instructions: 'Is this ok?' } } },
        { signal: undefined },
      );
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].url, `${LIQUID_API_BASE}/decisions/v1/systemone`);
      assert.equal(attempts[0].model, 'd1.3-ultra');
      assert.equal(attempts[1].url, `${AISTUDIO_API_BASE}${AISTUDIO_DECISIONS_PATH}`);
      assert.equal(attempts[1].model, 'gemini-decision-2');
      assert.equal(result.provider, 'aistudio');
      assert.equal(result.model, 'gemini-decision-2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
