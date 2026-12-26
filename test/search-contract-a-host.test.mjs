import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const active = 'contract-active';
const archived = 'contract-archived';
const restored = 'contract-restored';
const corpus = {
  [active]: 'quartz active-body-marker quartz',
  [archived]: 'quartz archived-body-marker quartz',
  [restored]: 'quartz restored-body-marker quartz',
};
const direct = 'spig-search.scanSession';
const global = 'spig-search.scanGlobal';
const emptyIO = { observe: [], classify: [], scanText: [] };
const onlyActive = { observe: [active], classify: [active], scanText: [active] };

// This fixture mounts only the production Search entry. Connection and native
// services are doubles; requests execute real handlers without a listener.
async function mountSearch(t, { initial = [archived], staleTrash = false, missingNative = false, pauseObserve } = {}) {
  const home = fs.mkdtempSync(join(tmpdir(), 'search-contract-a-'));
  const pluginDir = join(home, 'plugins', 'spig-dsh-toolkit');
  const trashPath = join(pluginDir, 'archive-trash.json');
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const cleanup = [];
  t.after(() => {
    try { while (cleanup.length) cleanup.pop()(); }
    finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  if (staleTrash) {
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(trashPath, JSON.stringify({ version: 1, entries: [
      { entryId: 'private-old', sessionId: restored, state: 'purged', revision: 1 },
    ] }));
  }

  const trashAccess = [];
  // Spy on attempts even when the file does not exist or its bytes are cached.
  // Match the basename also when the installed home-path helper varies layout.
  const watch = (op, path) => {
    const filename = path instanceof URL && path.protocol === 'file:' ? fileURLToPath(path)
      : Buffer.isBuffer(path) ? path.toString() : path;
    if (typeof filename === 'string' && basename(filename) === 'archive-trash.json') {
      trashAccess.push(op);
    }
  };
  const spies = ['statSync', 'lstatSync', 'existsSync', 'accessSync', 'readFileSync', 'openSync'].map(op => {
    const original = fs[op];
    return t.mock.method(fs, op, function (path, ...args) {
      watch(op, path);
      return original.call(this, path, ...args);
    });
  });
  const asyncSpies = ['stat', 'lstat', 'access', 'readFile', 'open'].map(op => {
    const original = fs.promises[op];
    return t.mock.method(fs.promises, op, function (path, ...args) {
      watch(`promises.${op}`, path);
      return original.call(this, path, ...args);
    });
  });
  syncBuiltinESMExports();
  cleanup.push(() => {
    for (const spy of [...spies, ...asyncSpies]) spy.mock.restore();
    syncBuiltinESMExports();
  });
  const { sessionSearchComponent } = await import('../src/components/session-search.js');
  const routes = new Map();
  const io = { observe: [], classify: [], scanText: [] };
  const disposed = [];
  const browserPeer = { principal: { kind: 'owner' } };
  let native = initial;
  const services = {
    'connection.authentication': {},
    connection: {
      browserPeer,
      admit: () => ({ peer: browserPeer }),
      fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    },
    loader: {
      async import(name) {
        assert.equal(name, '@deepseek-ai/dsh-session-query', 'no cross-component loader import');
        return {
          buildSessionEventRecords(id, events) {
            io.classify.push(id);
            return events.map(event => ({ seq: event.seq, type: event.type, surface: 'current' }));
          },
        };
      },
    },
    sessionQuery: {
      async filterSessions([{ kind, values }]) {
        assert.equal(kind, 'id', 'filter only the requested batch');
        return values.filter(id => Object.hasOwn(corpus, id)).map(id => ({ header: { id } }));
      },
      async observeSession(id) {
        assert.ok(Object.hasOwn(corpus, id), `unexpected observation ${id}`);
        io.observe.push(id);
        if (pauseObserve) await pauseObserve(id);
        const block = { type: 'text', get text() { io.scanText.push(id); return corpus[id]; } };
        return {
          header: { id },
          events: [{ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [block] } }],
          [Symbol.dispose]() { disposed.push(id); },
        };
      },
    },
  };
  if (!missingNative) services.workspaceRegistry = { get archivedSessionIds() { return native; } };
  const scope = {
    ...services,
    get(name) {
      assert.ok(['sessionQuery', 'connection', 'connection.authentication', 'loader', 'workspaceRegistry'].includes(name), `unexpected Search service: ${name}`);
      return services[name];
    },
    effect(fn) { const off = fn(); if (typeof off === 'function') cleanup.push(off); },
    inject() {},
  };
  const plugin = sessionSearchComponent.hostPlugin;
  if (plugin.inject.every(name => scope.get(name) !== undefined)) await plugin.apply(scope);
  return {
    io, disposed, trashAccess, setNative(value) { native = value; },
    resetIO() { for (const calls of Object.values(io)) calls.length = 0; },
    async call(method, payload) {
      const route = routes.get(`/api/${method}`);
      if (!route) return { waiting: true };
      const request = new Request(`http://offline.invalid/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'contract-a', method, payload }),
      });
      return (await (await route.fetch(request)).json()).result;
    },
  };
}

function assertBoundary(h, expected, reason) {
  assert.deepEqual({ ...h.io, scanText: [...new Set(h.io.scanText)] }, expected, reason);
}

function assertUnavailable(reply, reason) {
  assert.ok(reply.waiting === true || (reply.ok === false && reply.error.code === 'search/unavailable'), reason);
}

function assertRejected(h, reply, reason) {
  assert.deepEqual({ code: reply.error?.code, io: h.io }, { code: 'search/not-found', io: emptyIO }, reason);
}

function assertActiveHit(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.ok(reply.value.items.some(item => item.snippet.includes('active-body-marker')), 'positive control must find the body-only marker');
}

test('Contrato A Host: RPC positivo encontra corpo exclusivo de contract-active', async t => {
  const h = await mountSearch(t);
  assertActiveHit(await h.call(direct, { sessionId: active, term: 'active-body-marker' }));
  assertBoundary(h, onlyActive, 'observation, classification and scanner text access must be visible to the fixture');
});

test('Contrato A Host: RPC direto recusa contract-archived antes de abrir o corpo', async t => {
  const h = await mountSearch(t);
  const reply = await h.call(direct, { sessionId: archived, term: 'archived-body-marker' });
  assertRejected(h, reply, `${archived}: not-found with zero body I/O`);
});

test('Contrato A Host: lote global misto não confia na elegibilidade enviada pelo Client', async t => {
  const h = await mountSearch(t);
  const reply = await h.call(global, { ids: [archived, active], term: 'quartz' });
  assertActiveHit(reply);
  assert.deepEqual({ ids: reply.value.items.map(item => item.sessionId), observe: h.io.observe,
    classify: h.io.classify, scanText: [...new Set(h.io.scanText)] }, { ids: [active], ...onlyActive },
  `${archived}: omitted from results, observation, classification and scan despite being sent`);
});

test('Contrato A Host: retomada direta não reabre contract-active arquivada entre páginas', async t => {
  const h = await mountSearch(t);
  const payload = { sessionId: active, term: 'quartz', limit: 1 };
  const first = await h.call(direct, payload);
  assertActiveHit(first);
  assert.ok(first.value.nextCursor, 'fixture must exercise a real continuation');
  h.setNative([active, archived]);
  h.resetIO();
  assertRejected(h, await h.call(direct, { ...payload, cursor: first.value.nextCursor }), `${active}: cursor is not authority to reopen`);
});

test('Contrato A Host: retomada global não abre contract-restored arquivada entre páginas', async t => {
  const h = await mountSearch(t);
  const payload = { ids: [active, restored], term: 'quartz', limit: 1 };
  const first = await h.call(global, payload);
  assertActiveHit(first);
  assert.ok(first.value.nextCursor, 'fixture must exercise a real continuation');
  h.setNative([archived, restored]);
  h.resetIO();
  const reply = await h.call(global, { ...payload, cursor: first.value.nextCursor });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual({ ids: reply.value.items.map(item => item.sessionId), ...h.io }, { ids: [], ...emptyIO },
    `${restored}: no result, observation, classification or scan after archiving between pages`);
});

test('Contrato A Host: arquivar um ID já visitado não pula o próximo ID elegível', async t => {
  const h = await mountSearch(t);
  const payload = { ids: [active, restored], term: 'quartz', limit: 1 };
  const first = await h.call(global, payload);
  assertActiveHit(first);
  assert.ok(first.value.nextCursor);
  h.setNative([archived, active]);
  h.resetIO();
  const reply = await h.call(global, { ...payload, cursor: first.value.nextCursor });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(reply.value.items.map(item => item.sessionId), [restored]);
  assertBoundary(h, { observe: [restored], classify: [restored], scanText: [restored] }, `${restored}: continuation follows immutable request order`);
});

test('Contrato A Host: lote revalida contract-restored após espera pelo primeiro corpo', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = await mountSearch(t, { pauseObserve: id => {
    if (id !== active) return;
    entered.resolve();
    return release.promise;
  } });
  const pending = h.call(global, { ids: [active, restored], term: 'quartz' });
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail(`${active}: positive body was not observed`))]);
    h.setNative([archived, restored]);
  } finally { release.resolve(); }
  const reply = await pending;
  assertActiveHit(reply);
  assertBoundary(h, onlyActive, `${restored}: stale batch membership must not authorize new body I/O`);
});

for (const method of [direct, global]) {
  test(`Contrato A Host: ${method} descarta observação iniciada antes de arquivar`, async t => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const h = await mountSearch(t, { pauseObserve() { entered.resolve(); return release.promise; } });
    const pending = h.call(method, { sessionId: active, ids: [active], term: 'active-body-marker' });
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail(`${active}: observation did not start`))]);
      h.setNative([archived, active]);
    } finally { release.resolve(); }
    const reply = await pending;
    assert.deepEqual({ code: reply.error?.code, hits: reply.value?.items, ...h.io, disposed: h.disposed }, {
      code: method === direct ? 'search/not-found' : undefined, hits: method === global ? [] : undefined,
      ...emptyIO, observe: [active], disposed: [active],
    }, `${active}: discard before classification, release the already opened observation once`);
  });
}

test('Contrato A Host: página global não publica hit anterior tornado obsoleto enquanto espera outro corpo', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = await mountSearch(t, { pauseObserve(id) {
    if (id !== restored) return;
    entered.resolve();
    return release.promise;
  } });
  const pending = h.call(global, { ids: [active, restored], term: 'quartz' });
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail(`${restored}: control body was not observed`))]);
    assert.deepEqual(h.disposed, [active], 'control: the first hit was already scanned and its lease released');
    h.setNative([archived, active]);
  } finally { release.resolve(); }
  const reply = await pending;
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(reply.value.items.map(item => item.sessionId), [restored], `${active}: earlier hit must not leave this page`);
  assert.deepEqual(h.disposed, [active, restored]);
});

for (const issue of ['missing', 'invalid']) {
  test(`Contrato A Host: estado nativo ${issue} não autoriza RPC de corpo`, async t => {
    const h = await mountSearch(t, issue === 'missing' ? { missingNative: true } : { initial: 'not-an-id-list' });
    const replies = await Promise.all([
      h.call(direct, { sessionId: active, term: 'active-body-marker' }),
      h.call(global, { ids: [active], term: 'active-body-marker' }),
    ]);
    assertBoundary(h, emptyIO, `${active}: no body I/O with ${issue} native state`);
    for (const reply of replies) assertUnavailable(reply, `${active}: ${issue} native state requires waiting/unavailable`);
  });
}

test('Contrato A Host: sem Archive e sem arquivo, Search não faz nem stat da lixeira', async t => {
  const h = await mountSearch(t);
  assertActiveHit(await h.call(direct, { sessionId: active, term: 'active-body-marker' }));
  assert.deepEqual(h.trashAccess, [], `${active}: no trash access attempt even with no file`);
});

test('Contrato A Host: purga privada obsoleta não veta contract-restored desarquivada no DSH', async t => {
  const h = await mountSearch(t, { staleTrash: true });
  const reply = await h.call(direct, { sessionId: restored, term: 'restored-body-marker' });
  assert.deepEqual({ found: reply.value?.items.some(item => item.snippet.includes('restored-body-marker')) ?? false,
    observe: h.io.observe, classify: h.io.classify, scanText: [...new Set(h.io.scanText)], trash: h.trashAccess },
  { found: true, observe: [restored], classify: [restored], scanText: [restored], trash: [] },
  `${restored}: DSH permits the body despite contradictory stale private purge`);
});

test('Contrato A: superfície de Search sem imports, serviços ou RPC de Archive Manager', () => {
  const surface = [
    'components/session-search.js', 'components/session-search/runtime.js', 'components/session-search/scan.js',
    'components/session-search/rpc.js', 'client/session-search-client.js', 'client/search-global.js',
    'client/search-driver.js', 'client/search-find.js', 'client/search-find-view.js',
  ];
  const forbidden = /(?:\b(?:readHiddenSessionIds|defaultTrashPath|TrashStore)\b|['"][^'"\n]*(?:trash-registry|archive-manager\/|archive-trash\.json)[^'"\n]*['"]|['"](?:spig-archive(?:[.-][^'"]*)?|archiveManager|trashStore)['"])/u;
  const uses = surface.flatMap(file => {
    const source = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    return source.split(/\r?\n/u).flatMap((line, index) => {
      const match = forbidden.exec(line);
      return match ? [`${file}:${index + 1}: ${match[0]}`] : [];
    });
  });
  assert.deepEqual(uses, [], 'Search cannot couple to private Archive modules, stores, services or RPC');
});
