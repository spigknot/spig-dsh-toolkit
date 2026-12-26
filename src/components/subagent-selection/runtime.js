import { declaresReasoningEffort, linkedController, awaitWithAbort, RESOLVE_TIMEOUT_MS } from '../route-attempt.js';
import { randomUUID } from "node:crypto";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { AddressedPendingStore, applyPendingOnCreated } from './addressed.js';
import { createModelSwitch } from './switch.js';
import { SubagentSelectionStore } from "./store.js";
import { registerSubagentSelectionRpc } from "./rpc.js";

const LOCAL_BACKENDS = new Set(["spawn", "fork"]);

function sameRoute(a, b) {
  return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

function buildCandidates(store, rootId) {
  const sessionPrimary = store.get(rootId);
  const sessionFallback = sessionPrimary ? (store.getFallback?.(rootId) ?? null) : null;
  const globalPrimary = store.getGlobal?.() ?? null;
  const globalFallback = globalPrimary ? (store.getGlobalFallback?.() ?? null) : null;
  const candidates = [];
  for (const candidate of [sessionPrimary, sessionFallback, globalPrimary, globalFallback]) {
    if (candidate && !candidates.some((existing) => sameRoute(existing, candidate))) candidates.push(candidate);
  }
  return candidates;
}

export class SubagentSelectionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = `spig-subagent/${code}`;
  }
}

/**
 * Race a provider call against cancellation (BUG-09). Some adapters ignore
 * the AbortSignal they receive and never settle: without this guard the
 * caller hangs past abort and, in the switch path, poisons its queue behind
 * the stuck task. The underlying call may still finish read-only in the
 * background, but its result is discarded here and `signal.throwIfAborted()`
 * callers make sure a late settlement can never admit a write.
 */
async function awaitWithSignal(factory, signal) {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([cancelled.promise, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return factory();
    })]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function advertisedModels(llm, provider, signal) {
  // listModels has no AbortSignal parameter. Stop waiting promptly on cancel;
  // the read-only discovery may finish, but it must never admit a late child.
  return awaitWithSignal(() => llm.listModels(provider), signal);
}

async function validateRoute(llm, selection, signal, prepare = false) {
  signal.throwIfAborted();
  try {
    const models = await advertisedModels(llm, selection.provider, signal);
    signal.throwIfAborted();
    if (!models.some((model) => model.id === selection.model)) {
      throw new SubagentSelectionError("model-unavailable", "The selected subagent model is no longer advertised. Choose another model or inherit from the chat.");
    }
    // Admission probes the native preparation path without opening a stream. The
    // child still owns its own prepared call, frozen header, tools and attribution.
    let effective = selection;
    if (prepare) {
      await awaitWithSignal(() => llm.prepareCall(selection, signal, (controls, info) => {
        if (controls.reasoningEffort === undefined || declaresReasoningEffort(info, controls.reasoningEffort)) return controls;
        const { reasoningEffort: _obsolete, ...remaining } = controls;
        effective = { provider: selection.provider, model: selection.model };
        return remaining;
      }), signal);
    } else await awaitWithSignal(() => llm.resolveCallConfig(selection, signal), signal);
    signal.throwIfAborted();
    return effective;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SubagentSelectionError) throw error;
    // Adapter errors can contain data about the current connection. Do not expose them.
    throw new SubagentSelectionError("route-invalid", "The subagent route or reasoning effort cannot be used. Review the selection or inherit from the chat.");
  }
}

/** Publish the Host-owned dependencies consumed by the isolated preset façade. */
export function installSubagentSelection(ctx, { store = new SubagentSelectionStore(
  dshHomePath("plugins", "spig-dsh-toolkit", "subagent-model-selection.json"),
), addressedPath, admissionTimeoutMs = RESOLVE_TIMEOUT_MS } = {}) {
  // Capture the actual shared receiver in this unisolated Host Context.
  const native = ctx.get("subagents");
  const llm = ctx.get("llm");
  if (!native || !llm) throw new Error("Subagent selection requires the native subagents and LLM services.");
  const addressed = new AddressedPendingStore(addressedPath ?? dshHomePath('plugins', 'spig-dsh-toolkit', 'subagent-addressed-selection.json'));
  const pending = new Map();
  const lifetime = new AbortController();

  ctx.on("agent/created", ({ agent, source, signal }) => {
    if (source === 'resume') return applyPendingOnCreated({ pending: addressed }, { agent, source, signal }).then(() => undefined);
    const record = pending.get(agent.id);
    if (!record || source !== "startup" || agent.session.header.origin !== "subagent"
      || agent.session.header.parentSession !== record.parentId) return;
    lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    // The fork's inherited request headers beat AgentOptions; record the same
    // prevalidated explicit choice after the seed, before the first child step.
    agent.model.select(record.selection);
  });

  const bridge = Object.freeze({
    spigSubagentRouting: true,
    getProvider: (name) => native.getProvider(name),
    resolveMaxDepth: (value) => native.resolveMaxDepth(value),
    get maxActiveSubagents() { return native.maxActiveSubagents; },
    async startActivation(spec) {
      lifetime.signal.throwIfAborted();
      if (!LOCAL_BACKENDS.has(spec.provider)) return native.startActivation(spec);
      const provider = native.getProvider(spec.provider);
      if (provider?.continuable !== true) return native.startActivation(spec);
      // §7.3: runtimes without native rootOf() cannot be routed. Forward the
      // original spec to the native service untouched, before any model
      // validation (inference-adjacent) work, instead of breaking delegation.
      if (typeof native.rootOf !== "function") return native.startActivation(spec);
      let root;
      try { root = native.rootOf(spec.parent); }
      catch { return native.startActivation(spec); }
      if (!root) return native.startActivation(spec);
      const candidates = buildCandidates(store, root.id);
      if (candidates.length === 0) return native.startActivation(spec);
      if (["provider", "model", "reasoningEffort"].some((field) => spec.agentOptions?.[field] !== undefined)) {
        throw new SubagentSelectionError("route-conflict", "This session has a user-selected subagent model. Omit model and provider overrides from the delegation.");
      }
      const signal = AbortSignal.any([spec.signal, lifetime.signal]);
      let selection;
      for (const candidate of candidates) {
        const attempt = linkedController(signal, admissionTimeoutMs);
        try {
          selection = await awaitWithAbort(validateRoute(llm, candidate, attempt.signal, true), attempt.signal, signal);
          break;
        } catch (error) {
          signal.throwIfAborted();
          if (!attempt.signal.aborted && !(error instanceof SubagentSelectionError)) throw error;
        } finally {
          attempt.dispose();
        }
      }
      signal.throwIfAborted();
      if (native.getProvider(spec.provider) !== provider) {
        throw new SubagentSelectionError("provider-changed", "The delegation provider changed during model validation. Retry the delegation.");
      }
      if (!selection) return native.startActivation({ ...spec, signal });
      const childId = spec.childId ?? randomUUID();
      if (pending.has(childId)) {
        throw new SubagentSelectionError("duplicate-child", "This subagent id already has a pending activation.");
      }
      const agentOptions = { ...spec.agentOptions, ...selection, reasoningEffort: selection.reasoningEffort };
      pending.set(childId, { parentId: spec.parent.id, selection });
      try {
        return await native.startActivation({ ...spec, signal, agentOptions, childId });
      } finally {
        pending.delete(childId);
      }
    },
  });
  const service = Object.freeze({ bridge });
  ctx.reflect.provide("spigSubagentSelection", service);
  const connection = ctx.get("connection");
  if (connection !== undefined) {
    const rootFor = (sessionId) => {
      const agent = ctx.get("agents")?.get(sessionId);
      if (!agent) return undefined;
      try { return native.rootOf(agent); }
      catch { return undefined; }
    };
    const supports = (root) => root !== undefined
      && ctx.get("agentPresets")?.serviceFor(root, "subagents")?.spigSubagentRouting === true;
    const globalView = () => ({
      global: store.getGlobal?.() ?? null,
      globalFallback: store.getGlobalFallback?.() ?? null,
    });
    const view = (sessionId) => {
      if (sessionId === undefined) {
        return { selection: null, fallback: null, ...globalView(), supported: true };
      }
      const root = rootFor(sessionId);
      const rootSessionId = root?.id ?? sessionId;
      return { rootSessionId, selection: store.get(rootSessionId), fallback: store.getFallback(rootSessionId), ...globalView(), supported: supports(root) };
    };
    const switchModel = createModelSwitch(ctx, addressed, (to, signal) => validateRoute(llm, to, signal));
    registerSubagentSelectionRpc(ctx, connection, {
      view,
      switchModel: (payload, signal) => switchModel(payload, AbortSignal.any([signal, lifetime.signal])),
      async change(sessionId, selection, requestSignal, role, scope, expectedRootSessionId) {
        const signal = AbortSignal.any([requestSignal, lifetime.signal]);
        signal.throwIfAborted();
        const validateChange = async () => {
          if (selection === null) return;
          const attempt = linkedController(signal, admissionTimeoutMs);
          try {
            await validateRoute(llm, selection, attempt.signal);
          } catch (error) {
            signal.throwIfAborted();
            if (attempt.signal.aborted) throw new SubagentSelectionError('timeout', 'Model validation timed out. Try again.');
            throw error;
          } finally {
            attempt.dispose();
          }
        };
        if (scope === "global") {
          await validateChange();
          signal.throwIfAborted();
          if (role === "fallback") await store.setGlobalFallback(selection, signal);
          else await store.setGlobal(selection, signal);
          return view(sessionId);
        }
        const root = rootFor(sessionId);
        // Older clients omit the hint. Current clients bind both role writes
        // to the root displayed before transport, not the one at arrival.
        if (expectedRootSessionId !== undefined && root?.id !== expectedRootSessionId) {
          throw new SubagentSelectionError('session-changed', 'The session root changed. Reload its settings and try again.');
        }
        if (!supports(root)) throw new SubagentSelectionError("session-unsupported", "This session is not using the Spig subagent composition. Open a session with a supported preset.");
        await validateChange();
        signal.throwIfAborted();
        const checkRoot = () => {
          if (rootFor(sessionId) !== root || !supports(root)) {
            throw new SubagentSelectionError("session-changed", "The active session changed while saving. Reopen its settings and try again.");
          }
        };
        checkRoot();
        if (role === "fallback") await store.setFallback(root.id, selection, signal, checkRoot);
        else await store.set(root.id, selection, signal, checkRoot);
        return { rootSessionId: root.id, selection: store.get(root.id), fallback: store.getFallback(root.id), ...globalView(), supported: true };
      },
    });
  }
  ctx.effect(() => () => { lifetime.abort(new Error("The Spig subagent routing component was unloaded.")); },
    "spig-dsh-toolkit: subagent selection lifetime");
  return service;
}
