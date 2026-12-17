/** Host integration of the toggleable compaction-selector component. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from 'node:url';
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";

import {
  COMPACTION_EFFORTS,
  COMPACTION_SCOPES,
  CompactionSelectorStore,
  defaultCompactionSelectorPath,
  migrateLegacySelection,
  migrateOnce,
  validateSelection,
} from "../src/components/compaction-selector/store.js";
import { createNoticeBoard } from "../src/components/compaction-selector/notices.js";
import {
  COMPACTION_RPC_ENDPOINTS,
  COMPACTION_RPC_PREFIX,
  dispatchCompactionRpc,
} from "../src/components/compaction-selector/rpc.js";
import { computeCodeFingerprint } from "../components/subscriptions/lib/lifecycle-journal.js";
import { installCompactionRouting } from "../src/components/compaction-selector/routing.js";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "spig-compaction-selector-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('optional journal recovers after a missing sibling becomes available', async t => {
  const dir = await tempDir(t);
  const core = join(dir, 'src/core');
  const sibling = join(dir, 'components/subscriptions/lib');
  await mkdir(core, { recursive: true });
  await mkdir(sibling, { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  const file = join(core, 'compaction-journal.js');
  await copyFile(new URL('../src/core/compaction-journal.js', import.meta.url), file);
  const journal = await import(pathToFileURL(file).href);
  const fallback = await journal.loadCompactionJournal();
  assert.equal(fallback.lifecycleLog, journal.lifecycleLog);
  await writeFile(join(sibling, 'lifecycle-journal.js'), `export function newMountId(){return 'recovered'} export async function lifecycleLog(){}`);
  const recovered = await journal.loadCompactionJournal();
  assert.equal(recovered.newMountId(), 'recovered');
  assert.equal(await journal.loadCompactionJournal(), recovered);
});

test('corrupt selector state warns once without logging its content or overwriting the file', async t => {
  const file = join(await tempDir(t), 'selector.json');
  const warnings = [];
  const open = () => new CompactionSelectorStore(file, undefined, message => warnings.push(message));
  assert.equal(open().get(), undefined);
  assert.equal(warnings.length, 0);
  await writeFile(file, '{synthetic-private');
  assert.equal(open().get(), undefined);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /synthetic-private/);
  assert.equal(readFileSync(file, 'utf8'), '{synthetic-private');
});

function fakeLlm({ providers = [{ id: "deepseek", name: "DeepSeek" }], models = [{ id: "m1", name: "M1" }] } = {}) {
  return {
    listProviders: () => providers,
    listModels: async () => models,
    resolveModelInfo: async (provider, model) => {
      if (!providers.some((p) => p.id === provider)) throw new Error(`unknown provider ${provider}`);
      return { provider, id: model, name: model };
    },
  };
}

test("store persists the selector shape; absent means the conversation model", async (t) => {
  const dir = await tempDir(t);
  const store = new CompactionSelectorStore(join(dir, "compaction-selector.json"));
  assert.equal(store.get(), undefined);
  const selection = { primary: { provider: "deepseek", model: "m1" }, scope: "all" };
  await store.set(selection);
  assert.deepEqual(new CompactionSelectorStore(join(dir, "compaction-selector.json")).get(), {
    primary: { provider: "deepseek", model: "m1" },
    scope: "all",
  });
  await store.set({
    primary: { provider: "deepseek", model: "m1", effort: "low" },
    fallback: { provider: "deepseek", model: "m2" },
    scope: "antigravity",
    useAntigravity: true,
  });
  assert.deepEqual(store.get(), {
    primary: { provider: "deepseek", model: "m1", effort: "low" },
    fallback: { provider: "deepseek", model: "m2" },
    scope: "antigravity",
    useAntigravity: true,
  });
  await store.set(null);
  assert.equal(new CompactionSelectorStore(join(dir, "compaction-selector.json")).get(), undefined);
});

test("store round-trips bounded adapter effort ids without aliasing", async (t) => {
  const path = join(await tempDir(t), "selector.json");
  const store = new CompactionSelectorStore(path);
  for (const effort of ["none", "minimal", "ultra", "adaptive-v2"]) {
    const selection = { primary: { provider: "p", model: "m", effort }, scope: "all" };
    await store.set(selection);
    assert.deepEqual(new CompactionSelectorStore(path).get(), selection);
  }
});

test("store refuses invalid selections", async (t) => {
  const dir = await tempDir(t);
  const store = new CompactionSelectorStore(join(dir, "s.json"));
  await assert.rejects(store.set({ scope: "all" }), /primary/u);
  await assert.rejects(store.set({ primary: { provider: " ", model: "m" }, scope: "all" }), /provider/u);
  for (const effort of ["", "high\nPRIVATE", "high/secret", "x".repeat(256), {}]) {
    await assert.rejects(store.set({ primary: { provider: "p", model: "m", effort }, scope: "all" }), /effort/u);
  }
  await assert.rejects(store.set({ primary: { provider: "p", model: "m" }, scope: "everything" }), /scope/u);
  await assert.rejects(store.set("deepseek"), /object/u);
  assert.deepEqual(COMPACTION_SCOPES, ["all", "antigravity"]);
  assert.ok(COMPACTION_EFFORTS.includes("default"));
});

test("legacy single-route files migrate to primary without throwing", () => {
  assert.deepEqual(
    migrateLegacySelection({ provider: "deepseek", model: "m1", scope: "all", effort: "low" }),
    { primary: { provider: "deepseek", model: "m1", effort: "low" }, scope: "all" },
  );
  assert.deepEqual(migrateLegacySelection({ provider: "p", model: "m" }), {
    primary: { provider: "p", model: "m" },
    scope: "all",
  });
  assert.equal(migrateLegacySelection(null), undefined);
  assert.equal(migrateLegacySelection({ nope: true }), undefined);
  // New shape passes through untouched.
  const shape = { primary: { provider: "p", model: "m" }, scope: "antigravity", useAntigravity: true };
  assert.deepEqual(migrateLegacySelection(shape), shape);
  assert.deepEqual(validateSelection(shape), shape);
});

test("notice board caps sessions and refreshes recency", () => {
  const board = createNoticeBoard({ limit: 10, maxSessions: 2 });
  board.push("s1", { outcome: "primary" });
  board.push("s2", { outcome: "primary" });
  board.push("s1", { outcome: "fallback" });
  board.push("s3", { outcome: "primary" });
  assert.equal(board.forSession("s2").length, 0, "stalest session evicted");
  assert.equal(board.forSession("s1").length, 2, "recently touched session kept");
  assert.equal(board.forSession("s3").length, 1);
});
test("notice board keeps allowlisted metadata per session and caps history", () => {
  const board = createNoticeBoard({ limit: 2 });
  board.push("s1", { outcome: "primary", reasonCode: "fits", model: { provider: "deepseek", model: "m1" }, prompt: "PRIVATE", sessionId: "s1" });
  board.push("s1", { outcome: "fallback" });
  board.push("s1", { outcome: "retry", reasonCode: "quota", model: "shaped-string-kept" });
  const notices = board.forSession("s1");
  assert.equal(notices.length, 2);
  assert.deepEqual(Object.keys(notices[0]).sort(), ["at", "outcome"]);
  assert.equal(notices[1].outcome, "retry");
  assert.equal(notices[1].reasonCode, "quota");
  assert.equal(notices[1].model, "shaped-string-kept");
  assert.deepEqual(board.forSession("nope"), []);
});

test("ephemeral notice preserves only safe effort and bounded fallback metadata", () => {
  const board = createNoticeBoard();
  board.push("s", { outcome: "session", model: { provider: "p", model: "m", effort: "adaptive-v2", secret: "PRIVATE" }, failedAttempts: 2, sessionEqualsPrimary: false });
  board.push("s", { outcome: "session", model: { provider: "p", model: "m", effort: "BAD\nPRIVATE" }, failedAttempts: 9999, sessionEqualsPrimary: "PRIVATE" });
  const [{ at: a, ...ok }, { at: b, ...bad }] = board.forSession("s");
  assert.deepEqual(ok, { outcome: "session", model: { provider: "p", model: "m", effort: "adaptive-v2" }, failedAttempts: 2, sessionEqualsPrimary: false });
  assert.deepEqual(bad, { outcome: "session", model: { provider: "p", model: "m" } });
});

test("RPC validates explicit effort against the exact adapter, not legacy hints", async (t) => {
  const store = new CompactionSelectorStore(join(await tempDir(t), "selector.json"));
  const calls = [];
  const llm = { ...fakeLlm(), async resolveModelInfo(provider, model) {
    calls.push(model);
    return { provider, id: model, reasoning: { efforts: (model === "m1" ? ["ultra"] : ["adaptive-v2"]).map(id => ({ id })) } };
  } };
  const deps = { store, llm: () => llm };
  const selection = { primary: { provider: "deepseek", model: "m1", effort: "ultra" }, fallback: { provider: "deepseek", model: "m2", effort: "adaptive-v2" }, scope: "all" };
  await dispatchCompactionRpc(deps, "get", {});
  assert.deepEqual(calls, [], "get never enriches every listed model");
  assert.equal((await dispatchCompactionRpc(deps, "set", { value: selection })).ok, true);
  assert.deepEqual(calls, ["m1", "m2"]);
  const invalid = { ...selection, fallback: { ...selection.fallback, effort: "ultra" } };
  assert.equal((await dispatchCompactionRpc(deps, "set", { value: invalid })).ok, false);
  assert.equal((await dispatchCompactionRpc({ store }, "set", { value: invalid })).ok, false);
  assert.deepEqual(store.get(), selection, "rejected edits preserve previous config");
});

test("RPC preserves unchanged offline routes when editing scope or the other slot", async (t) => {
  const store = new CompactionSelectorStore(join(await tempDir(t), "s.json"));
  const primary = { provider: "offline", model: "m1", effort: "off" };
  await store.set({ primary, scope: "all" });
  const deps = { store, llm: fakeLlm };
  const changed = { primary, scope: "antigravity", fallback: { provider: "deepseek", model: "m1" } };
  assert.equal((await dispatchCompactionRpc(deps, "set", { value: changed })).ok, true);
  assert.deepEqual(store.get(), changed);
  assert.equal((await dispatchCompactionRpc(deps, "set", { value: { ...changed, primary: { ...primary, effort: "none" } } })).ok, false);
  assert.deepEqual(store.get(), changed);
});

test("RPC can read and save without scanning the catalog used by the composer", async (t) => {
  const store = new CompactionSelectorStore(join(await tempDir(t), "s.json"));
  let scans = 0;
  const llm = { ...fakeLlm(), async listModels() { scans++; return [{ id: "m1", name: "M" }]; } };
  const deps = { store, llm: () => llm };
  for (const [endpoint, payload] of [["get", {}], ["set", { value: { primary: { provider: "deepseek", model: "m1" } } }]]) {
    const view = await dispatchCompactionRpc(deps, endpoint, { ...payload, includeCatalog: false });
    assert.equal(view.ok, true);
    assert.deepEqual(view.value.providers, []);
  }
  assert.equal(scans, 0);
});

test("RPC get/set/notices round-trips the selection and verifies routes", async (t) => {
  assert.equal(COMPACTION_RPC_PREFIX, "spig-compaction.");
  assert.deepEqual(COMPACTION_RPC_ENDPOINTS, ["get", "set", "notices"]);
  const dir = await tempDir(t);
  const deps = { store: new CompactionSelectorStore(join(dir, "s.json")), board: createNoticeBoard(), llm: fakeLlm };
  const get = await dispatchCompactionRpc(deps, "get", {});
  assert.equal(get.ok, true);
  assert.equal(get.value.selection, null);
  assert.deepEqual(get.value.providers, [{ id: "deepseek", name: "DeepSeek", models: [{ id: "m1", name: "M1" }] }]);
  assert.ok(Array.isArray(get.value.efforts));

  const set = await dispatchCompactionRpc(deps, "set", {
    value: { primary: { provider: "deepseek", model: "m1" }, scope: "all" },
  });
  assert.equal(set.ok, true);
  assert.deepEqual(set.value.selection, { primary: { provider: "deepseek", model: "m1" }, scope: "all" });

  const badProvider = await dispatchCompactionRpc(deps, "set", {
    value: { primary: { provider: "ghost", model: "m1" }, scope: "all" },
  });
  assert.equal(badProvider.ok, false);

  const badShape = await dispatchCompactionRpc(deps, "set", { value: { scope: "all" } });
  assert.equal(badShape.ok, false);

  const empty = await dispatchCompactionRpc(deps, "set", {});
  assert.equal(empty.ok, false, "payload without value never clears");
  assert.equal(empty.error.code, "compaction/bad-request");
  assert.deepEqual(deps.store.get(), { primary: { provider: "deepseek", model: "m1" }, scope: "all" });

  const cleared = await dispatchCompactionRpc(deps, "set", { value: null });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.value.selection, null);

  deps.board.push("sess-1", { outcome: "primary", reasonCode: "fits", model: "deepseek/m1" });
  const notices = await dispatchCompactionRpc(deps, "notices", { sessionId: "sess-1" });
  assert.equal(notices.ok, true);
  assert.equal(notices.value.notices.length, 1);
  assert.equal(notices.value.notices[0].outcome, "primary");

  const missing = await dispatchCompactionRpc(deps, "notices", {});
  assert.equal(missing.ok, false);
  const unknown = await dispatchCompactionRpc(deps, "nope", {});
  assert.equal(unknown.ok, false);
});

test("descriptor owns routing/store/RPC and sizes the adapter-owned recovery", () => {
  const source = readFileSync(new URL("../src/components/compaction-selector.js", import.meta.url), "utf8");
  assert.match(source, /id: "compaction-selector"/u);
  assert.match(source, /defaultEnabled: true/u);
  assert.match(source, /installCompactionRouting\(ctx, \{\s*store, onWarn, onOutcome/u);
  assert.match(source, /registerCompactionRpc\(ctx,/u);
  assert.match(source, /compaction-selector-mount:begin/u);
  assert.match(source, /compaction-outcome/u);
  assert.match(source, /spigCompactionBudget/u, "selector sizes the adapter-owned recovery");
  assert.doesNotMatch(source, /installAgyOverflowRecovery/u);
  const general = readFileSync(new URL("../src/components/general-configs.js", import.meta.url), "utf8");
  assert.doesNotMatch(general, /installAgyOverflowRecovery|installAdapterRecovery/u, "recovery is adapter-owned, not General Configs");
  assert.doesNotMatch(general, /installCompactionRouting|spigCompactionBudget/u);
  assert.doesNotMatch(general, /new ComponentStateStore|new CompactionSelectorStore|readFileSync/u);
  assert.doesNotMatch(general, /general-configs\/compaction-model/u, "legacy helper is out of production");
  // The journaled outcome carries only event/outcome/reasonCode: no session
  // id, model, component, or mountId even though the component owns them.
  const at = source.indexOf('event: "compaction-outcome"');
  assert.ok(at >= 0);
  const block = source.slice(at, at + 400);
  assert.doesNotMatch(block, /component|mountId|model|sessionId/u);
});

test("General Configs owns neither compaction nor recovery", () => {
  const host = readFileSync(new URL("../src/components/general-configs.js", import.meta.url), "utf8");
  assert.doesNotMatch(host, /installCompactionRouting|CompactionModelStore|installAgyOverflowRecovery|installAdapterRecovery|spigCompactionBudget/u);
  assert.doesNotMatch(host, /compaction-model\.json/u);
  const rpc = readFileSync(new URL("../src/components/general-configs/rpc.js", import.meta.url), "utf8");
  assert.doesNotMatch(rpc, /compactionGet|compactionSet|ftsSearch/u);
  assert.match(rpc, /"get",/u);
  assert.match(rpc, /"update",/u);
  const searchRpc = readFileSync(new URL("../src/components/session-search/rpc.js", import.meta.url), "utf8");
  assert.match(searchRpc, /spig-search\.scanSession/u, "session search keeps owning content search");
  assert.match(searchRpc, /spig-search\.scanGlobal/u);
});

test("clear persists a tombstone so restarts never reimport legacy", async (t) => {
  const dir = await tempDir(t);
  const legacy = join(dir, "legacy.json");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(legacy, JSON.stringify({ provider: "p", model: "m", scope: "all" }));
  const path = join(dir, "selector.json");
  const warnings = [];
  assert.equal(await migrateOnce(new CompactionSelectorStore(path), {
    toolkitPath: legacy, subscriptionsPath: join(dir, "missing.json"), onWarn: (m) => warnings.push(m),
  }), true);
  assert.deepEqual(new CompactionSelectorStore(path).get(), {
    primary: { provider: "p", model: "m" },
    scope: "all",
  });
  // Second mount: already migrated, legacy ignored.
  const store = new CompactionSelectorStore(path);
  assert.equal(store.exists(), true);
  assert.equal(await migrateOnce(store, { toolkitPath: legacy, onWarn: (m) => warnings.push(m) }), false);
  // Explicit clear persists a tombstone: file stays, choice gone.
  await store.set(null);
  assert.equal(store.exists(), true, "clear keeps a tombstone file");
  assert.equal(new CompactionSelectorStore(path).get(), undefined);
  assert.equal(new CompactionSelectorStore(path).exists(), true);
  // Restart after clear: tombstone counts as migrated, legacy NOT reimported.
  assert.equal(await migrateOnce(new CompactionSelectorStore(path), {
    toolkitPath: legacy, onWarn: (m) => warnings.push(m),
  }), false);
  assert.equal(new CompactionSelectorStore(path).get(), undefined);
  assert.deepEqual(warnings, []);
});

test("corrupted selector file fails closed without throwing or migrating", async (t) => {
  const dir = await tempDir(t);
  const { writeFile } = await import("node:fs/promises");
  const path = join(dir, "selector.json");
  await writeFile(path, "{not json", "utf8");
  const warnings = [];
  assert.equal(new CompactionSelectorStore(path).get(), undefined);
  assert.equal(new CompactionSelectorStore(path).exists(), true);
  assert.equal(await migrateOnce(new CompactionSelectorStore(path), {
    toolkitPath: join(dir, "legacy.json"), onWarn: (m) => warnings.push(m),
  }), false, "a present-but-corrupt file is never overwritten by migration");
  assert.equal(new CompactionSelectorStore(path).get(), undefined);
});

test("mutable set endpoint is owner-only; reads stay open", async (t) => {
  const dir = await tempDir(t);
  const deps = {
    store: new CompactionSelectorStore(join(dir, "s.json")),
    board: createNoticeBoard(),
    llm: fakeLlm,
  };
    const routes = [];
    const ownerPeer = { principal: { kind: "owner" } };
    const connection = {
      browserPeer: ownerPeer,
      fetch: { register: (route) => routes.push(route) },
      admit: () => ({ peer: ownerPeer }),
    };
    const effects = [];
    const ctx = {
      inject: (names, cb) => cb({ get: (key) => (key === "connection" ? connection : undefined), effect: (fn) => effects.push(fn()) }),
    };
    const { registerCompactionRpc } = await import("../src/components/compaction-selector/rpc.js");
    registerCompactionRpc(ctx, deps);
    assert.equal(routes.length, 3);
    const setRoute = routes.find((r) => r.path === "/api/spig-compaction.set");
    const envelope = (method, payload) => ({
      type: "client-request", rpcId: "r1", method, payload,
    });
    // Owner set works.
    const ok = await setRoute.fetch(new Request("http://x/api/spig-compaction.set", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope("spig-compaction.set", { value: { primary: { provider: "deepseek", model: "m1" }, scope: "all" } })),
    }));
    assert.equal((await ok.json()).result.ok, true);
    // Guest set is refused without touching the store.
    connection.admit = () => ({ peer: { principal: { kind: "guest" } } });
    const denied = await setRoute.fetch(new Request("http://x/api/spig-compaction.set", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope("spig-compaction.set", { value: null })),
    }));
    const deniedBody = await denied.json();
    assert.equal(deniedBody.result.ok, false);
    assert.equal(deniedBody.result.error.code, "compaction/forbidden");
    assert.deepEqual(deps.store.get(), { primary: { provider: "deepseek", model: "m1" }, scope: "all" });
    // Reads stay open for non-owners.
    const getRoute = routes.find((r) => r.path === "/api/spig-compaction.get");
    const got = await getRoute.fetch(new Request("http://x/api/spig-compaction.get", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope("spig-compaction.get", {})),
    }));
    assert.equal((await got.json()).result.ok, true);
});

test("real routing confirms onOutcome only after checkpoint and disposes", async () => {
  const hooks = new Map();
  const removed = [];
  const ctx = {
    on: (name, fn) => {
      hooks.set(name, fn);
      return () => {
        hooks.delete(name);
        removed.push(name);
      };
    },
    get: () => undefined,
  };
  const outcomes = [];
  const store = {
    get: () => ({ primary: { provider: "deepseek", model: "m1" }, scope: "all" }),
  };
  const dispose = installCompactionRouting(ctx, { store, onOutcome: (o) => outcomes.push(o) });
  assert.deepEqual([...hooks.keys()], ["agent/pre-step", "session/event", "llm/stream"]);
  const runtime = {
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model };
    },
    async *stream(options) {
      assert.equal(options.provider, "deepseek");
      assert.equal(options.model, "m1");
      assert.equal(options.purpose, "compaction");
      yield { type: "text-delta", index: 0, text: "condensed summary" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "condensed summary" } };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const nextMarker = () => (async function* () { yield { type: "finish", reason: { kind: "stop" }, from: "next" }; })();
  const signal = new AbortController().signal;
  const listener = hooks.get("llm/stream");
  const session = { id: "sess-9" };
  const chunks = [];
  // Non-Antigravity conversation: in scope with no opt-in needed.
  for await (const chunk of listener.call(runtime,
    { provider: "codex", model: "c1", purpose: "compaction", messages: [], sessionId: "sess-9", signal, maxTokens: 4096 },
    nextMarker)) chunks.push(chunk);
  assert.equal(chunks.length, 3, "routed summary streams fully");
  assert.deepEqual(outcomes, [], "bare drain never confirms an outcome");
  hooks.get("session/event")(session, { type: "compaction/summary", data: {} });
  assert.deepEqual(outcomes, [{
    sessionId: "sess-9",
    outcome: "primary",
    reasonCode: "ok",
    model: { provider: "deepseek", model: "m1", effort: "default" },
    failedAttempts: 0,
    sessionEqualsPrimary: false,
  }]);
  dispose();
  assert.equal(hooks.size, 0);
  assert.deepEqual(removed, ["llm/stream", "session/event", "agent/pre-step"]);
});

test("descriptor mount provides spigCompactionBudget and dispose stops sizing", async (t) => {
  const home = await tempDir(t);
  const prevHome = process.env.DSH_HOME;
  const prevDebug = process.env.DSH_AGY_DEBUG;
  process.env.DSH_HOME = home;
  process.env.DSH_AGY_DEBUG = "0";
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevDebug === undefined) delete process.env.DSH_AGY_DEBUG;
    else process.env.DSH_AGY_DEBUG = prevDebug;
  });
  const { compactionSelectorComponent } = await import("../src/components/compaction-selector.js");
  const hooks = new Map();
  const effects = [];
  const provided = new Map();
  const endpoints = [];
  const ownerPeer = { principal: { kind: "owner" } };
  const budgetLlm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 100_000 } }),
  };
  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    get: (key) => (key === "llm" ? budgetLlm : undefined),
    on: (name, fn) => {
      hooks.set(name, fn);
      return () => { hooks.delete(name); };
    },
    reflect: { provide: (name, service) => { provided.set(name, service); } },
    inject: (names, cb) => cb({
      get: (key) => (key === "connection"
        ? { browserPeer: ownerPeer, fetch: { register: route => { endpoints.push(route); return () => {}; } }, admit: () => ({ peer: ownerPeer }) }
        : undefined),
      effect: (fn) => {
        const cleanup = fn();
        if (typeof cleanup === "function") effects.push(cleanup);
      },
    }),
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === "function") effects.push(cleanup);
    },
  };
  // Pre-seed a saved choice with Antigravity opt-in so the mount sizes a real budget.
  const { mkdir, writeFile } = await import("node:fs/promises");
  const selDir = join(home, "plugins", "spig-dsh-toolkit");
  await mkdir(selDir, { recursive: true });
  const saved = { primary: { provider: "deepseek", model: "m1" }, scope: "all", useAntigravity: true };
  await writeFile(join(selDir, "compaction-selector.json"), JSON.stringify({ version: 1, selection: saved }), "utf8");
  const dispose = compactionSelectorComponent.hostPlugin.apply(ctx, {});
  await new Promise((resolve) => setImmediate(resolve));
  const budget = provided.get("spigCompactionBudget");
  assert.ok(budget, "selector publishes the recovery sizing service");
  const signal = new AbortController().signal;
  const bytes = await budget.forSummary(signal);
  // Window 100000 -> share 150000 tokens*bytes, below the 179822 CLI-wire reserve.
  assert.equal(bytes, 150_000, `sized budget fits the CLI ceiling: ${bytes}`);
  assert.ok(hooks.has("llm/stream"), "routing listeners installed");
  const policy = budget.forPrevention();
  assert.equal(policy.thresholdBytes, (180_000 - 4096) * 8);
  policy.report('health-test', 'pressure', 1_500_000, 11);
  policy.report('health-test', 'no-safe-range', 0, 12);
  const stream = hooks.get('llm/stream').call(budgetLlm, {
    provider:'antigravity', model:'neon', sessionId:'health-test', purpose:'compaction', signal,
    messages:[{role:'user',content:[{type:'image',attachment:{attachmentId:'secret'}}]}],
  }, () => assert.fail('native fallback'));
  await assert.rejects(async()=>{for await(const _ of stream) assert.fail('unexpected chunk');},{code:'recovery-failed'});
  const route = endpoints.find(r=>r.path==='/api/spig-compaction.notices');
  const response = await route.fetch(new Request('http://x/api/spig-compaction.notices', {
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({type:'client-request',rpcId:'health',method:'spig-compaction.notices',payload:{sessionId:'health-test'}}),
  }));
  const notices = (await response.json()).result.value.notices;
  assert.equal(notices[0]?.reasonCode, 'pressure');
  assert.equal(notices[0].turn, 11);
  assert.deepEqual(notices[0].health, {bytes: 1_500_000, limit: 16});
  assert.equal(notices[1]?.reasonCode, 'no-safe-range');
  assert.deepEqual(notices[1].health, {calls: 0, limit: 16});
  assert.equal(notices.at(-1)?.reasonCode,'unplannable');
  assert.ok(!JSON.stringify(notices).includes('secret'));
  dispose();
  assert.equal(budget.forPrevention(), undefined, 'unmount also disables preventive pressure');
  assert.equal(await budget.forSummary(undefined), undefined, "unmount stops sizing: toggle off keeps the CLI ceiling");
  assert.equal(hooks.size, 0, "routing listeners disposed");
  const { flushLifecycleLogs } = await import("../components/subscriptions/lib/lifecycle-journal.js");
  await flushLifecycleLogs();
});

test("real Cordis Context mounts routing and dispose removes it", async (t) => {
  const home = await tempDir(t);
  const prevHome = process.env.DSH_HOME;
  const prevDebug = process.env.DSH_AGY_DEBUG;
  process.env.DSH_HOME = home;
  process.env.DSH_AGY_DEBUG = "0";
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevDebug === undefined) delete process.env.DSH_AGY_DEBUG;
    else process.env.DSH_AGY_DEBUG = prevDebug;
  });
  const { Context } = await import("@deepseek-ai/cordis");
  const { compactionSelectorComponent } = await import("../src/components/compaction-selector.js");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const selDir = join(home, "plugins", "spig-dsh-toolkit");
  await mkdir(selDir, { recursive: true });
  const saved = { primary: { provider: "deepseek", model: "m1" }, scope: "all" };
  await writeFile(join(selDir, "compaction-selector.json"), JSON.stringify({ version: 1, selection: saved }), "utf8");
  const ctx = new Context();
  const fiber = ctx.plugin(compactionSelectorComponent.hostPlugin, {});
  await fiber;
  await fiber.dispose?.();
  const { flushLifecycleLogs } = await import("../components/subscriptions/lib/lifecycle-journal.js");
  await flushLifecycleLogs();
});

test("lifecycle fingerprint covers the selector without dropping the old fields", () => {  const fp = computeCodeFingerprint();
  assert.match(fp.compactionSelectorSha256, /^[0-9a-f]{12}$/u);
  assert.match(fp.combined, /^[0-9a-f]{12}$/u);
  assert.match(fp.generalConfigsSha256, /^[0-9a-f]{12}$/u);
  assert.deepEqual(computeCodeFingerprint(), fp);
});

test("BUG-16: a slow validation finishing late never resurrects a superseded compaction selection", async (t) => {
  const dir = await tempDir(t);
  const store = new CompactionSelectorStore(join(dir, "selector.json"));
  const gate = Promise.withResolvers();
  const llm = {
    listProviders: () => [{ id: "deepseek", name: "DeepSeek" }],
    listModels: async () => [{ id: "m1", name: "M1" }],
    resolveModelInfo: () => gate.promise,
  };
  const deps = { store, llm: () => llm };
  const selection = { primary: { provider: "deepseek", model: "m1" }, scope: "all" };
  const slow = dispatchCompactionRpc(deps, "set", { value: selection, includeCatalog: false });
  const clear = await dispatchCompactionRpc(deps, "set", { value: null, includeCatalog: false });
  assert.equal(clear.ok, true);
  assert.equal(store.get(), undefined);
  gate.resolve({ provider: "deepseek", id: "m1", name: "M1" });
  const late = await slow;
  assert.equal(late.ok, true);
  assert.equal(late.value.selection, null);
  assert.equal(store.get(), undefined);
});

for (const abort of [true, false]) test(`committed compaction choice survives a late catalog failure (abort=${abort})`, async t => {
  const path = join(await tempDir(t), 'selector.json');
  const lifetime = new AbortController();
  const store = new CompactionSelectorStore(path, lifetime.signal);
  const set = store.set.bind(store);
  let committed = false;
  store.set = async value => {
    await set(value);
    committed = true;
    if (abort) lifetime.abort();
  };
  const result = await dispatchCompactionRpc({ store, llm() {
    if (committed) throw new Error('catalog unavailable after commit');
  } }, 'set', { value: { primary: { provider: 'deepseek', model: 'm1' }, scope: 'all' } });
  const disk = new CompactionSelectorStore(path).get();
  assert.equal(disk.primary.model, 'm1');
  assert.equal(result.ok, true, result.error?.code);
  assert.deepEqual(result.value.selection, disk);
  assert.deepEqual(result.value.providers, []);
});

for (const failFirst of [false, true]) test(`same-file compaction stores serialize through rename (first fails=${failFirst})`, async t => {
  const dir = await tempDir(t);
  const path = join(dir, 'selector.json');
  const order = [];
  const signal = name => ({ throwIfAborted() {
    order.push(name);
    if (failFirst && name === 'old' && order.filter(x => x === name).length === 2) throw new Error('retired');
  } });
  const old = new CompactionSelectorStore(path, signal('old'));
  const fresh = new CompactionSelectorStore(`${dir}/./selector.json`, signal('fresh'));
  const choice = model => ({ primary: { provider: 'p', model }, scope: 'all' });
  const results = await Promise.allSettled([old.set(choice('A')), fresh.set(choice('B'))]);
  assert.deepEqual(order, ['old', 'old', 'fresh', 'fresh']);
  assert.equal(results[0].status, failFirst ? 'rejected' : 'fulfilled');
  assert.equal(results[1].status, 'fulfilled');
  assert.deepEqual(new CompactionSelectorStore(path).get(), choice('B'));
});

test('independent compaction paths start without waiting on each other', async t => {
  const dir = await tempDir(t);
  const order = [];
  const save = id => new CompactionSelectorStore(join(dir, `${id}.json`), {
    throwIfAborted() { order.push(id); },
  }).set(null);
  await Promise.all([save('one'), save('two')]);
  assert.deepEqual(order.slice(0, 2), ['one', 'two']);
});

test('a queued write cannot outlive its compaction mount', async t => {
  const path = join(await tempDir(t), 'selector.json');
  const lifetime = new AbortController();
  const old = new CompactionSelectorStore(path, lifetime.signal);
  const pending = old.set({ primary: { provider: 'deepseek', model: 'm1' }, scope: 'all' });
  lifetime.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(new CompactionSelectorStore(path).exists(), false);
});

test('a retired compaction mount cannot overwrite the new choice after validation', { timeout: 8000 }, async t => {
  const { compactionSelectorComponent } = await import('../src/components/compaction-selector.js');
  const path = join(await tempDir(t), 'selector.json');
  await new CompactionSelectorStore(path).set(null);
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const mount = llm => {
    const routes = [];
    const peer = { principal: { kind: 'owner' } };
    const connection = { browserPeer: peer, admit: () => ({ peer }), fetch: { register: route => { routes.push(route); } } };
    const ctx = {
      get: key => ({ llm, connection })[key], on: () => () => {}, effect: fn => fn(),
      inject: (_, cb) => cb(ctx),
    };
    const dispose = compactionSelectorComponent.hostPlugin.apply(ctx, { statePath: path });
    const set = async model => {
      const method = 'spig-compaction.set';
      const value = { primary: { provider: 'deepseek', model }, scope: 'all' };
      const route = routes.find(r => r.path === `/api/${method}`);
      const response = await route.fetch(new Request('http://fixture.invalid' + route.path, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method, payload: { value, includeCatalog: false } }),
      }));
      return (await response.json()).result;
    };
    return { dispose, set };
  };
  const old = mount({ ...fakeLlm(), resolveModelInfo() { started.resolve(); return gate.promise; } });
  const slow = old.set('m1');
  await started.promise;
  old.dispose();
  const fresh = mount(fakeLlm());
  t.after(fresh.dispose);
  assert.equal((await fresh.set('m2')).ok, true);
  gate.resolve({ provider: 'deepseek', id: 'm1', name: 'M1' });
  const late = await slow;
  assert.equal(new CompactionSelectorStore(path).get().primary.model, 'm2');
  assert.equal(late.error?.code, 'compaction/cancelled');
});

test("BUG-16: an aborted compaction set reports cancelled and never writes late", async (t) => {
  const dir = await tempDir(t);
  const store = new CompactionSelectorStore(join(dir, "selector.json"));
  const gate = Promise.withResolvers();
  const llm = {
    listProviders: () => [{ id: "deepseek", name: "DeepSeek" }],
    listModels: async () => [{ id: "m1", name: "M1" }],
    resolveModelInfo: () => gate.promise,
  };
  const deps = { store, llm: () => llm };
  const selection = { primary: { provider: "deepseek", model: "m1" }, scope: "all" };
  const controller = new AbortController();
  const task = dispatchCompactionRpc(deps, "set", { value: selection, includeCatalog: false }, controller.signal);
  setTimeout(() => controller.abort(), 20);
  const settled = await Promise.race([
    task,
    new Promise((resolve) => setTimeout(() => resolve("hung"), 1500)),
  ]);
  gate.resolve({ provider: "deepseek", id: "m1", name: "M1" });
  const late = await task;
  assert.notEqual(settled, "hung");
  assert.equal(late.ok, false);
  assert.equal(late.error.code, "compaction/cancelled");
  assert.equal(store.get(), undefined);
});

test("default selector path lives next to the other toolkit stores", () => {
  assert.ok(defaultCompactionSelectorPath((...parts) => parts.join("/")).endsWith("plugins/spig-dsh-toolkit/compaction-selector.json"));
});

test("notice board keeps only a valid turn anchor", () => {
  const board = createNoticeBoard();
  board.push("s", { outcome: "primary", model: "p/m", turn: 7 });
  board.push("s", { outcome: "primary", model: "p/m", turn: "PRIVATE" });
  board.push("s", { outcome: "primary", model: "p/m", turn: -1 });
  board.push("s", { outcome: "primary", model: "p/m" });
  const rows = board.forSession("s");
  assert.equal(rows[0].turn, 7);
  for (const row of rows.slice(1)) assert.equal("turn" in row, false);
});
