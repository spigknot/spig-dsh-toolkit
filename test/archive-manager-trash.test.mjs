import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TrashStore, TrashError, readHiddenSessionIds } from '../src/core/trash-registry.js';

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-trash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'archive-trash.json');
}

const row = (sessionId, extra = {}) => ({ sessionId, workspaceId: 'w1', title: 'T ' + sessionId, ...extra });

test('trash hides a session durably and is idempotent per session', async (t) => {
  const file = tmp(t);
  const store = new TrashStore({ filePath: file });
  const a = await store.trash(row('s1'));
  const b = await store.trash(row('s1'));
  assert.equal(a.entryId, b.entryId);
  assert.deepEqual([...readHiddenSessionIds(file)], ['s1']);
  const reloaded = new TrashStore({ filePath: file });
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.list()[0].state, 'trash');
});

test('restore requires the exact revision and unhides the session', async (t) => {
  const file = tmp(t);
  const store = new TrashStore({ filePath: file });
  const entry = await store.trash(row('s1'));
  await assert.rejects(store.restore({ entryId: entry.entryId, revision: entry.revision + 1 }), (e) => e instanceof TrashError && e.code === 'archive/stale');
  await store.restore({ entryId: entry.entryId, revision: entry.revision });
  assert.equal(readHiddenSessionIds(file).size, 0);
  await assert.rejects(store.restore({ entryId: entry.entryId, revision: entry.revision }), (e) => e.code === 'archive/not-found');
});

test('purge needs a prepared single-use token; cancel (no confirm) changes nothing', async (t) => {
  const file = tmp(t);
  const store = new TrashStore({ filePath: file });
  const e1 = await store.trash(row('s1'));
  await store.trash(row('s2'));
  const before = readFileSync(file, 'utf8');
  const { token } = store.preparePurge({ entryId: e1.entryId, revision: e1.revision });
  assert.equal(readFileSync(file, 'utf8'), before, 'prepare must not write');
  await assert.rejects(store.confirmPurge({ token: 'forged' }), (e) => e.code === 'archive/bad-token');
  const purged = await store.confirmPurge({ token });
  assert.equal(purged.state, 'purged');
  await assert.rejects(store.confirmPurge({ token }), (e) => e.code === 'archive/bad-token');
  // still hidden, sibling untouched
  assert.deepEqual([...readHiddenSessionIds(file)].sort(), ['s1', 's2']);
  assert.equal(store.list().find((e) => e.sessionId === 's2').state, 'trash');
  // purged entries cannot be restored
  await assert.rejects(store.restore({ entryId: e1.entryId, revision: purged.revision }), (e) => e.code === 'archive/purged');
});

test('expired purge token is rejected', async (t) => {
  let clock = 1000;
  const store = new TrashStore({ filePath: tmp(t), now: () => clock });
  const e = await store.trash(row('s1'));
  const { token } = store.preparePurge({ entryId: e.entryId, revision: e.revision, ttlMs: 10 });
  clock += 11;
  await assert.rejects(store.confirmPurge({ token }), (err) => err.code === 'archive/bad-token');
});

test('corrupt or newer files never throw on read and newer files refuse writes', async (t) => {
  const file = tmp(t);
  writeFileSync(file, '{not json');
  assert.equal(readHiddenSessionIds(file).size, 0);
  assert.equal(new TrashStore({ filePath: file, onWarn() {} }).list().length, 0);
  writeFileSync(file, JSON.stringify({ version: 99, entries: [{ sessionId: 'x', entryId: 'e', state: 'trash', revision: 1 }] }));
  assert.deepEqual([...readHiddenSessionIds(file)], ['x'], 'ids stay hidden across downgrade');
  const store = new TrashStore({ filePath: file, onWarn() {} });
  await assert.rejects(store.trash(row('s9')), (e) => e.code === 'archive/format-newer');
  assert.match(readFileSync(file, 'utf8'), /"version":99/);
});

test('one corrupt entry does not hide the others', async (t) => {
  const file = tmp(t);
  writeFileSync(file, JSON.stringify({ version: 1, entries: [null, { bad: true }, { entryId: 'e1', sessionId: 's1', state: 'trash', revision: 1, workspaceId: 'w', title: 'x', trashedAt: 1 }] }));
  assert.deepEqual([...readHiddenSessionIds(file)], ['s1']);
  const store = new TrashStore({ filePath: file, onWarn() {} });
  assert.equal(store.list().length, 1);
  const original = readFileSync(file, 'utf8');
  await assert.rejects(store.trash(row('s2')), e => e.code === 'archive/corrupt');
  assert.equal(readFileSync(file, 'utf8'), original);
  const safe = new TrashStore({ filePath: file, kind:'safe', onWarn() {} });
  assert.equal(safe.corrupt, true, 'partially recovered Safe cannot authorize a deletion');
});

test('missing file means empty trash', (t) => {
  assert.equal(readHiddenSessionIds(join(tmpdir(), 'nope-' + Date.now(), 'x.json')).size, 0);
});
