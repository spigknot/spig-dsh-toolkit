import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as og from '../components/subscriptions/lib/opengateway-account.js';

const credits = { object: 'credits', currency: 'USD', balance: -2, credit_limit: 10, available_balance: 8,
  model_credits: [{ models: ['deepseek/*'], remaining: 5, expires_at: '2027-01-01T00:00:00Z' }],
  key: { status: 'active', spending_limit: { enforcement: 'hard', daily: null, weekly: null,
    monthly: { limit: 50, spent: 10.2, remaining: 39.8, resets_at: '2027-01-01T00:00:00Z' } } } };

test('credits: available USD, separate model grants, real key budgets and UTC resets', async () => {
  const usage = await og.fetchOpenGatewayUsage({ accessToken: 'fixture' }, async (url, init) => {
    assert.equal(url, 'https://apis.opengateway.ai/v1/credits');
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    assert.equal(init.redirect, 'error');
    return Response.json(credits);
  });
  assert.equal(usage.supported, true);
  assert.equal(usage.credits.balance, '8');
  assert.equal(usage.windows.length, 1);
  assert.equal(usage.windows[0].label, 'Monthly');
  assert.equal(usage.windows[0].usedPercent, 20.4);
  assert.equal(usage.windows[0].resetsAt, Date.UTC(2027, 0, 1));
  assert.deepEqual(usage.modelCredits, [{ models: ['deepseek/*'], remaining: 5, expiresAt: Date.UTC(2027, 0, 1) }]);
});

test('credits rejects invalid responses without reflecting a secret or inventing a zero balance', async () => {
  for (const response of [Response.json({ error: 'fixture-secret' }, { status: 401 }), new Response('fixture-secret'), Response.json({ ...credits, available_balance: null })]) {
    await assert.rejects(og.fetchOpenGatewayUsage({ accessToken: 'fixture-secret' }, async () => response),
      err => /OpenGateway/.test(err.message) && !err.message.includes('fixture-secret'));
  }
});

test('rotation skips suspended keys and hard exhaustion but never blocks on soft or absent budgets', async () => {
  const { PoolUsageTracker } = await import('../components/subscriptions/lib/providers/pool-usage.js');
  for (const [status, enforcement, exhausted] of [['active', 'soft', false], ['active', 'none', false], ['active', 'hard', true], ['active', null, false], ['suspended', null, true]]) {
    const key = { status, spending_limit: enforcement && { enforcement, daily: { spent: 10, limit: 10 }, weekly: { spent: 0, limit: 20 } } };
    const usage = await og.fetchOpenGatewayUsage({ accessToken: 'fixture' }, async () => Response.json({ ...credits, key }));
    assert.equal(usage.windows.length, enforcement ? 2 : 0);
    const tracker = new PoolUsageTracker(() => async () => usage);
    const score = await tracker.quotaFor({ provider: 'opengateway', account: 'one', model: 'openai/gpt-5' });
    assert.equal(Boolean(score.exhausted), exhausted, `${status}/${enforcement}`);
    assert.equal(score.available, !exhausted);
  }
});

function services(provider) {
  const records = new Map();
  const credentials = {
    async resolve(ref) { assert.equal(ref, 'OG_FIXTURE'); return { value: provider.secret }; },
    async readRecord(id) { return records.get(id); },
    async modifyRecord(id, fn) { records.set(id, await fn(records.get(id))); },
    async deleteRecord(id) { records.delete(id); },
  };
  const settings = { describe: () => [{ ns: 'include:llm-pi-ai', value: { providers: { gateway: provider } } }] };
  return { records, get: name => ({ credentials, settings })[name] };
}

test('Models link re-resolves only the configured official origin, never persists or returns a raw key', async () => {
  const provider = { baseURL: 'https://apis.opengateway.ai/v1/', apiKeyEnv: 'OG_FIXTURE', secret: 'fixture-key' };
  const ctx = services(provider);
  const auth = og.openGatewayAccounts(ctx, async () => Response.json(credits));
  const stored = await auth.link();
  assert.ok(!JSON.stringify(stored).includes('fixture-key'));
  assert.equal(ctx.records.size, 0);
  assert.equal((await auth.resolve(stored)).accessToken, 'fixture-key');
  provider.secret = 'changed-key';
  assert.equal((await auth.resolve(stored)).accessToken, 'changed-key');
  provider.baseURL += 'wrong';
  await assert.rejects(auth.resolve(stored), /Models/);
  await assert.rejects(auth.link(), /Models/);
});

// settings.describe() re-reads and recomposes every profile layer (~0.5 s of blocked
// Host per call). Metadata lookups run on every agent step, so they must not use it.
test('model metadata reads the live Models entry without describing every setting', async () => {
  const base = services({ secret: 'fixture-key' });
  let providers = { gateway: { baseURL: og.OPENGATEWAY_API_BASE, apiKeyEnv: 'OG_FIXTURE', models: [{ id: 'm', reasoningEfforts: { low: 'low' } }] } };
  const live = { id: 'include:llm-pi-ai', fiber: { effectiveConfig: { providers: { get: () => providers } } } };
  let entries = [{ id: 'include:other', fiber: { effectiveConfig: {} } }, live];
  const loader = { *entries() { yield* entries; } };
  const settings = { describe: () => assert.fail('settings.describe blocks the Host') };
  const auth = og.openGatewayAccounts({ get: name => ({ loader, settings })[name] ?? base.get(name) }, async () => Response.json(credits));
  assert.deepEqual(auth.reasoningEfforts('gateway', 'm'), { low: 'low' });
  const stored = await auth.link();
  assert.equal((await auth.resolve(stored)).accessToken, 'fixture-key');
  // No cache: an edit in Models applies to the very next lookup.
  providers = { gateway: { ...providers.gateway, models: [{ id: 'm', reasoningEfforts: false }] } };
  assert.equal(auth.reasoningEfforts('gateway', 'm'), false);
  live.fiber = undefined;
  assert.equal(auth.reasoningEfforts('gateway', 'm'), undefined, 'a stopped Models entry has no live profile');
  entries = [];
  assert.equal(auth.reasoningEfforts('gateway', 'm'), undefined);
});

test('manual login validates before saving in DSH, deduplicates by key and deletes only owned records', async () => {
  const ctx = services({});
  const auth = og.openGatewayAccounts(ctx, async (_, init) => init.headers.Authorization === 'Bearer fixture-key' ? Response.json(credits) : new Response(null, { status: 401 }));
  await assert.rejects(auth.manual('invalid', 'wrong'), /401/);
  assert.equal(ctx.records.size, 0);
  const stored = await auth.manual(' fixture-key ', 'alias');
  const again = await auth.manual('fixture-key', 'new label');
  assert.equal(stored.accessToken, again.accessToken);
  assert.ok(!JSON.stringify(stored).includes('fixture-key'));
  assert.equal((await auth.resolve(stored)).accessToken, 'fixture-key');
  assert.equal(ctx.records.size, 1);
  await auth.remove('unrelated');
  assert.equal(ctx.records.size, 1);
  await auth.remove(stored.accessToken);
  assert.equal(ctx.records.size, 0);
  await assert.rejects(auth.resolve(stored), /OpenGateway/);
});
