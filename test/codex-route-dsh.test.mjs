// Installed Cordis + LLM, the toolkit's real component mount, no profile/plugin loader.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const { executable, skip, requireDsh } = dshIntegrationRuntime(['@deepseek-ai/cordis', '@deepseek-ai/dsh-llm']);
const model = 'gpt-6.2-sol', provider = 'codex', sessionId = 'fixture-session-not-for-logging';
const accounts = ['fixture-standard', 'fixture-fast'];
// Two users of ONE workspace: the local catalog key is not the wire accountId.
const workspace = 'fixture-shared-workspace';
const email = tag => `${tag}@example.invalid`;
const localKey = tag => JSON.stringify([workspace, 'email', email(tag)]);
const fakeAccess = tag => `FICTITIOUS-OFFLINE-ACCESS-${tag}`;
const toolkitRoot = new URL('../', import.meta.url).href;

async function mounted(t, { first = accounts[0], fastAllowed = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'fixture-codex-home-'));
  const journal = join(home, 'lifecycle.jsonl');
  // Do not use a mock spy: it would retain every call's full headers/body.
  const previousFetch = globalThis.fetch;
  globalThis.fetch = http;
  const restore = {};
  for (const [key, value] of Object.entries({ DSH_HOME: home, DSH_AGY_DEBUG: '0', DSH_SUBSCRIPTIONS_LIFECYCLE_LOG: journal })) {
    restore[key] = process.env[key]; process.env[key] = value;
  }
  const dir = join(home, 'plugins', 'subscriptions');
  const routeHandlers = new Map(), posts = [], unexpected = [], mounted = [];
  let abortOnRequest, rejectFirst;
  const refreshed = new Set();
  const peers = registerHooks({ resolve(specifier, context, next) {
    // The worktree need not have node_modules: use exactly the packages of the installed host.
    if (context.parentURL?.startsWith(toolkitRoot) && (specifier.startsWith('@deepseek-ai/') || specifier === 'undici')) {
      return { shortCircuit: true, url: pathToFileURL(requireDsh.resolve(specifier)).href };
    }
    return next(specifier, context);
  } });
  async function http(input, init = {}) {
    const url = new URL(input), headers = new Headers(init.headers);
    // Authenticate on this fake server; rejected requests never echo headers or tokens.
    if (url.href === 'https://auth.openai.com/oauth/token' && init.method === 'POST') {
      const grant = JSON.parse(init.body);
      const tag = accounts.find(tag => grant.refresh_token === `FICTITIOUS-REFRESH-${tag}`);
      if (!tag || grant.grant_type !== 'refresh_token' || refreshed.has(tag)) throw new Error('Invalid fixture refresh');
      refreshed.add(tag);
      return Response.json({ access_token: `${fakeAccess(tag)}-renewed`, expires_in: 3600 });
    }
    const account = accounts.find(tag => headers.get('authorization') === `Bearer ${fakeAccess(tag)}${refreshed.has(tag) ? '-renewed' : ''}`);
    if (url.origin === 'https://chatgpt.com' && account && headers.get('chatgpt-account-id') === workspace) {
      if (url.pathname === '/backend-api/codex/models') return Response.json({ models: [{ slug: model, visibility: 'list',
        context_window: 300000, supported_reasoning_levels: ['low', 'high', 'ultra'].map(effort => ({ effort })),
        default_reasoning_level: 'low', service_tiers: account === 'fixture-fast' ? [{ id: 'priority' }] : [] }] });
      if (url.pathname === '/backend-api/wham/rate-limit-reset-credits') return Response.json({ available_count: 0 });
      if (url.pathname === '/backend-api/wham/usage') return Response.json({ rate_limit: {} });
      if (url.pathname === '/backend-api/codex/responses' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        // Capture only non-sensitive fields; never retain or print the auth header or messages.
        posts.push({ account, model: body.model, effort: body.reasoning?.effort, tier: body.service_tier });
        if (rejectFirst && posts.length === 1) { await rejectFirst(); return new Response(null, { status: 401 }); }
        if (abortOnRequest) { abortOnRequest.abort(); init.signal.throwIfAborted(); }
        const events = [{ type: 'response.output_text.delta', item_id: 'fixture-item', delta: 'offline-ok' }, { type: 'response.completed' }];
        return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
      }
    }
    unexpected.push('unexpected HTTP request'); throw new Error('Offline fixture refused an unregistered request');
  }
  let flush;
  t.after(async () => {
    try {
      for (const fiber of mounted.reverse()) await fiber.dispose();
      await flush?.();
      assert.equal(unexpected.length, 0, 'no unexpected HTTP including metadata, quota or auth calls');
    } finally {
      peers.deregister(); globalThis.fetch = previousFetch;
      for (const [k, v] of Object.entries(restore)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      assert.equal(dirname(home), resolve(tmpdir())); await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  });
  await mkdir(dir, { recursive: true });
  if (!fastAllowed) await writeFile(join(dir, 'model-speeds.json'), JSON.stringify({ [model]: 'fast' }));
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ codex: { default: localKey(first),
    accounts: Object.fromEntries(accounts.map(tag => [localKey(tag), { accountId: workspace, emailAddress: email(tag), expiresAt: Date.now() + 3600000,
      accessToken: fakeAccess(tag), refreshToken: `FICTITIOUS-REFRESH-${tag}` }])) } }));
  await writeFile(join(dir, 'provider-settings.json'), JSON.stringify({ providers: { codex: { fastAllowed,
    accounts: Object.fromEntries(accounts.map(k => [localKey(k), { independentEntry: true }])) } }, toolHistory: [] }));
  const { subscriptionsComponent } = await import('../src/components/subscriptions.js');
  ({ flushLifecycleLogs: flush } = await import('../components/subscriptions/lib/lifecycle-journal.js'));
  const ctx = new (requireDsh('@deepseek-ai/cordis').Context)();
  ctx.reflect.provide('connection.authentication', {});
  ctx.reflect.provide('connection', { fetch: { register(route) { routeHandlers.set(route.path, route); return () => routeHandlers.delete(route.path); } } });
  for (const [plugin, config] of [[requireDsh('@deepseek-ai/dsh-llm').default], [subscriptionsComponent.hostPlugin,
    { providers: [provider], codexClientVersion: '0.153.4', pool: { strategy: 'ordered' } }]]) {
    const fiber = ctx.plugin(plugin, config); mounted.push(fiber); await fiber.await();
  }
  const rpc = async (endpoint, payload = {}) => {
    const method = `subscriptions-auth.${endpoint}`, route = routeHandlers.get(`/api/${method}`);
    assert.ok(route, method);
    const response = await route.fetch(new Request(`http://offline.invalid${route.path}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method, payload }) }));
    const { result } = await response.json(); assert.equal(result.ok, true, method); return result.value;
  };
  const stream = (id = model, signal) => Array.fromAsync(ctx.llm.stream({ provider, model: id, sessionId, signal,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture-prompt-not-for-logging' }] }] }));
  const createDefaultAgent = async () => {
    for (const name of ['agent-default-model', 'agent', 'tools', 'system-prompt', 'session-projection', 'session-store', 'session-data-persisted', 'token-meter', 'tool-registry-native', 'agent-loop']) {
      const plugin = requireDsh(`@deepseek-ai/dsh-${name}`);
      const fiber = ctx.plugin(plugin.default ?? plugin, name === 'agent-default-model' ? { provider, model } : undefined);
      mounted.push(fiber); await fiber.await();
    }
    return ctx.agentLoop.create('fixture-codex-default', ctx.agentDefaultModel.currentSelection());
  };
  return { ctx, rpc, stream, posts, createDefaultAgent, async records() { await flush(); return (await readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse); },
    refreshed, switchDefaultAndReturn401(tag) { rejectFirst = () => rpc('setDefault', { provider, account: localKey(tag) }); },
    abortAtPost(controller) { abortOnRequest = controller; } };
}

if (executable) test('offline Codex component under installed DSH', () => runDshIntegrationFile(executable, import.meta.url, 60000));
else {
  test('toolkit alone resolves, authenticates and streams the unchanged default route', { skip }, async t => {
    const f = await mounted(t);
    assert.deepEqual((await f.ctx.llm.listProviders()).map(p => p.id), [provider]);
    const info = await f.ctx.llm.resolveModelInfo(provider, model);
    assert.deepEqual([info.provider, info.id, info.reasoning.efforts.map(e => e.id), info.reasoning.defaultEffort], [provider, model, ['low', 'high'], 'low']);
    const state = (await f.rpc('statusAccounts')).providers.codex;
    assert.deepEqual(state.accounts.map(a => [a.key, a.isDefault]), accounts.map((a, i) => [localKey(a), i === 0]));
    for (const account of state.accounts) assert.ok(Object.keys(account).every(k => ['key', 'isDefault', 'expiresAt', 'account', 'plan'].includes(k)));
    const chunks = await f.stream();
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop'); assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'offline-ok');
    assert.deepEqual(f.posts, [{ account: accounts[0], model, effort: 'low', tier: undefined }]);
  });
  test('new DSH agent session takes the unchanged configured default and completes a turn', { skip, timeout: 15000 }, async t => {
    const f = await mounted(t);
    const agent = await f.createDefaultAgent();
    assert.equal(f.ctx.sessions.get(agent.session.id), agent.session);
    const { createUserMessage } = requireDsh('@deepseek-ai/dsh-llm');
    const ended = new Promise(resolve => {
      const stop = f.ctx.on('agent/status', ({ agent: owner, status }) => {
        if (owner === agent && status === 'idle') { stop(); resolve(); }
      });
    });
    const timer = setTimeout(() => agent.cancel({ kind: 'disposed' }), 10000);
    try {
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture-prompt-not-for-logging' }] }));
      await ended;
    } finally { clearTimeout(timer); }
    const used = agent.session.requestHeader().config;
    assert.deepEqual([used.provider, used.model], [provider, model]);
    const answer = agent.session.deriveMessages().at(-1);
    assert.deepEqual([answer.role, answer.content.find(b => b.type === 'text')?.text], ['assistant', 'offline-ok']);
    assert.equal(f.posts.length, 1);
  });
  for (const first of accounts) test(`Fast uses the dispatched account, default=${first}`, { skip }, async t => {
    const f = await mounted(t, { first });
    await f.rpc('setSpeed', { sessionId, tier: 'fast' });
    const other = accounts.find(a => a !== first);
    const chunks = await f.stream(`~account:${encodeURIComponent(localKey(other))}:${model}`);
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    assert.deepEqual(f.posts.map(p => [p.account, p.tier]), [[other, other === 'fixture-fast' ? 'priority' : undefined]]);
  });
  test('global Fast off overrides a persisted fast preference on an eligible account', { skip }, async t => {
    const f = await mounted(t, { first: 'fixture-fast', fastAllowed: false });
    const chunks = await f.stream();
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    assert.deepEqual(f.posts.map(p => [p.account, p.tier]), [['fixture-fast', undefined]]);
  });
  test('401 renews and resends through the same selected account after the default changes', { skip }, async t => {
    const f = await mounted(t, { first: 'fixture-fast' });
    await f.rpc('setSpeed', { sessionId, tier: 'fast' });
    f.switchDefaultAndReturn401('fixture-standard');
    const chunks = await f.stream();
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
    assert.deepEqual([...f.refreshed], ['fixture-fast']);
    assert.deepEqual(f.posts.map(p => [p.account, p.tier]), [['fixture-fast', 'priority'], ['fixture-fast', 'priority']]);
    assert.equal((await f.rpc('statusAccounts')).providers.codex.accounts.find(a => a.isDefault).key, localKey('fixture-standard'));
  });
  test('caller abort on first pooled HTTP attempt does not fall back to another account', { skip }, async t => {
    const f = await mounted(t), controller = new AbortController();
    f.abortAtPost(controller);
    const chunks = await f.stream(model, controller.signal);
    assert.equal(chunks.at(-1)?.reason?.kind, 'aborted'); assert.equal(f.posts.length, 1);
  });
  test('toolkit mount journals one sanitized registration for the codex adapter', { skip }, async t => {
    const f = await mounted(t); await f.stream();
    const records = await f.records();
    assert.deepEqual(records.filter(r => r.provider === provider).map(r => r.event), ['codex-register:begin', 'codex-register:ok']);
    assert.ok(!/fixture-session|fixture-prompt|FICTITIOUS/iu.test(JSON.stringify(records)), 'journal must contain only lifecycle metadata');
  });
}
