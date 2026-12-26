import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const OLD = { provider: "old-provider", model: "old-model", reasoningEffort: "low" };
const NEW = { provider: "new-provider", model: "new-model", reasoningEffort: "xhigh" };

// Faithful fake of DSH AgentModel (@deepseek-ai/dsh-agent): current() prefers the
// recorded selection (pending ?? lastUsed) over AgentOptions; select() appends a
// durable "model/selection" event unless the recorded selection is already equal.
class FakeAgentModel {
  recorded = null;
  appended = [];
  constructor(options = {}) {
    this.options = options;
  }
  current() {
    if (this.recorded !== null) return { ...this.recorded };
    const { provider, model, reasoningEffort } = this.options;
    return provider && model
      ? { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
      : undefined;
  }
  select(selection) {
    const next = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    };
    const prev = this.recorded;
    if (prev && prev.provider === next.provider && prev.model === next.model
      && prev.reasoningEffort === next.reasoningEffort) return;
    this.recorded = next;
    this.appended.push({ ...next });
  }
}

function fakeAgent(id, { createdAt = 100, origin, parentSession, options = OLD, recorded = OLD } = {}) {
  const model = new FakeAgentModel(options);
  if (recorded !== null) model.select(recorded);
  model.appended.length = 0; // seed recorded state without counting it as an append under test
  return {
    id,
    session: {
      header: {
        id,
        createdAt,
        ...(origin === undefined ? {} : { origin }),
        ...(parentSession === undefined ? {} : { parentSession }),
      },
    },
    model,
  };
}

async function fixture(t, { live = [], headers = new Map(), rejectResolve = false } = {}) {
  const { AddressedPendingStore } = await import("../src/components/subagent-selection/addressed.js");
  const directory = await mkdtemp(join(tmpdir(), "spig-subagent-addressed-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pendingPath = join(directory, "addressed-pending.json");
  const pending = new AddressedPendingStore(pendingPath);
  const agentsMap = new Map(live.map((agent) => [agent.id, agent]));
  const calls = { resolve: [], listModels: [], readHeader: 0 };
  const modelsByProvider = new Map([
    [OLD.provider, [{ id: OLD.model }]],
    [NEW.provider, [{ id: NEW.model }]],
  ]);
  const llm = {
    listModels: async (provider) => {
      calls.listModels.push(provider);
      return modelsByProvider.get(provider) ?? [];
    },
    resolveCallConfig: async (config, signal) => {
      signal?.throwIfAborted();
      calls.resolve.push({ ...config });
      if (rejectResolve) throw new Error("adapter secret detail must not leak");
      return config;
    },
  };
  const agents = { get: (id) => agentsMap.get(id) };
  const readHeader = async (sessionId) => {
    calls.readHeader++;
    return headers.get(sessionId) ?? null;
  };
  return { pending, pendingPath, agentsMap, calls, deps: { llm, agents, pending, readHeader } };
}

test("live subagent child: validates then records the new model durably without touching its parent", async (t) => {
  const parent = fakeAgent("root-1", { createdAt: 10 });
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const { pending, calls, deps } = await fixture(t, { live: [parent, child] });

  const result = await changeAddressedModel(deps, "child-1", NEW);

  assert.deepEqual(result, {
    sessionId: "child-1",
    createdAt: 20,
    selection: NEW,
    previous: OLD,
    applied: "live",
    pendingCleared: true,
  });
  // Real persistent + in-memory effect: one model/selection append, current() now NEW.
  assert.deepEqual(child.model.appended, [NEW]);
  assert.deepEqual(child.model.current(), NEW);
  // Parent untouched.
  assert.deepEqual(parent.model.appended, []);
  assert.deepEqual(parent.model.current(), OLD);
  // Validation happened; cold header reader was not needed for a live agent.
  assert.deepEqual(calls.listModels, [NEW.provider]);
  assert.deepEqual(calls.resolve, [NEW]);
  assert.equal(calls.readHeader, 0);
  // No stale pending left behind for this live change.
  assert.equal(pending.getPending("child-1", 20), null);
});

test("cold subagent child: parks the choice in a reloadable sidecar without activating the session", async (t) => {
  const { changeAddressedModel, AddressedPendingStore } = await import("../src/components/subagent-selection/addressed.js");
  const headers = new Map([["child-cold", { id: "child-cold", createdAt: 30, origin: "subagent", parentSession: "root-1" }]]);
  const { pending, pendingPath, calls, deps } = await fixture(t, { headers });
  let resumes = 0;
  deps.agents.resume = () => { resumes++; throw new Error("must not activate a cold session"); };

  const result = await changeAddressedModel(deps, "child-cold", NEW);

  assert.deepEqual(result, {
    sessionId: "child-cold",
    createdAt: 30,
    selection: NEW,
    previous: null,
    applied: "pending",
    pendingCleared: false,
  });
  assert.equal(calls.readHeader, 1);
  assert.equal(resumes, 0);
  assert.deepEqual(pending.getPending("child-cold", 30), NEW);
  // Survives a restart: a fresh store over the same sidecar sees the same pending choice.
  const restored = new AddressedPendingStore(pendingPath);
  assert.deepEqual(restored.getPending("child-cold", 30), NEW);
  assert.equal(restored.getPending("child-cold", 31), null);
});

test('a resume during sidecar commit receives the choice immediately', async t => {
  const { changeAddressedModel } = await import('../src/components/subagent-selection/addressed.js');
  const child = fakeAgent('race', { origin: 'subagent', parentSession: 'root' });
  const { deps, agentsMap, pending } = await fixture(t, { headers: new Map([[child.id, child.session.header]]) });
  const save = pending.setPending.bind(pending);
  pending.setPending = async (...args) => { agentsMap.set(child.id, child); return save(...args); };
  const result = await changeAddressedModel(deps, child.id, NEW);
  assert.equal(result.applied, 'live');
  assert.deepEqual(child.model.current(), NEW);
  assert.equal(pending.getPending(child.id, 100), null);
});

test("cold root session: the same pending path applies (roots are supported too)", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const headers = new Map([["root-cold", { id: "root-cold", createdAt: 5 }]]);
  const { pending, deps } = await fixture(t, { headers });

  const result = await changeAddressedModel(deps, "root-cold", NEW);

  assert.equal(result.applied, "pending");
  assert.equal(result.createdAt, 5);
  assert.deepEqual(pending.getPending("root-cold", 5), NEW);
});

test("live root session: records durably like any other live session", async (t) => {
  const root = fakeAgent("root-live", { createdAt: 7 });
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const { deps } = await fixture(t, { live: [root] });

  const result = await changeAddressedModel(deps, "root-live", NEW);

  assert.equal(result.applied, "live");
  assert.deepEqual(root.model.appended, [NEW]);
  assert.deepEqual(root.model.current(), NEW);
});

test("applyPendingOnCreated applies a parked choice only on resume, then clears it", async (t) => {
  const { applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const { pending, deps } = await fixture(t);
  await pending.setPending({ sessionId: "child-9", createdAt: 40 }, NEW);
  const resumed = fakeAgent("child-9", { createdAt: 40, origin: "subagent", parentSession: "root-1" });

  // Startup creations keep their existing runtime path: no sidecar application.
  const startup = await applyPendingOnCreated({ pending }, { agent: resumed, source: "startup" });
  assert.deepEqual(startup, { applied: false, reason: "source" });
  assert.deepEqual(resumed.model.appended, []);
  assert.deepEqual(pending.getPending("child-9", 40), NEW);

  const applied = await applyPendingOnCreated({ pending }, { agent: resumed, source: "resume" });
  assert.deepEqual(applied, {
    applied: true,
    sessionId: "child-9",
    createdAt: 40,
    selection: NEW,
    previous: OLD,
    pendingCleared: true,
  });
  assert.deepEqual(resumed.model.appended, [NEW]);
  assert.deepEqual(resumed.model.current(), NEW);
  assert.equal(pending.getPending("child-9", 40), null);
  assert.equal(deps.pending, pending);
});

test("applyPendingOnCreated never steals a choice parked for a different createdAt, and missing pending is a no-op", async (t) => {
  const { applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const { pending } = await fixture(t);
  await pending.setPending({ sessionId: "child-9", createdAt: 40 }, NEW);
  const otherIncarnation = fakeAgent("child-9", { createdAt: 41, origin: "subagent", parentSession: "root-1" });

  const mismatched = await applyPendingOnCreated({ pending }, { agent: otherIncarnation, source: "resume" });
  assert.deepEqual(mismatched, { applied: false, reason: "none" });
  assert.deepEqual(otherIncarnation.model.appended, []);
  assert.deepEqual(pending.getPending("child-9", 40), NEW);

  const empty = await applyPendingOnCreated({ pending }, { agent: fakeAgent("nobody", { createdAt: 1 }), source: "resume" });
  assert.deepEqual(empty, { applied: false, reason: "none" });
});

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

test("validation failures happen before any effect and never leak adapter details", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { calls, pending, deps } = await fixture(t, { live: [child] });

  await rejectsCode(
    changeAddressedModel(deps, "child-1", { provider: NEW.provider, model: "ghost-model" }),
    "spig-subagent/model-unavailable",
  );
  assert.equal(calls.resolve.length, 0);

  for (const bad of [
    null,
    { provider: NEW.provider },
    { ...NEW, temperature: 1 },
    { provider: " ", model: NEW.model },
  ]) {
    await rejectsCode(changeAddressedModel(deps, "child-1", bad), "spig-subagent/bad-request");
  }
  for (const badId of ["", "has\0nul", 42]) {
    await rejectsCode(changeAddressedModel(deps, badId, NEW), "spig-subagent/bad-request");
  }
  assert.deepEqual(child.model.appended, []);
  assert.deepEqual(child.model.current(), OLD);
  assert.equal(pending.getPending("child-1", 20), null);

  const failing = fakeAgent("child-2", { createdAt: 21, origin: "subagent", parentSession: "root-1" });
  const badRoute = await fixture(t, { live: [failing], rejectResolve: true });
  await assert.rejects(changeAddressedModel(badRoute.deps, "child-2", NEW), (error) => {
    assert.equal(error.code, "spig-subagent/route-invalid");
    assert.ok(!error.message.includes("secret"));
    return true;
  });
  assert.deepEqual(failing.model.appended, []);
  assert.deepEqual(failing.model.current(), OLD);
});

test("cold failures park nothing: not found, unreadable header, invalid createdAt, mismatched header", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const headers = new Map([
    ["bad-date", { id: "bad-date", createdAt: -1 }],
    ["float-date", { id: "float-date", createdAt: 1.5 }],
    ["wrong-id", { id: "someone-else", createdAt: 3 }],
  ]);
  const { pending, deps } = await fixture(t, { headers });

  await rejectsCode(changeAddressedModel(deps, "missing", NEW), "spig-subagent/session-not-found");
  await rejectsCode(changeAddressedModel(deps, "bad-date", NEW), "spig-subagent/session-invalid");
  await rejectsCode(changeAddressedModel(deps, "float-date", NEW), "spig-subagent/session-invalid");
  await rejectsCode(changeAddressedModel(deps, "wrong-id", NEW), "spig-subagent/session-not-found");
  assert.equal(pending.getPending("bad-date", 0), null);

  const noReader = { ...deps };
  delete noReader.readHeader;
  await rejectsCode(changeAddressedModel(noReader, "missing", NEW), "spig-subagent/session-cold-unavailable");

  const throwing = { ...deps, readHeader: async () => { throw new Error("SESSION_QUERY_SESSION_NOT_FOUND"); } };
  await rejectsCode(changeAddressedModel(throwing, "missing", NEW), "spig-subagent/session-cold-unavailable");
});

test("abort is honoured before validation and while reading a cold header, with no effect", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { calls, pending, deps } = await fixture(t, { live: [child] });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(changeAddressedModel(deps, "child-1", NEW, controller.signal), (error) => error.name === "AbortError");
  assert.equal(calls.resolve.length, 0);
  assert.deepEqual(child.model.appended, []);

  const midRead = new AbortController();
  const cold = { ...deps, readHeader: async () => { midRead.abort(); return { id: "child-cold", createdAt: 30 }; } };
  await assert.rejects(changeAddressedModel(cold, "child-cold", NEW, midRead.signal), (error) => error.name === "AbortError");
  assert.equal(pending.getPending("child-cold", 30), null);
});

test("an abort landing during the synchronous live select does not undo the recorded choice", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { deps } = await fixture(t, { live: [child] });
  const controller = new AbortController();
  const original = child.model.select.bind(child.model);
  child.model.select = (selection) => { original(selection); controller.abort(); };

  const result = await changeAddressedModel(deps, "child-1", NEW, controller.signal);

  assert.equal(result.applied, "live");
  assert.deepEqual(child.model.current(), NEW);
  assert.deepEqual(child.model.appended, [NEW]);
});

test("same recorded selection is a durable no-op, but pinning over an options fallback still records", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const recorded = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const unrecorded = fakeAgent("child-2", { createdAt: 21, origin: "subagent", parentSession: "root-1", recorded: null });
  const { deps } = await fixture(t, { live: [recorded, unrecorded] });

  const same = await changeAddressedModel(deps, "child-1", OLD);
  assert.equal(same.applied, "live");
  assert.deepEqual(same.previous, OLD);
  assert.deepEqual(recorded.model.appended, []);

  const pinned = await changeAddressedModel(deps, "child-2", OLD);
  assert.deepEqual(pinned.previous, OLD);
  assert.deepEqual(unrecorded.model.appended, [OLD]);
});

test("live change durably tombstones the parked row when sidecar clear fails (BUG-15)", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { pending, pendingPath, deps } = await fixture(t, { live: [child] });
  await pending.setPending({ sessionId: "child-1", createdAt: 20 }, OLD);
  pending.clearPending = async () => { throw new Error("disk stuck"); };

  const result = await changeAddressedModel(deps, "child-1", NEW);

  assert.equal(result.applied, "live");
  // The row was not deleted (clear keeps failing) but is durably superseded:
  // pendingCleared stays false while getPending reports no live intent.
  assert.equal(result.pendingCleared, false);
  assert.deepEqual(child.model.current(), NEW);
  assert.equal(pending.getPending("child-1", 20), null);
  assert.equal(pending.getPendingEntry("child-1", 20)?.superseded, true);
  // The tombstone survives a fresh store instance (process restart).
  const { AddressedPendingStore } = await import("../src/components/subagent-selection/addressed.js");
  const restarted = new AddressedPendingStore(pendingPath);
  assert.equal(restarted.getPending("child-1", 20), null);
  assert.equal(restarted.getPendingEntry("child-1", 20)?.superseded, true);
});

test("applyPendingOnCreated reports abort, invalid header and select failures without throwing or losing the pending choice", async (t) => {
  const { applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const { pending } = await fixture(t);
  await pending.setPending({ sessionId: "child-9", createdAt: 40 }, NEW);
  const resumed = fakeAgent("child-9", { createdAt: 40, origin: "subagent", parentSession: "root-1" });

  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(
    await applyPendingOnCreated({ pending }, { agent: resumed, source: "resume", signal: controller.signal }),
    { applied: false, reason: "aborted" },
  );

  const broken = fakeAgent("child-9", { createdAt: 40, origin: "subagent", parentSession: "root-1" });
  broken.model.select = () => { throw new Error("append broken"); };
  assert.deepEqual(
    await applyPendingOnCreated({ pending }, { agent: broken, source: "resume" }),
    { applied: false, reason: "select-failed" },
  );
  assert.deepEqual(pending.getPending("child-9", 40), NEW);

  const noDate = fakeAgent("child-9", { createdAt: -1, origin: "subagent", parentSession: "root-1" });
  assert.deepEqual(
    await applyPendingOnCreated({ pending }, { agent: noDate, source: "resume" }),
    { applied: false, reason: "invalid-header" },
  );
  const mismatched = fakeAgent("child-9", { createdAt: 40, origin: "subagent", parentSession: "root-1" });
  mismatched.session.header.id = "other";
  assert.deepEqual(
    await applyPendingOnCreated({ pending }, { agent: mismatched, source: "resume" }),
    { applied: false, reason: "invalid-header" },
  );
  assert.deepEqual(resumed.model.appended, []);
});

test("sidecar: detached copies, overwrite per incarnation, serialized concurrent writes, strict load", async (t) => {
  const { AddressedPendingStore } = await import("../src/components/subagent-selection/addressed.js");
  const { pending, pendingPath } = await fixture(t);
  const alt = { provider: OLD.provider, model: OLD.model };

  const stored = await pending.setPending({ sessionId: "s1", createdAt: 10 }, NEW);
  stored.model = "tampered";
  assert.deepEqual(pending.getPending("s1", 10), NEW);

  await pending.setPending({ sessionId: "s1", createdAt: 10 }, alt);
  await pending.setPending({ sessionId: "s1", createdAt: 11 }, NEW);
  assert.deepEqual(pending.getPending("s1", 10), alt);
  assert.deepEqual(pending.getPending("s1", 11), NEW);

  await Promise.all([
    pending.setPending({ sessionId: "s2", createdAt: 12 }, NEW),
    pending.setPending({ sessionId: "s3", createdAt: 13 }, alt),
    pending.setPending({ sessionId: "s2", createdAt: 12 }, { ...NEW, reasoningEffort: "low" }),
  ]);
  const restored = new AddressedPendingStore(pendingPath);
  assert.deepEqual(restored.getPending("s1", 10), alt);
  assert.deepEqual(restored.getPending("s2", 12), { ...NEW, reasoningEffort: "low" });
  assert.deepEqual(restored.getPending("s3", 13), alt);

  assert.equal(await restored.clearPending({ sessionId: "s1", createdAt: 10 }), true);
  assert.equal(await restored.clearPending({ sessionId: "s1", createdAt: 10 }), false);
  const afterClear = new AddressedPendingStore(pendingPath);
  assert.equal(afterClear.getPending("s1", 10), null);
  assert.deepEqual(afterClear.getPending("s1", 11), NEW);

  await rejectsCode(pending.setPending({ sessionId: "s1", createdAt: -1 }, NEW), "spig-subagent/bad-request");
  await rejectsCode(pending.setPending({ sessionId: "s1", createdAt: 10 }, null), "spig-subagent/bad-request");

  await writeFile(pendingPath, "not json{{\n");
  assert.throws(() => new AddressedPendingStore(pendingPath));
  await writeFile(pendingPath, JSON.stringify({ version: 99, pending: [] }) + "\n");
  assert.throws(() => new AddressedPendingStore(pendingPath), /Unsupported addressed/);
  await writeFile(pendingPath, JSON.stringify({ version: 1, pending: [["s1", -1, NEW]] }) + "\n");
  assert.throws(() => new AddressedPendingStore(pendingPath), /Invalid addressed pending/);
});

test("BUG-15: a stale pending entry left by a failing clear never overwrites the live selection on resume", async (t) => {
  const { changeAddressedModel, applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { pending, deps } = await fixture(t, { live: [child] });
  await pending.setPending({ sessionId: "child-1", createdAt: 20 }, OLD);
  pending.clearPending = async () => { throw new Error("disk stuck"); };

  const result = await changeAddressedModel(deps, "child-1", NEW);
  assert.equal(result.applied, "live");
  assert.equal(result.pendingCleared, false);
  assert.deepEqual(child.model.current(), NEW);

  const resumed = await applyPendingOnCreated({ pending }, { agent: child, source: "resume" });
  assert.equal(resumed.applied, false);
  assert.deepEqual(child.model.current(), NEW);
  assert.deepEqual(child.model.appended, [NEW]);

  // A later independent picker choice must not be reverted by the stale entry either.
  const third = { provider: "third-provider", model: "third-model" };
  child.model.select(third);
  await applyPendingOnCreated({ pending }, { agent: child, source: "resume" });
  assert.deepEqual(child.model.current(), third);
});

test("BUG-15: a fresh cold park after a tombstone is a new intent and still applies on resume", async (t) => {
  const { changeAddressedModel, applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const header = { id: "child-1", createdAt: 20, origin: "subagent", parentSession: "root-1" };
  const { pending, deps, agentsMap } = await fixture(t, { live: [child], headers: new Map([["child-1", header]]) });
  await pending.setPending({ sessionId: "child-1", createdAt: 20 }, OLD);
  pending.clearPending = async () => { throw new Error("disk stuck"); };
  await changeAddressedModel(deps, "child-1", NEW);
  assert.deepEqual(child.model.current(), NEW);

  // The child goes cold and the user explicitly parks OLD again: fresh intent.
  agentsMap.delete("child-1");
  const parked = await changeAddressedModel(deps, "child-1", OLD);
  assert.equal(parked.applied, "pending");
  agentsMap.set("child-1", child);
  const resumed = await applyPendingOnCreated({ pending }, { agent: child, source: "resume" });
  assert.equal(resumed.applied, true);
  assert.deepEqual(child.model.current(), OLD);
});

test("BUG-09: addressed validation settles promptly on abort even when the adapter ignores the signal", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { deps } = await fixture(t, { live: [child] });
  const gate = Promise.withResolvers();
  deps.llm.resolveCallConfig = () => gate.promise; // never settles, ignores signal
  const controller = new AbortController();
  const task = changeAddressedModel(deps, "child-1", NEW, controller.signal).then(
    () => "resolved",
    () => "rejected",
  );
  setTimeout(() => controller.abort(), 20);
  const outcome = await Promise.race([
    task,
    new Promise((resolve) => setTimeout(() => resolve("hung"), 600)),
  ]);
  gate.resolve({});
  assert.equal(outcome, "rejected");
  assert.deepEqual(child.model.current(), OLD);
  assert.deepEqual(child.model.appended, []);
});

test("BUG-09: an aborted switch validation settles and does not poison the switch queue", async (t) => {
  const { createModelSwitch } = await import("../src/components/subagent-selection/switch.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { pending } = await fixture(t, { live: [child] });
  const header = child.session.header;
  const services = {
    agents: { get: (id) => (id === "child-1" ? child : undefined) },
    sessionQuery: {
      listSessions: async () => [{ header }],
      observeSession: async () => ({ projections: { values: { modelSelection: { lastUsed: OLD } } }, [Symbol.dispose]() {} }),
    },
    workspaceRegistry: { archivedSessionIds: [] },
    sessionProjections: { snapshot: () => ({ values: { modelSelection: {} } }) },
  };
  const ctx = { get: (name) => services[name] };
  const gate = Promise.withResolvers();
  let validateImpl = () => gate.promise; // hangs, ignores signal
  const switchModel = createModelSwitch(ctx, pending, (to, signal) => validateImpl(to, signal));

  const controller = new AbortController();
  const task = switchModel({ sessionId: "child-1", scope: "self", to: NEW, token: "apply" }, controller.signal).then(
    () => "resolved",
    () => "rejected",
  );
  setTimeout(() => controller.abort(), 20);
  const outcome = await Promise.race([
    task,
    new Promise((resolve) => setTimeout(() => resolve("hung"), 600)),
  ]);
  gate.resolve({});
  assert.equal(outcome, "rejected");
  assert.deepEqual(child.model.current(), OLD);

  // The queue must still serve the next call.
  validateImpl = async () => {};
  const preview = await switchModel({ sessionId: "child-1", scope: "self", to: NEW }, new AbortController().signal);
  assert.equal(preview.count, 1);
  assert.equal(typeof preview.token, "string");
});

test("BUG-15 durable: baseline mismatch is not re-applied after a restart (fresh store instance)", async (t) => {
  const { AddressedPendingStore, applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { pending, pendingPath } = await fixture(t, { live: [child] });
  // Parked while the recorded selection was OLD.
  await pending.setPending({ sessionId: "child-1", createdAt: 20 }, NEW, undefined, OLD);
  // An external pick lands before the resume.
  const third = { provider: "third-provider", model: "third-model" };
  child.model.select(third);
  child.model.appended.length = 0;

  const restarted = new AddressedPendingStore(pendingPath);
  const resumed = await applyPendingOnCreated({ pending: restarted }, { agent: child, source: "resume" });

  assert.equal(resumed.applied, false);
  assert.equal(resumed.reason, "superseded");
  assert.deepEqual(child.model.current(), third);
  assert.deepEqual(child.model.appended, []);
  assert.equal(restarted.getPending("child-1", 20), null);
});

test("BUG-15 durable: baseline match still applies after a restart (fresh store instance)", async (t) => {
  const { AddressedPendingStore, applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { pending, pendingPath } = await fixture(t, { live: [child] });
  await pending.setPending({ sessionId: "child-1", createdAt: 20 }, NEW, undefined, OLD);

  const restarted = new AddressedPendingStore(pendingPath);
  const resumed = await applyPendingOnCreated({ pending: restarted }, { agent: child, source: "resume" });

  assert.equal(resumed.applied, true);
  assert.deepEqual(child.model.current(), NEW);
  assert.deepEqual(child.model.appended, [NEW]);
});

test("BUG-15: live apply refuses cleanly when the parked row cannot be durably retired", async (t) => {
  const { changeAddressedModel } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { pending, deps } = await fixture(t, { live: [child] });
  await pending.setPending({ sessionId: "child-1", createdAt: 20 }, OLD);
  pending.clearPending = async () => { throw new Error("disk stuck"); };
  pending.supersedePending = async () => { throw new Error("disk stuck"); };

  await rejectsCode(changeAddressedModel(deps, "child-1", NEW), "spig-subagent/pending-invalidation-failed");
  assert.deepEqual(child.model.current(), OLD);
  assert.deepEqual(child.model.appended, []);
});

test("BUG-15: re-park after a tombstone wins over the tombstone on a fresh store instance", async (t) => {
  const { AddressedPendingStore, changeAddressedModel, applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { pending, pendingPath, deps } = await fixture(t, { live: [child] });
  await pending.setPending({ sessionId: "child-1", createdAt: 20 }, OLD);
  pending.clearPending = async () => { throw new Error("disk stuck"); };
  await changeAddressedModel(deps, "child-1", NEW);
  assert.equal(pending.getPendingEntry("child-1", 20)?.superseded, true);

  const restarted = new AddressedPendingStore(pendingPath);
  // Explicit re-park (fresh intent) with the then-current baseline NEW.
  await restarted.setPending({ sessionId: "child-1", createdAt: 20 }, OLD, undefined, NEW);
  assert.deepEqual(restarted.getPending("child-1", 20), OLD);

  const resumed = await applyPendingOnCreated({ pending: restarted }, { agent: child, source: "resume" });
  assert.equal(resumed.applied, true);
  assert.deepEqual(child.model.current(), OLD);
});

test("BUG-15 compat: a v1 sidecar file loads with unknown baseline and still applies", async (t) => {
  const { AddressedPendingStore, applyPendingOnCreated } = await import("../src/components/subagent-selection/addressed.js");
  const child = fakeAgent("child-1", { createdAt: 20, origin: "subagent", parentSession: "root-1" });
  const { pendingPath } = await fixture(t, { live: [child] });
  await writeFile(pendingPath, JSON.stringify({ version: 1, pending: [["child-1", 20, NEW]] }) + "\n");

  const store = new AddressedPendingStore(pendingPath);
  assert.deepEqual(store.getPending("child-1", 20), NEW);
  const entry = store.getPendingEntry("child-1", 20);
  assert.equal(entry.baseKnown, false);
  assert.equal(entry.superseded, false);

  const resumed = await applyPendingOnCreated({ pending: store }, { agent: child, source: "resume" });
  assert.equal(resumed.applied, true);
  assert.deepEqual(child.model.current(), NEW);
});
