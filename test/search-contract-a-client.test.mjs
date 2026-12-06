import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// These are the real Client panel and RPC driver as shipped in the bundle.
// Only the native projection, viewing preference and RPC transport are doubles.
const panelSource = readFileSync(new URL('../src/client/search-global.js', import.meta.url), 'utf8');
const driverSource = readFileSync(new URL('../src/client/search-driver.js', import.meta.url), 'utf8');
const loadPanel = new Function('document', `${panelSource}\nreturn createSearchGlobal;`);
const createSearchDriver = new Function(`${driverSource}\nreturn createSearchDriver;`)();

const ACTIVE = 'p2-client-active';
const ARCHIVED_TITLE = 'p2-client-archived-title';
const ARCHIVED_BODY = 'p2-client-archived-body';
const TITLE_TERM = 'titlemarker';
const BODY_TERM = 'bodymarker';
const bodies = {
  [ACTIVE]: `${BODY_TERM} eligible exact body match`,
  [ARCHIVED_TITLE]: `${BODY_TERM} archived title row body match`,
  [ARCHIVED_BODY]: `${BODY_TERM} archived content-only match`,
};
const summaries = [
  { id: ACTIVE, title: `${TITLE_TERM} active`, updatedAt: 3 },
  { id: ARCHIVED_TITLE, title: `${TITLE_TERM} archived`, updatedAt: 2 },
  { id: ARCHIVED_BODY, title: 'unrelated archived title', updatedAt: 1 },
];
const ready = (archivedSessionIds = [ARCHIVED_TITLE, ARCHIVED_BODY]) => ({
  items: [], archivedSessionIds, pinnedSessionIds: [], phase: 'ready', state: 'idle', error: null,
});
const tick = () => new Promise(resolve => setImmediate(resolve));
const idsOf = controller => controller.getState().rows.map(row => row.id);

function fixture(t, { filter = 'default', archive = ready(), reply } = {}) {
  const calls = [];
  const listeners = new Set();
  const workspaces = archive === null ? undefined : { list: {
    getSnapshot: () => archive,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  } };
  const sessions = { list: { getSnapshot: () => ({
    byId: Object.fromEntries(summaries.map(summary => [summary.id, summary])),
    ids: summaries.map(summary => summary.id),
  }) } };
  const document = { defaultView: { localStorage: {
    getItem: key => key === 'dsh.workspace.view.v5' ? JSON.stringify({ archivedFilter: filter }) : null,
  } } };
  const ctx = { get: name => ({ sessions, workspaces }[name]) };
  const driver = createSearchDriver({ rpc: { async call(path, method, payload, signal) {
    calls.push({ path, method, payload: structuredClone(payload), signal });
    const index = calls.length - 1;
    if (reply) return reply({ payload, signal, index });
    // Deliberately no archive guard in the fake Host: a Client-only failure
    // must be observable even when a future real Host would block the request.
    const items = payload.ids.filter(id => bodies[id]?.includes(payload.term))
      .map(sessionId => ({ sessionId, snippet: bodies[sessionId] }));
    return success(items);
  } } });
  const dispose = loadPanel(document)(ctx, {
    React: { createElement: (...args) => args }, t: pt => pt,
    openFind: async () => {}, scanGlobal: driver.scanGlobal,
  });
  t.after(dispose);
  return {
    controller: dispose.controller,
    calls,
    setFilter(value) { filter = value; },
    setArchive(value, { notify = true } = {}) {
      archive = value;
      if (notify) for (const listener of [...listeners]) listener();
    },
  };
}

function success(items, nextCursor) {
  return { ok: true, value: { items, ...(nextCursor ? { nextCursor, complete: false } : { complete: true }) } };
}

for (const [filter, expected] of [
  ['default', [ACTIVE]], ['show', [ACTIVE, ARCHIVED_TITLE]], ['only', [ARCHIVED_TITLE]],
]) {
  test(`Contrato A Client: digitação em ${filter} filtra só títulos e não chama RPC`, async t => {
    const { controller, calls } = fixture(t, { filter });
    controller.setTerm(TITLE_TERM);
    assert.deepEqual(idsOf(controller), expected);
    assert.ok(controller.getState().rows.every(row => row.snippet === undefined));
    controller.setTerm(BODY_TERM);
    await tick();
    assert.deepEqual(idsOf(controller), []);
    assert.deepEqual(calls, []);
  });
}

for (const filter of ['default', 'show']) {
  test(`Contrato A Client: Enter em ${filter} envia só a elegível e acha seu marcador de corpo`, async t => {
    const { controller, calls } = fixture(t, { filter });
    controller.setTerm(BODY_TERM);
    assert.deepEqual(idsOf(controller), [], 'o controle não encontra o termo em títulos');
    await controller.submit(); // mesmo controller que o Enter nativo aciona
    assert.deepEqual(calls.map(({ path, method, payload }) => ({ path, method, payload })), [
      { path: '/api', method: 'spig-search.scanGlobal', payload: { ids: [ACTIVE], term: BODY_TERM } },
    ], 'arquivadas não podem aparecer no wire, mesmo que o Host as bloqueie');
    assert.deepEqual(idsOf(controller), [ACTIVE]);
    assert.equal(controller.getState().rows[0].snippet, bodies[ACTIVE]);
  });
}

test('Contrato A Client: Enter em only mostra título arquivado sem RPC', async t => {
  const { controller, calls } = fixture(t, { filter: 'only' });
  await controller.submit(TITLE_TERM);
  assert.deepEqual(idsOf(controller), [ARCHIVED_TITLE]);
  assert.equal(controller.getState().rows[0].snippet, undefined);
  assert.deepEqual(calls.map(call => call.payload), [], 'only não pode enviar nem um RPC de corpo');
});

for (const filter of ['show', 'only']) {
  test(`Contrato A Client: termo só no corpo não cria linha arquivada em ${filter}`, async t => {
    const { controller } = fixture(t, { filter });
    await controller.submit(BODY_TERM);
    assert.deepEqual(idsOf(controller), filter === 'show' ? [ACTIVE] : [],
      `${ARCHIVED_TITLE} e ${ARCHIVED_BODY} só têm o termo no corpo`);
  });
}

test('Contrato A Client: mudar de default para only não reenvia RPC e retira hit anterior', async t => {
  const { controller, calls, setFilter } = fixture(t);
  await controller.submit(BODY_TERM);
  assert.deepEqual(idsOf(controller), [ACTIVE]);
  assert.equal(controller.getState().rows[0].snippet, bodies[ACTIVE]);
  assert.equal(calls.length, 1);
  setFilter('only');
  controller.refresh();
  await tick();
  assert.deepEqual(idsOf(controller), []);
  assert.deepEqual(calls.slice(1).map(call => call.payload), [], 'trocar para only não autoriza RPC');
});

test('Contrato A Client: repaint não reaproveita hit de ID recém-arquivado em show', async t => {
  const { controller, setArchive } = fixture(t, { filter: 'show', archive: ready([]) });
  await controller.submit(BODY_TERM);
  assert.ok(controller.getState().rows.some(row => row.id === ARCHIVED_BODY && row.snippet === bodies[ARCHIVED_BODY]),
    'controle: o mesmo ID era pesquisável enquanto não arquivado');
  // Snapshot já atualizado antes de a notificação chegar ao assinante.
  setArchive(ready(), { notify: false });
  assert.deepEqual(idsOf(controller), [ACTIVE], 'repaint precisa revalidar hits retidos contra a projeção corrente');
});

test('Contrato A Client: resposta tardia não pinta corpo se o snapshot já arquivou o ID', async t => {
  let resolveReply;
  const pending = new Promise(resolve => { resolveReply = resolve; });
  const { controller, calls, setArchive } = fixture(t, { filter: 'show', archive: ready([]), reply: () => pending });
  const scan = controller.submit(BODY_TERM);
  assert.ok(calls[0]?.payload.ids.includes(ARCHIVED_BODY), 'controle: o ID era elegível na submissão');
  setArchive(ready(), { notify: false });
  resolveReply(success([
    { sessionId: ACTIVE, snippet: bodies[ACTIVE] },
    { sessionId: ARCHIVED_BODY, snippet: `${BODY_TERM} late archived packet` },
  ]));
  await scan;
  assert.deepEqual(idsOf(controller), [ACTIVE], 'resposta tardia não pode ressuscitar o corpo de p2-client-archived-body');
  assert.equal(controller.getState().rows[0].snippet, bodies[ACTIVE]);
});

test('Contrato A Client: projeção observável invalida a paginação em andamento e bloqueia resposta tardia', async t => {
  let resolveLate;
  let notifyPageStarted;
  const late = new Promise(resolve => { resolveLate = resolve; });
  const pageStarted = new Promise(resolve => { notifyPageStarted = resolve; });
  const { controller, calls, setArchive } = fixture(t, {
    filter: 'show', archive: ready([]),
    reply({ payload, index }) {
      if (index === 0) return success([{ sessionId: ACTIVE, snippet: bodies[ACTIVE] }], 'p2-client-page-2');
      if (payload.cursor) { notifyPageStarted(); return late; } // transporte ignora abort
      const items = payload.ids.map(sessionId => ({ sessionId, snippet: bodies[sessionId] }));
      return success(items);
    },
  });
  const original = controller.submit(BODY_TERM);
  await Promise.race([pageStarted, original.then(() => assert.fail('a segunda página não foi solicitada'))]);
  assert.equal(calls[1].payload.cursor, 'p2-client-page-2');
  assert.ok(calls[1].payload.ids.includes(ARCHIVED_BODY), 'controle: ID ainda elegível na página original');
  setArchive(ready());
  resolveLate(success([{ sessionId: ARCHIVED_BODY, snippet: `${BODY_TERM} late archived packet` }], 'p2-client-page-3'));
  await original;
  await tick();
  assert.equal(calls[1].signal.aborted, true, 'cursor anterior deve ser cancelado');
  assert.ok(calls.slice(2).every(({ payload }) => !payload.cursor && payload.ids.every(id => id === ACTIVE)),
    'após a mudança nativa, nenhum novo RPC pode carregar arquivadas ou o cursor anterior');
  assert.deepEqual(idsOf(controller), [ACTIVE]);
  assert.equal(controller.getState().rows[0].snippet, bodies[ACTIVE]);
});

test('Contrato A Client: cursor não reenvia arquivada antes da notificação do store', async t => {
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const { controller, calls, setArchive } = fixture(t, {
    filter: 'show', archive: ready([]),
    reply: ({ index }) => index === 0 ? first : success([]),
  });
  const scan = controller.submit(BODY_TERM);
  assert.ok(calls[0].payload.ids.includes(ARCHIVED_BODY));
  setArchive(ready(), { notify: false });
  release(success([{ sessionId: ACTIVE, snippet: bodies[ACTIVE] }], 'stale-cursor'));
  await scan;
  assert.ok(calls.slice(1).every(({ payload }) => !payload.cursor && payload.ids.every(id => id === ACTIVE)),
    `${ARCHIVED_BODY}: o cursor não pode reutilizar o lote anterior`);
});

test('Contrato A Client: título arquivado fica sem snippet e o hit descartado não volta do cache', async t => {
  const { controller, setArchive } = fixture(t, {
    filter: 'show', archive: ready([]),
    reply: () => success([{ sessionId: ARCHIVED_TITLE, snippet: 'retained old snippet' }]),
  });
  await controller.submit(TITLE_TERM);
  const row = () => controller.getState().rows.find(entry => entry.id === ARCHIVED_TITLE);
  assert.equal(row()?.snippet, 'retained old snippet');
  setArchive(ready(), { notify: false });
  assert.deepEqual([row()?.title, row()?.snippet], [`${TITLE_TERM} archived`, undefined]);
  setArchive(ready([]), { notify: false });
  assert.equal(row()?.snippet, undefined, 'desarquivar não pode reaproveitar um hit descartado');
});

for (const [state, archive] of [
  ['serviço ausente', null],
  ['lista não é array', ready({ [ARCHIVED_BODY]: true })],
  ['lista com membro inválido', ready([null])],
  ['baseline nativo pendente', { ...ready([]), phase: 'pending', state: 'loading' }],
]) {
  test(`Contrato A Client: estado nativo ${state} não inicia scan`, async t => {
    const { controller, calls } = fixture(t, { archive });
    await controller.submit(BODY_TERM);
    assert.deepEqual(calls.map(call => call.payload), [], 'indisponível não significa nenhuma arquivada');
    assert.deepEqual(idsOf(controller), []);
  });
}
