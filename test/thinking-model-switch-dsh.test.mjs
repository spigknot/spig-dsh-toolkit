/**
 * BUG-04/BUG-05 against the installed DSH agent loop (real Cordis,
 * token-meter and session machinery; only the model adapter and the
 * compaction backend are synthetic). The official `compaction-basic`
 * backend is deliberately NOT mounted: it has its own switch/pressure
 * passes, and a fake backend registered on the host plane
 * (`ctx.get('compaction')` fallback in the Thinking entry) makes every
 * observed compaction attributable to the Thinking policy alone.
 *
 * BUG-04: after `agent.model.select(B)`, the policy must price the upcoming
 * step against B (the pre-step `modelSelection`), not the logged A header.
 *
 * BUG-05: a Toolkit-level `thinkingProvider.compaction` policy forwarded by
 * the descriptor (`apply(subCtx, toolkitConfig)`) must fire with no legacy
 * settings section present.
 *
 * Windows are derived from the metered size of the synthetic session, so
 * the arms stay discriminating without depending on estimator constants.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import { apply as applyThinkingCompaction } from '../components/thinking-provider/lib/entries/compaction.js';

const packages = ['llm', 'agent', 'tools', 'system-prompt', 'session-projection', 'session-store', 'session-data-persisted', 'token-meter',
  'tool-registry-native', 'agent-loop'];
const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', ...packages.map((n) => `@deepseek-ai/dsh-${n}`)]);

async function trial({ toolkitConfig }) {
  const dsh = (name) => requireDsh(`@deepseek-ai/dsh-${name}`);
  const { Context } = requireDsh('@deepseek-ai/cordis');
  const { LlmAdapter, createUserMessage } = dsh('llm');
  const ctx = new Context();
  const fibers = [];
  const calls = [];
  const priced = [];
  const backendCalls = [];
  const windows = { A: 1000, B: 1000 };
  try {
    for (const name of packages) {
      const plugin = dsh(name);
      const fiber = ctx.plugin(plugin.default ?? plugin);
      fibers.push(fiber);
      await fiber;
    }
    class Local extends LlmAdapter {
      async listModels() { return []; }
      async resolveModel(provider, id) {
        priced.push({ provider, id, window: windows[id] });
        return {
          provider, id, name: id, inputModalities: ['text'],
          context: { contextWindow: windows[id] }, defaultMaxTokens: 128,
        };
      }
      async *stream(options) {
        calls.push(`${options.model}:${options.purpose}`);
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
    ctx.llm.registerAdapter(['fixture'], new Local());

    // Fake compaction backend on the host plane: records every region the
    // Thinking policy asks to compact; never calls a model.
    const fakeBackend = {
      async compactRegion(start, end, agent) {
        backendCalls.push({ start, end, model: agent?.model?.current?.()?.model });
        return { shadowedSeqs: [], shadowedTokenCount: 0 };
      },
    };
    const backendFiber = ctx.plugin({
      name: 'audit-fake-compaction-backend',
      inject: [],
      apply: (subCtx) => {
        const provide = subCtx.provide ?? subCtx.reflect?.provide;
        assert.equal(typeof provide, 'function', 'host context must offer service provision');
        provide.call(subCtx.reflect ?? subCtx, 'compaction', fakeBackend);
      },
    });
    fibers.push(backendFiber);
    await backendFiber;

    // Mount the Thinking compaction entry on the root context with the
    // descriptor's forwarding shape: the resolved Toolkit config is the
    // second argument. (Mounting via ctx.plugin would scope the
    // `agent/pre-step` listener to the plugin fiber; the descriptor's
    // wiring itself is covered by the unit suite.)
    applyThinkingCompaction(ctx, toolkitConfig);

    const agent = await ctx.agentLoop.create('thinking-switch-fixture', { provider: 'fixture', model: 'A' });
    async function turn(text) {
      let stop;
      const end = new Promise((resolve) => {
        stop = ctx.on('agent/status', ({ agent: owner, status }) => {
          if (owner === agent && status === 'idle') resolve();
        });
      });
      const timer = setTimeout(() => agent.cancel({ kind: 'disposed' }), 10_000);
      try {
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }));
        await end;
      } finally { clearTimeout(timer); stop(); }
    }
    const metered = () => ctx.tokenMeter.measure(agent.session).totalTokens;

    await turn('hello');
    await turn('abcd '.repeat(4000));
    const afterBig = backendCalls.length;
    const total = metered();
    assert.ok(total > 1500, `synthetic session should meter above the fixture windows, got ${total}`);

    // Arm 1 (BUG-04): switch A -> B with B window far above the surface.
    windows.B = Math.floor(total * 3);
    agent.model.select({ provider: 'fixture', model: 'B' });
    await turn('next');
    const afterSwitch = backendCalls.length;
    const chatToB = calls.some((c) => c.startsWith('B:') && !c.startsWith('B:compaction'));

    // Arm 2 (BUG-05): size B so the metered total sits between the Toolkit
    // threshold (0.5) and the schema default (0.6). Only the forwarded
    // Toolkit ratio can fire here; no legacy section exists in this loop.
    const total2 = metered();
    windows.B = Math.floor(total2 / 0.55);
    await turn('again');
    const afterToolkitThreshold = backendCalls.length;

    return { total, afterBig, afterSwitch, chatToB, afterToolkitThreshold, priced, calls, backendCalls };
  } finally {
    for (const fiber of fibers.reverse()) await fiber.dispose();
  }
}

const TOOLKIT = { compaction: { thresholdRatio: 0.5, retainRatio: 0.1 } };

if (executable) {
  test('thinking model-switch compaction (installed DSH ASAR)', () => runDshIntegrationFile(executable, import.meta.url, 120_000));
} else {
  test('BUG-04 real loop: after switching models the policy prices the selection, not the logged header',
    { skip }, async () => {
      const r = await trial({ toolkitConfig: TOOLKIT });
      assert.equal(r.chatToB, true, `the switched request must actually go to model B; counts=${JSON.stringify(r)}`);
      assert.equal(r.afterSwitch, r.afterBig,
        `no compaction may fire after switching to the large-window model; counts=${JSON.stringify(r)}`);
    });

  test('BUG-05 real loop: Toolkit compaction ratios forwarded by the descriptor fire without a legacy section',
    { skip }, async () => {
      const r = await trial({ toolkitConfig: TOOLKIT });
      assert.ok(r.afterToolkitThreshold > r.afterSwitch,
        `with the surface between the Toolkit 0.5 and default 0.6 thresholds, the Toolkit policy must compact; counts=${JSON.stringify(r)}`);
    });
}
