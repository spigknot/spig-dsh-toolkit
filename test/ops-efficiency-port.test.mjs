import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';

import { operationsComponent } from '../src/components/operations.js';
import { EFFICIENCY_SERVICE } from '../src/components/operations/service.js';
import { createComponentRegistry } from '../src/core/registry.js';
import { ComponentStateStore } from '../src/core/state-store.js';
import { ToolkitComponentManager } from '../src/core/lifecycle.js';
import { Config } from '../lib/index.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'spig-ops-port-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const plugin = operationsComponent.hostPlugin;
const paths = dir => ({ statePath: join(dir, 'series.json'), legacyMetricsPath: join(dir, 'legacy.json'), settingsPath: join(dir, 'settings.json'), legacySettingsPath: join(dir, 'provider-settings.json') });
const off = service => [service.record({}), service.fastEnabled(), service.fastOffer({ tools: [{ name: 'read' }] }), service.fastViews({})];

test('publishes in a bare Host and a sibling mounted before or after finds it', async t => {
  const config = paths(await temp(t));
  for (const opsFirst of [true, false]) {
    const host = new Context();
    let look;
    const consumer = { name: 'consumer', inject: [], apply(ctx) { look = () => ctx.get(EFFICIENCY_SERVICE); } };
    const mountOps = () => host.plugin(plugin, config);
    let ops;
    if (opsFirst) { ops = mountOps(); await ops.await(); }
    await host.plugin(consumer).await();
    if (!opsFirst) {
      assert.equal(look(), undefined, 'the consumer is already running without SPIG Ops');
      ops = mountOps(); await ops.await();
    }
    const held = look();
    assert.equal(held.version, 1);
    assert.equal(held.live, true);
    assert.equal(held.record({}), false);
    await ops.dispose();
    assert.equal(look(), undefined, 'the service leaves with its owner');
    assert.equal(held.live, false, 'a held reference knows it is dead');
    assert.deepEqual(off(held), [false, false, undefined, undefined]);
    const again = mountOps(); await again.await();
    assert.equal(look().live, true);
    assert.notEqual(look(), held);
    await again.dispose();
  }
  assert.equal(existsSync(config.statePath), false, 'mounting writes nothing');
});

test('off by default: the manager never mounts it, on it is active without web services', async t => {
  const dir = await temp(t);
  for (const enabled of [undefined, true]) {
    const host = new Context();
    const registry = createComponentRegistry([operationsComponent]);
    const store = new ComponentStateStore({ filePath: join(dir, `${enabled}.json`), defaults: { ...registry.defaults(), ...(enabled ? { operations: true } : {}) } });
    const manager = new ToolkitComponentManager(host, { operations: paths(dir) }, { registry, store, logger: { warn() {}, error() {}, info() {}, debug() {} } });
    await manager.mountEnabled();
    await new Promise(setImmediate);
    assert.equal(manager.status().components[0].state, enabled ? 'active' : 'disabled');
    assert.equal(host.get(EFFICIENCY_SERVICE)?.version, enabled ? 1 : undefined);
    await manager.disposeAll();
  }
});

test('a startup failure leaves no service behind', async t => {
  const host = new Context();
  const broken = { ...plugin, apply(ctx, config) { plugin.apply(ctx, config); throw new Error('synthetic'); } };
  const fork = host.plugin(broken, paths(await temp(t)));
  await assert.rejects(async () => { await fork.await(); });
  await fork.dispose();
  assert.equal(host.get(EFFICIENCY_SERVICE), undefined);
});

test('routes exist only with the web services and only for the owner', async t => {
  const host = new Context();
  const routes = new Map();
  const browser = { principal: { kind: 'owner' }, signal: { aborted: false } };
  let peer;
  const ops = host.plugin(plugin, paths(await temp(t)));
  await ops.await();
  assert.equal(routes.size, 0);
  const web = host.plugin({ name: 'web', inject: [], apply(ctx) {
    ctx.reflect.provide('connection', { browserPeer: browser, admit: () => (peer ? { peer } : { rejection: 401 }),
      fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } });
    ctx.reflect.provide('connection.authentication', {});
  } });
  await web.await(); await new Promise(setImmediate);
  assert.deepEqual([...routes.keys()].sort(), ['answers', 'fast', 'metrics', 'powershell', 'reports', 'screens', 'status', 'tools'].map(e => `/api/spig-operations.${e}`));
  const call = (endpoint, payload) => routes.get(`/api/spig-operations.${endpoint}`).fetch(new Request('http://x/', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: `spig-operations.${endpoint}`, payload }) }));
  for (const endpoint of ['status', 'metrics', 'fast', 'powershell', 'tools', 'reports', 'answers', 'screens']) assert.equal((await call(endpoint, {})).status, 403);
  assert.equal((await call('powershell', { enabled: false })).status, 403);
  peer = browser;
  for (const bad of [null, { path: 'cmd' }, { command: 'x' }, { enabled: 1 }, { enabled: false, path: 'x' }]) {
    assert.equal((await (await call('powershell', bad)).json()).result.error.code, 'operations/bad-request');
  }
  const status = (await (await call('status', {})).json()).result.value;
  assert.deepEqual([status.paused, status.days, status.problem, status.legacyCopy], [true, [], null, false]);
  for (const bad of [{}, { action: 'typo' }, { action: 'clear', provider: 'codex' }, null]) {
    assert.equal((await (await call('metrics', bad)).json()).result.error.code, 'operations/bad-request');
  }
  for (const [action, paused] of [['resume', false], ['pause', true], ['clear', true]]) {
    assert.equal((await (await call('metrics', { action })).json()).result.value.paused, paused);
  }
  assert.deepEqual(status.fast, { enabled: false, problem: null, effect: null });
  for (const bad of [{}, { enabled: 'yes' }, { enabled: true, provider: 'codex' }]) assert.equal((await (await call('fast', bad)).json()).result.error.code, 'operations/bad-request');
  assert.equal((await (await call('fast', { enabled: true })).json()).result.value.fast.enabled, true);
  assert.equal(host.get(EFFICIENCY_SERVICE).fastEnabled(), true, 'it applies to the next chain at once');
  assert.deepEqual(status.reports, { enabled: false, problem: null, checked: 0, flagged: 0, unanswered: 0, provider: null, model: null }, 'off, and no decision provider without Subscriptions');
  for (const bad of [{}, { enabled: 'yes' }, { enabled: true, provider: 'liquid' }]) assert.equal((await (await call('reports', bad)).json()).result.error.code, 'operations/bad-request');
  assert.equal((await (await call('reports', { enabled: true })).json()).result.value.reports.enabled, true);
  await ops.dispose();
  assert.equal(routes.size, 0);
  await web.dispose();
});

test('the Toolkit Config keeps the operations section', () => {
  assert.equal(Config({ operations: { statePath: 'x' } }).operations.statePath, 'x');
  assert.deepEqual(operationsComponent.resolveConfig(Config({})), {});
});

test('no model, session event or sibling code; only the Windows module may touch shell and tools', () => {
  const dir = join(ROOT, 'src/components/operations');
  const files = ['../operations.js', ...readdirSync(dir)];
  assert.deepEqual(files.sort(), [
    '../operations.js', 'agent-tools.js', 'agy-fast.js', 'answer-check.js', 'batch-search.js', 'capabilities.js', 'decision-check.js',
    'edit-hints.js', 'error-hydrate.js', 'evidence.js', 'fast-mode.js', 'glob.js', 'lock.js', 'outliners.js', 'output-filter.js',
    'path-suggest.js', 'post-execute.js', 'powershell.js', 'read-slices.js', 'report-check.js', 'rpc.js',
    'run-checks.js', 'samples.js', 'screen-check.js', 'series.js', 'service.js', 'session-snapshot.js',
  ]);
  const source = files.map(f => readFileSync(join(dir, f), 'utf8')).join('\n');
  const imports = [...source.matchAll(/from '([^']+)'/g)].map(m => m[1]).filter(s => !s.startsWith('node:') && !s.startsWith('./'));
  assert.deepEqual([...new Set(imports)].sort(), ['../../core/agy-fast-view.js', '../../core/browser-owner.js', '@deepseek-ai/dsh-home-paths', '@deepseek-ai/dsh-tools']);
  assert.doesNotMatch(source, /session\/event|llm|import\(/);
  for (const file of files) {
    const code = readFileSync(join(dir, file), 'utf8');
    if (file === 'powershell.js') assert.doesNotMatch(code, /\.get\('(?!shell'|tools'|dsh-win-pwsh7')|node:child_process/);
    else if (file === 'post-execute.js') assert.doesNotMatch(code, /\.get\('(?!sessions'|tokenMeter')|tools\/pre-execute|\.guard\(|node:child_process/);
    else if (file === 'agent-tools.js') assert.doesNotMatch(code, /\.get\('(?!tools'|systemPrompt'|sessions')|tools\/pre-execute|\.guard\(|node:child_process/);
    else if (file === 'run-checks.js') assert.doesNotMatch(code, /\.get\('(?!shell'|sessions'|sandboxPolicy')|tools\/pre-execute|\.guard\(|node:child_process/);
    else if (['report-check.js', 'answer-check.js', 'decision-check.js', 'evidence.js'].includes(file)) assert.doesNotMatch(code, /\.get\('|tools\/pre-execute|\.guard\(|node:child_process/);
    else if (file === 'screen-check.js') assert.doesNotMatch(code, /\.get\('(?!tools'|fs'|workingDirectory')|tools\/pre-execute|\.guard\(|node:/);
    else if (file === 'capabilities.js') assert.doesNotMatch(code, /\.get\('(?!shell')|tools\/pre-execute|\.guard\(/);
    else if (file === 'batch-search.js' || file === 'session-snapshot.js') assert.doesNotMatch(code, /(?:ctx|web)\.get\(|tools\/pre-execute|\.guard\(/);
    else assert.doesNotMatch(code, /(?:ctx|web)\.get\('(?!connection')|tools\/pre-execute|\.guard\(/);
  }
});
