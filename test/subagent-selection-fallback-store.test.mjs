import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SubagentSelectionStore } from "../src/components/subagent-selection/store.js";

import { installSubagentSelection } from "../src/components/subagent-selection/runtime.js";

const main = { provider: "local", model: "first" };
const backup = { provider: "cloud", model: "second", reasoningEffort: "high" };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "spig-fallback-store-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return join(dir, "model-selection.json");
}

async function rpcFixture(t) {
  const routes = new Map();
  const browserPeer = { principal: { kind: "owner" } };
  const root = { id: "root" }, child = { id: "child" }, other = { id: "other" };
  const agents = new Map([root, child, other].map(agent => [agent.id, agent]));
  const llm = { listModels: async () => [main, backup].map(({ model }) => ({ id: model })), resolveCallConfig: async () => {} };
  const services = {
    subagents: { rootOf: agent => agent === child ? agents.get("root") : agent }, llm, agents,
    agentPresets: { serviceFor: () => ({ spigSubagentRouting: true }) },
    connection: { browserPeer, admit: req => ({ peer: req.headers.has("x-api") ? { ...browserPeer } : browserPeer }),
      fetch: { register: route => routes.set(route.path, route) } },
  };
  const ctx = { get: key => services[key], on() {}, reflect: { provide() {} }, effect: setup => setup() };
  installSubagentSelection(ctx, { store: new SubagentSelectionStore(await fixture(t)) });
  async function call(endpoint, payload, extraHeaders = {}) {
    const method = `spig-subagent.${endpoint}`, path = `/api/${method}`;
    const req = new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify({ type: "client-request", rpcId: "1", method, payload }) });
    return (await (await routes.get(path).fetch(req)).json()).result;
  }
  return { call, agents, llm };
}

test("fallback RPC is owner-only, validates before committing to the same root, and never overwrites primary", async t => {
  const { call, agents, llm } = await rpcFixture(t);
  const update = { sessionId: "child", selection: backup, role: "fallback" };
  const snapshot = (selection, fallback, global = null, globalFallback = null) => ({ ok: true, value: { rootSessionId: "root", supported: true, selection, fallback, global, globalFallback } });
  assert.equal((await call("set", update, { "x-api": "true" })).error.code, "spig-subagent/forbidden");
  assert.deepEqual(await call("set", update), snapshot(null, backup));
  assert.deepEqual(await call("set", { sessionId: "root", selection: main }), snapshot(main, backup));
  assert.deepEqual(await call("get", { sessionId: "child" }), snapshot(main, backup));
  assert.equal((await call("get", { sessionId: "other" })).value.fallback, null);
  for (const invalid of [{ role: "unknown" }, { role: null }, { selection: { ...backup, extra: true } }]) {
    assert.equal((await call("set", { ...update, ...invalid })).error.code, "spig-subagent/bad-request");
  }
  assert.equal((await call("set", { ...update, selection: { ...main, model: "missing" } })).error.code, "spig-subagent/model-unavailable");
  llm.resolveCallConfig = async () => { agents.set("root", { id: "root" }); };
  assert.equal((await call("set", { ...update, selection: main })).error.code, "spig-subagent/session-changed");
  assert.deepEqual(await call("get", { sessionId: "root" }), snapshot(main, backup));
  assert.deepEqual(await call("set", { sessionId: "root", selection: null }), snapshot(null, backup));
  assert.deepEqual(await call("set", { ...update, selection: null }), snapshot(null, null));
});

test("equivalent saves do not rewrite either role; invalid and cancelled writes leave both intact", async (t) => {
  const file = await fixture(t);
  const store = new SubagentSelectionStore(file);
  await store.set("a", main);
  await store.setFallback("a", backup);
  await utimes(file, 1000, 1000);
  await store.setFallback("a", { ...backup });
  await store.set("a", { ...main });
  assert.equal((await stat(file)).mtimeMs, 1000000);
  await assert.rejects(store.setFallback("a", { ...main, extra: 1 }), /provider and model/);
  await assert.rejects(store.setFallback(" ", backup), /Session id/);
  await assert.rejects(store.setFallback("a", null, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(store.get("a"), main);
  assert.deepEqual(store.getFallback("a"), backup);
  await store.setFallback("a", null);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1, sessions: [["a", main]] });
});

test("reads legacy BOM without migration and roundtrips independent roles across roots", async (t) => {
  const file = await fixture(t);
  const legacy = '\uFEFF' + JSON.stringify({ version: 1, sessions: [["a", main]] });
  await writeFile(file, legacy);
  const store = new SubagentSelectionStore(file);
  assert.deepEqual(store.get("a"), main);
  assert.equal(store.getFallback("a"), null);
  assert.equal(await readFile(file, "utf8"), legacy);
  await Promise.all([store.setFallback("a", backup), store.setFallback("b", main), store.set("b", backup)]);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(saved.sessions, [["a", main], ["b", backup]]);
  const restored = new SubagentSelectionStore(file);
  const detached = restored.getFallback("a");
  detached.model = "dirty";
  assert.deepEqual(restored.getFallback("a"), backup);
  await Promise.all([restored.set("a", null), restored.setFallback("b", null)]);
  const final = new SubagentSelectionStore(file);
  assert.equal(final.get("a"), null);
  assert.deepEqual(final.getFallback("a"), backup);
  assert.deepEqual(final.get("b"), backup);
  assert.equal(final.getFallback("b"), null);
});

test("global profile default store and RPC roundtrip, stay owner-only, and omit cleared keys", async (t) => {
  const file = await fixture(t);
  const store = new SubagentSelectionStore(file);
  assert.equal(store.getGlobal(), null);
  assert.equal(store.getGlobalFallback(), null);
  await store.setGlobal(main);
  await store.setGlobalFallback(backup);
  await utimes(file, 2000, 2000);
  await store.setGlobal({ ...main });
  await store.setGlobalFallback({ ...backup });
  assert.equal((await stat(file)).mtimeMs, 2000000);
  const restored = new SubagentSelectionStore(file);
  const detached = restored.getGlobal();
  detached.model = "dirty";
  assert.deepEqual(restored.getGlobal(), main);
  assert.deepEqual(restored.getGlobalFallback(), backup);
  await assert.rejects(restored.setGlobal({ ...main, extra: true }), /provider and model/);
  await assert.rejects(restored.setGlobalFallback(null, AbortSignal.abort()), { name: "AbortError" });
  await restored.setGlobal(null);
  await restored.setGlobalFallback(null);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1, sessions: [] });

  const { call } = await rpcFixture(t);
  assert.equal((await call("set", { scope: "global", selection: main }, { "x-api": "true" })).error.code, "spig-subagent/forbidden");
  assert.equal((await call("get", { scope: "global", sessionId: "root" })).error.code, "spig-subagent/bad-request");
  assert.equal((await call("set", { scope: "other", sessionId: "root", selection: main })).error.code, "spig-subagent/bad-request");
  assert.equal((await call("set", { scope: "global", selection: { ...main, model: "missing" } })).error.code, "spig-subagent/model-unavailable");
  assert.deepEqual(await call("set", { scope: "global", selection: main }), { ok: true, value: { selection: null, fallback: null, global: main, globalFallback: null, supported: true } });
  assert.deepEqual(await call("set", { scope: "global", role: "fallback", selection: backup }), { ok: true, value: { selection: null, fallback: null, global: main, globalFallback: backup, supported: true } });
  assert.deepEqual(await call("get", { scope: "global" }), { ok: true, value: { selection: null, fallback: null, global: main, globalFallback: backup, supported: true } });
  assert.deepEqual(await call("get", { sessionId: "other" }), { ok: true, value: { rootSessionId: "other", selection: null, fallback: null, global: main, globalFallback: backup, supported: true } });
  assert.deepEqual(await call("set", { scope: "global", selection: null }), { ok: true, value: { selection: null, fallback: null, global: null, globalFallback: backup, supported: true } });
});
