import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SCAN_GLOBAL_METHOD,
  SCAN_SESSION_METHOD,
  registerSessionSearchRpc,
} from '../src/components/session-search/rpc.js';
import { SearchError } from '../src/components/session-search/scan.js';

function harness({ calls = {}, admission } = {}) {
  const routes = new Map();
  const cleanups = [];
  const browserPeer = { principal: { kind: 'owner' } };
  const connection = {
    browserPeer,
    admit: () => admission ?? { peer: browserPeer },
    fetch: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  const ctx = {
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return () => {};
    },
    inject() {},
  };
  registerSessionSearchRpc(ctx, connection, calls);
  return {
    routes,
    dispose() { while (cleanups.length) cleanups.pop()(); },
    async call(path, payload, contentType = 'application/json') {
      const route = routes.get(path);
      assert.ok(route, `route ${path} must be registered`);
      const response = await route.fetch(new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: typeof payload === 'string' ? payload : JSON.stringify(payload),
      }));
      const text = await response.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: response.status, json, text };
    },
  };
}

const envelope = (method, payload, rpcId = 'r1') => ({ type: 'client-request', rpcId, method, payload });

test('session search registers exactly the two scan routes and disposes them', () => {
  const h = harness();
  assert.deepEqual([...h.routes.keys()].sort(), [`/api/${SCAN_GLOBAL_METHOD}`, `/api/${SCAN_SESSION_METHOD}`].sort());
  h.dispose();
  assert.equal(h.routes.size, 0);
});

test('scanSession validates payloads before touching the corpus', async () => {
  let entered = 0;
  const h = harness({ calls: { async scanSessionPage() { entered += 1; return { items: [], nextCursor: null }; } } });
  for (const payload of [
    {},
    { sessionId: '', term: 'x' },
    { sessionId: 's', term: '   ' },
    { sessionId: 's', term: 'x', limit: 0 },
    { sessionId: 's', term: 'x', limit: 101 },
    { sessionId: 's', term: 'x', cursor: 42 },
  ]) {
    const body = await h.call(`/api/${SCAN_SESSION_METHOD}`, envelope(SCAN_SESSION_METHOD, payload));
    assert.equal(body.json.result.ok, false, JSON.stringify(payload));
    assert.equal(body.json.result.error.code, 'search/bad-request');
  }
  assert.equal(entered, 0, 'invalid payloads must not reach the scanner');
  h.dispose();
});

test('scanGlobal requires a bounded id list', async () => {
  let entered = 0;
  const h = harness({ calls: { async scanGlobalPage() { entered += 1; return { items: [], nextCursor: null, complete: true }; } } });
  for (const ids of [[], ['ok', 7], new Array(201).fill('s')]) {
    const body = await h.call(`/api/${SCAN_GLOBAL_METHOD}`, envelope(SCAN_GLOBAL_METHOD, { ids, term: 'x' }));
    assert.equal(body.json.result.ok, false);
    assert.equal(body.json.result.error.code, 'search/bad-request');
  }
  assert.equal(entered, 0);
  h.dispose();
});

test('non-owner callers are refused without scanning', async () => {
  let entered = 0;
  const calls = { async scanSessionPage() { entered += 1; return { items: [], nextCursor: null }; } };
  const stranger = { principal: { kind: 'owner' } };
  const h = harness({ calls, admission: { peer: stranger } });
  const body = await h.call(`/api/${SCAN_SESSION_METHOD}`, envelope(SCAN_SESSION_METHOD, { sessionId: 's', term: 'x' }));
  assert.equal(body.json.result.ok, false);
  assert.equal(body.json.result.error.code, 'search/forbidden');
  assert.equal(entered, 0);
  h.dispose();
});

test('DSH 0.3: only the actual live peer bound by the browser login gets UI authority', async () => {
  let entered = 0;
  const calls = { async scanSessionPage() { entered++; return { items: [], nextCursor: null }; } };
  const controller = new AbortController();
  const login = { principal: { kind: 'owner' }, signal: controller.signal,
    ctx: { get: key => key === 'deviceHub' ? { lookup: peer => peer === login ? { id: 'device', kind: 'phone' } : undefined } : undefined } };
  const request = envelope(SCAN_SESSION_METHOD, { sessionId: 's', term: 'x' });
  for (const [peer, accepted] of [[login, true], [{ ...login }, false], [{ ...login, principal: { kind: 'guest' } }, false], [undefined, false], [login, false]]) {
    if (peer === login && !accepted) controller.abort();
    const h = harness({ calls, admission: { peer } });
    try {
      const body = await h.call(`/api/${SCAN_SESSION_METHOD}`, request);
      assert.equal(body.json.result.ok, accepted);
      if (!accepted) assert.equal(body.json.result.error.code, 'search/forbidden');
    } finally { h.dispose(); }
  }
  assert.equal(entered, 1);
});

test('a non-owner browser peer is refused exactly like a stranger', async () => {
  let entered = 0;
  const calls = { async scanSessionPage() { entered += 1; return { items: [], nextCursor: null }; } };
  const routes = new Map();
  const agentPeer = { principal: { kind: 'agent' } };
  const connection = {
    browserPeer: agentPeer,
    admit: () => ({ peer: agentPeer }),
    fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
  };
  const cleanups = [];
  const ctx = { effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off); }, inject() {} };
  registerSessionSearchRpc(ctx, connection, calls);
  const route = routes.get(`/api/${SCAN_SESSION_METHOD}`);
  const response = await route.fetch(new Request(`http://localhost/api/${SCAN_SESSION_METHOD}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'x', method: SCAN_SESSION_METHOD, payload: { sessionId: 's', term: 'x' } }),
  }));
  const { result } = await response.json();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'search/forbidden');
  assert.equal(entered, 0, 'principal kind is enforced, not just peer identity');
  while (cleanups.length) cleanups.pop()();
});

test('scanner failures surface as typed search errors, never raw stacks', async () => {
  const h = harness({
    calls: {
      async scanSessionPage() { throw new SearchError('search/not-found', 'no such session'); },
      async scanGlobalPage() { throw new Error('boom'); },
    },
  });
  const missing = await h.call(`/api/${SCAN_SESSION_METHOD}`, envelope(SCAN_SESSION_METHOD, { sessionId: 'ghost', term: 'x' }));
  assert.equal(missing.json.result.ok, false);
  assert.equal(missing.json.result.error.code, 'search/not-found');
  const broken = await h.call(`/api/${SCAN_GLOBAL_METHOD}`, envelope(SCAN_GLOBAL_METHOD, { ids: ['s'], term: 'x' }));
  assert.equal(broken.json.result.ok, false);
  assert.equal(broken.json.result.error.code, 'search/unavailable');
  assert.ok(!JSON.stringify(broken).includes('boom'));
  h.dispose();
});

test('malformed envelopes are rejected at the gateway boundary', async () => {
  const h = harness({ calls: { async scanSessionPage() { return { items: [], nextCursor: null }; } } });
  const badJson = await h.call(`/api/${SCAN_SESSION_METHOD}`, '{oops', 'application/json');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json, null);
  const wrongType = await h.call(`/api/${SCAN_SESSION_METHOD}`, envelope('other.method', {}));
  assert.equal(wrongType.json.result.ok, false);
  assert.equal(wrongType.json.result.error.code, 'gateway/bad-request');
  h.dispose();
});
