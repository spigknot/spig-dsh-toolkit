import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { installMobileHost } from '../src/components/mobile/runtime.js';

function fixture() {
  const routes = new Map();
  let calls = 0;
  const browserPeer = { principal: { kind: 'owner' } };
  const connection = {
    browserPeer,
    admit: () => ({ peer: browserPeer }),
    fetch: { register(value) { routes.set(value.path, value); } },
  };
  installMobileHost({
    inject(keys, install) {
      if (keys.includes('connection') && keys.includes('connection.authentication')) install({
        effect: fn => fn(),
        get(key) {
          if (key === 'connection') return connection;
          if (key === 'sessionPersistence') calls++;
        },
      });
    },
  });
  const route = routes.get('/api/mobile-nav.session.delete');
  assert.ok(route);
  assert.equal(route.path, '/api/mobile-nav.session.delete');
  return { route, calls: () => calls };
}

for (const over of [false, true]) test(`delete bounds stalled reads even if cancel never settles (overflow=${over})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { route, calls } = fixture();
  const stalled = Promise.withResolvers();
  let reads = 0, cancelled = 0, released = 0;
  const reader = {
    async read() {
      if (++reads === 1) return { value: new Uint8Array(over ? 1_048_577 : 1_048_575) };
      stalled.resolve();
      return new Promise(() => {});
    },
    cancel() { cancelled++; return new Promise(() => {}); },
    releaseLock() { released++; },
  };
  const pending = route.fetch({ headers: new Headers(), body: { getReader: () => reader } });
  await stalled.promise;
  t.mock.timers.tick(over ? 5000 : 15000);
  const result = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve(null)))]);
  assert.equal(result?.status, over ? 413 : 408);
  assert.deepEqual([cancelled, released, calls()], [1, 1, 0]);
});

test('delete keeps 413 when the tail fails after overflow', async () => {
  const { route, calls } = fixture();
  let reads = 0;
  const body = new ReadableStream({ pull(controller) {
    if (++reads === 1) controller.enqueue(new Uint8Array(1_048_577));
    else controller.error(new Error('tail disconnected'));
  } }, { highWaterMark: 0 });
  const response = await route.fetch({ headers: new Headers(), body });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.code, 'payload-too-large');
  assert.equal(body.locked, false);
  assert.equal(calls(), 0);
});

test('delete consumes the tail instead of cancelling the request on overflow', async () => {
  const { route, calls } = fixture();
  let read = 0;
  const body = new ReadableStream({ pull(controller) {
    if (++read === 4) controller.close();
    else controller.enqueue(new Uint8Array(600000));
  } }, { highWaterMark: 0 });
  const response = await route.fetch(new Request('http://offline.invalid/', { method: 'POST', body, duplex: 'half' }));
  assert.equal(response.status, 413);
  assert.equal(read, 4);
  assert.equal(calls(), 0);
});

test('delete stops draining a stalled oversized request', { timeout: 9000 }, async () => {
  const { route, calls } = fixture();
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(1_048_577)); },
    cancel() { cancelled = true; },
  });
  const response = await route.fetch(new Request('http://offline.invalid/', { method: 'POST', body, duplex: 'half' }));
  assert.equal(cancelled, true);
  assert.equal(response.status, 413);
  assert.equal(calls(), 0);
});

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('delete drains oversized requests through a loopback proxy without touching persistence', { timeout: 20000 }, async t => {
  const { route, calls } = fixture();
  let complete = 0;
  const backend = await listen(t, async (req, res) => {
    const result = await route.fetch(new Request(`http://${req.headers.host}${route.path}`, {
      method: 'POST', body: req, duplex: 'half', headers: req.headers,
    }));
    if (req.complete) complete++;
    res.writeHead(result.status).end(await result.text());
  });
  const proxy = await listen(t, (req, res) => {
    const fail = () => { req.resume(); if (!res.headersSent) res.writeHead(502).end(); };
    const upstream = http.request(backend + route.path, { method: 'POST', headers: { 'content-length': req.headers['content-length'] } }, reply => {
      reply.on('error', fail);
      reply.resume();
      reply.on('end', () => { if (!res.headersSent) res.writeHead(reply.statusCode).end(); });
    });
    upstream.on('error', fail);
    req.pipe(upstream);
  });
  const stats = {};
  for (let i = 0; i < 24; i++) {
    const response = await fetch(proxy + route.path, { method: 'POST', body: ' '.repeat(1_200_000), signal: AbortSignal.timeout(4000) });
    await response.text();
    stats[response.status] = (stats[response.status] ?? 0) + 1;
  }
  t.diagnostic(JSON.stringify({ stats, complete, calls: calls() }));
  assert.deepEqual(stats, { 413: 24 });
  assert.equal(complete, 24);
  assert.equal(calls(), 0);
});
