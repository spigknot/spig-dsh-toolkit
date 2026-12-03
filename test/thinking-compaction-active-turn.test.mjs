import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../components/thinking-provider/lib/entries/compaction.js';

function setupPolicy({ events, tokensBySeq, contextWindow = 1000, thresholdRatio = 0.5, retainRatio = 0.2 }) {
  const bySeq = new Map(events.map((e) => [e.seq, e]));
  const seqs = events.map((e) => e.seq);
  const compactCalls = [];
  let preStepListener;
  const cleanups = [];
  const session = {
    surface: { nodes: seqs },
    eventAt(seq) { return bySeq.get(seq); },
    requestHeader() { return { config: { provider: 'deepseek', model: 'deepseek-v4' } }; },
  };
  const agent = { session, options: { provider: 'deepseek', model: 'deepseek-v4' } };
  const compactionBackend = {
    async compactRegion(start, end, receivedAgent, signal) {
      compactCalls.push({ start, end, agent: receivedAgent, signal });
      return { shadowedSeqs: seqs.filter((s) => s >= start && s <= end), shadowedTokenCount: 100 };
    },
  };
  const meter = {
    measure() {
      const nodes = seqs.map((seq) => ({ seq, tokens: tokensBySeq[seq] ?? 10 }));
      return {
        totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0),
        nodes,
      };
    },
  };
  const llm = {
    async resolveModelInfo() {
      return { context: { contextWindow } };
    },
  };
  const settings = {
    describe() {
      return [{
        ns: 'thinking-effort',
        value: { compaction: { thresholdRatio, retainRatio } },
      }];
    },
  };
  const services = {
    tokenMeter: meter,
    llm,
    compaction: compactionBackend,
  };
  const ctx = {
    settings,
    get: (name) => services[name],
    effect(fn) {
      const off = fn();
      if (typeof off === 'function') cleanups.push(off);
    },
    on(event, fn) {
      if (event === 'agent/pre-step') preStepListener = fn;
      return () => {};
    },
  };
  apply(ctx);
  assert.equal(typeof preStepListener, 'function', 'pre-step listener must be registered');
  return {
    agent,
    compactCalls,
    async runPreStep() {
      let nextCalled = false;
      const result = await preStepListener({ agent, signal: new AbortController().signal }, () => {
        nextCalled = true;
        return { kind: 'enter' };
      });
      assert.equal(nextCalled, true, 'pre-step must always forward to next()');
      return result;
    },
    dispose() {
      while (cleanups.length) cleanups.pop()();
    },
  };
}

test('preventive compaction preserves the entire active turn even when a tool result exceeds retainBudget', async (t) => {
  const events = [
    { seq: 0, type: 'system/message', data: {} },
    { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'old question' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } } },
    { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'current request' }] } },
    { seq: 4, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1' }] } } },
    { seq: 5, type: 'tool/result', data: { callId: 'c1', content: 'huge output' } },
  ];
  const h = setupPolicy({
    events,
    tokensBySeq: { 0: 50, 1: 100, 2: 100, 3: 50, 4: 50, 5: 400 },
    contextWindow: 1000,
    thresholdRatio: 0.5,
    retainRatio: 0.2,
  });
  t.after(() => h.dispose());

  await h.runPreStep();
  assert.equal(h.compactCalls.length, 1, 'older history should be compacted');
  assert.deepEqual(
    { start: h.compactCalls[0].start, end: h.compactCalls[0].end },
    { start: 1, end: 2 },
    'compactRegion must only cover older history strictly before the active turn (seq 3)',
  );
});

test('preventive compaction makes zero compactRegion calls when there is no safe cut before the active turn', async (t) => {
  const events = [
    { seq: 0, type: 'system/message', data: {} },
    { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'only active turn' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1' }] } } },
    { seq: 3, type: 'tool/result', data: { callId: 'c1', content: 'huge output' } },
  ];
  const h = setupPolicy({
    events,
    tokensBySeq: { 0: 50, 1: 100, 2: 100, 3: 500 },
    contextWindow: 1000,
    thresholdRatio: 0.5,
    retainRatio: 0.2,
  });
  t.after(() => h.dispose());

  await h.runPreStep();
  assert.equal(h.compactCalls.length, 0, 'must not compact any part of the active turn');
});
