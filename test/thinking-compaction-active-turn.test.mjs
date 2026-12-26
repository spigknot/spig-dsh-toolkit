import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../components/thinking-provider/lib/entries/compaction.js';

function setupPolicy({ events, tokensBySeq, contextWindow = 1000, thresholdRatio = 0.5, retainRatio = 0.2, prevention, onAttempt, loader, onDescribe }) {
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
      await onAttempt?.();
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
      onDescribe?.();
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
    spigCompactionBudget: prevention,
    loader,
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
    async runPreStep(extra = {}) {
      let nextCalled = false;
      const result = await preStepListener({ agent, signal: new AbortController().signal, ...extra }, () => {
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

const user = (seq, text, kind = 'user') => ({ seq, type: 'user/message', data: {
  role: 'user', source: { kind }, content: [{ type: 'text', text }],
} });
const answer = (seq, text) => ({ seq, type: 'assistant/message', data: { message: {
  role: 'assistant', content: [{ type: 'text', text }],
} } });

// describe() recomposes the whole profile and blocks the Host; this runs before every step.
test('a step describes settings only when the legacy section is mounted', async (t) => {
  const events = [user(1, 'old'), answer(2, 'done'), user(3, 'now')];
  for (const [ids, expected] of [[['llm-pi-ai', 'spig-dsh-toolkit'], 0], [['thinking-effort'], 1]]) {
    let described = 0;
    const loader = { *entries() { for (const id of ids) yield { options: { id } }; } };
    const h = setupPolicy({ events, tokensBySeq: { 1: 400, 2: 400, 3: 10 }, loader, onDescribe: () => { described++; } });
    t.after(h.dispose);
    await h.runPreStep();
    assert.equal(described, expected, ids.join());
    assert.equal(h.compactCalls.length, 1, 'the policy still runs, with the section value or the defaults');
  }
});

test('context, empty retries and continuations after a tool do not supersede the actual request', async (t) => {
  for (const kind of ['time-context', 'runtime-context', 'retry', 'subagent-settled', 'goal']) {
    const events = [user(1, 'old'), answer(2, 'done'), user(3, 'keep me'),
      { seq: 4, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 't' }] } } },
      { seq: 5, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 't', content: [] } } },
      user(6, kind === 'retry' ? '' : 'notice', kind)];
    const h = setupPolicy({ events, tokensBySeq: { 1: 200, 2: 200, 6: 500 } });
    t.after(h.dispose);
    await h.runPreStep();
    assert.equal(h.compactCalls[0]?.end, 2, kind);
  }
});

test('the first admitted request survives another human message within the same open turn', async (t) => {
  const events = [user(1, 'old'), answer(2, 'done'), user(4, 'first'), answer(5, 'interim'), user(6, 'steering')];
  const h = setupPolicy({ events, tokensBySeq: { 1: 200, 2: 200, 6: 500 } });
  t.after(h.dispose);
  const session = h.agent.session;
  const at = session.eventAt;
  session.seq = 7;
  session.eventAt = seq => seq === 3 ? { type: 'turn/start', seq, data: { turn: 2 } } : at(seq);
  await h.runPreStep({ turn: 2 });
  assert.equal(h.compactCalls[0]?.end, 2);
});

const neon = { provider: 'antigravity', model: 'neon' };
function pressureFixture(t, { optIn = true, onAttempt, events, tokensBySeq } = {}) {
  const notices = [];
  const policy = { thresholdBytes: 1_407_232, selectionKey: 'a', report: (...args) => notices.push(args) };
  const setup = setupPolicy({
    contextWindow: 1_048_576, thresholdRatio: 0.6, retainRatio: 0.16,
    events: events ?? [user(1, 'old'), answer(2, 'ç'.repeat(750_000)), user(3, 'current')],
    tokensBySeq: tokensBySeq ?? { 1: 100, 2: 360_000, 3: 170_000 },
    prevention: { forPrevention: () => optIn ? policy : undefined }, onAttempt,
  });
  t.after(setup.dispose);
  setup.agent.session.id = 'fixture';
  setup.agent.session.requestHeader = () => ({ config: neon });
  return { ...setup, policy, notices };
}

test('eligible UTF-8 history triggers early pressure only on authorized Antigravity sessions', async (t) => {
  const h = pressureFixture(t);
  const off = pressureFixture(t, { optIn: false });
  await off.runPreStep();
  assert.equal(off.compactCalls.length, 0);
  await h.runPreStep({ modelSelection: { provider: 'other', model: 'large' } });
  assert.equal(h.compactCalls.length, 0);
  await h.runPreStep({ turn: 4 });
  assert.deepEqual(h.compactCalls.map(({start, end}) => [start, end]), [[1, 2]]);
  assert.equal(h.notices[0][0], 'fixture');
  assert.equal(h.notices[0][1], 'pressure');
  assert.ok(h.notices[0][2] >= 1_500_000);
  assert.equal(h.notices[0][3], 4);
});

test('no repeated automatic dispatch for the same failed or unchanged region; new route can try', async (t) => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')));
  for (const onAttempt of [() => { throw new Error('PROVIDER_PRIVATE_DETAILS'); }, () => {}]) {
    const h = pressureFixture(t, { onAttempt });
    await h.runPreStep({ turn: 4 });
    await h.runPreStep({ turn: 4, step: 2 });
    await h.runPreStep({ turn: 5 });
    assert.ok(!lines.join('\n').includes('PROVIDER_PRIVATE_DETAILS'));
    assert.equal(h.compactCalls.length, 1);
    assert.equal(h.notices.filter(([, code]) => code === 'unchanged').length, 1);
    assert.ok(!JSON.stringify(h.notices).includes('PROVIDER_PRIVATE_DETAILS'));
    h.policy.selectionKey = 'b';
    await h.runPreStep({ turn: 6 });
    assert.equal(h.compactCalls.length, 2);
  }
});

test('high pressure without a reducible cut reports once without pricing the active request', async (t) => {
  const h = pressureFixture(t, { events: [user(1, 'active')], tokensBySeq: { 1: 700_000 } });
  await h.runPreStep({ turn: 9 });
  await h.runPreStep({ turn: 9, step: 2 });
  assert.equal(h.compactCalls.length, 0);
  assert.deepEqual(h.notices, [['fixture', 'no-safe-range', 0, 9]]);
});

test('pressure in a protected tail cannot justify rewriting a lone checkpoint or tiny prefix', async (t) => {
  for (const [kind, tokens] of [['compact-checkpoint', 20_000], ['user', 8]]) {
    const h = pressureFixture(t, { events: [user(9, 'old', kind), answer(2, 'ok'), user(3, 'current')],
      tokensBySeq: { 9: tokens, 2: 500_000, 3: 160_000 } });
    // The assistant is retained because the current request alone is <16%.
    await h.runPreStep({ turn: 5 });
    assert.equal(h.compactCalls.length, 0, kind);
  }
});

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
