/**
 * Host RPC routes for `spig-dsh-toolkit:general-configs` under `/api/spig-general.<endpoint>`.
 */
export const GENERAL_RPC_PREFIX = "spig-general.";
export const GENERAL_RPC_ENDPOINTS = [
  "get",
  "update",
  "compactionGet",
  "compactionSet",
];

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

export async function dispatchGeneralRpc(deps, endpoint, payload) {
  try {
    switch (endpoint) {
      case "get": {
        return {
          ok: true,
          value: {
            settings: deps.store.snapshot(),
          },
        };
      }
      case "update": {
        const settings = await deps.store.update(payload);
        return { ok: true, value: { settings } };
      }
      case "compactionGet": {
        const view = await deps.compaction.getView();
        return { ok: true, value: view };
      }
      case "compactionSet": {
        const value = payload && typeof payload === "object" && "value" in payload ? payload.value : null;
        const view = await deps.compaction.set(value);
        return { ok: true, value: view };
      }
      default:
        return rpcError("general/not-found", `unknown endpoint "${endpoint}"`);
    }
  } catch (error) {
    return rpcError("general/error", error instanceof Error ? error.message : String(error));
  }
}

function fetchRouteFor(endpoint, deps) {
  const method = `${GENERAL_RPC_PREFIX}${endpoint}`;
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
      const result = await dispatchGeneralRpc(deps, endpoint, envelope.payload);
      return serverResponse(envelope.rpcId, result);
    },
  };
}

export function registerGeneralRpc(ctx, deps, endpoints = GENERAL_RPC_ENDPOINTS) {
  ctx.inject(["connection"], (connCtx) => {
    const connection = connCtx.get("connection");
    const register = connection?.fetch?.register;
    if (typeof register !== "function") return;
    for (const endpoint of endpoints) {
      connCtx.effect(
        () => register(fetchRouteFor(endpoint, deps)),
        `spig-dsh-toolkit: /api/${GENERAL_RPC_PREFIX}${endpoint} route`,
      );
    }
  });
}
