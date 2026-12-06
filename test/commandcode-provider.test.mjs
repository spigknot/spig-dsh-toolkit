import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMANDCODE_API_BASE,
  COMMANDCODE_API_KEY_SENTINEL,
  COMMANDCODE_CHAT_PATH,
  COMMANDCODE_DISPLAY_NAME,
  COMMANDCODE_LOGIN_ALLOWED_ORIGINS,
  COMMANDCODE_MESSAGES_DEFAULT_MAX_TOKENS,
  COMMANDCODE_MESSAGES_PATH,
  COMMANDCODE_MODELS_PATH,
  COMMANDCODE_PREEMPT_MS,
  COMMANDCODE_PROVIDER_ID,
  COMMANDCODE_RESPONSES_PATH,
  COMMANDCODE_SPEC,
  CommandCodePermanentAuthError,
  buildCommandCodeAuthUrl,
  classifyCommandCodeFailure,
  commandCodeApiBaseOrDefault,
  commandCodeReasoning,
  commandCodeWireEffort,
  commandCodeWireFor,
  createCommandCodeAdapterClass,
  createCommandCodeApiKeySession,
  createCommandCodeSubscriptionSession,
  fetchCommandCodeModels,
  fetchCommandCodeUsage,
  isCommandCodeApiKey,
  isCommandCodeChatModelId,
  isCommandCodeMessagesOnly,
  isCommandCodePermanentAuthError,
  normalizeCommandCodeApiBase,
  parseCommandCodeCredits,
  parseLoginCallback,
  refreshCommandCode,
  validateCommandCodeApiKey,
} from '../components/subscriptions/lib/commandcode-provider.js';
import {
  streamChatCompletions,
  toChatMessages,
  toChatTools,
} from '../components/subscriptions/lib/translate/chat-completions.js';
import {
  streamAnthropic,
  toAnthropicMessages,
  toAnthropicSystem,
  toAnthropicTools,
} from '../components/subscriptions/lib/translate/anthropic.js';
import {
  streamResponses,
  toResponsesInput,
  toResponsesTools,
} from '../components/subscriptions/lib/translate/responses.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(events) {
  const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function anthropicSseResponse(events) {
  const payload = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Real catalog shape: public, id/name/context_length + supported_endpoints. */
function catalogFetch(data) {
  return async (url, init) => {
    assert.match(String(url), /\/provider\/v1\/models/);
    assert.equal(init?.headers?.Authorization, undefined);
    return jsonResponse({ object: 'list', data });
  };
}

const REAL_CATALOG = [
  { id: 'org/chat-only-1', name: 'Chat Only 1', context_length: 200_000, max_output_tokens: 32_000, supported_endpoints: ['/chat/completions'] },
  { id: 'org/mixed-1', name: 'Mixed 1', context_length: 256_000, supported_endpoints: ['/chat/completions', '/messages', '/responses'] },
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', context_length: 500_000, max_output_tokens: 64_000, supported_endpoints: ['/messages'] },
  { id: 'org/tiny-1', name: 'Tiny 1', context_length: 1000, supported_endpoints: ['/chat/completions'] },
  { id: 'org/unknown-wire', name: 'Unknown Wire', context_length: 9000, supported_endpoints: ['/carrier-pigeon'] },
  { id: 'org/no-name', context_length: 1000, supported_endpoints: ['/chat/completions'] },
  { id: 'embedding-x', name: 'Embedding X', context_length: 8000, supported_endpoints: ['/chat/completions'] },
];

/** Real billing shape: `{credits:{...},windowLimits:{...}}` + org-scoped subs. */
function whoamiFetch({ credits, subs, whoami } = {}) {
  return async (url) => {
    const target = String(url);
    if (target.endsWith('/v1/whoami')) {
      return jsonResponse(whoami ?? { user: { id: 'u1', name: 'Ada', userName: 'ada' }, org: { id: 'org-9' } });
    }
    if (target.includes('/billing/credits')) {
      assert.match(target, /orgId=org-9/);
      return jsonResponse(credits ?? {
        credits: { monthlyCredits: 10, purchasedCredits: 2, freeCredits: 1, planId: 'individual-pro-v1' },
        windowLimits: {
          fiveHour: { used: 4, cap: 10, exceeded: false, resetAt: 111 },
          weekly: { used: 1, cap: 100, exceeded: false, resetAt: 222 },
        },
      });
    }
    if (target.includes('/billing/subscriptions')) {
      assert.match(target, /orgId=org-9/);
      return jsonResponse(subs ?? { data: { planId: 'individual-pro-v1', status: 'active', currentPeriodEnd: 999 } });
    }
    return jsonResponse({}, 404);
  };
}

describe('commandcode-provider: official base and auth', () => {
  it('pins the official base, sentinel and single-origin login', () => {
    assert.equal(COMMANDCODE_PROVIDER_ID, 'commandcode');
    assert.equal(COMMANDCODE_DISPLAY_NAME, 'CommandCode');
    assert.equal(COMMANDCODE_API_KEY_SENTINEL, 'commandcode-api-key');
    assert.equal(COMMANDCODE_PREEMPT_MS, 0);
    assert.equal(COMMANDCODE_MODELS_PATH, '/provider/v1/models?view=client');
    assert.equal(COMMANDCODE_RESPONSES_PATH, '/provider/v1/responses');
    assert.deepEqual(COMMANDCODE_LOGIN_ALLOWED_ORIGINS, ['https://commandcode.ai']);
    assert.equal(normalizeCommandCodeApiBase('https://api.commandcode.ai/'), COMMANDCODE_API_BASE);
    assert.equal(normalizeCommandCodeApiBase('http://api.commandcode.ai'), undefined);
    assert.equal(commandCodeApiBaseOrDefault('https://evil.example'), COMMANDCODE_API_BASE);
  });

  it('validates key shape and login callback without echoing upstream text', () => {
    assert.equal(isCommandCodeApiKey('user_abc12345'), true);
    assert.equal(isCommandCodeApiKey('short'), false);
    const ok = parseLoginCallback(
      { apiKey: 'user_k', state: 'abc', userId: 'u1', userName: 'Ada', keyName: 'dev' },
      'abc',
    );
    assert.equal(ok.ok, true);
    assert.equal(parseLoginCallback({ apiKey: 'user_k', state: 'zzz', userId: 'u1', userName: 'Ada', keyName: 'dev' }, 'abc').status, 403);
    const denied = parseLoginCallback({ error: 'access_denied', error_description: '<leak>', state: 'abc' }, 'abc');
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, 'denied');
    assert.ok(!String(denied.error).includes('<leak>'));
    const url = buildCommandCodeAuthUrl({ port: 5959, state: 's3cr3t' });
    assert.match(url, /\/studio\/auth\/cli\?callback=http%3A%2F%2Flocalhost%3A5959%2Fcallback&state=s3cr3t/);
  });

  it('validates keys against private whoami with redirect:error bearer', async () => {
    const seen = [];
    const fetchFn = async (url, init) => {
      seen.push({ url, init });
      return jsonResponse({ user: { id: 'u1' } }, 200);
    };
    assert.deepEqual(await validateCommandCodeApiKey(fetchFn, COMMANDCODE_API_BASE, 'user_k'), { valid: true });
    assert.equal(seen[0].init.redirect, 'error');
    assert.match(String(seen[0].init.headers.Authorization), /^Bearer /);
    assert.deepEqual(await validateCommandCodeApiKey(async () => jsonResponse({}, 401), undefined, 'user_k'), { valid: false, error: 'invalid_key' });
  });
});

describe('commandcode-provider: sessions (private whoami validates the key)', () => {
  it('creates api-key sessions via whoami and never refreshes them', async () => {
    const session = await createCommandCodeApiKeySession('user_payg_key_123', 'Work', whoamiFetch());
    assert.equal(session.authMode, 'api_key');
    assert.equal(session.refreshToken, COMMANDCODE_API_KEY_SENTINEL);
    assert.equal(await refreshCommandCode(session, async () => { throw new Error('must not refresh'); }), session);
  });

  it('rejects revoked keys without leaking upstream text', async () => {
    await assert.rejects(
      () => createCommandCodeApiKeySession('user_bad', undefined, async () => jsonResponse({ error: { message: 'key user_bad revoked' } }, 401)),
      (error) => isCommandCodePermanentAuthError(error) && !String(error.message).includes('user_bad'),
    );
  });

  it('creates subscription sessions and revalidates; 401 is permanent', async () => {
    const session = await createCommandCodeSubscriptionSession('user_sub_key_123', undefined, whoamiFetch());
    assert.equal(session.authMode, 'subscription');
    const refreshed = await refreshCommandCode(session, whoamiFetch());
    assert.equal(refreshed.authMode, 'subscription');
    await assert.rejects(
      () => refreshCommandCode(session, async () => jsonResponse({}, 401)),
      (error) => isCommandCodePermanentAuthError(error) && error instanceof CommandCodePermanentAuthError,
    );
  });
});

describe('commandcode-provider: public models (no key, wire by supported_endpoints)', () => {
  it('parses the real shape, drops nameless/non-chat/unknown-wire, keeps wire per entry', async () => {
    const models = await fetchCommandCodeModels(undefined, catalogFetch(REAL_CATALOG), undefined);
    assert.equal(models.length, 4);
    const chatOnly = models.find((m) => m.id === 'org/chat-only-1');
    assert.equal(chatOnly.contextWindow, 200_000);
    assert.equal(chatOnly.maxOutputTokens, 32_000);
    assert.equal(chatOnly.maxTokens, undefined);
    assert.equal(chatOnly.aggregatorWire, 'chat-completions');
    assert.equal(chatOnly.reasoning, undefined);
    assert.deepEqual(chatOnly.inputModalities, ['text']);
    const mixed = models.find((m) => m.id === 'org/mixed-1');
    assert.equal(mixed.maxOutputTokens, undefined);
    assert.equal(mixed.maxTokens, undefined);
    assert.equal(mixed.aggregatorWire, 'chat-completions');
    const tiny = models.find((m) => m.id === 'org/tiny-1');
    assert.equal(tiny.maxTokens, undefined);
    assert.equal(tiny.maxOutputTokens, undefined);
    assert.equal(models.find((m) => m.id === 'claude-opus-4-6').aggregatorWire, 'messages');
    assert.equal(models.some((m) => m.id === 'org/unknown-wire'), false);
  });

  it('fails generically without upstream text', async () => {
    await assert.rejects(
      () => fetchCommandCodeModels(undefined, async () => jsonResponse({ error: { message: 'secret' } }, 500), undefined),
      (error) => error instanceof Error && !String(error.message).includes('secret'),
    );
    assert.equal(commandCodeWireFor('claude-x'), 'messages');
    assert.equal(commandCodeWireFor('org/y'), 'chat-completions');
    assert.equal(commandCodeWireFor('org/y', { supportedEndpoints: ['/responses'] }), 'responses');
    assert.equal(commandCodeWireFor('org/y', { supportedEndpoints: ['/carrier-pigeon'] }), undefined);
    assert.equal(commandCodeWireFor('org/y', { supportedEndpoints: [] }), 'chat-completions');
    assert.equal(commandCodeReasoning(undefined), undefined);
    assert.equal(commandCodeReasoning(['HIGH', '']), undefined);
    assert.deepEqual(commandCodeReasoning(['low', 'xhigh', 'low']).efforts.map((effort) => effort.name), ['Low', 'Extra High']);
    assert.equal(isCommandCodeMessagesOnly('claude-x', { supportedEndpoints: ['/chat/completions', '/messages'] }), false);
    assert.equal(isCommandCodeChatModelId('embedding-x'), false);
  });
});

describe('commandcode-provider: quota keeps reported balances (card+composer read credits.monthlyCredits)', () => {
  it('parses the real nested shape with paid/free entitlement and unknown flags', () => {
    const { credits, windows } = parseCommandCodeCredits({
      credits: { monthlyCredits: 10, purchasedCredits: 2, freeCredits: 1 },
      windowLimits: {
        fiveHour: { used: 4, cap: 10, exceeded: false, resetAt: 111 },
        weekly: { used: 1, cap: 100, exceeded: false, resetAt: 222 },
      },
    });
    assert.equal(credits.monthlyCredits, 10);
    assert.equal(credits.purchasedCredits, 2);
    assert.equal(credits.freeCredits, 1);
    assert.equal(credits.monthlyReported, true);
    assert.equal(windows.fiveHour.used, 4);
    assert.equal(windows.monthly, undefined);
    const silent = parseCommandCodeCredits({ credits: {}, windowLimits: {} });
    assert.equal(silent.credits.monthlyReported, false);
    assert.equal(silent.credits.monthlyCredits, 0);
    assert.deepEqual(silent.windows, {});
    const monthly = parseCommandCodeCredits({ credits: {}, windowLimits: { monthly: { used: 3, cap: 30, exceeded: false } } });
    assert.equal(monthly.windows.monthly.used, 3);
  });

  it('returns supported/windows/credits/plan — credits kept even without windows', async () => {
    const usage = await fetchCommandCodeUsage({ accessToken: 'user_k' }, whoamiFetch(), undefined);
    assert.equal(usage.supported, true);
    assert.deepEqual(Object.keys(usage).sort(), ['credits', 'plan', 'supported', 'windows']);
    assert.equal(usage.plan, 'individual-pro-v1');
    assert.equal(usage.credits.monthlyCredits, 10);
    assert.equal(usage.credits.purchasedCredits, 2);
    assert.equal(usage.credits.freeCredits, 1);
    assert.ok(usage.windows.some((w) => w.kind === 'session'));
    assert.ok(usage.windows.some((w) => w.kind === 'weekly'));
    assert.equal(usage.windows.some((w) => w.kind === 'monthly'), false);
  });

  it('balances alone (no windows) still report supported:true with credits', async () => {
    const usage = await fetchCommandCodeUsage(
      { accessToken: 'user_k' },
      whoamiFetch({
        credits: { credits: { monthlyCredits: 5, purchasedCredits: 0, freeCredits: 0 }, windowLimits: {} },
        subs: { data: {} },
      }),
      undefined,
    );
    assert.equal(usage.supported, true);
    assert.deepEqual(usage.windows, []);
    assert.equal(usage.credits.monthlyCredits, 5);
    assert.equal(usage.plan, undefined);
  });

  it('credits failure with healthy whoami is supported:false, not empty supported:true', async () => {
    const fetchFn = async (url) => {
      const target = String(url);
      if (target.endsWith('/v1/whoami')) return jsonResponse({ user: { id: 'u1' }, org: { id: 'org-9' } });
      return jsonResponse({}, 500);
    };
    assert.deepEqual(await fetchCommandCodeUsage({ accessToken: 'user_k' }, fetchFn, undefined), { supported: false });
  });

  it('whoami failure throws (permanent on 401, generic otherwise)', async () => {
    await assert.rejects(
      fetchCommandCodeUsage({ accessToken: 'user_k' }, async () => jsonResponse({}, 401), undefined),
      (error) => isCommandCodePermanentAuthError(error),
    );
    await assert.rejects(
      fetchCommandCodeUsage({ accessToken: 'user_k' }, async () => jsonResponse({}, 500), undefined),
      (error) => error instanceof Error && !isCommandCodePermanentAuthError(error),
    );
  });
});

describe('commandcode-provider: failures', () => {
  it('grades auth, quota, routing and transport evidence', () => {
    assert.equal(classifyCommandCodeFailure(401, ''), 'invalid-credential');
    assert.equal(classifyCommandCodeFailure(429, '{"window":"fiveHour"}'), 'rate-limit');
    assert.equal(classifyCommandCodeFailure(429, 'usage limit for your plan'), 'rate-limit');
    assert.equal(classifyCommandCodeFailure(429, 'slow down'), 'throttled');
    assert.equal(classifyCommandCodeFailure(400, 'upgrade_required'), 'unavailable');
    assert.equal(classifyCommandCodeFailure(503, ''), 'transient');
  });
});

describe('commandcode-provider: streamCore over the shared base with real translators', () => {
  function testDeps(fetchFn) {
    class LlmAdapter {}
    class LlmError extends Error {
      constructor(message, code, info) {
        super(message);
        this.code = code;
        this.info = info;
      }
    }
    class ModelCatalogCache {
      constructor() {}
      async get(fn) { return fn(); }
      invalidate() {}
      lastKnown() { return []; }
    }
    return {
      LlmAdapter,
      LlmError,
      EMPTY_RESPONSE_CODE: 'EMPTY_RESPONSE',
      ModelCatalogCache,
      unionAccountCatalogs: async (keys, fn) => (await Promise.all(keys.map((key) => fn(key)))).flat(),
      subscriptionRetryPolicy: (retry, wait, label) => ({ retry, wait, label }),
      DEFAULT_RETRY: { maxRetries: 1 },
      DEFAULT_RATE_LIMIT_WAIT: 0,
      DISCOVERY_TIMEOUT_MS: 1000,
      mergeReasoning: (base, row) => row ?? base,
      idleWatchdog: (signal) => ({ signal, pulse() {}, stop() {} }),
      mapFetchFailure: (label, error) => error,
      proxiedFetch: fetchFn,
      attributionHeaders: () => ({}),
      resolveImages: async (messages) => messages,
      toChatMessages,
      toChatTools,
      streamChatCompletions,
      toResponsesInput,
      toResponsesTools,
      streamResponses,
      toAnthropicMessages,
      toAnthropicSystem,
      toAnthropicTools,
      streamAnthropic,
    };
  }

  function harnessMessages() {
    return [{ role: 'user', content: [{ type: 'text', text: 'run ls' }] }];
  }

  function harnessTools() {
    return [{ name: 'bash', description: 'run shell', parameters: { type: 'object', properties: {} } }];
  }

  function testAdapter(fetchFn, wire, options = {}) {
    const CommandCodeAdapter = createCommandCodeAdapterClass(testDeps(fetchFn));
    const adapter = new CommandCodeAdapter({
      tokens: { session: async () => ({ accessToken: 'user_k', authMode: 'subscription' }) },
      streamIdleTimeoutMs: 1000,
      ...options,
    });
    adapter.findModel = async () => ({ id: 'm', aggregatorWire: wire });
    return adapter;
  }

  async function drain(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return chunks;
  }

  it('publishes client-view efforts and image input, and requests the client catalog', async () => {
    const models = await fetchCommandCodeModels(undefined, catalogFetch([
      {
        id: 'deepseek/deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        context_length: 1_000_000,
        maxOutputTokens: 384_000,
        reasoningEfforts: ['off', 'high', 'max'],
        inputModalities: ['text'],
      },
      {
        id: 'claude-sonnet-5',
        name: 'Claude Sonnet 5',
        context_length: 1_000_000,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        inputModalities: ['text', 'image'],
        supported_endpoints: ['/messages'],
      },
    ]), undefined);
    assert.deepEqual(models[0].reasoning.efforts.map((effort) => effort.id), ['off', 'high', 'max']);
    assert.equal(models[0].maxOutputTokens, 384_000);
    assert.equal(models[0].aggregatorWire, 'chat-completions');
    assert.deepEqual(models[1].inputModalities, ['text', 'image']);
    assert.equal(models[1].aggregatorWire, 'messages');
    const seen = [];
    await fetchCommandCodeModels(undefined, async (url) => {
      seen.push(String(url));
      return jsonResponse({ data: [] });
    }, undefined).catch(() => undefined);
    assert.match(seen[0], /view=client/);
  });

  it('sends a catalog effort on the wire that accepts it and drops the rest', async () => {
    const row = {
      id: 'm',
      aggregatorWire: 'messages',
      reasoning: { efforts: [{ id: 'low' }, { id: 'off' }, { id: 'max' }] },
    };
    assert.equal(commandCodeWireEffort('max', row), 'max');
    assert.equal(commandCodeWireEffort('off', row), undefined);
    assert.equal(commandCodeWireEffort('xhigh', row), undefined);
    const seen = [];
    const fetchFn = async (_url, init) => {
      seen.push(JSON.parse(init.body));
      return sseResponse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
    };
    const adapter = testAdapter(fetchFn, 'chat-completions');
    adapter.findModel = async () => ({ ...row, aggregatorWire: 'chat-completions' });
    await drain(adapter.streamCore(
      { provider: 'commandcode', model: 'm', messages: harnessMessages(), reasoningEffort: 'max' },
      undefined,
    ));
    assert.equal(seen[0].reasoning_effort, 'max');
    seen.length = 0;
    await drain(adapter.streamCore(
      { provider: 'commandcode', model: 'm', messages: harnessMessages(), reasoningEffort: 'mystery' },
      undefined,
    ));
    assert.equal('reasoning_effort' in seen[0], false);
  });

  it('exposes the base spec and streams chat tool-calls + usage + finish without forced max_tokens', async () => {
    assert.equal(COMMANDCODE_SPEC.name, 'CommandCode');
    assert.equal(typeof COMMANDCODE_SPEC.fetchModels, 'function');
    const seen = [];
    const fetchFn = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body), redirect: init.redirect });
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'bash', arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"cmd":"ls"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      ]);
    };
    const chunks = await drain(testAdapter(fetchFn, 'chat-completions').streamCore(
      { provider: 'commandcode', model: 'org/chat-only-1', messages: harnessMessages(), tools: harnessTools() },
      undefined,
    ));
    const types = chunks.map((chunk) => chunk.type);
    assert.ok(types.includes('block-start'));
    assert.ok(types.includes('tool-call-delta'));
    assert.ok(types.includes('block-end'));
    assert.ok(types.includes('usage'));
    assert.deepEqual(chunks.find((chunk) => chunk.type === 'finish').reason, { kind: 'tool-calls' });
    assert.match(seen[0].url, new RegExp(COMMANDCODE_CHAT_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(seen[0].redirect, 'error');
    assert.equal(seen[0].body.tool_choice, 'auto');
    assert.equal('max_tokens' in seen[0].body, false);
  });

  it('always sends system (prefix preserved from messages) and clamps Anthropic max_tokens', async () => {
    const seen = [];
    const fetchFn = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) });
      return anthropicSseResponse([
        { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'x', stop_reason: null, usage: { input_tokens: 3, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]);
    };
    const chunks = await drain(testAdapter(fetchFn, 'messages').streamCore(
      { provider: 'commandcode', model: 'claude-opus-4-6', messages: harnessMessages() },
      undefined,
    ));
    assert.match(seen[0].url, new RegExp(COMMANDCODE_MESSAGES_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(seen[0].body.max_tokens, COMMANDCODE_MESSAGES_DEFAULT_MAX_TOKENS);
    assert.ok(Array.isArray(seen[0].body.system));
    assert.ok(seen[0].body.system.length > 0);
    assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'hi'));
    assert.ok(chunks.some((chunk) => chunk.type === 'finish'));
  });

  it('routes responses wire without max_output_tokens unless requested', async () => {
    const seen = [];
    const fetchFn = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) });
      assert.match(String(url), new RegExp(COMMANDCODE_RESPONSES_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      return sseResponse([
        { type: 'response.output_text.delta', item_id: 'it_1', delta: 'hello' },
        { type: 'response.completed', response: { id: 'r_1', status: 'completed', usage: { input_tokens: 5, output_tokens: 2 } } },
      ]);
    };
    const chunks = await drain(testAdapter(fetchFn, 'responses').streamCore(
      { provider: 'commandcode', model: 'org/mixed-1', messages: harnessMessages() },
      undefined,
    ));
    assert.equal('max_output_tokens' in seen[0].body, false);
    assert.ok(chunks.some((chunk) => chunk.type === 'finish'));
  });

  it('maps plan upgrade_required (structured 403) to HTTP_402 without reading raw text', async () => {
    let reads = 0;
    const fetchFn = async () => {
      const body = JSON.stringify({ error: { code: 'upgrade_required', message: 'SECRET-PLAN user_user_k' } });
      const response = new Response(body, { status: 403 });
      const originalJson = response.json.bind(response);
      response.json = async () => { reads += 1; return originalJson(); };
      return response;
    };
    await assert.rejects(
      drain(testAdapter(fetchFn, 'chat-completions').streamCore(
        { provider: 'commandcode', model: 'm', messages: harnessMessages() }, undefined,
      )),
      (error) => error.code === 'HTTP_402' && !String(error.message).includes('SECRET-PLAN') && !String(error.message).includes('user_k'),
    );
    assert.equal(reads, 1);
    const bare = testAdapter(async () => new Response('x', { status: 402 }), 'chat-completions');
    await assert.rejects(
      drain(bare.streamCore({ provider: 'commandcode', model: 'm', messages: harnessMessages() }, undefined)),
      (error) => error.code === 'HTTP_402',
    );
  });

  it('never resends after 401 with a non-renewable key, either auth mode', async () => {
    for (const authMode of ['subscription', 'api_key']) {
      let calls = 0;
      const fetchFn = async () => {
        calls += 1;
        return new Response('denied for user_user_k', { status: 401 });
      };
      const adapter = testAdapter(fetchFn, 'chat-completions');
      adapter.options.tokens = { session: async () => ({ accessToken: 'user_k', authMode }) };
      await assert.rejects(
        drain(adapter.streamCore({ provider: 'commandcode', model: 'm', messages: harnessMessages() }, undefined)),
        (error) => error.code === 'INVALID_CREDENTIAL' && !String(error.message).includes('user_k'),
      );
      assert.equal(calls, 1);
    }
  });

  it('no error path echoes upstream bodies or keys', async () => {
    for (const status of [400, 403, 429, 500]) {
      const fetchFn = async () => new Response('SECRET-BODY user_user_k', { status });
      await assert.rejects(
        drain(testAdapter(fetchFn, 'chat-completions').streamCore(
          { provider: 'commandcode', model: 'm', messages: harnessMessages() }, undefined,
        )),
        (error) => !String(error.message).includes('SECRET-BODY') && !String(error.message).includes('user_k'),
      );
    }
  });
});
