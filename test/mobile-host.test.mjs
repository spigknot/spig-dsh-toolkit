import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';

import { installResponseCompression, MIN_JSON_BYTES } from '../src/components/mobile/compress.js';
import { deleteSession, installSessionDeletionLifecycle, encodeSegment, projectKey } from '../src/components/mobile/delete-session.js';
import { byteRange, installFileTransfers } from '../src/components/mobile/file-transfer.js';
import { mobileComponent } from '../src/components/mobile.js';
import { createComponentRegistry } from '../src/core/registry.js';
import { ComponentStateStore } from '../src/core/state-store.js';
import { ToolkitComponentManager } from '../src/core/lifecycle.js';

function httpRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, close: () => new Promise((r) => server.close(r)) });
    });
    server.on('error', reject);
  });
}

function makeWebServerHarness() {
  const routes = new Map();
  const webServer = {
    register(route) {
      routes.set(route.path, route.handler);
      return () => {
        if (routes.get(route.path) === route.handler) routes.delete(route.path);
      };
    },
  };
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const fn = routes.get(url.pathname);
    if (!fn) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not-found' }));
      return;
    }
    await fn(req, res);
  };
  return { webServer, routes, handler };
}

describe('Mobile host — response compression', () => {
  it('compresses JSON >= 4 KiB with brotli/gzip on any port, skips small/SSE/HEAD/rc3-owned, and restores prototype on dispose', async () => {
    const origWriteHead = http.ServerResponse.prototype.writeHead;
    const origWrite = http.ServerResponse.prototype.write;
    const origEnd = http.ServerResponse.prototype.end;
    const origFlush = http.ServerResponse.prototype.flushHeaders;

    const bigPayload = JSON.stringify({ data: 'x'.repeat(MIN_JSON_BYTES + 2048) });
    const smallPayload = JSON.stringify({ ok: true });

    const srv = await startServer((req, res) => {
      if (req.url === '/big') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(bigPayload);
      } else if (req.url === '/small') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(smallPayload);
      } else if (req.url === '/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: ' + 'y'.repeat(MIN_JSON_BYTES + 100) + '\n\n');
      } else if (req.url === '/no-transform') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-transform' });
        res.end(bigPayload);
      } else if (req.url === '/owned') {
        // Simulate rc3+ per-response middleware owning writeHead
        const wh = res.writeHead.bind(res);
        res.writeHead = (...a) => wh(...a);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(bigPayload);
      } else if (req.url === '/204') {
        res.writeHead(204, { 'Content-Type': 'application/json' });
        res.end();
      }
    });

    const dispose = installResponseCompression();
    try {
      const br = await httpRequest(srv.port, { path: '/big', headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(br.status, 200);
      assert.equal(br.headers['content-encoding'], 'br');
      assert.match(br.headers.vary, /Accept-Encoding/i);
      assert.equal(brotliDecompressSync(br.body).toString('utf8'), bigPayload);

      const gz = await httpRequest(srv.port, { path: '/big', headers: { 'Accept-Encoding': 'br;q=0, gzip' } });
      assert.equal(gz.headers['content-encoding'], 'gzip');
      assert.equal(gunzipSync(gz.body).toString('utf8'), bigPayload);

      const id = await httpRequest(srv.port, { path: '/big', headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0' } });
      assert.equal(id.headers['content-encoding'], undefined);
      assert.equal(id.body.toString('utf8'), bigPayload);

      const sm = await httpRequest(srv.port, { path: '/small', headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(sm.headers['content-encoding'], undefined);
      assert.equal(sm.body.toString('utf8'), smallPayload);

      const sse = await httpRequest(srv.port, { path: '/sse', headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(sse.headers['content-encoding'], undefined);

      const nt = await httpRequest(srv.port, { path: '/no-transform', headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(nt.headers['content-encoding'], undefined);

      const owned = await httpRequest(srv.port, { path: '/owned', headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(owned.headers['content-encoding'], undefined);
      assert.equal(owned.body.toString('utf8'), bigPayload);

      const head = await httpRequest(srv.port, { method: 'HEAD', path: '/big', headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(head.headers['content-encoding'], undefined);

      const nc = await httpRequest(srv.port, { path: '/204', headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(nc.status, 204);
      assert.equal(nc.headers['content-encoding'], undefined);
    } finally {
      dispose();
    }

    assert.equal(http.ServerResponse.prototype.writeHead, origWriteHead);
    assert.equal(http.ServerResponse.prototype.write, origWrite);
    assert.equal(http.ServerResponse.prototype.end, origEnd);
    assert.equal(http.ServerResponse.prototype.flushHeaders, origFlush);

    const after = await httpRequest(srv.port, { path: '/big', headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(after.headers['content-encoding'], undefined);
    await srv.close();
  });
});

describe('Mobile host — delete-session', () => {
  it('moves an idle session to .sessions-trash, writes manifest, detaches workspaces, and supports rollback on rename failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spig-mobile-del-'));
    try {
      const cwd = '/tmp/project-alpha';
      const sessionId = 'sess-001';
      const sessDir = join(root, projectKey(cwd), encodeSegment(sessionId));
      await mkdir(sessDir, { recursive: true });
      await writeFile(join(sessDir, 'session.jsonl'), '{"type":"header"}\n');

      // Test rollback first via failing trashRename seam
      let renameCalls = 0;
      const failResult = await deleteSession({
        persistence: {
          config: { root },
          list: async () => [{ header: { id: sessionId, cwd } }],
        },
        workspaceRegistry: { list: () => [] },
        trashRename: async (from, to) => {
          renameCalls++;
          if (renameCalls === 2) throw new Error('simulated EXDEV');
          const { rename } = await import('node:fs/promises');
          return rename(from, to);
        },
      }, sessionId);
      assert.equal(failResult.status, 500);
      assert.match(failResult.error.message, /original payload names retained/);
      const filesAfterRollback = await readdir(sessDir);
      assert.deepEqual(filesAfterRollback, ['session.jsonl']);

      // Now perform real delete
      const detached = [];
      const okResult = await deleteSession({
        persistence: {
          config: { root },
          list: async () => [{ header: { id: sessionId, cwd } }],
        },
        workspaceRegistry: {
          list: () => [{ id: 'ws-1', detachSession: async (id) => { detached.push(id); } }],
        },
      }, sessionId);
      assert.equal(okResult.status, 200);
      assert.equal(okResult.ok, true);
      assert.equal(okResult.deleted, sessionId);
      assert.deepEqual(detached, [sessionId]);

      const trashEntries = await readdir(join(root, '.sessions-trash'));
      assert.equal(trashEntries.length, 1);
      const trashedDir = join(root, '.sessions-trash', trashEntries[0]);
      const trashedFiles = (await readdir(trashedDir)).sort();
      assert.deepEqual(trashedFiles, ['manifest.json', 'session.jsonl.trash']);
      const manifest = JSON.parse(await readFile(join(trashedDir, 'manifest.json'), 'utf8'));
      assert.equal(manifest.id, sessionId);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('tears down a live session via captured public AgentHandle and refuses uncaptured live sessions with 409', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spig-mobile-live-'));
    try {
      const cwd = '/tmp/project-live';
      const liveId = 'sess-live';
      const unownedId = 'sess-unowned';
      for (const id of [liveId, unownedId]) {
        const dir = join(root, projectKey(cwd), encodeSegment(id));
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'session.jsonl'), '{"type":"header"}\n');
      }

      const liveSessions = new Map();
      const liveAgents = new Map();
      const events = [];
      class FakeAgents {
        async create(opts) {
          const session = { id: opts.sessionId };
          const agent = {
            session,
            cancel(cause) { events.push(['cancel', cause.kind]); },
            async whenIdle() { events.push(['whenIdle']); },
          };
          liveSessions.set(opts.sessionId, session);
          liveAgents.set(opts.sessionId, agent);
          return {
            agent,
            async dispose() {
              events.push(['dispose']);
              liveAgents.delete(opts.sessionId);
              liveSessions.delete(opts.sessionId);
            },
          };
        }
        async resume(opts) { return this.create({ sessionId: opts.resumeSessionId }); }
        get(id) { return liveAgents.get(id); }
      }
      const agents = new FakeAgents();
      const disposeLifecycle = installSessionDeletionLifecycle(agents);
      try {
        await agents.create({ sessionId: liveId });
        // Insert unowned session directly without create/resume
        const unownedSession = { id: unownedId };
        liveSessions.set(unownedId, unownedSession);
        liveAgents.set(unownedId, { session: unownedSession, cancel() {}, async whenIdle() {} });

        const sessions = {
          get: (id) => liveSessions.get(id),
          flush: async () => { events.push(['flush']); return true; },
        };
        const persistence = {
          config: { root },
          list: async () => [{ header: { id: liveId, cwd } }, { header: { id: unownedId, cwd } }],
        };

        const blocked = await deleteSession({ persistence, sessions, agents, workspaceRegistry: { list: () => [] } }, unownedId);
        assert.equal(blocked.status, 409);
        assert.equal(blocked.error.code, 'session-busy');

        const deleted = await deleteSession({ persistence, sessions, agents, workspaceRegistry: { list: () => [] } }, liveId);
        assert.equal(deleted.status, 200);
        assert.deepEqual(events, [['cancel', 'disposed'], ['whenIdle'], ['flush'], ['dispose']]);
      } finally {
        disposeLifecycle();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('registers POST /api/mobile-nav.session.delete without host auth gate and unregisters on dispose', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spig-mobile-route-'));
    const { webServer, handler } = makeWebServerHarness();
    const srv = await startServer(handler);
    const ctx = new Context();
    let fork;
    let authChecked = false;
    try {
      ctx.provide('webServer');
      ctx.set('webServer', webServer);
      ctx.provide('sessionPersistence');
      ctx.set('sessionPersistence', { config: { root }, list: async () => [] });
      // Provide a connection that WOULD reject everything if called (Exclusion a check!)
      ctx.provide('connection');
      ctx.set('connection', { requestRejection: () => { authChecked = true; return 401; } });
      fork = ctx.plugin(mobileComponent.hostPlugin);
      await fork;
      await new Promise((r) => setImmediate(r));
      const getRes = await httpRequest(srv.port, { method: 'GET', path: '/api/mobile-nav.session.delete' });
      assert.equal(getRes.status, 405);

      const xOrigin = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/mobile-nav.session.delete',
        headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'x' }),
      });
      assert.equal(xOrigin.status, 403);

      const badJson = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/mobile-nav.session.delete',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      });
      assert.equal(badJson.status, 400);

      const notFound = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/mobile-nav.session.delete',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'missing-id' }),
      });
      assert.equal(notFound.status, 404);
      assert.equal(authChecked, false, 'delete-session route must NOT call host connection.requestRejection');

      await fork.dispose();
      const afterDispose = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/mobile-nav.session.delete',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'missing-id' }),
      });
      assert.equal(afterDispose.status, 404);
      assert.deepEqual(JSON.parse(afterDispose.body.toString('utf8')), { error: 'not-found' });
    } finally {
      await fork?.dispose();
      await srv.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('Mobile host — native file transfer (/api/dsha/files/*)', () => {
  it('supports prepare, resolve, content (200/206/HEAD/416/409), release (410), and respects connection auth', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spig-mobile-ft-'));
    const { webServer, handler } = makeWebServerHarness();
    const srv = await startServer(handler);
    let rejectAuth = false;
    let fileContent = Buffer.from('Hello DSHA native transfer world! 0123456789');
    let fileVersion = 'v1';

    const ctx = new Context();
    let fork;
    try {
      for (const [k, v] of [
        ['webServer', webServer],
        ['connection', { requestRejection: () => (rejectAuth ? 401 : undefined) }],
        ['sessionPersistence', { config: { root }, stat: async () => undefined }],
        ['sandboxPolicy', { workspaceRoot: '/ws' }],
        ['sessions', { get: (id) => (id === 's1' ? { header: { id: 's1', cwd: '/ws' } } : undefined) }],
        ['fs', {
          async lstat(p) {
            if (p === 'report.txt') return { type: 'file' };
            if (p === 'dir') return { type: 'directory' };
            return undefined;
          },
          async resolve(p) { return { targetKey: '/ws/' + p }; },
          async stat() { return { type: 'file', size: fileContent.byteLength, version: fileVersion }; },
          async readByteRange(_target, { offset, length }) { return fileContent.subarray(offset, offset + length); },
        }],
      ]) {
        ctx.provide(k);
        ctx.set(k, v);
      }
      fork = ctx.plugin({ name: 'test-ft', apply: (c) => installFileTransfers(c) });
      await fork;
      await new Promise((r) => setImmediate(r));
      // Auth gate active when connection rejects
      rejectAuth = true;
      const denied = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/dsha/files/prepare',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 's1', path: 'report.txt' }),
      });
      assert.equal(denied.status, 401);
      rejectAuth = false;

      // Directory rejected with 403
      const dirRes = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/dsha/files/prepare',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 's1', path: 'dir' }),
      });
      assert.equal(dirRes.status, 403);

      // Prepare
      const prep = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/dsha/files/prepare',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 's1', path: 'report.txt' }),
      });
      assert.equal(prep.status, 200);
      const manifest = JSON.parse(prep.body.toString('utf8'));
      assert.equal(manifest.name, 'report.txt');
      assert.equal(manifest.bytes, fileContent.byteLength);

      // Resolve
      const resolved = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/dsha/files/resolve',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: manifest.id, sha256: manifest.sha256, bytes: manifest.bytes, version: manifest.version }),
      });
      assert.equal(resolved.status, 200);
      const resolvedBody = JSON.parse(resolved.body.toString('utf8'));
      assert.equal(resolvedBody.contentUrl, '/api/dsha/files/content?id=' + manifest.id);

      // Full 200 GET
      const full = await httpRequest(srv.port, { method: 'GET', path: resolvedBody.contentUrl });
      assert.equal(full.status, 200);
      assert.equal(full.body.toString('utf8'), fileContent.toString('utf8'));

      // HEAD
      const head = await httpRequest(srv.port, { method: 'HEAD', path: resolvedBody.contentUrl });
      assert.equal(head.status, 200);
      assert.equal(head.body.byteLength, 0);

      // 206 Partial Content
      const partial = await httpRequest(srv.port, {
        method: 'GET',
        path: resolvedBody.contentUrl,
        headers: { Range: 'bytes=0-4', 'If-Range': '"' + manifest.sha256 + '"' },
      });
      assert.equal(partial.status, 206);
      assert.equal(partial.body.toString('utf8'), 'Hello');

      // 416 Invalid Range
      const badRange = await httpRequest(srv.port, {
        method: 'GET',
        path: resolvedBody.contentUrl,
        headers: { Range: 'bytes=9999-10000' },
      });
      assert.equal(badRange.status, 416);

      // 409 Source Changed
      fileVersion = 'v2';
      const changed = await httpRequest(srv.port, { method: 'GET', path: resolvedBody.contentUrl });
      assert.equal(changed.status, 409);
      fileVersion = 'v1';

      // Release -> 410
      const rel = await httpRequest(srv.port, {
        method: 'POST',
        path: '/api/dsha/files/release',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: manifest.id }),
      });
      assert.equal(rel.status, 200);

      const gone = await httpRequest(srv.port, { method: 'GET', path: resolvedBody.contentUrl });
      assert.equal(gone.status, 410);

      // byteRange unit sanity
      assert.deepEqual(byteRange('bytes=-5', undefined, 20, '"e"'), { start: 15, end: 19, partial: true });
    } finally {
      await fork?.dispose();
      await srv.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('Mobile host — Cordis lifecycle and legacy conflict detection', () => {
  it('detects legacy dsh-web-mobile plugin conflict and skips duplicate mount', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'spig-mobile-conflict-'));
    const ctx = new Context();
    let legacy;
    let manager;
    try {
      legacy = ctx.plugin({ name: 'dsh-web-mobile', apply() {} });
      await legacy;
      const registry = createComponentRegistry([mobileComponent]);
      const store = new ComponentStateStore({ filePath: join(tmp, 'state.json'), defaults: registry.defaults() });
      manager = new ToolkitComponentManager(ctx, {}, { registry, store, logger: {} });
      await manager.mountEnabled();
      const st = manager.statusOf('mobile');
      assert.equal(st.state, 'conflict');
      assert.equal(st.active, false);
      assert.equal(Boolean(st.conflict), true);
      await legacy.dispose();
      legacy = null;
      const after = await manager.setEnabled('mobile', true);
      assert.equal(after.state, 'active');
      assert.equal(after.active, true);
    } finally {
      await manager?.disposeAll();
      await legacy?.dispose();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
