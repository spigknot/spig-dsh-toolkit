import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";

const deep = { provider: "subscription", model: "exact-model", reasoningEffort: "xhigh" };
const normal = { provider: "local", model: "different" };

async function storePath(t) {
  const directory = await mkdtemp(join(tmpdir(), "spig-subagent-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "model-selection.json");
}

test("serializes independent root choices, restores them, and resets only the named root", async (t) => {
  const { SubagentSelectionStore } = await import("../src/components/subagent-selection/store.js");
  const filePath = await storePath(t);
  const store = new SubagentSelectionStore(filePath);
  assert.equal(store.get("A"), null);
  await Promise.all([store.set("A", deep), store.set("B", normal)]);
  const restored = new SubagentSelectionStore(filePath);
  assert.deepEqual(restored.get("A"), deep);
  assert.deepEqual(restored.get("B"), normal);
  const detached = restored.get("A");
  detached.model = "tampered";
  assert.deepEqual(restored.get("A"), deep);
  assert.equal(await restored.set("A", null), null);
  const afterReset = new SubagentSelectionStore(filePath);
  assert.equal(afterReset.get("A"), null);
  assert.deepEqual(afterReset.get("B"), normal);
});

async function installFixture(t, extra = {}) {
  const { installSubagentSelection } = await import("../src/components/subagent-selection/runtime.js");
  const { SubagentSelectionStore } = await import("../src/components/subagent-selection/store.js");
  const store = new SubagentSelectionStore(await storePath(t));
  const ctx = new Context();
  const root = { id: "root", session: { header: { id: "root" } } };
  const child = { id: "child", session: { header: { id: "child", origin: "subagent", parentSession: "root" } } };
  const other = { id: "other", session: { header: { id: "other" } } };
  const agents = new Map([[root.id, root], [child.id, child], [other.id, other]]);
  const calls = [];
  const models = new Map([[deep.provider, [{ id: deep.model }]], [normal.provider, [{ id: normal.model }]]]);
  const preflights = [];
  const providers = new Map(["spawn", "fork"].map((name) => [name, { name, continuable: true }]));
  const selections = [];
  const native = {
    getProvider: (name) => providers.get(name),
    resolveMaxDepth: (depth) => depth ?? 1,
    rootOf: (agent) => agent === child ? root : agent,
    async startActivation(spec) {
      calls.push(spec);
      if (extra.start) return extra.start(spec, ctx, selections);
      if (spec.childId && providers.has(spec.provider)) {
        await ctx.serial("agent/created", {
          source: "startup",
          signal: spec.signal,
          agent: {
            id: spec.childId,
            session: { header: { id: spec.childId, origin: "subagent", parentSession: spec.parent.id } },
            model: { select: (selection) => selections.push({ id: spec.childId, selection }) },
          },
        });
      }
      return { childId: spec.childId, name: spec.name, messageId: "native-message" };
    },
  };
  const llm = {
    listModels: async (provider) => extra.listModels ? extra.listModels(provider) : models.get(provider) ?? [],
    prepareCall: async (config, signal, configure) => {
      const { provider, model, ...controls } = config;
      const info = { reasoning: { efforts: (extra.efforts ?? ['xhigh', 'low']).map(id => ({ id })) } };
      const concrete = configure ? { provider, model, ...configure(controls, info) } : config;
      return extra.prepare ? extra.prepare(concrete, signal) : llm.resolveCallConfig(concrete, signal);
    },
    resolveCallConfig: async (config, signal) => {
      preflights.push(config);
      if (extra.preflight) return extra.preflight(config, signal);
      return config;
    },
  };
  const browserPeer = { principal: { kind: "owner" } };
  const routes = [];
  const peers = new Map([["browser", browserPeer], ["api", { principal: { kind: "owner" } }], ["guest", { principal: { kind: "guest" } }]]);
  const connection = {
    browserPeer,
    admit(request) {
      const peer = peers.get(request.headers.get("cookie"));
      return peer ? { peer } : { rejection: 401 };
    },
    rpc: {
      intercept() { throw new Error("The native Gateway owns the sole shared /api RPC interceptor"); },
    },
    fetch: {
      register(route) {
        routes.push(route);
        return async () => { routes.splice(routes.indexOf(route), 1); };
      },
    },
  };
  let host;
  const unsupported = new Set();
  const services = ctx.plugin((serviceCtx) => {
    serviceCtx.provide("subagents", native);
    serviceCtx.provide("llm", llm);
    serviceCtx.provide("connection", connection);
    serviceCtx.provide("agents", { get: (id) => agents.get(id) });
    serviceCtx.provide('workspaceRegistry', { archivedSessionIds: extra.archived ?? [] });
    serviceCtx.provide('sessionQuery', {
      listSessions: async () => [...agents.values()].map(a => ({ header: a.session.header })).concat(extra.cold ?? []),
      observeSession: async (id) => {
        const session = extra.cold.find(row => row.header.id === id);
        if (session.broken) throw new Error('unreadable log');
        return { projections: { values: { modelSelection: { pending: session.choice, lastUsed: normal } } }, [Symbol.dispose]() {} };
      },
    });
    serviceCtx.provide('sessionProjections', { snapshot(session) {
      if (session.broken) throw new Error('unreadable log');
      return { values: { modelSelection: { pending: session.choice, lastUsed: normal } } };
    } });
    serviceCtx.provide("agentPresets", { serviceFor: (agent, key) =>
      key === "subagents" && !unsupported.has(agent.id) ? host?.ctx.get("spigSubagentSelection")?.bridge : undefined });
  });
  await services.await();
  t.after(() => services.dispose());
  const addressedPath = await storePath(t);
  host = ctx.plugin((hostCtx) => { installSubagentSelection(hostCtx, { store, addressedPath, admissionTimeoutMs: extra.admissionTimeoutMs }); });
  await host.await();
  t.after(() => host.dispose());
  const service = host.ctx.get("spigSubagentSelection");
  assert.ok(service?.bridge?.spigSubagentRouting);
  assert.equal(ctx.get("subagents"), native);
  return { ctx, host, root, child, other, agents, store, bridge: service.bridge, calls, models, providers, preflights, selections, routes, browserPeer, unsupported };
}

function request(provider, parent, overrides = {}) {
  return {
    provider, parent, signal: new AbortController().signal,
    label: "native label", name: "native-name", prompt: [{ type: "text", text: "fixture only" }],
    delivery: "parent", maxDepth: 3, cwd: "fixture-dir", ...overrides,
  };
}

test("pins a human route for spawn and fork before their first step without changing the native request", async (t) => {
  const { root, child, store, bridge, calls, selections, preflights } = await installFixture(t);
  await store.set(root.id, deep);
  const first = request("spawn", root);
  const second = request("fork", child, { childId: "reserved-id" });
  assert.equal((await bridge.startActivation(first)).messageId, "native-message");
  assert.equal((await bridge.startActivation(second)).childId, "reserved-id");
  assert.notEqual(calls[0].childId, calls[1].childId);
  for (const [index, input] of [first, second].entries()) {
    const forwarded = calls[index];
    for (const key of ["provider", "parent", "name", "prompt", "cwd", "label", "delivery", "maxDepth"]) {
      assert.equal(forwarded[key], input[key]);
    }
    assert.deepEqual(forwarded.agentOptions, deep);
  }
  assert.deepEqual(selections, calls.map((call) => ({ id: call.childId, selection: deep })));
  assert.deepEqual(preflights, [deep, deep]);
});

test("an unavailable primary admits only the secondary route, including its own effort", async (t) => {
  const { store, root, child, bridge, calls, models, selections } = await installFixture(t);
  store.get = id => id === root.id ? deep : null;
  const secondary = { ...normal, reasoningEffort: "low" };
  store.getFallback = id => id === root.id ? secondary : null;
  models.delete(deep.provider);
  await bridge.startActivation(request("fork", child));
  assert.deepEqual(calls.map(s => s.agentOptions), [secondary]);
  assert.deepEqual(selections.map(s => s.selection), [secondary]);
});

test("exhausted distinct pins let the native backend inherit without admitting multiple children", async (t) => {
  const checked = [];
  const { store, root, bridge, calls, selections } = await installFixture(t, {
    listModels(provider) { checked.push(provider); return []; },
  });
  store.get = () => deep;
  store.getFallback = () => normal;
  const input = request("spawn", root, { childId: "workflow-child", delivery: "caller", agentOptions: { maxTokens: 512 } });
  await bridge.startActivation(input);
  assert.deepEqual(checked, [deep.provider, normal.provider]);
  assert.deepEqual(calls.map(s => s.agentOptions), [{ maxTokens: 512 }]);
  assert.equal(calls[0].childId, input.childId);
  assert.deepEqual(selections, []);
});

test("identical pins run one preflight; the native session is not prevalidated again", async (t) => {
  const checked = [];
  const { store, root, bridge, calls } = await installFixture(t, {
    listModels(provider) { checked.push(provider); return []; },
  });
  store.get = () => deep;
  store.getFallback = () => ({ ...deep });
  await bridge.startActivation(request('fork', root));
  assert.deepEqual(checked, [deep.provider]);
  assert.deepEqual(calls.map(s => s.agentOptions), [undefined]);
});

test("user cancellation of a stuck preparation neither falls through nor admits a late child", { timeout: 1500 }, async (t) => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const seen = [];
  const { store, root, bridge, calls } = await installFixture(t, { prepare(route) {
    seen.push(route); started.resolve(); return pending.promise;
  } });
  store.get = () => deep;
  store.getFallback = () => normal;
  const cancel = new AbortController();
  const run = bridge.startActivation(request('spawn', root, { signal: cancel.signal }));
  await started.promise;
  cancel.abort(new Error('caller stopped'));
  await assert.rejects(run, /caller stopped/);
  pending.resolve({ config: deep });
  assert.deepEqual(seen, [deep]);
  assert.deepEqual(calls, []);
});

test("a stuck candidate's deadline admits the fallback even when the adapter ignores cancellation", { timeout: 1500 }, async (t) => {
  const { store, root, bridge, calls } = await installFixture(t, { admissionTimeoutMs: 15, prepare(config) {
    if (config.provider === deep.provider) return new Promise(() => {});
    return { config };
  } });
  store.get = () => deep;
  store.getFallback = () => normal;
  await bridge.startActivation(request("spawn", root, {signal: AbortSignal.timeout(500)}));
  assert.deepEqual(calls.map(s => s.agentOptions.model), [normal.model]);
});

test("an unadvertised pinned effort uses the current default on that model before trying another", async (t) => {
  const { store, root, bridge, selections, preflights } = await installFixture(t, { efforts: ['medium'] });
  store.get = () => deep;
  store.getFallback = () => normal;
  await bridge.startActivation(request('spawn', root));
  const expected = { provider: deep.provider, model: deep.model };
  assert.deepEqual(preflights, [expected]);
  assert.deepEqual(selections.map(s => s.selection), [expected]);
});

test("the same model at a distinct effort is an independent fallback", async (t) => {
  const secondary = { ...deep, reasoningEffort: 'low' };
  const { store, root, bridge, calls, preflights } = await installFixture(t, { preflight(config) {
    if (config.reasoningEffort === deep.reasoningEffort) throw new Error('effort no longer offered');
  } });
  store.get = () => deep;
  store.getFallback = () => secondary;
  await bridge.startActivation(request('fork', root));
  assert.deepEqual(preflights, [deep, secondary]);
  assert.deepEqual(calls.map(s => s.agentOptions), [secondary]);
});

test("an advertised model whose native call preparation fails never starts the child on that route", async (t) => {
  const attempts = [];
  const { store, root, bridge, calls } = await installFixture(t, { prepare(config) {
    attempts.push(config);
    if (config.provider === deep.provider) throw new Error('adapter offline');
    return { config };
  } });
  store.get = () => deep;
  store.getFallback = () => normal;
  await bridge.startActivation(request("spawn", root));
  assert.deepEqual(attempts, [deep, normal]);
  assert.equal(calls[0].agentOptions.model, normal.model);
});

async function callSelectionRoute(routes, endpoint, payload, cookie = "browser", signal) {
  const method = `spig-subagent.${endpoint}`;
  const route = routes.find((candidate) => candidate.path === `/api/${method}`);
  assert.ok(route);
  const request = new Request(`http://dsh.internal${route.path}`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ type: "client-request", rpcId: "test-request", method, payload }),
    signal,
  });
  const response = await route.fetch(request);
  const wire = await response.json();
  assert.equal(wire.type, "server-response");
  assert.equal(wire.rpcId, "test-request");
  return wire.result;
}

test('cold preview isolates unreadable logs and commits only on resume', async t => {
  const header = { id: 'cold', origin: 'subagent', parentSession: 'root', createdAt: 17 };
  const { routes, ctx, agents } = await installFixture(t, { cold: [{ header }, { header: { ...header, id: 'bad' }, broken: true }] });
  agents.delete('child');
  const input = { sessionId: 'root', scope: 'children', from: normal, to: deep };
  const preview = await callSelectionRoute(routes, 'switch', input);
  assert.equal(preview.value?.count, 1);
  assert.equal(preview.value.skipped, 1);
  const result = await callSelectionRoute(routes, 'switch', { ...input, token: preview.value.token });
  assert.equal(result.value.deferred, 1);
  assert.equal((await callSelectionRoute(routes, 'switch', input)).value.count, 0);
  const selections = [];
  const agent = { id: header.id, session: { header }, model: { select: value => selections.push(value) } };
  await ctx.serial('agent/created', { agent, source: 'resume' });
  await ctx.serial('agent/created', { agent, source: 'resume' });
  assert.deepEqual(selections, [deep]);
});

test('switch previews the exact subtree, checks owner and refuses stale confirmations', async t => {
  const { agents, routes, root, child, other } = await installFixture(t, { archived: ['other'] });
  const add = (id, parent) => agents.set(id, { id, session: { header: { id, origin: 'subagent', parentSession: parent } } });
  add('grand', child.id);
  add('archived-child', other.id);
  for (const a of agents.values()) {
    a.session.header.createdAt = 1;
    a.route = normal;
    a.model = { current: () => a.route, select: route => { a.route = route; } };
  }
  const call = (args, cookie) => callSelectionRoute(routes, 'switch', { sessionId: root.id, scope: 'children', to: deep, ...args }, cookie);
  assert.equal((await call({}, 'api')).error.code, 'spig-subagent/forbidden');
  assert.equal((await call({})).value.count, 1);
  assert.equal((await call({ scope: 'tree', nested: true })).value.count, 3);
  assert.equal((await call({ scope: 'allChildren', nested: true })).value.count, 2);
  const globalPlan = await callSelectionRoute(routes, 'switch', { scope: 'allChildren', nested: true, archived: true, to: deep });
  assert.equal(globalPlan.value?.count, 3, 'Global needs no open chat and excludes roots');
  assert.equal((await call({ scope: 'all', archived: true, nested: true })).value.count, 5);
  const args = { nested: true, from: normal };
  const { token } = (await call(args)).value;
  assert.deepEqual(child.route, normal);
  agents.get('grand').route = deep;
  assert.equal((await call({ ...args, token })).error.code, 'spig-subagent/stale');
  const preview = (await call(args)).value;
  assert.equal(preview.count, 1);
  assert.equal((await call({ ...args, token: preview.token })).value.changed, 1);
  assert.deepEqual(child.route, deep);
  assert.deepEqual(root.route, normal);
  const copy = { sessionId: child.id, scope: 'self', to: null };
  const plan = (await call(copy)).value;
  assert.deepEqual(plan.to, normal);
  assert.equal((await call({ ...copy, token: plan.token })).value.changed, 1);
  assert.deepEqual(child.route, normal);
});

test('root and global RPC changes time out even when a provider ignores cancellation', async t => {
  const gate = Promise.withResolvers();
  const {store, root, routes} = await installFixture(t, { admissionTimeoutMs: 20, preflight: () => gate.promise });
  for (const target of [{sessionId:root.id}, {scope:'global'}]) {
    const change = callSelectionRoute(routes, 'set', {...target, selection: deep});
    let timer;
    try {
      const result = await Promise.race([change, new Promise(resolve => { timer = setTimeout(() => resolve(null), 600); })]);
      assert.equal(result?.error?.code, 'spig-subagent/timeout');
    } finally { clearTimeout(timer); }
  }
  gate.resolve(deep);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.get(root.id), null);
  assert.equal(store.getGlobal(), null);
});

test("only the browser owner can set a root selection and see the affected session", async (t) => {
  const { root, child, other, store, routes, preflights, host, unsupported } = await installFixture(t);
  assert.deepEqual(routes.map((route) => [route.path, route.methods]), [
    ["/api/spig-subagent.get", ["POST"]], ["/api/spig-subagent.set", ["POST"]], ["/api/spig-subagent.switch", ["POST"]],
  ]);
  const set = (payload, cookie) => callSelectionRoute(routes, "set", payload, cookie);
  const get = (sessionId, cookie) => callSelectionRoute(routes, "get", { sessionId }, cookie);
  assert.equal((await set({ sessionId: root.id, selection: deep }, "api")).error.code, "spig-subagent/forbidden");
  assert.equal((await get(root.id, "guest")).error.code, "spig-subagent/forbidden");
  assert.equal((await get(root.id, "unsigned")).error.code, "spig-subagent/forbidden");
  assert.equal(store.get(root.id), null);
  assert.deepEqual((await set({ sessionId: child.id, selection: deep })).value,
    { rootSessionId: root.id, selection: deep, fallback: null, global: null, globalFallback: null, supported: true });
  assert.deepEqual((await get(root.id)).value, { rootSessionId: root.id, selection: deep, fallback: null, global: null, globalFallback: null, supported: true });
  assert.deepEqual((await get(other.id)).value, { rootSessionId: other.id, selection: null, fallback: null, global: null, globalFallback: null, supported: true });
  assert.deepEqual(preflights, [deep]);
  unsupported.add(root.id);
  assert.deepEqual((await get(child.id)).value, { rootSessionId: root.id, selection: deep, fallback: null, global: null, globalFallback: null, supported: false });
  assert.equal((await set({ sessionId: child.id, selection: null })).error.code, "spig-subagent/session-unsupported");
  assert.deepEqual(store.get(root.id), deep);
  await host.dispose();
  assert.equal(routes.length, 0);
});

test("disposing the toolkit prevents an admitted catalog check from later creating a child", async (t) => {
  const catalog = Promise.withResolvers();
  const started = Promise.withResolvers();
  const fixture = await installFixture(t, { listModels: () => {
    started.resolve();
    return catalog.promise;
  } });
  const { bridge, calls, root, host, store } = fixture;
  await store.set(root.id, deep);
  const activation = bridge.startActivation(request("fork", root));
  const cancelled = assert.rejects(activation, /unloaded/);
  await started.promise;
  await host.dispose();
  catalog.resolve([{ id: deep.model }]);
  await cancelled;
  assert.equal(calls.length, 0);
});

test("creation listener touches only the matching startup and releases its reservation on failure", async (t) => {
  const fixture = await installFixture(t, { async start(spec, ctx, selections) {
    const emit = (source, id, origin, parentSession) => ctx.serial("agent/created", {
      source,
      agent: {
        id,
        session: { header: { id, origin, parentSession } },
        model: { select: (selection) => selections.push(selection) },
      },
    });
    await emit("startup", "unrelated", "subagent", spec.parent.id);
    await emit("resume", spec.childId, "subagent", spec.parent.id);
    await emit("startup", spec.childId, undefined, spec.parent.id);
    await emit("startup", spec.childId, "subagent", "wrong-parent");
    await emit("startup", spec.childId, "subagent", spec.parent.id);
    throw new Error("native startup failed");
  } });
  const { root, bridge, ctx, selections, store } = fixture;
  await store.set(root.id, deep);
  await assert.rejects(bridge.startActivation(request("fork", root, { childId: "reserved-for-test" })), /native startup failed/);
  await ctx.serial("agent/created", {
    source: "startup",
    agent: {
      id: "reserved-for-test",
      session: { header: { id: "reserved-for-test", origin: "subagent", parentSession: root.id } },
      model: { select: () => assert.fail("a failed startup must not retain its reservation") },
    },
  });
  assert.deepEqual(selections, [deep]);
});

for (const role of ['primary', 'fallback']) test(`transport: ${role} save is bound to the root displayed before dispatch`, async t => {
  const { root, child, other, agents, store, routes, preflights } = await installFixture(t);
  const view = await callSelectionRoute(routes, 'get', { sessionId: child.id });
  const payload = { sessionId: child.id, expectedRootSessionId: view.value.rootSessionId,
    ...(role === 'fallback' && { role }), selection: deep };
  assert.equal(payload.expectedRootSessionId, root.id);
  agents.set(child.id, other);
  const stale = await callSelectionRoute(routes, 'set', payload);
  assert.equal(stale.error?.code, 'spig-subagent/session-changed');
  assert.equal(preflights.length, 0);
  const getter = role === 'primary' ? 'get' : 'getFallback';
  assert.equal(store[getter](other.id), null);
  assert.equal(store[getter](root.id), null);
  agents.set(child.id, child);
  assert.equal((await callSelectionRoute(routes, 'set', payload)).ok, true);
  assert.deepEqual(store[getter](root.id), deep);
});

test('expected root is valid only for session writes', async t => {
  const { routes, root } = await installFixture(t);
  for (const expectedRootSessionId of [null, ' ', 'a\0b', 1, {}]) {
    const result = await callSelectionRoute(routes, 'set', { sessionId: root.id, selection: null, expectedRootSessionId });
    assert.equal(result.error?.code, 'spig-subagent/bad-request');
  }
  const result = await callSelectionRoute(routes, 'set', { scope: 'global', selection: null, expectedRootSessionId: root.id });
  assert.equal(result.error?.code, 'spig-subagent/bad-request');
  assert.equal((await callSelectionRoute(routes, 'set', { scope: 'global', selection: null })).ok, true);
});

test("a selection validated for a replaced root cannot commit to that Session id", async (t) => {
  const preflight = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { root, agents, store, routes } = await installFixture(t, { preflight: () => {
    started.resolve();
    return preflight.promise;
  } });
  const save = callSelectionRoute(routes, "set", { sessionId: root.id, selection: deep });
  await started.promise;
  agents.set(root.id, { id: root.id, session: root.session });
  preflight.resolve(deep);
  assert.equal((await save).error?.code, "spig-subagent/session-changed");
  assert.equal(store.get(root.id), null);
});

for (const role of ['primary', 'fallback']) test(`a ${role} write rechecks the root after asynchronous persistence starts`, async t => {
  const { root, child, other, agents, store, routes } = await installFixture(t);
  const setter = role === 'primary' ? 'set' : 'setFallback';
  const getter = role === 'primary' ? 'get' : 'getFallback';
  await store[setter](root.id, normal);
  const original = store[setter].bind(store);
  store[setter] = (...args) => {
    const pending = original(...args);
    // Queue task runs first, then the child moves while mkdir is pending.
    queueMicrotask(() => agents.set(child.id, other));
    return pending;
  };
  const result = await callSelectionRoute(routes, 'set', { sessionId: child.id, ...(role === 'fallback' && { role }), selection: deep });
  assert.equal(agents.get(child.id), other);
  assert.equal(result.error?.code, 'spig-subagent/session-changed');
  assert.deepEqual(store[getter](root.id), normal);
  const restored = new store.constructor(store.filePath);
  assert.deepEqual(restored[getter](root.id), normal);
  assert.equal(restored[getter](other.id), null);
  await original(other.id, deep);
  assert.deepEqual(store[getter](other.id), deep);
});

test("an explicit default effort stays omitted, even if preflight returns an adapter default", async (t) => {
  const { root, store, bridge, calls, selections, preflights } = await installFixture(t, {
    preflight: async (proposal) => ({ ...proposal, reasoningEffort: "adapter-default" }),
  });
  await store.set(root.id, normal);
  await bridge.startActivation(request("fork", root));
  assert.deepEqual(preflights, [normal]);
  assert.equal(Object.hasOwn(calls[0].agentOptions, "reasoningEffort"), true);
  assert.equal(calls[0].agentOptions.reasoningEffort, undefined);
  assert.deepEqual(selections[0].selection, normal);
});

test("inherit preserves the untouched workflow request, and a human pin rejects workflow route conflicts", async (t) => {
  const { root, store, bridge, calls, preflights } = await installFixture(t);
  const external = request("acp", root, { agentOptions: { model: "external-model" } });
  const workflow = request("spawn", root, { delivery: "caller", childId: "workflow-id", maxDepth: undefined,
    agentOptions: { provider: "model-chosen", model: "model-chosen" } });
  await bridge.startActivation(workflow);
  assert.equal(calls[0], workflow);
  assert.deepEqual(preflights, []);
  await store.set(root.id, deep);
  await assert.rejects(bridge.startActivation(workflow), { code: "spig-subagent/route-conflict" });
  assert.equal(calls.length, 1);
  await bridge.startActivation(external);
  assert.equal(calls[1], external);
  assert.deepEqual(preflights, []);
  const outputSchema = { type: "object" };
  await bridge.startActivation({ ...workflow, outputSchema, agentOptions: { maxTokens: 512 } });
  assert.equal(calls[2].childId, "workflow-id");
  assert.equal(calls[2].outputSchema, outputSchema);
  assert.equal(calls[2].delivery, "caller");
  assert.equal(calls[2].maxDepth, undefined);
  assert.deepEqual(calls[2].agentOptions, { ...deep, maxTokens: 512 });
});

test("invalid saves remain rejected; an unavailable saved pin falls through at activation only", async (t) => {
  let failure;
  const { root, store, bridge, calls, models, routes } = await installFixture(t, { preflight: async (proposal) => {
    if (failure) throw failure;
    return proposal;
  } });
  await store.set(root.id, normal);
  const notAdvertised = { ...deep, model: "Exact-Model" };
  assert.equal((await callSelectionRoute(routes, "set", { sessionId: root.id, selection: notAdvertised })).error.code,
    "spig-subagent/model-unavailable");
  assert.deepEqual(store.get(root.id), normal);
  failure = new Error("sensitive adapter test string");
  const badEffort = await callSelectionRoute(routes, "set", { sessionId: root.id, selection: deep });
  assert.equal(badEffort.error.code, "spig-subagent/route-invalid");
  assert.doesNotMatch(badEffort.error.message, /sensitive/);
  assert.deepEqual(store.get(root.id), normal);
  models.delete(normal.provider);
  await bridge.startActivation(request("spawn", root));
  assert.deepEqual(calls.map(spec => spec.agentOptions), [undefined]);
  assert.deepEqual(store.get(root.id), normal);
});

test("global profile default applies to sessions without overrides, respects session overrides, and chains fallbacks", async (t) => {
  const third = { provider: "backup", model: "third" };
  const fourth = { provider: "last", model: "fourth", reasoningEffort: "low" };
  const checked = [];
  const { root, other, store, bridge, calls, models, selections } = await installFixture(t, {
    listModels(provider) {
      checked.push(provider);
      return models.get(provider) ?? [];
    },
  });
  models.set(third.provider, [{ id: third.model }]);
  models.set(fourth.provider, [{ id: fourth.model }]);

  // Global default applies to any session without its own override.
  await store.setGlobal(third);
  await store.setGlobalFallback(fourth);
  await bridge.startActivation(request("spawn", other));
  assert.deepEqual(calls[0].agentOptions, { ...third, reasoningEffort: undefined });
  assert.deepEqual(selections[0].selection, third);

  // Orphaned session fallback without session primary does not override global default.
  await store.setFallback(other.id, normal);
  checked.length = 0;
  await bridge.startActivation(request("spawn", other));
  assert.deepEqual(checked, [third.provider]);
  assert.deepEqual(calls[1].agentOptions, { ...third, reasoningEffort: undefined });

  // Session override takes priority; when session primary + fallback fail, falls through to global -> globalFallback.
  await store.set(root.id, deep);
  await store.setFallback(root.id, normal);
  models.delete(deep.provider);
  models.delete(normal.provider);
  models.delete(third.provider);
  checked.length = 0;
  await bridge.startActivation(request("fork", root));
  assert.deepEqual(checked, [deep.provider, normal.provider, third.provider, fourth.provider]);
  assert.deepEqual(calls[2].agentOptions, fourth);

  // Identical session and global pins are deduplicated.
  await store.set(root.id, third);
  await store.setFallback(root.id, null);
  checked.length = 0;
  await bridge.startActivation(request("spawn", root));
  assert.deepEqual(checked, [third.provider, fourth.provider]);

  // Route conflict still applies when only global default is active.
  const workflow = request("spawn", other, { agentOptions: { provider: "model-chosen", model: "model-chosen" } });
  await assert.rejects(bridge.startActivation(workflow), { code: "spig-subagent/route-conflict" });

  // Orphaned global fallback without global primary does not participate.
  await store.setGlobal(null);
  await store.set(other.id, null);
  await store.setFallback(other.id, null);
  checked.length = 0;
  await bridge.startActivation(request("spawn", other));
  assert.deepEqual(checked, []);
  assert.equal(calls.at(-1).agentOptions, undefined);
});
