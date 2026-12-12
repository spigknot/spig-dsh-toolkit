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

async function advertisedModels(llm, provider, signal) {
  signal.throwIfAborted();
  // listModels has no AbortSignal parameter. Stop waiting promptly on cancel;
  // the read-only discovery may finish, but it must never admit a late child.
  const cancelled = Promise.withResolvers();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([cancelled.promise, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return llm.listModels(provider);
    })]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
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
      await llm.prepareCall(selection, signal, (controls, info) => {
        if (controls.reasoningEffort === undefined || declaresReasoningEffort(info, controls.reasoningEffort)) return controls;
        const { reasoningEffort: _obsolete, ...remaining } = controls;
        effective = { provider: selection.provider, model: selection.model };
        return remaining;
      });
    } else await llm.resolveCallConfig(selection, signal);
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
    async startActivation(spec) {
      lifetime.signal.throwIfAborted();
      if (!LOCAL_BACKENDS.has(spec.provider)) return native.startActivation(spec);
      const provider = native.getProvider(spec.provider);
      if (!provider?.prepareContinuable) return native.startActivation(spec);
      const root = native.rootOf(spec.parent);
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
      async change(sessionId, selection, requestSignal, role, scope) {
        const signal = AbortSignal.any([requestSignal, lifetime.signal]);
        signal.throwIfAborted();
        if (scope === "global") {
          if (selection !== null) await validateRoute(llm, selection, signal);
          if (role === "fallback") await store.setGlobalFallback(selection, signal);
          else await store.setGlobal(selection, signal);
          return view(sessionId);
        }
        const root = rootFor(sessionId);
        if (!supports(root)) throw new SubagentSelectionError("session-unsupported", "This session is not using the Spig subagent composition. Open a session with a supported preset.");
        if (selection !== null) await validateRoute(llm, selection, signal);
        if (rootFor(sessionId) !== root || !supports(root)) {
          throw new SubagentSelectionError("session-changed", "The active session changed during validation. Reopen its settings and try again.");
        }
        if (role === "fallback") await store.setFallback(root.id, selection, signal);
        else await store.set(root.id, selection, signal);
        return { rootSessionId: root.id, selection: store.get(root.id), fallback: store.getFallback(root.id), ...globalView(), supported: true };
      },
    });
  }
  ctx.effect(() => () => { lifetime.abort(new Error("The Spig subagent routing component was unloaded.")); },
    "spig-dsh-toolkit: subagent selection lifetime");
  return service;
}
