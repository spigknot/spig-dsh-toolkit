import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const source = new URL("../src/client/subagent-selection-client.js", import.meta.url);
function client() {
  assert.ok(existsSync(source), "the inline subagent selection factory is not implemented");
  const factory = new Function(`${readFileSync(source, "utf8")}\nreturn createSubagentSelectionClient;`)();
  return factory(() => { throw new Error("store tests must not load React"); });
}

test('native picker saves through the subagent preference and only confirms committed choices', async () => {
  const { nativePickerSelection } = client();
  const calls = [];
  assert.deepEqual(await nativePickerSelection({ set: async selection => { calls.push(selection); return true; } }, { provider: 'p', model: 'm', reasoningEffort: 'low' }), { ok: true });
  assert.deepEqual(calls, [{ provider: 'p', model: 'm', reasoningEffort: 'low' }]);
  assert.equal(await nativePickerSelection({ set: async () => false }, calls[0]), undefined);
});

const mainRoute = { provider: "deepseek-account", model: "deepseek-v4-pro" };
const childRoute = { provider: "codex", model: "account:a/gpt-5", reasoningEffort: "xhigh" };
const groups = [{ id: "codex", name: "ChatGPT (Codex)", models: [{
  id: childRoute.model, name: "Conta A · GPT-5", reasoning: {
    efforts: [{ id: "low", name: "Low" }, { id: "xhigh", name: "Extra high" }], defaultEffort: "low",
  },
}] }];

function observable(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    publish(next) { value = next; for (const fn of listeners) fn(); },
    listeners,
  };
}

function context(services) {
  const events = new Map();
  return {
    get: name => services[name],
    on(name, fn) {
      if (!events.has(name)) events.set(name, new Set());
      events.get(name).add(fn);
      return () => events.get(name).delete(fn);
    },
    emit(name, ...args) { for (const fn of events.get(name) ?? []) fn(...args); },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((success, failure) => { resolve = success; reject = failure; });
  return { promise, resolve, reject };
}

const ok = (value) => ({ ok: true, value });

// These tests execute the same runtime factories bundled into the real client,
// replacing only the transport and the readable face of Cordis services.
test("exposes the exact live chat catalog without inheriting chat pending or errors", async () => {
  const { createCatalogSource, mainSessionId } = client();
  assert.equal(mainSessionId({ byId: {
    hidden: { id: "hidden", retainedBy: { sidebar: 1 } },
    visible: { id: "visible", retainedBy: { mainView: 1 } },
  } }), "visible");
  assert.equal(mainSessionId({ byId: {} }), undefined);

  const failures = [{ id: "grok", name: "Grok", message: "Signed out" }];
  const state = { groups, failures, current: mainRoute, pending: childRoute, status: "selecting", error: "chat only" };
  const store = observable(state);
  const ctx = context({ modelDirectories: { directoryFor(id) {
    assert.equal(id, "visible");
    return { store, load: async () => store.getSnapshot(), select() { assert.fail("must not change the main session"); } };
  } } });
  const catalog = createCatalogSource(ctx, "visible");
  const stop = catalog.start();
  await catalog.load();
  assert.equal(catalog.getSnapshot().groups, groups);
  assert.equal(catalog.getSnapshot().failures, failures);
  assert.deepEqual(catalog.getSnapshot().current, mainRoute);
  assert.equal(catalog.getSnapshot().status, "ready");
  assert.equal(catalog.getSnapshot().error, null);
  store.publish({ ...state, groups: [], current: childRoute });
  assert.deepEqual(catalog.getSnapshot().groups, []);
  assert.deepEqual(catalog.getSnapshot().current, childRoute);
  stop();
  assert.equal(store.listeners.size, 0);
});

test("falls back to the exact Host catalogue and the live main-model projection with no chat binding", async () => {
  const { createCatalogSource } = client();
  let calls = 0;
  const projection = observable({ next: mainRoute });
  const llmEvents = context({});
  const ctx = context({
    modelDirectories: { directoryFor() { throw new Error("binding was disposed"); } },
    "remote.session": { async modelCatalog(...args) {
      assert.deepEqual(args, []);
      calls++;
      return ok({ groups, failures: [], default: childRoute });
    } },
    remote: { $on: llmEvents.on },
    sessions: { binding: () => ({ session: { projections: { faceOf: (key) => {
      assert.equal(key, "modelSelection");
      return projection;
    } } } }) },
  });
  const catalogue = createCatalogSource(ctx, "main");
  const stop = catalogue.start();
  await catalogue.load();
  assert.equal(catalogue.getSnapshot().groups, groups);
  assert.deepEqual(catalogue.getSnapshot().current, mainRoute, "session selection has priority over deployment default for display");
  assert.equal(calls, 1);
  projection.publish({ next: null });
  assert.deepEqual(catalogue.getSnapshot().current, childRoute);
  llmEvents.emit("llm/models-updated");
  await catalogue.load();
  assert.equal(calls, 2, "the official forwarded refresh event refreshes the fallback source");
  stop();
  assert.equal(projection.listeners.size, 0);

  const detached = createCatalogSource(context({ "remote.session": { modelCatalog: async () => ok({ groups, default: mainRoute }) } }), "unbound");
  const detach = detached.start();
  await detached.load();
  assert.equal(detached.getSnapshot().groups, groups);
  assert.equal(detached.getSnapshot().current, null, "deployment default must not be mislabeled as a cold root session's current choice");
  detach();
});

test('OFF then ON clears cached preferences without bypassing an in-flight write', async () => {
  const code = readFileSync(source, 'utf8').replace('return { inject: ["slots", "connection", "locale"], apply, Section', 'return { preferencesFor, inject: ["slots", "connection", "locale"], apply, Section');
  const mod = new Function(`${code}\nreturn createSubagentSelectionClient;`)()(() => ({}));
  const pending = deferred();
  let reads = 0;
  const connection = { rpc: { async call(_, method) {
    if (method === 'spig-subagent.set') return pending.promise;
    return ok({ selection: ++reads === 1 ? mainRoute : childRoute });
  } } };
  const cleanup = [];
  const mount = () => {
    mod.apply({ get: () => connection, locale: { register() {}, bind() {} }, effect(fn) { const off = fn(); if (off) cleanup.push(off); } }, { registerSettingsTab() {} });
    return mod.preferencesFor(connection).forSession('A');
  };
  const first = mount();
  await first.reload();
  const write = first.set(childRoute);
  while (cleanup.length) cleanup.pop()();
  const current = mount();
  assert.equal(current.getSnapshot().loaded, false);
  const refresh = current.reload();
  assert.equal(reads, 1);
  pending.resolve(ok({ selection: childRoute }));
  await Promise.all([write, refresh]);
  assert.equal(reads, 2);
  assert.deepEqual(current.getSnapshot().selection, childRoute);
  while (cleanup.length) cleanup.pop()();
});

test("coalesces a slider burst into the latest write without blocking another session", async () => {
  const { createPreferenceStore } = client();
  const calls = [];
  const connection = { rpc: { async call(channel, method, payload) {
    assert.equal(channel, "/api");
    if (method === "spig-subagent.get") return ok({ selection: null });
    assert.equal(method, "spig-subagent.set");
    const request = deferred();
    calls.push({ payload, request });
    return request.promise;
  } } };
  const service = createPreferenceStore(connection);
  const a = service.forSession("A");
  const b = service.forSession("B");
  await Promise.all([a.reload(), b.reload()]);
  const firstRoute = { ...childRoute, reasoningEffort: "low" };
  const first = a.set(firstRoute);
  const superseded = a.set(null);
  const last = a.set(childRoute);
  const other = b.set(mainRoute);
  assert.equal(await superseded, false);
  assert.deepEqual(calls.map(call => call.payload), [
    { sessionId: "A", expectedRootSessionId: "A", selection: firstRoute }, { sessionId: "B", expectedRootSessionId: "B", selection: mainRoute },
  ]);
  assert.deepEqual(a.getSnapshot().pending, childRoute);
  assert.deepEqual(b.getSnapshot().pending, mainRoute);

  calls[1].request.resolve(ok({ selection: mainRoute }));
  assert.equal(await other, true);
  calls[0].request.resolve(ok({ selection: firstRoute }));
  assert.equal(await first, true);
  assert.equal(a.getSnapshot().saving, true);
  assert.deepEqual(calls[2].payload, { sessionId: "A", expectedRootSessionId: "A", selection: childRoute });
  calls[2].request.resolve(ok({ selection: childRoute }));
  assert.equal(await last, true);
  assert.deepEqual(a.getSnapshot().selection, childRoute);
  assert.deepEqual(b.getSnapshot().selection, mainRoute);
  assert.equal(a.getSnapshot().saving, false);
});

test("serializes writes for the same root even after navigating from the chat to its child", async () => {
  const { createPreferenceStore } = client();
  const calls = [];
  const connection = { rpc: { async call(_channel, method, payload) {
    if (method === "spig-subagent.get") return ok({ selection: null, rootSessionId: "root" });
    const request = deferred();
    calls.push({ request, payload });
    return request.promise;
  } } };
  const store = createPreferenceStore(connection);
  const root = store.forSession("root");
  const child = store.forSession("child");
  await Promise.all([root.reload(), child.reload()]);
  const first = root.set(mainRoute);
  const last = child.set(childRoute);
  assert.equal(calls.length, 1, "the child and root share one effective preference");
  assert.deepEqual(child.getSnapshot().pending, childRoute);
  calls[0].request.resolve(ok({ rootSessionId: "root", selection: mainRoute }));
  assert.equal(await first, true);
  assert.deepEqual(calls[1].payload, { sessionId: "child", expectedRootSessionId: "root", selection: childRoute });
  calls[1].request.resolve(ok({ rootSessionId: "root", selection: childRoute }));
  assert.equal(await last, true);
  assert.deepEqual(root.getSnapshot().selection, childRoute);
  assert.deepEqual(child.getSnapshot().selection, childRoute);
});

test("rejects stale read snapshots and can clear immediately after a successful save", async () => {
  const { createPreferenceStore } = client();
  const stale = deferred();
  let reads = 0;
  const writes = [];
  const connection = { rpc: { async call(_channel, method, payload) {
    if (method === "spig-subagent.get") return ++reads === 1 ? ok({ selection: null }) : stale.promise;
    writes.push(payload);
    return ok({ selection: payload.selection });
  } } };
  const session = createPreferenceStore(connection).forSession("A");
  await session.reload();
  const obsolete = session.reload();
  assert.equal(await session.set(childRoute), true);
  const clearing = session.set(null);
  assert.equal(writes.length, 2, "a new intent written immediately after settlement must not be stranded");
  assert.equal(await clearing, true);
  stale.resolve(ok({ selection: mainRoute }));
  await obsolete;
  assert.equal(session.getSnapshot().selection, null);
  assert.equal(session.getSnapshot().loading, false);
});

test("the slider receives only the session override or inherited display, never chat write state", () => {
  const { sliderState } = client();
  const inherited = { groups, current: mainRoute, status: "ready", pending: childRoute };
  const view = sliderState(inherited, { selection: null, supported: true, loaded: true });
  assert.deepEqual(view.current, mainRoute);
  assert.equal(view.pending, null);
  assert.equal(view.groups, groups);
  assert.equal(view.status, "ready");

  const saving = sliderState(inherited, { selection: mainRoute, pending: childRoute, saving: true, supported: true, loaded: true });
  assert.deepEqual(saving.current, childRoute, "effort can be changed immediately on the pending child route");
  assert.deepEqual(saving.pending, childRoute);
  assert.equal(saving.status, "selecting");

  const clearing = sliderState(inherited, { selection: childRoute, pending: null, saving: true, supported: true, loaded: true });
  assert.deepEqual(clearing.current, mainRoute);
  assert.equal(clearing.pending, null);

  const { unavailableSelection } = client();
  assert.equal(unavailableSelection(inherited, childRoute), null);
  assert.equal(unavailableSelection(inherited, mainRoute), "model");
  assert.equal(unavailableSelection(inherited, { ...childRoute, reasoningEffort: "removed" }), "effort");
  assert.equal(unavailableSelection({ ...inherited, status: "loading" }, mainRoute), null);
});

test("a rejected write shows its failure, a reload clears it, and an unsupported session never writes", async () => {
  const { createPreferenceStore } = client();
  let writes = 0;
  const connection = { rpc: { async call(_channel, method, { sessionId }) {
    if (method === "spig-subagent.get") return ok({ selection: null, supported: sessionId !== "unsupported" });
    writes++;
    throw new Error("offline");
  } } };
  const preferences = createPreferenceStore(connection);
  const supported = preferences.forSession("supported");
  const unsupported = preferences.forSession("unsupported");
  await Promise.all([supported.reload(), unsupported.reload()]);
  assert.equal(await unsupported.set(childRoute), false);
  assert.equal(writes, 0);
  assert.equal(await supported.set(childRoute), false);
  assert.equal(supported.getSnapshot().error, "offline");
  assert.equal(supported.getSnapshot().saving, false);
  assert.equal(supported.getSnapshot().selection, null);
  await supported.reload();
  assert.equal(supported.getSnapshot().error, null);
});

test("locks a previously supported session when the Host rejects its composition", async () => {
  const { createPreferenceStore } = client();
  const request = deferred();
  let writes = 0;
  const connection = { rpc: { async call(_channel, method) {
    if (method === "spig-subagent.get") return ok({ selection: null });
    writes++;
    return request.promise;
  } } };
  const session = createPreferenceStore(connection).forSession("changed");
  await session.reload();
  const first = session.set(mainRoute);
  const next = session.set(childRoute);
  request.resolve({ ok: false, error: { code: "spig-subagent/session-unsupported", message: "Composition changed" } });
  assert.equal(await first, false);
  assert.equal(await next, false);
  assert.equal(session.getSnapshot().supported, false);
  assert.equal(writes, 1, "a queued gesture must not write after Host rejection of the session");
  assert.equal(await session.set(childRoute), false);
});

test('fallback writes, resets and root/session navigation preserve independent primary and queued fallback', async () => {
  const data = new Map();
  const store = client().createPreferenceStore({rpc:{async call(_, method, payload) {
    const root = payload.sessionId === 'child' ? 'a' : payload.sessionId;
    const row = data.get(root) ?? { selection:null, fallback:null, rootSessionId:root, supported:true };
    if (method.endsWith('.set')) row[payload.role ?? 'selection'] = payload.selection;
    data.set(root,row); return ok({...row});
  }}});
  const a = store.forSession('a'), child = store.forSession('child'), b = store.forSession('b');
  await Promise.all([a.reload(),child.reload(),b.reload()]);
  const results = await Promise.all([a.set(mainRoute), child.set(childRoute, 'fallback'), a.set(childRoute)]);
  assert.deepEqual(results,[true,true,true]);
  assert.deepEqual(a.getSnapshot().fallback,childRoute);
  assert.deepEqual(child.getSnapshot().selection,childRoute);
  assert.equal(b.getSnapshot().fallback,null);
  await child.set(null,'fallback'); await a.reload();
  assert.equal(a.getSnapshot().fallback,null); assert.deepEqual(a.getSnapshot().selection,childRoute);
});

test('global default writes propagate across all sessions and work with no open session', async () => {
  const data = new Map();
  let global = null, globalFallback = null;
  const calls = [];
  const store = client().createPreferenceStore({ rpc: { async call(_, method, payload) {
    calls.push({ method, payload });
    if (payload.scope === 'global') {
      if (method.endsWith('.set')) {
        if (payload.role === 'fallback') globalFallback = payload.selection;
        else global = payload.selection;
      }
      return ok({ selection: null, fallback: null, global, globalFallback, supported: true });
    }
    const row = data.get(payload.sessionId) ?? { selection: null, fallback: null, rootSessionId: payload.sessionId, supported: true };
    if (method.endsWith('.set')) row[payload.role ?? 'selection'] = payload.selection;
    data.set(payload.sessionId, row);
    return ok({ ...row, global, globalFallback });
  } } });
  const a = store.forSession('a'), b = store.forSession('b'), g = store.forGlobal();
  await Promise.all([a.reload(), b.reload(), g.reload()]);
  assert.equal(await g.set(mainRoute, 'primary', 'global'), true);
  assert.equal(await a.set(childRoute, 'fallback', 'global'), true);
  for (const view of [a, b, g]) {
    assert.deepEqual(view.getSnapshot().global, mainRoute);
    assert.deepEqual(view.getSnapshot().globalFallback, childRoute);
  }
  assert.equal(await a.set(childRoute, 'primary', 'session'), true);
  assert.deepEqual(a.getSnapshot().selection, childRoute);
  assert.equal(b.getSnapshot().selection, null);
  assert.deepEqual(b.getSnapshot().global, mainRoute);
  assert.equal(await g.set(null, 'primary', 'global'), true);
  assert.equal(a.getSnapshot().global, null);
  assert.deepEqual(a.getSnapshot().selection, childRoute);
});
