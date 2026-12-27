/**
 * Host glue integration contract for `commandcode` / `opencode`.
 *
 * Owned by the host agent: covers auth/store identity, provider-settings
 * rotation opt-in, isolated LLM routes (`spig-*`), OpenCode Go/Zen lane
 * isolation before the pool, and internal-name pool lookups. Uses standalone
 * modules plus string parity on the `lib/index.js` bundle (which the host
 * executes) so a parallel-only fix cannot ship silently.
 *
 * Offline only: tmp dirs, mocked adapters/tokens, no profile, no quota.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PROVIDER_IDS,
  accountKeyOf,
  llmRouteFor,
  internalProviderForRoute,
  splitLaneModelId,
} from '../components/subscriptions/lib/auth/store.js';
import {
  PROVIDER_TOOLS,
  validatePreferences,
  ProviderSettingsStore,
} from '../components/subscriptions/lib/provider-settings.js';
import { poolKey, buildAccountPools } from '../components/subscriptions/lib/providers/pool-family.js';
import { PoolAdapter } from '../components/subscriptions/lib/providers/pool.js';

const bundle = readFileSync(new URL('../components/subscriptions/lib/index.js', import.meta.url), 'utf8');

test('internal provider ids are preserved and LLM routes are isolated with spig- prefix', () => {
  for (const id of ['codex', 'claude', 'grok', 'copilot', 'antigravity', 'muse']) {
    assert.equal(llmRouteFor(id), id, `established provider keeps route === provider (${id})`);
    assert.equal(internalProviderForRoute(id), id);
  }
  assert.equal(llmRouteFor('commandcode'), 'spig-commandcode');
  assert.equal(llmRouteFor('opencode'), 'spig-opencode');
  assert.equal(internalProviderForRoute('spig-commandcode'), 'commandcode');
  assert.equal(internalProviderForRoute('spig-opencode'), 'opencode');
  // No collision with a bare route or a standalone opencode plugin.
  assert.notEqual(llmRouteFor('opencode'), 'opencode');
  assert.notEqual(llmRouteFor('commandcode'), 'commandcode');
  assert.ok(PROVIDER_IDS.includes('commandcode'), 'store carries internal commandcode id');
  assert.ok(PROVIDER_IDS.includes('opencode'), 'store carries internal opencode id');
  assert.ok(PROVIDER_IDS.includes('muse'), 'store carries muse (bundle parity)');
  // Bundle mirrors the mapping (host executes the bundle, not the parallel).
  assert.match(bundle, /commandcode: "spig-commandcode"/u);
  assert.match(bundle, /opencode: "spig-opencode"/u);
  assert.match(bundle, /function internalProviderForRoute\(route\)/u);
  assert.match(bundle, /function llmRouteFor\(provider\)/u);
});

test('account identity for new providers hashes the credential, never the label', () => {
  const keyA = { accessToken: 'key-aaa', refreshToken: 'commandcode-api-key', expiresAt: Number.MAX_SAFE_INTEGER, authMode: 'api_key', account: 'Shared Label' };
  const keyB = { accessToken: 'key-bbb', refreshToken: 'commandcode-api-key', expiresAt: Number.MAX_SAFE_INTEGER, authMode: 'api_key', account: 'Shared Label' };
  const ka = accountKeyOf('commandcode', keyA);
  const kb = accountKeyOf('commandcode', keyB);
  // Distinct keys with the same user label must never share an entry ...
  assert.match(ka, /^cc-[0-9a-f]{16}$/u);
  assert.match(kb, /^cc-[0-9a-f]{16}$/u);
  assert.notEqual(ka, kb, 'label collision must not merge distinct credentials');
  // ... and the constant api-key sentinel must not collapse every key into one.
  // Relogin with the same key under another label lands on the same entry.
  assert.equal(accountKeyOf('commandcode', { ...keyA, account: 'Renamed' }), ka, 'relogin dedup');
  const ocGo = { accessToken: 'oc-key', refreshToken: 'oc-key', expiresAt: Number.MAX_SAFE_INTEGER, authMode: 'api_key', account: 'Desk', mode: 'go' };
  const ocZen = { ...ocGo, mode: 'zen' };
  const goKey = accountKeyOf('opencode', ocGo);
  const zenKey = accountKeyOf('opencode', ocZen);
  assert.match(goKey, /^oc-[0-9a-f]{16}$/u);
  assert.notEqual(goKey, zenKey, 'same Console key saved for Go and Zen stays two accounts');
  assert.equal(accountKeyOf('opencode', { ...ocGo, account: 'Other Label' }), goKey, 'relogin dedup within a lane');
  // Legacy sessions without a mode fail open to both lanes, identically.
  assert.equal(
    accountKeyOf('opencode', { accessToken: 'oc-key', refreshToken: 'oc-key', expiresAt: 1 }),
    accountKeyOf('opencode', { accessToken: 'oc-key', refreshToken: 'oc-key', expiresAt: 1, lanes: ['go', 'zen'] }),
  );
});

test('api-key sessions omit expiresAt in status (sentinels have no date)', () => {
  const occurrences = Array.from(bundle.matchAll(/\.\.\.session\.authMode === "api_key" \? \{\} : \{ expiresAt: session\.expiresAt \}/gu));
  assert.equal(occurrences.length, 2, 'status + statusAccounts both omit expiresAt for api_key sessions');
  assert.doesNotMatch(bundle, /expiresAt[^;]{0,200}toISOString/u, 'expiry is passed through as a number, never formatted');
  assert.doesNotMatch(bundle, /toISOString\(\)[^;]{0,200}expiresAt/u);
});

test('bundle registers both isolated routes with rotation-gated pools', () => {
  assert.match(bundle, /case "commandcode": \{/u);
  assert.match(bundle, /case "opencode": \{/u);
  assert.match(bundle, /handles\.set\(llmRouteFor\("commandcode"\), registerRouted\("commandcode", adapter\)\)/u);
  assert.match(bundle, /handles\.set\(llmRouteFor\("opencode"\), registerRouted\("opencode", adapter\)\)/u);
  assert.match(bundle, /usageFetchers\.commandcode = async \(account, signal\) => fetchCommandCodeUsage\(/u);
  assert.match(bundle, /usageFetchers\.opencode = async \(account, signal\) => fetchOpenCodeUsage\(/u);
  assert.match(bundle, /pool: \(\) => preferences\.rotationAllowedFor\("commandcode"\) \? poolAdapter : void 0/u);
  assert.match(bundle, /pool: \(\) => preferences\.rotationAllowedFor\("opencode"\) \? poolAdapter : void 0/u);
  // Translator deps only reference bundle-defined symbols (lead's ReferenceError guard).
  assert.match(bundle, /toAnthropicMessages: \(messages\) => assembleAnthropicMessages\(messages\)\.messages/u);
  assert.doesNotMatch(bundle, /[^.]toAnthropicMessages\(resolved\)/u, 'no direct bundle reference to the tree-shaken symbol');
});

test('rotationAllowed extends to new providers as boolean opt-in, Codex message preserved', () => {
  // Codex-only callers keep matching /only for Codex/ (substring of the extended message).
  assert.throws(() => validatePreferences('claude', { rotationAllowed: true }), /only for Codex/u);
  assert.throws(() => validatePreferences('codex', { rotationAllowed: 'yes' }), /must be a boolean/u);
  for (const provider of ['codex', 'commandcode', 'opencode', 'opengateway']) {
    assert.deepEqual(validatePreferences(provider, { rotationAllowed: true }), { rotationAllowed: true });
    assert.deepEqual(validatePreferences(provider, { rotationAllowed: false }), { rotationAllowed: false });
    assert.throws(() => validatePreferences(provider, { rotationAllowed: 1 }), /must be a boolean/u);
  }
  assert.ok(PROVIDER_TOOLS.commandcode !== undefined && PROVIDER_TOOLS.opencode !== undefined);
  assert.deepEqual([...PROVIDER_TOOLS.commandcode], []);
  assert.deepEqual([...PROVIDER_TOOLS.opencode], []);
  assert.match(bundle, /commandcode: \[\]/u);
  assert.match(bundle, /opencode: \[\]/u);
  assert.match(bundle, /rotationAllowed is currently supported only for Codex, CommandCode, OpenCode, OpenGateway, Google AI Studio and Liquid AI/u);
});

test('rotation defaults off, persists per provider, and Codex delegates without behavior change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-rotation-'));
  try {
    const path = join(dir, 'provider-settings.json');
    const store = new ProviderSettingsStore(path);
    assert.equal(store.codexRotationAllowed(), false);
    assert.equal(store.rotationAllowedFor('commandcode'), false);
    assert.equal(store.rotationAllowedFor('opencode'), false);
    assert.equal(store.accountRotationAllowed('opencode'), false);
    await store.set('commandcode', { rotationAllowed: true });
    assert.equal(store.rotationAllowedFor('commandcode'), true);
    assert.equal(store.accountRotationAllowed('commandcode'), true);
    assert.equal(new ProviderSettingsStore(path).rotationAllowedFor('commandcode'), true, 'persists across reload');
    // Codex path stays verbatim and delegates.
    await store.set('codex', { rotationAllowed: true });
    assert.equal(store.codexRotationAllowed(), true);
    assert.equal(store.rotationAllowedFor('codex'), true);
    await store.set('codex', { rotationAllowed: false });
    assert.equal(store.rotationAllowedFor('codex'), false);
    await store.set('opencode', { rotationAllowed: false });
    assert.equal(new ProviderSettingsStore(path).rotationAllowedFor('opencode'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Bundle keeps the Codex lines verbatim (see provider-settings-contract) and adds the generic helper.
  assert.match(bundle, /codexRotationAllowed\(\) \{\s*return this\.current\.providers\.codex\?\.rotationAllowed === true;/u);
  assert.match(bundle, /rotationAllowedFor\(provider\)/u);
  assert.match(bundle, /accountRotationAllowed\(provider\)/u);
});

test('opencode Go vs Zen lanes are distinct pool keys even when upstream ids coincide', () => {
  assert.deepEqual(splitLaneModelId('go/gpt-5'), { lane: 'go', model: 'gpt-5' });
  assert.deepEqual(splitLaneModelId('zen/gpt-5'), { lane: 'zen', model: 'gpt-5' });
  assert.equal(splitLaneModelId('gpt-5'), undefined);
  assert.equal(splitLaneModelId('other/gpt-5'), undefined);
  assert.notEqual(poolKey('opencode', 'go/gpt-5'), poolKey('opencode', 'zen/gpt-5'));
  const pools = buildAccountPools({
    opencode: {
      catalogs: [
        { account: 'a1', models: [{ id: 'go/gpt-5', name: 'Go GPT-5' }, { id: 'zen/gpt-5', name: 'Zen GPT-5' }] },
        { account: 'a2', models: [{ id: 'go/gpt-5', name: 'Go GPT-5' }] },
      ],
    },
  });
  const go = pools.get(poolKey('opencode', 'go/gpt-5'));
  const zen = pools.get(poolKey('opencode', 'zen/gpt-5'));
  assert.ok(go && zen, 'both lanes survive as separate pools');
  assert.deepEqual(go.members.map((m) => m.account).sort(), ['a1', 'a2']);
  assert.deepEqual(zen.members.map((m) => m.account), ['a1']);
  assert.ok(!go.members.some((m) => m.model === 'zen/gpt-5'), 'go pool never carries zen members');
  assert.ok(!zen.members.some((m) => m.model === 'go/gpt-5'), 'zen pool never carries go members');
  assert.match(bundle, /function splitLaneModelId\(id\)/u);
});

test('rotation follows the saved cycle at the exact threshold, not urgency, including after a cooldown', async () => {
  const { PoolUsageTracker } = await import('../components/subscriptions/lib/providers/pool-usage.js');
  const used = { a: 10, b: 41, c: 79.9, d: 40 };
  const members = Object.keys(used).map(account => ({ provider: 'codex', account, model: 'm' }));
  const usage = new PoolUsageTracker((_, key) => async () => {
    if (used[key] === null) throw new Error('usage service temporarily unavailable');
    return { windows: [
      { usedPercent: 0 }, { usedPercent: used[key] }, { usedPercent: 98, scope: 'other' }, { usedPercent: 100, enforcement: 'soft' },
    ] };
  });
  const cooling = new Set();
  const policy = { accountOrder: ['d', 'a', 'c', 'b'], rotationAtPercent: 80, rotationNextMaxPercent: 40 };
  const pool = new PoolAdapter({ adapters: { codex: {} }, health: { isMemberAvailable: (_, key) => !cooling.has(key) },
    strategy: 'quota_aware', switchMargin: 2, usage, rotationFor: () => policy, onWarn() {} });
  const select = async () => (await pool.select('m', members, 's')).map(m => m.account);
  assert.deepEqual(await select(), ['d', 'a'], 'start at first saved account; filter failover candidates');
  pool.remember('m', 's', members[2]);
  assert.deepEqual(await select(), ['c', 'd', 'a'], 'remain on c until 80%, even though c exceeds the entry cap');
  used.c = 80;
  usage.expire('codex', 'c');
  assert.deepEqual(await select(), ['d', 'a'], 'skip b > 40%, wrap to d = 40% rather than lowest usage');
  cooling.add('c');
  assert.deepEqual(await select(), ['d', 'a']);
  cooling.clear();
  used.b = null;
  usage.expire('codex', 'b');
  assert.deepEqual(await select(), ['d', 'a'], 'an endpoint outage must not make a known over-cap account eligible');
  policy.rotationNextMaxPercent = 0;
  assert.deepEqual(await select(), ['c'], 'keep serving when no replacement qualifies');
  used.c = 100;
  usage.expire('codex', 'c');
  await assert.rejects(select, /rotation/i, 'never exceed the entry cap to replace an exhausted account');
  const creditUsage = new PoolUsageTracker((_, key) => async () => {
    if (used[key] === null) throw new Error('usage service temporarily unavailable');
    return { windows: [{ usedPercent: used[key] }], credits: { hasCredits: true, balance: '10' } };
  });
  used.b = 100;
  await creditUsage.quotaFor(members[1]);
  used.b = null;
  creditUsage.expire('codex', 'b');
  assert.equal((await creditUsage.quotaFor(members[1])).usedPercent, 100, 'credit-funded account retains known 100% during outage');
});

test('confirmed rotation moves the old account behind skipped and model-ineligible accounts', async () => {
  const { rotationQueue } = await import('../components/subscriptions/lib/providers/pool-family.js');
  const accounts = ['a', 'b', 'c', 'd', 'new'].map(key => ({ key }));
  const order = ['gone', 'b', 'd', 'a', 'c'];
  assert.deepEqual(rotationQueue(accounts, order, 'b', 'a'), ['a', 'd', 'c', 'new', 'b']);
  assert.deepEqual(rotationQueue(accounts, order, 'c', 'a'), ['a', 'b', 'd', 'new', 'c']);
  assert.equal(rotationQueue(accounts, order, 'b', 'gone'), undefined, 'logout during dispatch');
  assert.equal(rotationQueue(accounts, order, 'b', 'b'), undefined, 'no replacement, no write');
  assert.deepEqual(rotationQueue(accounts, undefined, 'a', 'c'), ['c', 'b', 'd', 'new', 'a']);
});

test('only a confirmed response moves the queue, never an aborted replacement or a quota probe', async () => {
  const members = ['a', 'b', 'c'].map(account => ({ provider: 'codex', account, model: 'm' }));
  const changes = [];
  let aborted = true;
  const pool = new PoolAdapter({
    adapters: { codex: { async *streamAccount(_, account) {
      assert.equal(account, 'c');
      yield { type: 'usage' };
      if (aborted) yield { type: 'finish', reason: { kind: 'aborted' } };
      else yield { type: 'text-delta', text: 'ok' };
    } } },
    health: { isMemberAvailable: () => true },
    usage: { quotaFor: async m => ({ available: true, usedPercent: { a: 80, b: 70, c: 10 }[m.account] }) },
    rotationFor: () => ({ accountOrder: ['a', 'b', 'c'], rotationAtPercent: 80, rotationNextMaxPercent: 40 }),
    onServing: async (...args) => { changes.push(args); throw new Error('offline write failure'); },
    onWarn() {},
  });
  const run = () => Array.fromAsync(pool.streamMembers({ model: 'm', sessionId: 's', messages: [] }, members));
  pool.remember('m', 's', members[0]);
  await pool.select('m', members, 's');
  await run();
  assert.deepEqual(changes, []);
  assert.equal(pool.servingAccount('codex', 's', 'm'), 'a');
  aborted = false;
  assert.equal((await run()).at(-1).text, 'ok', 'a failed queue write must not interrupt delivered output');
  assert.deepEqual(changes, [['codex', 'a', 'c']]);
});

test('image account failover follows the saved order without changing direct login', async () => {
  const { ImageAccountPool } = await import('../components/subscriptions/lib/providers/image-pool.js');
  const tokens = { list: async () => [{ key: 'a' }, { key: 'b' }, { key: 'c' }], session: async key => key };
  for (const enabled of [true, false]) {
    const pool = new ImageAccountPool({ isEnabled: () => enabled, accountOrder: () => ['c', 'b', 'a'] });
    const tried = [];
    await pool.request({ provider: 'codex', tokens, signal: new AbortController().signal, send: async key => {
      tried.push(key);
      return key === 'c' ? new Response(null, { status: 429 }) : new Response(null, { status: 200 });
    } });
    assert.deepEqual(tried, enabled ? ['c', 'b'] : ['a']);
  }
});

test('pool lookups use the internal provider name, never the spig- route', async () => {  const adapters = {
    opencode: {
      async resolveOwnModel(provider, model, account) {
        assert.equal(provider, 'opencode', 'member resolution uses the internal name');
        return { provider, id: model, name: model };
      },
    },
  };
  const pool = new PoolAdapter({
    adapters,
    health: { markUnavailable() {} },
    usage: { expire() {} },
    defaultAccount: async () => 'a1',
    resolveAccount: async (_provider, account) => account,
    families: async () => buildAccountPools({
      opencode: { catalogs: [{ account: 'a1', models: [{ id: 'go/gpt-5', name: 'Go' }] }] },
    }),
    tiers: {},
    onWarn() {},
  });
  assert.equal(await pool.owns('opencode', 'go/gpt-5'), true);
  assert.equal(await pool.owns('spig-opencode', 'go/gpt-5'), false, 'spig- route must not own a pool key');
  const prepared = await pool.prepareCall('opencode', 'go/gpt-5');
  assert.equal(prepared.model.id, 'go/gpt-5');
  assert.equal(prepared.model.provider, 'opencode');
  await assert.rejects(() => pool.prepareCall('spig-opencode', 'go/gpt-5'), /unknown pool model/u);
});

test('Subscriptions: documented route names match the actual host bundle and standalone table', () => {
  const text = readFileSync(new URL('../MAPA-TOOLKIT.md', import.meta.url), 'utf8');
  const row = text.split('\n').find(line => line.startsWith('| `components/subscriptions/lib/auth/rpc.js`'));
  const names = part => [...part.matchAll(/`(\w+)`/g)].map(m => m[1]);
  const standalone = readFileSync(new URL('../components/subscriptions/lib/auth/rpc.js', import.meta.url), 'utf8');
  const base = [...standalone.match(/SUBSCRIPTIONS_AUTH_ENDPOINTS = \[([^\]]+)\]/)[1].matchAll(/['"](\w+)['"]/g)].map(m => m[1]);
  assert.deepEqual(names(row.split('Base: ')[1].split(' O Host')[0]), base);
  const actual = [...loadBundleDispatch().endpoints].sort();
  assert.deepEqual([...base, ...names(row.split('que acrescenta ')[1])].sort(), actual);
  assert.equal(new Set(actual).size, actual.length);
  assert.ok(text.includes(`| Subscriptions | ${actual.length} endpoints `));
  assert.ok(text.includes('`subscriptions-auth.*` (' + actual.length + ' no Host)'));
});

test('OpenGateway isolates the Models route, account identities and rotation preferences', () => {
  assert.ok(PROVIDER_IDS.includes('opengateway'));
  assert.equal(llmRouteFor('opengateway'), 'spig-opengateway');
  assert.equal(internalProviderForRoute('spig-opengateway'), 'opengateway');
  assert.deepEqual(PROVIDER_TOOLS.opengateway, []);
  const identity = (id, account) => accountKeyOf('opengateway', { accessToken: id, account });
  assert.equal(identity('og-abc', 'a'), identity('og-abc', 'b'));
  assert.notEqual(identity('og-abc', 'a'), identity('og-def', 'a'));
  assert.deepEqual(validatePreferences('opengateway', { rotationAllowed: true }), { rotationAllowed: true });
});

function loadBundleDispatch() {
  const marker = '//#region src/auth/rpc.ts';
  const start = bundle.indexOf(marker);
  assert.notEqual(start, -1, 'bundle region src/auth/rpc.ts must exist');
  const end = bundle.indexOf('//#endregion', start);
  const source = bundle.slice(start + marker.length, end);
  const factory = new Function('PROVIDER_IDS', 'agyTransport', 'setAgyTransport', 'agyPromptGuard', 'agyToolBridge', 'setAgyToolBridge', 'agyFastMode', 'setAgyFastMode',
    `${source}\nreturn { dispatch, failure, endpoints: SUBSCRIPTIONS_AUTH_ENDPOINTS };`);
  return factory(
    ['codex', 'claude', 'grok', 'copilot', 'antigravity', 'muse', 'commandcode', 'opencode', 'opengateway'],
    () => 'compaction', () => {}, () => true, () => true, () => {}, () => false, () => {},
  );
}

test('servingAccount returns only the current session/model affinity, without loading quotas', async () => {
  const { dispatch, endpoints } = loadBundleDispatch();
  assert.ok(endpoints.includes('servingAccount'));
  const settings = { servingAccount: (provider, session, model) => provider === 'codex' && session === 's1' && model === 'm' ? 'secondary' : undefined };
  const lookup = sessionId => dispatch({}, undefined, undefined, undefined, 'servingAccount', { provider: 'codex', sessionId, model: 'm' }, undefined, settings);
  assert.deepEqual(await lookup('s1'), { ok: true, value: { account: 'secondary' } });
  assert.deepEqual(await lookup('s2'), { ok: true, value: { account: null } });
});

test('rotation RPC only patches a complete permutation of that provider’s current accounts', async () => {
  const { dispatch, failure } = loadBundleDispatch();
  const controller = { async statusAccounts() { return { accounts: [{ key: 'a' }, { key: 'b' }] }; } };
  const writes = [];
  const invoke = accountOrder => dispatch(controller, null, null, null, 'setRotationPreferences',
    { provider: 'claude', accountOrder, rotationAllowed: true, tools: {} }, undefined,
    { patch: (provider, patch) => writes.push([provider, patch]) }).catch(failure);
  for (const order of [null, ['a'], ['a', 'a'], ['a', 'foreign']]) assert.equal((await invoke(order)).ok, false);
  assert.equal((await invoke(['b', 'a'])).ok, true);
  assert.deepEqual(writes, [['claude', { accountOrder: ['b', 'a'] }]]);
});

test('setAccountRotation validates provider and merges into the stored document', async () => {
  const { dispatch, failure, endpoints } = loadBundleDispatch();
  assert.ok(endpoints.includes('setAccountRotation'), 'exact rotation RPC route must be registered');
  assert.ok(endpoints.includes('loginApiKey'), 'api-key RPC route must be registered');
  const invoke = (providerSettings, controller, endpoint, payload) =>
    dispatch(controller, undefined, undefined, undefined, endpoint, payload, undefined, providerSettings).catch(failure);
  const patched = [];
  const providerSettings = {
    async patch(provider, partial) {
      patched.push([provider, partial]);
    },
  };
  const controller = {};
  for (const payload of [undefined, {}, { provider: 'codex', value: true }, { provider: 'muse', value: true }, { provider: 'opencode' }, { provider: 'opencode', value: 'yes' }]) {
    const res = await invoke(providerSettings, controller, 'setAccountRotation', payload);
    assert.equal(res.ok, false, `must reject ${JSON.stringify(payload)}`);
    assert.equal(res.error.code, 'bad-request');
  }
  assert.deepEqual(await invoke(providerSettings, controller, 'setAccountRotation', { provider: 'commandcode', value: true }), {
    ok: true, value: { ok: true, provider: 'commandcode', rotationAllowed: true },
  });
  assert.deepEqual(await invoke(providerSettings, controller, 'setAccountRotation', { provider: 'opencode', value: false }), {
    ok: true, value: { ok: true, provider: 'opencode', rotationAllowed: false },
  });
  assert.deepEqual(patched, [
    ['commandcode', { rotationAllowed: true }],
    ['opencode', { rotationAllowed: false }],
  ]);
  // Unavailable settings surface like every other patch endpoint.
  const failing = await invoke(undefined, controller, 'setAccountRotation', { provider: 'opencode', value: true });
  assert.equal(failing.ok, false);
  assert.equal(failing.error.code, 'bad-request');
});

test('loginApiKey accepts mode per provider and rejects everything else', async () => {
  const { dispatch, failure } = loadBundleDispatch();
  const invoke = (controller, payload) =>
    dispatch(controller, undefined, undefined, undefined, 'loginApiKey', payload, undefined, undefined).catch(failure);
  const calls = [];
  const controller = {
    async loginApiKey(provider, apiKey, label, signal, mode) {
      calls.push({ provider, apiKey, label, mode });
    },
  };
  assert.deepEqual(await invoke(controller, { provider: 'opencode', apiKey: 'k', label: 'L', mode: 'go' }), { ok: true, value: { ok: true } });
  assert.deepEqual(calls.at(-1), { provider: 'opencode', apiKey: 'k', label: 'L', mode: 'go' });
  assert.deepEqual(await invoke(controller, { provider: 'commandcode', apiKey: 'k', mode: 'subscription' }), { ok: true, value: { ok: true } });
  assert.deepEqual(calls.at(-1), { provider: 'commandcode', apiKey: 'k', label: undefined, mode: 'subscription' });
  // Mode omitted: opencode fails closed, commandcode defaults to api-key.
  assert.equal((await invoke(controller, { provider: 'opencode', apiKey: 'k' })).ok, false);
  assert.deepEqual(await invoke(controller, { provider: 'commandcode', apiKey: 'k' }), { ok: true, value: { ok: true } });
  assert.equal(calls.at(-1).mode, undefined);
  for (const payload of [
    { provider: 'opencode', apiKey: 'k', mode: 'api-key' },
    { provider: 'opencode', apiKey: 'k', mode: 'pro' },
    { provider: 'commandcode', apiKey: 'k', mode: 'go' },
    { provider: 'muse', apiKey: 'k', mode: 'go' },
    { provider: 'codex', apiKey: 'k' },
  ]) {
    const res = await invoke(controller, payload);
    assert.equal(res.ok, false, `must reject ${JSON.stringify(payload)}`);
    assert.equal(res.error.code, 'bad-request');
  }
});

test('saved accountOrder without rotationAllowed orders failover without enforcing 95% rotation caps', async () => {
  const { rotationCandidates } = await import('../components/subscriptions/lib/providers/pool-family.js');
  const members = ['a', 'b'].map(account => ({ provider: 'claude', account, model: 'm' }));
  const quotas = new Map([
    [members[0], { available: false, usedPercent: 96 }],
    [members[1], { available: true, usedPercent: 10 }],
  ]);
  // Rotation OFF (enforceLimits: false): 96% account stays usable for failover after b.
  const offPolicy = { accountOrder: ['a', 'b'], rotationAtPercent: Infinity, rotationNextMaxPercent: Infinity, enforceLimits: false };
  assert.deepEqual(rotationCandidates(members, quotas, 'b', offPolicy).map(m => m.account), ['b', 'a']);
  assert.deepEqual(rotationCandidates(members, quotas, 'a', offPolicy).map(m => m.account), ['a', 'b']);
  // Control: rotation ON enforces the 95/95 caps and skips 96% account a.
  const onPolicy = { accountOrder: ['a', 'b'], rotationAtPercent: 95, rotationNextMaxPercent: 95, enforceLimits: true };
  assert.deepEqual(rotationCandidates(members, quotas, 'b', onPolicy).map(m => m.account), ['b']);
  // Bundle check: rotationFor gates limits behind rotationAllowed === true.
  const bundle = readFileSync(new URL('../components/subscriptions/lib/index.js', import.meta.url), 'utf8');
  assert.match(bundle, /const limitsEnabled = rotationAllowed === true;[\s\S]*?enforceLimits: limitsEnabled/u);
});

test('confirming the same serving account never overwrites a user-saved accountOrder', async () => {
  const { rotationQueue } = await import('../components/subscriptions/lib/providers/pool-family.js');
  const accounts = ['a', 'b', 'c'].map(key => ({ key }));
  assert.equal(rotationQueue(accounts, ['b', 'a', 'c'], 'a', 'a'), undefined, 'same account in middle of queue must be a no-op');
  assert.deepEqual(rotationQueue(accounts, ['b', 'a', 'c'], 'b', 'a'), ['a', 'c', 'b'], 'real replacement still advances queue');
  const members = ['a', 'b'].map(account => ({ provider: 'claude', account, model: 'm' }));
  const changes = [];
  const pool = new PoolAdapter({
    adapters: { claude: { async *streamAccount() { yield { type: 'text-delta', text: 'ok' }; } } },
    health: { isMemberAvailable: () => true },
    usage: { quotaFor: async () => ({ available: true, usedPercent: 10 }) },
    rotationFor: () => ({ accountOrder: ['b', 'a'], rotationAtPercent: Infinity, rotationNextMaxPercent: Infinity, enforceLimits: false }),
    onServing: async (...args) => { changes.push(args); },
    onWarn() {},
  });
  pool.remember('m', 's', members[0]);
  await Array.fromAsync(pool.streamMembers({ model: 'm', sessionId: 's', messages: [] }, members));
  assert.deepEqual(changes, [], 'sticky account a serving again must not rewrite saved order [b, a]');
});
