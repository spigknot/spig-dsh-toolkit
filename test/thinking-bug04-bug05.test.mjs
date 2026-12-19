/**
 * Regression suite for BUG-04 and BUG-05 (audit b75c583).
 *
 * BUG-04: the compaction policy priced the session's next step against the
 * LAST LOGGED request header, so after a model switch it used the previous
 * model's context window. The pre-step payload's `modelSelection` is the
 * route the upcoming request will actually take and must win.
 *
 * BUG-05: `spig-dsh-toolkit` declares `thinkingProvider` in its own Config
 * and resolves it through `resolveConfig`, but the value never reached the
 * core/compaction entries; they only read the legacy `thinking-effort`
 * settings section. The Toolkit config must win when present, with the
 * legacy section kept as fallback.
 *
 * `DSH_HOME` is pointed at a throwaway directory BEFORE importing the
 * bundles: the core entry computes its marker path from `DSH_HOME` at
 * module load and writes it on `apply`, and no test may touch the real
 * profile.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const auditHome = await mkdtemp(join(tmpdir(), 'spig-thinking-bug04-05-home-'));
process.env.DSH_HOME = auditHome;
test.after(async () => { await rm(auditHome, { recursive: true, force: true }); });

const { apply: applyCompaction } = await import('../components/thinking-provider/lib/entries/compaction.js');
const coreEntry = await import('../components/thinking-provider/lib/index.js');
const { thinkingProviderComponent } = await import('../src/components/thinking-provider.js');

/* ------------------------------------------------------------------ */
/* Compaction harness (pattern from thinking-compaction-active-turn)   */
/* ------------------------------------------------------------------ */

function compactionHarness({
  headerRoute = { provider: 'deepseek', model: 'A' },
  optionsRoute = { provider: 'deepseek', model: 'A' },
  windows = { A: 1000, B: 4000 },
  totalTokens = 600,
  legacyCompaction = { thresholdRatio: 0.5, retainRatio: 0.2, models: {} },
  toolkitConfig,
} = {}) {
  const events = [
    { seq: 0, type: 'system/message', data: {} },
    { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'old question' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } } },
    { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'current request' }] } },
  ];
  const bySeq = new Map(events.map((e) => [e.seq, e]));
  const seqs = events.map((e) => e.seq);
  const tokensBySeq = { 0: 50, 1: 200, 2: 200, 3: totalTokens - 450 };
  const compactCalls = [];
  const pricedRoutes = [];
  let preStepListener;
  const cleanups = [];
  const session = {
    surface: { nodes: seqs },
    eventAt(seq) { return bySeq.get(seq); },
    requestHeader() { return { config: { ...headerRoute } }; },
  };
  const agent = { session, options: { ...optionsRoute } };
  const ctx = {
    settings: {
      describe() {
        return [{ ns: 'thinking-effort', value: { compaction: structuredClone(legacyCompaction) } }];
      },
    },
    get(name) {
      if (name === 'tokenMeter') return {
        measure() {
          const nodes = seqs.map((seq) => ({ seq, tokens: tokensBySeq[seq] ?? 10 }));
          return { totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0), nodes };
        },
      };
      if (name === 'llm') return {
        async resolveModelInfo(provider, model) {
          pricedRoutes.push({ provider, model });
          return { context: { contextWindow: windows[model] } };
        },
      };
      if (name === 'compaction') return {
        async compactRegion(start, end, receivedAgent) {
          compactCalls.push({ start, end, agent: receivedAgent });
          return { shadowedSeqs: seqs.filter((s) => s >= start && s <= end), shadowedTokenCount: 100 };
        },
      };
      return undefined;
    },
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    on(event, fn) {
      if (event === 'agent/pre-step') preStepListener = fn;
      return () => {};
    },
  };
  applyCompaction(ctx, toolkitConfig);
  assert.equal(typeof preStepListener, 'function', 'pre-step listener must be registered');
  return {
    compactCalls,
    pricedRoutes,
    async runPreStep(modelSelection) {
      let nextCalled = false;
      const payload = { agent, signal: new AbortController().signal };
      if (modelSelection !== undefined) payload.modelSelection = modelSelection;
      await preStepListener(payload, () => { nextCalled = true; });
      assert.equal(nextCalled, true, 'pre-step must always forward to next()');
    },
    dispose() {
      while (cleanups.length) cleanups.pop()();
    },
  };
}

/* ------------------------------- BUG-04 ------------------------------ */

test('BUG-04: preselection of a larger-window model does not compact prematurely', async (t) => {
  const h = compactionHarness({
    headerRoute: { provider: 'deepseek', model: 'A' },
    windows: { A: 1000, B: 4000 },
    totalTokens: 600,
  });
  t.after(() => h.dispose());

  await h.runPreStep({ provider: 'deepseek', model: 'B' });

  assert.deepEqual(h.pricedRoutes, [{ provider: 'deepseek', model: 'B' }],
    'the upcoming request route (modelSelection) must be priced, not the last logged header');
  assert.equal(h.compactCalls.length, 0,
    '600 tokens are below 50% of B window (2000); pricing A (threshold 500) compacted on the old model');
});

test('BUG-04: preselection of a smaller-window model compacts at its own threshold', async (t) => {
  const h = compactionHarness({
    headerRoute: { provider: 'deepseek', model: 'B' },
    optionsRoute: { provider: 'deepseek', model: 'B' },
    windows: { A: 1000, B: 4000 },
    totalTokens: 600,
  });
  t.after(() => h.dispose());

  await h.runPreStep({ provider: 'deepseek', model: 'A' });

  assert.deepEqual(h.pricedRoutes, [{ provider: 'deepseek', model: 'A' }]);
  assert.equal(h.compactCalls.length, 1,
    '600 tokens are above 50% of A window (500); pricing the logged B header (2000) delayed compaction');
});

test('BUG-04 fallback: without modelSelection the logged request header still wins', async (t) => {
  const h = compactionHarness({
    headerRoute: { provider: 'deepseek', model: 'A' },
    optionsRoute: { provider: 'deepseek', model: 'B' },
    windows: { A: 1000, B: 4000 },
    totalTokens: 600,
  });
  t.after(() => h.dispose());

  await h.runPreStep(undefined);

  assert.deepEqual(h.pricedRoutes, [{ provider: 'deepseek', model: 'A' }],
    'no selection on the payload: logged header keeps precedence over agent.options (legacy behaviour)');
  assert.equal(h.compactCalls.length, 1);
});

/* ------------------------------- BUG-05 ------------------------------ */

test('BUG-05: Toolkit compaction policy overrides the legacy thinking-effort section', async (t) => {
  const h = compactionHarness({
    totalTokens: 600,
    legacyCompaction: { thresholdRatio: 0.9, retainRatio: 0.2, models: {} },
    toolkitConfig: { compaction: { thresholdRatio: 0.5 } },
  });
  t.after(() => h.dispose());

  await h.runPreStep(undefined);

  assert.equal(h.compactCalls.length, 1,
    'toolkit thresholdRatio 0.5 (threshold 500) must win over legacy 0.9 (900) at 600 tokens');
});

test('BUG-05: partial Toolkit compaction policy inherits the remaining legacy fields', async (t) => {
  const h = compactionHarness({
    totalTokens: 550,
    legacyCompaction: { thresholdRatio: 0.5, retainRatio: 0.2, models: {} },
    toolkitConfig: { compaction: { retainRatio: 0.1 } },
  });
  t.after(() => h.dispose());

  await h.runPreStep(undefined);

  assert.equal(h.compactCalls.length, 1,
    'threshold must come from legacy 0.5 (500), not the schema default 0.6 (600), at 550 tokens');
});

test('BUG-05 fallback: without Toolkit config the legacy section still drives the policy', async (t) => {
  const h = compactionHarness({
    totalTokens: 550,
    legacyCompaction: { thresholdRatio: 0.5, retainRatio: 0.2, models: {} },
    toolkitConfig: undefined,
  });
  t.after(() => h.dispose());

  await h.runPreStep(undefined);

  assert.equal(h.compactCalls.length, 1, 'standalone/legacy mounting keeps the legacy behaviour');
});

/* --------------------- Core auto-fill (BUG-05) ----------------------- */

function coreHarness({ legacyUser = {}, toolkitConfig } = {}) {
  const mutations = [];
  const cleanups = [];
  const model = { id: 'm1' };
  const sections = [
    {
      ns: 'llm-pi-ai',
      value: { providers: { route: { models: [structuredClone(model)] } } },
      user: { providers: { route: { models: [structuredClone(model)] } } },
    },
    { ns: 'dsh-thinking-effort', value: structuredClone(legacyUser), user: structuredClone(legacyUser) },
  ];
  const settings = {
    writable: true,
    describe() { return sections; },
    async update() {},
    async mutate(ns, ops) { mutations.push({ ns, ops: structuredClone(ops) }); },
  };
  const ctx = {
    settings,
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    timeout(fn) {
      fn();
      return () => {};
    },
    on() { return () => {}; },
  };
  coreEntry.apply(ctx, toolkitConfig);
  return {
    mutations,
    async settled() {
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    },
    dispose() {
      while (cleanups.length) cleanups.pop()();
    },
  };
}

test('BUG-05: Toolkit autoFillDefaults:false suppresses the default-levels fill', async (t) => {
  const h = coreHarness({ legacyUser: {}, toolkitConfig: { autoFillDefaults: false } });
  t.after(() => h.dispose());

  await h.settled();
  assert.equal(h.mutations.length, 0,
    'toolkit thinkingProvider.autoFillDefaults=false must be honoured even when the legacy section is silent');
});

test('BUG-05: Toolkit autoFillDefaults:true wins over legacy autoFillDefaults:false', async (t) => {
  const h = coreHarness({ legacyUser: { autoFillDefaults: false }, toolkitConfig: { autoFillDefaults: true } });
  t.after(() => h.dispose());

  await h.settled();
  assert.ok(h.mutations.length >= 1,
    'an explicit Toolkit true must re-enable the fill the legacy section disabled');
});

test('BUG-05 fallback: legacy autoFillDefaults:false still suppresses the fill without Toolkit config', async (t) => {
  const h = coreHarness({ legacyUser: { autoFillDefaults: false }, toolkitConfig: undefined });
  t.after(() => h.dispose());

  await h.settled();
  assert.equal(h.mutations.length, 0, 'legacy-only mounting keeps the legacy behaviour');
});

test('BUG-05 fallback: fill still runs when neither Toolkit nor legacy disables it', async (t) => {
  const h = coreHarness({ legacyUser: {}, toolkitConfig: undefined });
  t.after(() => h.dispose());

  await h.settled();
  assert.ok(h.mutations.length >= 1, 'default behaviour unchanged: missing levels are filled');
});

/* ------------- Descriptor threading (BUG-05 end-to-end) -------------- */

test('BUG-05: descriptor threads the resolved Toolkit config into core and compaction', async (t) => {
  const defs = [];
  const hostCtx = {
    plugin(def) { defs.push(def); return def; },
  };
  const toolkitThinking = {
    autoFillDefaults: false,
    compaction: { thresholdRatio: 0.5 },
  };
  thinkingProviderComponent.hostPlugin.apply(hostCtx, toolkitThinking);

  const byName = new Map(defs.map((d) => [d.name, d]));
  const coreDef = byName.get('spig-dsh-toolkit:thinking-provider:core');
  const compactionDef = byName.get('spig-dsh-toolkit:thinking-provider:compaction');
  assert.ok(coreDef, 'core sub-plugin registered');
  assert.ok(compactionDef, 'compaction sub-plugin registered');

  // Compaction through the descriptor: legacy says 0.9, Toolkit says 0.5.
  const hd = descriptorCompactionCtx({
    totalTokens: 600,
    legacyCompaction: { thresholdRatio: 0.9, retainRatio: 0.2, models: {} },
  });
  t.after(() => hd.dispose());
  compactionDef.apply(hd.ctx);
  await hd.runPreStep();
  assert.equal(hd.compactCalls.length, 1,
    'descriptor must forward resolveConfig() output to the compaction entry');

  // Core through the descriptor: Toolkit autoFillDefaults:false, legacy silent.
  const core = descriptorCoreCtx();
  t.after(() => core.dispose());
  coreDef.apply(core.ctx);
  await core.settled();
  assert.equal(core.mutations.length, 0,
    'descriptor must forward resolveConfig() output to the core entry');
});

test('OpenCode session header activates from Toolkit thinkingProvider.opencodeSession config', async (t) => {
  const defs = [];
  const hostCtx = { plugin(def) { defs.push(def); return def; } };
  const toolkitThinking = {
    opencodeSession: {
      providers: { 'spig-opencode': { models: { 'go/m1': true } } },
    },
  };
  thinkingProviderComponent.hostPlugin.apply(hostCtx, toolkitThinking);
  const opencodeDef = defs.find((d) => d.name === 'spig-dsh-toolkit:thinking-provider:opencode');
  assert.ok(opencodeDef, 'opencode sub-plugin registered');

  const cleanups = [];
  let streamListener;
  const captured = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    captured.push(new Headers(init?.headers).get('x-opencode-session'));
    return new Response('{}');
  };
  t.after(() => {
    while (cleanups.length) cleanups.pop()();
    globalThis.fetch = origFetch;
  });

  const ctx = {
    settings: {
      describe() {
        return [{ ns: 'spig-dsh-toolkit', value: { thinkingProvider: toolkitThinking } }];
      },
    },
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    on(event, fn) {
      if (event === 'llm/stream') streamListener = fn;
      return () => {};
    },
  };
  opencodeDef.apply(ctx);
  assert.equal(typeof streamListener, 'function');

  // Enabled model receives x-opencode-session header.
  const enabledStream = streamListener(
    { provider: 'spig-opencode', model: 'go/m1', sessionId: 'session-abc' },
    () => (async function* () { await globalThis.fetch('https://example.invalid'); yield { type: 'text-delta', text: 'ok' }; })(),
  );
  await Array.fromAsync(enabledStream);
  assert.match(captured[0] ?? '', /^ses_/u, 'x-opencode-session header must be injected from Toolkit config');

  // Control: non-enabled model receives no header.
  const controlStream = streamListener(
    { provider: 'spig-opencode', model: 'go/other', sessionId: 'session-abc' },
    () => (async function* () { await globalThis.fetch('https://example.invalid'); yield { type: 'text-delta', text: 'ok' }; })(),
  );
  await Array.fromAsync(controlStream);
  assert.equal(captured[1], null, 'unconfigured model must not receive x-opencode-session');
});

function descriptorCompactionCtx({ totalTokens = 600, legacyCompaction } = {}) {
  const events = [
    { seq: 0, type: 'system/message', data: {} },
    { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'old question' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } } },
    { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'current request' }] } },
  ];
  const bySeq = new Map(events.map((e) => [e.seq, e]));
  const seqs = events.map((e) => e.seq);
  const tokensBySeq = { 0: 50, 1: 200, 2: 200, 3: totalTokens - 450 };
  const compactCalls = [];
  const cleanups = [];
  let listener;
  const agent = {
    session: {
      surface: { nodes: seqs },
      eventAt(seq) { return bySeq.get(seq); },
      requestHeader() { return { config: { provider: 'deepseek', model: 'A' } }; },
    },
    options: { provider: 'deepseek', model: 'A' },
  };
  const ctx = {
    settings: {
      describe() { return [{ ns: 'thinking-effort', value: { compaction: structuredClone(legacyCompaction) } }]; },
    },
    get(name) {
      if (name === 'tokenMeter') return {
        measure() {
          const nodes = seqs.map((seq) => ({ seq, tokens: tokensBySeq[seq] ?? 10 }));
          return { totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0), nodes };
        },
      };
      if (name === 'llm') return { async resolveModelInfo() { return { context: { contextWindow: 1000 } }; } };
      if (name === 'compaction') return {
        async compactRegion(start, end) {
          compactCalls.push({ start, end });
          return { shadowedSeqs: [], shadowedTokenCount: 0 };
        },
      };
      return undefined;
    },
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    on(event, fn) {
      if (event === 'agent/pre-step') listener = fn;
      return () => {};
    },
  };
  return {
    ctx,
    compactCalls,
    async runPreStep() {
      assert.equal(typeof listener, 'function', 'descriptor compaction entry registered its listener');
      await listener({ agent, signal: new AbortController().signal }, () => {});
    },
    dispose() {
      while (cleanups.length) cleanups.pop()();
    },
  };
}

function descriptorCoreCtx() {
  const mutations = [];
  const cleanups = [];
  const model = { id: 'm1' };
  const sections = [
    {
      ns: 'llm-pi-ai',
      value: { providers: { route: { models: [structuredClone(model)] } } },
      user: { providers: { route: { models: [structuredClone(model)] } } },
    },
    { ns: 'dsh-thinking-effort', value: {}, user: {} },
  ];
  const ctx = {
    settings: {
      writable: true,
      describe() { return sections; },
      async update() {},
      async mutate(ns, ops) { mutations.push({ ns, ops: structuredClone(ops) }); },
    },
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    timeout(fn) {
      fn();
      return () => {};
    },
    on() { return () => {}; },
  };
  return {
    ctx,
    mutations,
    async settled() {
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    },
    dispose() {
      while (cleanups.length) cleanups.pop()();
    },
  };
}
