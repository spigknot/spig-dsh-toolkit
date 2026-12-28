/**
 * OpenCode provider (Go subscription / Zen pay-as-you-go) — independent module.
 *
 * Auth is API-key only. There is no OAuth/device-flow upstream for OpenCode
 * Go or Zen: inference and usage are authorized with a real Console key
 * (`Authorization: Bearer <key>`, personal or service-account key). A Go
 * subscription is an entitlement on that key (shared monthly allowance,
 * exposed as 5h/weekly/monthly quota windows); Zen is the same key
 * infrastructure billed pay-as-you-go from the workspace balance. This
 * module never invents an OAuth flow and never uses the anonymous public
 * Free entry point.
 *
 * Lanes are explicit and chosen up front: the caller registers a key with a
 * mandatory `mode` (`go` or `zen`) and the session carries ONLY that mode
 * (`session.mode`). Picker ids (`go/<id>`, `zen/<id>`), catalogs and quota
 * are confined to it; a missing or invalid mode fails closed (no catalog,
 * no usage, no stream). Mode is never inferred from a failure: a 403 on a
 * `go` registration rejects instead of silently saving `zen`. Key
 * validation is read-only and mode-specific, proving only what each probe
 * can prove: `go` via `GET {goRoot}/v1/usage` (200 proves the Go
 * entitlement; 403 rejects); `zen` via the official private Console model
 * list `GET https://opencode.ai/console/api/v1/models` (200 proves a valid
 * key — it proves nothing about balance; billing problems surface at
 * inference time). Neither probe consumes inference quota.
 *
 * Models are discovered keyless (`GET {laneRoot}/v1/models`) and each row
 * declares `recommended_api` (`chat-completions`|`messages`|`responses`).
 * Only those three families are served; rows declaring anything else
 * (embeddings, interactions, systemone, images, …) are dropped and never
 * exposed. The persisted catalog field for the wire family is
 * `aggregatorWire`, holding the exact upstream `recommended_api` vocabulary
 * (`chat-completions`|`messages`|`responses`, same field commandcode rows
 * carry) — no heuristic mapping, and row-advertised `base_url` values are
 * never followed: the protocol bases below are fixed per (lane, family)
 * from the official harness base-URL table. Output caps are normalized to
 * `maxOutputTokens` so they survive catalog persistence.
 *
 * Family → fixed base (official `opencode.ai/docs/console/harnesses`):
 * - go  chat-completions/responses → `https://opencode.ai/inference/go/openai/v1`
 * - go  messages                  → `https://opencode.ai/inference/go/anthropic/v1`
 * - zen chat-completions/responses → `https://opencode.ai/inference/openai/v1`
 * - zen messages                  → `https://opencode.ai/inference/anthropic/v1`
 * Models: `{laneRoot}/v1/models`. Go quota: `GET
 * https://opencode.ai/inference/go/v1/usage` (same endpoint as the
 * installed reference, which requests `{baseURL}/usage` with the default
 * Go base, and as the official Go docs). Zen has no quota windows.
 *
 * Independence: zero imports from the installed `dsh-opencode-go` reference
 * and its SDK. Imports are only `node:crypto` and the in-repo shared
 * `aggregator-adapter.js` base (AccountTokenManager/catalog/resolve/stream
 * cycle lives there; this factory returns a subclass implementing only
 * `streamCore` plus wire helpers). No network at import time; tests inject
 * a fake `fetchFn`. No secrets are stored here.
 */

import { createHash, randomBytes } from "node:crypto";
import { createAggregatorAdapterClass } from "./aggregator-adapter.js";
import { observeUsage } from "./usage-observer.js";

// ---------------------------------------------------------------------------
// Identity & fixed origins (allowlist — no custom bases, no row URLs)
// ---------------------------------------------------------------------------

/** Internal provider id (pool/catalog/store); LLM route stays `spig-opencode`. */
export const OPENCODE_INTERNAL_PROVIDER = "opencode";
export const OPENCODE_LLM_ROUTE = "spig-opencode";
export const OPENCODE_DISPLAY_NAME = "OpenCode";

/** Explicit lanes. A Go key serves both; a Zen-only key serves `zen`. */
export const OPENCODE_LANES = ["go", "zen"];

/** Lane roots (models + usage hang off these; inference uses proto bases). */
export const OPENCODE_LANE_ROOTS = {
	go: "https://opencode.ai/inference/go",
	zen: "https://opencode.ai/inference",
};

/** Fixed protocol bases per lane (official harness base-URL table). */
export const OPENCODE_PROTOCOL_BASES = {
	go: {
		openai: "https://opencode.ai/inference/go/openai/v1",
		anthropic: "https://opencode.ai/inference/go/anthropic/v1",
	},
	zen: {
		openai: "https://opencode.ai/inference/openai/v1",
		anthropic: "https://opencode.ai/inference/anthropic/v1",
	},
};

/** Stable per-conversation cache-affinity header (Go requires it). */
export const OPENCODE_SESSION_HEADER = "x-opencode-session";

/**
 * Upstream `recommended_api` vocabulary we serve. Persisted per model as
 * the `api` field (exact upstream value). Anything else is unsupported and
 * the row is dropped before it can reach the picker or the wire.
 */
export const OPENCODE_RECOMMENDED_APIS = ["chat-completions", "messages", "responses"];

/** Internal wire family per upstream `recommended_api` (exact map, no guessing). */
export function openCodeFamilyOf(recommendedApi) {
	if (recommendedApi === "chat-completions") return "openai-chat";
	if (recommendedApi === "messages") return "anthropic";
	if (recommendedApi === "responses") return "openai-responses";
	return undefined;
}

/** Last-resort capacities when the gateway omits `limit` (never billed). */
export const OPENCODE_FALLBACK_CONTEXT_WINDOW = 256_000;
export const OPENCODE_DEFAULT_MAX_TOKENS = 65_536;
/** API keys do not expire: no proactive re-mint, refresh on demand/401 only. */
export const OPENCODE_PREEMPT_MS = 0;
/** Absolute caps for one gateway body. */
export const OPENCODE_MAX_CATALOG_BYTES = 8 * 1024 * 1024;
export const OPENCODE_MAX_USAGE_BYTES = 256 * 1024;
/** Body fields that may name a rate-limit reset (mirrors the toolkit reader). */
export const OPENCODE_RESET_FIELDS = ["retry_after", "retry_after_seconds", "resets_at", "reset_at"];

// ---------------------------------------------------------------------------
// Small pure helpers (no I/O, no secrets in output)
// ---------------------------------------------------------------------------

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function clampPercent(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (value < 0) return 0;
	if (value > 100) return 100;
	return value;
}

/** Lane of a prefixed model id (`go/<id>` / `zen/<id>`), else undefined. */
export function openCodeLaneOf(prefixedId) {
	if (typeof prefixedId !== "string") return undefined;
	const slash = prefixedId.indexOf("/");
	if (slash <= 0) return undefined;
	const lane = prefixedId.slice(0, slash);
	if (lane !== "go" && lane !== "zen") return undefined;
	return prefixedId.length > slash + 1 ? lane : undefined;
}

/** Strip the lane prefix for the upstream wire (`go/gpt-5` → `gpt-5`). */
export function stripOpenCodeLane(prefixedId) {
	const lane = openCodeLaneOf(prefixedId);
	if (lane === undefined) throw new Error(`opencode: model id has no go/ or zen/ lane: ${String(prefixedId)}`);
	return { lane, id: prefixedId.slice(lane.length + 1) };
}

/** Prefix an upstream id for picker/pool identity (`gpt-5` + `go`). */
export function prefixOpenCodeLane(lane, upstreamId) {
	if (lane !== "go" && lane !== "zen") throw new Error(`opencode: unknown lane: ${String(lane)}`);
	const id = nonEmptyString(upstreamId);
	if (id === undefined || id.includes("/")) throw new Error("opencode: invalid upstream model id");
	return `${lane}/${id}`;
}

/** The session's single explicit mode (`go` or `zen`); anything else is invalid. */
export function openCodeSessionMode(session) {
	const mode = isRecord(session) ? session.mode : undefined;
	return mode === "go" || mode === "zen" ? mode : undefined;
}

/** Confine configured + live catalogs: a session only sees its own mode. Fail closed. */
export function acceptsOpenCodeModel(session, prefixedId) {
	const lane = openCodeLaneOf(prefixedId);
	if (lane === undefined) return false;
	return openCodeSessionMode(session) === lane;
}

/**
 * Stable `x-opencode-session` value. Printable ASCII passes through
 * verbatim; anything else is hashed (`sha256` + base64url) so routing stays
 * stable without leaking message content.
 */
export function openCodeSessionValue(sessionId) {
	const raw = typeof sessionId === "string" ? sessionId : String(sessionId ?? "");
	if (/^[\x21-\x7E]{1,128}$/.test(raw)) return raw;
	return `opencode-${createHash("sha256").update(raw, "utf8").digest("base64url")}`;
}

/**
 * The gateway rejects any `call_id` longer than this with
 * `invalid_request_error: input[N].call_id The length of the value must be <= 64`.
 * Muse emits ids around 100 characters, so replaying its own history needs the
 * id shortened to a legal one.
 */
export const OPENCODE_CALL_ID_MAX_LENGTH = 64;
const OPENCODE_CALL_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;

function clampOpenCodeCacheKey(sessionId) {
	if (sessionId === undefined || sessionId === null) return undefined;
	const raw = String(sessionId);
	if (raw.length === 0) return undefined;
	if (raw.length <= OPENCODE_CALL_ID_MAX_LENGTH) return raw;
	return `pck_${createHash("sha256").update(raw, "utf8").digest("base64url").slice(0, 56)}`;
}

/**
 * Shorten over-long or unsafe-charset tool-call ids deterministically so a
 * `function_call` and its `function_call_output` keep referring to each other.
 * Ids already within 1..64 `[A-Za-z0-9_-]` chars are left untouched, which
 * keeps existing history stable across turns.
 */
export function normalizeOpenCodeCallIds(input) {
	if (!Array.isArray(input)) return input;
	const mapping = new Map();
	const used = new Set();
	const idOf = (item) => (item !== null && typeof item === "object" && (item.type === "function_call" || item.type === "function_call_output") && typeof item.call_id === "string" ? item.call_id : undefined);
	const isLegal = (id) => id.length > 0 && id.length <= OPENCODE_CALL_ID_MAX_LENGTH && OPENCODE_CALL_ID_PATTERN.test(id);
	for (const item of input) {
		const id = idOf(item);
		if (id !== undefined && isLegal(id)) {
			mapping.set(id, id);
			used.add(id);
		}
	}
	for (const item of input) {
		const id = idOf(item);
		if (id === undefined || mapping.has(id)) continue;
		let attempt = 0;
		let shortened;
		do {
			const hash = createHash("sha256");
			if (attempt > 0) hash.update(String(attempt)).update("\0");
			shortened = `call_${hash.update(id).digest("hex").slice(0, OPENCODE_CALL_ID_MAX_LENGTH - 5)}`;
			attempt += 1;
		} while (used.has(shortened));
		mapping.set(id, shortened);
		used.add(shortened);
	}
	return input.map((item) => {
		const id = idOf(item);
		if (id === undefined) return item;
		const next = mapping.get(id) ?? id;
		return next === id ? item : { ...item, call_id: next };
	});
}

/**
 * Chat-completions equivalent of {@link normalizeOpenCodeCallIds}: the same
 * 64-character ceiling applies to `tool_calls[].id` and `tool_call_id`, so the
 * two halves of a call are rewritten through one shared mapping.
 */
export function normalizeOpenCodeChatMessages(messages) {
	if (!Array.isArray(messages)) return messages;
	const ids = [];
	for (const message of messages) {
		if (message === null || typeof message !== "object") continue;
		if (typeof message.tool_call_id === "string") ids.push(message.tool_call_id);
		if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) if (typeof call?.id === "string") ids.push(call.id);
	}
	const pairs = ids.map((call_id) => ({ type: "function_call", call_id }));
	const renamed = new Map();
	normalizeOpenCodeCallIds(pairs).forEach((item, index) => {
		if (item.call_id !== ids[index]) renamed.set(ids[index], item.call_id);
	});
	if (renamed.size === 0) return messages;
	return messages.map((message) => {
		if (message === null || typeof message !== "object") return message;
		const next = { ...message };
		if (typeof message.tool_call_id === "string" && renamed.has(message.tool_call_id)) next.tool_call_id = renamed.get(message.tool_call_id);
		if (Array.isArray(message.tool_calls)) next.tool_calls = message.tool_calls.map((call) => (typeof call?.id === "string" && renamed.has(call.id) ? { ...call, id: renamed.get(call.id) } : call));
		return next;
	});
}

/** Authorization + affinity headers for one attempt (key stays in the map). */
export function buildOpenCodeHeaders({ apiKey, sessionId } = {}) {
	if (typeof apiKey !== "string" || apiKey.length === 0) {
		throw new Error("opencode: missing API key for request headers");
	}
	const headers = { authorization: `Bearer ${apiKey}` };
	// The gateway rejects a request without this header (HTTP 400
	// MissingSessionID) before it even checks the key, so a sessionless call
	// mints a fresh routing value instead of omitting it.
	headers[OPENCODE_SESSION_HEADER] = sessionId === undefined || sessionId === null || sessionId === ""
		? `opencode-${randomBytes(16).toString("hex")}`
		: openCodeSessionValue(sessionId);
	return headers;
}

// ---------------------------------------------------------------------------
// Fixed endpoint mapping (never follow row-advertised URLs)
// ---------------------------------------------------------------------------

function laneRoot(lane) {
	const root = OPENCODE_LANE_ROOTS[lane];
	if (root === undefined) throw new Error(`opencode: unknown lane: ${String(lane)}`);
	return root;
}

function protocolBase(lane, family) {
	const bases = OPENCODE_PROTOCOL_BASES[lane];
	if (bases === undefined) throw new Error(`opencode: unknown lane: ${String(lane)}`);
	if (family === "openai-chat" || family === "openai-responses") return bases.openai;
	if (family === "anthropic") return bases.anthropic;
	throw new Error(`opencode: unsupported API family: ${String(family)}`);
}

/** Keyless catalog URL for one lane. */
export function openCodeModelsUrl(lane) {
	return `${laneRoot(lane)}/v1/models`;
}

/** Go quota URL (Zen has no quota endpoint). */
export function openCodeUsageUrl() {
	return `${laneRoot("go")}/v1/usage`;
}

/**
 * Official private Console model list (key required). Read-only key
 * validity probe for `zen` registrations: 200 proves a valid key without
 * proving anything about Go.
 */
export function openCodeConsoleModelsUrl() {
	return "https://opencode.ai/console/api/v1/models";
}

/** Inference URL for one lane + family (fixed map; row URLs are ignored). */
export function openCodeInferenceUrl(lane, family) {
	const base = protocolBase(lane, family);
	if (family === "openai-chat") return `${base}/chat/completions`;
	if (family === "openai-responses") return `${base}/responses`;
	return `${base}/messages`;
}

// ---------------------------------------------------------------------------
// Models (recommended_api → prefixed rows; unsupported rows dropped)
// ---------------------------------------------------------------------------

const UPSTREAM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;

function isSupportedUpstreamId(id) {
	if (typeof id !== "string" || !UPSTREAM_ID_PATTERN.test(id)) return false;
	const lower = id.toLowerCase();
	if (lower.startsWith("text-embedding-") || lower.includes("embedding")) return false;
	if (lower.includes("systemone") || lower.includes("decision")) return false;
	if (lower.includes("interaction")) return false;
	if (lower.startsWith("muse-image-") || lower.startsWith("muse-voice-") || lower.startsWith("sam-")) return false;
	return true;
}

function normalizeModalities(input) {
	if (!Array.isArray(input)) return undefined;
	const out = [];
	for (const entry of input) {
		if (typeof entry !== "string") continue;
		const token = entry.trim().toLowerCase();
		if (token === "text" && !out.includes("text")) out.push("text");
		else if (token.startsWith("image/") && !out.includes("image")) out.push("image");
	}
	return out.length > 0 ? out : undefined;
}

function finitePositive(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

const OPENCODE_EFFORT_PATTERN = /^[a-z][a-z0-9]{0,15}$/;

/**
 * Levels one gateway row advertised under `capabilities.reasoning.effort`.
 * A missing list, or `supported:false`, publishes none — never a guessed set.
 */
export function openCodeReasoning(capabilities, ReasoningEffortId = (value) => value) {
	const reasoning = isRecord(capabilities) ? capabilities.reasoning : undefined;
	if (!isRecord(reasoning) || reasoning.supported === false || !Array.isArray(reasoning.effort)) return undefined;
	const seen = new Set();
	const efforts = [];
	for (const entry of reasoning.effort) {
		if (typeof entry !== "string" || !OPENCODE_EFFORT_PATTERN.test(entry) || seen.has(entry)) continue;
		seen.add(entry);
		efforts.push({
			id: ReasoningEffortId(entry),
			name: entry === "xhigh" ? "Extra High" : entry.charAt(0).toUpperCase() + entry.slice(1),
		});
	}
	return efforts.length === 0 ? undefined : { efforts };
}

/** The selected level, only when this model's catalog advertised it. */
export function openCodeWireEffort(intent, row) {
	if (typeof intent !== "string" || intent.length === 0) return undefined;
	const known = row?.reasoning?.efforts;
	if (!Array.isArray(known) || !known.some((effort) => effort?.id === intent)) return undefined;
	return intent;
}

/**
 * Parse one gateway `/models` row. Keeps the exact upstream
 * `recommended_api` value as `aggregatorWire` (the persisted family field
 * shared with commandcode rows); rows with any other API are dropped (never
 * exposed without a translator). Output caps are normalized to
 * `maxOutputTokens`. Row `base_url` values are deliberately ignored.
 */
export function parseOpenCodeModelEntry(entry) {
	if (!isRecord(entry)) return undefined;
	const id = nonEmptyString(entry.id);
	if (id === undefined || !isSupportedUpstreamId(id)) return undefined;
	const recommendedApi = nonEmptyString(entry.recommended_api);
	if (recommendedApi === undefined || !OPENCODE_RECOMMENDED_APIS.includes(recommendedApi)) return undefined;
	const limit = isRecord(entry.limit) ? entry.limit : undefined;
	const reasoning = openCodeReasoning(entry.capabilities);
	const chatCompat = isRecord(entry.api) && isRecord(entry.api["chat-completions"]) && isRecord(entry.api["chat-completions"].compatibility)
		? entry.api["chat-completions"].compatibility
		: undefined;
	const reasoningField = chatCompat?.reasoning_field === "reasoning_content" ? "reasoning_content" : undefined;
	return {
		id,
		aggregatorWire: recommendedApi,
		name: nonEmptyString(entry.name) ?? id,
		contextWindow: finitePositive(limit?.context),
		maxOutputTokens: finitePositive(limit?.output),
		inputModalities: normalizeModalities(entry.modalities?.input),
		...(reasoning === undefined ? {} : { reasoning }),
		...(reasoningField === undefined ? {} : { reasoningField }),
		catalogView: "lane",
	};
}

/** Parse a lane `/models` payload (`{ data: [...] }` or bare array). */
export function parseOpenCodeModels(payload) {
	const rows = isRecord(payload) && Array.isArray(payload.data)
		? payload.data
		: Array.isArray(payload)
			? payload
			: undefined;
	if (rows === undefined) throw new Error("opencode models payload has no data array");
	const models = [];
	let omitted = 0;
	const seen = new Set();
	for (const row of rows) {
		const parsed = parseOpenCodeModelEntry(row);
		if (parsed === undefined || seen.has(parsed.id)) {
			omitted += 1;
			continue;
		}
		seen.add(parsed.id);
		models.push(parsed);
	}
	return { models, omitted };
}

async function readBoundedJson(response, maxBytes, label) {
	const text = await response.text();
	if (text.length > maxBytes) throw new Error(`opencode ${label} response exceeds size bound`);
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`opencode ${label} endpoint returned invalid JSON`);
	}
}

/** Fetch one lane catalog (keyless; the key is never needed for listing). */
export async function fetchOpenCodeLaneModels(lane, fetchFn, signal) {
	if (typeof fetchFn !== "function") throw new Error("opencode models: fetchFn is required");
	const url = openCodeModelsUrl(lane);
	let response;
	try {
		response = await fetchFn(url, {
			headers: { accept: "application/json" },
			redirect: "error",
			...(signal === undefined ? {} : { signal }),
		});
	} catch (error) {
		throw new Error(`opencode ${lane} models request failed (transport)`);
	}
	if (!response.ok) {
		throw new Error(`opencode ${lane} models request failed (HTTP ${response.status})`);
	}
	const payload = await readBoundedJson(response, OPENCODE_MAX_CATALOG_BYTES, `${lane} models`);
	return parseOpenCodeModels(payload);
}

/**
 * Fetch the session's single mode lane and return picker/pool rows with
 * prefixed ids. A missing or invalid mode fails closed. Unsupported rows
 * are already dropped by the parser.
 */
export async function fetchOpenCodeModels(session, fetchFn, signal) {
	const mode = openCodeSessionMode(session);
	if (mode === undefined) throw new Error("opencode: session has no valid mode (go|zen)");
	const { models, omitted } = await fetchOpenCodeLaneModels(mode, fetchFn, signal);
	const prefixed = models.map((model) => ({ ...model, id: prefixOpenCodeLane(mode, model.id) }));
	if (prefixed.length === 0) throw new Error("opencode models endpoint returned an empty chat catalog");
	return { models: prefixed, omitted };
}

// ---------------------------------------------------------------------------
// API-key session (no OAuth exists upstream; mode is explicit, never inferred)
// ---------------------------------------------------------------------------

function maskedKeyLabel(apiKey) {
	const tail = apiKey.length >= 4 ? apiKey.slice(-4) : apiKey;
	return `API Key (…${tail})`;
}

/** Largest Console model-list body accepted during `zen` validation. */
export const OPENCODE_MAX_CONSOLE_LIST_BYTES = 32 * 1024 * 1024;

/**
 * Register a raw Console key under an explicit mandatory `mode`.
 * The session carries ONLY that mode; a missing or invalid mode throws
 * (fail closed). Validation is read-only and mode-specific, proving only
 * what each probe can prove without consuming inference quota:
 * - `go`: `GET {goRoot}/v1/usage`. 200 proves the Go entitlement; 401
 *   rejects the key; 403 (or any other failure) rejects the registration —
 *   it is never converted into a `zen` session.
 * - `zen`: official private `GET /console/api/v1/models` (key required).
 *   200 proves a valid key (it proves nothing about balance — billing
 *   problems surface at inference time); 401 rejects the key; 403 rejects
 *   (the key lacks Models › Read). Go entitlement is never consulted here.
 */
export async function createOpenCodeApiKeySession(rawApiKey, rawLabel, mode, fetchFn, signal) {
	if (mode !== "go" && mode !== "zen") {
		throw new Error("opencode: registration requires an explicit mode (go|zen)");
	}
	const apiKey = typeof rawApiKey === "string" ? rawApiKey.trim() : "";
	if (apiKey.length === 0 || /[\s\u0000-\u001f\u007f]/.test(apiKey)) {
		throw new Error("opencode: API key must be a non-empty string without whitespace or control characters");
	}
	const label = nonEmptyString(rawLabel);
	if (label !== undefined && (label.length > 80 || /[\u0000-\u001f\u007f]/.test(label))) {
		throw new Error("opencode: account label must be a single line of at most 80 characters");
	}
	if (typeof fetchFn !== "function") throw new Error("opencode: fetchFn is required");
	if (mode === "go") {
		const response = await fetchFn(openCodeUsageUrl(), {
			headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
			redirect: "error",
			...(signal === undefined ? {} : { signal }),
		});
		if (response.status === 401) {
			throw new Error("opencode: API key was rejected (HTTP 401); check the key and try again");
		}
		if (!response.ok) {
			throw new Error(
				`opencode: this key has no Go subscription (HTTP ${response.status}); register it as zen or subscribe`,
			);
		}
		return {
			accessToken: apiKey,
			authMode: "api_key",
			account: label ?? maskedKeyLabel(apiKey),
			mode: "go",
		};
	}
	const response = await fetchFn(openCodeConsoleModelsUrl(), {
		headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
		redirect: "error",
		...(signal === undefined ? {} : { signal }),
	});
	if (response.status === 401) {
		throw new Error("opencode: API key was rejected (HTTP 401); check the key and try again");
	}
	if (response.status === 403) {
		throw new Error("opencode: this key cannot list Console models (it needs Models › Read); check the key permissions and try again");
	}
	if (!response.ok) {
		throw new Error(`opencode: key validation failed (HTTP ${response.status})`);
	}
	const payload = await readBoundedJson(response, OPENCODE_MAX_CONSOLE_LIST_BYTES, "console models");
	if (!isRecord(payload)) {
		throw new Error("opencode: Console models endpoint returned an invalid payload");
	}
	return {
		accessToken: apiKey,
		authMode: "api_key",
		account: label ?? maskedKeyLabel(apiKey),
		mode: "zen",
	};
}

// ---------------------------------------------------------------------------
// Quota (Go windows; Zen reports unsupported). Per account, go/-scoped.
// ---------------------------------------------------------------------------

function parseOpenCodeWindow(value, kind, durationMs) {
	if (!isRecord(value)) return undefined;
	const status = value.status === "rate-limited" ? "rate-limited" : "ok";
	// A rate-limited window without percent is exhausted by definition;
	// an ok window without percent carries no information and is dropped.
	const percent = status === "rate-limited" && clampPercent(value.percent) === undefined
		? 100
		: clampPercent(value.percent);
	if (percent === undefined) return undefined;
	const resetsAt = typeof value.resetsAt === "string" && value.resetsAt.length > 0 && !Number.isNaN(Date.parse(value.resetsAt))
		? Date.parse(value.resetsAt)
		: undefined;
	return {
		kind,
		usedPercent: percent,
		durationMs,
		...(resetsAt === undefined ? {} : { resetsAt }),
		scope: "go/",
	};
}

/**
 * Parse a Go `/usage` payload into the toolkit `ProviderUsage` shape
 * (`kind: session|weekly|monthly`, numeric `usedPercent`). Windows carry
 * `scope: "go/"` so quota constrains `go/*` rows only and never parks
 * `zen/*` pay-as-you-go rows. A missing window is skipped while the others
 * are shown; a payload with no usable window at all throws instead of
 * becoming zeros.
 */
export function parseOpenCodeUsage(payload) {
	if (!isRecord(payload) || !isRecord(payload.usage)) {
		throw new Error("opencode usage payload has no usage object");
	}
	const windows = [
		parseOpenCodeWindow(payload.usage.rolling, "session", 5 * 3600 * 1000),
		parseOpenCodeWindow(payload.usage.weekly, "weekly", 7 * 86400 * 1000),
		parseOpenCodeWindow(payload.usage.monthly, "monthly", 30 * 86400 * 1000),
	].filter((window) => window !== undefined);
	if (windows.length === 0) {
		throw new Error("opencode usage payload has no usable quota windows");
	}
	return { supported: true, windows };
}

/**
 * Fetch Go quota for one account in mode `go` (per account, not per lane).
 * `zen` sessions resolve `{ supported: false }` with no network (Zen never
 * queries Go). A 403 with an entitlement message means a valid key without
 * Go → `{ supported: false }` (the key itself stays valid for `zen` use).
 * A 401 throws: the key itself is invalid. A missing/invalid mode throws
 * (fail closed).
 */
export async function fetchOpenCodeUsage(session, fetchFn, signal) {
	const mode = openCodeSessionMode(session);
	if (mode === "zen") return { supported: false };
	if (mode !== "go") {
		const error = new Error("opencode: session has no valid mode (go|zen)");
		error.code = "INVALID_CREDENTIAL";
		throw error;
	}
	if (!isRecord(session) || typeof session.accessToken !== "string" || session.accessToken.length === 0) {
		const error = new Error("opencode: missing API key for usage lookup");
		error.code = "INVALID_CREDENTIAL";
		throw error;
	}
	if (typeof fetchFn !== "function") throw new Error("opencode usage: fetchFn is required");
	let response;
	try {
		response = await fetchFn(openCodeUsageUrl(), {
			headers: { accept: "application/json", authorization: `Bearer ${session.accessToken}` },
			redirect: "error",
			...(signal === undefined ? {} : { signal }),
		});
	} catch (error) {
		throw new Error(`opencode usage request failed (transport)`);
	}
	if (response.status === 401) {
		const error = new Error("opencode usage: API key was rejected (HTTP 401)");
		error.code = "INVALID_CREDENTIAL";
		throw error;
	}
	if (response.status === 403) {
		const text = await response.text().catch(() => "");
		if (/entitlement|subscription|go subscription/i.test(text)) return { supported: false };
		throw new Error(`opencode usage failed (HTTP 403)`);
	}
	if (!response.ok) throw new Error(`opencode usage failed (HTTP ${response.status})`);
	return parseOpenCodeUsage(await readBoundedJson(response, OPENCODE_MAX_USAGE_BYTES, "usage"));
}

// ---------------------------------------------------------------------------
// Failures (pure; never include key material)
// ---------------------------------------------------------------------------

/**
 * Map an inference failure to a stable code. 403 with an entitlement
 * message is account-shaped but must NOT drop the session (the Zen lane on
 * the same key still serves), so it surfaces as SUBSCRIPTION_REQUIRED and
 * the pool rethrows it instead of parking the account.
 */
export function classifyOpenCodeFailure(status, bodyText = "") {
	const text = typeof bodyText === "string" ? bodyText : "";
	if (status === 401) return "INVALID_CREDENTIAL";
	if (status === 403) {
		if (/entitlement|subscription|go subscription/i.test(text)) return "SUBSCRIPTION_REQUIRED";
		if (/free-tier|from within|other clients/i.test(text)) return "CLIENT_RESTRICTED";
		return "FORBIDDEN";
	}
	if (status === 429) return "RATE_LIMIT";
	if (status === 408 || status === 504) return "TIMEOUT";
	if (status !== undefined && status >= 500) return "SERVER";
	return "REQUEST";
}

/**
 * The gateway's own structured reason for a failed request, bounded and
 * redacted. A 400 that only says "failed" costs hours; `invalid_request_error`
 * plus the validator's sentence is what makes it actionable. Credential-shaped
 * tokens are stripped so nothing sensitive reaches a log or the turn banner.
 */
export function openCodeErrorReason(bodyText) {
	if (typeof bodyText !== "string" || bodyText.length === 0) return undefined;
	let payload;
	try {
		payload = JSON.parse(bodyText);
	} catch {
		return undefined;
	}
	if (!isRecord(payload)) return undefined;
	const nested = isRecord(payload.error) ? payload.error : undefined;
	const pick = (field) => {
		const value = nested?.[field] ?? payload[field];
		return typeof value === "string" && value.length > 0 ? value : undefined;
	};
	const type = pick("type") ?? pick("code");
	const message = pick("message");
	if (type === undefined && message === undefined) return undefined;
	const redact = (text) => text
		.replace(/\b(?:oc_sk|sk|pk)[-_][A-Za-z0-9_-]{6,}/gu, "[redacted]")
		.replace(/\bBearer\s+\S+/giu, "Bearer [redacted]")
		.slice(0, 240);
	const parts = [type, message].filter((part) => part !== undefined).map(redact);
	const param = pick("param");
	if (param !== undefined) parts.push(`param=${redact(param)}`);
	return parts.length === 0 ? undefined : parts.join(": ");
}

/** `Retry-After` delay in ms, capped; reads headers then numeric body fields. */export function openCodeRetryAfterMs({ headers, body } = {}) {
	const pick = (value) => {
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
		return Math.min(Math.floor(value * 1000), 120_000);
	};
	const get = (name) => {
		if (headers !== null && typeof headers === "object" && typeof headers.get === "function") {
			return headers.get(name) ?? headers.get(name.toLowerCase());
		}
		if (isRecord(headers)) return headers[name] ?? headers[name.toLowerCase()];
		return undefined;
	};
	const header = get("retry-after");
	if (typeof header === "string" && header.trim().length > 0) {
		const seconds = Number(header.trim());
		if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0) * 1000, 120_000);
		const date = Date.parse(header.trim());
		if (!Number.isNaN(date)) return Math.max(Math.min(date - Date.now(), 120_000), 0);
	}
	if (isRecord(body)) {
		for (const field of OPENCODE_RESET_FIELDS) {
			const ms = pick(body[field]);
			if (ms !== undefined) return ms;
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Adapter (subclass of the shared aggregator base: only streamCore + wire)
// ---------------------------------------------------------------------------

/**
 * Build the OpenCode adapter class. `deps` is the exact dependency set the
 * host injects for Muse (plus optional chat/anthropic translators to unlock
 * those families — rows without an available translator are never exposed).
 * The shared aggregator base comes from `deps.createAggregatorAdapterClass`
 * (same as commandcode) with a fallback to the in-repo import.
 * Pool/account-preferences/rotation wiring stays with the host; this module
 * never retries another account or another origin after output starts — or
 * at all: one pinned lane + origin per attempt. Failure bodies are never
 * propagated: errors carry a sanitized message plus status/Retry-After only.
 */
export function createOpenCodeAdapterClass(deps = {}) {
	const {
		LlmError,
		EMPTY_RESPONSE_CODE,
		idleWatchdog,
		mapFetchFailure,
		proxiedFetch,
		resolveImages,
		attributionHeaders,
		streamResponses,
		toResponsesInput,
		toResponsesTools,
		reconcileResponsesInputToolCalls,
		streamChatCompletions,
		toChatMessages,
		toChatTools,
		streamAnthropic,
		toAnthropicMessages,
		toAnthropicSystem,
		toAnthropicTools,
	} = deps;

	const createBase = typeof deps.createAggregatorAdapterClass === "function"
		? deps.createAggregatorAdapterClass
		: createAggregatorAdapterClass;
	const Base = createBase(deps, {
		name: OPENCODE_DISPLAY_NAME,
		contextWindow: OPENCODE_FALLBACK_CONTEXT_WINDOW,
		maxTokens: OPENCODE_DEFAULT_MAX_TOKENS,
		fetchModels: (session, fetchFn, signal) => fetchOpenCodeModels(session, fetchFn, signal)
			.then((result) => result.models.filter((model) => availableTranslator(openCodeFamilyOf(model.aggregatorWire)) !== undefined)),
		acceptsModel: acceptsOpenCodeModel,
	});

	const availableTranslator = (family) => {
		if (family === "openai-responses" && typeof streamResponses === "function"
			&& typeof toResponsesInput === "function" && typeof toResponsesTools === "function") {
			return "responses";
		}
		if (family === "openai-chat" && typeof streamChatCompletions === "function"
			&& typeof toChatMessages === "function" && typeof toChatTools === "function") {
			return "chat";
		}
		if (family === "anthropic" && typeof streamAnthropic === "function"
			&& typeof toAnthropicMessages === "function" && typeof toAnthropicSystem === "function"
			&& typeof toAnthropicTools === "function") {
			return "anthropic";
		}
		return undefined;
	};

	/**
	 * Sanitized HTTP failure: stable code + status + the endpoint's own
	 * Retry-After for the pool, plus the gateway's own structured reason so a
	 * rejected request is diagnosable. Only the error type and a bounded,
	 * redacted message survive; the payload itself is never echoed.
	 */
	const sanitizedHttpError = (status, headers, detail) => {
		const kind = classifyOpenCodeFailure(status, "");
		const code = kind === "RATE_LIMIT" ? "RATE_LIMIT" : kind === "TIMEOUT" ? "TIMEOUT" : kind === "SERVER" ? "SERVER" : "REQUEST";
		const retryAfterMs = openCodeRetryAfterMs({ headers });
		const ErrorCtor2 = typeof LlmError === "function" ? LlmError : Error;
		return new ErrorCtor2(`opencode API failed (HTTP ${status})${detail === undefined ? "" : `: ${detail}`}`, code, {
			status,
			...(retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs }),
		});
	};

	return class OpenCodeAdapter extends Base {
		/** One lane-catalog fetch per account when a saved catalog predates effort lists. */
		async entries(account, signal, preferCached) {
			const rows = await super.entries(account, signal, preferCached);
			if (this.laneCatalogSeen?.has(account) || rows.length === 0 || rows.every((row) => row.catalogView === "lane")) return rows;
			this.laneCatalogSeen ??= new Set();
			this.laneCatalogSeen.add(account);
			this.catalogFor(account).invalidate();
			return super.entries(account, signal, false);
		}

		requestHeaders(session, sessionId) {
			const extra = typeof attributionHeaders === "function" ? attributionHeaders() : {};
			return {
				...buildOpenCodeHeaders({ apiKey: session.accessToken, sessionId }),
				accept: "text/event-stream",
				"content-type": "application/json",
				...extra,
			};
		}

		async modelRow(prefixedId, account, signal) {
			try {
				return await this.findModel(account, prefixedId, signal);
			} catch {
				return undefined;
			}
		}

		async familyOfRow(row, prefixedId, account, signal) {
			let wire = isRecord(row) ? row.aggregatorWire ?? row.api : undefined;
			if (wire === undefined) {
				// Persisted snapshots predating the `aggregatorWire` field:
				// re-resolve live (keyless) instead of guessing the family.
				const session = await this.options.tokens.session(account);
				const live = await fetchOpenCodeModels(
					session,
					this.options.fetchFn ?? proxiedFetch,
					signal,
				).catch(() => undefined);
				wire = live?.models.find((entry) => entry.id === prefixedId)?.aggregatorWire;
			}
			const family = typeof wire === "string" ? openCodeFamilyOf(wire) : undefined;
			if (family === undefined) {
				const error = typeof LlmError === "function"
					? new LlmError(`opencode model has no supported API family`, "UNSUPPORTED")
					: new Error(`opencode model has no supported API family`);
				throw error;
			}
			if (availableTranslator(family) === undefined) {
				const error = typeof LlmError === "function"
					? new LlmError(`opencode API family "${family}" has no stream translator`, "UNSUPPORTED")
					: new Error(`opencode API family "${family}" has no stream translator`);
				throw error;
			}
			return family;
		}

		async resolveFamily(prefixedId, account, signal) {
			return this.familyOfRow(await this.modelRow(prefixedId, account, signal), prefixedId, account, signal);
		}

		async buildChatBody(options, signal, effort, row) {
			const messages = typeof resolveImages === "function"
				? await resolveImages(options.messages, this.options.resolveAttachments?.(), signal)
				: options.messages;
			const chatOptions = row?.reasoningField === "reasoning_content" ? { reasoningField: "reasoning_content" } : undefined;
			return {
				model: stripOpenCodeLane(options.model).id,
				messages: normalizeOpenCodeChatMessages(toChatMessages(messages, options.system, chatOptions)),
				...(options.tools !== undefined && options.tools.length > 0
					? { tools: toChatTools(options.tools), tool_choice: "auto" }
					: {}),
				...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
				...(effort === undefined ? {} : { reasoning_effort: effort }),
				stream: true,
				stream_options: { include_usage: true },
			};
		}

		async buildResponsesBody(options, signal, effort) {
			const messages = typeof resolveImages === "function"
				? await resolveImages(options.messages, this.options.resolveAttachments?.(), signal)
				: options.messages;
			const converted = toResponsesInput(messages, options.system, undefined, { provider: options.provider, model: options.model });
			const normalized = normalizeOpenCodeCallIds(converted.input);
			const input = typeof reconcileResponsesInputToolCalls === "function"
				? reconcileResponsesInputToolCalls(normalized)
				: normalized;
			const cacheKey = clampOpenCodeCacheKey(options.sessionId);
			return {
				model: stripOpenCodeLane(options.model).id,
				...(converted.instructions === undefined ? {} : { instructions: converted.instructions }),
				input,
				...(options.tools !== undefined && options.tools.length > 0
					? { tools: toResponsesTools(options.tools, { strict: false }), tool_choice: "auto", parallel_tool_calls: true }
					: {}),
				...(options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
				...(effort === undefined ? {} : { reasoning: { effort, summary: "auto" } }),
				include: ["reasoning.encrypted_content"],
				...(cacheKey === undefined ? {} : { prompt_cache_key: cacheKey }),
				store: false,
				stream: true,
			};
		}

		async buildAnthropicBody(options, signal, effort) {
			const messages = typeof resolveImages === "function"
				? await resolveImages(options.messages, this.options.resolveAttachments?.(), signal)
				: options.messages;
			// Anthropic requires max_tokens and takes system always (the
			// translator folds the explicit prompt plus leading system-role
			// messages into the system array).
			return {
				model: stripOpenCodeLane(options.model).id,
				system: toAnthropicSystem(options.system, messages),
				messages: toAnthropicMessages(messages),
				...(options.tools !== undefined && options.tools.length > 0 ? { tools: toAnthropicTools(options.tools) } : {}),
				max_tokens: options.maxTokens ?? OPENCODE_DEFAULT_MAX_TOKENS,
				...(effort === undefined ? {} : { output_config: { effort } }),
				stream: true,
			};
		}

		async *streamCore(options, account) {
			const ErrorCtor = typeof LlmError === "function" ? LlmError : Error;
			const watchdog = typeof idleWatchdog === "function"
				? idleWatchdog(options.signal, this.options.streamIdleTimeoutMs)
				: { signal: options.signal, pulse() {}, stop() {} };
			const fetchFn = this.options.fetchFn ?? proxiedFetch;
			if (typeof fetchFn !== "function") throw new Error("opencode: no fetch transport available");
			try {
				const session = await this.options.tokens.session(account);
				const { lane } = stripOpenCodeLane(options.model);
				const row = await this.modelRow(options.model, account, watchdog.signal);
			const family = await this.familyOfRow(row, options.model, account, watchdog.signal);
			const effort = openCodeWireEffort(options.reasoningEffort, row);
				const translator = availableTranslator(family);
				const url = openCodeInferenceUrl(lane, family);
				const body = translator === "chat"
					? await this.buildChatBody(options, watchdog.signal, effort, row)
					: translator === "anthropic"
						? await this.buildAnthropicBody(options, watchdog.signal, effort)
						: await this.buildResponsesBody(options, watchdog.signal, effort);
				// Single attempt on a pinned lane + origin. API keys cannot be
				// refreshed, so a 401 is terminal (no refresh retry, no lane
				// switch, never another origin after this failure).
				const response = await fetchFn(url, {
					method: "POST",
					headers: this.requestHeaders(session, options.sessionId),
					body: JSON.stringify(body),
					redirect: "error",
					signal: watchdog.signal,
				});
				if (response.status === 401 || response.status === 403) {
					const text = await response.text().catch(() => "");
					const kind = classifyOpenCodeFailure(response.status, text);
					if (kind === "INVALID_CREDENTIAL") {
						throw new ErrorCtor("opencode login expired or was revoked; sign in again", "INVALID_CREDENTIAL", { status: response.status });
					}
					if (kind === "SUBSCRIPTION_REQUIRED") {
						throw new ErrorCtor("OpenCode Go subscription required for this model; use a zen/ model or subscribe", "SUBSCRIPTION_REQUIRED", { status: response.status });
					}
					throw new ErrorCtor(`opencode request forbidden (HTTP ${response.status})`, "FORBIDDEN", { status: response.status });
				}
				if (!response.ok) {
					const text = await response.text().catch(() => "");
					throw sanitizedHttpError(response.status, response.headers, openCodeErrorReason(text));
				}
				if (response.body === null || response.body === undefined) {
					throw new ErrorCtor("opencode API returned no response body", typeof EMPTY_RESPONSE_CODE === "string" ? EMPTY_RESPONSE_CODE : "EMPTY_RESPONSE");
				}
				const pulse = () => watchdog.pulse?.();
				const rawStream = translator === "chat"
					? streamChatCompletions(response.body, pulse)
					: translator === "anthropic"
						? streamAnthropic(response.body, pulse, undefined)
						: streamResponses(response.body, pulse);
				yield* observeUsage(rawStream, {
					sink: this.options.onMetrics,
					provider: "opencode",
					options,
					delegated: this.options.isDelegated?.(options.sessionId) === true,
				});
			} catch (error) {
				if (typeof mapFetchFailure === "function") throw mapFetchFailure("opencode API", error, watchdog, options.signal);
				throw error;
			} finally {
				watchdog.stop?.();
			}
		}
	};
}
