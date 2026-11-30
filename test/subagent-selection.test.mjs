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
  const providers = new Map(["spawn", "fork"].map((name) => [name, { name, prepareContinuable() {} }]));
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
    serviceCtx.provide("agentPresets", { serviceFor: (agent, key) =>
      key === "subagents" && !unsupported.has(agent.id) ? host?.ctx.get("spigSubagentSelection")?.bridge : undefined });
  });
  await services.await();
  t.after(() => services.dispose());
  host = ctx.plugin((hostCtx) => { installSubagentSelection(hostCtx, { store }); });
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

test("only the browser owner can set a root selection and see the affected session", async (t) => {
  const { root, child, other, store, routes, preflights, host, unsupported } = await installFixture(t);
  assert.deepEqual(routes.map((route) => [route.path, route.methods]), [
    ["/api/spig-subagent.get", ["POST"]], ["/api/spig-subagent.set", ["POST"]],
  ]);
  const set = (payload, cookie) => callSelectionRoute(routes, "set", payload, cookie);
  const get = (sessionId, cookie) => callSelectionRoute(routes, "get", { sessionId }, cookie);
  assert.equal((await set({ sessionId: root.id, selection: deep }, "api")).error.code, "spig-subagent/forbidden");
  assert.equal((await get(root.id, "guest")).error.code, "spig-subagent/forbidden");
  assert.equal((await get(root.id, "unsigned")).error.code, "spig-subagent/forbidden");
  assert.equal(store.get(root.id), null);
  assert.deepEqual((await set({ sessionId: child.id, selection: deep })).value,
    { rootSessionId: root.id, selection: deep, supported: true });
  assert.deepEqual((await get(root.id)).value, { rootSessionId: root.id, selection: deep, supported: true });
  assert.deepEqual((await get(other.id)).value, { rootSessionId: other.id, selection: null, supported: true });
  assert.deepEqual(preflights, [deep]);
  unsupported.add(root.id);
  assert.deepEqual((await get(child.id)).value, { rootSessionId: root.id, selection: deep, supported: false });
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

test("a catalog or effort validation failure cannot start a child or alter its stored choice", async (t) => {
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
  await assert.rejects(bridge.startActivation(request("spawn", root)), { code: "spig-subagent/model-unavailable" });
  assert.equal(calls.length, 0);
});
