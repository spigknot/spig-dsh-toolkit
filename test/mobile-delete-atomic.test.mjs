import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deleteSession, installSessionDeletionLifecycle } from '../src/components/mobile/delete-session.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mobile-atomic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'atomic';
  const dir = join(root, '_no-cwd', id);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'session.jsonl');
  await writeFile(file, 'original');
  const deps = { persistence: { config: { root }, list: async () => [{ header: { id } }] } };
  return { id, dir, root, file, deps };
}

function startAgent(t, h) {
  let active;
  let disposed = 0;
  const agents = {
    async create() {
      active = { session: { id: h.id }, cancel() {}, async whenIdle() {} };
      return { agent: active, dispose() { disposed++; active = undefined; } };
    },
    get() { return active; },
  };
  const original = agents.create;
  const release = installSessionDeletionLifecycle(agents);
  t.after(release);
  h.deps.agents = agents;
  h.deps.sessions = { get: () => active?.session, flush: async () => true };
  return { release, original, agents, count: () => disposed, replace() { active = { session: { id: h.id } }; } };
}

test('Host service diagnostics stay out of delete responses', async (t) => {
  const h = await fixture(t);
  const live = startAgent(t, h);
  await live.agents.create({ sessionId: h.id });
  const fail = async () => { throw new Error('private diagnostic'); };
  h.deps.sessions.flush = fail;
  const teardown = await deleteSession(h.deps, h.id);
  h.deps.persistence.list = fail;
  const lookup = await deleteSession(h.deps, h.id);
  assert.deepEqual([teardown.status, lookup.status], [409, 500]);
  assert.doesNotMatch(JSON.stringify([teardown, lookup]), /private diagnostic/);
  assert.equal(live.count(), 0);
  assert.equal(await readFile(h.file, 'utf8'), 'original');
});

test('Mobile retains the agent capture until the deletion completes, even after unmount', async (t) => {
  const h = await fixture(t);
  const live = startAgent(t, h);
  await live.agents.create({ sessionId: h.id });
  const pending = deleteSession(h.deps, h.id);
  live.release();
  const retained = live.agents.create !== live.original;
  const result = await pending;
  assert.equal(retained, true);
  assert.equal(result.status, 200);
  assert.equal(live.count(), 1);
  assert.equal(live.agents.create, live.original);
});

test('a replacement agent arriving during flush prevents disposal and movement', async (t) => {
  const h = await fixture(t);
  const live = startAgent(t, h);
  await live.agents.create({ sessionId: h.id });
  h.deps.sessions.flush = async () => { live.replace(); return true; };
  const result = await deleteSession(h.deps, h.id);
  assert.equal(result.status, 409);
  assert.equal(live.count(), 0);
  assert.equal(await readFile(h.file, 'utf8'), 'original');
});

for (const phase of ['plan', 'partial', 'rollback']) test(`retry preserves ${phase} recovery evidence before teardown`, async t => {
  const h = await fixture(t);
  const plan = JSON.stringify({ id: h.id, deletedAt: new Date().toISOString(), files: [{ from: 'session.jsonl', to: 'session.jsonl.trash' }] });
  await writeFile(join(h.dir, 'manifest.json'), plan);
  if (phase === 'partial') await rename(h.file, `${h.file}.trash`);
  if (phase === 'rollback') await link(h.file, `${h.file}.trash`);
  const live = startAgent(t, h);
  const { agent } = await live.agents.create({ sessionId: h.id });
  let cancelled = 0;
  agent.cancel = () => { cancelled++; };
  const result = await deleteSession(h.deps, h.id);
  assert.equal(result.error.code, 'recovery-required');
  assert.deepEqual([cancelled, live.count()], [0, 0]);
  assert.equal(await readFile(join(h.dir, 'manifest.json'), 'utf8'), plan);
  if (phase !== 'partial') assert.equal(await readFile(h.file, 'utf8'), 'original');
  if (phase !== 'plan') assert.equal(await readFile(`${h.file}.trash`, 'utf8'), 'original');
});

for (const project of ['_no-cwd', '--workspace--']) test(`headerless retry finds interrupted source under ${project}`, async t => {
  const h = await fixture(t);
  const dir = join(h.root, project, h.id);
  if (project !== '_no-cwd') await rename(join(h.root, '_no-cwd'), join(h.root, project));
  const retained = join(dir, 'session.jsonl.trash');
  await rename(join(dir, 'session.jsonl'), retained);
  const plan = JSON.stringify({ id: h.id, files: [{ from: 'session.jsonl', to: 'session.jsonl.trash' }] });
  await writeFile(join(dir, 'manifest.json'), plan);
  h.deps.persistence.list = async () => [];
  assert.equal((await deleteSession(h.deps, h.id)).error.code, 'recovery-required');
  assert.equal((await deleteSession(h.deps, 'unrelated')).status, 404);
  assert.equal(await readFile(retained, 'utf8'), 'original');
  assert.equal(await readFile(join(dir, 'manifest.json'), 'utf8'), plan);
});

test('an existing manifest is never replaced or mistaken for a recovery record', async (t) => {
  const h = await fixture(t);
  await writeFile(join(h.dir, 'manifest.json'), 'unrelated');
  const result = await deleteSession(h.deps, h.id);
  assert.equal(result.ok, false);
  assert.equal(await readFile(h.file, 'utf8'), 'original');
  assert.equal(await readFile(join(h.dir, 'manifest.json'), 'utf8'), 'unrelated');
});

test('rollback never overwrites a log recreated by another owner', async (t) => {
  const h = await fixture(t);
  h.deps.trashRename = async (from, to) => {
    if (from !== h.dir) return rename(from, to);
    await writeFile(h.file, 'new owner', { flag: 'wx' });
    throw Object.assign(new Error('move interrupted'), { code: 'EXDEV' });
  };
  const result = await deleteSession(h.deps, h.id);
  assert.equal(result.error.code, 'recovery-required');
  assert.equal(await readFile(h.file, 'utf8'), 'new owner');
  assert.equal(await readFile(`${h.file}.trash`, 'utf8'), 'original');
  assert.equal(JSON.parse(await readFile(join(h.dir, 'manifest.json'), 'utf8')).id, h.id);
});

for (const damage of ['missing', 'wrong-id']) test(`a ${damage} manifest cannot clear the retention fence`, async t => {
  const h = await fixture(t);
  assert.equal((await deleteSession(h.deps, h.id)).status, 200);
  const trash = join(h.root, '.sessions-trash');
  const [entry] = await readdir(trash);
  const file = join(trash, entry, 'manifest.json');
  await rename(file, `${file}.saved`);
  if (damage === 'wrong-id') await writeFile(file, JSON.stringify({ id: 'other', detached: true }));
  await mkdir(h.dir);
  await writeFile(h.file, 'new');
  assert.equal((await deleteSession(h.deps, h.id)).error?.code, 'recovery-required');
  assert.equal(await readFile(h.file, 'utf8'), 'new');
});

test('unidentified legacy retention remains protected', async t => {
  const h = await fixture(t);
  const dir = join(h.root, '.sessions-trash', 'legacy');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'manifest.json'), '{broken');
  assert.equal((await deleteSession(h.deps, h.id)).error?.code, 'recovery-required');
  assert.equal(await readFile(h.file, 'utf8'), 'original');
});

test('a damaged retained manifest fences its owner but not another session', async t => {
  const h = await fixture(t);
  assert.equal((await deleteSession(h.deps, h.id)).status, 200);
  const trash = join(h.root, '.sessions-trash');
  const [entry] = await readdir(trash);
  const manifest = join(trash, entry, 'manifest.json');
  await writeFile(manifest, '{broken');
  await mkdir(h.dir);
  await writeFile(h.file, 'recreated');
  const other = join(h.root, '_no-cwd', 'other');
  await mkdir(other);
  await writeFile(join(other, 'session.jsonl'), 'other');
  h.deps.persistence.list = async () => [{ id: h.id }, { id: 'other' }];
  assert.equal((await deleteSession(h.deps, h.id)).error?.code, 'recovery-required');
  assert.equal((await deleteSession(h.deps, 'other')).status, 200);
  assert.equal(await readFile(h.file, 'utf8'), 'recreated');
  assert.equal(await readFile(manifest, 'utf8'), '{broken');
  assert.equal(await readFile(join(trash, entry, 'session.jsonl.trash'), 'utf8'), 'original');
});

test('an unresolved retained plan cannot authorize deletion of a recreated session', async t => {
  const h = await fixture(t);
  h.deps.workspaceRegistry = { list: () => [{ detachSession() { throw new Error('interrupted'); } }] };
  assert.equal((await deleteSession(h.deps, h.id)).error.code, 'recovery-required');
  await mkdir(h.dir);
  await writeFile(h.file, 'new generation');
  let detached = 0;
  h.deps.workspaceRegistry = { list: () => [{ detachSession() { detached++; } }] };
  const retry = await deleteSession(h.deps, h.id);
  assert.equal(retry.error?.code, 'recovery-required');
  assert.equal(detached, 0);
  assert.equal(await readFile(h.file, 'utf8'), 'new generation');
});

test('a workspace failure after retention is explicit and preserves logs and recovery metadata', async (t) => {
  const h = await fixture(t);
  h.deps.workspaceRegistry = { list: () => [{ id: 'ws', detachSession() { throw new Error('private diagnostic'); } }] };
  const result = await deleteSession(h.deps, h.id);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'recovery-required');
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  const trash = join(h.root, '.sessions-trash');
  const [entry] = await readdir(trash);
  assert.equal(await readFile(join(trash, entry, 'session.jsonl.trash'), 'utf8'), 'original');
  const plan = await readFile(join(trash, entry, 'manifest.json'), 'utf8');
  assert.equal(JSON.parse(plan).id, h.id);
  h.deps.persistence.list = async () => [];
  let detached = 0;
  h.deps.workspaceRegistry = { list: () => [{ detachSession() { detached++; } }] };
  const retry = await deleteSession(h.deps, h.id);
  assert.equal(retry.error.code, 'recovery-required');
  assert.equal((await deleteSession(h.deps, 'other')).status, 404);
  assert.equal(detached, 0);
  assert.equal(await readFile(join(trash, entry, 'manifest.json'), 'utf8'), plan);
  assert.equal(await readFile(join(trash, entry, 'session.jsonl.trash'), 'utf8'), 'original');
});
