/**
 * A8/T7 (documento-mestre §6 Subscriptions + §7.3.3): failure isolation.
 *
 * - One provider failing to construct/register at mount must not abort the
 *   remaining providers or the auth RPC wiring (absence of `agy` / a broken
 *   adapter signals only that provider's unavailability).
 * - Without native `rootOf()`, subagent routing must forward the original
 *   delegation spec to the native service BEFORE any model validation
 *   (inference-adjacent) call, instead of breaking native delegation.
 *
 * Offline only: DSH_HOME redirected to a temp dir before importing the
 * bundle, fake llm/ctx, no login, no provider contact, no profile reads.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'spig-universal-provider-home-'));
process.env.DSH_HOME = home;
process.env.DSH_AGY_DEBUG = '0';

let bundlePromise;
const loadBundle = () => (bundlePromise ??= import('../components/subscriptions/lib/index.js'));

// ---------------------------------------------------------------------------
// Subscriptions apply() isolation
// ---------------------------------------------------------------------------

const SECRET = 'SYNTHETIC-SECRET-MARKER-9f3c';

function fakeCtx(failRoutes = new Set(), options = {}) {
  const failures = options.failures ?? new Map();
  const warnings = [];
  const registered = [];
  const routeCalls = [];
  const injections = [];
  const cleanups = [];
  const handlesByRoute = new Map();
  const provided = new Map();
  const ctx = {
    reflect: { provide: (name, value) => { provided.set(name, value); } },
    logger: {
      warn: (message) => warnings.push(String(message)),
      info() {},
      error() {},
      debug() {},
      trace() {},
    },
    effect(fn, label) {
      // The hourly catalog refresh would immediately probe adapters; keep it
      // inert so this test never contacts a provider. Every other effect
      // follows the Cordis contract (invoke now, cleanup on dispose).
      if (typeof label === 'string' && label.includes('hourly model catalog refresh')) return () => {};
      // Simulates a post-registration init step blowing up (partial mount).
      if (options.effectMarker && typeof label === 'string' && label.includes('overflow recovery')) {
        throw new Error(`effect blew up token=${SECRET}`);
      }
      options.effects?.push(label);
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    get(name) {
      return name === 'llm' ? ctx.llm : undefined;
    },
    inject(deps) {
      injections.push([...deps]);
    },
    on() {
      return () => {};
    },
    llm: {
      registerAdapter(routes) {
        routeCalls.push([...routes]);
        const [route] = routes;
        if (failures.has(route)) throw failures.get(route);
        if (failRoutes.has(route)) throw new Error(`forced register failure for ${route}`);
        registered.push(route);
        const handle = () => {
          handle.disposed = true;
          if (options.disposeRejectRoutes?.has(route)) return Promise.reject(new Error(`dispose rejected token=${SECRET}`));
          return undefined;
        };
        handle.replace = () => {};
        handle.disposed = false;
        handlesByRoute.set(route, handle);
        return handle;
      },
      listProviders: async () => [],
      listModels: async () => [],
    },
  };
  const dispose = async () => {
    for (const cleanup of [...cleanups].reverse()) {
      try {
        await cleanup();
      } catch {}
    }
  };
  return { ctx, provided, warnings, registered, routeCalls, injections, handlesByRoute, dispose };
}

async function applyWith(t, providers, failRoutes, options) {
  const { apply } = await loadBundle();
  const fake = fakeCtx(failRoutes, options);
  t.after(async () => {
    await fake.dispose();
    // The lifecycle journal appends in the background. Retry asynchronously so a
    // late write can finish: a synchronous removal would block it (Windows).
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  apply(fake.ctx, { providers });
  return fake;
}

test('one provider failing to register does not interrupt the others', async (t) => {
  const fake = await applyWith(t, ['codex', 'claude', 'grok'], new Set(['codex']));
  assert.deepEqual(fake.registered.sort(), ['claude', 'grok'], 'surviving providers still register');
  assert.ok(
    fake.warnings.some((w) => w.includes('codex') && w.includes('failed to initialize')),
    `failure is surfaced by provider id: ${JSON.stringify(fake.warnings)}`,
  );
  assert.ok(
    !fake.warnings.join('\n').includes('forced register failure'),
    'arbitrary error text must never reach the logger (may carry credentials)',
  );
  assert.ok(
    fake.injections.some((deps) => deps.includes('connection')),
    'auth RPC wiring still happens after a provider failure',
  );
});

for (const stage of ['registration', 'recovery', 'success']) test(`ACP lifecycle ownership after ${stage}`, async t => {
  const effects = [];
  const fake = await applyWith(t, ['antigravity', 'codex'], new Set(stage === 'registration' ? ['antigravity'] : []), {
    effects, effectMarker: stage === 'recovery',
  });
  assert.ok(fake.registered.includes('codex'));
  assert.equal(effects.filter(label => label?.includes('Antigravity ACP lifecycle')).length, stage === 'success' ? 1 : 0);
});

test('last Antigravity unmount clears reserves without resetting a surviving owner', async t => {
  const { agyBridgeFor, agyBridgeReserveBytes } = await import('../components/subscriptions/lib/antigravity-cli-local.js');
  const first = await applyWith(t, ['antigravity']);
  const second = await applyWith(t, ['antigravity']);
  const sessionId = 'synthetic-reserve';
  agyBridgeFor({ sessionId, tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }] }, { enabled: true });
  const bytes = agyBridgeReserveBytes(sessionId);
  assert.ok(bytes > 0);
  await first.dispose();
  assert.equal(agyBridgeReserveBytes(sessionId), bytes);
  await second.dispose();
  assert.equal(agyBridgeReserveBytes(sessionId), 0);
});

test('Antigravity failure is isolated in both directions', async (t) => {
  const fake = await applyWith(t, ['antigravity', 'codex'], new Set(['antigravity']));
  assert.deepEqual(fake.registered, ['codex'], 'a broken agy route does not take codex down (and vice versa)');
  assert.ok(fake.warnings.some((w) => w.includes('antigravity') && w.includes('failed to initialize')));
});

test('init failure log never carries arbitrary error text or code (synthetic secret marker), only the fixed code', async (t) => {
  const coded = new Error(`boom token=${SECRET} path=/home/user/.dsh/plugins/subscriptions/auth.json`);
  coded.code = 'CODEX_INIT_BOOM';
  const unsafeCoded = new Error(`kaboom ${SECRET}`);
  unsafeCoded.code = `not a code ${SECRET}`;
  const fake = await applyWith(t, ['codex', 'grok', 'claude'], new Set(), {
    failures: new Map([['codex', coded], ['grok', unsafeCoded]]),
  });
  const joined = fake.warnings.join('\n');
  assert.ok(!joined.includes(SECRET), 'synthetic secret marker must not reach the logger');
  assert.ok(!joined.includes('auth.json'), 'error message paths must not reach the logger');
  assert.ok(!joined.includes('kaboom'), 'arbitrary message text must not reach the logger');
  assert.ok(!joined.includes('CODEX_INIT_BOOM'), 'even enum-shaped error codes are never echoed (they could be secrets)');
  assert.ok(!joined.includes('not a code'), 'non-enum code values are dropped, not logged');
  assert.ok(
    fake.warnings.some((w) => w.includes('codex') && w.includes('failed to initialize') && w.includes('provider-init-failed')),
    'the fixed failure code is surfaced as the reason',
  );
  assert.deepEqual(fake.registered, ['claude']);
});

test('each of the eight providers can be the unavailable one without affecting the other seven', async (t) => {
  const routes = {
    codex: 'codex', claude: 'claude', grok: 'grok', copilot: 'copilot',
    antigravity: 'antigravity', muse: 'muse', commandcode: 'spig-commandcode', opencode: 'spig-opencode',
  };
  for (const [provider, route] of Object.entries(routes)) {
    const fake = await applyWith(t, Object.keys(routes), new Set([route]));
    assert.deepEqual(
      [...fake.registered].sort(),
      Object.values(routes).filter((r) => r !== route).sort(),
      `${provider} down, the other seven still register`,
    );
    const failures = fake.warnings.filter((w) => w.includes('failed to initialize'));
    assert.equal(failures.length, 1, `exactly one failure warning (${provider} down)`);
    assert.ok(failures[0].includes(`provider "${provider}"`) && failures[0].includes('provider-init-failed'));
    await fake.dispose();
  }
});

test('partial registration (throws after register) disposes the handle and swallows a rejected dispose', async (t) => {
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const fake = await applyWith(t, ['antigravity', 'codex'], new Set(), {
    effectMarker: true,
    disposeRejectRoutes: new Set(['antigravity']),
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fake.handlesByRoute.get('antigravity')?.disposed, true, 'partially registered handle is disposed on rollback');
  assert.ok(fake.registered.includes('codex'), 'later providers still mount after a partial failure');
  assert.deepEqual(rejections, [], 'rejected dispose must not surface as unhandledRejection');
  const joined = fake.warnings.join('\n');
  assert.ok(!joined.includes(SECRET), 'neither init nor dispose errors leak secrets to the logger');
  assert.ok(fake.warnings.some((w) => w.includes('antigravity') && w.includes('failed to initialize')));
});

test('every provider failing still completes mount without registering routes', async (t) => {
  const fake = await applyWith(t, ['grok'], new Set(['grok']));
  assert.deepEqual(fake.registered, []);
  assert.ok(fake.warnings.some((w) => w.includes('grok') && w.includes('failed to initialize')));
});

test('healthy providers register exactly as before (behavior preserved)', async (t) => {
  const fake = await applyWith(t, ['codex', 'claude'], new Set());
  assert.deepEqual(fake.registered.sort(), ['claude', 'codex']);
  assert.ok(!fake.warnings.some((w) => w.includes('failed to initialize')), 'no spurious warnings');
});

test('the decision service exists only with a decision provider and dies with Subscriptions', async (t) => {
  assert.equal((await applyWith(t, ['codex', 'claude'], new Set())).provided.size, 0);
  const fake = await applyWith(t, ['typesafe', 'aistudio', 'liquid'], new Set());
  const service = fake.provided.get('spigDecisionV1');
  assert.deepEqual([service.version, service.live, await service.first()], [1, true, undefined], 'no key in this home');
  await assert.rejects(service.decide({ state: 's', questions: { ok: { type: 'noul', instructions: '?' } } }), /no TypeSafe Jev, Google AI Studio, or Liquid AI account configured/);
  await fake.dispose();
  assert.equal(service.live, false);
});

// ---------------------------------------------------------------------------
// Init-failure diagnosis via status/statusAccounts (fixed code only)
// ---------------------------------------------------------------------------

const ALL_PROVIDERS = ['codex', 'claude', 'grok', 'copilot', 'antigravity', 'muse', 'commandcode', 'opencode'];

function loadBundleDispatch() {
  const bundle = readFileSync(new URL('../components/subscriptions/lib/index.js', import.meta.url), 'utf8');
  const marker = '//#region src/auth/rpc.ts';
  const start = bundle.indexOf(marker);
  assert.notEqual(start, -1, 'bundle region src/auth/rpc.ts must exist');
  const end = bundle.indexOf('//#endregion', start);
  const source = bundle.slice(start + marker.length, end);
  const factory = new Function('PROVIDER_IDS', 'agyTransport', 'setAgyTransport', 'agyPromptGuard', 'agyToolBridge', 'setAgyToolBridge',
    `${source}\nreturn { dispatch, failure };`);
  return factory(ALL_PROVIDERS, () => 'compaction', () => {}, () => true, () => true, () => {});
}

test('status and statusAccounts expose the fixed initFailure code only for failed providers', async () => {
  const { dispatch, failure } = loadBundleDispatch();
  const controller = {
    async status() { return { busy: false, accounts: [] }; },
    async statusAccounts() { return { busy: false, accounts: [] }; },
  };
  const invoke = (endpoint, initFailures) =>
    dispatch(controller, undefined, undefined, undefined, endpoint, {}, undefined, undefined, initFailures).catch(failure);
  const initFailures = new Map([['grok', 'provider-init-failed'], ['codex', 'provider-init-failed']]);
  for (const endpoint of ['status', 'statusAccounts']) {
    const res = await invoke(endpoint, initFailures);
    assert.equal(res.ok, true, `${endpoint} answers`);
    assert.deepEqual(res.value.providers.grok.initFailure, { code: 'provider-init-failed' }, `${endpoint} grok`);
    assert.deepEqual(res.value.providers.codex.initFailure, { code: 'provider-init-failed' }, `${endpoint} codex`);
    assert.ok(!('initFailure' in res.value.providers.claude), `${endpoint} healthy provider carries no initFailure`);
    assert.deepEqual(Object.keys(res.value.providers).sort(), [...ALL_PROVIDERS].sort());
  }
  const bare = await invoke('statusAccounts', undefined);
  assert.ok(!('initFailure' in bare.value.providers.grok), 'absent initFailures keeps the legacy payload shape');
  const standalone = readFileSync(new URL('../components/subscriptions/lib/auth/rpc.js', import.meta.url), 'utf8');
  assert.match(standalone, /initFailure/, 'standalone auth/rpc.js mirrors initFailure (no bundle drift)');
  assert.match(standalone, /provider-init-failed/, 'standalone rpc uses the same fixed code');
});

test('Subscriptions client surfaces initFailure in statusText and dotColor (standalone + bundle)', async () => {
  const extractFunction = (source, name) => {
    const start = source.indexOf(`function ${name}`);
    assert.notEqual(start, -1, `${name} must exist`);
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
    }
    throw new Error(`${name} not terminated`);
  };
  const sources = {
    standalone: readFileSync(new URL('../components/subscriptions/lib/client/SubscriptionsSection.js', import.meta.url), 'utf8'),
    bundle: readFileSync(new URL('../components/subscriptions/lib/client.js', import.meta.url), 'utf8'),
  };
  const t = (key) => key;
  const failed = { busy: false, accounts: [{ key: 'a' }], initFailure: { code: 'provider-init-failed' } };
  const healthy = { busy: false, accounts: [{ key: 'a' }] };
  for (const [label, source] of Object.entries(sources)) {
    const statusText = new Function(`${extractFunction(source, 'statusText')}\nreturn statusText;`)();
    const dotColor = new Function(`${extractFunction(source, 'dotColor')}\nreturn dotColor;`)();
    assert.equal(statusText(t, failed), 'providerInitFailed', `${label}: init failure is the status text`);
    assert.equal(statusText(t, healthy), 'loggedInCount', `${label}: healthy provider unaffected`);
    assert.equal(dotColor(failed), 'var(--dsw-alias-state-error-primary)', `${label}: init failure dot is error`);
    assert.match(dotColor(healthy), /success|dimmed/, `${label}: healthy dot unchanged`);
  }
  const { en } = await import('../components/subscriptions/lib/client/locales.js');
  assert.equal(typeof en.providerInitFailed, 'string');
  assert.match(en.providerInitFailed, /failed to initialize/);
  assert.match(sources.bundle, /providerInitFailed:/, 'bundle locales region carries the key');
});

// ---------------------------------------------------------------------------
// Subagent-selection bridge: no rootOf -> native passthrough before inference
// ---------------------------------------------------------------------------

const deep = { provider: 'subscription', model: 'exact-model', reasoningEffort: 'xhigh' };

async function installRuntime(t, nativeOverrides = {}) {
  const { installSubagentSelection } = await import('../src/components/subagent-selection/runtime.js');
  const dir = mkdtempSync(join(tmpdir(), 'spig-universal-provider-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const llmCalls = [];
  const parent = { id: 'root', session: { header: { id: 'root' } } };
  const providerObjects = new Map();
  const native = {
    getProvider: (name) => {
      if (!providerObjects.has(name)) providerObjects.set(name, { name, continuable: true });
      return providerObjects.get(name);
    },
    resolveMaxDepth: (value) => value ?? 1,
    async startActivation(spec) {
      calls.push(spec);
      return { messageId: 'native-message', childId: spec.childId };
    },
    ...nativeOverrides,
  };
  const llm = {
    listModels: async (provider) => {
      llmCalls.push(['listModels', provider]);
      return [{ id: deep.model }];
    },
    prepareCall: async (config, _signal, configure) => {
      llmCalls.push(['prepareCall', config.provider]);
      const { provider: _p, model: _m, ...controls } = config;
      if (configure) configure(controls, { reasoning: { efforts: [{ id: 'xhigh' }] } });
      return config;
    },
    resolveCallConfig: async (config) => {
      llmCalls.push(['resolveCallConfig', config.provider]);
      return config;
    },
  };
  const store = {
    get: () => deep,
    getFallback: () => null,
    getGlobal: () => null,
    getGlobalFallback: () => null,
  };
  const provided = {};
  const cleanups = [];
  const services = { subagents: native, llm };
  const ctx = {
    get: (name) => services[name],
    on() {},
    reflect: {
      provide(name, service) {
        provided[name] = service;
      },
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
  };
  t.after(() => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {}
    }
  });
  installSubagentSelection(ctx, { store, addressedPath: join(dir, 'addressed.json') });
  const spec = {
    provider: 'spawn',
    parent,
    signal: new AbortController().signal,
    prompt: [{ type: 'text', text: 'fixture only' }],
    name: 'child-name',
    label: 'native label',
    delivery: 'parent',
    maxDepth: 1,
    cwd: 'fixture-dir',
  };
  return { bridge: provided.spigSubagentSelection.bridge, calls, llmCalls, parent, spec };
}

test('without native rootOf, the original delegation is forwarded untouched before any inference', async (t) => {
  const { bridge, calls, llmCalls, spec } = await installRuntime(t);
  const result = await bridge.startActivation(spec);
  assert.equal(result.messageId, 'native-message');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], spec, 'native service receives the original spec object, unmodified');
  assert.deepEqual(llmCalls, [], 'no model validation/inference happens on the unrouted path');
});

test('a throwing rootOf also forwards the original delegation untouched', async (t) => {
  const { bridge, calls, llmCalls, spec } = await installRuntime(t, {
    rootOf: () => {
      throw new Error('rootOf unavailable in this runtime');
    },
  });
  await bridge.startActivation(spec);
  assert.equal(calls[0], spec);
  assert.deepEqual(llmCalls, []);
});

test('a rootOf returning no root also forwards the original delegation untouched', async (t) => {
  const { bridge, calls, llmCalls, spec } = await installRuntime(t, { rootOf: () => undefined });
  await bridge.startActivation(spec);
  assert.equal(calls[0], spec);
  assert.deepEqual(llmCalls, []);
});

test('control: with rootOf and a stored selection, routing still applies before native start', async (t) => {
  const { bridge, calls, llmCalls, spec, parent } = await installRuntime(t, {
    rootOf: (agent) => agent,
  });
  await bridge.startActivation(spec);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0], spec, 'routed path builds the native spec with the selection');
  assert.equal(calls[0].parent, parent);
  assert.deepEqual(calls[0].agentOptions, deep);
  assert.ok(llmCalls.some(([op]) => op === 'prepareCall'), 'routed path validates the route first');
});
