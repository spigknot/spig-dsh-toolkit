import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const selectorSource = new URL("../src/client/compaction-selector-client.js", import.meta.url);
const generalSource = new URL("../src/client/general-configs-client.js", import.meta.url);

function loadFactory() {
  assert.ok(existsSync(selectorSource), "src/client/compaction-selector-client.js is not implemented");
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  return factory(() => { throw new Error("pure client tests must not load React"); });
}

function requireFor(reactStub) {
  return (id) => {
    if (id === "react") return reactStub;
    throw new Error(`unexpected require: ${id}`);
  };
}

function stubReact() {
  const h = (tag, props, ...children) => ({ tag, props: props ?? null, children: children.flat(Infinity) });
  return {
    createElement: h,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    Fragment: "fragment",
  };
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object") {
    if (typeof node.tag === "function") {
      const child = node.tag({ ...(node.props ?? {}), children: node.children });
      return textOf(child);
    }
    return textOf(node.children);
  }
  return "";
}

function allNodes(node, out = []) {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") return out;
  if (Array.isArray(node)) {
    for (const child of node) allNodes(child, out);
    return out;
  }
  if (typeof node === "object") {
    if (typeof node.tag === "function") {
      allNodes(node.tag({ ...(node.props ?? {}), children: node.children }), out);
      return out;
    }
    out.push(node);
    allNodes(node.children, out);
    return out;
  }
  return out;
}

function enT() {
  const { LOCALES } = loadFactory();
  return (key) => LOCALES.en[key] ?? key;
}

function ptT() {
  const { LOCALES } = loadFactory();
  return (key) => LOCALES["pt-BR"][key] ?? key;
}

function fakeEventSource(initial) {
  const listeners = new Set();
  let snapshot = initial ?? { revision: 0, entries: [], change: { kind: "replace", entries: [] } };
  return {
    getSnapshot: () => snapshot,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    emit: (change) => {
      snapshot = { revision: snapshot.revision + 1, entries: [], change };
      for (const fn of [...listeners]) fn();
    },
    listenerCount: () => listeners.size,
  };
}

function endEntry(seq, extra = {}) {
  return { type: "event", event: { type: "compaction/end", seq, time: 1, data: { turn: 2, ...extra } } };
}

test("new client uses the host contract and never polls", () => {
  const src = readFileSync(selectorSource, "utf8");
  assert.match(src, /spig-compaction\.get/u);
  assert.match(src, /spig-compaction\.set/u);
  assert.match(src, /spig-compaction\.notices/u);
  assert.match(src, /spig-toolkit\.compaction-selector/u);
  assert.match(src, /settings\.section/u);
  assert.match(src, /spig-compaction-selector/u);
  assert.match(src, /conversation\.chat\.turnTail/u);
  assert.match(src, /compaction-notice/u);
  assert.match(src, /binding\?\.eventSource/u);
  assert.doesNotMatch(src, /setInterval/u, "event-driven: no timers for change detection");
  assert.doesNotMatch(src, /faceOf/u, "no supposed projection interface");
  assert.doesNotMatch(src, /modelSelection/u, "no supposed model-selection hook");
  assert.doesNotMatch(src, /connection\/reset|subscribeReset/u, "event source replaces reset wiring");
  assert.doesNotMatch(src, /spig-general\.compaction(Get|Set)/u, "old General Configs RPC must not be used");
});

test("parseSelectionView normalizes the host view without prompt text", () => {
  const { parseSelectionView } = loadFactory();
  assert.deepEqual(parseSelectionView(undefined), { selection: null, providers: [], efforts: [], notices: [] });
  assert.deepEqual(parseSelectionView(null), { selection: null, providers: [], efforts: [], notices: [] });
  const view = parseSelectionView({
    selection: {
      primary: { provider: "deepseek", model: "deepseek-v4", effort: "low" },
      fallback: null,
      scope: "all",
      useAntigravity: false,
    },
    providers: [{ id: "deepseek", name: "DeepSeek", models: [{ id: "deepseek-v4", name: "V4" }] }],
    efforts: ["default", "low"],
    notices: [{ at: "1", outcome: "primary", reasonCode: "ok", model: { provider: "deepseek", model: "deepseek-v4" } }],
  });
  assert.equal(view.selection.primary.provider, "deepseek");
  assert.equal(view.selection.primary.effort, "low");
  assert.equal(view.providers.length, 1);
  assert.deepEqual(view.efforts, ["default", "low"]);
  assert.equal(view.notices.length, 1);
  assert.equal(view.selection.fallback, undefined);
});

test("buildSetPayload maps the editor state to the host set contract", () => {
  const { buildSetPayload } = loadFactory();
  assert.deepEqual(buildSetPayload(null), { value: null });
  assert.deepEqual(
    buildSetPayload({ primary: { provider: "p", model: "m" }, scope: "antigravity", useAntigravity: true }, "s1"),
    { value: { primary: { provider: "p", model: "m" }, scope: "antigravity", useAntigravity: true }, sessionId: "s1" },
  );
  assert.deepEqual(
    buildSetPayload({ primary: { provider: "p", model: "m", effort: "high" }, scope: "all", useAntigravity: false }),
    { value: { primary: { provider: "p", model: "m", effort: "high" }, scope: "all", useAntigravity: false } },
  );
  // Incomplete fallback is dropped, never saved as an empty route.
  assert.deepEqual(
    buildSetPayload({ primary: { provider: "p", model: "m" }, fallback: { provider: "q" }, scope: "all", useAntigravity: false }),
    { value: { primary: { provider: "p", model: "m" }, scope: "all", useAntigravity: false } },
  );
});

test("formatNotice renders only outcome metadata as a discreet line", () => {
  const { formatNotice } = loadFactory();
  assert.equal(formatNotice(undefined), "");
  const line = formatNotice({ outcome: "fallback", reasonCode: "primary-failed", model: { provider: "p", model: "m" } });
  assert.match(line, /fallback/u);
  assert.match(line, /primary-failed/u);
  assert.match(line, /p\/m/u);
  assert.equal(
    formatNotice({ outcome: "primary", reasonCode: "ok", model: "p/m" }),
    "primary · ok · p/m",
  );
  assert.doesNotMatch(line, /CONTEXT CHECKPOINT COMPACTION/u);
});

test("compactionEndSeq validates the durable accepted end", () => {
  const { compactionEndSeq } = loadFactory();
  assert.equal(compactionEndSeq(endEntry(7)), 7);
  assert.equal(compactionEndSeq({ type: "event", event: { type: "compaction/end", seq: 3, data: {} } }), 3);
  assert.equal(compactionEndSeq(endEntry(7, { error: { code: "x" } })), undefined);
  assert.equal(compactionEndSeq({ type: "transient", event: { type: "assistant/live-chunk", seq: 9 } }), undefined);
  assert.equal(compactionEndSeq({ type: "event", event: { type: "compaction/start", seq: 4 } }), undefined);
  assert.equal(compactionEndSeq({ type: "event", event: { type: "assistant/message", seq: 5 } }), undefined);
  assert.equal(compactionEndSeq({ type: "event", event: { type: "compaction/end" } }), undefined);
  assert.equal(compactionEndSeq({ type: "event", event: { type: "compaction/end", seq: 1.5 } }), undefined);
  assert.equal(compactionEndSeq(null), undefined);
  assert.equal(compactionEndSeq("compaction/end"), undefined);
});

test("controller surfaces owner-only set rejections without crashing", async () => {
  const { createCompactionSelectorController } = loadFactory();
  const connection = { rpc: { async call(path, method) {
    if (method === "spig-compaction.get") return { ok: true, value: { selection: null } };
    assert.equal(method, "spig-compaction.set");
    return { ok: false, error: { code: "compaction/forbidden", message: "owner only" } };
  } } };
  const controller = createCompactionSelectorController(connection);
  await controller.refresh();
  const state = await controller.save({ primary: { provider: "p", model: "m" }, scope: "all", useAntigravity: false });
  assert.match(state.error, /owner only/u);
});

for (const fails of [false, true]) test(`remount across Thinking change waits for compaction save (failure=${fails})`, async () => {
  const factory = new Function(`${readFileSync(selectorSource, 'utf8')}\nreturn createCompactionSelectorClient;`)();
  const gate = Promise.withResolvers();
  const calls = [];
  let selection = null;
  const connection = { rpc: { async call(_, method, payload) {
    calls.push(method);
    if (method === 'spig-compaction.set') {
      await gate.promise;
      if (fails) throw new Error('offline');
      selection = payload.value;
    }
    return { ok: true, value: { selection } };
  } } };
  const mount = slider => factory(() => ({}), slider).createCompactionSelectorController(connection);
  const before = mount(null);
  await before.refresh();
  const save = before.save({ primary: { provider: 'p', model: 'new' }, scope: 'all', useAntigravity: false });
  const after = mount(() => null);
  const read = after.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(after.getSnapshot().ready, false);
  await after.save(null);
  assert.deepEqual(calls, ['spig-compaction.get', 'spig-compaction.set']);
  gate.resolve();
  await Promise.all([save, read]);
  assert.equal(after.getSnapshot().ready, true);
  assert.equal(after.getSnapshot().view.selection?.primary.model, fails ? undefined : 'new');
  assert.equal(calls.length, 3);
});

test('a new save immediately after the previous acknowledgement is not discarded', async () => {
  const methods = [];
  const controller = loadFactory().createCompactionSelectorController({ rpc: { async call(_, method, payload) {
    methods.push(method);
    return { ok: true, value: { selection: payload.value ?? null } };
  } } });
  await controller.refresh();
  await controller.save({ primary: { provider: 'p', model: 'm' }, scope: 'all' });
  await controller.save(null);
  assert.deepEqual(methods, ['spig-compaction.get', 'spig-compaction.set', 'spig-compaction.set']);
});

test("controller fetches get on refresh, set on save and notices on demand", async () => {
  const { createCompactionSelectorController } = loadFactory();
  const calls = [];
  const view = { selection: null, providers: [], efforts: [], notices: [] };
  const connection = {
    rpc: {
      async call(path, method, payload) {
        calls.push([path, method, payload]);
        if (method === "spig-compaction.get") return { ok: true, value: view };
        if (method === "spig-compaction.set") return { ok: true, value: { ...view, selection: payload.value } };
        if (method === "spig-compaction.notices") return { ok: true, value: { notices: [{ at: "1", outcome: "primary", reasonCode: "ok" }] } };
        throw new Error(`unexpected ${method}`);
      },
    },
  };
  const controller = createCompactionSelectorController(connection);
  assert.equal(controller.getSnapshot().ready, false);
  let current;
  const stop = controller.subscribe(() => { current = controller.getSnapshot(); });
  await controller.refresh();
  assert.deepEqual(calls[0], ["/api", "spig-compaction.get", {}]);
  assert.deepEqual(current.view, view);
  assert.equal(current.ready, true);
  await controller.save({ primary: { provider: "p", model: "m" }, scope: "all", useAntigravity: false });
  assert.equal(calls[1][1], "spig-compaction.set");
  assert.equal(current.view.selection.primary.model, "m");
  await controller.loadNotices("sess-1");
  assert.deepEqual(calls[2], ["/api", "spig-compaction.notices", { sessionId: "sess-1" }]);
  assert.equal(current.view.notices.length, 1);
  stop();
});

test("editor keeps a failed save open and drops incomplete fallbacks", async () => {
  const { createCompactionSelectorController, shouldCloseAfterSave, editorFieldReducer, emptyEditor } = loadFactory();
  assert.equal(shouldCloseAfterSave({ error: "boom" }), false);
  assert.equal(shouldCloseAfterSave({ error: undefined }), true);
  // Effort resets when its provider/model changes; other fields are untouched.
  const base = { ...emptyEditor(), primaryProvider: "p", primaryModel: "m", primaryEffort: "high", scope: "all" };
  const changedProvider = editorFieldReducer(base, "primaryProvider", "q");
  assert.deepEqual([changedProvider.primaryModel, changedProvider.primaryEffort], ["", "default"]);
  assert.equal(changedProvider.scope, "all");
  const changedModel = editorFieldReducer({ ...base, primaryEffort: "low" }, "primaryModel", "m2");
  assert.equal(changedModel.primaryEffort, "default");
  assert.equal(changedModel.primaryModel, "m2");
  const changedScope = editorFieldReducer(base, "scope", "antigravity");
  assert.equal(changedScope.scope, "antigravity");
  assert.equal(changedScope.primaryEffort, "high");
  // Clear failure keeps the stored choice and surfaces the error.
  const failing = { rpc: { async call(_, method) { if (method.endsWith(".get")) return {ok:true,value:{selection:null}}; return { ok: false, error: { code: "compaction/forbidden", message: "owner only" } }; } } };
  const controller = createCompactionSelectorController(failing);
  await controller.refresh();
  const failed = await controller.save(null);
  assert.match(failed.error, /owner only/u);
  assert.equal(failed.view.selection, null);
  assert.equal(shouldCloseAfterSave(failed), false);
});

test("compaction UI left General Configs (no stale section, RPC or locale)", () => {
  const general = readFileSync(generalSource, "utf8");
  assert.doesNotMatch(general, /function CompactionSection/u);
  assert.doesNotMatch(general, /data-spig-general-compaction/u);
  assert.doesNotMatch(general, /spig-general\.compaction(Get|Set)/u);
  assert.doesNotMatch(general, /compactionTitle|compactionStatusChosen|compactionConfigure|compactionScopeAntigravity/u);
});

test("chat line renders the primary case citing the real model", () => {
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  const { ChatNoticeLine } = factory(requireFor(stubReact()));
  const t = enT();
  const node = ChatNoticeLine({
    notices: [{ at: "2026-12-02T00:00:00.000Z", outcome: "primary", reasonCode: "ok", model: { provider: "deepseek", model: "deepseek-v4", effort: "low" } }],
    t,
  });
  assert.equal(textOf(node), "Compacted by deepseek/deepseek-v4 (low)");
});

test("chat line renders the fallback case naming the reserve model", () => {
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  const { ChatNoticeLine } = factory(requireFor(stubReact()));
  const t = enT();
  const node = ChatNoticeLine({
    notices: [{ at: "2026-12-02T00:00:01.000Z", outcome: "fallback", reasonCode: "primary-failed", model: { provider: "codex", model: "gpt-5", effort: "high" }, failedAttempts: 1 }],
    t,
  });
  assert.equal(textOf(node), "Compacted by codex/gpt-5 (high)(->fallback)");
});

test("chat line renders the session case naming the model that ran", () => {
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  const { ChatNoticeLine, chatLineForSession } = factory(requireFor(stubReact()));
  // Two failed candidates before the session: model, effort and two markers, no session tag.
  const notices = [{ at: "2026-12-02T00:00:02.000Z", outcome: "session", reasonCode: "fallback-failed", model: { provider: "dsh-opencode-go", model: "muse-spark-1.3-contributor", effort: "low" }, failedAttempts: 2 }];
  assert.equal(chatLineForSession(notices, enT()), "Compacted by dsh-opencode-go/muse-spark-1.3-contributor (low)(->fallback->fallback)");
  assert.equal(chatLineForSession(notices, ptT()), "Compactação feita pelo dsh-opencode-go/muse-spark-1.3-contributor (low)(->fallback->fallback)");
  assert.equal(textOf(ChatNoticeLine({ notices, t: ptT() })), "Compactação feita pelo dsh-opencode-go/muse-spark-1.3-contributor (low)(->fallback->fallback)");
  // Session with no prior failure keeps the session tag with the model.
  const skipped = [{ at: "2026-12-02T00:00:02.000Z", outcome: "session", reasonCode: "no-route", model: { provider: "p", model: "m" } }];
  assert.equal(chatLineForSession(skipped, enT()), "Compacted by p/m (default) (session model)");
  assert.equal(chatLineForSession(skipped, ptT()), "Compactação feita pelo p/m (default) (modelo da sessão)");
  // Skip means the session already runs the selected model: no session tag.
  const selected = [{ at: "2026-12-02T00:00:02.000Z", outcome: "session", reasonCode: "no-route", model: { provider: "p", model: "m", effort: "medium" }, failedAttempts: 0, sessionEqualsPrimary: true }];
  assert.equal(chatLineForSession(selected, enT()), "Compacted by p/m (medium)");
  assert.equal(chatLineForSession(selected, ptT()), "Compactação feita pelo p/m (medium)");
  // Missing model falls back to the fixed session text.
  const anonymous = [{ at: "2026-12-02T00:00:02.000Z", outcome: "session", reasonCode: "ok" }];
  assert.equal(chatLineForSession(anonymous, enT()), "Summarized with the session model");
  assert.equal(chatLineForSession(anonymous, ptT()), "Compactado com modelo da sessão");
});

test("chat line renders nothing without notices and filters unknown entries", () => {
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  const { ChatNoticeLine, chatLineForSession } = factory(requireFor(stubReact()));
  const t = enT();
  assert.equal(chatLineForSession([], t), null);
  assert.equal(textOf(ChatNoticeLine({ notices: [], t })), "");
  // Unknown outcomes are filtered: latest valid notice still wins.
  assert.equal(
    chatLineForSession([
      { at: "1", outcome: "weird" },
      null,
      "junk",
      { at: "2", outcome: "primary", reasonCode: "ok", model: "p/m" },
    ], t),
    "Compacted by p/m (default)",
  );
  // Unknown-only stream renders nothing.
  assert.equal(chatLineForSession([{ at: "1", outcome: "weird" }], t), null);
  // Missing model falls back to the generic line, never to the stored choice.
  assert.equal(
    chatLineForSession([{ at: "1", outcome: "fallback", reasonCode: "primary-failed" }], t),
    "Summarized (fallback — primary failed)",
  );
  assert.equal(
    chatLineForSession([{ at: "1", outcome: "primary", reasonCode: "ok" }], t),
    "Summarized (primary)",
  );
});

test("notice source fetches once without a session store and never polls", async () => {
  const { createNoticeSource } = loadFactory();
  let calls = 0;
  const connection = { rpc: { async call(path, method, payload) {
    calls++;
    assert.deepEqual([path, method, payload], ["/api", "spig-compaction.notices", { sessionId: "s" }]);
    return { ok: true, value: { notices: [{ at: "1", outcome: "primary", reasonCode: "ok" }] } };
  } } };
  const source = createNoticeSource(connection, "s", undefined, [0]);
  const seen = [];
  const stop = source.subscribe(() => seen.push(source.getSnapshot().notices.length));
  source.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  assert.deepEqual(source.getSnapshot().notices, [{ at: "1", outcome: "primary", reasonCode: "ok" }]);
  stop();
  source.stop();
  assert.ok(seen.includes(1));
});

test("append of an accepted end reloads; rejects, live chunks and other kinds are ignored", async () => {
  const { createNoticeSource } = loadFactory();
  const board = [];
  let calls = 0;
  const connection = { rpc: { async call(path, method, payload) {
    calls++;
    assert.equal(method, "spig-compaction.notices");
    assert.deepEqual(payload, { sessionId: "s" });
    return { ok: true, value: { notices: [...board] } };
  } } };
  const eventSource = fakeEventSource();
  const sessionsOf = () => ({ binding: () => ({ sessionId: "s", eventSource }) });
  const source = createNoticeSource(connection, "s", sessionsOf, [0]);
  source.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  // Rejected end: no fetch.
  eventSource.emit({ kind: "append", entries: [endEntry(7, { error: { code: "boom" } })] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  // Live chunk (transient): no fetch. Prepend and settle-assistant: no fetch.
  eventSource.emit({ kind: "append", entries: [{ type: "transient", event: { type: "assistant/live-chunk", seq: 8, time: 1, data: {} } }] });
  eventSource.emit({ kind: "prepend", entries: [endEntry(9)] });
  eventSource.emit({ kind: "settle-assistant", attemptId: "a" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  assert.equal(eventSource.listenerCount(), 1);
  // Accepted end: exactly one reload.
  board.push({ at: "2026-12-02T00:00:00.000Z", outcome: "primary", reasonCode: "ok", model: { provider: "p", model: "m" } });
  eventSource.emit({ kind: "append", entries: [endEntry(10)] });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 2);
  assert.equal(source.getSnapshot().notices.length, 1);
  source.stop();
  assert.equal(eventSource.listenerCount(), 0);
});

test("duplicate appends never refetch (dedupe by seq)", async () => {
  const { createNoticeSource } = loadFactory();
  // Deterministic virtual clock: retry sleeps never touch the wall clock.
  // `delays` values are only tags for pending retry slots; every wait below
  // is a microtask/setImmediate flush or a waitFor on counters, never a
  // fixed 20/30ms sleep, so a residual retry cannot slip past a capture.
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const pending = new Map();
  let timerSeq = 1;
  globalThis.setTimeout = (cb, ms, ...args) => {
    const id = timerSeq++;
    pending.set(id, { ms, run: () => cb(...args) });
    return id;
  };
  globalThis.clearTimeout = (id) => { pending.delete(id); };
  let restored = false;
  const restoreTimers = () => {
    if (restored) return;
    restored = true;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  };
  const flush = async (rounds = 40) => {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const waitFor = async (pred, message) => {
    for (let i = 0; i < 500; i++) {
      if (pred()) return;
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error(message);
  };
  const fireOne = () => {
    const entry = pending.entries().next();
    assert.ok(!entry.done, "expected a pending retry timer");
    const [id, timer] = entry.value;
    pending.delete(id);
    timer.run();
  };
  let calls = 0;
  const connection = { rpc: { async call() { calls++; return { ok: true, value: { notices: [] } }; } } };
  const eventSource = fakeEventSource();
  const sessionsOf = () => ({ binding: () => ({ sessionId: "s", eventSource }) });
  const source = createNoticeSource(connection, "s", sessionsOf, [7, 11]);
  try {
    // (a) start issues exactly one initial fetch and parks no retry.
    source.start();
    await waitFor(() => calls === 1, "start must issue exactly one notices fetch");
    await flush();
    assert.equal(calls, 1);
    assert.equal(pending.size, 0, "start without a session event schedules no retry");
    // (b) first fresh seq fetches once and parks a retry (stale empty board).
    eventSource.emit({ kind: "append", entries: [endEntry(11)] });
    await waitFor(() => calls === 2 && pending.size === 1, "first fresh seq must fetch once and park a retry");
    assert.equal(calls, 2);
    assert.equal(pending.size, 1);
    // (c) duplicates DURING the pending retry add no RPC and no timer.
    eventSource.emit({ kind: "append", entries: [endEntry(11)] });
    eventSource.emit({ kind: "append", entries: [endEntry(10)] });
    await flush();
    assert.equal(calls, 2, "duplicates during the pending retry must not fetch");
    assert.equal(pending.size, 1, "duplicates must not schedule an extra retry");
    // (d) drain the two retries of that same notice; the count stabilizes.
    fireOne();
    await waitFor(() => calls === 3 && pending.size === 1, "first retry must fetch once and park the second retry");
    fireOne();
    await waitFor(() => calls === 4 && pending.size === 0, "second retry must fetch once and drain");
    await flush();
    assert.equal(calls, 4);
    assert.equal(pending.size, 0);
    // (e) duplicates after the drain still fetch nothing.
    eventSource.emit({ kind: "append", entries: [endEntry(11)] });
    eventSource.emit({ kind: "append", entries: [endEntry(10)] });
    await flush();
    assert.equal(calls, 4, "same or older seq after drain never refetches");
    assert.equal(pending.size, 0);
    // (f) the next fresh seq starts exactly one new round (1 fetch + 2 retries).
    eventSource.emit({ kind: "append", entries: [endEntry(12)] });
    await waitFor(() => calls === 5 && pending.size === 1, "new seq must start exactly one fresh round");
    fireOne();
    await waitFor(() => calls === 6 && pending.size === 1, "fresh round first retry must fetch once");
    fireOne();
    await waitFor(() => calls === 7 && pending.size === 0, "fresh round second retry must fetch once and drain");
    await flush();
    assert.equal(calls, 7);
    assert.equal(calls - 4, 3, "fresh round adds exactly 1 fetch plus 2 retries");
    assert.equal(pending.size, 0);
    // (g) stop detaches and leaves no timer behind; later appends are inert.
    source.stop();
    assert.equal(eventSource.listenerCount(), 0, "stop detaches the session listener");
    assert.equal(pending.size, 0, "stop leaves no pending retry timer");
    const frozen = calls;
    eventSource.emit({ kind: "append", entries: [endEntry(13)] });
    await flush();
    assert.equal(calls, frozen, "no fetch after stop");
  } finally {
    try { source.stop(); } catch {}
    restoreTimers();
  }
});

test("replace reconciles without relaunching history", async () => {
  const { createNoticeSource } = loadFactory();
  let calls = 0;
  const connection = { rpc: { async call() { calls++; return { ok: true, value: { notices: [] } }; } } };
  const eventSource = fakeEventSource();
  const sessionsOf = () => ({ binding: () => ({ sessionId: "s", eventSource }) });
  const source = createNoticeSource(connection, "s", sessionsOf, [0]);
  source.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  // Reconnect replace with an old accepted end inside: single reconcile fetch.
  eventSource.emit({ kind: "replace", entries: [endEntry(3)] });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 2);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 2, "no retry storm on empty board after replace");
  source.stop();
});

test("stale board retries only until the new outcome lands", async () => {
  const { createNoticeSource } = loadFactory();
  const old = { at: "2026-12-02T00:00:00.000Z", outcome: "primary", reasonCode: "ok", model: "p/old" };
  const fresh = { at: "2026-12-02T01:00:00.000Z", outcome: "fallback", reasonCode: "primary-failed", model: "p/new" };
  const board = [old];
  let calls = 0;
  const connection = { rpc: { async call() { calls++; return { ok: true, value: { notices: [...board] } }; } } };
  const eventSource = fakeEventSource();
  const sessionsOf = () => ({ binding: () => ({ sessionId: "s", eventSource }) });
  const source = createNoticeSource(connection, "s", sessionsOf, [5, 5]);
  source.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  // New compaction ends; the push has not landed yet when the event fires.
  eventSource.emit({ kind: "append", entries: [endEntry(20)] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  board.push(fresh);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(source.getSnapshot().notices.length, 2);
  assert.ok(calls <= 4, `bounded retries, got ${calls} calls`);
  const { chatLineForSession } = loadFactory();
  const t = enT();
  assert.equal(
    chatLineForSession(source.getSnapshot().notices, t),
    "Compacted by p/new (default)",
  );
  source.stop();
});

test("race during the initial query coalesces without a stuck inflight", async () => {
  const { createNoticeSource } = loadFactory();
  const board = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const connection = { rpc: { async call() { calls++; await gate; return { ok: true, value: { notices: [...board] } }; } } };
  const eventSource = fakeEventSource();
  const sessionsOf = () => ({ binding: () => ({ sessionId: "s", eventSource }) });
  const source = createNoticeSource(connection, "s", sessionsOf, [0]);
  source.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  // Notification lands while the first fetch is still in flight.
  board.push({ at: "2026-12-02T00:00:00.000Z", outcome: "primary", reasonCode: "ok", model: "p/m" });
  eventSource.emit({ kind: "append", entries: [endEntry(30)] });
  release();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(source.getSnapshot().notices.length, 1);
  // Source is usable afterwards: no perpetually stuck inflight.
  await source.reload();
  assert.ok(calls >= 3, `expected a follow-up fetch, got ${calls} calls`);
  source.stop();
});

test("session switch never flashes the previous session line", () => {
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  const { ChatNoticeLine, CompactionChatNotice, chatLineForSession } = factory(requireFor(stubReact()));
  const t = enT();
  const noticesA = [{ at: "1", outcome: "primary", reasonCode: "ok", model: "p/a" }];
  assert.equal(chatLineForSession(noticesA, t), "Compacted by p/a (default)");
  // Session B mounts fresh: empty snapshot renders nothing.
  const connection = { rpc: { async call() { return { ok: true, value: { notices: [] } }; } } };
  const sessionsOf = () => undefined;
  const nodeB = CompactionChatNotice({ connection, sessionId: "B", sessionsOf, t });
  assert.equal(textOf(nodeB), "");
  const nodeA = ChatNoticeLine({ notices: noticesA, t });
  assert.equal(textOf(nodeA), "Compacted by p/a (default)");
});

test("reset plus config change plus new compaction renders the new line", async () => {
  const { createNoticeSource, chatLineForSession } = loadFactory();
  const t = enT();
  const first = { at: "2026-12-02T00:00:00.000Z", outcome: "primary", reasonCode: "ok", model: "deepseek/v4" };
  const board = [first];
  const connection = { rpc: { async call(path, method, payload) {
    assert.equal(method, "spig-compaction.notices");
    assert.deepEqual(payload, { sessionId: "s" });
    return { ok: true, value: { notices: [...board] } };
  } } };
  const eventSource = fakeEventSource();
  const sessionsOf = () => ({ binding: () => ({ sessionId: "s", eventSource }) });
  const source = createNoticeSource(connection, "s", sessionsOf, [0]);
  source.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chatLineForSession(source.getSnapshot().notices, t), "Compacted by deepseek/v4 (default)");
  // Configs change underneath; the line still cites the model that really ran.
  const second = { at: "2026-12-02T01:00:00.000Z", outcome: "fallback", reasonCode: "primary-failed", model: "codex/gpt-5" };
  board.push(second);
  eventSource.emit({ kind: "append", entries: [endEntry(40)] });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(
    chatLineForSession(source.getSnapshot().notices, t),
    "Compacted by codex/gpt-5 (default)",
  );
  source.stop();
});

test("component toggle mounts section and chat occupant once and reads the turn session", () => {
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  const mod = factory(requireFor(stubReact()));
  const registrations = [];
  const ctx = {
    get: (name) => (name === "connection" ? { rpc: { async call() { throw new Error("no rpc"); } } } : undefined),
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === "function") cleanup(); },
    locale: { register() {}, bind: () => ((key) => key) },
    slots: {
      inject: (name, fn) => (typeof fn === "function" ? fn() : undefined),
      register: (decl, component) => { registrations.push({ decl, component }); return { dispose() {} }; },
    },
  };
  mod.apply(ctx);
  mod.apply(ctx);
  assert.deepEqual(
    registrations.map((r) => [r.decl.name, r.decl.id]).sort(),
    [["conversation.chat.turnTail", "compaction-notice"], ["settings.section", "spig-compaction-selector"]],
  );
  const chat = registrations.find((r) => r.decl.id === "compaction-notice");
  assert.equal(chat.decl.locale, "spig-toolkit.compaction-selector");
  // Turn inject passes the session id through (plain, { sessionId }, or { session: { id } }).
  assert.equal(chat.decl.inject("session-1").sessionId, "session-1");
  assert.equal(chat.decl.inject({ sessionId: "session-2" }).sessionId, "session-2");
  assert.equal(chat.decl.inject({ session: { id: "session-3" } }).sessionId, "session-3");
  assert.equal(chat.decl.inject().sessionId, undefined, "missing turn context degrades to no line");
  const injected = chat.decl.inject("session-1");
  assert.equal(typeof injected.sessionsOf, "function");
  assert.equal(typeof injected.t, "function");
  assert.equal(injected.sessionsOf(), undefined);
});

test("settings card immediately exposes labeled role groups without Configure", () => {
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  const h = (tag, props, ...children) => ({ tag, props: props ?? null, children: children.flat(Infinity) });
  const cells = [];
  let cursor = 0;
  const react = {
    createElement: h,
    useState: (initial) => {
      if (cursor >= cells.length) cells.push(initial);
      const i = cursor++;
      return [cells[i], (v) => { cells[i] = typeof v === "function" ? v(cells[i]) : v; }];
    },
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    Fragment: "fragment",
  };
  const render = (props) => { cursor = 0; return factory(requireFor(react)).Section(props); };
  const t = enT();
  const connection = { rpc: { async call() { throw new Error("must not fetch during static render"); } } };
  const props = { connection, t, sessionId: undefined };
  let nodes = allNodes(render(props));
  const statuses = nodes.filter((n) => n.props && n.props.role === "status");
  assert.ok(statuses.length >= 1, "status line announces via role=status");
  const configure = nodes.filter((n) => n.tag === "button" && textOf(n) === "Configure…");
  assert.equal(configure.length, 0, 'no Configure gate');
  const fieldsets = nodes.filter((n) => n.tag === "fieldset");
  assert.equal(fieldsets.length, 2);
  const legends = nodes.filter((n) => n.tag === "legend").map((n) => textOf(n));
  assert.deepEqual(legends, ["Primary model", "Fallback model (optional)"]);
});

test("late-appearing binding attaches with bounded retries and shows the notice", async () => {
  const { createNoticeSource, chatLineForSession } = loadFactory();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const pending = new Map();
  let timerSeq = 1;
  globalThis.setTimeout = (cb, ms, ...args) => {
    const id = timerSeq++;
    pending.set(id, { ms, run: () => cb(...args) });
    return id;
  };
  globalThis.clearTimeout = (id) => { pending.delete(id); };
  try {
    const flush = async (rounds = 30) => {
      for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const fireAll = async () => {
      for (let guard = 0; guard < 20 && pending.size > 0; guard++) {
        const [[id, timer]] = [...pending];
        pending.delete(id);
        timer.run();
        await flush();
      }
    };
    const board = [];
    let calls = 0;
    const connection = { rpc: { async call() { calls++; return { ok: true, value: { notices: [...board] } }; } } };
    let liveSource = null;
    const eventSource = fakeEventSource();
    const sessionsOf = () => (liveSource === null
      ? { binding: () => undefined }
      : { binding: () => ({ sessionId: "s", eventSource: liveSource }) });
    const source = createNoticeSource(connection, "s", sessionsOf, [0], [5, 5]);
    source.start();
    await flush();
    assert.equal(calls, 1, "mount fetch runs even without a binding");
    assert.deepEqual(source.getSnapshot().notices, []);
    // Binding appears late; bounded retries attach it and catch up.
    liveSource = eventSource;
    await fireAll();
    assert.ok(calls >= 2, `late attach must refetch, got ${calls} calls`);
    assert.equal(pending.size, 0, "attach stops retrying once attached");
    // Compaction ends after attach: the notice shows with the model name.
    board.push({ at: "t", outcome: "session", reasonCode: "no-route", model: { provider: "dsh-opencode-go", model: "muse-spark-1.3-contributor", effort: "low" }, failedAttempts: 2 });
    eventSource.emit({ kind: "append", entries: [endEntry(11)] });
    await flush();
    assert.equal(
      chatLineForSession(source.getSnapshot().notices, enT()),
      "Compacted by dsh-opencode-go/muse-spark-1.3-contributor (low)(->fallback->fallback)",
    );
    source.stop();
    assert.equal(pending.size, 0, "stop leaves no attach timers");
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test("attach retries stop after the bound and leave no timers", async () => {
  const { createNoticeSource } = loadFactory();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const pending = new Map();
  let timerSeq = 1;
  globalThis.setTimeout = (cb, ms, ...args) => {
    const id = timerSeq++;
    pending.set(id, { ms, run: () => cb(...args) });
    return id;
  };
  globalThis.clearTimeout = (id) => { pending.delete(id); };
  try {
    const flush = async (rounds = 30) => {
      for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    let calls = 0;
    const connection = { rpc: { async call() { calls++; return { ok: true, value: { notices: [] } }; } } };
    const sessionsOf = () => ({ binding: () => undefined });
    const source = createNoticeSource(connection, "s", sessionsOf, [0], [5, 5]);
    source.start();
    await flush();
    assert.equal(calls, 1, "mount fetch runs once");
    for (let guard = 0; guard < 10 && pending.size > 0; guard++) {
      const [[id, timer]] = [...pending];
      pending.delete(id);
      timer.run();
      await flush();
    }
    assert.equal(pending.size, 0, "retries are bounded");
    assert.equal(calls, 1, "no source, no event: no further fetch");
    source.stop();
    assert.equal(pending.size, 0, "stop leaves no attach timers");
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('failed preference read leaves compaction writes locked even if catalog is available', async () => {
  const calls=[];
  const ctrl=loadFactory().createCompactionSelectorController({rpc:{async call(_,m){calls.push(m);throw new Error('offline');}}});
  const state=await ctrl.refresh(); assert.equal(state.ready,false);
  await ctrl.save(null);assert.deepEqual(calls,['spig-compaction.get']);
});

test('legacy absence of useAntigravity survives route editing', () => {
  const {parseSelectionView,editorFromSelection,buildSetPayload}=loadFactory();
  const {selection}=parseSelectionView({selection:{primary:{provider:'p',model:'m'},scope:'antigravity'}});
  assert.equal(editorFromSelection(selection).useAntigravity,undefined);
  assert.ok(!Object.hasOwn(buildSetPayload({...selection,primary:{provider:'q',model:'n'}}).value,'useAntigravity'));
});

test('compaction edits both model roles locally before Save, preserving scope and effort', async () => {
  const cells=[],effects=[];let cursor=0;
  const h=(tag,props,...children)=>({tag,props:props??{},children});
  const react={createElement:h,Fragment:'fragment',useMemo(fn,deps){let i=cursor++;if(!cells[i]||deps.some((d,j)=>cells[i].deps[j]!==d))cells[i]={deps,value:fn()};return cells[i].value;},useState(init){let i=cursor++;if(!(i in cells))cells[i]=typeof init==='function'?init():init;return [cells[i],v=>{cells[i]=typeof v==='function'?v(cells[i]):v;}];},useEffect(fn,deps){let i=cursor++;if(!cells[i]||deps.some((d,j)=>cells[i][j]!==d)){cells[i]=deps;effects.push(fn);}},useSyncExternalStore:(_,get)=>get()};
  const groups=[{id:'p',name:'P',models:[{id:'m',name:'M',reasoning:{efforts:[{id:'high',name:'High'}]}}]}];
  const calls=[],saved={primary:{provider:'p',model:'m',effort:'legacy'},scope:'antigravity'};
  const connection={rpc:{async call(_,method,payload){calls.push({method,payload});return {ok:true,value:{selection:method.endsWith('set')?payload.value:saved,providers:groups}};}}};
  const SettingsPicker=()=>null;const ctx={locale:{bind:()=>k=>k},get:()=>undefined};
  const factory=new Function(`${readFileSync(selectorSource,'utf8')}\nreturn createCompactionSelectorClient;`)();
  const mod=factory(requireFor(react),()=>{},()=>{}, {SettingsPicker});
  function render(){cursor=0;const nodes=[];function visit(n){if(Array.isArray(n))return n.forEach(visit);if(n?.tag){nodes.push(n);visit(n.children);}}visit(mod.Section({connection,t:enT(),ctx}));effects.splice(0).forEach(f=>f());return nodes;}
  render();await new Promise(r=>setImmediate(r));render();let nodes=render();
  assert.equal(nodes.find(n=>n.tag==='input'&&n.props.type==='checkbox').props.checked,false,'legacy Antigravity opt-in defaults off even for Antigravity scope');
  const pickers=nodes.filter(n=>n.tag===SettingsPicker);assert.equal(pickers.length,2,'shared picker in both compaction roles');
  assert.equal(pickers[0].props.directory.getSnapshot().current.reasoningEffort,'legacy');
  assert.equal(pickers[1].props.directory.getSnapshot().current,null);
  await pickers[1].props.set({provider:'p',model:'m',reasoningEffort:'high'});nodes=render();
  assert.ok(calls.every(c=>c.method.endsWith('.get')));
  await nodes.find(n=>n.tag==='button'&&textOf(n)==='Save').props.onClick();
  assert.deepEqual(calls.at(-1).payload.value,{...saved,fallback:{provider:'p',model:'m',effort:'high'}});
});

test('compaction reads rich session catalog without writing to chat or rediscovering providers on save', async () => {
  const calls=[];const groups=[{id:'p',models:[{id:'m',reasoning:{efforts:[{id:'custom'}]}}]}];
  const rpc={async call(_,m,p){calls.push([m,p]);return {ok:true,value:{selection:p?.value??null,providers:[],efforts:[]}};}};
  const ctx={get:key=>key==='remote.models'?{async catalog(){return {ok:true,value:{groups}};}}:undefined};
  const c=loadFactory().createCompactionSelectorController({rpc},ctx);
  assert.deepEqual((await c.refresh()).view.providers,groups);
  assert.deepEqual(calls,[['spig-compaction.get',{includeCatalog:false}]]);
  assert.deepEqual((await c.save({primary:{provider:'p',model:'m',effort:'custom'}})).view.providers,groups);
  assert.equal(calls.at(-1)[1].includeCatalog,false);
});

test("turn anchor: the chat line shows only on the turn the compaction ran in", () => {
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  const notices = [
    { at: "1", outcome: "primary", reasonCode: "ok", model: "p/old", turn: 3 },
    { at: "2", outcome: "primary", reasonCode: "ok", model: { provider: "p", model: "new", effort: "medium" }, turn: 7 },
    { at: "3", outcome: "primary", reasonCode: "ok", model: "p/unanchored" },
  ];
  const h = (tag, props, ...children) => ({ tag, props: props ?? null, children: children.flat(Infinity) });
  const react = {
    createElement: h,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useSyncExternalStore: () => ({ notices, loading: false, error: undefined, revision: 1 }),
  };
  const mod = factory(requireFor(react));
  const { CompactionChatNotice, ChatNoticeLine, noticesForTurn, turnNumberOf } = mod;
  const t = enT();
  const connection = { rpc: { async call() { return { ok: true, value: { notices } }; } } };
  const lineFor = (extra) => {
    const node = CompactionChatNotice({ connection, sessionId: "s", sessionsOf: () => undefined, t, ...extra });
    return node === null ? "" : textOf(ChatNoticeLine(node.props));
  };
  // Owner props of the slot (`TurnTailOwnerProps`): { turn: TurnLocation, seq }.
  assert.equal(lineFor({ turn: { turn: 7, status: "closed" }, seq: 90 }), "Compacted by p/new (medium)");
  assert.equal(lineFor({ turn: { turn: 3 }, seq: 40 }), "Compacted by p/old (default)");
  // Turns without a compaction render nothing (the reported bug: every turn repeated the line).
  for (const turn of [1, 2, 4, 5, 6, 8]) assert.equal(lineFor({ turn: { turn }, seq: 1 }), "", `turn ${turn} must stay empty`);
  // Unknown turn context or unanchored notices never fall back to "latest notice".
  assert.equal(lineFor({}), "");
  assert.equal(lineFor({ turn: undefined }), "");
  assert.equal(lineFor({ turnNumber: 7 }), "Compacted by p/new (medium)");
  assert.deepEqual(noticesForTurn(notices, 7).map((n) => n.at), ["2"]);
  assert.deepEqual(noticesForTurn(notices, undefined), []);
  assert.deepEqual(noticesForTurn([{ at: "1", outcome: "weird", turn: 7 }], 7), []);
  assert.equal(turnNumberOf({ turn: { turn: 4 } }), 4);
  assert.equal(turnNumberOf({ turn: 5 }), 5);
  assert.equal(turnNumberOf("session-1"), undefined);
  assert.equal(turnNumberOf({ turn: { turn: -1 } }), undefined);
  assert.equal(turnNumberOf({ turn: { turn: 1.5 } }), undefined);
});

async function waitForCondition(pred, label, timeoutMs = 1500) {
  const end = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("shared notice pool deduplicates 17 simultaneous turns into 1 RPC and 1 subscription, then cleans up on last unmount", async () => {
  const { acquireSharedNoticeSource, noticesForTurn } = loadFactory();
  let calls = 0;
  let releaseRpc;
  const gate = new Promise((resolve) => { releaseRpc = resolve; });
  const board = [
    { at: "1", outcome: "primary", reasonCode: "ok", model: "p/m1", turn: 3 },
    { at: "2", outcome: "primary", reasonCode: "ok", model: "p/m2", turn: 12 },
  ];
  const connection = {
    rpc: {
      async call(path, method, payload) {
        assert.equal(path, "/api");
        assert.equal(method, "spig-compaction.notices");
        calls += 1;
        await gate;
        return { ok: true, value: { notices: [...board], sessionId: payload.sessionId } };
      },
    },
  };
  const es = fakeEventSource();
  const sessionsOf = () => ({ binding: (id) => (id === "sess-long" ? { eventSource: es } : undefined) });

  // 17 rendered turns mount simultaneously for the same session.
  const leases = Array.from({ length: 17 }, () => acquireSharedNoticeSource(connection, "sess-long", sessionsOf, []));
  const seen = Array.from({ length: 17 }, () => 0);
  const unsubs = leases.map((lease, idx) => lease.subscribe(() => { seen[idx] += 1; }));
  for (const lease of leases) lease.start();

  assert.equal(calls, 1, "17 simultaneous turns must issue exactly 1 spig-compaction.notices RPC");
  assert.equal(es.listenerCount(), 1, "17 simultaneous turns must share 1 eventSource subscription");

  releaseRpc();
  await waitForCondition(() => leases[0].getSnapshot().notices.length === 2, "shared snapshot updates all turns");
  for (let i = 0; i < 17; i++) {
    assert.equal(leases[i].getSnapshot().notices.length, 2);
    assert.ok(seen[i] >= 1);
  }
  assert.equal(noticesForTurn(leases[2].getSnapshot().notices, 3).length, 1);
  assert.equal(noticesForTurn(leases[11].getSnapshot().notices, 12).length, 1);

  // An 18th turn mounting later joins the live source with zero extra RPCs.
  const lease18 = acquireSharedNoticeSource(connection, "sess-long", sessionsOf, []);
  lease18.start();
  assert.equal(calls, 1, "late-mounting turn must reuse live notice source without refetching");
  assert.equal(lease18.getSnapshot().notices.length, 2);

  // A compaction/end event reloads once across all 18 turns.
  board.push({ at: "3", outcome: "primary", reasonCode: "ok", model: "p/m3", turn: 18 });
  es.emit({ kind: "append", entries: [endEntry(50, { turn: 18 })] });
  await waitForCondition(() => lease18.getSnapshot().notices.length === 3, "shared reload lands for all turns");
  assert.equal(calls, 2, "compaction/end must trigger 1 shared reload, not 18");
  assert.equal(leases[0].getSnapshot().notices.length, 3);

  // Unmounting 17 turns keeps the shared subscription alive; unmounting the last stops & evicts.
  for (let i = 0; i < 17; i++) {
    unsubs[i]();
    leases[i].stop();
  }
  assert.equal(es.listenerCount(), 1, "subscription stays active while last consumer remains");
  lease18.stop();
  assert.equal(es.listenerCount(), 0, "last unmount stops source and detaches eventSource");

  // Re-entering the session after full unmount fetches fresh state.
  const fresh = acquireSharedNoticeSource(connection, "sess-long", sessionsOf, []);
  fresh.start();
  await waitForCondition(() => calls === 3, "re-entering session after full unmount fetches fresh notices");
  fresh.stop();
  assert.equal(es.listenerCount(), 0);

  // Missing/empty sessionId is inert (0 RPCs).
  const empty = acquireSharedNoticeSource(connection, "", sessionsOf, []);
  empty.start();
  empty.stop();
  const undef = acquireSharedNoticeSource(connection, undefined, sessionsOf, []);
  undef.start();
  undef.stop();
  assert.equal(calls, 3, "empty or missing sessionId must never issue notices RPC");
});

test("shared notice pool isolates distinct sessions and supports StrictMode remount", async () => {
  const { acquireSharedNoticeSource } = loadFactory();
  const seenSessions = [];
  const connection = {
    rpc: {
      async call(_path, _method, payload) {
        seenSessions.push(payload.sessionId);
        return { ok: true, value: { notices: [{ at: payload.sessionId, outcome: "primary", reasonCode: "ok", turn: 1 }] } };
      },
    },
  };
  const a1 = acquireSharedNoticeSource(connection, "sess-A", () => undefined, []);
  const a2 = acquireSharedNoticeSource(connection, "sess-A", () => undefined, []);
  const b1 = acquireSharedNoticeSource(connection, "sess-B", () => undefined, []);
  a1.start(); a2.start(); b1.start();
  await waitForCondition(() => a1.getSnapshot().notices.length === 1 && b1.getSnapshot().notices.length === 1, "both sessions load");
  assert.deepEqual(seenSessions, ["sess-A", "sess-B"]);
  assert.equal(a1.getSnapshot().notices[0].at, "sess-A");
  assert.equal(b1.getSnapshot().notices[0].at, "sess-B");

  // StrictMode double-effect on single-turn session B: stop -> start on same lease.
  b1.stop();
  b1.start();
  await waitForCondition(() => seenSessions.length === 3, "StrictMode remount restarts cleanly");
  assert.equal(seenSessions[2], "sess-B");
  a1.stop(); a2.stop(); b1.stop();
});

test("shared notice pool retries when a second turn mounts after an initial RPC error", async () => {
  const { acquireSharedNoticeSource } = loadFactory();
  let calls = 0;
  const connection = {
    rpc: {
      async call(_path, _method, payload) {
        calls += 1;
        if (calls === 1) throw new Error("transient network failure");
        return { ok: true, value: { notices: [{ at: "ok-1", outcome: "primary", reasonCode: "ok", model: "p/m1", turn: 1 }], sessionId: payload.sessionId } };
      },
    },
  };
  const t1 = acquireSharedNoticeSource(connection, "sess-retry", () => undefined, []);
  t1.start();
  await waitForCondition(() => Boolean(t1.getSnapshot().error) && !t1.getSnapshot().loading, "initial RPC error lands");
  assert.equal(calls, 1);
  assert.equal(t1.getSnapshot().notices.length, 0);

  // A second turn mounting must trigger recovery reload instead of staying blank forever.
  const t2 = acquireSharedNoticeSource(connection, "sess-retry", () => undefined, []);
  t2.start();
  await waitForCondition(() => t1.getSnapshot().notices.length === 1 && !t1.getSnapshot().error, "second turn triggers retry and recovers both turns");
  assert.equal(calls, 2);
  assert.equal(t2.getSnapshot().notices[0].at, "ok-1");
  assert.equal(t1.getSnapshot().notices[0].at, "ok-1");
  t1.stop();
  t2.stop();
});
