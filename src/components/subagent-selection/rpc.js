import { normalizeSelection } from "./store.js";

const GET = "spig-subagent.get";
const SET = "spig-subagent.set";


function failure(code, message) {
  return { ok: false, error: { code: `spig-subagent/${code}`, message, details: {} } };
}

function validSessionId(value) {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function validPayload(endpoint, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  if (endpoint === 'spig-subagent.switch') return validSessionId(payload.sessionId)
    || (payload.scope === 'allChildren' && !Object.hasOwn(payload, 'sessionId'));
  const isGlobal = Object.hasOwn(payload, "scope");
  if (isGlobal && payload.scope !== "global") return false;
  const hasSession = Object.hasOwn(payload, "sessionId");
  if (hasSession && !validSessionId(payload.sessionId)) return false;
  if (!isGlobal && !hasSession) return false;
  if (endpoint === GET) {
    if (isGlobal && hasSession) return false;
    return Object.keys(payload).every((key) => key === "sessionId" || key === "scope");
  }
  if (Object.hasOwn(payload, 'expectedRootSessionId') && (isGlobal || !validSessionId(payload.expectedRootSessionId))) return false;
  return Object.hasOwn(payload, "selection")
    && (!Object.hasOwn(payload, "role") || payload.role === "fallback")
    && Object.keys(payload).every((key) => key === "sessionId" || key === "selection" || key === "role" || key === "scope" || key === "expectedRootSessionId");
}

function reply(rpcId, result) {
  return Response.json({ type: "server-response", rpcId, result });
}

/** Register exact routes: the native Gateway owns the sole `/api` RPC interceptor. */
export function registerSubagentSelectionRpc(ctx, connection, { view, change, switchModel }) {
  for (const endpoint of [GET, SET, 'spig-subagent.switch']) {
    ctx.effect(() => connection.fetch.register({
      path: `/api/${endpoint}`,
      methods: ["POST"],
      requestBody: "buffered",
      async fetch(request) {
        if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
          return new Response("content type must be application/json", { status: 415 });
        }
        let body;
        try { body = await request.json(); }
        catch { return new Response("body is not JSON", { status: 400 }); }
        const rpcId = typeof body?.rpcId === "string" ? body.rpcId : "invalid-request";
        // Exact Fetch already excludes non-owners. Re-admit its existing headers
        // because the handler does not receive the Peer: API credentials are not UI authority.
        const admission = connection.admit(request);
        if (admission.peer?.principal.kind !== "owner" || admission.peer !== connection.browserPeer) {
          return reply(rpcId, failure("forbidden", "Only the authenticated browser owner can use subagent model selection."));
        }
        const payload = body?.payload;
        if (body?.type !== "client-request" || typeof body.rpcId !== "string" || body.method !== endpoint
          || !validPayload(endpoint, payload)) {
          return reply(rpcId, failure("bad-request", "Expected a Session id and, when setting, a selection or null."));
        }
        let selection;
        if (endpoint === SET) {
          try { selection = normalizeSelection(payload.selection); }
          catch { return reply(rpcId, failure("bad-request", "Expected null or an exact provider and model with optional reasoning effort.")); }
        }
        const { signal } = request;
        try {
          signal.throwIfAborted();
          const value = endpoint === 'spig-subagent.switch' ? await switchModel(payload, signal)
            : endpoint === GET ? view(payload.sessionId) : await change(payload.sessionId, selection, signal, payload.role, payload.scope, payload.expectedRootSessionId);
          return reply(rpcId, { ok: true, value });
        } catch (error) {
          if (signal.aborted) return reply(rpcId, failure("cancelled", "Subagent model selection was cancelled."));
          if (typeof error?.code === "string" && error.code.startsWith("spig-subagent/")) {
            return reply(rpcId, failure(error.code.slice("spig-subagent/".length), error.message));
          }
          return reply(rpcId, failure("unavailable", "Could not read or save the subagent model selection."));
        }
      },
    }), `spig-dsh-toolkit: ${endpoint} route`);
  }
}
