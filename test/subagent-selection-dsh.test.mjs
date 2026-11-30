/** Offline integration against the installed DSH packages; never boots a profile or a server. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as isolatedBridge from '../src/components/subagent-selection/bridge.js';
import { installSubagentSelection } from '../src/components/subagent-selection/runtime.js';
import { SubagentSelectionStore } from '../src/components/subagent-selection/store.js';

const runtime = process.env.DSH_INSTALL_DIR;
const needsElectron = runtime?.includes('.asar') && !process.versions.electron;
const DSH_MODULES = [
  'session', 'session-projection', 'system-prompt', 'agent', 'llm', 'tools', 'token-meter',
  'tool-executor-native', 'session-persistence-jsonl', 'fs-local', 'working-directory', 'agent-loop',
  'subagent', 'subagent-spawn-in-process', 'subagent-fork-in-process',
];
const OLD = { provider: 'old-fixture', model: 'parent-model', reasoningEffort: 'high' };
const PINNED = { provider: 'subscription-fixture', model: 'child-model', reasoningEffort: 'xhigh' };

function* textReply(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

if (needsElectron && process.env.DSH_NODE_EXECUTABLE) {
  test('offline subagent route integration under the selected Electron runtime', () => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, ['--test', fileURLToPath(import.meta.url)], {
      env, encoding: 'utf8', timeout: 45_000, windowsHide: true,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
} else {
  const requireDsh = runtime && !needsElectron ? createRequire(join(runtime, 'package.json')) : createRequire(import.meta.url);
  const dsh = name => requireDsh(`@deepseek-ai/dsh-${name}`);
  const unavailable = needsElectron ? 'DSH_NODE_EXECUTABLE is required to read the ASAR' :
    ['cordis', 'dsh-scope', 'dsh-tool-subagent', ...DSH_MODULES.map(name => `dsh-${name}`)]
      .find((name) => {
        try { requireDsh.resolve(`@deepseek-ai/${name}`); return false; }
        catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; return true; }
      });

  test('native spawn and seeded fork use the validated human route, including their first own request header',
    { skip: unavailable && `installed DSH required (${unavailable})`, timeout: 25_000 }, async (t) => {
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
          await rm(root, { recursive: true, force: true });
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
      const depth1Started = Promise.withResolvers();
      const depth1Hold = Promise.withResolvers();
      const modelInfo = new Map([[OLD.provider, OLD.model], [PINNED.provider, PINNED.model]]);
      const adapter = Object.assign(new LlmAdapter(), {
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
          if (text.includes('depth1-delegator-prompt')) {
            depth1Started.resolve(ctx.get('agents').get(options.sessionId));
            await depth1Hold.promise;
          }
          yield* textReply('An offline fixture reply.');
        },
      });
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
        const info = await ended.get(provider).promise;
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
            const info = await batchEnded.get(provider).promise;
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
        const childDepth1 = await depth1Started.promise;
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
          const gcInfo = await gcEnded.promise;
          assert.equal(gcInfo.stopReason, 'completed');
          assert.equal(requests.get(gcActivation.childId).provider, PINNED.provider);
          assert.equal(requests.get(gcActivation.childId).model, PINNED.model);
        } finally {
          stopGcEnd();
        }
        depth1Hold.resolve();
        assert.equal((await depth1End.promise).stopReason, 'completed');
      } finally {
        depth1Hold.resolve();
        stopDepth1End();
      }

      // Unavailable pinned model fails preflight without spawning a child.
      const beforeCount = requests.size;
      modelInfo.delete(PINNED.provider);
      const failedRes = await tools.execute({
        agent: parent,
        signal: AbortSignal.timeout(10_000),
        calls: [{ id: 'fail-missing', name: 'subagent', type: 'tool-call',
          arguments: JSON.stringify({ prompt: 'should-not-run', description: 'Fail check', name: 'never-born' }) }],
      });
      assert.equal(failedRes.results[0].result?.isError, true);
      assert.equal(requests.size, beforeCount);
      modelInfo.set(PINNED.provider, PINNED.model);

      // Clearing back to inherit returns delegations to the parent route.
      await store.set(parentId, null);
      const inheritedRun = await runPair(parent, [['spawn', 'subagent'], ['fork', 'subagent_fork']], 'inherit-again');
      for (const provider of ['spawn', 'fork']) {
        const { request: req } = inheritedRun.get(provider);
        assert.equal(req.provider, OLD.provider);
        assert.equal(req.model, OLD.model);
        assert.equal(req.reasoningEffort, OLD.reasoningEffort);
      }
    });
}
