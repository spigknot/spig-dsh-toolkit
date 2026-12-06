import { AsyncLocalStorage } from 'node:async_hooks';
import { symbols } from '@deepseek-ai/cordis';
import { TrashError } from '../../core/trash-registry.js';

const runtimes = new WeakMap();
export const migrationContext = new AsyncLocalStorage();

function getRaw(value) {
  if (value && typeof value === 'object') {
    const original = Reflect.get(value, symbols.original);
    if (original !== null && typeof original === 'object') return original;
  }
  return value;
}

export function migrationInProgressError() {
  return new TrashError('archive/migration-in-progress', 'This session is currently moving to another workspace; please try again shortly.');
}

/**
 * Observe host agent handles created/resumed while Archive Manager is mounted,
 * so an idle resident session can be cleanly disposed before cross-workspace
 * migration and resumed afterwards. Restores all patches on dispose.
 */
export function installSessionLifecycle(owner) {
  const agentsObj = typeof owner?.get === 'function' ? owner.get('agents') : owner?.agents;
  const rawAgents = getRaw(agentsObj);
  if (!rawAgents || typeof rawAgents !== 'object') return () => {};
  if (runtimes.has(rawAgents)) return () => {};

  const runtime = { handles: new Map(), moving: new Set() };
  runtimes.set(rawAgents, runtime);
  const restore = [];

  for (const method of ['create', 'resume']) {
    const originalMethod = rawAgents[method];
    if (typeof originalMethod !== 'function') continue;
    const wrapped = async function (options, ...args) {
      const id = options?.sessionId ?? options?.resumeSessionId;
      if (id && runtime.moving.has(id) && migrationContext.getStore() !== runtime) {
        throw migrationInProgressError();
      }
      const handle = await Reflect.apply(originalMethod, this, [options, ...args]);
      const agent = getRaw(handle?.agent);
      if (agent?.id && typeof handle?.dispose === 'function') {
        const guards = [];
        runtime.handles.set(agent.id, { handle, agent, guards });
        for (const actionName of ['send', 'followup', 'runMaintenance', 'steer', 'inject']) {
          const action = agent[actionName];
          if (typeof action !== 'function') continue;
          const guarded = function (...params) {
            if (
              (runtime.moving.has(agent.id) && migrationContext.getStore() !== runtime)
              || getRaw(rawAgents.get?.(agent.id)) !== agent
            ) {
              throw migrationInProgressError();
            }
            return Reflect.apply(action, this, params);
          };
          agent[actionName] = guarded;
          guards.push(() => {
            if (agent[actionName] === guarded) agent[actionName] = action;
          });
        }
      }
      return handle;
    };
    rawAgents[method] = wrapped;
    restore.push(() => {
      if (rawAgents[method] === wrapped) rawAgents[method] = originalMethod;
    });
  }

  const offDisposed = owner?.on?.('agent/disposed', (payload) => {
    const agent = getRaw(payload?.agent);
    if (!agent?.id) return;
    const entry = runtime.handles.get(agent.id);
    if (entry && getRaw(entry.agent) === agent) runtime.handles.delete(agent.id);
  });

  return () => {
    if (typeof offDisposed === 'function') try { offDisposed(); } catch {}
    for (const entry of runtime.handles.values()) {
      for (const undo of entry.guards) undo();
    }
    runtime.handles.clear();
    for (const undo of restore.reverse()) undo();
    runtimes.delete(rawAgents);
  };
}

export function lifecycleFor(ctx, sessionId) {
  const agentsObj = typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents;
  const rawAgents = getRaw(agentsObj);
  if (!rawAgents || typeof rawAgents !== 'object') return null;
  const runtime = runtimes.get(rawAgents);
  if (!runtime) return null;
  const entry = runtime.handles.get(sessionId);
  if (!entry) return null;
  const currentAgent = rawAgents.get ? rawAgents.get(sessionId) : undefined;
  if (!currentAgent || getRaw(currentAgent) !== getRaw(entry.agent)) return null;
  return { ...entry, runtime, agents: rawAgents };
}

export async function withReleasedSession(ctx, sessionId, operation, options = {}) {
  const owned = lifecycleFor(ctx, sessionId);
  if (!owned) return operation();

  const controller = ctx.sessionController ?? (typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined);
  if (typeof controller?.resolveAgent !== 'function') return operation();

  const { handle, agent, runtime } = owned;
  const executing = agent.busy === true
    || agent.status === 'running'
    || agent.session?.running === true
    || agent.session?.status === 'running'
    || agent.session?.status === 'ongoing';
  if (executing) {
    throw new TrashError('archive/session-busy', 'This session is currently running; wait until it finishes before moving.');
  }
  const header = agent.session?.header;
  if (header?.origin === 'subagent' || (Number(header?.delegationDepth) || 0) > 0) {
    throw new TrashError('archive/unsupported-session', 'Subagent sessions cannot be moved across workspaces.');
  }
  if (header?.origin === 'side') {
    throw new TrashError('archive/unsupported-session', 'Side sessions cannot be moved across workspaces.');
  }

  runtime.moving.add(sessionId);
  let failure;
  let result;
  try {
    await handle.dispose();
    result = await operation();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    runtime.handles.delete(sessionId);
    try {
      const restored = await migrationContext.run(runtime, () => controller.resolveAgent(sessionId));
      if (restored?.error) throw restored.error;
      runtime.moving.delete(sessionId);
      if (!failure && options?.targetPath && restored?.agent) {
        const wd = ctx.workingDirectory ?? (typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined);
        if (typeof wd?.set === 'function') {
          await migrationContext.run(runtime, () => wd.set(restored.agent, options.targetPath));
        }
      }
    } catch (error) {
      if (!failure) {
        ctx.logger?.warn?.(`archive-manager: session "${sessionId}" moved, but re-attaching agent failed: ${String(error)}`);
      }
    } finally {
      runtime.moving.delete(sessionId);
    }
  }
  if (failure) throw failure;
  return result;
}
