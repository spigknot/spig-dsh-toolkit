/**
 * Host RPC routes for `spig-dsh-toolkit:compaction-selector` under
 * `/api/spig-compaction.<endpoint>`.
 *
 * Contract (agreed with the client agent):
 * - `get { includeCatalog? }` -> `{ selection, providers, efforts }`
 * - `set { value | null, sessionId?, includeCatalog? }` -> same view as `get`
 * `includeCatalog: false` skips legacy provider discovery; the client owns its rich catalog.
 * - `notices { sessionId }` -> `{ notices }` (ephemeral, allowlisted only)
 * Envelope: `{ type: 'client-request', rpcId, method, payload }` via POST.
 */
import { COMPACTION_EFFORTS, validateSelection } from "./store.js";
import { awaitWithAbort } from "../route-attempt.js";

export const COMPACTION_RPC_PREFIX = "spig-compaction.";
export const COMPACTION_RPC_ENDPOINTS = ["get", "set", "notices"];

const DISCOVERY_TIMEOUT_MS = 5000;

function withTimeout(fn, ms) {
  let timer;
  try {
    return Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  } catch {
    clearTimeout(timer);
    throw new Error("timeout");
  }
}

function readEnvelope(body) {
  if (typeof body !== "object" || body === null) return undefined;
  if (body.type !== "client-request" || typeof body.rpcId !== "string" || typeof body.method !== "string") {
    return undefined;
  }
  return { type: "client-request", rpcId: body.rpcId, method: body.method, payload: body.payload };
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcError(code, message, details = {}) {
  return {
    ok: false,
    error: {
      code: String(code),
      message: String(message),
      details: isRecord(details) ? details : {},
    },
  };
}

function serverResponse(rpcId, result) {
  const normalized = result && result.ok === false && isRecord(result.error)
    ? rpcError(result.error.code, result.error.message, result.error.details)
    : result;
  return Response.json({ type: "server-response", rpcId, result: normalized });
}

async function providersView(llm) {
  const providers = [];
  if (llm && typeof llm.listProviders === "function") {
    for (const provider of llm.listProviders()) {
      const models = await withTimeout(() => llm.listModels(provider.id), DISCOVERY_TIMEOUT_MS).catch(() => []);
      providers.push({
        id: provider.id,
        name: provider.name,
        models: (models ?? []).map((model) => ({
          id: model.id,
          name: model.name,
        })),
      });
    }
  }
  return providers;
}

async function buildView(deps, payload) {
  const llm = deps.llm?.() ?? deps.ctx?.get?.("llm") ?? deps.ctx?.llm;
  return {
    selection: deps.store.get() ?? null,
    providers: payload?.includeCatalog === false ? [] : await providersView(llm),
    efforts: [...COMPACTION_EFFORTS],
  };
}

async function verifyRoute(llm, route, what, signal) {
  signal?.throwIfAborted();
  if (!llm || typeof llm.listProviders !== "function") {
    if (route.effort !== undefined) throw new Error(`${what} reasoning capability is unavailable`);
    return;
  }
  if (!llm.listProviders().some((provider) => provider.id === route.provider)) {
    throw new Error(`${what} provider ${String(route.provider)} is not registered`);
  }
  const info = await awaitWithAbort(
    withTimeout(() => llm.resolveModelInfo(route.provider, route.model), DISCOVERY_TIMEOUT_MS),
    signal,
    signal,
  );
  signal?.throwIfAborted();
  if (route.effort !== undefined && !info?.reasoning?.efforts?.some(entry => entry.id === route.effort)) {
    throw new Error(`${what} model does not declare the requested reasoning effort`);
  }
}

/*
 * Send-order fence for `set` (BUG-16). Validation is async and can finish
 * long after a newer `set` already committed; without a fence the stale
 * validation would write last and resurrect the superseded choice. Each
 * dispatch takes the next ticket for its store; only the still-latest ticket
 * may write. A superseded caller gets the current view back (the truth),
 * never a late write.
 */
const setFences = new WeakMap();

function fenceFor(deps) {
  const key = deps?.store ?? deps;
  let fence = key && (typeof key === "object" || typeof key === "function") ? setFences.get(key) : undefined;
  if (!fence) {
    fence = { seq: 0 };
    if (key && (typeof key === "object" || typeof key === "function")) setFences.set(key, fence);
  }
  return fence;
}

export async function dispatchCompactionRpc(deps, endpoint, payload, signal) {
  try {
    switch (endpoint) {
      case "get": {
        return { ok: true, value: await buildView(deps, payload) };
      }
      case "set": {
        // Only an explicit `{ value: null }` clears back to the conversation
        // model. A payload without `value` (e.g. `{}`) is refused, never a clear.
        if (!payload || typeof payload !== "object" || !("value" in payload)) {
          return rpcError("compaction/bad-request", "set requires { value: selection | null }");
        }
        if (payload.value === undefined) return rpcError("compaction/bad-request", "set requires a selection or null");
        const lifetime = deps.store.lifetime;
        if (lifetime) signal = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
        signal?.throwIfAborted();
        const value = validateSelection(payload.value) ?? null;
        const fence = fenceFor(deps);
        const ticket = ++fence.seq;
        if (value !== null) {
          const llm = deps.llm?.() ?? deps.ctx?.get?.("llm") ?? deps.ctx?.llm;
          const previous = deps.store.get();
          for (const slot of ["primary", "fallback"]) {
            const route = value[slot];
            const old = previous?.[slot];
            // A scope/other-slot edit is not a fresh selection of an offline route.
            if (!route || (route.provider === old?.provider && route.model === old.model && route.effort === old.effort)) continue;
            await verifyRoute(llm, route, slot, signal);
          }
        }
        signal?.throwIfAborted();
        if (ticket !== fence.seq) {
          // A newer set already committed while this one validated. Never
          // write late; report the current (winning) view instead.
          return { ok: true, value: await buildView(deps, payload) };
        }
        await deps.store.set(value);
        // The durable write succeeded. A retired context or unavailable
        // catalog must not turn that acknowledgement into a cancellation.
        if (!signal?.aborted && payload.includeCatalog !== false) {
          try { return { ok: true, value: await buildView(deps, payload) }; }
          catch { /* Return the committed preference without enrichment. */ }
        }
        return { ok: true, value: {
          selection: deps.store.get() ?? null, providers: [], efforts: [...COMPACTION_EFFORTS],
        } };
      }
      case "notices": {
        const sessionId = payload && typeof payload === "object" ? payload.sessionId : undefined;
        if (typeof sessionId !== "string" || !sessionId) {
          return rpcError("compaction/bad-request", "notices requires { sessionId: string }");
        }
        return { ok: true, value: { notices: deps.board?.forSession(sessionId) ?? [] } };
      }
      default:
        return rpcError("compaction/not-found", `unknown endpoint "${endpoint}"`);
    }
  } catch (error) {
    if (signal?.aborted || error?.code === "user-abort") {
      return rpcError("compaction/cancelled", "The compaction selection change was cancelled.");
    }
    return rpcError("compaction/error", error instanceof Error ? error.message : String(error));
  }
}

function fetchRouteFor(endpoint, deps, connection) {
  const method = `${COMPACTION_RPC_PREFIX}${endpoint}`;
  return {
    path: `/api/${method}`,
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        return new Response("content type must be application/json", { status: 415 });
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return new Response("body is not JSON", { status: 400 });
      }
      const envelope = readEnvelope(body);
      if (envelope === undefined) {
        const rawId = body?.rpcId;
        return serverResponse(typeof rawId === "string" ? rawId : "invalid-request", {
          ok: false,
          error: { code: "gateway/bad-request", message: "invalid client-request message", details: { issues: [] } },
        });
      }
      if (envelope.method !== method) {
        return serverResponse(envelope.rpcId, {
          ok: false,
          error: { code: "gateway/bad-request", message: `expected method ${method}, got ${envelope.method}` },
        });
      }
      // Mutable endpoint only: only the authenticated browser owner may change
      // the persisted choice. Reads (`get`, `notices`) stay open like FTS:
      // they carry no prompt or session content, only the user's own choice,
      // the model catalog, and outcome metadata.
      if (endpoint === "set") {
        let admission;
        try {
          admission = connection?.admit?.(request);
        } catch {
          admission = undefined;
        }
        if (admission?.peer?.principal?.kind !== "owner" || admission.peer !== connection?.browserPeer) {
          return serverResponse(envelope.rpcId, {
            ok: false,
            error: { code: "compaction/forbidden", message: "Only the authenticated browser owner can change the compaction selection.", details: {} },
          });
        }
      }
      const result = await dispatchCompactionRpc(deps, endpoint, envelope.payload, request.signal);
      return serverResponse(envelope.rpcId, result);
    },
  };
}

export function registerCompactionRpc(ctx, deps, endpoints = COMPACTION_RPC_ENDPOINTS) {
  ctx.inject(["connection"], (connCtx) => {
    const connection = connCtx.get("connection");
    const register = connection?.fetch?.register;
    if (typeof register !== "function") return;
    for (const endpoint of endpoints) {
      connCtx.effect(
        () => register(fetchRouteFor(endpoint, deps, connection)),
        `spig-dsh-toolkit: /api/${COMPACTION_RPC_PREFIX}${endpoint} route`,
      );
    }
  });
}
