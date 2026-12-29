/**
 * Host RPC routes for `spig-dsh-toolkit` under `/api/spig-toolkit.<endpoint>`.
 * Uses the exact same Fetch route envelope as DSH's `/api` channel so the
 * browser client can call `rpc.call('/api', 'spig-toolkit.status', {})` and
 * `rpc.call('/api', 'spig-toolkit.setComponent', { id, enabled })`.
 */
import { admittedBrowserOwner } from "./browser-owner.js";
import { createVersionChecker, createVersionInstaller } from "./versions.js";

export const TOOLKIT_RPC_PREFIX = "spig-toolkit.";
export const TOOLKIT_RPC_ENDPOINTS = ["status", "setComponent", "setProviderOrder", "checkVersions", "installVersion"];
const OWNER_ONLY_ENDPOINTS = new Set(["installVersion"]);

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

export async function dispatchToolkitRpc(manager, endpoint, payload, options = {}) {
  try {
    switch (endpoint) {
      case "status":
        return { ok: true, value: manager.status() };
      case "setProviderOrder":
        await manager.setProviderOrder(payload);
        return { ok: true, value: manager.status() };
      case "setComponent": {
        if (!payload || typeof payload !== "object" || typeof payload.id !== "string" || typeof payload.enabled !== "boolean") {
          return rpcError("toolkit/bad-request", "setComponent requires { id: string, enabled: boolean }");
        }
        const updated = await manager.setEnabled(payload.id, payload.enabled);
        return { ok: true, value: { component: updated, status: manager.status() } };
      }
      case "checkVersions": {
        const checker = options.versionChecker ?? createVersionChecker({
          getInstalledVersion: () => manager.identity?.version,
        });
        const force = Boolean(payload && typeof payload === "object" && payload.force === true);
        return { ok: true, value: await checker.check({ force }) };
      }
      case "installVersion": {
        if (!payload || typeof payload !== "object" || typeof payload.version !== "string" || payload.version.trim() === "") {
          return rpcError("toolkit/bad-request", "installVersion requires { version: string }");
        }
        const installer = options.versionInstaller;
        if (!installer || typeof installer.install !== "function") {
          return rpcError("toolkit/unavailable", "Version installer is unavailable.");
        }
        const outcome = await installer.install({ version: payload.version.trim() });
        if (!outcome?.ok) {
          return rpcError("toolkit/install-failed", outcome?.message ?? "Installation failed.", {
            code: outcome?.code ?? "install-failed",
            restored: Boolean(outcome?.restored),
            ...(outcome?.from ? { from: outcome.from } : {}),
            ...(outcome?.to ? { to: outcome.to } : {}),
          });
        }
        return { ok: true, value: outcome.value };
      }
      default:
        return rpcError("toolkit/not-found", `unknown endpoint "${endpoint}"`);
    }
  } catch (error) {
    return rpcError("toolkit/error", error instanceof Error ? error.message : String(error));
  }
}

function fetchRouteFor(endpoint, manager, options, connection = null) {
  const method = `${TOOLKIT_RPC_PREFIX}${endpoint}`;
  const requireOwner = OWNER_ONLY_ENDPOINTS.has(endpoint);
  return {
    path: `/api/${method}`,
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      if (requireOwner && !admittedBrowserOwner(connection, request)) {
        return new Response("forbidden", { status: 403 });
      }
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
      const result = await dispatchToolkitRpc(manager, endpoint, envelope.payload, options);
      return serverResponse(envelope.rpcId, result);
    },
  };
}

function eventsRouteFor(manager) {
  const encoder = new TextEncoder();
  return {
    path: `/api/${TOOLKIT_RPC_PREFIX}events`,
    methods: ["GET"],
    requestBody: "buffered",
    fetch: (request) => {
      let unsubscribe = () => {};
      const stream = new ReadableStream({
        start(controller) {
          let closed = false;
          const close = () => {
            if (closed) return;
            closed = true;
            unsubscribe();
            try { controller.close(); } catch {}
          };
          const push = (snapshot) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(`event: status\ndata: ${JSON.stringify(snapshot)}\n\n`));
            } catch {
              close();
            }
          };
          unsubscribe = typeof manager.subscribe === "function" ? manager.subscribe(push) : () => {};
          request.signal?.addEventListener?.("abort", close, { once: true });
          push(manager.status());
        },
        cancel() {
          unsubscribe();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    },
  };
}

export function registerToolkitRpc(ctx, manager, options = {}) {
  const getPluginManager = options.getPluginManager ?? (() => ctx?.get?.("pluginManager"));
  const hasHmr = options.hasHmr ?? (() => ctx?.get?.("hmr") !== undefined);
  const versionChecker = options.versionChecker ?? createVersionChecker({
    getInstalledVersion: () => manager.identity?.version || undefined,
    getPluginManager,
  });
  const versionInstaller = options.versionInstaller ?? createVersionInstaller({
    versionChecker,
    getPluginManager,
    getInstalledVersion: () => manager.identity?.version || undefined,
    hasHmr,
  });
  const dispatchOptions = { ...options, versionChecker, versionInstaller };
  ctx.inject(["connection"], (connCtx) => {
    const connection = connCtx.get("connection");
    const register = connection?.fetch?.register;
    if (typeof register !== "function") return;
    for (const endpoint of TOOLKIT_RPC_ENDPOINTS) {
      if (OWNER_ONLY_ENDPOINTS.has(endpoint)) continue;
      connCtx.effect(
        () => register(fetchRouteFor(endpoint, manager, dispatchOptions, connection)),
        `spig-dsh-toolkit: /api/${TOOLKIT_RPC_PREFIX}${endpoint} route`,
      );
    }
    connCtx.effect(
      () => register(eventsRouteFor(manager)),
      `spig-dsh-toolkit: /api/${TOOLKIT_RPC_PREFIX}events route`,
    );
  });
  ctx.inject(["connection", "connection.authentication"], (connCtx) => {
    const connection = connCtx.get("connection");
    const register = connection?.fetch?.register;
    if (typeof register !== "function") return;
    for (const endpoint of OWNER_ONLY_ENDPOINTS) {
      connCtx.effect(
        () => register(fetchRouteFor(endpoint, manager, dispatchOptions, connection)),
        `spig-dsh-toolkit: /api/${TOOLKIT_RPC_PREFIX}${endpoint} route`,
      );
    }
  });
}
