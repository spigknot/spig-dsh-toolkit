import assert from "node:assert/strict";
import test from "node:test";
import { parseSemver, compareSemver, createVersionChecker } from "../src/core/versions.js";
import { dispatchToolkitRpc, TOOLKIT_RPC_ENDPOINTS } from "../src/core/rpc.js";

test("parseSemver and compareSemver handle stable and prerelease tags", () => {
  assert.equal(parseSemver("v2.4.0-rc.2")?.version, "2.4.0-rc.2");
  assert.equal(parseSemver("not-a-version"), null);
  assert.ok(compareSemver("2.4.0", "2.4.0-rc.2") > 0);
  assert.ok(compareSemver("2.4.0-rc.3", "2.4.0-rc.2") > 0);
  assert.ok(compareSemver("2.5.0", "2.4.9") > 0);
  assert.equal(compareSemver("v2.4.0", "2.4.0"), 0);
});

test("createVersionChecker lists strictly newer GitHub releases and caches unless forced", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      async json() {
        return [
          { tag_name: "v2.4.0-rc.2", prerelease: true, published_at: "2026-12-20T00:00:00Z", html_url: "https://github.com/spigknot/spig-dsh-toolkit/releases/tag/v2.4.0-rc.2" },
          { tag_name: "v2.5.0", prerelease: false, published_at: "2026-12-25T00:00:00Z", html_url: "https://github.com/spigknot/spig-dsh-toolkit/releases/tag/v2.5.0" },
          { tag_name: "v2.4.1", prerelease: false, published_at: "2026-12-22T00:00:00Z", html_url: "https://github.com/spigknot/spig-dsh-toolkit/releases/tag/v2.4.1" },
          { tag_name: "v2.6.0-draft", draft: true },
        ];
      },
    };
  };
  let clock = 1_000;
  const checker = createVersionChecker({
    getInstalledVersion: () => "2.4.0-rc.2",
    fetchImpl,
    now: () => clock,
  });

  const first = await checker.check();
  assert.equal(first.status, "listed");
  assert.equal(first.installed, "2.4.0-rc.2");
  assert.deepEqual(first.versions.map((v) => v.version), ["2.5.0", "2.4.1"]);
  assert.equal(calls, 1);

  clock += 10_000;
  const cached = await checker.check();
  assert.equal(cached, first);
  assert.equal(calls, 1);

  const forced = await checker.check({ force: true });
  assert.equal(forced.status, "listed");
  assert.equal(calls, 2);
});

test("createVersionChecker falls back to tags when releases list is empty", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes("/releases")) return { ok: true, status: 200, async json() { return []; } };
    return { ok: true, status: 200, async json() { return [{ name: "v2.4.0" }, { name: "v2.3.0" }]; } };
  };
  const checker = createVersionChecker({ getInstalledVersion: () => "2.4.0-rc.2", fetchImpl });
  const res = await checker.check();
  assert.equal(res.status, "listed");
  assert.deepEqual(res.versions.map((v) => v.version), ["2.4.0"]);
  assert.equal(urls.length, 2);
});

test("createVersionChecker classifies HTTP and network failures without throwing", async () => {
  const rateLimited = createVersionChecker({
    getInstalledVersion: () => "2.4.0-rc.2",
    fetchImpl: async () => ({ ok: false, status: 403 }),
  });
  const r1 = await rateLimited.check();
  assert.equal(r1.status, "refused");
  assert.equal(r1.problem, "rate-limit");

  const offline = createVersionChecker({
    getInstalledVersion: () => "2.4.0-rc.2",
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  const r2 = await offline.check();
  assert.equal(r2.status, "refused");
  assert.equal(r2.problem, "network");
});

test("spig-toolkit.checkVersions is exposed in RPC endpoints and dispatches force flag", async () => {
  assert.ok(TOOLKIT_RPC_ENDPOINTS.includes("checkVersions"));
  const seen = [];
  const res = await dispatchToolkitRpc({}, "checkVersions", { force: true }, {
    versionChecker: {
      async check(opts) {
        seen.push(opts);
        return { status: "listed", installed: "2.4.0-rc.2", checkedAt: 1, versions: [] };
      },
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(seen, [{ force: true }]);
});
