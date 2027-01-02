import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import vm from "node:vm";

import { ComponentStateStore } from "../src/core/state-store.js";
import { createComponentRegistry } from "../src/core/registry.js";
import { ToolkitComponentManager } from "../src/core/lifecycle.js";
import { detectLegacyConflict } from "../src/core/conflict-detector.js";
import { dispatchToolkitRpc } from "../src/core/rpc.js";
import { GeneralConfigsStore } from "../src/components/general-configs/store.js";
import { dispatchGeneralRpc } from "../src/components/general-configs/rpc.js";
import { DEFAULT_COMPONENTS } from "../src/components/index.js";
import { FavoritesStore } from '../src/components/archive-manager/favorites.js';
import { ArchiveSettingsStore } from '../src/components/archive-manager/settings.js';

for (const [Store, change, invalid] of [
  [ComponentStateStore, store => store.setEnabled('demo', true), {components: []}],
  [GeneralConfigsStore, store => store.update({sidebarBottom: {settingsGear: true}}), {settings: null}],
  [ArchiveSettingsStore, store => store.update({sidebarEntry: true}), {settings: 5}],
  [FavoritesStore, store => store.set('s1', true), {favoriteSessionIds: 'not-an-array'}],
]) {
  test(`${Store.name}: invalid document envelopes are not empty writable stores`, async t => {
    const dir = makeTempDir();
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const filePath = join(dir, 'invalid.json');
    const original = JSON.stringify({version: 1, ...invalid});
    writeFileSync(filePath, original);
    const store = new Store({filePath, onWarn() {}});
    await assert.rejects(change(store), /read.only|corrupt/i);
    assert.equal(readFileSync(filePath, 'utf8'), original);
  });
  test(`${Store.name}: unreadable storage never commits a delta over unknown state`, async t => {
    const dir = makeTempDir();
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const warnings = [];
    const store = new Store({filePath: dir, onWarn: msg => warnings.push(msg)});
    assert.equal(warnings.length, 1);
    // The read failed, but writes could now succeed (transient sharing violation).
    let writes = 0;
    store._persist = store._persistState = async () => { writes++; };
    await assert.rejects(change(store), /read.only|corrupt/i);
    assert.equal(writes, 0);
  });
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "spig-dsh-toolkit-test-"));
}

function createMockCordisContext({ activeLegacyPlugins = [] } = {}) {
  const mounted = new Map();
  const registry = new Map();
  for (const name of activeLegacyPlugins) {
    registry.set({ name }, { disposed: false, runtime: { name } });
  }

  const ctx = {
    [Symbol.for('cordis.root')]: { registry },
    logger: { info() {}, warn() {}, error() {} },
    on() { return () => {}; },
    plugin(pluginDef, config) {
      let disposed = false;
      const effects = [];
      const subCtx = {
        effect(fn) {
          const cleanup = fn();
          if (typeof cleanup === "function") effects.push(cleanup);
        },
      };
      pluginDef.apply(subCtx, config);
      const fork = {
        get disposed() { return disposed; },
        dispose() {
          if (disposed) return;
          disposed = true;
          for (const cleanup of effects.splice(0)) cleanup();
          mounted.delete(pluginDef.name);
        },
      };
      mounted.set(pluginDef.name, { pluginDef, config, fork });
      return fork;
    },
  };
  return { ctx, mounted };
}

function createFakeComponents() {
  const log = [];
  const makeComp = (id, title, legacyPluginNames) => ({
    id,
    title,
    description: `${title} description`,
    defaultEnabled: true,
    settingsSectionId: id,
    legacyPluginNames,
    hostPlugin: {
      name: `spig-dsh-toolkit:${id}`,
      inject: [],
      apply(ctx) {
        log.push(`mount:${id}`);
        ctx.effect(() => () => {
          log.push(`unmount:${id}`);
        });
      },
    },
  });
  return {
    log,
    components: [
      makeComp("subscriptions", "Subscriptions", ["spig-dsh-subscriptions"]),
      makeComp("thinking-provider", "Thinking Provider", ["spig-dsh-thinking-provider"]),
    ],
  };
}

test("ComponentStateStore persists toggles across restarts and handles corrupt files", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "components.json");
  try {
    const store1 = new ComponentStateStore({
      filePath,
      defaults: { subscriptions: true, "thinking-provider": true },
    });
    assert.equal(store1.isEnabled("subscriptions"), true);
    assert.equal(store1.isEnabled("thinking-provider"), true);

    await store1.setEnabled("subscriptions", false);

    // Simulate restart with fresh store instance
    const store2 = new ComponentStateStore({
      filePath,
      defaults: { subscriptions: true, "thinking-provider": true },
    });
    assert.equal(store2.isEnabled("subscriptions"), false);
    assert.equal(store2.isEnabled("thinking-provider"), true);

    // Corrupt file falls back gracefully to defaults
    writeFileSync(filePath, "{not valid json", "utf8");
    const warnings = [];
    const store3 = new ComponentStateStore({
      filePath,
      defaults: { subscriptions: true, "thinking-provider": false },
      onWarn: (msg) => warnings.push(msg),
    });
    assert.equal(store3.isEnabled("subscriptions"), true);
    assert.equal(store3.isEnabled("thinking-provider"), false);
    assert.equal(warnings.length, 1);
    await assert.rejects(store3.setEnabled('subscriptions', false), /read-only/);
    const general = new GeneralConfigsStore({filePath, onWarn() {}});
    await assert.rejects(general.update({}), /read-only/);
    assert.equal(readFileSync(filePath, 'utf8'), '{not valid json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ComponentStateStore keeps last confirmed state when persistence fails", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "components.json");
  try {
    const store = new ComponentStateStore({ filePath, defaults: { demo: false, other: true } });
    assert.equal(store.isEnabled("demo"), false);
    const failing = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    store._persistState = async () => { throw failing; };
    await assert.rejects(store.setEnabled("demo", true), /disk full/);
    // Memory, snapshot and disk all keep the last confirmed value.
    assert.equal(store.isEnabled("demo"), false);
    assert.deepEqual(store.snapshot(), { demo: false, other: true });
    assert.throws(() => readFileSync(filePath, "utf8"), /ENOENT/);
    // Recovery without restart once the disk is writable again.
    delete store._persistState;
    await store.setEnabled("demo", true);
    assert.equal(store.isEnabled("demo"), true);
    const reopened = new ComponentStateStore({ filePath, defaults: { demo: false, other: true } });
    assert.equal(reopened.isEnabled("demo"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed toggle leaves fork mounted, disk and status untouched", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "components.json");
  try {
    const { components } = createFakeComponents();
    const registry = createComponentRegistry(components);
    const store = new ComponentStateStore({ filePath, defaults: registry.defaults() });
    const { ctx, mounted } = createMockCordisContext();
    const manager = new ToolkitComponentManager(ctx, {}, { registry, store });
    manager.mountEnabled();
    assert.equal(mounted.size, 2);
    store._persistState = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
    await assert.rejects(manager.setEnabled("subscriptions", false), /disk full/);
    assert.equal(mounted.size, 2, "a refused write must not touch the running fork");
    assert.equal(mounted.has("spig-dsh-toolkit:subscriptions"), true);
    const st = manager.statusOf("subscriptions");
    assert.equal(st.enabled, true);
    assert.equal(st.active, true);
    const reopened = new ComponentStateStore({ filePath, defaults: registry.defaults() });
    assert.equal(reopened.isEnabled("subscriptions"), true);
    // The toggle chain is not poisoned: the next valid toggle works.
    delete store._persistState;
    const s1 = await manager.setEnabled("subscriptions", false);
    assert.equal(s1.enabled, false);
    assert.equal(s1.active, false);
    assert.equal(mounted.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("newer state versions are ignored without overwriting the file", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "components.json");
  try {
    const original = JSON.stringify({ version: 999, components: { demo: true } });
    writeFileSync(filePath, original, "utf8");
    const warnings = [];
    const store = new ComponentStateStore({
      filePath,
      defaults: { demo: false },
      onWarn: (msg) => warnings.push(msg),
    });
    assert.equal(store.isEnabled("demo"), false);
    assert.equal(warnings.length, 1);
    assert.equal(readFileSync(filePath, "utf8"), original);
    await assert.rejects(store.setEnabled("demo", true), /read-only/);
    assert.equal(readFileSync(filePath, "utf8"), original);
    assert.equal(store.isEnabled("demo"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ToolkitComponentManager supports both active, single active, all disabled, and dynamic toggles", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "components.json");
  try {
    const { log, components } = createFakeComponents();
    const registry = createComponentRegistry(components);
    const store = new ComponentStateStore({ filePath, defaults: registry.defaults() });
    const { ctx, mounted } = createMockCordisContext();
    const manager = new ToolkitComponentManager(ctx, {}, { registry, store });

    // 1. Both enabled
    manager.mountEnabled();
    assert.equal(mounted.size, 2);
    assert.deepEqual(log, ["mount:subscriptions", "mount:thinking-provider"]);

    // 2. Disable subscriptions only -> unmounts immediately, thinking-provider stays active
    const s1 = await manager.setEnabled("subscriptions", false);
    assert.equal(s1.enabled, false);
    assert.equal(s1.active, false);
    assert.equal(mounted.size, 1);
    assert.equal(mounted.has("spig-dsh-toolkit:thinking-provider"), true);
    assert.deepEqual(log, ["mount:subscriptions", "mount:thinking-provider", "unmount:subscriptions"]);

    // 3. Disable thinking-provider -> both disabled, zero active forks
    const s2 = await manager.setEnabled("thinking-provider", false);
    assert.equal(s2.enabled, false);
    assert.equal(s2.active, false);
    assert.equal(mounted.size, 0);

    // 4. Re-enable only subscriptions
    const s3 = await manager.setEnabled("subscriptions", true);
    assert.equal(s3.enabled, true);
    assert.equal(s3.active, true);
    assert.equal(mounted.size, 1);
    assert.equal(mounted.has("spig-dsh-toolkit:subscriptions"), true);

    // 5. Dispose all on plugin shutdown
    manager.disposeAll();
    assert.equal(mounted.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queued disable/enable waits for asynchronous cleanup before reusing the provider', async () => {
  const registry = createComponentRegistry(createFakeComponents().components);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  const store = { isEnabled: () => true, async setEnabled() {} };
  const manager = new ToolkitComponentManager({ plugin() {
    count++;
    return { async dispose() { started.resolve(); await release.promise; } };
  } }, {}, { registry, store, logger: {} });
  manager.mountEnabled();
  const off = manager.setEnabled('subscriptions', false);
  await started.promise;
  const on = manager.setEnabled('subscriptions', true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 2, 'the old provider still owns asynchronous resources');
  release.resolve();
  await Promise.all([off, on]);
  assert.equal(count, 3);
});

test("status refreshes reuse one conflict scan until a component is toggled", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "components.json");
  try {
    const { components } = createFakeComponents();
    const registry = createComponentRegistry(components);
    const store = new ComponentStateStore({ filePath, defaults: registry.defaults() });
    const { ctx, mounted } = createMockCordisContext();
    let scans = 0;
    const conflictDetector = () => {
      scans += 1;
      return { hasConflict: false, conflictingPlugins: [] };
    };
    const manager = new ToolkitComponentManager(ctx, {}, { registry, store, conflictDetector });

    manager.mountEnabled();
    for (let i = 0; i < 100; i++) manager.status();
    assert.equal(scans, components.length, "a boot flood of status events must not rescan the inventory");

    await manager.setEnabled("subscriptions", false);
    await manager.setEnabled("subscriptions", true);
    for (let i = 0; i < 100; i++) manager.status();
    assert.equal(scans, components.length * 3, "each user toggle may rescan once, then the result is reused");
    assert.equal(mounted.has("spig-dsh-toolkit:subscriptions"), true);
    assert.equal(manager.statusOf("subscriptions").conflict, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RPC snapshots and pushed revisions share an instance id distinct across remounts of the same build', async t => {
  const registry = createComponentRegistry(createFakeComponents().components);
  const store = { isEnabled: () => true };
  const instances = new Set();
  for (let i = 0; i < 2; i++) {
    const { ctx } = createMockCordisContext();
    const manager = new ToolkitComponentManager(ctx, {}, {registry, store, identity: {version: '1', buildId: 'same'}});
    t.after(() => manager.disposeAll());
    const events = [];
    manager.subscribe(event => events.push(event));
    await manager.mountEnabled();
    const {value} = await dispatchToolkitRpc(manager, 'status', {});
    assert.ok(value.instanceId);
    assert.equal(events.at(-1).instanceId, value.instanceId);
    assert.deepEqual(events.at(-1).identity, value.identity);
    instances.add(value.instanceId);
  }
  assert.equal(instances.size, 2);
});

test('real Cordis can mount children after inventory, but never after the parent has been disposed', async () => {
  const { Context } = await import('@deepseek-ai/cordis');
  for (const disposeFirst of [true, false]) {
    const ctx = new Context();
    const {components, log} = createFakeComponents();
    const inventory = Promise.withResolvers();
    ctx.reflect.provide('pluginManager', { listPlugins: () => inventory.promise });
    let boot;
    const parent = ctx.plugin({name:'async-parent', apply(child) {
      const manager = new ToolkitComponentManager(child, {}, { registry:createComponentRegistry(components), store:{isEnabled:()=>true}, logger:{} });
      boot = manager.mountEnabled();
      child.effect(() => () => manager.disposeAll());
    }});
    await parent;
    assert.deepEqual(log, []);
    if (disposeFirst) await parent.dispose();
    inventory.resolve([]);
    await boot;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(log, disposeFirst ? [] : ['mount:subscriptions','mount:thinking-provider']);
    if (!disposeFirst) await parent.dispose();
  }
});

test('DSH inventory uses moduleName and enabled state even when a bundle has multiple entries', async t => {
  const { ctx } = createMockCordisContext();
  const { components, log } = createFakeComponents();
  const registry = createComponentRegistry(components);
  const store = { isEnabled: () => true };
  ctx.get = key => key === 'pluginManager' ? {
    async listPlugins() { return [
      {entryId:'one', moduleName:'spig-dsh-thinking-provider', enabled:true, fiberPhase:'loading'},
      {entryId:'two', moduleName:'spig-dsh-subscriptions', enabled:false, fiberPhase:null},
    ]; },
    async listBundles() { return [{name:'spig-dsh-subscriptions',enabled:true,rows:[{entryId:'two'}]}]; },
  } : null;
  const manager = new ToolkitComponentManager(ctx, {}, { registry, store });
  t.after(() => manager.disposeAll());
  await manager.mountEnabled();
  assert.deepEqual(log, ['mount:subscriptions']);
  assert.equal(manager.statusOf('thinking-provider').state, 'conflict');
});

test('asynchronous plugin inventory blocks legacy bundles before activation, not during status reads', async t => {
  const { ctx } = createMockCordisContext();
  const { components, log } = createFakeComponents();
  const registry = createComponentRegistry(components);
  const store = { isEnabled: () => true, async setEnabled() {} };
  const inventory = Promise.withResolvers();
  let calls = 0;
  ctx.get = key => key === 'pluginManager' ? {listBundles: async () => ++calls === 1 ? inventory.promise : []} : null;
  const manager = new ToolkitComponentManager(ctx, {}, { registry, store });
  t.after(() => manager.disposeAll());
  const boot = manager.mountEnabled();
  assert.deepEqual(log, []);
  manager.status();
  inventory.resolve([{name: 'spig-dsh-thinking-provider', enabled: true}, {name:'spig-dsh-subscriptions',enabled:false}]);
  await boot;
  assert.deepEqual(log, ['mount:subscriptions']);
  assert.equal(manager.statusOf('thinking-provider').state, 'conflict');
  assert.equal(calls, 1);
  await manager.setEnabled('thinking-provider', true);
  assert.equal(manager.statusOf('thinking-provider').state, 'active');
  assert.equal(calls, 2);
});

test('real Cordis runtime names prevent duplicate mounting and disposal releases the name', async t => {
  const { Context } = await import('@deepseek-ai/cordis');
  const ctx = new Context();
  const { components, log } = createFakeComponents();
  const legacy = ctx.plugin({name: 'spig-dsh-thinking-provider', apply() {}});
  await legacy;
  t.after(() => legacy.dispose());
  const registry = createComponentRegistry(components);
  const store = { isEnabled: () => true, async setEnabled() {} };
  const manager = new ToolkitComponentManager(ctx, {}, { registry, store, logger: {} });
  t.after(() => manager.disposeAll());
  await manager.mountEnabled();
  assert.equal(manager.statusOf('thinking-provider').state, 'conflict');
  assert.ok(!log.includes('mount:thinking-provider'));
  await legacy.dispose();
  assert.equal(detectLegacyConflict(ctx, components[1]).hasConflict, false);
  assert.equal((await manager.setEnabled('thinking-provider', true)).state, 'active');
});

test("ToolkitComponentManager detects legacy plugin conflict and skips duplicate mount", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "components.json");
  try {
    const { log, components } = createFakeComponents();
    const registry = createComponentRegistry(components);
    const store = new ComponentStateStore({ filePath, defaults: registry.defaults() });
    const { ctx, mounted } = createMockCordisContext({
      activeLegacyPlugins: ["spig-dsh-subscriptions"],
    });
    const manager = new ToolkitComponentManager(ctx, {}, { registry, store });

    manager.mountEnabled();

    // subscriptions skipped due to conflict; thinking-provider mounted normally
    assert.equal(mounted.size, 1);
    assert.equal(mounted.has("spig-dsh-toolkit:subscriptions"), false);
    assert.equal(mounted.has("spig-dsh-toolkit:thinking-provider"), true);
    assert.deepEqual(log, ["mount:thinking-provider"]);

    const status = manager.status();
    const subStatus = status.components.find((c) => c.id === "subscriptions");
    const tpStatus = status.components.find((c) => c.id === "thinking-provider");
    assert.equal(subStatus.active, false);
    assert.ok(subStatus.conflict?.hasConflict);
    assert.deepEqual(subStatus.conflict.conflictingPlugins, ["spig-dsh-subscriptions"]);
    assert.equal(tpStatus.active, true);
    assert.equal(tpStatus.conflict, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Thinking order is persisted before broadcast and survives component toggles and restarts', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const filePath = join(dir, 'components.json');
  const registry = createComponentRegistry(createFakeComponents().components);
  const store = new ComponentStateStore({filePath, defaults: registry.defaults()});
  const manager = new ToolkitComponentManager(createMockCordisContext().ctx, {}, {registry, store});
  t.after(() => manager.disposeAll());
  await manager.mountEnabled();
  const updates = [];
  manager.subscribe(s => updates.push(s.providerOrder));
  const order = {enabled: true, ids: ['zen', 'alpha']};
  const save = payload => dispatchToolkitRpc(manager, 'setProviderOrder', payload);
  assert.equal((await save(order)).ok, true);
  assert.deepEqual(updates, [order]);
  assert.equal((await save({enabled: true, ids: ['dup', 'dup']})).ok, false);
  await manager.setEnabled('subscriptions', false);
  assert.deepEqual(new ComponentStateStore({filePath}).providerOrder, order);
  const discover = ids => save({append: true, ids});
  await Promise.all([discover(['beta', 'zen']), discover(['gamma', 'alpha'])]);
  const extended = {...order, ids: [...order.ids, 'beta', 'gamma']};
  assert.deepEqual(new ComponentStateStore({filePath}).providerOrder, extended);
  // Applying a partial catalogue must not demote an unavailable provider.
  await save({enabled:true, ids:['gamma','zen','beta']});
  assert.deepEqual(manager.status().providerOrder.ids, ['gamma','alpha','zen','beta']);
  const disabled = {...extended, enabled: false};
  await save(disabled);
  await discover(['ignored']);
  assert.deepEqual(manager.status().providerOrder, disabled);
  store._persistState = async () => { throw new Error('write refused'); };
  assert.equal((await save(extended)).ok, false);
  assert.deepEqual(manager.status().providerOrder, disabled);
});

test('hidden providers persist independently of order, survive restarts, and preserve unavailable entries', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const filePath = join(dir, 'components.json');
  const registry = createComponentRegistry(createFakeComponents().components);
  const store = new ComponentStateStore({filePath, defaults: registry.defaults()});
  const manager = new ToolkitComponentManager(createMockCordisContext().ctx, {}, {registry, store});
  t.after(() => manager.disposeAll());
  await manager.mountEnabled();
  const save = payload => dispatchToolkitRpc(manager, 'setProviderOrder', payload);
  assert.equal((await save({enabled: false, ids: ['alpha', 'beta'], hidden: ['alpha']})).ok, true);
  assert.deepEqual(new ComponentStateStore({filePath}).providerOrder, {enabled: false, ids: ['alpha', 'beta'], hidden: ['alpha']});
  // Invalid hidden lists are rejected without mutating state.
  assert.equal((await save({enabled: false, ids: ['alpha', 'beta'], hidden: ['dup', 'dup']})).ok, false);
  assert.equal((await save({enabled: false, ids: ['alpha', 'beta'], hidden: 'alpha'})).ok, false);
  assert.deepEqual(manager.status().providerOrder, {enabled: false, ids: ['alpha', 'beta'], hidden: ['alpha']});
  // Saving a partial catalogue preserves the hidden flag of unavailable providers.
  assert.equal((await save({enabled: true, ids: ['beta', 'gamma'], hidden: ['gamma']})).ok, true);
  assert.deepEqual(manager.status().providerOrder, {enabled: true, ids: ['alpha', 'beta', 'gamma'], hidden: ['alpha', 'gamma']});
  // Auto-discovered providers preserve hidden entries.
  assert.equal((await save({append: true, ids: ['delta']})).ok, true);
  assert.deepEqual(manager.status().providerOrder, {enabled: true, ids: ['alpha', 'beta', 'gamma', 'delta'], hidden: ['alpha', 'gamma']});
  // Clearing visible hidden providers removes only visible ones, keeping unavailable ones.
  assert.equal((await save({enabled: true, ids: ['beta', 'gamma', 'delta'], hidden: []})).ok, true);
  assert.deepEqual(manager.status().providerOrder, {enabled: true, ids: ['alpha', 'beta', 'gamma', 'delta'], hidden: ['alpha']});
  // Clearing the last hidden provider drops the empty hidden property.
  assert.equal((await save({enabled: false, ids: ['alpha', 'beta', 'gamma', 'delta'], hidden: []})).ok, true);
  assert.deepEqual(new ComponentStateStore({filePath}).providerOrder, {enabled: false, ids: ['alpha', 'beta', 'gamma', 'delta']});
});

test("dispatchToolkitRpc handles status, setComponent, and invalid requests", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "components.json");
  try {
    const { components } = createFakeComponents();
    const registry = createComponentRegistry(components);
    const store = new ComponentStateStore({ filePath, defaults: registry.defaults() });
    const { ctx } = createMockCordisContext();
    const manager = new ToolkitComponentManager(ctx, {}, { registry, store });
    manager.mountEnabled();

    const statusRes = await dispatchToolkitRpc(manager, "status", {});
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.value.components.length, 2);

    const toggleRes = await dispatchToolkitRpc(manager, "setComponent", { id: "thinking-provider", enabled: false });
    assert.equal(toggleRes.ok, true);
    assert.equal(toggleRes.value.component.enabled, false);
    assert.equal(toggleRes.value.component.active, false);

    const badRes = await dispatchToolkitRpc(manager, "setComponent", { id: "subscriptions", enabled: "yes" });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error.code, "toolkit/bad-request");
    assert.deepEqual(badRes.error.details, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("built lib/client.js loads via window.__ModuleLoader__ and exports apply/inject/name", () => {
  const clientPath = join(process.cwd(), "lib", "client.js");
  const code = readFileSync(clientPath, "utf8");
  let loaded = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded = entry;
        },
      },
    },
    console,
  };
  vm.runInNewContext(code, sandbox, { filename: "lib/client.js" });
  assert.ok(loaded, "window.__ModuleLoader__.load should be called");
  assert.equal(loaded.id, "spig-dsh-toolkit");
  assert.equal(typeof loaded.factory, "function");

  const fakeReact = {
    createElement: () => null,
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  };
  const exportsObj = loaded.factory((id) => {
    if (id === "react") return fakeReact;
    return {};
  });
  assert.equal(exportsObj.name, "spig-dsh-toolkit");
  assert.deepEqual([...exportsObj.inject], ["slots", "connection", "locale"]);
  assert.equal(typeof exportsObj.apply, "function");
});

test("GeneralConfigsStore ignores legacy sessionSearch preferences and preserves each feature", async () => {
  const dir = makeTempDir();
  const filePath = join(dir, "general-configs.json");
  try {
    const store1 = new GeneralConfigsStore({ filePath });
    assert.deepEqual(store1.snapshot(), { sidebarBottom: { settingsGear: true }, conversationHeader: { todoReminder: true, todoReminderMessage: "" } });
    writeFileSync(filePath, JSON.stringify({ version: 1, settings: { sidebarBottom: { sessionSearch: true, settingsGear: false } } }));
    const store2 = new GeneralConfigsStore({ filePath });
    // A file saved before the reminder existed keeps its choice and gains the default.
    assert.deepEqual(store2.snapshot(), { sidebarBottom: { settingsGear: false }, conversationHeader: { todoReminder: true, todoReminderMessage: "" } });
    await store2.update({ sidebarBottom: { sessionSearch: true, settingsGear: true } });
    await store2.update({ conversationHeader: { todoReminder: false, todoReminderMessage: " Duas\nlinhas " }, sidebarBottom: { settingsGear: "yes" } });
    await store2.update({ conversationHeader: { todoReminderMessage: 7 } });
    assert.deepEqual(JSON.parse(readFileSync(filePath)).settings, { sidebarBottom: { settingsGear: true }, conversationHeader: { todoReminder: false, todoReminderMessage: " Duas\nlinhas " } });

    const deps = {
      store: store2,
      compaction: { getView: async () => ({ current: null, providers: [] }), set: async () => ({ current: null, providers: [] }) },
    };
    const res = await dispatchGeneralRpc(deps, "get", {});
    assert.equal(res.ok, true);
    assert.deepEqual(res.value.settings.sidebarBottom, { settingsGear: true });

    const upd = await dispatchGeneralRpc(deps, "update", { sidebarBottom: { settingsGear: true } });
    assert.equal(upd.ok, true);
    assert.equal(upd.value.settings.sidebarBottom.settingsGear, true);

    const bad = await dispatchGeneralRpc(deps, "nope", {});
    assert.equal(bad.ok, false);

    const legacy = await dispatchGeneralRpc(deps, "ftsSearch", { query: "termo" });
    assert.equal(legacy.error.code, "general/not-found", "General Configs no longer processes session content");
    assert.deepEqual(bad.error.details, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import {
  DEFAULT_RATE_LIMIT_MAX_WAIT_MS,
  DEFAULT_RATE_LIMIT_WAIT,
  DEFAULT_RETRY,
  resolveRateLimitWait,
  subscriptionRetryPolicy,
} from "../components/subscriptions/lib/providers/rate-limit.js";

test("DEFAULT_COMPONENTS lists only toggleable components", () => {
  assert.deepEqual(createComponentRegistry(DEFAULT_COMPONENTS).defaults(), {
    subscriptions: true, 'thinking-provider': true, 'session-search': false,
    'general-configs': true, 'subagent-selection': true, 'archive-manager': false,
    'compaction-selector': true, mobile: true, stt: true, operations: false,
    performance: false,
  });
});

test('disabled host features never create forks, and toggles keep the same controller', async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'components.json');
  writeFileSync(statePath, JSON.stringify(Object.fromEntries(DEFAULT_COMPONENTS.map(c => [c.id, false]))));
  const forks = [];
  const { apply } = await import('../lib/index.js');
  const manager = apply({ inject() {}, effect() {}, plugin(p) { forks.push(p.name); return { dispose() {} }; }, logger: {}, get(key) { return key === 'pluginManager' ? { listPlugins: async () => [] } : undefined; } }, { statePath });
  assert.deepEqual(forks, []);
  for (const id of ['general-configs', 'subagent-selection', 'compaction-selector', 'mobile']) {
    await manager.setEnabled(id, true);
    assert.equal(manager.statusOf(id).active, true);
    await manager.setEnabled(id, false);
  }
  assert.deepEqual(forks, ['spig-dsh-toolkit:general-configs', 'spig-dsh-toolkit:subagent-selection', 'spig-dsh-toolkit:compaction-selector', 'spig-dsh-toolkit:mobile']);
});

test('actual toolkit entry successfully activates under Cordis with every feature off', async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const entry = await import('../lib/index.js');
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'components.json');
  writeFileSync(statePath, JSON.stringify(Object.fromEntries(DEFAULT_COMPONENTS.map(c => [c.id, false]))));
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const fiber = root.plugin(entry, { statePath });
  await fiber.await();
});

test('components link to their registered client settings sections', () => {
  const registry = createComponentRegistry(DEFAULT_COMPONENTS);
  assert.equal(registry.get('general-configs').settingsSectionId, 'spig-general');
  assert.equal(registry.get('subagent-selection').settingsSectionId, 'spig-subagent-selection');
  assert.equal(registry.get('archive-manager').settingsSectionId, 'spig-archive-manager');
  assert.equal(registry.get('compaction-selector').settingsSectionId, 'spig-compaction-selector');
  assert.equal(registry.get('stt').settingsSectionId, 'spig-stt');
  assert.equal(registry.get('operations')?.settingsSectionId, 'spig-operations');
  assert.equal(registry.get('performance')?.settingsSectionId, 'spig-performance');
  assert.equal(registry.get('mobile')?.settingsSectionId, 'spig-mobile');
});

test("quota waits fail fast by default: disclosed resets past 2 min end the turn", () => {
  // TOOLKIT DIVERGENCE: default ceiling is 2 min, not the upstream 6 h, so a
  // quota reset hours out (e.g. pool exhausted, recovers in ~4 h) fails the
  // turn immediately with the recovery time instead of parking the session
  // on `Retrying model request (1/10)` for hours.
  assert.equal(DEFAULT_RATE_LIMIT_MAX_WAIT_MS, 120_000);
  const wait = resolveRateLimitWait(undefined, "test: rateLimit");
  assert.deepEqual({ ...wait }, { wait: true, maxWaitMs: 120_000 });
  const policy = subscriptionRetryPolicy(DEFAULT_RETRY, DEFAULT_RATE_LIMIT_WAIT, "test");
  // The retry plugin only waits out disclosed resets within maxDelayMs; a
  // 4-hour quota reset is far past the 2-minute ceiling.
  assert.equal(policy.maxDelayMs, 120_000);
  assert.ok(14_521_000 > policy.maxDelayMs);
  // Explicit opt-in still waits out a full session window.
  const patient = subscriptionRetryPolicy(
    DEFAULT_RETRY,
    resolveRateLimitWait({ wait: true, maxWaitMs: 21_600_000 }, "test: rateLimit"),
    "test",
  );
  assert.equal(patient.maxDelayMs, 21_600_000);
});

test("a response cut off mid-stream is retried like the other transient failures", async () => {
  const { resolveRetryPolicy } = await import("@deepseek-ai/dsh-llm");
  const policy = subscriptionRetryPolicy(DEFAULT_RETRY, DEFAULT_RATE_LIMIT_WAIT, "test");
  const defaults = resolveRetryPolicy({ mode: "normal" }, "test").retryableCodes;
  // DSH's own defaults stay, whatever they become; only the cut stream is added.
  assert.deepEqual([...policy.retryableCodes].sort(), [...new Set([...defaults, "STREAM_CLOSED"])].sort());
  assert.equal(new Set(policy.retryableCodes).size, policy.retryableCodes.length);
  assert.equal(policy.maxRetries, 10, "a provider that always cuts the answer still ends the turn");
  for (const code of ["QUOTA", "AUTH", "INVALID_REQUEST", "ABORTED", "CONTEXT_WINDOW_EXCEEDED"]) {
    assert.ok(!policy.retryableCodes.includes(code), code);
  }
});

test("generalApiVersion marker exposes the cleaned generation to the supervisor", async () => {
  const { generalConfigsComponent } = await import("../src/components/general-configs.js");
  assert.equal(generalConfigsComponent.hostPlugin.generalApiVersion, 2);
});

test("the settings gear shadows settings.launcher at lower priority and unmounts with General Configs", async () => {
  const src = ["general-configs/settings-gear", "general-configs/todo-reminder", "general-configs-client"]
    .map(file => readFileSync(new URL(`../src/client/${file}.js`, import.meta.url), "utf8")).join("\n");
  const sandbox = { console };
  vm.runInNewContext(`${src}\n__createGeneralConfigsClient = createGeneralConfigsClient;`, sandbox);
  const mod = sandbox.__createGeneralConfigsClient((id) => {
    if (id === "react") {
      return { createElement: () => null, useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (fn) => fn };
    }
    throw new Error(`unexpected require(${id})`);
  });

  // Mirror DSH SlotCore single-slot rules: default priority is 0, duplicate
  // priority throws, and lowest priority renders.
  const nativeEntry = { name: "settings.launcher", priority: 0, registrant: "WC" };
  const singleEntries = [nativeEntry];
  const registerSlot = (opts, component) => {
    if (opts.name === "settings.launcher") {
      const pri = opts.priority ?? 0;
      if (singleEntries.some((e) => (e.priority ?? 0) === pri)) {
        throw new Error(`single slot "settings.launcher" already has a registration at priority ${pri}`);
      }
      const entry = { ...opts, priority: pri, component };
      singleEntries.push(entry);
      singleEntries.sort((a, b) => a.priority - b.priority);
      return () => {
        const idx = singleEntries.indexOf(entry);
        if (idx >= 0) singleEntries.splice(idx, 1);
      };
    }
    return () => {};
  };

  const makeCtx = () => {
    const cleanups = [];
    const slots = {
      inject(_key, cb) {
        const disposer = cb();
        if (typeof disposer === "function") cleanups.push(disposer);
        return () => { if (typeof disposer === "function") disposer(); };
      },
      register: registerSlot,
    };
    return {
      slots,
      locale: { register: () => () => {}, bind: () => (k) => k },
      effect(fn) {
        const d = fn();
        if (typeof d === "function") cleanups.push(d);
      },
      inject() {},
      get() { return undefined; },
      plugin(def) {
        const child = makeCtx();
        def.apply(child);
        cleanups.push(() => child._dispose());
        return { dispose: () => child._dispose() };
      },
      _dispose() {
        while (cleanups.length) { try { cleanups.pop()(); } catch {} }
      },
    };
  };

  // On by default, even before the host answers: mounting General Configs
  // shadows the native launcher; disposing the component restores it.
  const rootCtx = makeCtx();
  mod.apply(rootCtx);
  assert.equal(singleEntries.length, 2);
  assert.ok(singleEntries[0].priority < 0, "gear launcher must have priority < 0 so lowest-renders shadows native");
  assert.equal(singleEntries[0].id, undefined);
  assert.equal(singleEntries[0].order, undefined);

  rootCtx._dispose();
  assert.equal(singleEntries.length, 1);
  assert.equal(singleEntries[0], nativeEntry);});
