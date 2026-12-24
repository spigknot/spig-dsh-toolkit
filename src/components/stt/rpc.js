/**
 * Host RPC routes for `spig-dsh-toolkit:stt` under `/api/spig-stt.<endpoint>`.
 * Every route is owner-only: `ticket` hands out provider credentials.
 * `transcribe` takes one WAV window as the raw body and serves only Nemotron.
 */
import { NEMOTRON_MAX_WAV_BYTES, normalizeNemotronAddress, transcribeWithNemotron } from "./nemotron.js";
import { STT_PROVIDERS, SttError, isSttProvider, issueSttCredential } from "./providers.js";
import { STT_LANGUAGES } from "./store.js";

export const STT_RPC_PREFIX = "spig-stt.";
export const STT_RPC_ENDPOINTS = ["get", "setKey", "update", "ticket"];

const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } });
const secretOf = (id) => STT_PROVIDERS.find((provider) => provider.id === id).secret;

function credentialsOf(deps) {
  const credentials = deps.credentials();
  if (!credentials) throw new SttError("stt/no-credential-store", "The DSH credential store is unavailable");
  return credentials;
}

async function describe(deps) {
  const credentials = credentialsOf(deps);
  const settings = deps.store.snapshot();
  const providers = await Promise.all(STT_PROVIDERS.map(async ({ id, label, model, secret }) => {
    if (secret === null) return { id, label, model, configured: settings.nemotronAddress !== "", writable: true, address: settings.nemotronAddress };
    const info = await credentials.describe(secret);
    return { id, label, model, configured: info.configured === true, writable: info.writable !== false, masked: info.masked ?? null };
  }));
  // Only configured providers are selectable; a selection whose key was
  // removed falls back to the first configured one without being forgotten.
  const usable = providers.filter((provider) => provider.configured);
  const active = usable.find((provider) => provider.id === settings.provider) ?? usable[0];
  return { providers, language: settings.language, active: active?.id ?? null };
}

export async function dispatchSttRpc(deps, endpoint, payload) {
  try {
    switch (endpoint) {
      case "get":
        return { ok: true, value: await describe(deps) };
      case "setKey": {
        if (!isSttProvider(payload?.provider) || secretOf(payload.provider) === null || typeof payload.key !== "string") {
          return failure("stt/bad-request", "setKey requires { provider, key }");
        }
        const key = payload.key.trim();
        if (key.length > 1024 || /[^\x21-\x7e]/.test(key)) return failure("stt/bad-key", "The API key contains invalid characters");
        const credentials = credentialsOf(deps);
        if (key === "") await credentials.unset(secretOf(payload.provider));
        else await credentials.set(secretOf(payload.provider), key);
        return { ok: true, value: await describe(deps) };
      }
      case "update": {
        const patch = {};
        if (payload?.language !== undefined) {
          if (!STT_LANGUAGES.includes(payload.language)) return failure("stt/bad-request", "unknown language");
          patch.language = payload.language;
        }
        if (payload?.nemotronAddress !== undefined) {
          patch.nemotronAddress = normalizeNemotronAddress(payload.nemotronAddress);
          if (patch.nemotronAddress === null) return failure("stt/bad-address", "The server address is invalid");
        }
        if (payload?.provider !== undefined) {
          const { providers } = await describe(deps);
          if (!providers.some((provider) => provider.id === payload.provider && provider.configured)) {
            return failure("stt/no-key", "This provider has no API key");
          }
          patch.provider = payload.provider;
        }
        await deps.store.update(patch);
        return { ok: true, value: await describe(deps) };
      }
      case "ticket": {
        // A reconnect names the provider it started with; a new dictation does not.
        const state = await describe(deps);
        const id = payload?.provider ?? state.active;
        if (id === null) return failure("stt/no-provider", "No STT provider has an API key");
        if (!isSttProvider(id)) return failure("stt/bad-request", "unknown provider");
        if (secretOf(id) === null) {
          if (deps.store.snapshot().nemotronAddress === "") return failure("stt/no-key", "This provider has no address");
          return { ok: true, value: { provider: id, language: state.language, credential: null } };
        }
        const key = (await credentialsOf(deps).resolve(secretOf(id)))?.value;
        if (!key) return failure("stt/no-key", "This provider has no API key");
        const credential = await issueSttCredential(id, key, { fetch: deps.fetch });
        return { ok: true, value: { provider: id, language: state.language, credential } };
      }
      default:
        return failure("stt/not-found", `unknown endpoint "${endpoint}"`);
    }
  } catch (error) {
    if (error instanceof SttError) return failure(error.code, error.message);
    return failure("stt/error", error instanceof Error ? error.message : String(error));
  }
}

function isOwner(connection, request) {
  try {
    const { peer } = connection.admit(request);
    return peer?.principal?.kind === "owner" && peer === connection.browserPeer;
  } catch {
    return false;
  }
}

function transcribeRoute(deps, connection) {
  const reply = (result) => Response.json(result, { headers: { "cache-control": "no-store" } });
  return {
    path: `/api/${STT_RPC_PREFIX}transcribe`,
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      if (!isOwner(connection, request)) return new Response("Forbidden", { status: 403 });
      if (request.headers.get("content-type") !== "audio/wav") return new Response("content type must be audio/wav", { status: 415 });
      const wav = await request.arrayBuffer();
      if (wav.byteLength > NEMOTRON_MAX_WAV_BYTES) return new Response("window too long", { status: 413 });
      const { nemotronAddress: address, language } = deps.store.snapshot();
      if (address === "") return reply(failure("stt/no-key", "This provider has no address"));
      try {
        const text = await transcribeWithNemotron({ address, language, wav, signal: request.signal, fetch: deps.fetch });
        return reply({ ok: true, value: { text } });
      } catch (error) {
        return reply(failure(error instanceof SttError ? error.code : "stt/error", error instanceof SttError ? error.message : "Transcription failed"));
      }
    },
  };
}

function fetchRouteFor(endpoint, deps, connection) {
  const method = `${STT_RPC_PREFIX}${endpoint}`;
  return {
    path: `/api/${method}`,
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      if (!isOwner(connection, request)) return new Response("Forbidden", { status: 403 });
      if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        return new Response("content type must be application/json", { status: 415 });
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return new Response("body is not JSON", { status: 400 });
      }
      const valid = body?.type === "client-request" && typeof body.rpcId === "string" && body.method === method;
      const result = valid
        ? await dispatchSttRpc(deps, endpoint, body.payload)
        : failure("gateway/bad-request", `expected a client-request for ${method}`);
      return Response.json(
        { type: "server-response", rpcId: typeof body?.rpcId === "string" ? body.rpcId : "invalid-request", result },
        { headers: { "cache-control": "no-store" } },
      );
    },
  };
}

export function registerSttRpc(ctx, deps) {
  ctx.inject(["connection"], (connCtx) => {
    const connection = connCtx.get("connection");
    if (typeof connection?.fetch?.register !== "function") return;
    connCtx.effect(
      () => connection.fetch.register(transcribeRoute(deps, connection)),
      `spig-dsh-toolkit: /api/${STT_RPC_PREFIX}transcribe route`,
    );
    for (const endpoint of STT_RPC_ENDPOINTS) {
      connCtx.effect(
        () => connection.fetch.register(fetchRouteFor(endpoint, deps, connection)),
        `spig-dsh-toolkit: /api/${STT_RPC_PREFIX}${endpoint} route`,
      );
    }
  });
}
