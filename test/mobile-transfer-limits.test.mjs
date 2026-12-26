/**
 * T9 (§4.3 of documento-mestre-sig-dsha-toolkit-universal-v1.0) — transfer
 * size limits for the native Mobile bridge, the browser share/read paths,
 * and the host native artifact, tested below / at / above each ceiling:
 *
 *   native bridge share   32 MiB    (components.js NATIVE_SHARE_LIMIT_BYTES)
 *   Web Share file        50 MiB    (core.js SHARE_MAX_BYTES)
 *   whole read in browser 200 MiB   (core.js FILE_SHARE_READ_MAX_BYTES)
 *   host native artifact  5_000_000_000 bytes, 256 KiB blocks (file-transfer.js)
 *
 * No giant payloads are allocated: oversized cases carry the size as
 * metadata (file.size / reported `bytes` / fake stat size), exactly the
 * fields each gate inspects before any read. The at-limit host case is
 * proven at the size gates (checkInfo / persisted-manifest validation)
 * because an HTTP prepare at the limit would digest 5 GB of reads; the
 * doc forbids extrapolating that ceiling to the browser and forbids
 * allocating 5 GB here. Phase costs (prepare / resolve / download) are
 * measured on a small synthetic file with per-phase counter resets; set
 * MOBILE_TRANSFER_MEASURE_DIR to also write a JSON receipt there.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { Context } from '@deepseek-ai/cordis';

import {
  CHUNK_BYTES as HOST_CHUNK_BYTES,
  FileTransfers,
  MAX_FILE_BYTES,
  installFileTransfers,
} from '../src/components/mobile/file-transfer.js';

const browserPeer = { principal: { kind: 'owner' } };
function stalledTransfer(transfers = new FileTransfers({ connection: { browserPeer } }), id = 'a'.repeat(48)) {
  const first = Promise.withResolvers();
  const req = Object.assign(new EventEmitter(), { method: 'GET', url: `/?id=${id}`, headers: { range: 'bytes=0-1' } });
  const res = Object.assign(new EventEmitter(), {
    count: 0, writeHead() { this.headersSent = true; },
    write() { first.resolve(); return ++this.count !== 1; },
    destroy() { this.destroyed = true; }, end() { this.writableEnded = true; },
  });
  transfers.load = async () => ({ id, bytes: 2, name: 'fake', mime: 'text/plain', sha256: 'b'.repeat(64) });
  transfers.storeRoot = async () => 'synthetic';
  transfers.isClosed = async () => false;
  transfers.mark = async () => { transfers.isClosed = async () => true; };
  transfers.source = async () => ({});
  transfers.chunks = async function* () { yield Buffer.of(1); yield Buffer.of(2); };
  const pending = transfers.handle('content', req, res, browserPeer);
  return { transfers, res, pending, first: first.promise, id };
}

it('one release request can interrupt a download when both slots are full', async () => {
  const a = stalledTransfer();
  const b = stalledTransfer(a.transfers, 'b'.repeat(48));
  const post = (kind, id) => {
    const req = Object.assign(new EventEmitter(), { method: 'POST', headers: {} });
    const res = Object.assign(new EventEmitter(), {
      writeHead(status) { this.status = status; }, end() { this.writableEnded = true; }, destroy() {},
    });
    const pending = a.transfers.handle(kind, req, res, browserPeer);
    req.emit('data', Buffer.from(JSON.stringify({ id })));
    req.emit('end');
    return pending.then(() => res.status);
  };
  try {
    await Promise.all([a.first, b.first]);
    assert.equal(await post('prepare', a.id), 503);
    const results = await Promise.all([post('release', a.id), post('release', b.id)]);
    assert.deepEqual(results, [200, 503]);
    await a.pending;
    assert.equal(a.res.destroyed, true);
    assert.equal(b.res.destroyed, undefined);
    assert.equal(await post('release', b.id), 200);
    await b.pending;
    assert.equal(a.transfers.active.size, 0);
    assert.equal(a.transfers.inUse.size, 0);
  } finally { a.transfers.close(); await Promise.all([a.pending, b.pending]); }
});

it('release interrupts a stalled drain without sending another chunk', async () => {
  const h = stalledTransfer();
  try {
    await h.first;
    await h.transfers.release({ id: h.id }, new AbortController().signal);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.transfers.active.size, 0);
    assert.equal(h.res.listenerCount('drain'), 0);
    assert.equal(h.res.destroyed, true);
    assert.equal(h.res.count, 1);
  } finally { h.transfers.close(); await h.pending; }
});

it('a stalled drain frees its transfer slot and listeners', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = stalledTransfer();
  try {
    await h.first;
    t.mock.timers.tick(30000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.transfers.active.size, 0);
    assert.equal(h.transfers.inUse.size, 0);
    assert.equal(h.res.listenerCount('drain'), 0);
    assert.equal(h.res.destroyed, true);
  } finally { h.transfers.close(); await h.pending; }
});

const MiB = 1024 * 1024;
const NATIVE_LIMIT = 32 * MiB;
const WEB_SHARE_LIMIT = 50 * MiB;
const READ_LIMIT = 200 * MiB;
const HOST_LIMIT = 5_000_000_000;
const ROOT = process.cwd();

// ---------------------------------------------------------------------------
// Client sandbox: locales + platform + core + components in one vm context,
// mirroring the lib/client.js concat order (see components.js header).
// ---------------------------------------------------------------------------

function loadClientSandbox(extraGlobals = {}) {
  const parts = ['locales.js', 'platform.js', 'core.js', 'components.js'];
  const src = parts
    .map((name) => readFileSync(join(ROOT, 'src', 'client', 'mobile', name), 'utf8'))
    .join('\n');
  const fakeReact = {
    createElement(type, props, ...children) {
      return { $$type: type, props: props ?? null, children };
    },
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    AbortController,
    Blob,
    Uint8Array,
    URL,
    File: globalThis.File ?? class FakeFile {
      constructor(parts, name, opts = {}) {
        this.parts = parts;
        this.name = name;
        this.type = opts.type ?? '';
        this.size = parts.reduce((n, p) => n + (p?.byteLength ?? p?.length ?? 0), 0);
      }
    },
    require(spec) {
      if (spec === 'react') return fakeReact;
      throw new Error(`module not found: ${spec}`);
    },
    ...extraGlobals,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${src}\n;globalThis.__mobileLimits = { SHARE_MAX_BYTES, FILE_SHARE_READ_MAX_BYTES, NATIVE_SHARE_LIMIT_BYTES, CLIENT_CHUNK_BYTES: CHUNK_BYTES };`
    + '\nglobalThis.__mobileFns = { deliverFile, readWholeFile, canShareFiles, componentsPlatformDeps, FileShareError, isAbortError };',
    sandbox,
  );
  return { sandbox, limits: sandbox.__mobileLimits, fns: sandbox.__mobileFns };
}

async function captureError(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected the operation to reject');
}

function abortError() {
  return Object.assign(new Error('user cancelled'), { name: 'AbortError' });
}

// deliverFile outcomes are created inside the vm realm; deepStrictEqual
// would fail on the cross-realm prototype, so compare the fields.
function assertOutcome(outcome, kind, reason, message) {
  assert.equal(outcome.kind, kind, message);
  assert.equal(outcome.reason, reason, message);
}

// ---------------------------------------------------------------------------
// Host harness: counting fake ctx.fs + real HTTP server + real manifest
// store under a temp persistence root (same shape as mobile-host.test.mjs).
// ---------------------------------------------------------------------------

function syntheticContent(size) {
  const content = Buffer.alloc(size);
  for (let i = 0; i < size; i++) content[i] = (i * 31 + 7) & 0xff;
  return content;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function makeCountingFs({ content, reportedSize, version = 'v1', onRead } = {}) {
  const counters = { lstat: 0, resolve: 0, stat: 0, reads: 0, bytesRead: 0, lengths: [], offsets: [] };
  const fs = {
    async lstat(p) {
      counters.lstat++;
      if (p === 'report.txt' || p === 'big.bin') return { type: 'file' };
      if (p === 'dir') return { type: 'directory' };
      return undefined;
    },
    async resolve(p) {
      counters.resolve++;
      return { targetKey: '/ws/' + p };
    },
    async stat() {
      counters.stat++;
      return { type: 'file', size: reportedSize ?? content.byteLength, version };
    },
    async readByteRange(_target, { offset, length }) {
      counters.reads++;
      counters.lengths.push(length);
      counters.offsets.push(offset);
      const data = content.subarray(offset, offset + length);
      counters.bytesRead += data.byteLength;
      onRead?.(counters.reads);
      return data;
    },
  };
  return { fs, counters };
}

function resetCounters(counters) {
  counters.lstat = 0;
  counters.resolve = 0;
  counters.stat = 0;
  counters.reads = 0;
  counters.bytesRead = 0;
  counters.lengths.length = 0;
  counters.offsets.length = 0;
}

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
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((r) => server.close(r)),
      });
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
    const fn = routes.get(new URL(req.url, 'http://127.0.0.1').pathname);
    if (!fn) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not-found' }));
      return;
    }
    await fn(req, res, browserPeer);
  };
  return { webServer, handler };
}

async function installTransfers({ root, fs }) {
  const { webServer, handler } = makeWebServerHarness();
  const srv = await startServer(handler);
  const ctx = new Context();
  for (const [k, v] of [
    ['webServer', webServer],
    ['connection', { browserPeer }],
    ['sessionPersistence', { config: { root }, stat: async () => undefined }],
    ['sandboxPolicy', { workspaceRoot: '/ws' }],
    ['sessions', { get: (id) => (id === 's1' ? { header: { id: 's1', cwd: '/ws' } } : undefined) }],
    ['fs', fs],
  ]) {
    ctx.provide(k);
    ctx.set(k, v);
  }
  const fork = ctx.plugin({ name: 'test-transfer-limits', apply: (c) => installFileTransfers(c) });
  await fork;
  await new Promise((r) => setImmediate(r));
  return { srv, fork };
}

function postJson(port, path, body) {
  return httpRequest(port, {
    method: 'POST',
    path,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Client: native bridge share, 32 MiB
// ---------------------------------------------------------------------------

describe('Mobile transfer limits — native bridge share (32 MiB)', () => {
  it('pins the documented ceilings as constants (32 / 50 / 200 MiB, host 5e9 + 256 KiB)', () => {
    const { limits } = loadClientSandbox();
    assert.equal(limits.NATIVE_SHARE_LIMIT_BYTES, NATIVE_LIMIT);
    assert.equal(limits.SHARE_MAX_BYTES, WEB_SHARE_LIMIT);
    assert.equal(limits.FILE_SHARE_READ_MAX_BYTES, READ_LIMIT);
    assert.equal(MAX_FILE_BYTES, HOST_LIMIT);
    assert.equal(HOST_CHUNK_BYTES, 256 * 1024);
  });

  it('admits below and at 32 MiB through the bridge; refuses above before any bridge call, with no download fallback', async () => {
    for (const size of [NATIVE_LIMIT - 1, NATIVE_LIMIT]) {
      const bridgeCalls = [];
      const { fns } = loadClientSandbox({
        window: {
          DSHA: {
            shareFile: async (file) => { bridgeCalls.push(file.size); return { status: 'chooser-opened' }; },
          },
        },
        navigator: undefined,
      });
      let downloads = 0;
      const deps = fns.componentsPlatformDeps();
      assert.equal(deps.nativeShare, true);
      deps.download = () => { downloads++; };
      const outcome = await fns.deliverFile({ name: 'big.bin', size, type: 'application/octet-stream' }, deps);
      assertOutcome(outcome, 'shared', undefined, `size ${size}`);
      assert.deepEqual(bridgeCalls, [size]);
      assert.equal(downloads, 0);
    }

    const bridgeCalls = [];
    const { fns } = loadClientSandbox({
      window: {
        DSHA: {
          shareFile: async (file) => { bridgeCalls.push(file.size); return { status: 'chooser-opened' }; },
        },
      },
      navigator: undefined,
    });
    let downloads = 0;
    const deps = fns.componentsPlatformDeps();
    deps.download = () => { downloads++; };
    const error = await captureError(
      fns.deliverFile({ name: 'big.bin', size: NATIVE_LIMIT + 1, type: 'application/octet-stream' }, deps),
    );
    assert.match(error.message, /32 MiB/);
    assert.equal(bridgeCalls.length, 0, 'bridge.shareFile must not be admitted above the limit');
    assert.equal(downloads, 0, 'explicit native share failure must never fall back to download');
  });

  it('native failure is explicit and cancellation is silent — neither starts a download', async () => {
    const scenarios = [
      {
        label: 'bridge did not open the chooser',
        shareFile: async () => ({ status: 'denied' }),
        check: (error) => assert.match(error.message, /did not open/),
      },
      {
        label: 'bridge share rejects',
        shareFile: async () => { throw new Error('bridge exploded'); },
        check: (error) => assert.match(error.message, /bridge exploded/),
      },
    ];
    for (const scenario of scenarios) {
      const { fns } = loadClientSandbox({
        window: { DSHA: { shareFile: scenario.shareFile } },
        navigator: undefined,
      });
      let downloads = 0;
      const deps = fns.componentsPlatformDeps();
      deps.download = () => { downloads++; };
      const error = await captureError(
        fns.deliverFile({ name: 'a.txt', size: 3, type: 'text/plain' }, deps),
      );
      scenario.check(error);
      assert.equal(downloads, 0, scenario.label);
    }

    const { fns } = loadClientSandbox({
      window: { DSHA: { shareFile: async () => { throw abortError(); } } },
      navigator: undefined,
    });
    let downloads = 0;
    const deps = fns.componentsPlatformDeps();
    deps.download = () => { downloads++; };
    const outcome = await fns.deliverFile({ name: 'a.txt', size: 3, type: 'text/plain' }, deps);
    assertOutcome(outcome, 'cancelled', undefined);
    assert.equal(downloads, 0);
  });
});

// ---------------------------------------------------------------------------
// Client: Web Share, 50 MiB
// ---------------------------------------------------------------------------

describe('Mobile transfer limits — Web Share (50 MiB)', () => {
  it('shares below/at 50 MiB; above it downloads as too-large without canShare/share attempts', async () => {
    const { fns } = loadClientSandbox();
    for (const size of [WEB_SHARE_LIMIT - 1, WEB_SHARE_LIMIT]) {
      const calls = { canShare: 0, share: 0, download: 0 };
      const outcome = await fns.deliverFile({ name: 'f.bin', size }, {
        canShare: (data) => { calls.canShare++; assert.equal(data.files[0].size, size); return true; },
        share: async () => { calls.share++; },
        download: () => { calls.download++; },
      });
      assertOutcome(outcome, 'shared', undefined, `size ${size}`);
      assert.deepEqual(calls, { canShare: 1, share: 1, download: 0 });
    }

    const calls = { canShare: 0, share: 0, download: 0 };
    const outcome = await fns.deliverFile({ name: 'f.bin', size: WEB_SHARE_LIMIT + 1 }, {
      canShare: () => { calls.canShare++; return true; },
      share: async () => { calls.share++; },
      download: () => { calls.download++; },
    });
    assertOutcome(outcome, 'downloaded', 'too-large');
    assert.deepEqual(calls, { canShare: 0, share: 0, download: 1 });
  });

  it('does not promise share from navigator.share alone: missing/false/throwing canShare downloads as unsupported', async () => {
    const { fns } = loadClientSandbox();
    // Surface probe: share exists but canShare capability does not.
    assert.equal(fns.canShareFiles({ share: async () => {}, download: () => {} }), false);
    assert.equal(fns.canShareFiles({ canShare: () => true, share: async () => {}, download: () => {} }), true);
    assert.equal(fns.canShareFiles({ nativeShare: true, share: async () => {}, download: () => {} }), true);

    for (const canShare of [undefined, () => false, () => { throw new Error('canShare unsupported'); }]) {
      const calls = { share: 0, download: 0 };
      const outcome = await fns.deliverFile({ name: 'f.bin', size: 10 }, {
        canShare,
        share: async () => { calls.share++; },
        download: () => { calls.download++; },
      });
      assertOutcome(outcome, 'downloaded', 'unsupported');
      assert.deepEqual(calls, { share: 0, download: 1 });
    }
  });

  it('web share failure falls back to download (share-failed); web cancellation does not', async () => {
    const { fns } = loadClientSandbox();
    let downloads = 0;
    const failed = await fns.deliverFile({ name: 'f.bin', size: 10 }, {
      canShare: () => true,
      share: async () => { throw new Error('share rejected'); },
      download: () => { downloads++; },
    });
    assertOutcome(failed, 'downloaded', 'share-failed');
    assert.equal(downloads, 1);

    downloads = 0;
    const cancelled = await fns.deliverFile({ name: 'f.bin', size: 10 }, {
      canShare: () => true,
      share: async () => { throw abortError(); },
      download: () => { downloads++; },
    });
    assertOutcome(cancelled, 'cancelled', undefined);
    assert.equal(downloads, 0);
  });
});

// ---------------------------------------------------------------------------
// Client: whole-file read, 200 MiB, limited windows
// ---------------------------------------------------------------------------

describe('Mobile transfer limits — whole read in browser (200 MiB, limited reads)', () => {
  for (const header of [null, '', '2', '4', '6']) it(`gallery bounds streamed originals (length=${JSON.stringify(header)})`, async () => {
    const source = readFileSync(join(ROOT, 'src/client/mobile/components.js'), 'utf8');
    const menu = source.slice(source.indexOf('const imageMenu ='), source.indexOf('const cancelHold ='));
    for (const overflow of [false, true]) {
      let run, reads = 0, cancelled = 0, released = 0, blobs = 0;
      const saved = [];
      const reader = {
        async read() {
          reads++;
          if (reads <= 2) return { value: Uint8Array.of(1, 2) };
          if (overflow && reads === 3) return { value: Uint8Array.of(3) };
          return { done: true };
        },
        async cancel() { cancelled++; }, releaseLock() { released++; },
      };
      const open = vm.runInNewContext(`let imageFlight = false; ${menu}; imageMenu`, {
        FILE_SHARE_READ_MAX_BYTES: 4, imageLifetime: new AbortController(), File, Blob,
        location: { origin: 'https://offline.invalid' }, nativeFileCopyOf: () => ({}),
        showComponentsFallbackNotice() {}, showNativeFileSheet(_, items) { run = items[0].run; },
        window: { DSHA: { async saveImage(file) { saved.push([file.size, file.type]); return { status: 'queued', taskId: 'fake' }; } } },
        fetch: async () => ({ ok: true, headers: { get: k => k === 'content-type' ? 'image/png' : header },
          body: { getReader: () => reader, cancel: reader.cancel }, async blob() { blobs++; } }),
      });
      open('blob:https://offline.invalid/image', 'synthetic.png');
      await run();
      assert.equal(blobs, 0);
      assert.deepEqual(saved, !overflow && header !== '2' && header !== '6' ? [[4, 'image/png']] : []);
      assert.equal(released, header === '6' ? 0 : 1);
      assert.equal(reads, header === '6' ? 0 : header === '2' ? 2 : 3);
      assert.equal(cancelled, overflow || header === '2' || header === '6' ? 1 : 0);
    }
  });
  it('gallery rejects oversized originals before blob materialization or native dispatch', async () => {
    const source = readFileSync(join(ROOT, 'src/client/mobile/components.js'), 'utf8');
    const menu = source.slice(source.indexOf('const imageMenu ='), source.indexOf('const cancelHold ='));
    for (const size of [READ_LIMIT - 1, READ_LIMIT, READ_LIMIT + 1, HOST_LIMIT]) {
      const events = [];
      let run;
      const open = vm.runInNewContext(`let imageFlight = false; ${menu}; imageMenu`, {
        FILE_SHARE_READ_MAX_BYTES: READ_LIMIT, imageLifetime: new AbortController(),
        location: { origin: 'https://offline.invalid' }, File: class {
          constructor(parts, _, options) { this.size = parts.reduce((n, part) => n + part.byteLength, 0); this.type = options.type; }
        },
        nativeFileCopyOf: () => ({ gallery: 'Save', failed: 'Failed', queued: 'Queued' }),
        showComponentsFallbackNotice() {}, showNativeFileSheet(_, items) { run = items[0].run; },
        window: { DSHA: { async saveImage() { events.push('bridge'); return { status: 'queued', taskId: 'offline' }; } } },
        fetch: async () => ({ ok: true, headers: { get: k => k === 'content-type' ? 'image/png' : String(size) },
          body: { async cancel() { events.push('cancel'); }, getReader() {
            let sent = false;
            return { async read() {
              if (sent) return { done: true };
              sent = true;
              events.push('read');
              return { value: { byteLength: size } };
            }, releaseLock() {} };
          } },
          async blob() { events.push('blob'); throw new Error('unexpected whole read'); } }),
      });
      assert.equal(open('blob:https://offline.invalid/image', 'synthetic.png'), true);
      await run();
      assert.deepEqual(events, size > READ_LIMIT ? ['cancel'] : ['read', 'bridge'], String(size));
    }
  });
  it('refuses above 200 MiB after exactly one bounded read; admits at/below via the reported size gate', async () => {
    const { fns } = loadClientSandbox();

    for (const reported of [READ_LIMIT + 1, READ_LIMIT + MiB]) {
      const calls = [];
      let materialized = 0;
      const read = async (_path, { offset, length }) => {
        calls.push({ offset, length });
        const data = new Uint8Array(Math.min(length, MiB));
        materialized += data.byteLength;
        return { ok: true, value: { data, eof: false, bytes: reported } };
      };
      const error = await captureError(
        fns.readWholeFile(read, 'big.bin', new AbortController().signal),
      );
      assert.equal(error.name, 'FileShareError');
      assert.equal(error.code, 'too-large');
      assert.match(error.message, new RegExp(`${READ_LIMIT}`));
      assert.equal(calls.length, 1, 'oversized file must be refused after the first side window');
      assert.equal(calls[0].offset, 0);
      assert.equal(calls[0].length, MiB, 'the single probe read is one bounded 1 MiB window');
      assert.ok(materialized <= MiB, `materialized ${materialized} bytes before refusal`);
    }

    for (const reported of [READ_LIMIT - 1, READ_LIMIT]) {
      let calls = 0;
      const read = async () => {
        calls++;
        // The gate trusts the reported total (`bytes`); the synthetic
        // payload itself stays tiny — no 200 MiB allocation in the test.
        return { ok: true, value: { data: new Uint8Array([1, 2, 3, 4]), eof: true, bytes: reported } };
      };
      const whole = await fns.readWholeFile(read, 'big.bin', new AbortController().signal);
      assert.equal(whole.size, 4, `reported ${reported} is within the cap`);
      assert.equal(calls, 1);
    }
  });

  it('stops on cumulative overflow (injected cap) without issuing further reads', async () => {
    const { fns } = loadClientSandbox();
    const calls = [];
    const read = async (_path, { offset, length }) => {
      calls.push({ offset, length });
      return { ok: true, value: { data: new Uint8Array(length), eof: false } };
    };
    const error = await captureError(
      fns.readWholeFile(read, 'f.bin', new AbortController().signal, 6, 10),
    );
    assert.equal(error.code, 'too-large');
    assert.deepEqual(calls.map((c) => c.offset), [0, 6]);
    assert.equal(calls.length, 2, 'no third read after crossing the cap');
  });

  it('reads a small file in bounded windows at growing offsets and reassembles it intact', async () => {
    const { fns } = loadClientSandbox();
    const content = syntheticContent(7);
    const calls = [];
    const read = async (_path, { offset, length }) => {
      calls.push({ offset, length });
      const data = content.subarray(offset, offset + length);
      return { ok: true, value: { data, eof: offset + data.length >= content.length, bytes: content.length } };
    };
    const whole = await fns.readWholeFile(read, 'f.bin', new AbortController().signal, 3);
    assert.equal(whole.size, content.length);
    assert.deepEqual(Buffer.concat(whole.parts), content);
    assert.deepEqual(calls, [
      { offset: 0, length: 3 },
      { offset: 3, length: 3 },
      { offset: 6, length: 3 },
    ]);
    assert.ok(calls.every((c) => c.length <= 3));
  });

  it('maps remote read failures to explicit codes and stops reading', async () => {
    const { fns } = loadClientSandbox();
    const cases = [
      [{ code: 'workspace-file/too-large', message: 'host says too large' }, 'too-large'],
      [{ code: 'workspace-file/not-found', message: 'gone' }, 'not-found'],
      [{ code: 'workspace-file/not-regular-file', message: 'dir' }, 'not-found'],
      [{ code: 'workspace-file/other', message: 'boom' }, 'read-failed'],
      [{}, 'read-failed'],
    ];
    for (const [remoteError, expectedCode] of cases) {
      let calls = 0;
      const read = async () => { calls++; return { ok: false, error: remoteError }; };
      const error = await captureError(
        fns.readWholeFile(read, 'f.bin', new AbortController().signal),
      );
      assert.equal(error.name, 'FileShareError');
      assert.equal(error.code, expectedCode);
      assert.equal(calls, 1);
    }
  });

  it('cancellation before and during the read stops it with the signal reason and no extra reads', async () => {
    const { fns } = loadClientSandbox();

    const preAborted = new AbortController();
    preAborted.abort();
    let calls = 0;
    const countingRead = async () => { calls++; return { ok: true, value: { data: new Uint8Array(1), eof: true } }; };
    const beforeError = await captureError(
      fns.readWholeFile(countingRead, 'f.bin', preAborted.signal),
    );
    assert.equal(beforeError.name, 'AbortError');
    assert.equal(calls, 0);

    const controller = new AbortController();
    calls = 0;
    const abortingRead = async () => {
      calls++;
      controller.abort();
      return { ok: true, value: { data: new Uint8Array(3), eof: false, bytes: 100 } };
    };
    const duringError = await captureError(
      fns.readWholeFile(abortingRead, 'f.bin', controller.signal, 3),
    );
    assert.equal(duringError.name, 'AbortError');
    assert.equal(calls, 1, 'aborted during the first window: no second read is issued');
  });
});

// ---------------------------------------------------------------------------
// Host: native artifact ceiling, 5_000_000_000 bytes in 256 KiB blocks
// ---------------------------------------------------------------------------

describe('Mobile transfer limits — host native artifact (5_000_000_000 bytes)', () => {
  it('checkInfo admits below/at the ceiling and fails explicitly (413) above it — size is metadata only', () => {
    const transfers = new FileTransfers({ get: () => undefined });
    for (const size of [0, HOST_LIMIT - 1, HOST_LIMIT]) {
      assert.doesNotThrow(
        () => transfers.checkInfo({ type: 'file', size, version: 'v1' }),
        `size ${size}`,
      );
    }

    let error;
    try {
      transfers.checkInfo({ type: 'file', size: HOST_LIMIT + 1, version: 'v1' });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, 'above the ceiling must throw');
    assert.equal(error.status, 413);
    assert.equal(error.code, 'file-too-large');
    assert.match(error.message, /5000000000/);

    assert.throws(
      () => transfers.checkInfo({ type: 'file', size: -1, version: 'v1' }),
      (e) => e.status === 409 && e.code === 'size-unavailable',
    );
    assert.throws(
      () => transfers.checkInfo({ type: 'directory', size: 1, version: 'v1' }),
      (e) => e.status === 403 && e.code === 'not-regular-file',
    );
  });

  it('persisted manifest gate admits bytes == ceiling and rejects bytes == ceiling + 1 (409)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spig-transfer-limits-'));
    try {
      const ctx = {
        get: (name) => (name === 'sessionPersistence' ? { config: { root } } : undefined),
      };
      const transfers = new FileTransfers(ctx);
      const dir = join(root, '.dsha-file-transfers');
      await mkdir(dir, { recursive: true });
      const id = 'a'.repeat(48);
      const record = {
        schema: 1,
        id,
        sessionId: 's1',
        path: 'big.bin',
        workspaceRoot: '/ws',
        targetKey: '/ws/big.bin',
        version: 'v1',
        name: 'big.bin',
        mime: 'application/octet-stream',
        createdAt: '2026-01-01T00:00:00.000Z',
      };
      await writeFile(join(dir, id + '.json'), JSON.stringify({ ...record, bytes: HOST_LIMIT, sha256: 'b'.repeat(64) }) + '\n');
      const loaded = await transfers.load(id);
      assert.equal(loaded.bytes, HOST_LIMIT);

      await writeFile(join(dir, id + '.json'), JSON.stringify({ ...record, bytes: HOST_LIMIT + 1, sha256: 'b'.repeat(64) }) + '\n');
      const error = await captureError(transfers.load(id));
      assert.equal(error.status, 409);
      assert.equal(error.code, 'manifest-invalid');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('HTTP prepare above the ceiling fails 413 file-too-large with zero block reads and no manifest', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spig-transfer-limits-'));
    const { fs, counters } = makeCountingFs({
      content: syntheticContent(3), // reported size is metadata; nothing giant exists
      reportedSize: HOST_LIMIT + 1,
    });
    const { srv, fork } = await installTransfers({ root, fs });
    try {
      const prepared = await postJson(srv.port, '/api/dsha/files/prepare', { sessionId: 's1', path: 'big.bin' });
      assert.equal(prepared.status, 413);
      const body = JSON.parse(prepared.body.toString('utf8'));
      assert.equal(body.error.code, 'file-too-large');
      assert.equal(counters.reads, 0, 'ceiling is enforced before any digest read');
      assert.equal(counters.bytesRead, 0);
      const storeEntries = await readdir(join(root, '.dsha-file-transfers')).catch(() => []);
      assert.deepEqual(storeEntries.filter((n) => n.endsWith('.json')), []);
    } finally {
      await fork.dispose();
      await srv.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('an aborted prepare whose unlink fails leaves a closed, evictable manifest', async t => {
    const root = await mkdtemp(join(tmpdir(), 'spig-aborted-transfer-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const controller = new AbortController();
    const { fs } = makeCountingFs({ content: syntheticContent(32) });
    const transfers = new FileTransfers({ fs, sessions: { get: id => ({ header: { id, cwd: '/ws' } }) },
      sandboxPolicy: { workspaceRoot: '/ws' }, get: () => ({ config: { root } }) });
    const save = transfers.save.bind(transfers);
    const dir = await transfers.storeRoot();
    let id;
    transfers.save = async (record, signal) => {
      await save(record, signal);
      id = record.id;
      controller.abort();
    };
    const original = fsPromises.unlink;
    try {
      fsPromises.unlink = async file => {
        if (file === join(dir, id + '.json')) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        return original(file);
      };
      syncBuiltinESMExports();
      const error = await captureError(transfers.prepare({ sessionId: 's1', path: 'report.txt' }, controller.signal));
      assert.ok(id);
      assert.equal(await transfers.isClosed(id, dir), true);
      assert.equal(error.name, 'AbortError');
      await assert.rejects(transfers.requireOpen(id), { status: 410 });
    } finally { fsPromises.unlink = original; syncBuiltinESMExports(); }
  });

  it('host cancellation: aborted prepare creates no manifest and reads nothing; aborted chunk stream stops mid-file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spig-transfer-limits-'));
    try {
      const content = syntheticContent(700_000);
      const controller = new AbortController();
      const { fs, counters } = makeCountingFs({
        content,
        onRead: (reads) => { if (reads === 2) controller.abort(); },
      });
      const transfers = new FileTransfers({
        fs,
        sessions: { get: (id) => ({ header: { id, cwd: '/ws' } }) },
        sandboxPolicy: { workspaceRoot: '/ws' },
        get: (name) => (name === 'sessionPersistence' ? { config: { root } } : undefined),
      });

      // Pre-aborted prepare: locate/stat may run, but the digest's first
      // unchanged() check throws before any block read; nothing is saved.
      const preAborted = new AbortController();
      preAborted.abort();
      const prepareError = await captureError(
        transfers.prepare({ sessionId: 's1', path: 'report.txt' }, preAborted.signal),
      );
      assert.equal(prepareError.name, 'AbortError');
      assert.equal(counters.reads, 0);
      const storeEntries = await readdir(join(root, '.dsha-file-transfers')).catch(() => []);
      assert.deepEqual(storeEntries.filter((n) => n.endsWith('.json')), []);

      // Mid-stream abort on the 2nd block: first block was yielded, the
      // post-read abort check stops the stream before yielding block 2
      // of 3, and no further reads happen.
      resetCounters(counters);
      const record = { version: 'v1', bytes: content.length };
      const target = { targetKey: '/ws/report.txt' };
      const yielded = [];
      const streamError = await captureError((async () => {
        for await (const chunk of transfers.chunks(target, record, 0, record.bytes - 1, controller.signal)) {
          yielded.push(chunk.byteLength);
        }
      })());
      assert.equal(streamError.name, 'AbortError');
      assert.deepEqual(yielded, [HOST_CHUNK_BYTES]);
      assert.equal(counters.reads, 2);
      assert.ok(counters.lengths.every((n) => n <= HOST_CHUNK_BYTES));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Host: measured phase costs on a small synthetic file (T9 R-12)
// ---------------------------------------------------------------------------

describe('Mobile transfer limits — measured prepare/resolve/download costs (small synthetic file)', () => {
  it('resets counters per phase, reads in 256 KiB blocks, and preserves integrity end to end', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'spig-transfer-limits-'));
    const size = 700_000; // 3 blocks of 256 KiB (last one partial) — small, real
    const content = syntheticContent(size);
    const expectedSha = sha256(content);
    const expectedChunks = Math.ceil(size / HOST_CHUNK_BYTES);
    let version = 'v1';
    const { fs, counters } = makeCountingFs({ content });
    const baseStat = fs.stat;
    fs.stat = async (...args) => { const info = await baseStat(...args); return { ...info, version }; };

    const { srv, fork } = await installTransfers({ root, fs });
    const phases = {};
    const measure = async (name, run) => {
      resetCounters(counters);
      const started = performance.now();
      const result = await run();
      const ms = performance.now() - started;
      phases[name] = {
        reads: counters.reads,
        bytesRead: counters.bytesRead,
        maxBlockBytes: counters.lengths.length ? Math.max(...counters.lengths) : 0,
        offsets: [...counters.offsets],
        ms: Math.round(ms * 100) / 100,
      };
      t.diagnostic(`${name}: reads=${phases[name].reads} bytesRead=${phases[name].bytesRead} maxBlock=${phases[name].maxBlockBytes} ms=${phases[name].ms}`);
      return result;
    };

    try {
      // -- prepare: digest pass over the whole file, then manifest saved.
      const prepared = await measure('prepare', () => postJson(srv.port, '/api/dsha/files/prepare', { sessionId: 's1', path: 'report.txt' }));
      assert.equal(prepared.status, 200);
      const manifest = JSON.parse(prepared.body.toString('utf8'));
      assert.equal(manifest.bytes, size);
      assert.equal(manifest.sha256, expectedSha, 'prepare digest matches the synthetic content');
      assert.equal(phases.prepare.reads, expectedChunks);
      assert.equal(phases.prepare.bytesRead, size);
      assert.equal(phases.prepare.maxBlockBytes, HOST_CHUNK_BYTES);
      assert.deepEqual(phases.prepare.offsets, [0, HOST_CHUNK_BYTES, 2 * HOST_CHUNK_BYTES]);

      // -- resolve: metadata check + full digest revalidation.
      const resolved = await measure('resolve', () => postJson(srv.port, '/api/dsha/files/resolve', {
        id: manifest.id, sha256: manifest.sha256, bytes: manifest.bytes, version: manifest.version,
      }));
      assert.equal(resolved.status, 200);
      const resolvedBody = JSON.parse(resolved.body.toString('utf8'));
      assert.equal(resolvedBody.contentUrl, '/api/dsha/files/content?id=' + manifest.id);
      assert.equal(phases.resolve.reads, expectedChunks);
      assert.equal(phases.resolve.bytesRead, size);
      assert.equal(phases.resolve.maxBlockBytes, HOST_CHUNK_BYTES);

      // -- download: streamed in the same bounded blocks, hash-verified.
      const downloaded = await measure('download', () => httpRequest(srv.port, { method: 'GET', path: resolvedBody.contentUrl }));
      assert.equal(downloaded.status, 200);
      assert.equal(Buffer.compare(downloaded.body, content), 0, 'downloaded bytes are intact');
      assert.equal(sha256(downloaded.body), manifest.sha256);
      assert.equal(phases.download.reads, expectedChunks);
      assert.equal(phases.download.bytesRead, size);
      assert.equal(phases.download.maxBlockBytes, HOST_CHUNK_BYTES);

      for (const phase of Object.values(phases)) {
        assert.ok(Number.isFinite(phase.ms) && phase.ms >= 0);
      }

      // Explicit failures after a good run: tampered metadata and a
      // changed source are refused before any further block read, and
      // are never reported as success.
      resetCounters(counters);
      const mismatched = await postJson(srv.port, '/api/dsha/files/resolve', {
        id: manifest.id, sha256: '0'.repeat(64), bytes: manifest.bytes, version: manifest.version,
      });
      assert.equal(mismatched.status, 409);
      assert.equal(JSON.parse(mismatched.body.toString('utf8')).error.code, 'manifest-mismatch');
      assert.equal(counters.reads, 0);

      version = 'v2';
      resetCounters(counters);
      const changed = await httpRequest(srv.port, { method: 'GET', path: resolvedBody.contentUrl });
      assert.equal(changed.status, 409);
      assert.equal(JSON.parse(changed.body.toString('utf8')).error.code, 'source-changed');
      assert.equal(counters.reads, 0, 'changed source is detected before streaming');
      version = 'v1';

      // Optional evidence receipt (used by the T9 proof run; inert in CI).
      const measureDir = process.env.MOBILE_TRANSFER_MEASURE_DIR;
      if (measureDir) {
        await mkdir(measureDir, { recursive: true });
        await writeFile(join(measureDir, 'mobile-transfer-limits-measure.json'), JSON.stringify({
          synthetic: { bytes: size, chunkBytes: HOST_CHUNK_BYTES, expectedChunks, sha256: expectedSha },
          phases,
          integrity: {
            prepareDigestMatches: manifest.sha256 === expectedSha,
            downloadBytesIntact: Buffer.compare(downloaded.body, content) === 0,
            downloadDigestMatches: sha256(downloaded.body) === manifest.sha256,
          },
          failures: { manifestMismatchStatus: mismatched.status, sourceChangedStatus: changed.status },
        }, null, 2) + '\n');
      }
    } finally {
      await fork.dispose();
      await srv.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
