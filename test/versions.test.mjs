import assert from "node:assert/strict";
import test from "node:test";
import {
  parseSemver,
  compareSemver,
  classifyInstallSource,
  findReleaseTarball,
  isTrustedReleaseTarballUrl,
  createVersionChecker,
  createVersionInstaller,
} from "../src/core/versions.js";
import { dispatchToolkitRpc, registerToolkitRpc, TOOLKIT_RPC_ENDPOINTS } from "../src/core/rpc.js";

function memRestartStore() {
  let value = null;
  return {
    get: () => value,
    set: (v) => { value = v; },
  };
}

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
    restartStore: memRestartStore(),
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
  const checker = createVersionChecker({ getInstalledVersion: () => "2.4.0-rc.2", fetchImpl, restartStore: memRestartStore() });
  const res = await checker.check();
  assert.equal(res.status, "listed");
  assert.deepEqual(res.versions.map((v) => v.version), ["2.4.0"]);
  assert.equal(urls.length, 2);
});

test("createVersionChecker classifies HTTP and network failures without throwing", async () => {
  const rateLimited = createVersionChecker({
    getInstalledVersion: () => "2.4.0-rc.2",
    fetchImpl: async () => ({ ok: false, status: 403 }),
    restartStore: memRestartStore(),
  });
  const r1 = await rateLimited.check();
  assert.equal(r1.status, "refused");
  assert.equal(r1.problem, "rate-limit");

  const offline = createVersionChecker({
    getInstalledVersion: () => "2.4.0-rc.2",
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    restartStore: memRestartStore(),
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

test('findReleaseTarball extracts only trusted GitHub release .tgz assets matching the package', () => {
  const validUrl = 'https://github.com/spigknot/spig-dsh-toolkit/releases/download/v2.6.0-rc.5/spig-dsh-toolkit-2.6.0-rc.5.tgz';
  assert.equal(isTrustedReleaseTarballUrl(validUrl, 'spigknot/spig-dsh-toolkit'), true);
  assert.equal(isTrustedReleaseTarballUrl('https://evil.example/spigknot/spig-dsh-toolkit/releases/download/v2.6.0-rc.5/spig-dsh-toolkit-2.6.0-rc.5.tgz', 'spigknot/spig-dsh-toolkit'), false);
  assert.equal(isTrustedReleaseTarballUrl('https://github.com/other/repo/releases/download/v2.6.0-rc.5/spig-dsh-toolkit-2.6.0-rc.5.tgz', 'spigknot/spig-dsh-toolkit'), false);
  assert.equal(isTrustedReleaseTarballUrl('https://github.com/spigknot/spig-dsh-toolkit/releases/download/v2.6.0-rc.5/setup.exe', 'spigknot/spig-dsh-toolkit'), false);

  const found = findReleaseTarball({
    assets: [
      { name: 'spig-dsh-toolkit-2.6.0-rc.5.tgz.sha256', browser_download_url: `${validUrl}.sha256` },
      { name: 'spig-dsh-toolkit-2.6.0-rc.5.tgz', browser_download_url: validUrl },
    ],
  }, { version: '2.6.0-rc.5' });
  assert.equal(found.assetUrl, validUrl);
  assert.equal(found.assetName, 'spig-dsh-toolkit-2.6.0-rc.5.tgz');

  const untrusted = findReleaseTarball({
    assets: [
      { name: 'spig-dsh-toolkit-2.6.0-rc.5.tgz', browser_download_url: 'https://evil.example/spig-dsh-toolkit-2.6.0-rc.5.tgz' },
    ],
  }, { version: '2.6.0-rc.5' });
  assert.equal(untrusted.assetUrl, null);

  assert.equal(classifyInstallSource('link:D:/dev/toolkit'), 'link');
  assert.equal(classifyInstallSource('file:D:/rel/pkg.tgz'), 'file');
  assert.equal(classifyInstallSource(validUrl), 'tarball');
  assert.equal(classifyInstallSource('spig-dsh-toolkit@2.6.0'), 'registry');
});

test('createVersionInstaller performs preflight, remove+install with expected check, and records pendingRestart', async () => {
  const assetUrl = 'https://github.com/spigknot/spig-dsh-toolkit/releases/download/v2.6.0-rc.5/spig-dsh-toolkit-2.6.0-rc.5.tgz';
  const ops = [];
  const restartStore = memRestartStore();
  const fetchImpl = async (url, init) => {
    if (init?.method === 'HEAD') {
      ops.push(['HEAD', url]);
      return { ok: true, status: 200 };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return [{
          tag_name: 'v2.6.0-rc.5',
          prerelease: true,
          published_at: '2026-12-29T16:22:47Z',
          html_url: 'https://github.com/spigknot/spig-dsh-toolkit/releases/tag/v2.6.0-rc.5',
          assets: [{ name: 'spig-dsh-toolkit-2.6.0-rc.5.tgz', browser_download_url: assetUrl }],
        }];
      },
    };
  };
  let pendingSeenDuringInstall = null;
  const pm = {
    async listBundles() {
      return [{ name: 'spig-dsh-toolkit', version: '2.6.0-rc.4', installed: true, enabled: true, removable: true, source: 'file:D:/rel/spig-dsh-toolkit-2.6.0-rc.4.tgz' }];
    },
    async removeBundle(name) {
      ops.push(['remove', name]);
      return { changed: true, application: 'applied', stage: 'remove', target: name };
    },
    async installBundle(spec, opts) {
      ops.push(['install', spec, opts]);
      pendingSeenDuringInstall = restartStore.get();
      return { changed: true, application: 'applied', stage: 'enable', target: 'spig-dsh-toolkit', version: '2.6.0-rc.5' };
    },
  };
  const checker = createVersionChecker({
    getInstalledVersion: () => '2.6.0-rc.4',
    fetchImpl,
    getPluginManager: () => pm,
    restartStore,
  });
  const installer = createVersionInstaller({
    versionChecker: checker,
    getPluginManager: () => pm,
    getInstalledVersion: () => '2.6.0-rc.4',
    fetchImpl,
    existsSyncImpl: () => true,
    restartStore,
    now: () => 42_000,
  });

  const outcome = await installer.install({ version: '2.6.0-rc.5' });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.value.to, '2.6.0-rc.5');
  assert.equal(outcome.value.rebootRequired, true);
  assert.deepEqual(ops, [
    ['HEAD', assetUrl],
    ['remove', 'spig-dsh-toolkit'],
    ['install', assetUrl, { enabled: true, expected: { name: 'spig-dsh-toolkit', version: '2.6.0-rc.5' } }],
  ]);
  assert.equal(pendingSeenDuringInstall?.to, '2.6.0-rc.5');
  assert.equal(restartStore.get()?.to, '2.6.0-rc.5');
  const postCheck = await checker.check();
  assert.equal(postCheck.pendingRestart?.to, '2.6.0-rc.5');
});

test('createVersionInstaller rolls back to previousSource if installBundle fails after removeBundle', async () => {
  const assetUrl = 'https://github.com/spigknot/spig-dsh-toolkit/releases/download/v2.6.0-rc.5/spig-dsh-toolkit-2.6.0-rc.5.tgz';
  const previousSource = 'file:D:/rel/spig-dsh-toolkit-2.6.0-rc.4.tgz';
  const calls = [];
  const fetchImpl = async (_url, init) => {
    if (init?.method === 'HEAD') return { ok: true, status: 200 };
    return {
      ok: true,
      status: 200,
      async json() {
        return [{
          tag_name: 'v2.6.0-rc.5',
          assets: [{ name: 'spig-dsh-toolkit-2.6.0-rc.5.tgz', browser_download_url: assetUrl }],
        }];
      },
    };
  };
  const pm = {
    async listBundles() {
      return [{ name: 'spig-dsh-toolkit', version: '2.6.0-rc.4', installed: true, enabled: true, removable: true, source: previousSource }];
    },
    async removeBundle(name) {
      calls.push(['remove', name]);
      return { changed: true, application: 'applied', stage: 'remove', target: name };
    },
    async installBundle(spec) {
      calls.push(['install', spec]);
      if (spec === assetUrl) {
        return {
          changed: false,
          application: 'failed',
          stage: 'install',
          error: { code: 'incompatible-version', incompatible: [{ name: 'spig-dsh-toolkit', version: '2.6.0-rc.5', runtimeVersion: '0.3.0-rc.5', requirements: { 'engines.dsh': '0.4.0' } }] },
        };
      }
      return { changed: true, application: 'applied', stage: 'enable', target: 'spig-dsh-toolkit' };
    },
  };
  const rollbackRestarts = memRestartStore();
  const checker = createVersionChecker({ getInstalledVersion: () => '2.6.0-rc.4', fetchImpl, restartStore: rollbackRestarts });
  const installer = createVersionInstaller({
    versionChecker: checker,
    getPluginManager: () => pm,
    getInstalledVersion: () => '2.6.0-rc.4',
    fetchImpl,
    existsSyncImpl: () => true,
    restartStore: rollbackRestarts,
  });
  const outcome = await installer.install({ version: '2.6.0-rc.5' });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'incompatible-version');
  assert.equal(outcome.restored, true);
  assert.equal(rollbackRestarts.get(), null);
  assert.match(outcome.message, /engines\.dsh 0\.4\.0/);
  assert.deepEqual(calls, [
    ['remove', 'spig-dsh-toolkit'],
    ['install', assetUrl],
    ['install', previousSource],
  ]);
});

test('createVersionInstaller skips removeBundle when previous local tarball is missing or preflight fails', async () => {
  const assetUrl = 'https://github.com/spigknot/spig-dsh-toolkit/releases/download/v2.6.0-rc.5/spig-dsh-toolkit-2.6.0-rc.5.tgz';
  let headStatus = 503;
  const ops = [];
  const fetchImpl = async (_url, init) => {
    if (init?.method === 'HEAD') return { ok: headStatus >= 200 && headStatus < 300, status: headStatus };
    return {
      ok: true,
      status: 200,
      async json() {
        return [{
          tag_name: 'v2.6.0-rc.5',
          assets: [{ name: 'spig-dsh-toolkit-2.6.0-rc.5.tgz', browser_download_url: assetUrl }],
        }];
      },
    };
  };
  const pm = {
    async listBundles() {
      return [{ name: 'spig-dsh-toolkit', version: '2.6.0-rc.4', installed: true, enabled: true, removable: true, source: 'file:D:/gone/old.tgz' }];
    },
    async removeBundle() { ops.push('remove'); return { application: 'applied' }; },
    async installBundle(spec) { ops.push(['install', spec]); return { changed: true, application: 'restart-required', restartReason: 'package-moved' }; },
  };
  const checker = createVersionChecker({ getInstalledVersion: () => '2.6.0-rc.4', fetchImpl, restartStore: memRestartStore() });
  const installer = createVersionInstaller({
    versionChecker: checker,
    getPluginManager: () => pm,
    getInstalledVersion: () => '2.6.0-rc.4',
    fetchImpl,
    existsSyncImpl: () => false,
    restartStore: memRestartStore(),
  });
  const failedPreflight = await installer.install({ version: '2.6.0-rc.5' });
  assert.equal(failedPreflight.ok, false);
  assert.equal(failedPreflight.code, 'download-unavailable');
  assert.deepEqual(ops, []);

  headStatus = 200;
  const directOk = await installer.install({ version: '2.6.0-rc.5' });
  assert.equal(directOk.ok, true);
  assert.equal(directOk.value.application, 'restart-required');
  assert.deepEqual(ops, [['install', assetUrl]]);
});

test('spig-toolkit.installVersion RPC requires browser owner and validates payload', async () => {
  assert.ok(TOOLKIT_RPC_ENDPOINTS.includes('installVersion'));
  const bad = await dispatchToolkitRpc({}, 'installVersion', { version: '' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'toolkit/bad-request');

  const routes = new Map();
  const browserPeer = { principal: { kind: 'owner' } };
  let admittedPeer = null;
  const connection = {
    browserPeer,
    admit: () => (admittedPeer ? { peer: admittedPeer } : { rejection: 'denied' }),
    fetch: { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } },
  };
  const ctx = {
    get: (key) => (key === 'connection' ? connection : undefined),
    inject(deps, fn) { fn({ get: (k) => (k === 'connection' ? connection : {}), effect: (e) => e() }); },
  };
  registerToolkitRpc(ctx, { identity: { version: '2.6.0-rc.4' }, status: () => ({}) }, {
    versionInstaller: { async install({ version }) { return { ok: true, value: { status: 'installed', to: version, rebootRequired: true } }; } },
  });
  const route = routes.get('/api/spig-toolkit.installVersion');
  assert.ok(route);
  const req = () => new Request('http://127.0.0.1/api/spig-toolkit.installVersion', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'spig-toolkit.installVersion', payload: { version: '2.6.0-rc.5' } }),
  });

  const forbidden = await route.fetch(req());
  assert.equal(forbidden.status, 403);

  admittedPeer = browserPeer;
  const allowed = await route.fetch(req());
  assert.equal(allowed.status, 200);
  const body = await allowed.json();
  assert.equal(body.result.ok, true);
  assert.equal(body.result.value.to, '2.6.0-rc.5');
  assert.equal(body.result.value.rebootRequired, true);
});
