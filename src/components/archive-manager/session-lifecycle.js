import { AsyncLocalStorage } from 'node:async_hooks';
import {
  acquireAgentHandleCapture,
  capturedHandleForSession,
  disposeCapturedHandleOnce,
  resolveRealAgentsService,
  unwrapCordisOriginal,
  withSessionOperation,
} from '../../core/agent-handle-capture.js';
import { TrashError } from '../../core/trash-registry.js';

const runtimes = new WeakMap();
export const migrationContext = new AsyncLocalStorage();

export function migrationInProgressError() {
  return new TrashError('archive/migration-in-progress', 'This session is currently moving to another workspace; please try again shortly.');
}

/**
 * Observe host agent handles created/resumed while Archive Manager is mounted,
 * so an idle resident session can be cleanly disposed before cross-workspace
 * migration and resumed afterwards.
 *
 * Capture itself is centralized in `core/agent-handle-capture.js`: one
 * interception per real `agents` service, shared with the Mobile session
 * deletion lifecycle regardless of mount order. This module only adds the
 * Archive-specific guard actions (refusing agent actions while a session
 * is moving) on top of the shared captured public handles, and releases
 * exactly its own consumer when unmounted.
 */
export function installSessionLifecycle(owner) {
  const rawAgents = resolveRealAgentsService(owner);
  if (!rawAgents || typeof rawAgents !== 'object') return () => {};

  let wrapper = runtimes.get(rawAgents);
  if (!wrapper) {
    wrapper = { moving: new Set(), entries: new Map(), consumers: new Set() };
    runtimes.set(rawAgents, wrapper);
  }
  const consumer = {};
  wrapper.consumers.add(consumer);

  const capture = acquireAgentHandleCapture(rawAgents, {
    shouldBlockCreate: (sessionId) => (sessionId && wrapper.moving.has(sessionId)
      && migrationContext.getStore() !== wrapper
      ? migrationInProgressError()
      : undefined),
  });

  capture.onCapture((entry) => {
    const { agent, sessionId } = entry;
    const guards = [];
    for (const actionName of ['send', 'followup', 'runMaintenance', 'steer', 'inject']) {
      const action = agent[actionName];
      if (typeof action !== 'function') continue;
      const guarded = function (...params) {
        const current = typeof rawAgents.get === 'function' ? rawAgents.get(sessionId) : agent;
        if (
          (wrapper.moving.has(sessionId) && migrationContext.getStore() !== wrapper)
          || unwrapCordisOriginal(current) !== agent
        ) {
          throw migrationInProgressError();
        }
        return Reflect.apply(action, this, params);
      };
      try {
        agent[actionName] = guarded;
      } catch {
        continue;
      }
      guards.push(() => {
        if (agent[actionName] === guarded) agent[actionName] = action;
      });
    }
    wrapper.entries.set(sessionId, { handle: entry.handle, agent, guards, runtime: wrapper, captureEntry: entry });
    return () => {
      for (const undo of guards) undo();
      const current = wrapper.entries.get(sessionId);
      if (current?.handle === entry.handle) wrapper.entries.delete(sessionId);
    };
  });

  let offDisposed;
  if (typeof owner?.on === 'function') {
    try {
      offDisposed = owner.on('agent/disposed', (payload) => {
        const agent = unwrapCordisOriginal(payload?.agent);
        if (!agent?.id) return;
        capture.forgetAgent(agent);
      });
    } catch {
      offDisposed = undefined;
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (typeof offDisposed === 'function') try { offDisposed(); } catch {}
    // Releasing this consumer runs its guard cleanups; the shared capture
    // itself is restored only when the last consumer (e.g. Mobile) exits.
    capture.release();
    wrapper.consumers.delete(consumer);
    if (wrapper.consumers.size === 0) runtimes.delete(rawAgents);
  };
}

export function lifecycleFor(ctx, sessionId) {
  const rawAgents = resolveRealAgentsService(ctx);
  if (!rawAgents || typeof rawAgents !== 'object') return null;
  const wrapper = runtimes.get(rawAgents);
  if (!wrapper) return null;
  const entry = capturedHandleForSession(rawAgents, sessionId);
  if (!entry) return null;
  const mirror = wrapper.entries.get(sessionId);
  if (mirror && mirror.handle === entry.handle && mirror.agent === entry.agent) {
    return { ...mirror, runtime: wrapper, agents: rawAgents };
  }
  return { handle: entry.handle, agent: entry.agent, guards: [], runtime: wrapper, agents: rawAgents, captureEntry: entry };
}

export async function withReleasedSession(ctx, sessionId, operation, options = {}) {
  return withSessionOperation(sessionId, () => withReleasedSessionLocked(ctx, sessionId, operation, options));
}

async function withReleasedSessionLocked(ctx, sessionId, operation, options = {}) {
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

  // §5.1.3: retain the capture for the whole physical operation, even if
  // the last consumer unmounts after disposal but before re-attach. The
  // hold keeps the interception installed (with the same moving guard) and
  // the op token keeps the wrapper alive until the operation settles.
  // Acquired only AFTER the busy/origin refusals above, so a refused
  // operation never takes (and releases) a retention hold.
  const rawAgents = owned.agents;
  const opToken = {};
  runtime.consumers.add(opToken);
  const hold = acquireAgentHandleCapture(rawAgents, {
    shouldBlockCreate: (id) => (id && runtime.moving.has(id)
      && migrationContext.getStore() !== runtime
      ? migrationInProgressError()
      : undefined),
  });
  runtime.moving.add(sessionId);
  let failure;
  let result;
  try {
    try {
      await disposeCapturedHandleOnce(owned.captureEntry ?? owned);
      result = await operation();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      // The physical operation settled (moved or rolled back by its own
      // logic); now re-attach the live agent. §5.1.5: when the operation
      // succeeded but re-attach fails, the move already happened and must
      // NOT be retried — signal recovery instead of fictitious success.
      let reattachError;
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
        ctx.logger?.warn?.('archive-manager: live session re-attachment failed');
        if (!failure) reattachError = true;
      } finally {
        runtime.moving.delete(sessionId);
      }
      if (reattachError) {
        const recovery = new TrashError(
          'archive/recovery-needed',
          'The session was moved, but the live agent could not be re-attached; reopen the session manually instead of retrying the move.',
        );
        recovery.moved = true;
        recovery.sessionId = sessionId;
        if (options?.targetPath) recovery.targetPath = options.targetPath;
        throw recovery;
      }
    }
  } finally {
    hold.release();
    runtime.consumers.delete(opToken);
    if (runtime.consumers.size === 0 && runtimes.get(rawAgents) === runtime) runtimes.delete(rawAgents);
  }
  if (failure) throw failure;
  return result;
}
