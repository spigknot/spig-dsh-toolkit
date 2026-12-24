/**
 * Live STT providers: where each API key is stored and how one WebSocket
 * connection is authorized from a browser, which cannot send headers.
 *
 * Providers with a temporary-token endpoint get a short-lived token minted
 * here, so the key stays on the host. Meta and Gemini take the key itself
 * (first frame / `?key=`), and so does a Deepgram key without the Member role,
 * which is not allowed to mint tokens.
 */
const TOKEN_SECONDS = 60;

export class SttError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const direct = (key) => ({ scheme: "key", value: key });

const PROVIDERS = [
  {
    id: "deepgram", label: "Deepgram", model: "nova-3", secret: "SPIG_STT_DEEPGRAM_API_KEY",
    rejected: [400, 401],
    request: (key) => ["https://api.deepgram.com/v1/auth/grant", {
      headers: { authorization: `Token ${key}` }, json: { ttl_seconds: TOKEN_SECONDS },
    }],
    token: (body) => body.access_token,
    withoutPermission: direct,
  },
  {
    id: "assemblyai", label: "AssemblyAI", model: "universal-3-5-pro", secret: "SPIG_STT_ASSEMBLYAI_API_KEY",
    // An unknown key answers 404 {"detail":"Invalid API key"}.
    rejected: [401, 403, 404],
    request: (key) => [`https://streaming.assemblyai.com/v3/token?expires_in_seconds=${TOKEN_SECONDS}`, {
      method: "GET", headers: { authorization: key },
    }],
    token: (body) => body.token,
  },
  {
    id: "elevenlabs", label: "ElevenLabs", model: "scribe_v2_realtime", secret: "SPIG_STT_ELEVENLABS_API_KEY",
    rejected: [401, 403],
    request: (key) => ["https://api.elevenlabs.io/v1/single-use-token/realtime_scribe", { headers: { "xi-api-key": key } }],
    token: (body) => body.token,
  },
  {
    id: "xai", label: "Grok / xAI", model: "grok-stt", secret: "SPIG_STT_XAI_API_KEY",
    rejected: [400, 401, 403],
    request: (key) => ["https://api.x.ai/v1/realtime/client_secrets", {
      headers: { authorization: `Bearer ${key}` }, json: { expires_after: { seconds: TOKEN_SECONDS } },
    }],
    token: (body) => body.value ?? body.client_secret?.value,
  },
  {
    id: "muse", label: "Meta Muse Voice", model: "muse-voice-transcribe-1.0", secret: "SPIG_STT_MUSE_API_KEY",
  },
  {
    id: "alibaba", label: "Alibaba DashScope", model: "qwen-audio-3.0-asr-flash-streaming", secret: "SPIG_STT_ALIBABA_API_KEY",
    rejected: [401, 403],
    request: (key) => [`https://dashscope-intl.aliyuncs.com/api/v1/tokens?expire_in_seconds=${TOKEN_SECONDS}`, {
      headers: { authorization: `Bearer ${key}` },
    }],
    token: (body) => body.token,
  },
  {
    id: "gemini", label: "Gemini (Google AI Studio)", model: "gemini-3.5-transcribe-live", secret: "SPIG_STT_GEMINI_API_KEY",
  },
  // Configured by address, not by key; see nemotron.js.
  { id: "nemotron", label: "Nemotron (local)", model: "nemotron", secret: null },
];

const byId = new Map(PROVIDERS.map((provider) => [provider.id, provider]));

export const STT_PROVIDERS = Object.freeze(PROVIDERS.map(({ id, label, model, secret }) => Object.freeze({ id, label, model, secret })));
export const isSttProvider = (id) => byId.has(id);

/**
 * Authorize one browser WebSocket. Provider response bodies are never put in
 * errors: some echo part of the key.
 */
export async function issueSttCredential(id, key, { fetch, timeoutMs = 10_000 }) {
  const provider = byId.get(id);
  if (!provider.request) return direct(key);
  const [url, { method = "POST", headers, json }] = provider.request(key);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: json ? { ...headers, "content-type": "application/json" } : headers,
      ...(json ? { body: JSON.stringify(json) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new SttError("stt/unreachable", `${provider.label} could not be reached`);
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    if (response.status === 403 && provider.withoutPermission) return provider.withoutPermission(key);
    if (provider.rejected.includes(response.status)) throw new SttError("stt/key-rejected", `${provider.label} rejected the API key`);
    throw new SttError("stt/provider-error", `${provider.label} answered HTTP ${response.status}`);
  }
  const token = provider.token(await response.json().catch(() => ({})) ?? {});
  if (typeof token !== "string" || token === "") throw new SttError("stt/provider-error", `${provider.label} did not return a token`);
  return { scheme: "temporary", value: token };
}
