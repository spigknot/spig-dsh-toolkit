/** Offline integration against the installed DSH packages; never boots a profile or a server. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';
import * as isolatedBridge from 'spig-dsh-toolkit/subagent-routing';
import { installSubagentSelection } from '../src/components/subagent-selection/runtime.js';
import { SubagentSelectionStore } from '../src/components/subagent-selection/store.js';

const DSH_MODULES = [
  'session-store', 'session-data-persisted', 'session-projection', 'system-prompt', 'agent', 'llm', 'tools', 'token-meter',
  'tool-registry-native', 'session-persistence-jsonl', 'fs-local', 'working-directory', 'agent-loop', 'llm-retry',
  'subagent', 'subagent-spawn-in-process', 'subagent-fork-in-process',
];
const { executable, requireDsh, skip } = dshIntegrationRuntime([
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-tool-subagent',
  ...DSH_MODULES.map(name => `@deepseek-ai/dsh-${name}`),
]);
const OLD = { provider: 'old-fixture', model: 'parent-model', reasoningEffort: 'high' };
const PINNED = { provider: 'subscription-fixture', model: 'child-model', reasoningEffort: 'xhigh' };
const FALLBACK = { provider: 'fallback-fixture', model: 'backup-model' };

async function withinStage(promise, stage) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Offline integration stalled at ' + stage)), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

function* textReply(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

if (executable) {
  test('offline subagent route integration under the selected Electron runtime', () => {
    runDshIntegrationFile(executable, import.meta.url, 45_000);
  });
} else {
  const dsh = name => requireDsh(`@deepseek-ai/dsh-${name}`);

  test('native subagent routing preserves fallback headers, tool execution and bounded same-route retries',
    { skip, timeout: 25_000 }, async (t) => {
      const { Context } = requireDsh('@deepseek-ai/cordis');
      const { createScope, bindScopeParent } = dsh('scope');
      const { LlmAdapter, createUserMessage } = dsh('llm');
      const root = await mkdtemp(join(tmpdir(), 'dsh-subagent-offline-'));
      const ctx = new Context();
      const fibers = [];
      let parentHandle;
      let scope;
      t.after(async () => {
        try {
          if (parentHandle) await ctx.get('subagents').drainDescendants([parentHandle.agent]);
          await parentHandle?.dispose();
          await scope?.dispose();
          for (const fiber of fibers.reverse()) await fiber.dispose();
        } finally {
          await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
        }
      });
      async function mount(plugin, config) {
        const fiber = ctx.plugin(plugin.default ?? plugin, config);
        fibers.push(fiber);
        await fiber.await();
      }
      const configs = {
        'session-persistence-jsonl': { root: join(root, 'sessions'), compression: 'none' },
        'fs-local': { cwd: root },
        'working-directory': { defaultDirectory: root },
      };
      for (const name of DSH_MODULES) await mount(dsh(name), configs[name]);

      const requests = new Map();
      const failedStreamCalls = [];
      let cancelStarted, releaseCancel;
      const depth1Started = Promise.withResolvers();
      const depth1Hold = Promise.withResolvers();
      const modelInfo = new Map([[OLD.provider, OLD.model], [PINNED.provider, PINNED.model]]);
      const adapter = Object.assign(new LlmAdapter(), {
        providerRetryPolicy() {
          return { mode: 'normal', maxRetries: 1, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 };
        },
        async listModels(provider) {
          const id = modelInfo.get(provider);
          return id === undefined ? [] : [{ provider, id, name: id }];
        },
        async resolveModel(provider, id) {
          const reasoning = provider === OLD.provider ? OLD.reasoningEffort : PINNED.reasoningEffort;
          return {
            provider, id, name: id,
            reasoning: {
              defaultEffort: provider === OLD.provider ? OLD.reasoningEffort : 'adapter-default',
              efforts: [{ id: reasoning, name: reasoning }, { id: 'adapter-default', name: 'adapter-default' }],
            },
          };
        },
        async *stream(options) {
          const text = options.messages.flatMap(message => message.content).map(block => block.text ?? '').join('\n');
          if (!requests.has(options.sessionId)) {
            requests.set(options.sessionId, {
              provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort, text,
            });
          }
          if (options.provider === PINNED.provider && options.messages.some(m => m.content.some(block => ['late-429-prompt', 'cancel-stream-prompt'].some(marker => block.text?.includes(marker))))) {
            failedStreamCalls.push(options.sessionId);
            if (text.includes('cancel-stream-prompt')) {
              cancelStarted.resolve(ctx.get('agents').get(options.sessionId));
              await releaseCancel.promise;
            }
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'Offline quota fixture.' } } };
            return;
          }
          if (text.includes('depth1-delegator-prompt')) {
            depth1Started.resolve(ctx.get('agents').get(options.sessionId));
            await depth1Hold.promise;
          }
          yield* textReply('An offline fixture reply.');
        },
      });
      const backupCalls = [];
      let rejectBackupPreparation = false;
      let toolRuns = 0;
      const toolName = 'fixture_offline_probe';
      ctx.get('tools').register(dsh('tools').defineTool({ name: toolName, description: 'Count an offline fixture call.', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: () => { toolRuns++; return 'fixture-tool-result'; },
      }));
      const backup = Object.assign(new LlmAdapter(), {
        async listModels() { return [{ provider: FALLBACK.provider, id: FALLBACK.model, name: 'Fixture backup' }]; },
        async prepareCall(...args) {
          if (rejectBackupPreparation) throw new Error('Synthetic offline preparation failure');
          return LlmAdapter.prototype.prepareCall.apply(this, args);
        },
        async resolveModel(provider, id) {
          return { provider, id, name: 'Fixture backup', defaultMaxTokens: 1600, context: { contextWindow: 24000 },
            reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }] } };
        },
        async *stream(options) {
          backupCalls.push(options);
          if (!options.messages.some(m => m.role === 'tool' && m.toolCallId === 'fallback-probe')) {
            yield { type: 'block-start', index: 0, blockType: 'tool-call' };
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'fallback-probe', name: toolName, arguments: '{}' } };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
          yield* textReply('Offline fallback completed.');
        },
      });
      const unregisterBackup = ctx.get('llm').registerAdapter([FALLBACK.provider], backup);
      t.after(() => unregisterBackup());
      const unregisterAdapter = ctx.get('llm').registerAdapter([...modelInfo.keys()], adapter);
      t.after(() => unregisterAdapter());
      const store = new SubagentSelectionStore(join(root, 'subagent-selection.json'));
      await mount({ apply: (host) => { installSubagentSelection(host, { store }); } });
      const native = ctx.get('subagents');
      const presetKey = {};
      scope = createScope(ctx, presetKey);
      const realm = scope.ctx.isolate('subagents');
      await realm.plugin(isolatedBridge).await();
      const official = dsh('tool-subagent');
      await realm.plugin(official, { provider: 'spawn', toolName: 'subagent', modelSelection: false, modelDiscovery: false, maxDepth: 2 }).await();
      await realm.plugin(official, { provider: 'fork', toolName: 'subagent_fork', modelSelection: false, modelDiscovery: false, maxDepth: 2 }).await();
      assert.equal(ctx.get('subagents').getProvider('fork'), native.getProvider('fork'));
      assert.notEqual(realm.get('subagents'), native);

      const parentId = 'fixture-parent';
      parentHandle = await ctx.get('agents').create({ sessionId: parentId, agentOptions: OLD, meta: { cwd: root },
        setup: (_ctx, agent) => { bindScopeParent(agent, presetKey); },
      });
      const parent = parentHandle.agent;
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'parent-history-sentinel' }] }));
      await parent.whenIdle();
      assert.equal(parent.session.requestHeader()?.config.provider, OLD.provider);
      assert.equal(parent.session.requestHeader()?.config.reasoningEffort, OLD.reasoningEffort);
      await store.set(parentId, PINNED);

      const started = new Map();
      const ended = new Map(['spawn', 'fork'].map(provider => [provider, Promise.withResolvers()]));
      const stopStart = ctx.on('subagent/start', ({ id, provider, parentSessionId }) => {
        if (parentSessionId === parentId) started.set(provider, ctx.get('agents').get(id));
      });
      const stopEnd = ctx.on('subagent/end', (info) => {
        if (info.parentSessionId === parentId) ended.get(info.provider)?.resolve(info);
      });
      t.after(() => { stopStart(); stopEnd(); });
      const tools = ctx.get('tools');
      const work = await tools.execute({
        agent: parent,
        signal: AbortSignal.timeout(10_000),
        calls: ['subagent', 'subagent_fork'].map((name, index) => ({
          id: `fixture-tool-${index}`, name, type: 'tool-call',
          arguments: JSON.stringify({ prompt: 'child-work-sentinel', description: 'Offline test', name: `child-${index}` }),
        })),
      });
      assert.deepEqual(work.results.map(item => item.result?.isError ?? false), [false, false]);
      for (const [provider, expectedSeeded] of [['spawn', false], ['fork', true]]) {
        const info = await withinStage(ended.get(provider).promise, provider + ' initial end');
        assert.equal(info.stopReason, 'completed');
        const child = started.get(provider);
        assert.equal(child?.id, info.id);
        assert.equal(child.session.inheritedEventCount > 0, expectedSeeded);
        const firstOwnRequest = child.session.snapshotEvents(child.session.inheritedEventCount)
          .find(event => event.type === 'request/header').data.header;
        const { provider: actualProvider, model, reasoningEffort } = firstOwnRequest.config;
        assert.deepEqual({ provider: actualProvider, model, reasoningEffort }, PINNED);
        const { text, ...route } = requests.get(info.id);
        assert.deepEqual(route, PINNED);
        assert.match(text, /child-work-sentinel/);
        if (expectedSeeded) assert.match(text, /parent-history-sentinel/);
        else assert.doesNotMatch(text, /parent-history-sentinel/);
      }
      assert.equal(parent.session.requestHeader()?.config.provider, OLD.provider);

      // Omitting reasoningEffort uses the child adapter default, not the parent's 'high' on fork.
      const runPair = async (caller, names, marker) => {
        const batchStarted = new Map();
        const batchEnded = new Map(names.map(([provider]) => [provider, Promise.withResolvers()]));
        const onStart = ctx.on('subagent/start', ({ id, provider, parentSessionId }) => {
          if (parentSessionId === caller.id) batchStarted.set(provider, ctx.get('agents').get(id));
        });
        const onEnd = ctx.on('subagent/end', (info) => {
          if (info.parentSessionId === caller.id) batchEnded.get(info.provider)?.resolve(info);
        });
        try {
          const res = await tools.execute({
            agent: caller,
            signal: AbortSignal.timeout(10_000),
            calls: names.map(([provider, toolName], idx) => ({
              id: `${marker}-${provider}-${idx}`, name: toolName, type: 'tool-call',
              arguments: JSON.stringify({ prompt: `${marker}-prompt`, description: 'Offline check', name: `${marker}-${idx}` }),
            })),
          });
          assert.deepEqual(res.results.map(item => item.result?.isError ?? false), names.map(() => false));
          const out = new Map();
          for (const [provider] of names) {
            const info = await withinStage(batchEnded.get(provider).promise, marker + ' ' + provider + ' end');
            assert.equal(info.stopReason, 'completed');
            out.set(provider, { info, child: batchStarted.get(provider), request: requests.get(info.id) });
          }
          return out;
        } finally {
          onStart(); onEnd();
        }
      };

      await store.set(parentId, { provider: PINNED.provider, model: PINNED.model });
      const defaultEffortRun = await runPair(parent, [['fork', 'subagent_fork']], 'default-effort');
      assert.deepEqual(defaultEffortRun.get('fork').request, {
        provider: PINNED.provider, model: PINNED.model, reasoningEffort: 'adapter-default',
        text: defaultEffortRun.get('fork').request.text,
      });

      // Session isolation + grandchild inheritance from root.
      const otherHandle = await ctx.get('agents').create({ sessionId: 'other-parent', agentOptions: OLD, meta: { cwd: root },
        setup: (_ctx, agent) => { bindScopeParent(agent, presetKey); },
      });
      t.after(() => otherHandle.dispose());
      const otherSpawn = await runPair(otherHandle.agent, [['spawn', 'subagent']], 'isolated');
      assert.equal(otherSpawn.get('spawn').request.provider, OLD.provider);
      assert.equal(otherSpawn.get('spawn').request.model, OLD.model);

      const depth1End = Promise.withResolvers();
      const stopDepth1End = ctx.on('subagent/end', (info) => {
        if (info.parentSessionId === parentId) depth1End.resolve(info);
      });
      try {
        const launch = await tools.execute({
          agent: parent, signal: AbortSignal.timeout(10_000),
          calls: [{ id: 'depth1-call', name: 'subagent', type: 'tool-call',
            arguments: JSON.stringify({ prompt: 'depth1-delegator-prompt', description: 'Live child', name: 'depth1-live' }) }],
        });
        assert.equal(launch.results[0].result?.isError ?? false, false);
        const childDepth1 = await withinStage(depth1Started.promise, 'depth1 stream');
        assert.equal(native.rootOf(childDepth1), parent);
        const gcEnded = Promise.withResolvers();
        const stopGcEnd = ctx.on('subagent/end', (info) => {
          if (info.parentSessionId === childDepth1.id) gcEnded.resolve(info);
        });
        try {
          const gcActivation = await realm.get('subagents').startActivation({
            provider: 'spawn', parent: childDepth1, label: 'Grandchild', name: 'grandchild',
            prompt: [{ type: 'text', text: 'grandchild-prompt' }], delivery: 'parent', maxDepth: 2,
            signal: AbortSignal.timeout(10_000),
          });
          const gcInfo = await withinStage(gcEnded.promise, 'grandchild end');
          assert.equal(gcInfo.stopReason, 'completed');
          assert.equal(requests.get(gcActivation.childId).provider, PINNED.provider);
          assert.equal(requests.get(gcActivation.childId).model, PINNED.model);
        } finally {
          stopGcEnd();
        }
        depth1Hold.resolve();
        assert.equal((await withinStage(depth1End.promise, 'depth1 end')).stopReason, 'completed');
      } finally {
        depth1Hold.resolve();
        stopDepth1End();
      }

      // Without an alternate, catalogue failure returns to the parent's native route.
      modelInfo.delete(PINNED.provider);
      const inherited = (await runPair(parent, [['spawn', 'subagent']], 'no-backup')).get('spawn');
      assert.equal(inherited.request.provider, OLD.provider);
      assert.equal(inherited.request.reasoningEffort, OLD.reasoningEffort);
      // The fallback is a separate registration with incompatible defaults, not an alias.
      await store.setFallback(parentId, FALLBACK);
      const checked = await runPair(parent, [['fork', 'subagent_fork']], 'preflight-fallback');
      const { child: fallbackChild } = checked.get('fork');
      const calls = backupCalls.filter(call => call.sessionId === fallbackChild.id);
      assert.equal(calls.length, 2, 'one tool call and one follow-up in the same child');
      assert.equal(toolRuns, 1);
      for (const call of calls) {
        assert.deepEqual([call.provider, call.model, call.reasoningEffort, call.maxTokens], [FALLBACK.provider, FALLBACK.model, 'low', 1600]);
        assert.ok(call.tools.some(tool => tool.name === toolName));
      }
      assert.match(JSON.stringify(calls[0].messages), /parent-history-sentinel/);
      const header = fallbackChild.session.requestHeader();
      assert.deepEqual(header.config, { ...FALLBACK, reasoningEffort: 'low', maxTokens: 1600 });
      assert.deepEqual(header.adapterDefaults, { reasoningEffort: true, maxTokens: true });
      assert.equal(fallbackChild.session.requestContext().contextWindow, 24000);
      const own = fallbackChild.session.snapshotEvents(fallbackChild.session.inheritedEventCount);
      const sources = own.filter(e => e.type === 'assistant/message').map(e => e.data.message.source);
      assert.deepEqual(sources.map(({ provider, model }) => ({ provider, model })), [FALLBACK, FALLBACK]);
      // Even an advertised secondary can fail during the adapter's preparation.
      // With both candidates unavailable the native fork keeps its seeded session route.
      rejectBackupPreparation = true;
      const exhausted = (await runPair(parent, [['fork', 'subagent_fork']], 'chain-exhausted')).get('fork');
      assert.deepEqual(exhausted.child.session.requestHeader().config, OLD);
      assert.equal(backupCalls.some(call => call.sessionId === exhausted.child.id), false);
      rejectBackupPreparation = false;
      modelInfo.set(PINNED.provider, PINNED.model);

      const terminal = async (marker, onStarted) => {
        const done = Promise.withResolvers();
        const starts = [];
        const stop1 = ctx.on('subagent/start', info => { if (info.parentSessionId === parentId) starts.push(ctx.get('agents').get(info.id)); });
        const stop2 = ctx.on('subagent/end', info => { if (info.parentSessionId === parentId) done.resolve(info); });
        try {
          await realm.get('subagents').startActivation({ provider: 'spawn', parent, label: marker, name: marker,
            prompt: [{ type: 'text', text: `${marker}-prompt` }], delivery: 'parent', maxDepth: 2, signal: AbortSignal.timeout(8000) });
          if (onStarted) await onStarted();
          const info = await withinStage(done.promise, marker + ' end');
          assert.deepEqual(starts.map(child => child.id), [info.id], 'no alternate child activation');
          return { info, child: starts[0] };
        } finally { stop1(); stop2(); }
      };
      const late = await terminal('late-429');
      assert.deepEqual(failedStreamCalls, [late.child.id, late.child.id], 'one bounded native retry on the same route');
      // rc.5 fixes the route when preparing a step. A quota error from the actual
      // stream cannot silently switch providers under an already-persisted header.
      const ownEvents = child => child.session.snapshotEvents(child.session.inheritedEventCount);
      const lateEnd = ownEvents(late.child).find(e => e.type === 'turn/end').data.reason;
      assert.deepEqual([lateEnd.kind, lateEnd.error.code, lateEnd.error.status], ['error', 'RATE_LIMIT', 429]);
      assert.equal(ownEvents(late.child).some(e => e.type === 'assistant/message'), false);
      assert.equal(backupCalls.some(c => c.sessionId === late.child.id), false);

      cancelStarted = Promise.withResolvers();
      releaseCancel = Promise.withResolvers();
      const cancelled = await terminal('cancel-stream', async () => {
        try { (await withinStage(cancelStarted.promise, 'cancel stream')).cancel({ kind: 'user' }); }
        finally { releaseCancel.resolve(); }
      });
      assert.equal(ownEvents(cancelled.child).find(e => e.type === 'turn/end').data.reason.kind, 'aborted');
      assert.deepEqual(failedStreamCalls, [late.child.id, late.child.id, cancelled.child.id], 'cancel cannot schedule a retry');
      assert.equal(backupCalls.some(c => c.sessionId === cancelled.child.id), false);
      assert.equal(toolRuns, 1, 'neither 429 nor a late completion after cancel can replay the tool');

      // Disabling the policy (not clearing its persisted choice) keeps existing
      // native consumers alive and immediately returns the parent route.
      await fibers.at(-1).dispose();
      assert.equal(store.get(parentId).model, PINNED.model);
      const inheritedRun = await runPair(parent, [['spawn', 'subagent'], ['fork', 'subagent_fork']], 'inherit-again');
      for (const provider of ['spawn', 'fork']) {
        const { request: req } = inheritedRun.get(provider);
        assert.equal(req.provider, OLD.provider);
        assert.equal(req.model, OLD.model);
        assert.equal(req.reasoningEffort, OLD.reasoningEffort);
      }
    });
}
