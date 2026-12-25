import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgyMetricsStore, observeProviderMetrics } from '../components/subscriptions/lib/antigravity-metrics-store.js';

const NO_CACHE_LOSS = {
  cacheLostPause: 0, cacheLostPauseTokens: 0, cacheLostModel: 0, cacheLostModelTokens: 0,
  cacheLostEffort: 0, cacheLostEffortTokens: 0, cacheLostOther: 0, cacheLostOtherTokens: 0,
};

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
      provider: 'antigravity',
      fast: false,
      transport: 'acp',
      requests: 2,
      measured: 2,
      inputTokens: 300,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
      outputTokens: 130,
      promptBytes: 3600,
      savedBytes: 900,
      optimizations: 3,
      rereads: 1,
      durationMs: 1000,
      delegated: 1,
      ...NO_CACHE_LOSS,
    });

    const cliBucket = snap.days.find((d) => d.transport === 'cli' && d.fast === true);
    assert.deepEqual(cliBucket, {
      date: '2026-12-24',
      provider: 'antigravity',
      fast: true,
      transport: 'cli',
      requests: 1,
      measured: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      promptBytes: 500,
      savedBytes: 0,
      optimizations: 0,
      rereads: 0,
      durationMs: 120,
      delegated: 0,
      ...NO_CACHE_LOSS,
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

  it('records codex, claude (with cacheWriteTokens), and muse separately with strict allowlist and legacy disk compatibility', async () => {
    const file = makeTempFile('multi-provider');
    const nowMs = Date.UTC(2026, 11, 24, 18, 0, 0);
    // Seed a legacy Antigravity disk row without provider or cacheWriteTokens.
    fs.writeFileSync(file, JSON.stringify({
      paused: false,
      days: [{ date: '2026-12-24', fast: false, transport: 'acp', requests: 1, measured: 1, inputTokens: 10, cacheReadTokens: 5, outputTokens: 2 }],
    }), 'utf8');

    const store = createAgyMetricsStore({ file, now: () => nowMs });
    store.record({
      provider: 'codex',
      transport: 'http',
      fast: true, // coerced to false for stateless HTTP providers
      inputTokens: 120,
      cacheReadTokens: 800,
      outputTokens: 45,
      durationMs: 310,
      delegated: false,
      sessionId: 'sess_codex_secret',
      model: 'gpt-6-codex',
      promptText: 'secret codex prompt',
    });
    store.record({
      provider: 'claude',
      transport: 'http',
      inputTokens: 50,
      cacheReadTokens: 1500,
      cacheWriteTokens: 420,
      outputTokens: 90,
      durationMs: 620,
      delegated: true,
      account: 'acc_claude_secret',
      requestId: 'req_123',
    });
    store.record({
      provider: 'muse',
      transport: 'http',
      inputTokens: 70,
      cacheReadTokens: 300,
      outputTokens: 30,
      durationMs: 250,
      delegated: false,
    });
    // Invalid providers and mismatched provider/transport pairs must be ignored.
    store.record({ provider: 'grok', transport: 'http', inputTokens: 1, outputTokens: 1 });
    store.record({ provider: 'codex', transport: 'acp', inputTokens: 1, outputTokens: 1 });
    store.record({ provider: 'antigravity', transport: 'http', inputTokens: 1, outputTokens: 1 });
    await store.flush();

    const raw = fs.readFileSync(file, 'utf8');
    for (const secret of ['sess_codex_secret', 'gpt-6-codex', 'secret codex prompt', 'acc_claude_secret', 'req_123', 'grok']) {
      assert.equal(raw.includes(secret), false, `must never persist ${secret}`);
    }

    const reloaded = createAgyMetricsStore({ file, now: () => nowMs }).snapshot();
    assert.deepEqual(reloaded.days.map((d) => d.provider), ['antigravity', 'claude', 'codex', 'muse']);
    const claude = reloaded.days.find((d) => d.provider === 'claude');
    assert.deepEqual(claude, {
      date: '2026-12-24',
      provider: 'claude',
      fast: false,
      transport: 'http',
      requests: 1,
      measured: 1,
      inputTokens: 50,
      cacheReadTokens: 1500,
      cacheWriteTokens: 420,
      outputTokens: 90,
      promptBytes: 0,
      savedBytes: 0,
      optimizations: 0,
      rereads: 0,
      durationMs: 620,
      delegated: 1,
      ...NO_CACHE_LOSS,
    });
    const codex = reloaded.days.find((d) => d.provider === 'codex');
    assert.equal(codex.fast, false);
    assert.equal(codex.cacheReadTokens, 800);
    assert.equal(codex.cacheWriteTokens, 0);
    const muse = reloaded.days.find((d) => d.provider === 'muse');
    assert.equal(muse.inputTokens, 70);
    assert.equal(muse.cacheReadTokens, 300);
    const agy = reloaded.days.find((d) => d.provider === 'antigravity');
    assert.equal(agy.cacheWriteTokens, 0);
    assert.equal(agy.requests, 1);
  });

  it('observeProviderMetrics records counts on success (even on break-on-finish), skips errors/auxiliary/aborts, and never leaks IDs', async () => {
    const samples = [];
    const sink = (sample) => samples.push(sample);
    async function* fakeStream(chunks) {
      for (const chunk of chunks) yield chunk;
    }

    // 1. Claude success with cacheWriteTokens and break right on finish
    const out = [];
    for await (const chunk of observeProviderMetrics(fakeStream([
      { type: 'text-delta', text: 'hi' },
      { type: 'usage', usage: { inputTokens: 11, outputTokens: 22, cacheReadTokens: 330, cacheWriteTokens: 440 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), {
      sink,
      provider: 'claude',
      options: { sessionId: 'secret-id', model: 'claude-opus', messages: [{ role: 'user', content: 'secret' }] },
      delegated: true,
    })) {
      out.push(chunk);
      if (chunk.type === 'finish') break;
    }
    assert.equal(out.length, 3);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].provider, 'claude');
    assert.equal(samples[0].transport, 'http');
    assert.equal(samples[0].inputTokens, 11);
    assert.equal(samples[0].outputTokens, 22);
    assert.equal(samples[0].cacheReadTokens, 330);
    assert.equal(samples[0].cacheWriteTokens, 440);
    assert.equal(samples[0].delegated, true);
    assert.equal(JSON.stringify(samples[0]).includes('secret'), false);
    assert.equal('sessionId' in samples[0], false);
    assert.equal('model' in samples[0], false);

    // 2. Auxiliary request (purpose set) -> skipped
    for await (const _ of observeProviderMetrics(fakeStream([
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), { sink, provider: 'codex', options: { purpose: 'compaction' } })) {}
    assert.equal(samples.length, 1);

    // 3. Error finish -> skipped
    for await (const _ of observeProviderMetrics(fakeStream([
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE' } } },
    ]), { sink, provider: 'muse', options: {} })) {}
    assert.equal(samples.length, 1);

    // 4. Aborted signal -> skipped
    const ac = new AbortController();
    ac.abort();
    for await (const _ of observeProviderMetrics(fakeStream([
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), { sink, provider: 'codex', options: { signal: ac.signal } })) {}
    assert.equal(samples.length, 1);

    // 5. Throwing sink must not break stream
    const seen = [];
    for await (const chunk of observeProviderMetrics(fakeStream([
      { type: 'text-delta', text: 'ok' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), { sink: () => { throw new Error('boom'); }, provider: 'codex', options: {} })) {
      seen.push(chunk);
    }
    assert.equal(seen.length, 2);
  });

  it('detects cache lost between two requests of a session and names one cause, keeping the session in memory only', async () => {
    const MIN = 60_000;
    let clock = Date.UTC(2026, 11, 24, 12, 0, 0);
    const cacheState = new Map();
    const run = async (request, usage, after = MIN) => {
      clock += after;
      const samples = [];
      async function* stream() {
        if (usage) yield { type: 'usage', usage: { outputTokens: 1, ...usage } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
      const { provider = 'claude', ...options } = request;
      for await (const _ of observeProviderMetrics(stream(), { sink: (x) => samples.push(x), provider, options, cacheState, now: () => clock })) {}
      return samples[0]?.cacheLoss;
    };
    const base = { sessionId: 'secret-session', model: 'opus', reasoningEffort: 'high' };
    const warm = { inputTokens: 10, cacheReadTokens: 99_990, cacheWriteTokens: 0 };
    const cold = { inputTokens: 10, cacheReadTokens: 17_000, cacheWriteTokens: 90_000 };

    assert.equal(await run(base, cold), undefined, 'the first request has nothing to lose');
    assert.equal(await run(base, { inputTokens: 5, cacheReadTokens: 107_000, cacheWriteTokens: 500 }), undefined, 'a cache hit is not a loss');
    const total = 107_505;
    const lossOf = async (request, after) => {
      await run(base, { inputTokens: 5, cacheReadTokens: 107_000, cacheWriteTokens: 500 }, 1);
      return run(request, { inputTokens: 5, cacheReadTokens: 17_000, cacheWriteTokens: 91_000 }, after);
    };
    const tokens = total - 17_000;
    assert.deepEqual(await lossOf(base, 6 * MIN), { cause: 'pause', tokens });
    cacheState.clear();
    assert.deepEqual(await lossOf({ ...base, reasoningEffort: 'low' }), { cause: 'effort', tokens });
    cacheState.clear();
    assert.deepEqual(await lossOf({ ...base, model: 'sonnet' }), { cause: 'model', tokens });
    cacheState.clear();
    assert.deepEqual(await lossOf(base), { cause: 'other', tokens });
    cacheState.clear();
    // The cache would be gone after the wait anyway, so the wait is the cause.
    assert.deepEqual(await lossOf({ ...base, reasoningEffort: 'low' }, 6 * MIN), { cause: 'pause', tokens });

    cacheState.clear();
    await run(base, warm);
    assert.equal(await run(base, { inputTokens: 30_000, cacheReadTokens: 0 }), undefined, 'a shorter prompt is a compaction, not a loss');
    cacheState.clear();
    await run(base, { inputTokens: 9_000 });
    assert.equal(await run(base, { inputTokens: 9_500, cacheReadTokens: 0 }), undefined, 'small prompts are ignored');
    cacheState.clear();
    await run(base, warm);
    assert.equal(await run(base, { inputTokens: 100_100 }), undefined, 'an unreported cache count is unknown, not zero');
    cacheState.clear();
    await run(base, warm);
    assert.equal(await run({ ...base, sessionId: 'another' }, cold), undefined, 'sessions are independent');
    assert.equal(await run({ ...base, provider: 'codex' }, cold), undefined, 'providers are independent');
    assert.equal(await run({ ...base, purpose: 'title' }, cold), undefined);
    assert.equal(cacheState.size, 3, 'auxiliary requests leave no state');
    assert.equal(await run({ model: 'opus' }, cold), undefined, 'no session, no comparison');
    assert.equal(cacheState.size, 3);
    for (let i = 0; i < 600; i += 1) await run({ ...base, sessionId: `s${i}` }, warm, 1);
    assert.ok(cacheState.size <= 256, 'memory is bounded');
  });

  it('aggregates cache losses by cause, ignores invalid ones and stores no session data', async () => {
    const file = makeTempFile('cache-loss');
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const store = createAgyMetricsStore({ file, now: () => nowMs });
    const sample = (cacheLoss, provider = 'claude') => store.record({ provider, transport: 'http', inputTokens: 1, outputTokens: 1, cacheLoss });
    sample({ cause: 'pause', tokens: 400_000 });
    sample({ cause: 'pause', tokens: 100_000 });
    sample({ cause: 'effort', tokens: 7, sessionId: 'secret' });
    sample({ cause: 'secret-cause', tokens: 9 });
    sample({ cause: '__proto__', tokens: 9 });
    sample({ cause: 'model', tokens: Number.NaN });
    sample('pause');
    await store.flush();
    const [day] = createAgyMetricsStore({ file, now: () => nowMs }).snapshot().days;
    assert.equal(day.requests, 7);
    assert.deepEqual(Object.fromEntries(Object.keys(NO_CACHE_LOSS).map((k) => [k, day[k]])), {
      ...NO_CACHE_LOSS, cacheLostPause: 2, cacheLostPauseTokens: 500_000, cacheLostEffort: 1, cacheLostEffortTokens: 7,
    });
    assert.equal(fs.readFileSync(file, 'utf8').includes('secret'), false);
  });
});
