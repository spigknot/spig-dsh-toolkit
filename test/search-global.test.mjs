import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// INVARIANTS (opposite of native live search):
// - typing filters LOCAL TITLES ONLY (never workspace/id, never content);
// - ZERO scanGlobal while typing, even after minutes; only Enter submits;
// - filter/catalog changes resubmit ONLY when a query was already submitted;
// - no polling, no subscribe, no aside fallback, no test seams in prod code.
function load() {
  const src = readFileSync(new URL('../src/client/search-global.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('__doc)'), 'no test seams in production code');
  assert.ok(!src.includes('receiveHitForTest('), 'no test seams in production code');
  assert.ok(!/[^a-zA-Z]setInterval\(/.test(src), 'no polling in production code');
  assert.ok(!src.includes('aside input'), 'no generic aside fallback');
  return new Function(`${src}\nreturn createSearchGlobal;`)();
}

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(9) }),
};
const t = (pt, _en) => pt;
const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function sessionsOf(rows) {
  const byId = {};
  const ids = [];
  for (const row of rows) {
    byId[row.id] = row;
    ids.push(row.id);
  }
  return { list: { getSnapshot: () => ({ byId, ids }) } };
}
function workspacesOf({ items = [], archived = [], pinned = [] } = {}) {
  return { list: { getSnapshot: () => ({ items, archivedSessionIds: archived, pinnedSessionIds: pinned, phase: 'ready', state: 'idle' }) } };
}
const ctxOf = (sessions, workspaces = workspacesOf()) => ({
  get: (name) => (name === 'sessions' ? sessions : name === 'workspaces' ? workspaces : undefined),
});
const noDocCtx = ctxOf(sessionsOf([{ id: 'eligible', title: 'unrelated', updatedAt: 1 }]));

test('rejects invalid integration deps without touching the app', () => {
  const createSearchGlobal = load();
  assert.throws(() => createSearchGlobal({}, {}), TypeError);
  assert.throws(() => createSearchGlobal({}, { React, t, openFind: async () => {} }), TypeError);
  assert.throws(() => createSearchGlobal({}, { React, t, scanGlobal: async () => {} }), TypeError);
  assert.throws(() => createSearchGlobal({}, { React, openFind: async () => {}, scanGlobal: async () => {} }), TypeError);
});

test('ZERO content scan while typing, even after minutes', async () => {
  const createSearchGlobal = load();
  let calls = 0;
  const dispose = createSearchGlobal(noDocCtx, {
    React, t, openFind: async () => {},
    scanGlobal: async () => { calls++; },
  });
  const c = dispose.controller;
  c.setTerm('pool');
  await sleep(300);
  c.setTerm('pool leak');
  await sleep(700);
  assert.equal(calls, 0);
  assert.equal(c.getState().status, 'idle');
  dispose();
});

test('typing matches LOCAL TITLES ONLY — never workspace or id', async () => {
  const createSearchGlobal = load();
  const dispose = createSearchGlobal(ctxOf(sessionsOf([
    { id: 'abc', title: 'morning notes', updatedAt: 1, retainedBy: {} },
    { id: 'pool-room', title: 'evening notes', cwd: '/pool', updatedAt: 2, retainedBy: {} },
    { id: 's3', title: 'pool party', updatedAt: 3, retainedBy: {} },
  ])), {
    React, t, openFind: async () => {}, scanGlobal: async () => {},
  });
  const c = dispose.controller;
  c.setTerm('pool');
  const rows = c.getState().rows;
  assert.deepEqual(rows.map(r => r.id), ['s3']);
  dispose();
});

test('only Enter authorizes scanGlobal', async () => {
  const createSearchGlobal = load();
  const calls = [];
  const dispose = createSearchGlobal(noDocCtx, {
    React, t, openFind: async () => {},
    scanGlobal: async ({ term }) => { calls.push(term); },
  });
  const c = dispose.controller;
  c.setTerm('leak');
  await sleep(400);
  assert.deepEqual(calls, []);
  await c.submit();
  assert.deepEqual(calls, ['leak']);
  dispose();
});

test('local title matches lead newest-first', async () => {
  const createSearchGlobal = load();
  const dispose = createSearchGlobal(ctxOf(sessionsOf([
    { id: 's1', title: 'pool leak old', updatedAt: 2, retainedBy: {} },
    { id: 's2', title: 'pool leak new', updatedAt: 9, retainedBy: {} },
    { id: 's3', title: 'pool leak mid', updatedAt: 5, retainedBy: {} },
  ])), {
    React, t, openFind: async () => {}, scanGlobal: async () => {},
  });
  const c = dispose.controller;
  c.setTerm('leak');
  assert.deepEqual(c.getState().rows.map(r => r.id), ['s2', 's3', 's1']);
  dispose();
});

test('content rows appear only for the submitted term, backend order kept', async () => {
  const createSearchGlobal = load();
  const dispose = createSearchGlobal(ctxOf(sessionsOf([
    { id: 's1', title: 'pool notes', updatedAt: 1, retainedBy: {} },
    { id: 's2', title: 'unrelated', updatedAt: 2, retainedBy: {} },
  ])), {
    React, t, openFind: async () => {},
    scanGlobal: async ({ onHit }) => {
      onHit({ sessionId: 's2', snippet: 'backend says leak' });
      onHit({ sessionId: 's1', snippet: 'a' });
      onHit({ sessionId: 's2', snippet: 'dup ignored' });
      onHit({ sessionId: '', snippet: 'empty ignored' });
    },
  });
  const c = dispose.controller;
  c.setTerm('notes');
  assert.deepEqual(c.getState().rows.map(r => r.id), ['s1']);
  assert.equal(c.getState().rows[0].snippet, undefined);
  await c.submit();
  const rows = c.getState().rows;
  assert.deepEqual(rows.map(r => r.id), ['s1', 's2']);
  assert.equal(rows[0].snippet, 'a');
  assert.equal(rows[1].snippet, 'backend says leak');
  c.setTerm('notes updated');
  assert.deepEqual(c.getState().rows.map(r => r.id), []);
  dispose();
});

test('a stale scan never overwrites a newer one', async () => {
  const createSearchGlobal = load();
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const dispose = createSearchGlobal(ctxOf(sessionsOf([
    { id: 'stale', title: 'stale row', updatedAt: 1, retainedBy: {} },
    { id: 'fresh', title: 'fresh row', updatedAt: 2, retainedBy: {} },
  ])), {
    React, t, openFind: async () => {},
    scanGlobal: async ({ term, onHit }) => {
      if (term === 'first') {
        await firstGate;
        onHit({ sessionId: 'stale', snippet: 'stale' });
        return;
      }
      onHit({ sessionId: 'fresh', snippet: 'fresh' });
    },
  });
  const c = dispose.controller;
  const p1 = c.submit('first');
  const p2 = c.submit('second');
  await p2;
  releaseFirst();
  await p1;
  assert.deepEqual(c.getState().rows.map(r => r.id), ['fresh']);
  dispose();
});

test('a scan failure reports an error and the next edit resets', async () => {
  const createSearchGlobal = load();
  const dispose = createSearchGlobal(noDocCtx, {
    React, t, openFind: async () => {},
    scanGlobal: async () => { throw new Error('backend down'); },
  });
  const c = dispose.controller;
  await c.submit('leak');
  assert.equal(c.getState().status, 'error');
  assert.match(c.getState().error, /backend down/);
  c.setTerm('other');
  assert.equal(c.getState().status, 'idle');
  dispose();
});

test('open is restricted to known, unarchived hits', async () => {
  const createSearchGlobal = load();
  const archived = workspacesOf({ archived: ['s9'] });
  const opened = [];
  const payloads = [];
  const dispose = createSearchGlobal(ctxOf(sessionsOf([
    { id: 's9', title: 'leak archived', updatedAt: 1, retainedBy: {} },
  ]), archived), {
    React, t,
    openFind: async (sessionId, term) => { opened.push([sessionId, term]); },
    scanGlobal: async ({ ids }) => { payloads.push([...ids]); },
  });
  const c = dispose.controller;
  assert.equal(await c.open('ghost'), false);
  await c.submit('leak');
  assert.deepEqual(payloads, [], 'no eligible IDs to scan');
  assert.equal(c.getState().rows.length, 0);
  assert.equal(await c.open('s9'), false);
  assert.deepEqual(opened, []);
  assert.match(c.getState().error, /rquivad|chived/i);
  dispose();
});

test('open transfers the term and then clears local state', async () => {
  const createSearchGlobal = load();
  const opened = [];
  const dispose = createSearchGlobal(ctxOf(sessionsOf([
    { id: 's1', title: 'leak here', updatedAt: 1, retainedBy: {} },
  ])), {
    React, t,
    openFind: async (sessionId, term) => { opened.push([sessionId, term]); },
    scanGlobal: async ({ onHit }) => { onHit({ sessionId: 's1', snippet: 'hit' }); },
  });
  const c = dispose.controller;
  await c.submit('leak');
  assert.equal(await c.open('s1'), true);
  assert.deepEqual(opened, [['s1', 'leak']]);
  assert.equal(c.getState().term, '');
  assert.deepEqual(c.getState().rows, []);
  dispose();
});

for (const action of ['edit', 'submit', 'dispose']) test(`late global open cannot win after ${action}`, async () => {
  const pending = Promise.withResolvers();
  let signal;
  const dispose = load()(ctxOf(sessionsOf([{ id: 's1', title: 'old', updatedAt: 1, retainedBy: {} }])), {
    React, t,
    openFind: (_id, _term, current) => { signal = current; return pending.promise; },
    scanGlobal: async ({ term, onHit }) => onHit({ sessionId: 's1', snippet: term }),
  });
  const c = dispose.controller;
  try {
    await c.submit('old');
    const opening = c.open('s1');
    assert.equal(signal.aborted, false);
    if (action === 'edit') c.setTerm('new');
    else if (action === 'submit') await c.submit('new');
    else dispose();
    pending.resolve(); // deliberately ignore cancellation in the navigation adapter
    const opened = await opening;
    assert.deepEqual([signal.aborted, opened], [true, false]);
    if (action !== 'dispose') assert.equal(c.getState().term, 'new');
    if (action === 'submit') assert.equal(c.getState().rows[0].snippet, 'new');
  } finally { dispose(); }
});

for (const fails of [true, false]) test(`automatic rescan invalidates a pending open (failure=${fails})`, async () => {
  const sessions = sessionsOf(['s1','s2'].map(id => ({ id, title: 'old', updatedAt: 1, retainedBy: {} })));
  const snapshot = archivedSessionIds => ({ items: [], archivedSessionIds, pinnedSessionIds: [], phase: 'ready', state: 'idle' });
  const workspaces = observableStore(snapshot(['s2']));
  const pending = Promise.withResolvers();
  let signal, scans = 0;
  const dispose = load()(ctxOf(sessions, workspaces), {
    React, t, openFind: (_id, _term, current) => { signal = current; return pending.promise; },
    scanGlobal: async () => { scans++; },
  });
  try {
    const c = dispose.controller;
    await c.submit('old');
    const opening = c.open('s1');
    workspaces._set(snapshot([]));
    await tick();
    assert.equal(scans, 2);
    const before = c.getState().status;
    if (fails) pending.reject(new Error('stale')); else pending.resolve();
    const opened = await opening;
    assert.equal(c.getState().status, before);
    assert.equal(c.getState().term, 'old');
    assert.deepEqual([opened, signal.aborted], [false, true]);
  } finally { dispose(); }
});

test('unarchiving a session adds it to a new request while the search is submitted', async () => {
  const createSearchGlobal = load();
  const sessions = sessionsOf([{ id: 's1', title: 'unrelated', updatedAt: 1, retainedBy: {} }]);
  const snapshot = (archivedSessionIds) => ({ items: [], archivedSessionIds, pinnedSessionIds: [], phase: 'ready', state: 'idle' });
  const workspaces = observableStore(snapshot(['s1']));
  const payloads = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const dispose = createSearchGlobal(ctxOf(sessions, workspaces), {
    React, t, openFind: async () => {},
    scanGlobal: async ({ ids, onHit }) => {
      payloads.push([...ids]);
      if (ids.length === 0) return; // a bad initial request must fail the assertion, not hang
      await gate;
      for (const id of ids) onHit({ sessionId: id, snippet: 'late hit' });
    },
  });
  try {
    const c = dispose.controller;
    await c.submit('leak');
    assert.deepEqual(payloads, []);
    assert.deepEqual(c.getState().rows, []);
    workspaces._set(snapshot([]));
    await tick();
    assert.deepEqual(payloads, [['s1']], 'a fresh payload must include the now eligible ID');
    assert.deepEqual(c.getState().rows, [], 'no title match or cached body');
    release();
    await tick();
    assert.deepEqual(c.getState().rows.map(r => [r.id, r.snippet]), [['s1', 'late hit']]);
  } finally {
    release();
    dispose();
  }
});

test('archived filter follows the same persisted store: default, show, only', async () => {
  const createSearchGlobal = load();
  let persisted = { archivedFilter: 'default' };
  const realDocument = globalThis.document;
  const sessions = sessionsOf([{ id: 's1', title: 'leak', updatedAt: 1, retainedBy: {} }]);
  const workspaces = { list: { getSnapshot: () => ({ items: [], archivedSessionIds: ['s1'], pinnedSessionIds: [], phase: 'ready', state: 'idle' }) } };
  globalThis.document = { defaultView: { localStorage: { getItem: () => JSON.stringify(persisted), setItem: () => {} } } };
  try {
    const dispose = createSearchGlobal(ctxOf(sessions, workspaces), {
      React, t, openFind: async () => {}, scanGlobal: async () => {},
    });
    const c = dispose.controller;
    c.setTerm('leak');
    assert.deepEqual(c.getState().rows, []);
    persisted = { archivedFilter: 'show' };
    c.setTerm('leak');
    assert.deepEqual(c.getState().rows.map(r => r.id), ['s1']);
    persisted = { archivedFilter: 'only' };
    c.setTerm('leak');
    assert.deepEqual(c.getState().rows.map(r => r.id), ['s1']);
    dispose();
  } finally {
    if (realDocument === undefined) delete globalThis.document;
    else globalThis.document = realDocument;
  }
});

test('filter change alone never scans; resubmit happens only with a submitted query', async () => {
  const createSearchGlobal = load();
  let persisted = { archivedFilter: 'default' };
  const realDocument = globalThis.document;
  const sessions = sessionsOf([
    { id: 's1', title: 'leak', updatedAt: 1, retainedBy: {} },
    { id: 's2', title: 'unrelated', updatedAt: 2, retainedBy: {} },
  ]);
  const workspaces = workspacesOf({ archived: ['s1'] });
  globalThis.document = { defaultView: { localStorage: { getItem: () => JSON.stringify(persisted), setItem: () => {} } } };
  const payloads = [];
  try {
    const dispose = createSearchGlobal(ctxOf(sessions, workspaces), {
      React, t, openFind: async () => {},
      scanGlobal: async ({ ids }) => { payloads.push([...ids]); },
    });
    const c = dispose.controller;
    c.setTerm('leak');
    await sleep(700);
    assert.deepEqual(payloads, []);
    persisted = { archivedFilter: 'show' };
    await sleep(700);
    assert.deepEqual(payloads, []);
    c.setTerm('leak');
    await sleep(100);
    assert.deepEqual(payloads, []);
    await c.submit();
    assert.deepEqual(payloads, [['s2']]);
    assert.deepEqual(c.getState().rows.map(r => r.id), ['s1']);
    dispose();
  } finally {
    if (realDocument === undefined) delete globalThis.document;
    else globalThis.document = realDocument;
  }
});

test('archived title matches rank after non-archived content, even when newer', async () => {
  const createSearchGlobal = load();
  let persisted = { archivedFilter: 'show' };
  const realDocument = globalThis.document;
  globalThis.document = { defaultView: { localStorage: { getItem: () => JSON.stringify(persisted), setItem: () => {} } } };
  try {
    const sessions = sessionsOf([
      { id: 's1', title: 'leak archive', updatedAt: 99, retainedBy: {} },
      { id: 's2', title: 'unrelated', updatedAt: 1, retainedBy: {} },
    ]);
    const workspaces = { list: { getSnapshot: () => ({ items: [], archivedSessionIds: ['s1'], pinnedSessionIds: [], phase: 'ready', state: 'idle' }) } };
    const dispose = createSearchGlobal(ctxOf(sessions, workspaces), {
      React, t, openFind: async () => {},
      scanGlobal: async ({ onHit }) => { onHit({ sessionId: 's2', snippet: 'late content hit' }); },
    });
    const c = dispose.controller;
    await c.submit('leak');
    assert.deepEqual(c.getState().rows.map(r => r.id), ['s2', 's1']);
    assert.equal(c.getState().rows[0].archived, false);
    assert.equal(c.getState().rows[1].archived, true);
    dispose();
  } finally {
    if (realDocument === undefined) delete globalThis.document;
    else globalThis.document = realDocument;
  }
});

function observableStore(initial) {
  let snap = initial;
  const listeners = new Set();
  return {
    list: {
      getSnapshot: () => snap,
      subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    },
    _set(next) { snap = next; for (const fn of [...listeners]) fn(); },
    _count() { return listeners.size; },
  };
}

test('rename repaints without resubmitting (same membership, no refresh call)', async () => {
  const createSearchGlobal = load();
  const sessions = observableStore({
    byId: { s1: { id: 's1', title: 'leak old', updatedAt: 5, retainedBy: {} } },
    ids: ['s1'],
  });
  const workspaces = observableStore({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' });
  let scans = 0;
  const dispose = createSearchGlobal(ctxOf(sessions, workspaces), {
    React, t, openFind: async () => {},
    scanGlobal: async () => { scans++; },
  });
  try {
    const c = dispose.controller;
    await c.submit('leak');
    assert.equal(scans, 1);
    assert.deepEqual(c.getState().rows.map(r => r.title), ['leak old']);
    sessions._set({
      byId: { s1: { id: 's1', title: 'leak renamed', updatedAt: 5, retainedBy: {} } },
      ids: ['s1'],
    });
    assert.equal(scans, 1);
    assert.deepEqual(c.getState().rows.map(r => r.title), ['leak renamed']);
  } finally {
    dispose();
  }
});

test('recency/order change without membership change repaints without resubmitting', async () => {
  const createSearchGlobal = load();
  const sessions = observableStore({
    byId: {
      s1: { id: 's1', title: 'leak one', updatedAt: 1, retainedBy: {} },
      s2: { id: 's2', title: 'leak two', updatedAt: 2, retainedBy: {} },
    },
    ids: ['s1', 's2'],
  });
  const workspaces = observableStore({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' });
  let scans = 0;
  const dispose = createSearchGlobal(ctxOf(sessions, workspaces), {
    React, t, openFind: async () => {},
    scanGlobal: async () => { scans++; },
  });
  try {
    const c = dispose.controller;
    await c.submit('leak');
    assert.equal(scans, 1);
    assert.deepEqual(c.getState().rows.map(r => r.id), ['s2', 's1']);
    sessions._set({
      byId: {
        s1: { id: 's1', title: 'leak one', updatedAt: 9, retainedBy: {} },
        s2: { id: 's2', title: 'leak two', updatedAt: 2, retainedBy: {} },
      },
      ids: ['s2', 's1'],
    });
    assert.equal(scans, 1);
    assert.deepEqual(c.getState().rows.map(r => r.id), ['s1', 's2']);
  } finally {
    dispose();
  }
});

test('archive by another session resubmits only the remaining eligible IDs', async () => {
  const createSearchGlobal = load();
  const sessions = sessionsOf([
    { id: 's1', title: 'leak', updatedAt: 1, retainedBy: {} },
    { id: 's2', title: 'unrelated', updatedAt: 2, retainedBy: {} },
  ]);
  const snapshot = (archivedSessionIds) => ({ items: [], archivedSessionIds, pinnedSessionIds: [], phase: 'ready', state: 'idle' });
  const workspaces = observableStore(snapshot([]));
  const payloads = [];
  const dispose = createSearchGlobal(ctxOf(sessions, workspaces), {
    React, t, openFind: async () => {},
    scanGlobal: async ({ ids }) => { payloads.push([...ids]); },
  });
  try {
    const c = dispose.controller;
    await c.submit('leak');
    assert.deepEqual(payloads, [['s1', 's2']]);
    assert.deepEqual(c.getState().rows.map(r => r.id), ['s1']);
    workspaces._set(snapshot(['s1']));
    await tick();
    assert.deepEqual(payloads, [['s1', 's2'], ['s2']]);
    assert.deepEqual(c.getState().rows.map(r => r.id), []);
  } finally {
    dispose();
  }
});

test('store subscriptions are held only while submitted', async () => {
  const createSearchGlobal = load();
  const sessions = observableStore({ byId: {}, ids: [] });
  const workspaces = observableStore({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' });
  const dispose = createSearchGlobal(ctxOf(sessions, workspaces), {
    React, t, openFind: async () => {},
    scanGlobal: async () => {},
  });
  try {
    const c = dispose.controller;
    assert.equal(sessions._count(), 0);
    assert.equal(workspaces._count(), 0);
    await c.submit('leak');
    assert.equal(sessions._count(), 1);
    assert.equal(workspaces._count(), 1);
    c.setTerm('');
    assert.equal(sessions._count(), 0);
    assert.equal(workspaces._count(), 0);
    await c.submit('leak');
    assert.equal(sessions._count(), 1);
  } finally {
    dispose();
    assert.equal(sessions._count(), 0);
    assert.equal(workspaces._count(), 0);
  }
});

test('partial driver failure preserves healthy hits with a notice, no retry', async () => {
  const createSearchGlobal = load();
  const dispose = createSearchGlobal(ctxOf(sessionsOf([
    { id: 's1', title: 'leak one', updatedAt: 2, retainedBy: {} },
    { id: 's2', title: 'leak two', updatedAt: 1, retainedBy: {} },
  ])), {
    React, t, openFind: async () => {},
    scanGlobal: async ({ onHit }) => {
      onHit({ sessionId: 's1', snippet: 'healthy one' });
      onHit({ sessionId: 's2', snippet: 'healthy two' });
      const error = new Error('2 unreadable pages');
      error.code = 'search/partial';
      error.count = 2;
      throw error;
    },
  });
  try {
    const c = dispose.controller;
    await c.submit('leak');
    const state = c.getState();
    assert.equal(state.status, 'done');
    assert.deepEqual(state.rows.map(r => r.id), ['s1', 's2']);
    assert.match(state.warning, /Resultados parciais: 2 conversa\(s\) não puderam ser lidas\./);
    assert.match(c.getState().rows.length && state.warning, /parciais/);
  } finally {
    dispose();
  }
});

test('query is sanitized: NUL stripped, 500 units, no split surrogate', async () => {
  const createSearchGlobal = load();
  const calls = [];
  const dispose = createSearchGlobal(noDocCtx, {
    React, t, openFind: async () => {},
    scanGlobal: async ({ term }) => { calls.push(term); },
  });
  const c = dispose.controller;
  await c.submit('a\0b' + 'x'.repeat(600) + '\uD800');
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes('\0'));
  assert.ok(calls[0].length <= 500);
  assert.ok(!/[\uD800-\uDBFF]$/.test(calls[0]));
  dispose();
});

test('content hit for a session removed from the list after submission is skipped', async () => {
  const createSearchGlobal = load();
  let snapshot = { byId: { gone: { id: 'gone', title: 'unrelated', updatedAt: 1 } }, ids: ['gone'] };
  const sessions = { list: { getSnapshot: () => snapshot } };
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const payloads = [];
  const dispose = createSearchGlobal(ctxOf(sessions), {
    React, t, openFind: async () => {},
    scanGlobal: async ({ ids, onHit }) => {
      payloads.push([...ids]);
      await gate;
      for (const id of ids) onHit({ sessionId: id, snippet: 'body hit' });
    },
  });
  try {
    const c = dispose.controller;
    const pending = c.submit('leak');
    await tick();
    assert.deepEqual(payloads, [['gone']]);
    snapshot = { byId: {}, ids: [] };
    finish();
    await pending;
    assert.deepEqual(c.getState().rows, []);
  } finally {
    finish();
    dispose();
  }
});

test('BUG14: transient archive-not-ready does not permanently prune collected hits', async () => {
  const createSearchGlobal = load();
  const sessionsSnap = { byId: { s1: { id: 's1', title: 'notes', updatedAt: 1, retainedBy: {} } }, ids: ['s1'] };
  const wsSnap = { items: [], archivedSessionIds: [], phase: 'ready', state: 'idle' };
  const ctx = {
    get: (name) => (name === 'sessions'
      ? { list: { getSnapshot: () => sessionsSnap } }
      : name === 'workspaces' ? { list: { getSnapshot: () => wsSnap } } : undefined),
  };
  const dispose = createSearchGlobal(ctx, {
    React, t, openFind: async () => {},
    scanGlobal: async ({ onHit }) => { onHit({ sessionId: 's1', snippet: 'leak in body' }); },
  });
  const c = dispose.controller;
  await c.submit('leak');
  assert.deepEqual(c.getState().rows.map(r => r.id), ['s1']);
  // Archive state flips unavailable transiently: eligibility is unknown, not disproven.
  wsSnap.state = 'loading';
  c.getState();
  wsSnap.state = 'idle';
  assert.deepEqual(c.getState().rows.map(r => r.id), ['s1'], 'hit survives a transient archive-not-ready flip');
  dispose();
});

test('BUG14-rev: no cached snippet is EVER shown while archiveReady=false (show filter + coincident title)', async () => {
  const createSearchGlobal = load();
  const realDocument = globalThis.document;
  globalThis.document = { defaultView: { localStorage: { getItem: () => JSON.stringify({ archivedFilter: 'show' }), setItem: () => {} } } };
  try {
    const sessionsSnap = {
      byId: {
        s1: { id: 's1', title: 'leak notes', updatedAt: 2, retainedBy: {} },
        s2: { id: 's2', title: 'other', updatedAt: 1, retainedBy: {} },
      },
      ids: ['s1', 's2'],
    };
    const wsSnap = { items: [], archivedSessionIds: [], phase: 'ready', state: 'idle' };
    const ctx = {
      get: (name) => (name === 'sessions'
        ? { list: { getSnapshot: () => sessionsSnap } }
        : name === 'workspaces' ? { list: { getSnapshot: () => wsSnap } } : undefined),
    };
    const dispose = createSearchGlobal(ctx, {
      React, t, openFind: async () => {},
      scanGlobal: async ({ onHit }) => {
        onHit({ sessionId: 's1', snippet: 'leak body one' });
        onHit({ sessionId: 's2', snippet: 'leak body two' });
      },
    });
    const c = dispose.controller;
    await c.submit('leak');
    assert.ok(c.getState().rows.every(r => typeof r.snippet === 'string'), 'snippets visible while ready');
    wsSnap.state = 'loading';
    const busyRows = c.getState().rows;
    assert.ok(busyRows.every(r => r.snippet === undefined), `no cached snippet while archiveReady=false, got ${JSON.stringify(busyRows)}`);
    wsSnap.state = 'idle';
    const backRows = c.getState().rows;
    assert.ok(backRows.filter(r => r.snippet).length === 2, 'preserved hits revalidate and show snippets again when ready returns');
    dispose();
  } finally {
    if (realDocument === undefined) delete globalThis.document;
    else globalThis.document = realDocument;
  }
});

test('BUG14-rev: known-archived while busy definitively invalidates the hit (no resurrection after unarchive)', async () => {
  const createSearchGlobal = load();
  const sessionsSnap = {
    byId: {
      s1: { id: 's1', title: 'zzz', updatedAt: 2, retainedBy: {} },
      s2: { id: 's2', title: 'yyy', updatedAt: 1, retainedBy: {} },
    },
    ids: ['s1', 's2'],
  };
  const wsSnap = { items: [], archivedSessionIds: [], phase: 'ready', state: 'idle' };
  const ctx = {
    get: (name) => (name === 'sessions'
      ? { list: { getSnapshot: () => sessionsSnap } }
      : name === 'workspaces' ? { list: { getSnapshot: () => wsSnap } } : undefined),
  };
  const dispose = createSearchGlobal(ctx, {
    React, t, openFind: async () => {},
    scanGlobal: async ({ onHit }) => {
      onHit({ sessionId: 's1', snippet: 'leak body one' });
      onHit({ sessionId: 's2', snippet: 'leak body two' });
    },
  });
  const c = dispose.controller;
  await c.submit('leak');
  assert.deepEqual(c.getState().rows.map(r => r.id).sort(), ['s1', 's2']);
  // Busy (archiveReady=false) but the archive set is known and contains s1.
  wsSnap.state = 'loading';
  wsSnap.archivedSessionIds = ['s1'];
  c.getState();
  // Ready again and s1 unarchived: a merely-hidden hit would resurface.
  wsSnap.state = 'idle';
  wsSnap.archivedSessionIds = [];
  const rows = c.getState().rows;
  assert.deepEqual(rows.map(r => r.id), ['s2'], 'known-archived hit is invalidated definitively, not hidden');
  dispose();
});

test('BUG14: driver eligibility partial preserves hits and warns instead of plain done', async () => {
  const createSearchGlobal = load();
  const dispose = createSearchGlobal(ctxOf(sessionsOf([
    { id: 's1', title: 'other', updatedAt: 1, retainedBy: {} },
    { id: 's2', title: 'other two', updatedAt: 2, retainedBy: {} },
  ])), {
    React, t, openFind: async () => {},
    scanGlobal: async ({ onHit }) => {
      onHit({ sessionId: 's1', snippet: 'leak body' });
      throw Object.assign(new Error('Search stopped: eligibility changed.'), { code: 'search/partial', count: 7, reason: 'eligibility-changed' });
    },
  });
  const c = dispose.controller;
  await c.submit('leak');
  const state = c.getState();
  assert.equal(state.status, 'done');
  assert.deepEqual(state.rows.map(r => r.id), ['s1'], 'healthy hits are preserved');
  assert.match(state.warning, /elegibilidade|eligibility/i, 'warning discloses the eligibility interruption');
  dispose();
});
