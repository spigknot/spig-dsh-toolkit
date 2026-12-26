import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';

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

const testOwner = { principal: { kind: 'owner' } };
function makeWebServerHarness(authorize = () => ({peer: testOwner})) {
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
    let admission;
    try { admission = authorize(req); } catch {}
    if (!admission?.peer) return res.writeHead(admission?.rejection ?? 503).end();
    await fn(req, res, admission.peer);
  };
  return { webServer, routes, handler };
}

describe('Mobile host — response compression', () => {
  it('leaves shared response prototypes and auxiliary servers untouched while mounted', async () => {
    const proto = http.ServerResponse.prototype;
    const initial = Object.getOwnPropertyDescriptors(proto);
    const ctx = new Context();
    const payload = JSON.stringify({ data: 'x'.repeat(8192) });
    const auxiliary = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
    });
    const fork = ctx.plugin(mobileComponent.hostPlugin);
    try {
      await fork;
      const result = await httpRequest(auxiliary.port, { headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(result.headers['content-encoding'], undefined);
      assert.equal(result.body.toString(), payload);
      assert.deepEqual(Object.getOwnPropertyDescriptors(proto), initial);
    } finally { await fork.dispose(); await auxiliary.close(); }
    assert.deepEqual(Object.getOwnPropertyDescriptors(proto), initial);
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

  it('never exposes deletion on a raw web route without authenticated Fetch', async () => {
    const { webServer, routes } = makeWebServerHarness();
    const ctx = new Context();
    ctx.provide('webServer');
    ctx.set('webServer', webServer);
    const fork = ctx.plugin(mobileComponent.hostPlugin);
    try {
      await fork;
      await new Promise(setImmediate);
      assert.equal(routes.has('/api/mobile-nav.session.delete'), false);
    } finally { await fork.dispose(); }
  });

  it('registers POST /api/mobile-nav.session.delete through authenticated Fetch and unregisters on dispose', async () => {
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
      ctx.provide('connection.authentication', {});
      ctx.provide('connection');
      let admitted = false;
      ctx.set('connection', {
        browserPeer: testOwner,
        admit() { authChecked = true; return admitted ? { peer: testOwner } : { rejection: 401 }; },
        fetch: { register(route) {
          if (route.path === '/api/mobile-nav.host-files.list') return () => {};
          assert.equal(route.path, '/api/mobile-nav.session.delete');
          assert.deepEqual(route.methods, ['POST']);
          assert.equal(route.requestBody, 'streaming');
          return webServer.register({ path: route.path, handler: async (req, res) => {
            if (!route.methods.includes(req.method)) return res.writeHead(405).end();
            if (!admitted) return res.writeHead(401).end();
            const response = await route.fetch(new Request(`http://${req.headers.host}${req.url}`, {
              headers: req.headers, method: req.method, body: req, duplex: 'half',
            }));
            res.writeHead(response.status, Object.fromEntries(response.headers));
            res.end(Buffer.from(await response.arrayBuffer()));
          } });
        } },
      });
      fork = ctx.plugin(mobileComponent.hostPlugin);
      await fork;
      await new Promise((r) => setImmediate(r));
      const getRes = await httpRequest(srv.port, { method: 'GET', path: '/api/mobile-nav.session.delete' });
      assert.equal(getRes.status, 405);
      const path = '/api/mobile-nav.session.delete';
      const denied = await httpRequest(srv.port, { method: 'POST', path, body: 'bad' });
      assert.equal(denied.status, 401);
      admitted = true;
      const oversized = await httpRequest(srv.port, { method: 'POST', path, body: ' '.repeat(1_048_577) });
      assert.equal(oversized.status, 413);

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
      assert.equal(authChecked, true, 'the Fetch handler must also verify the browser identity');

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
  it('withdraws previous routes immediately if any native transfer registration fails', () => {
    for (const failAt of [1, 2, 3, 4]) {
      const active = new Set();
      const effects = [];
      let calls = 0;
      const scope = {
        effect(create) { effects.push(create()); },
        webServer: { register({ path }) {
          if (++calls === failAt) throw new Error('occupied');
          active.add(path);
          return () => active.delete(path);
        } },
      };
      assert.throws(() => installFileTransfers({ inject: (_, apply) => apply(scope) }), /occupied/);
      assert.equal(active.size, 0, 'no partial group can survive until scope disposal');
      for (const dispose of effects) dispose?.();
    }
  });

  it('fails closed before all file operations when admission cannot be verified', async () => {
    const connection = {};
    const { webServer, handler } = makeWebServerHarness(req => connection.admit(req));
    const srv = await startServer(handler);
    const ctx = new Context();
    let reads = 0;
    for (const [name, service] of Object.entries({ webServer, connection, fs: {}, sandboxPolicy: {},
      sessions: { get() { reads++; } },
    })) {
      ctx.provide(name);
      ctx.set(name, service);
    }
    const fork = ctx.plugin({ apply: installFileTransfers });
    try {
      await fork;
      await new Promise(setImmediate);
      for (const [authorize, expected] of [
        [undefined, 503], [() => { throw Error('not ready'); }, 503], [() => false, 503],
        [() => ({ rejection: 401 }), 401], [() => ({ rejection: 403 }), 403],
      ]) {
        connection.admit = authorize;
        for (const route of ['prepare', 'resolve', 'release', 'content']) {
          const result = await httpRequest(srv.port, {
            method: route === 'content' ? 'GET' : 'POST', path: `/api/dsha/files/${route}`,
          });
          assert.equal(result.status, expected, route);
        }
      }
      assert.equal(reads, 0);
    } finally { await fork.dispose(); await srv.close(); }
  });

  it('clamps huge decimal range ends and suffixes but refuses impossible starts', () => {
    for (const huge of ['9007199254740992', '9'.repeat(400)]) {
      assert.deepEqual(byteRange(`bytes=3-${huge}`, undefined, 20, 'e'), { start: 3, end: 19, partial: true });
      assert.deepEqual(byteRange(`bytes=-${huge}`, undefined, 20, 'e'), { start: 0, end: 19, partial: true });
      assert.throws(() => byteRange(`bytes=${huge}-`, undefined, 20, 'e'), { status: 416 });
    }
    assert.deepEqual(byteRange('bytes=0003-0007', undefined, 20, 'e'), { start: 3, end: 7, partial: true });
    for (const range of ['bytes=-0', 'bytes=4-3', 'bytes=1-2,4-5', 'bytes=1-2e3']) {
      assert.throws(() => byteRange(range, undefined, 20, 'e'), { status: 416 });
    }
  });

  it('supports prepare, resolve, content (200/206/HEAD/416/409), release (410), and respects connection auth', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spig-mobile-ft-'));
    let rejectAuth = false;
    const { webServer, handler } = makeWebServerHarness(() => rejectAuth ? { rejection: 401 } : { peer: testOwner });
    const srv = await startServer(handler);
    let fileContent = Buffer.from('Hello DSHA native transfer world! 0123456789');
    let fileVersion = 'v1';

    const ctx = new Context();
    let fork;
    try {
      for (const [k, v] of [
        ['webServer', webServer],
        ['connection', { browserPeer: testOwner }],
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
      ctx.reflect.provide('pluginManager', { listPlugins: async () => [] });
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
