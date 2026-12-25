import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgyMetricsStore } from '../components/subscriptions/lib/antigravity-metrics-store.js';

describe('antigravity-metrics-store', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-metrics-'));
  });

  afterEach(() => {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  function makeTempFile(name) {
    return path.join(tempDir, `${name}.json`);
  }

  it('starts with active collection, empty days, and no storageError when file does not exist', () => {
    const store = createAgyMetricsStore({ file: makeTempFile('missing') });
    assert.deepEqual(store.snapshot(), {
      paused: false,
      storageError: false,
      days: [],
    });
  });

  it('records samples, aggregates by (UTC date, fast, transport), and handles measured vs unmeasured', async () => {
    const file = makeTempFile('aggregate');
    const nowMs = Date.UTC(2026, 11, 24, 14, 0, 0);
    const store = createAgyMetricsStore({ file, now: () => nowMs });

    store.record({
      fast: false,
      transport: 'acp',
      inputTokens: 100,
      cacheReadTokens: 40,
      outputTokens: 50,
      promptBytes: 1200,
      savedBytes: 300,
      optimizations: 2,
      rereads: 1,
      durationMs: 450,
      delegated: false,
    });

    store.record({
      fast: false,
      transport: 'acp',
      inputTokens: 200,
      outputTokens: 80,
      promptBytes: 2400,
      savedBytes: 600,
      optimizations: 1,
      rereads: 0,
      durationMs: 550,
      delegated: true,
    });

    // Unmeasured sample (missing outputTokens)
    store.record({
      fast: true,
      transport: 'cli',
      inputTokens: 999,
      promptBytes: 500,
      savedBytes: 0,
      optimizations: 0,
      rereads: 0,
      durationMs: 120,
      delegated: false,
    });

    await store.flush();

    const snap = store.snapshot();
    assert.equal(snap.paused, false);
    assert.equal(snap.storageError, false);
    assert.equal(snap.days.length, 2);

    const acpBucket = snap.days.find((d) => d.transport === 'acp' && d.fast === false);
    assert.deepEqual(acpBucket, {
      date: '2026-12-24',
      fast: false,
      transport: 'acp',
      requests: 2,
      measured: 2,
      inputTokens: 300,
      cacheReadTokens: 40,
      outputTokens: 130,
      promptBytes: 3600,
      savedBytes: 900,
      optimizations: 3,
      rereads: 1,
      durationMs: 1000,
      delegated: 1,
    });

    const cliBucket = snap.days.find((d) => d.transport === 'cli' && d.fast === true);
    assert.deepEqual(cliBucket, {
      date: '2026-12-24',
      fast: true,
      transport: 'cli',
      requests: 1,
      measured: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      promptBytes: 500,
      savedBytes: 0,
      optimizations: 0,
      rereads: 0,
      durationMs: 120,
      delegated: 0,
    });

    const reloaded = createAgyMetricsStore({ file, now: () => nowMs });
    assert.deepEqual(reloaded.snapshot(), snap);
  });

  it('enforces strict allowlist, rejects string fast:"false", and sanitizes unsafe counts', async () => {
    const file = makeTempFile('allowlist');
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const store = createAgyMetricsStore({ file, now: () => nowMs });

    store.record({
      fast: 'false',
      transport: 'acp',
      inputTokens: 10.9,
      cacheReadTokens: -5,
      outputTokens: 20.4,
      promptBytes: Number.MAX_SAFE_INTEGER + 1000,
      savedBytes: 50,
      optimizations: 1,
      rereads: 0,
      durationMs: 33.7,
      delegated: 'false',
      sessionId: 'secret-session-123',
      promptText: 'do not store this',
    });

    await store.flush();

    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(raw.includes('secret-session-123'), false);
    assert.equal(raw.includes('do not store this'), false);

    const snap = store.snapshot();
    assert.equal(snap.days.length, 1);
    assert.equal(snap.days[0].fast, false);
    assert.equal(snap.days[0].delegated, 0);
    assert.equal(snap.days[0].inputTokens, 10);
    assert.equal(snap.days[0].cacheReadTokens, 0);
    assert.equal(snap.days[0].outputTokens, 20);
    assert.equal(snap.days[0].promptBytes, 0);
    assert.equal(snap.days[0].durationMs, 33);
  });

  it('prunes expired and future dates on load, record, and snapshot when clock advances', async () => {
    const file = makeTempFile('retention');
    const dayMs = 86_400_000;
    let nowMs = Date.UTC(2026, 11, 1, 10, 0, 0);

    // Pre-seed disk with expired, valid, and future dates
    fs.writeFileSync(
      file,
      JSON.stringify({
        paused: false,
        days: [
          { date: '2026-10-01', fast: false, transport: 'acp', requests: 1 },
          { date: '2026-12-01', fast: false, transport: 'acp', requests: 2 },
          { date: '2027-01-15', fast: false, transport: 'acp', requests: 3 },
          { date: 'not-a-date', fast: false, transport: 'acp', requests: 4 },
        ],
      }),
      'utf8',
    );

    const store = createAgyMetricsStore({ file, now: () => nowMs });
    assert.deepEqual(
      store.snapshot().days.map((d) => d.date),
      ['2026-12-01'],
    );

    // Advance 30 days -> 2026-12-31; 2026-12-01 must be excluded in snapshot() without any record()
    nowMs += 30 * dayMs;
    assert.deepEqual(store.snapshot().days, []);
    await store.flush();
  });

  it('setPaused pauses/resumes collection and clear preserves paused state', async () => {
    const file = makeTempFile('pause-clear');
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const store = createAgyMetricsStore({ file, now: () => nowMs });

    store.record({
      fast: false,
      transport: 'acp',
      promptBytes: 100,
      savedBytes: 10,
      optimizations: 1,
      rereads: 0,
      durationMs: 50,
      delegated: false,
    });

    const pausedSnap = await store.setPaused(true);
    assert.equal(pausedSnap.paused, true);
    assert.equal(pausedSnap.days.length, 1);

    store.record({
      fast: false,
      transport: 'acp',
      promptBytes: 200,
      savedBytes: 20,
      optimizations: 2,
      rereads: 1,
      durationMs: 60,
      delegated: true,
    });
    assert.equal(store.snapshot().days[0].requests, 1);

    const clearedSnap = await store.clear();
    assert.equal(clearedSnap.paused, true);
    assert.deepEqual(clearedSnap.days, []);

    const reloaded = createAgyMetricsStore({ file, now: () => nowMs });
    assert.equal(reloaded.snapshot().paused, true);
    assert.deepEqual(reloaded.snapshot().days, []);
  });

  it('enters safe pause on corrupted disk file, does not overwrite on record, and resumes on setPaused(false)', async () => {
    const file = makeTempFile('corrupt');
    const corruptContent = '{not-valid-json';
    fs.writeFileSync(file, corruptContent, 'utf8');

    const store = createAgyMetricsStore({ file });
    assert.equal(store.snapshot().storageError, true);
    assert.equal(store.snapshot().paused, true);
    assert.deepEqual(store.snapshot().days, []);

    // Invalid or valid samples must not throw or overwrite corrupted file while in safe pause
    assert.doesNotThrow(() => {
      store.record(null);
      store.record({ transport: 'invalid' });
      store.record({
        fast: false,
        transport: 'cli',
        promptBytes: 10,
        savedBytes: 0,
        optimizations: 0,
        rereads: 0,
        durationMs: 5,
        delegated: false,
      });
    });
    await store.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), corruptContent);

    // Explicit user resume clears storageError on successful persist
    const resumed = await store.setPaused(false);
    assert.equal(resumed.paused, false);
    assert.equal(resumed.storageError, false);
  });

  it('rejects an invalid pause flag, impossible dates and stale rows on disk', async () => {
    const file = makeTempFile('invalid');
    fs.writeFileSync(file,JSON.stringify({paused:'true',days:[]}));
    const unsafe = createAgyMetricsStore({file});
    assert.equal(unsafe.snapshot().paused,true);
    assert.equal(unsafe.snapshot().storageError,true);
    const rows = ['2026-02-05','2026-02-31','2026-03-01'].map(date=>({date,fast:true,transport:'acp',requests:1}));
    fs.writeFileSync(file,JSON.stringify({paused:true,days:rows}));
    const valid = createAgyMetricsStore({file,now:()=>Date.UTC(2026,2,10)});
    assert.deepEqual(valid.snapshot().days.map(d=>d.date),['2026-03-01']);
    await valid.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).days.map(d=>d.date),['2026-03-01']);
  });

  it('serializes concurrent writes without losing updates', async () => {
    const file = makeTempFile('concurrent');
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const store = createAgyMetricsStore({ file, now: () => nowMs });

    for (let i = 0; i < 25; i += 1) {
      store.record({
        fast: i % 2 === 0,
        transport: 'acp',
        inputTokens: 10,
        outputTokens: 5,
        promptBytes: 100,
        savedBytes: 10,
        optimizations: 1,
        rereads: 0,
        durationMs: 20,
        delegated: false,
      });
    }

    await store.flush();
    const reloaded = createAgyMetricsStore({ file, now: () => nowMs });
    const totalRequests = reloaded.snapshot().days.reduce((sum, d) => sum + d.requests, 0);
    assert.equal(totalRequests, 25);
  });
});
