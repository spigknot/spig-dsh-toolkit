import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../src/client/subagent-selection-client.js", import.meta.url), "utf8");
const client = new Function(`${source}\nreturn createSubagentSelectionClient;`)()(() => {});

test("a saved choice for a rebound child refreshes its new root, never the old one", async () => {
  const a = { provider: "p", model: "a" }, b = { provider: "p", model: "b" };
  const roots = { A: { selection: a, fallback: null }, B: { selection: b, fallback: null } };
  let childRoot = "A";
  const gate = Promise.withResolvers();
  const store = client.createPreferenceStore({ rpc: { async call(_channel, method, p) {
    if (method.endsWith(".set")) await gate.promise;
    const id = p.sessionId === "child" ? childRoot : p.sessionId;
    if (method.endsWith(".set")) roots[id][p.role ?? "selection"] = p.selection;
    return { ok: true, value: { rootSessionId: id, supported: true, ...roots[id] } };
  } } });
  const [rootA, rootB, child] = ["A", "B", "child"].map(id => store.forSession(id));
  await Promise.all([rootA.reload(), rootB.reload(), child.reload()]);
  const first = child.set(a, "fallback");
  const queued = child.set(null, "primary");
  childRoot = "B";
  gate.resolve();
  assert.equal(await first, true);
  assert.deepEqual(rootA.getSnapshot().selection, a);
  assert.equal(rootA.getSnapshot().fallback, null);
  assert.equal(await queued, false, "never replay an old-root edit against the new root");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rootB.getSnapshot().selection, b);
  assert.deepEqual(rootB.getSnapshot().fallback, a);
  assert.equal(child.getSnapshot().rootSessionId, "B");
  assert.deepEqual(child.getSnapshot().fallback, a);
  assert.equal(child.getSnapshot().saving, false);
});
