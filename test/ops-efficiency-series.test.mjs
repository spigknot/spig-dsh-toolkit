import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { EfficiencySeries } from '../src/components/operations/series.js';
import { withFileLock } from '../src/components/operations/lock.js';
import { observeUsage } from '../components/subscriptions/lib/usage-observer.js';

const NOON = Date.UTC(2026, 11, 24, 12);
const HTTP = { provider: 'codex', transport: 'http', inputTokens: 10, outputTokens: 5 };
async function lab(t) {
  const dir = await mkdtemp(join(tmpdir(), 'spig-ops-series-'));
  const opened = [];
  // A sample may still be on its way to the file when a test ends.
  t.after(async () => { await Promise.all(opened.map(s => s.close())); await rm(dir, { recursive: true, force: true }); });
  const filePath = join(dir, 'plugins', 'series.json'), legacyPath = join(dir, 'agy-metrics.json');
  const clock = { now: NOON };
  const open = () => { const s = new EfficiencySeries({ filePath, legacyPath, now: () => clock.now }); opened.push(s); return s; };
  const collecting = async () => { const s = open(); await s.setPaused(false); return s; };
  return { dir, filePath, legacyPath, clock, open, collecting, disk: () => JSON.parse(readFileSync(filePath, 'utf8')) };
}
const requests = status => status.days.reduce((n, d) => n + d.requests, 0);
const child = (code) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code]);
const seriesUrl = new URL('../src/components/operations/series.js', import.meta.url).href;
const lockUrl = new URL('../src/components/operations/lock.js', import.meta.url).href;

test('a new installation starts paused, keeps nothing and creates no file', async t => {
  const f = await lab(t), series = f.open();
  await series.start();
  assert.equal(series.record(HTTP), false);
  assert.deepEqual(await series.status(), { paused: true, clearedAt: null, days: [], storageError: false, problem: null, legacyCopy: false });
  assert.equal(existsSync(f.filePath), false);
});

test('totals group by day, provider, transport and mode; unreported cache is unknown, not zero', async t => {
  const f = await lab(t), series = await f.collecting();
  const agy = { provider: 'antigravity', transport: 'acp', promptBytes: 1000, durationMs: 100 };
  assert.equal(series.record({ ...agy, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, savedBytes: 300, optimizations: 2, rereads: 1 }), true);
  series.record({ ...agy, inputTokens: 200, outputTokens: 80, delegated: true });
  series.record({ ...agy, transport: 'cli', fast: true, inputTokens: 999 });
  series.record({ ...HTTP, provider: 'claude', fast: true, cacheReadTokens: 1500, cacheWriteTokens: 420 });
  const { days } = await series.status();
  assert.equal(days.length, 3);
  const [acp, cli, claude] = ['acp', 'cli', 'http'].map(x => days.find(d => d.transport === x));
  assert.deepEqual([acp.requests, acp.measured, acp.inputTokens, acp.outputTokens, acp.promptBytes, acp.savedBytes, acp.optimizations, acp.rereads, acp.durationMs, acp.delegated],
    [2, 2, 300, 130, 2000, 300, 2, 1, 200, 1]);
  assert.deepEqual([acp.cacheReadTokens, acp.cacheReadMeasured], [0, 1], 'one real zero, one unreported');
  assert.deepEqual([cli.requests, cli.measured, cli.inputTokens, cli.fast], [1, 0, 0, true], 'incomplete usage is not measured');
  assert.deepEqual([claude.fast, claude.cacheWriteTokens, claude.cacheWriteMeasured], [false, 420, 1]);
  assert.deepEqual((await f.open().status()).days, days);
});

test('only known numeric fields are stored and invalid identities are refused', async t => {
  const f = await lab(t), series = await f.collecting();
  series.record({ ...HTTP, inputTokens: 10.9, promptBytes: -5, durationMs: Number.MAX_VALUE, delegated: 'yes', sessionId: 'secret', model: 'secret', prompt: 'secret',
    trace: { conversation: 'secret', model: 'secret', effort: 'secret' } });
  for (const bad of [null, {}, { provider: 'unknown-provider', transport: 'http' }, { provider: 'codex', transport: 'acp' }, { provider: '__proto__', transport: 'http' }]) assert.equal(series.record(bad), false);
  const { days: [day] } = await series.status();
  assert.deepEqual([day.requests, day.inputTokens, day.promptBytes, day.durationMs, day.delegated], [1, 10, 0, 0, 0]);
  assert.doesNotMatch(readFileSync(f.filePath, 'utf8'), /secret|unknown-provider|trace/u);
});

test('keeps 30 UTC days and drops impossible, expired and future rows', async t => {
  const f = await lab(t), series = await f.collecting();
  series.record(HTTP); await series.status();
  const doc = f.disk();
  writeFileSync(f.filePath, JSON.stringify({ ...doc, days: [...doc.days, ...['2026-11-24', '2026-11-25', '2026-02-31', '2027-06-01', 'x'].map(date => ({ ...doc.days[0], date }))] }));
  assert.deepEqual((await f.open().status()).days.map(d => d.date), ['2026-11-25', '2026-12-24']);
  f.clock.now += 30 * 86_400_000;
  assert.deepEqual((await series.status()).days, []);
});

test('the old totals are copied once, with the pause, and are never written back', async t => {
  const f = await lab(t);
  const old = JSON.stringify({ paused: false, days: [{ date: '2026-12-23', fast: false, transport: 'acp', requests: 7, cacheReadTokens: 5 }] });
  writeFileSync(f.legacyPath, old);
  const series = f.open();
  await series.start();
  assert.equal(f.disk().legacyDays.length, 1);
  series.record(HTTP);
  assert.equal(requests(await series.status()), 8);
  writeFileSync(f.legacyPath, JSON.stringify({ paused: true, days: [{ date: '2026-12-24', transport: 'acp', requests: 99 }] }));
  const again = f.open(); await again.start();
  assert.equal(requests(await again.status()), 8, 'an older version writing later is not imported again');
  const cleared = await again.clear();
  assert.deepEqual([cleared.days, cleared.paused, cleared.legacyCopy], [[], false, true]);
  const reopened = f.open(); await reopened.start();
  assert.deepEqual((await reopened.status()).days, [], 'cleared data does not return from the old copy');
  assert.match(readFileSync(f.legacyPath, 'utf8'), /99/u);
  assert.equal((await reopened.forgetLegacy()).legacyCopy, false);
  assert.equal(existsSync(f.legacyPath), false);
});

test('a paused or unreadable old file means paused', async t => {
  for (const old of ['{broken', JSON.stringify({ paused: true, days: [] }), JSON.stringify({ paused: 'no', days: [] })]) {
    const f = await lab(t);
    writeFileSync(f.legacyPath, old);
    const series = f.open(); await series.start();
    assert.equal((await series.status()).paused, true);
  }
});

test('a damaged file is kept until Clear; a newer one is never changed', async t => {
  for (const [raw, problem] of [['{broken', 'invalid'], ['{"version":1,"paused":false}', 'invalid'], ['{"version":2}', 'newer']]) {
    const f = await lab(t); await f.collecting();
    writeFileSync(f.filePath, raw);
    const series = f.open();
    assert.equal(series.record(HTTP), false);
    assert.deepEqual([(await series.status()).problem, (await series.status()).paused], [problem, true]);
    await assert.rejects(series.setPaused(false), { code: 'operations/read-only' });
    assert.equal(readFileSync(f.filePath, 'utf8'), raw);
    if (problem === 'newer') await assert.rejects(series.clear(), { code: 'operations/read-only' });
    else assert.deepEqual([(await series.clear()).problem, f.disk().version], [null, 1]);
  }
});

test('processes writing at once lose nothing', async t => {
  const f = await lab(t); await f.collecting();
  await Promise.all([1, 2, 3, 4].map(() => child(`
    import { EfficiencySeries } from ${JSON.stringify(seriesUrl)};
    const s = new EfficiencySeries({ filePath: ${JSON.stringify(f.filePath)}, legacyPath: ${JSON.stringify(f.legacyPath)}, now: () => ${NOON} });
    for (let i = 0; i < 25; i++) { s.record({ provider: 'codex', transport: 'http' }); await s.status(); }
    await s.close();`)));
  assert.equal(requests(await f.open().status()), 100);
  assert.deepEqual(readdirSync(join(f.dir, 'plugins')), ['series.json'], 'no lock or temporary file is left');
});

/** Reads of `path` fail as Windows does while another process replaces the file. */
function refuseReads(t, path) {
  const real = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file === path) throw Object.assign(new Error('busy'), { code: 'EBUSY', errno: -4082, syscall: 'open' });
    return real(file, ...rest);
  });
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}

test('a file that cannot be read for a moment is not taken for a damaged one', async t => {
  const f = await lab(t), series = await f.collecting();
  series.record(HTTP); await series.status();
  const idle = f.open();
  const allow = refuseReads(t, f.filePath);
  assert.equal((await idle.status()).storageError, true);
  assert.equal(series.record(HTTP), true);
  const status = await series.status();
  assert.deepEqual([status.problem, status.paused, status.storageError], [null, false, true]);
  assert.equal(series.record(HTTP), true);
  const late = f.open();
  allow();
  assert.equal((await idle.status()).storageError, false, 'the warning goes away without a new sample');
  assert.equal(requests(await series.status()), 3, 'nothing collected meanwhile is lost');
  assert.equal(late.record(HTTP), true, 'a window opened at that moment recovers by itself');
  assert.equal(requests(await late.status()), 4);
});

test('the old totals are not skipped when their file is busy during the only copy', async t => {
  const f = await lab(t);
  writeFileSync(f.legacyPath, JSON.stringify({ paused: false, days: [{ date: '2026-12-24', provider: 'codex', transport: 'http', fast: false, requests: 5 }] }));
  const allow = refuseReads(t, f.legacyPath);
  await f.open().start();
  assert.equal(existsSync(f.filePath), false);
  allow();
  const series = f.open(); await series.start();
  assert.equal(requests(await series.status()), 5);
});

test('a series without an older file to copy works', async t => {
  const f = await lab(t), series = new EfficiencySeries({ filePath: f.filePath, now: () => NOON });
  await series.start(); await series.setPaused(false);
  series.record(HTTP);
  assert.equal(requests(await series.status()), 1);
});

test('closing keeps trying while another window holds the lock', async t => {
  const f = await lab(t), series = await f.collecting();
  let closing;
  await withFileLock(`${f.filePath}.lock`, async () => {
    series.record(HTTP);
    closing = series.close();
    await new Promise(resolve => setTimeout(resolve, 4600));
  });
  await closing;
  assert.equal(requests(await f.open().status()), 1);
});

test('a process that dies holding the lock does not block the next one', async t => {
  const f = await lab(t), series = await f.collecting();
  await child(`import { withFileLock } from ${JSON.stringify(lockUrl)}; await withFileLock(${JSON.stringify(`${f.filePath}.lock`)}, () => process.exit(0));`);
  assert.equal(existsSync(`${f.filePath}.lock`), true);
  writeFileSync(`${f.filePath}.dead.tmp`, '{"version":1');
  series.record(HTTP);
  assert.equal(requests(await series.status()), 1);
  assert.equal(existsSync(`${f.filePath}.lock`), false);
});

test('samples waiting in one window never undo a clear or a pause made in another', async t => {
  for (const act of ['clear', 'pause']) {
    const f = await lab(t), late = await f.collecting(), other = f.open();
    await withFileLock(`${f.filePath}.lock`, async () => {
      late.record(HTTP);
      const status = await late.status();
      assert.deepEqual([status.storageError, requests(status)], [true, 0], 'the write is waiting');
    });
    if (act === 'clear') await other.clear(); else { await other.setPaused(true); await other.setPaused(false); }
    assert.equal(requests(await late.status()), 0, `${act}: late samples are dropped`);
    late.record(HTTP);
    assert.equal(requests(await late.status()), 1, 'collection goes on in the new generation');
  }
});

test('a failed save is retried with the next call and nothing is lost', async t => {
  const f = await lab(t), series = await f.collecting();
  await withFileLock(`${f.filePath}.lock`, async () => { series.record(HTTP); await series.status(); });
  series.record(HTTP);
  const status = await series.status();
  assert.deepEqual([status.storageError, requests(status)], [false, 2]);
});

test('a paused window notices within half a minute that another one resumed', async t => {
  const f = await lab(t), a = f.open();
  await a.setPaused(true);
  await f.open().setPaused(false);
  assert.equal(a.record(HTTP), false);
  f.clock.now += 31_000;
  assert.equal(a.record(HTTP), true);
});

test('closing saves what is waiting and refuses what comes later', async t => {
  const f = await lab(t), series = await f.collecting();
  series.record(HTTP);
  await series.close();
  assert.equal(series.record(HTTP), false);
  assert.equal(requests(await f.open().status()), 1);
});

test('cache lost between two calls of a conversation gets one cause, from the adapter to the file', async t => {
  const f = await lab(t);
  const MIN = 60_000;
  const usage = (inputTokens, cacheReadTokens, cacheWriteTokens = 0) => ({ inputTokens, outputTokens: 1, cacheReadTokens, cacheWriteTokens });
  const base = { sessionId: 'secret-session', model: 'opus', reasoningEffort: 'high' };
  const lossOf = async (request, { wait = MIN, first = usage(5, 107_000, 500), second = usage(5, 17_000, 91_000), provider = 'claude' } = {}) => {
    await rm(f.filePath, { force: true });
    const series = await f.collecting();
    let at = NOON;
    const run = async (options, u, p) => { for await (const _ of observeUsage((async function* () { yield { type: 'usage', usage: u }; yield { type: 'finish', reason: { kind: 'stop' } }; })(),
      { sink: sample => series.record({ ...sample, requestedAt: at }), provider: p, options })); };
    await run(base, first, 'claude'); at += wait; await run(request, second, provider);
    const { days } = await series.status();
    assert.doesNotMatch(readFileSync(f.filePath, 'utf8'), /secret|opus|sonnet|high|trace/u);
    return ['Pause', 'Model', 'Effort', 'Other'].flatMap(c => days.map(d => d[`cacheLost${c}`] && `${c} ${d[`cacheLost${c}Tokens`]}`)).filter(Boolean);
  };
  assert.deepEqual(await lossOf(base, { wait: 6 * MIN }), ['Pause 90505']);
  assert.deepEqual(await lossOf({ ...base, model: 'sonnet' }), ['Model 90505']);
  assert.deepEqual(await lossOf({ ...base, reasoningEffort: 'low' }), ['Effort 90505']);
  assert.deepEqual(await lossOf(base), ['Other 90505']);
  assert.deepEqual(await lossOf({ ...base, model: 'sonnet' }, { wait: 6 * MIN }), ['Pause 90505'], 'after the wait the cache is gone anyway');
  assert.deepEqual(await lossOf(base, { second: usage(30_000, 0) }), [], 'a shorter prompt is a compaction');
  assert.deepEqual(await lossOf(base, { first: usage(9_000), second: usage(9_500, 0) }), [], 'small prompts are ignored');
  assert.deepEqual(await lossOf(base, { second: { inputTokens: 200_000, outputTokens: 1 } }), [], 'an unreported cache count is unknown');
  assert.deepEqual(await lossOf({ ...base, sessionId: 'another' }), []);
  assert.deepEqual(await lossOf({ model: 'opus' }), [], 'no session, no comparison');
  assert.deepEqual(await lossOf(base, { provider: 'codex' }), []);
});
