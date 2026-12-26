/** Browser login through the real CommandCode loopback (offline, synthetic callbacks).
 *
 * Exercises the mounted host end to end: `login` RPC starts the loopback and
 * returns the studio URL; the test parses the embedded loopback callback URL
 * + state, POSTs synthetic callbacks to it, and polls `statusAccounts` until
 * the subscription session lands. HTTP transport is real loopback; only the
 * upstream provider endpoints are stubbed. No secrets, no live profile.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const packages = [
  'llm', 'agent', 'agent-loop', 'tools', 'system-prompt', 'session-projection',
  'session-store', 'session-data-persisted', 'token-meter', 'tool-registry-native', 'compaction-basic',
];
const { executable, requireDsh, skip } = dshIntegrationRuntime([
  '@deepseek-ai/cordis', ...packages.map((name) => `@deepseek-ai/dsh-${name}`),
]);

if (executable) {
  test('commandcode browser login (re-run under Electron)', () => {
    runDshIntegrationFile(executable, import.meta.url, 90_000);
  });
} else {
  test('commandcode studio loopback: authorize URL, synthetic callback, persisted session', { skip, timeout: 60_000 }, async (t) => {
    const { subscriptionsComponent } = await import('../src/components/subscriptions.js');
    const dsh = (name) => requireDsh(`@deepseek-ai/dsh-${name}`);
    const home = await mkdtemp(join(tmpdir(), 'dsh-cc-login-'));
    const prevHome = process.env.DSH_HOME;
    const realFetch = globalThis.fetch;
    process.env.DSH_HOME = home;
    t.after(async () => {
      globalThis.fetch = realFetch;
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      await rm(home, { recursive: true, force: true });
    });

    globalThis.fetch = async (input, init = {}) => {
      const url = String(typeof input === 'string' ? input : input.url);
      if (url.startsWith('http://127.0.0.1:') || url.startsWith('http://localhost:')) {
        return realFetch(input, init);
      }
      if (url === 'https://api.commandcode.ai/provider/v1/models?view=client') {
        return Response.json({ object: 'list', data: [{ id: 'cmd-model', name: 'Cmd', context_length: 200_000, supported_endpoints: ['/chat/completions'] }] });
      }
      if (url === 'https://api.commandcode.ai/v1/whoami') {
        return Response.json({ user: { id: 'u-1', userName: 'Browser User' }, org: { id: 'org-1' } });
      }
      if (url.startsWith('https://api.commandcode.ai/v1/billing/credits')) {
        return Response.json({ credits: { monthlyCredits: 100, purchasedCredits: 0, freeCredits: 0 }, windowLimits: { fiveHour: { used: 10, cap: 100 }, weekly: { used: 20, cap: 100 } } });
      }
      if (url.startsWith('https://api.commandcode.ai/v1/billing/subscriptions')) {
        return Response.json({ data: { planId: 'pro' } });
      }
      throw new Error(`fail-closed: ${init.method ?? 'GET'} ${url}`);
    };

    const { Context } = requireDsh('@deepseek-ai/cordis');
    const ctx = new Context();
    const fibers = [];
    t.after(async () => { for (const f of fibers.reverse()) { try { await f.dispose(); } catch {} } });
    const routes = new Map();
    ctx.reflect.provide('connection.authentication', {});
    ctx.reflect.provide('connection', { fetch: { register(r) { routes.set(r.path, r); return () => routes.delete(r.path); } } });
    // Teardown cancels a pending loopback first: without it a failed test
    // leaves the listener server open and the child never exits (90s hang).
    t.after(async () => {
      try {
        const route = routes.get('/api/subscriptions-auth.cancel');
        if (route) {
          await route.fetch(new Request('http://offline.invalid/api/subscriptions-auth.cancel', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'client-request', rpcId: 'teardown', method: 'subscriptions-auth.cancel', payload: { provider: 'commandcode' } }),
          }));
        }
      } catch {}
    });
    for (const name of packages.filter((n) => !['agent-loop', 'compaction-basic'].includes(n))) {
      const fiber = ctx.plugin(dsh(name).default ?? dsh(name));
      fibers.push(fiber);
      await fiber;
    }
    for (const name of ['agent-loop', 'compaction-basic']) {
      const fiber = ctx.plugin(dsh(name).default ?? dsh(name), name === 'compaction-basic' ? { auto: false } : undefined);
      fibers.push(fiber);
      await fiber;
    }
    const fiber = ctx.plugin(
      { name: subscriptionsComponent.hostPlugin.name, inject: subscriptionsComponent.hostPlugin.inject, apply: (c, cfg) => subscriptionsComponent.hostPlugin.apply(c, cfg) },
      {},
    );
    fibers.push(fiber);
    await fiber;

    const call = async (path, method, payload = {}) => {
      const route = routes.get(path);
      assert.ok(route, path);
      const res = await route.fetch(new Request(`http://offline.invalid${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'offline', method, payload }),
      }));
      const { result } = await res.json();
      assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500));
      return result.value;
    };
    const statusAccounts = async () => (await call('/api/subscriptions-auth.statusAccounts', 'subscriptions-auth.statusAccounts', {})).providers.commandcode;

    // 1. login starts the loopback and hands out the studio URL.
    const { authorizeUrl } = await call('/api/subscriptions-auth.login', 'subscriptions-auth.login', { provider: 'commandcode' });
    assert.match(authorizeUrl, /^https:\/\/commandcode\.ai\/studio\/auth\/cli\?/u);
    const callbackParam = new URL(authorizeUrl).searchParams.get('callback');
    const stateParam = new URL(authorizeUrl).searchParams.get('state');
    assert.ok(callbackParam && stateParam, 'studio URL carries the loopback callback and state');
    assert.match(callbackParam, /^http:\/\/localhost:\d+\/callback$/u);
    let busy = await statusAccounts();
    assert.equal(busy.busy, true, 'attempt pending while the browser step runs');

    // Synthetic callbacks mimic the studio backend, including its Origin.
    const studioHeaders = { 'content-type': 'application/json', origin: 'https://commandcode.ai' };
    // 2. Malformed callbacks are rejected without settling the attempt.
    const bad = await realFetch(callbackParam, { method: 'POST', headers: studioHeaders, body: JSON.stringify({ nope: true }) });
    assert.equal(bad.status, 400);
    busy = await statusAccounts();
    assert.equal(busy.busy, true, 'malformed callback keeps waiting');
    assert.deepEqual(busy.accounts, []);

    // 3. Synthetic approval: the studio payload the loopback validates.
    const good = await realFetch(callbackParam, {
      method: 'POST', headers: studioHeaders,
      body: JSON.stringify({ apiKey: 'cmd-browser-key', state: stateParam, userId: 'u-1', userName: 'Browser User', keyName: 'k1' }),
    });
    assert.equal(good.status, 200);
    assert.deepEqual(await good.json(), { success: true });

    // 4. The detached completion persists the subscription session.
    let settled;
    for (let i = 0; i < 75; i++) {
      settled = await statusAccounts();
      if (settled.accounts.length > 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(settled.accounts.length, 1);
    assert.equal(settled.busy, false);
    assert.match(settled.accounts[0].key, /^cc-[0-9a-f]{16}$/u);
    assert.equal(settled.accounts[0].account, 'Browser User');
    assert.equal(settled.accounts[0].isDefault, true);
    assert.ok(!JSON.stringify(settled.accounts[0]).includes('cmd-browser-key'), 'status must not leak the key');
    assert.ok(!('expiresAt' in settled.accounts[0]) || Number.isFinite(settled.accounts[0].expiresAt), 'no sentinel expiry leaks');

    // 5. Pasted-key manual login completes a second pending attempt.
    await call('/api/subscriptions-auth.login', 'subscriptions-auth.login', { provider: 'commandcode' });
    await call('/api/subscriptions-auth.manual', 'subscriptions-auth.manual', { provider: 'commandcode', input: 'cmd-second-key' });
    let two;
    for (let i = 0; i < 75; i++) {
      two = await statusAccounts();
      if (two.accounts.length === 2) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(two.accounts.length, 2, 'manual key lands as a second account');
  });
}
