/** Mounted Subscriptions routes end to end (offline, fixture DSH_HOME). */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const packages = [
  'llm', 'agent', 'agent-loop', 'tools', 'system-prompt', 'session-projection',
  'session-store', 'session-data-persisted', 'token-meter', 'tool-registry-native', 'compaction-basic',
];
const { executable, requireDsh, skip } = dshIntegrationRuntime([
  '@deepseek-ai/cordis', ...packages.map((name) => `@deepseek-ai/dsh-${name}`),
]);

function sse(events) {
  const enc = new TextEncoder();
  const body = events.map((d) => `data: ${d}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode(body)); c.close(); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const delta = (text) => JSON.stringify({ choices: [{ delta: { content: text } }] });
const done = () => JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] });
const redact = (key) => `…${String(key).slice(-4)}`;

if (executable) {
  test('aggregators runtime (re-run under Electron)', () => {
    runDshIntegrationFile(executable, import.meta.url, 90_000);
  });
} else {
  test('mounted routes: register via RPC, rotation off/on, quota, pinned', { skip, timeout: 30_000 }, async (t) => {
    const { subscriptionsComponent } = await import('../src/components/subscriptions.js');
    const dsh = (name) => requireDsh(`@deepseek-ai/dsh-${name}`);

    const home = await mkdtemp(join(tmpdir(), 'dsh-aggregators-'));
    const prevHome = process.env.DSH_HOME;
    const prevAgy = process.env.DSH_AGY_BIN;
    const prevFetch = globalThis.fetch;
    process.env.DSH_HOME = home;
    // Full status must not invoke the user's signed-in CLI.
    process.env.DSH_AGY_BIN = join(home, 'no-live-agy');
    assert.notEqual(home, prevHome ?? '');
    t.after(async () => {
      globalThis.fetch = prevFetch;
      if (prevAgy === undefined) delete process.env.DSH_AGY_BIN;
      else process.env.DSH_AGY_BIN = prevAgy;
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      await rm(home, { recursive: true, force: true });
    });

    const inferences = [];
    let linkedSpend = 70;
    globalThis.fetch = async (input, init = {}) => {
      const url = String(typeof input === 'string' ? input : input.url);
      const auth = init.headers?.Authorization ?? init.headers?.authorization ?? '';
      const key = String(auth).replace(/^Bearer\s+/u, '');
      if (url.startsWith('https://apis.opengateway.ai/v1/')) {
        assert.ok(['fixture-og', 'fixture-og-manual'].includes(key));
        if (url.endsWith('/credits')) return Response.json({ object: 'credits', currency: 'USD', available_balance: 2.35, model_credits: [], key: { status: 'active', spending_limit: { enforcement: 'hard', daily: { spent: key === 'fixture-og' ? linkedSpend : 40, limit: 100 } } } });
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'deepseek/demo', status: 'active', endpoints: ['chat_completions'], modalities: { input: ['text'], output: ['text'] }, context_window: 64000, reasoning: { supported_efforts: null, default_effort: 'high' } },
          { id: 'amazon/demo', endpoints: ['chat_completions'], reasoning: { supported_efforts: null, default_effort: 'high' } },
          { id: 'explicit/demo', endpoints: ['chat_completions'], reasoning: { supported_efforts: ['high'], default_effort: 'high' } }] });
        if (url.endsWith('/chat/completions')) {
          ogBodies.push(JSON.parse(init.body));
          return sse([delta(key === 'fixture-og' ? 'linked' : 'manual'), done()]);
        }
      }
      if (url === 'https://auth.meta.com/oidc/device/authorization/') {
        return Response.json({ device_code: 'fixture-device', user_code: 'TEST-CODE', verification_uri: 'https://auth.meta.com/device', interval: 0.01, expires_in: 60 });
      }
      if (url === 'https://auth.meta.com/oidc/device/token/') {
        return Response.json({ access_token: 'dca:fixture-muse-device' });
      }
      if (url === 'https://api.meta.ai/muse-code/key') {
        assert.equal(key, 'dca:fixture-muse-device');
        return Response.json({ api_key: 'LLM|fixture-muse-oauth', is_subs_active: true, subs_tier_name: 'Muse Pro', subs_usage: null });
      }
      if (url === 'https://api.meta.ai/v1/models') {
        assert.match(key, /^LLM\|fixture-muse-(?:oauth|api)$/u);
        return Response.json({ data: [{ id: 'muse-spark-1.3-contributor' }] });
      }
      if (url === 'https://api.meta.ai/v1/responses') {
        const { model, stream } = JSON.parse(init.body);
        assert.equal(model, 'muse-spark-1.3-contributor');
        assert.equal(stream, true);
        inferences.push({ route: 'muse', key: redact(key), url });
        return sse([
          JSON.stringify({ type: 'response.output_text.delta', item_id: 'muse-item', delta: 'hello muse' }),
          JSON.stringify({ type: 'response.completed', response: { output: [], usage: { input_tokens: 2, output_tokens: 2 } } }),
          JSON.stringify({ type: 'response.subscription_usage', subscription: { tier: 'pro',
            window: { used_percent: 0, window_duration_mins: 300, resets_at: Math.floor(Date.now() / 1000) + 18000 },
            weekly: { used_percent: 70, resets_at: Math.floor(Date.now() / 1000) + 604800 } } }),
        ]);
      }
      if (url === 'https://api.commandcode.ai/provider/v1/models?view=client') {
        return Response.json({ object: 'list', data: [{ id: 'cmd-model', name: 'Cmd', context_length: 200_000, supported_endpoints: ['/chat/completions'], reasoningEfforts: ['low', 'high'] }] });
      }
      if (url === 'https://opencode.ai/inference/go/v1/models' || url === 'https://opencode.ai/inference/v1/models') {
        return Response.json({ data: [{ id: 'gpt-5', recommended_api: 'chat-completions', name: 'Go', contextWindow: 256_000, maxTokens: 65_536, capabilities: { reasoning: { supported: true, effort: ['low', 'max'] } } }] });
      }
      if (url === 'https://api.commandcode.ai/v1/whoami') {
        return Response.json({ user: { name: 'Fixture' }, org: { id: 'org-1' } });
      }
      if (url.startsWith('https://api.commandcode.ai/v1/billing/credits')) {
        return Response.json({ credits: { monthlyCredits: 100, purchasedCredits: 0, freeCredits: 0 }, windowLimits: { fiveHour: { used: 10, cap: 100 }, weekly: { used: 20, cap: 100 } } });
      }
      if (url.startsWith('https://api.commandcode.ai/v1/billing/subscriptions')) {
        return Response.json({ data: { planId: 'pro' } });
      }
      if (url === 'https://opencode.ai/inference/go/v1/usage') {
        return Response.json({ usage: { rolling: { percent: 11, status: 'ok' }, weekly: { percent: 22, status: 'ok' } } });
      }
      if (url === 'https://opencode.ai/console/api/v1/models') {
        return Response.json({});
      }
      if (url === 'https://api.commandcode.ai/provider/v1/chat/completions') {
        assert.equal(JSON.parse(init.body).max_tokens, undefined, 'unpublished output budget must not be sent');
        inferences.push({ route: 'spig-commandcode', key: redact(key), url });
        if (key === 'cmd-key-one') return new Response('quota', { status: 429 });
        return sse([delta('hello '), delta('world'), done()]);
      }
      if (url === 'https://opencode.ai/inference/go/openai/v1/chat/completions') {
        inferences.push({ route: 'spig-opencode', key: redact(key), url });
        if (key === 'opc-key-one') return new Response('quota', { status: 429 });
        return sse([delta('hello '), delta('world'), done()]);
      }
      throw new Error(`fail-closed: unexpected fetch ${init.method ?? 'GET'} ${url}`);
    };

    const { proxiedFetch } = await import('../components/subscriptions/lib/http.js');
    const probe = await proxiedFetch('https://api.commandcode.ai/provider/v1/models?view=client');
    assert.equal(probe.status, 200);

    const { Context } = requireDsh('@deepseek-ai/cordis');
    const ctx = new Context();
    const fibers = [];
    t.after(async () => { for (const f of fibers.reverse()) { try { await f.dispose(); } catch {} } });
    const records = new Map();
    ctx.reflect.provide('settings', { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { gateway: { baseURL: 'https://apis.opengateway.ai/v1', apiKeyEnv: 'OG_FIXTURE', models: [
      { id: 'deepseek/demo', reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' } },
      { id: 'amazon/demo', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'ultra' } },
      { id: 'explicit/demo', reasoningEfforts: { low: 'low', high: 'high' } },
    ] } } } }] });
    ctx.reflect.provide('credentials', {
      async resolve(ref) { assert.equal(ref, 'OG_FIXTURE'); return { value: 'fixture-og' }; },
      async readRecord(id) { return records.get(id); },
      async modifyRecord(id, fn) { records.set(id, await fn(records.get(id))); },
      async deleteRecord(id) { records.delete(id); },
    });
    const routes = new Map();
    ctx.reflect.provide('connection.authentication', {});
    ctx.reflect.provide('connection', { fetch: { register(r) { routes.set(r.path, r); return () => routes.delete(r.path); } } });
    for (const name of packages.filter((n) => !['agent-loop', 'compaction-basic'].includes(n))) {
      const fiber = ctx.plugin(dsh(name).default ?? dsh(name));
      fibers.push(fiber);
      await fiber;
    }
    for (const name of ['agent-loop', 'compaction-basic']) {
      const fiber = ctx.plugin(dsh(name).default ?? dsh(name), name === 'compaction-basic' ? { auto: false } : undefined);
      fibers.push(fiber);
      await fiber;
    }
    const fiber = ctx.plugin(
      { name: subscriptionsComponent.hostPlugin.name, inject: subscriptionsComponent.hostPlugin.inject, apply: (c, cfg) => subscriptionsComponent.hostPlugin.apply(c, cfg) },
      {},
    );
    fibers.push(fiber);
    await fiber;

    const providers = await ctx.llm.listProviders();
    assert.equal(providers.find((p) => p.id === 'muse')?.name, 'Muse (Spig Toolkit)');
    const ids = providers.map((p) => p.id);
    assert.ok(!ids.includes('meta'), 'the standalone Meta route is not required');
    assert.ok(ids.includes('spig-commandcode'), `spig-commandcode mounted, got [${ids.join(', ')}]`);
    assert.ok(ids.includes('spig-opencode'), `spig-opencode mounted, got [${ids.join(', ')}]`);

    const call = async (path, method, payload = {}) => {
      const route = routes.get(path);
      assert.ok(route, path);
      const res = await route.fetch(new Request(`http://offline.invalid${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'offline', method, payload }),
      }));
      const { result } = await res.json();
      assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500));
      return result.value;
    };

    // Before login there are no per-account catalog changes to mask a missing refresh notification.
    await t.test('Manage models refresh notifies the composer even for empty aggregator catalogs', async () => {
      let updates = 0;
      const stop = ctx.on('llm/adapters-updated', () => { updates++; });
      try {
        for (const provider of ['commandcode', 'opencode']) {
          const before = updates;
          await call('/api/subscriptions-auth.providerSettings', 'subscriptions-auth.providerSettings', { provider, force: true });
          assert.ok(updates > before, `missing catalog update for spig-${provider}`);
        }
      } finally {
        stop();
      }
    });

    await t.test('Manage models publishes and resets every subscription name in Settings and the composer', async () => {
      const { PROVIDER_IDS, llmRouteFor } = await import('../components/subscriptions/lib/auth/store.js');
      const names = (list) => Object.fromEntries(list.map(({ id, name }) => [id, name]));
      const original = names(providers);
      await call('/api/subscriptions-auth.setProviderSettings', 'subscriptions-auth.setProviderSettings', {
        provider: 'antigravity', settings: { displayName: 'Google' },
      });
      assert.equal(names(await ctx.llm.listProviders()).antigravity, 'Google');
      for (const reset of [false, true]) {
        for (const provider of PROVIDER_IDS) {
          await call('/api/subscriptions-auth.setProviderSettings', 'subscriptions-auth.setProviderSettings', {
            provider, settings: reset ? {} : { displayName: `  Custom ${provider}  ` },
          });
        }
        const fast = await call('/api/subscriptions-auth.statusAccounts', 'subscriptions-auth.statusAccounts');
        const full = await call('/api/subscriptions-auth.status', 'subscriptions-auth.status');
        const composer = names(await ctx.llm.listProviders());
        for (const provider of PROVIDER_IDS) {
          const route = llmRouteFor(provider);
          const expected = reset ? undefined : `Custom ${provider}`;
          assert.equal(fast.providers[provider].displayName, expected);
          assert.equal(full.providers[provider].displayName, expected);
          if (provider === 'typesafe') {
            assert.equal(composer[route], undefined, 'typesafe is System One only and must not register a chat route');
          } else {
            assert.equal(composer[route], expected ?? original[route]);
          }
        }
      }
    });

    await call('/api/subscriptions-auth.loginApiKey', 'subscriptions-auth.loginApiKey', { provider: 'commandcode', apiKey: 'cmd-key-one', label: 'alice' });
    await call('/api/subscriptions-auth.loginApiKey', 'subscriptions-auth.loginApiKey', { provider: 'commandcode', apiKey: 'cmd-key-two', label: 'bob' });
    await call('/api/subscriptions-auth.loginApiKey', 'subscriptions-auth.loginApiKey', { provider: 'opencode', apiKey: 'opc-key-one', mode: 'go', label: 'carol' });
    await call('/api/subscriptions-auth.loginApiKey', 'subscriptions-auth.loginApiKey', { provider: 'opencode', apiKey: 'opc-key-two', mode: 'go', label: 'dave' });

    const listed = (await call('/api/subscriptions-auth.statusAccounts', 'subscriptions-auth.statusAccounts', {})).providers;
    assert.equal(listed.commandcode.accounts.length, 2);
    assert.equal(listed.opencode.accounts.length, 2);
    for (const account of [...listed.commandcode.accounts, ...listed.opencode.accounts]) {
      assert.ok(!JSON.stringify(account).includes('-key-'), 'status must not leak secrets');
    }
    assert.deepEqual(listed.commandcode.accounts.map((a) => a.account).sort(), ['alice', 'bob']);
    assert.deepEqual(listed.opencode.accounts.map((a) => a.account).sort(), ['carol', 'dave']);
    for (const a of listed.commandcode.accounts) assert.match(a.key, /^cc-[0-9a-f]{16}$/u);
    for (const a of listed.opencode.accounts) {
      assert.match(a.key, /^oc-[0-9a-f]{16}$/u);
      assert.deepEqual(a.lanes, ['go']);
    }
    const cmdKeys = Object.fromEntries(listed.commandcode.accounts.map((a) => [a.account, a.key]));
    const opcKeys = Object.fromEntries(listed.opencode.accounts.map((a) => [a.account, a.key]));
    assert.equal(Object.keys(cmdKeys).length, 2);
    assert.equal(Object.keys(opcKeys).length, 2);

    await call('/api/subscriptions-auth.loginApiKey', 'subscriptions-auth.loginApiKey', { provider: 'commandcode', apiKey: 'cmd-key-one', label: 'alice' });
    const relogged = (await call('/api/subscriptions-auth.statusAccounts', 'subscriptions-auth.statusAccounts', {})).providers.commandcode.accounts;
    assert.equal(relogged.length, 2, 'same key relogged lands on the same entry');
    assert.equal(relogged.find((a) => a.account === 'alice')?.key, cmdKeys.alice);

    await call('/api/subscriptions-auth.loginApiKey', 'subscriptions-auth.loginApiKey', { provider: 'opencode', apiKey: 'opc-key-one', mode: 'zen', label: 'carol-zen' });
    const lanes = (await call('/api/subscriptions-auth.statusAccounts', 'subscriptions-auth.statusAccounts', {})).providers.opencode.accounts;
    assert.equal(lanes.length, 3, 'same key in go vs zen stays apart');
    const zenEntry = lanes.find((a) => a.account === 'carol-zen');
    assert.ok(zenEntry && zenEntry.key !== opcKeys.carol);
    assert.deepEqual(zenEntry.lanes, ['zen']);

    await call('/api/subscriptions-auth.setDefault', 'subscriptions-auth.setDefault', { provider: 'commandcode', account: cmdKeys.alice });
    const afterPin = (await call('/api/subscriptions-auth.statusAccounts', 'subscriptions-auth.statusAccounts', {})).providers.commandcode.accounts;
    assert.equal(afterPin.find((a) => a.isDefault)?.key, cmdKeys.alice);

    const cmdQuota = await call('/api/subscriptions-auth.usage', 'subscriptions-auth.usage', { provider: 'commandcode', account: cmdKeys.bob });
    assert.equal(cmdQuota.supported, true);
    assert.deepEqual(cmdQuota.windows.map((w) => w.kind).sort(), ['session', 'weekly']);
    for (const w of cmdQuota.windows) assert.ok(typeof w.usedPercent === 'number' && w.usedPercent >= 0 && w.usedPercent <= 100);
    const opcQuota = await call('/api/subscriptions-auth.usage', 'subscriptions-auth.usage', { provider: 'opencode', account: opcKeys.dave });
    assert.equal(opcQuota.supported, true);
    assert.deepEqual(opcQuota.windows.map((w) => w.kind).sort(), ['session', 'weekly']);

    const ogBodies = [];
    const streamFull = async (route, model, reasoningEffort) => {
      const prepared = await ctx.llm.prepareCall({ provider: route, model, reasoningEffort });
      let text = '';
      let finish;
      for await (const chunk of prepared.stream({ ...prepared.config, sessionId: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] })) {
        if (chunk.type === 'text-delta') text += chunk.text;
        if (chunk.type === 'finish') finish = chunk.reason;
      }
      return { text, finish };
    };

    await t.test('OpenGateway links Models or saves a manual key, exposes usage and serves the chosen account', async () => {
      assert.ok(ids.includes('spig-opengateway') && !ids.includes('opengateway'));
      const rpc = (name, payload) => call(`/api/subscriptions-auth.${name}`, `subscriptions-auth.${name}`, { provider: 'opengateway', ...payload });
      await rpc('login');
      await rpc('loginApiKey', { apiKey: 'fixture-og-manual', label: 'extra' });
      const { accounts } = (await rpc('statusAccounts')).providers.opengateway;
      assert.equal(accounts.length, 2);
      assert.ok(!JSON.stringify(accounts).includes('fixture-og'));
      assert.equal(accounts[0].modelsRoute, 'gateway');
      assert.equal(accounts[1].modelsRoute, undefined);
      assert.equal((await rpc('usage', { account: accounts[0].key })).credits.balance, '2.35');
      const efforts = async model => (await ctx.llm.resolveModelInfo('spig-opengateway', model)).reasoning.efforts.map(e => e.id);
      assert.deepEqual(await efforts('deepseek/demo'), ['off', 'low', 'high', 'max']);
      assert.deepEqual(await efforts('amazon/demo'), ['low', 'medium', 'high', 'xhigh', 'max']);
      assert.deepEqual(await efforts('explicit/demo'), ['high']);
      assert.equal((await streamFull('spig-opengateway', 'deepseek/demo', 'low')).text, 'linked');
      assert.equal(ogBodies.at(-1).reasoning_effort, 'low');
      await streamFull('spig-opengateway', 'amazon/demo', 'max');
      assert.equal(ogBodies.at(-1).reasoning_effort, 'ultra');
      await streamFull('spig-opengateway', 'deepseek/demo', 'off');
      assert.ok(!Object.hasOwn(ogBodies.at(-1), 'reasoning_effort'));
      await rpc('setDefault', { account: accounts[1].key });
      assert.equal((await streamFull('spig-opengateway', 'deepseek/demo')).text, 'manual');
      assert.deepEqual(await efforts('deepseek/demo'), ['high']);
      await rpc('setAccountRotation', { value: true });
      assert.equal((await rpc('status')).providers.opengateway.rotationAllowed, true);
      const accountOrder = accounts.map(a => a.key);
      await rpc('setRotationPreferences', { accountOrder, rotationAtPercent: 80, rotationNextMaxPercent: 40 });
      for (const method of ['statusAccounts', 'status']) {
        const saved = (await rpc(method)).providers.opengateway;
        assert.deepEqual(saved.accounts.map(a => a.key), accountOrder);
        assert.equal(saved.accounts[1].isDefault, true, 'order does not change the direct login');
        assert.equal(saved.rotationAtPercent, 80);
        assert.equal(saved.rotationNextMaxPercent, 40);
      }
      assert.equal((await rpc('status')).providers.opengateway.rotationAllowed, true);
      assert.equal((await streamFull('spig-opengateway', 'deepseek/demo')).text, 'linked', 'saved first account wins over default and urgency');
      linkedSpend = 80;
      assert.equal((await streamFull('spig-opengateway', 'deepseek/demo')).text, 'manual', 'switch at 80% to the next account with exactly 40% used');
      for (const method of ['statusAccounts', 'status']) {
        const rotated = (await rpc(method)).providers.opengateway;
        assert.deepEqual(rotated.accounts.map(a => a.key), [accountOrder[1], accountOrder[0]], 'the serving account leads both status views');
        assert.equal(rotated.accounts[0].isDefault, true);
      }
      const after = (await rpc('providerSettings')).settings;
      assert.deepEqual(after.accountOrder, [accountOrder[1], accountOrder[0]], 'the next request and both views share the saved queue');
      assert.equal(after.rotationNextMaxPercent, 40);
      await rpc('logout', { account: accounts[1].key });
      assert.equal(records.size, 0);
      await rpc('logout', { account: accounts[0].key });
    });

    const museLogin = await call('/api/subscriptions-auth.login', 'subscriptions-auth.login', { provider: 'muse' });
    assert.equal(museLogin.userCode, 'TEST-CODE');
    let museStatus;
    for (let i = 0; i < 100; i++) {
      museStatus = (await call('/api/subscriptions-auth.statusAccounts', 'subscriptions-auth.statusAccounts')).providers.muse;
      if (museStatus.accounts.length || !museStatus.busy) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const museAccounts = museStatus.accounts;
    assert.equal(museAccounts.length, 1, `Muse saves its own OAuth account: ${museStatus.detail ?? 'no error reported'}`);
    const museQuota = await call('/api/subscriptions-auth.usage', 'subscriptions-auth.usage', { provider: 'muse', account: museAccounts[0].key });
    assert.equal(museQuota.usageIdle, true);
    assert.equal(museQuota.plan, 'Muse Pro');
    assert.ok((await ctx.llm.listModels('muse')).some((m) => m.id === 'muse-spark-1.3-contributor' && m.provider === 'muse'));
    assert.deepEqual(await streamFull('muse', 'muse-spark-1.3-contributor'), { text: 'hello muse', finish: { kind: 'stop' } });
    const resumed = await call('/api/subscriptions-auth.usage', 'subscriptions-auth.usage', { provider: 'muse', account: museAccounts[0].key });
    assert.deepEqual(resumed.windows.map(w => [w.kind, w.usedPercent]), [['session', 0], ['weekly', 70]]);
    assert.deepEqual(inferences.pop(), { route: 'muse', key: redact('LLM|fixture-muse-oauth'), url: 'https://api.meta.ai/v1/responses' });
    await call('/api/subscriptions-auth.loginApiKey', 'subscriptions-auth.loginApiKey', { provider: 'muse', apiKey: 'LLM|fixture-muse-api', label: 'Fixture API key' });
    const keyedMuse = (await call('/api/subscriptions-auth.statusAccounts', 'subscriptions-auth.statusAccounts')).providers.muse.accounts.find((a) => a.account === 'Fixture API key');
    assert.ok(keyedMuse);
    await call('/api/subscriptions-auth.setProviderSettings', 'subscriptions-auth.setProviderSettings', { provider: 'muse', settings: { accounts: { [keyedMuse.key]: { independentEntry: true } } } });
    const pinnedMuse = `~account:${encodeURIComponent(keyedMuse.key)}:muse-spark-1.3-contributor`;
    assert.equal((await streamFull('muse', pinnedMuse)).text, 'hello muse');
    assert.deepEqual(inferences.pop(), { route: 'muse', key: redact('LLM|fixture-muse-api'), url: 'https://api.meta.ai/v1/responses' });

    await call('/api/subscriptions-auth.setAccountRotation', 'subscriptions-auth.setAccountRotation', { provider: 'commandcode', value: false });
    assert.equal((await call('/api/subscriptions-auth.status', 'subscriptions-auth.status', {})).providers.commandcode.rotationAllowed, false);
    inferences.length = 0;
    const off = await streamFull('spig-commandcode', 'cmd-model');
    assert.equal(off.text, '');
    assert.equal(off.finish?.kind, 'error', `off must surface the 429, got ${JSON.stringify(off.finish)}`);
    assert.match(JSON.stringify(off.finish), /429|quota|rate|throttl/i);
    assert.deepEqual(inferences, [{ route: 'spig-commandcode', key: redact('cmd-key-one'), url: 'https://api.commandcode.ai/provider/v1/chat/completions' }]);

    await call('/api/subscriptions-auth.setAccountRotation', 'subscriptions-auth.setAccountRotation', { provider: 'commandcode', value: true });
    assert.equal((await call('/api/subscriptions-auth.status', 'subscriptions-auth.status', {})).providers.commandcode.rotationAllowed, true);
    inferences.length = 0;
    const on = await streamFull('spig-commandcode', 'cmd-model');
    assert.equal(on.text, 'hello world');
    const serving = await call('/api/subscriptions-auth.servingAccount', 'subscriptions-auth.servingAccount', { provider: 'commandcode', model: 'cmd-model', sessionId: 'fixture' });
    assert.equal(serving.account, cmdKeys.bob, 'the badge follows the successful retry, not the default account');
    assert.equal(on.finish?.kind, 'stop');
    assert.deepEqual(inferences, [
      { route: 'spig-commandcode', key: redact('cmd-key-one'), url: 'https://api.commandcode.ai/provider/v1/chat/completions' },
      { route: 'spig-commandcode', key: redact('cmd-key-two'), url: 'https://api.commandcode.ai/provider/v1/chat/completions' },
    ]);

    await call('/api/subscriptions-auth.setProviderSettings', 'subscriptions-auth.setProviderSettings', { provider: 'commandcode', settings: { rotationAllowed: true, accounts: { [cmdKeys.bob]: { independentEntry: true } } } });
    inferences.length = 0;
    const pinnedModel = `~account:${encodeURIComponent(cmdKeys.bob)}:${encodeURIComponent('cmd-model')}`;
    const pinned = await streamFull('spig-commandcode', pinnedModel);
    assert.equal(pinned.text, 'hello world');
    assert.equal(pinned.finish?.kind, 'stop');
    assert.deepEqual(inferences, [
      { route: 'spig-commandcode', key: redact('cmd-key-two'), url: 'https://api.commandcode.ai/provider/v1/chat/completions' },
    ]);

    await call('/api/subscriptions-auth.setDefault', 'subscriptions-auth.setDefault', { provider: 'opencode', account: opcKeys.carol });
    const opcQuotaPinned = await call('/api/subscriptions-auth.usage', 'subscriptions-auth.usage', { provider: 'opencode', account: opcKeys.carol });
    assert.equal(opcQuotaPinned.supported, true);
    await call('/api/subscriptions-auth.setAccountRotation', 'subscriptions-auth.setAccountRotation', { provider: 'opencode', value: true });
    assert.equal((await call('/api/subscriptions-auth.status', 'subscriptions-auth.status', {})).providers.opencode.rotationAllowed, true);
    inferences.length = 0;
    const opc = await streamFull('spig-opencode', 'go/gpt-5');
    assert.equal(opc.text, 'hello world');
    assert.equal(opc.finish?.kind, 'stop');
    assert.deepEqual(inferences, [
      { route: 'spig-opencode', key: redact('opc-key-one'), url: 'https://opencode.ai/inference/go/openai/v1/chat/completions' },
      { route: 'spig-opencode', key: redact('opc-key-two'), url: 'https://opencode.ai/inference/go/openai/v1/chat/completions' },
    ]);
    const cmdInfo = await ctx.llm.resolveModelInfo('spig-commandcode', 'cmd-model');
    assert.equal(cmdInfo.defaultMaxTokens, undefined);
    assert.deepEqual(cmdInfo.reasoning.efforts.map((effort) => effort.id), ['low', 'high']);
    const opcInfo = await ctx.llm.resolveModelInfo('spig-opencode', 'go/gpt-5');
    assert.deepEqual(opcInfo.reasoning.efforts.map((effort) => effort.id), ['low', 'max']);

    await t.test('Manage models validates reasoning defaults against the registered aggregator routes', async () => {
      for (const [provider, model, effort] of [['commandcode', 'cmd-model', 'high'], ['opencode', 'go/gpt-5', 'max']]) {
        const save = (value) => call('/api/subscriptions-auth.setModelDefault', 'subscriptions-auth.setModelDefault', {
          provider, model, effort: value,
        });
        await assert.rejects(save('medium'), /does not advertise/);
        await save(effort);
        const info = await ctx.llm.resolveModelInfo(`spig-${provider}`, model);
        assert.equal(info.reasoning.defaultEffort, effort);
      }
    });
  });
}
