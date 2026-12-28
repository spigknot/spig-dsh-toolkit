/**
 * OpenGateway provider (catalog + inference) — independent module.
 *
 * Official data plane: `https://apis.opengateway.ai/v1` (docs:
 * https://opengateway.ai/docs/reference/guides/overview). Authentication is
 * an OpenGateway API key as `Authorization: Bearer <key>`.
 *
 * `GET /v1/models` is public upstream, but a restricted key sees only its
 * allowlist. This module deliberately authenticates the catalog request so
 * discovery reflects exactly the models the session may use. Catalog rows are
 * canonical `creator/model` ids (`owned_by` matches the creator); ids are
 * never stripped, prefixed or rewritten.
 *
 * Real catalog fields consumed here: `id`, `owned_by`, `status`, `endpoints`,
 * `modalities`, `context_window`, `max_output_tokens`, `pricing`, `reasoning`.
 * Retired/inactive rows and rows without a text-generation endpoint are
 * dropped before reaching the picker. `deprecated` rows stay visible while the
 * gateway still serves them. The supported wire family is derived only from
 * the catalog `endpoints` array (no provider-name heuristics):
 *
 * - `chat_completions` → `chat-completions`
 * - `responses`        → `responses`
 * - `messages`         → `messages`
 *
 * Inference dispatches through the shared aggregator base (accounts, catalogs,
 * resolve, retries) and reuses the host's existing translators injected via
 * `deps`, exactly like the OpenCode/CommandCode adapters. No network at import
 * time; tests inject a fake `fetchFn`. No secrets are stored or logged here.
 */

import { createAggregatorAdapterClass } from "./aggregator-adapter.js";
import { OPENGATEWAY_API_BASE } from "./opengateway-account.js";
import { observeUsage } from "./usage-observer.js";

export { OPENGATEWAY_API_BASE };

// ---------------------------------------------------------------------------
// Identity, fixed origin and limits
// ---------------------------------------------------------------------------

/** Internal provider id (pool/catalog/store); LLM route stays `spig-opengateway`. */
export const OPENGATEWAY_INTERNAL_PROVIDER = "opengateway";
export const OPENGATEWAY_LLM_ROUTE = "spig-opengateway";
export const OPENGATEWAY_DISPLAY_NAME = "OpenGateway";

export const OPENGATEWAY_MODELS_PATH = "/models";
export const OPENGATEWAY_CHAT_PATH = "/chat/completions";
export const OPENGATEWAY_RESPONSES_PATH = "/responses";
export const OPENGATEWAY_MESSAGES_PATH = "/messages";

/** API keys do not expire: no proactive re-mint, refresh on demand/401 only. */
export const OPENGATEWAY_PREEMPT_MS = 0;

/**
 * Messages requires `max_tokens`, unlike Chat/Responses where omission lets
 * the model choose. This conservative protocol fallback is used only when both
 * the caller and the catalog omit an output cap, and never above the real
 * catalog context window.
 */
export const OPENGATEWAY_MESSAGES_DEFAULT_MAX_TOKENS = 4096;

/** Absolute cap for one catalog body. */
export const OPENGATEWAY_MAX_CATALOG_BYTES = 8 * 1024 * 1024;

/** Body fields that may name a rate-limit reset (mirrors the toolkit reader). */
export const OPENGATEWAY_RESET_FIELDS = ["retry_after", "retry_after_seconds", "resets_at", "reset_at"];

/** Wire families exposed by this adapter, in dispatch-preference order. */
export const OPENGATEWAY_WIRES = ["chat-completions", "responses", "messages"];

const OPEN_GATEWAY_EFFORT_PATTERN = /^[a-z][a-z0-9]{0,15}$/;
const OPEN_GATEWAY_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:+~-]*$/;

// ---------------------------------------------------------------------------
// Small pure helpers (no I/O, no secrets in output)
// ---------------------------------------------------------------------------

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function finitePositive(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** Wire persisted per catalog row for one catalog `endpoints` value. */
function wireForEndpoint(endpoint) {
	if (endpoint === "chat_completions") return "chat-completions";
	if (endpoint === "responses") return "responses";
	if (endpoint === "messages") return "messages";
	return undefined;
}

/**
 * Supported wires from a catalog `endpoints` array, de-duplicated and in
 * dispatch-preference order (`chat_completions` → `responses` → `messages`).
 * Unknown/non-text endpoints are ignored; the raw `endpoints` array is kept
 * separately on the row for observability.
 */
export function openGatewayWiresFor(endpoints) {
	const present = new Set();
	if (Array.isArray(endpoints)) {
		for (const endpoint of endpoints) {
			const wire = typeof endpoint === "string" ? wireForEndpoint(endpoint) : undefined;
			if (wire !== undefined) present.add(wire);
		}
	}
	return OPENGATEWAY_WIRES.filter((wire) => present.has(wire));
}

/** First supported wire for one catalog row, or undefined when none qualifies. */
export function openGatewayWireFor(endpoints) {
	return openGatewayWiresFor(endpoints)[0];
}

/** Internal translator family for one persisted wire. */
export function openGatewayFamilyOf(wire) {
	if (wire === "chat-completions") return "openai-chat";
	if (wire === "responses") return "openai-responses";
	if (wire === "messages") return "anthropic";
	return undefined;
}

/** Fixed catalog URL (the request still carries the allowlisting key). */
export function openGatewayModelsUrl() {
	return `${OPENGATEWAY_API_BASE}${OPENGATEWAY_MODELS_PATH}`;
}

/** Fixed inference URL for one supported wire family (row URLs are ignored). */
export function openGatewayInferenceUrl(wire) {
	if (wire === "chat-completions") return `${OPENGATEWAY_API_BASE}${OPENGATEWAY_CHAT_PATH}`;
	if (wire === "responses") return `${OPENGATEWAY_API_BASE}${OPENGATEWAY_RESPONSES_PATH}`;
	if (wire === "messages") return `${OPENGATEWAY_API_BASE}${OPENGATEWAY_MESSAGES_PATH}`;
	throw new Error(`opengateway: unsupported API family: ${String(wire)}`);
}

/** Authorization + protocol headers for one attempt (key stays in the map). */
export function buildOpenGatewayHeaders({ apiKey, wire } = {}) {
	if (typeof apiKey !== "string" || apiKey.length === 0) {
		throw new Error("opengateway: missing API key for request headers");
	}
	return {
		authorization: `Bearer ${apiKey}`,
		accept: "text/event-stream",
		"content-type": "application/json",
		...(wire === "messages" ? { "anthropic-version": "2023-06-01" } : {}),
	};
}

/** Reasoning metadata helper mirroring the repo's never-guess policy. */
export function openGatewayReasoning(raw, ReasoningEffortId = (value) => value) {
	if (!isRecord(raw)) return undefined;
	const seen = new Set();
	const efforts = [];
	const add = (entry) => {
		if (typeof entry !== "string" || !OPEN_GATEWAY_EFFORT_PATTERN.test(entry) || seen.has(entry)) return;
		seen.add(entry);
		efforts.push({
			id: ReasoningEffortId(entry),
			name: entry === "xhigh" ? "Extra High" : entry.charAt(0).toUpperCase() + entry.slice(1),
		});
	};
	if (Array.isArray(raw.supported_efforts)) {
		for (const entry of raw.supported_efforts) add(entry);
	} else if (raw.supported_efforts === null || raw.supported_efforts === undefined) {
		// No published allowlist: expose only the explicitly declared default
		// instead of inventing the full provider ladder.
		add(nonEmptyString(raw.default_effort));
	}
	if (efforts.length === 0) return undefined;
	const defaultEffort = nonEmptyString(raw.default_effort);
	return {
		efforts,
		...(defaultEffort !== undefined && seen.has(defaultEffort) ? { defaultEffort: ReasoningEffortId(defaultEffort) } : {}),
	};
}

/** The selected level, only when this model's catalog advertised it. */
export function openGatewayWireEffort(intent, row, wire = row?.aggregatorWire) {
	if (typeof intent !== "string" || intent.length === 0) return undefined;
	const known = row?.reasoning?.efforts;
	if (!Array.isArray(known) || !known.some((effort) => effort?.id === intent)) return undefined;
	// Messages/Anthropic has no "disabled reasoning" effort level.
	if (wire === "messages" && (intent === "none" || intent === "off")) return undefined;
	if (Object.hasOwn(row.effortMap ?? {}, intent)) return row.effortMap[intent] ?? undefined;
	return intent;
}

/**
 * Parse one authenticated `/models` row. The exact `creator/model` id is kept;
 * rows with a mismatched `owned_by`, no servable text endpoint, or a
 * retired/inactive/unknown status are dropped. Pricing is preserved verbatim
 * (the catalog reports USD-per-token strings and its own schedule metadata).
 */
export function parseOpenGatewayModelEntry(entry) {
	if (!isRecord(entry)) return undefined;
	const id = typeof entry.id === "string" ? entry.id : undefined;
	if (id === undefined || id.length === 0 || id.trim() !== id || !OPEN_GATEWAY_MODEL_ID_PATTERN.test(id)) return undefined;
	const ownedBy = nonEmptyString(entry.owned_by);
	if (ownedBy !== undefined && id.slice(0, id.indexOf("/")) !== ownedBy) return undefined;
	const rawStatus = typeof entry.status === "string" ? entry.status.trim().toLowerCase() : undefined;
	if (rawStatus !== undefined && rawStatus !== "active" && rawStatus !== "deprecated") return undefined;
	const endpoints = Array.isArray(entry.endpoints)
		? entry.endpoints.filter((endpoint) => typeof endpoint === "string")
		: [];
	const wires = openGatewayWiresFor(endpoints);
	if (wires.length === 0) return undefined;
	const modalities = isRecord(entry.modalities) ? entry.modalities : undefined;
	const input = Array.isArray(modalities?.input) ? modalities.input : [];
	const contextWindow = finitePositive(entry.context_window);
	const publishedMax = finitePositive(entry.max_output_tokens);
	const pricing = isRecord(entry.pricing) ? entry.pricing : undefined;
	const reasoning = openGatewayReasoning(entry.reasoning);
	return {
		id,
		name: nonEmptyString(entry.name) ?? id,
		ownedBy,
		status: rawStatus,
		endpoints,
		...(modalities === undefined ? {} : { modalities }),
		inputModalities: input.includes("image") ? ["text", "image"] : ["text"],
		...(contextWindow === undefined ? {} : { contextWindow }),
		...(publishedMax === undefined
			? {}
			: { maxOutputTokens: contextWindow === undefined ? publishedMax : Math.min(contextWindow, publishedMax) }),
		...(pricing === undefined ? {} : { pricing }),
		...(reasoning === undefined ? {} : { reasoning }),
		...(Array.isArray(entry.reasoning?.supported_efforts) ? { explicitGatewayEfforts: true } : {}),
		aggregatorWire: wires[0],
		catalogView: "client",
	};
}

/** Parse a `/models` payload (`{ object: "list", data: [...] }` or bare array). */
export function parseOpenGatewayModels(payload) {
	const rows = isRecord(payload) && Array.isArray(payload.data)
		? payload.data
		: Array.isArray(payload)
			? payload
			: undefined;
	if (rows === undefined) throw new Error("opengateway models payload has no data array");
	const models = [];
	let omitted = 0;
	const seen = new Set();
	for (const row of rows) {
		const parsed = parseOpenGatewayModelEntry(row);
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
	if (text.length > maxBytes) throw new Error(`opengateway ${label} response exceeds size bound`);
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`opengateway ${label} endpoint returned invalid JSON`);
	}
}

/**
 * Fetch the session's allowlisted catalog with its API key and return picker
 * rows. The exact upstream id is preserved; non-chat/retired rows have already
 * been dropped by the parser. Throws when no chat row survives.
 */
export async function fetchOpenGatewayModels(session, fetchFn, signal) {
	const apiKey = isRecord(session) ? session.accessToken : undefined;
	if (typeof apiKey !== "string" || apiKey.length === 0) {
		throw new Error("opengateway: session has no API access token for model catalog");
	}
	if (typeof fetchFn !== "function") throw new Error("opengateway models: fetchFn is required");
	let response;
	try {
		response = await fetchFn(openGatewayModelsUrl(), {
			headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
			redirect: "error",
			...(signal === undefined ? {} : { signal }),
		});
	} catch (error) {
		if (signal?.aborted === true || error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
		throw new Error("opengateway models request failed (transport)");
	}
	if (!response.ok) {
		throw new Error(`opengateway models request failed (HTTP ${response.status})`);
	}
	const payload = await readBoundedJson(response, OPENGATEWAY_MAX_CATALOG_BYTES, "models");
	const { models } = parseOpenGatewayModels(payload);
	if (models.length === 0) throw new Error("opengateway models endpoint returned an empty chat catalog");
	return models;
}

// ---------------------------------------------------------------------------
// Failures (pure; never include key material)
// ---------------------------------------------------------------------------

function openGatewayErrorFields(bodyText) {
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
	return {
		type: pick("type"),
		code: pick("code"),
		message: pick("message"),
		param: pick("param"),
	};
}

/**
 * Stable failure code from the documented OpenGateway envelopes. A 401 with
 * `model_access_denied` is an allowlist problem, not a dead key, so it stays
 * distinct from `invalid_api_key`; 429 `budget_exceeded` is quota, not a
 * provider rate limit.
 */
export function classifyOpenGatewayFailure(status, bodyText = "") {
	const fields = openGatewayErrorFields(bodyText);
	const code = fields?.code;
	if (status === 401) return code === "model_access_denied" ? "FORBIDDEN" : "INVALID_CREDENTIAL";
	if (status === 402) return "QUOTA";
	if (status === 403) return "FORBIDDEN";
	if (status === 429) return code === "budget_exceeded" ? "QUOTA" : "RATE_LIMIT";
	if (status === 408 || status === 504) return "TIMEOUT";
	if (typeof status === "number" && status >= 500) return "SERVER";
	return "REQUEST";
}

/**
 * The gateway's own structured reason for a failed request, bounded and
 * redacted. Only the error type/code, message and param survive; the payload
 * itself and unknown fields are never echoed. When `secret` is supplied (the
 * live session key), every literal/URL-encoded occurrence is redacted too.
 */
export function openGatewayErrorReason(bodyText, secret) {
	const fields = openGatewayErrorFields(bodyText);
	if (fields === undefined) return undefined;
	const type = fields.type ?? fields.code;
	const message = fields.message;
	if (type === undefined && message === undefined) return undefined;
	const redact = (text) => {
		let out = text;
		if (typeof secret === "string" && secret.length > 0) {
			out = out.split(secret).join("[redacted]");
			const encoded = encodeURIComponent(secret);
			if (encoded !== secret) out = out.split(encoded).join("[redacted]");
		}
		return out
			.replace(/\b(?:og|sk|pk)[-_][A-Za-z0-9_-]{6,}/gu, "[redacted]")
			.replace(/\bBearer\s+\S+/giu, "Bearer [redacted]")
			.slice(0, 240);
	};
	const parts = [type, message].filter((part) => part !== undefined).map(redact);
	if (fields.param !== undefined) parts.push(`param=${redact(fields.param)}`);
	return parts.length === 0 ? undefined : parts.join(": ");
}

/** `Retry-After` delay in ms, capped; reads headers then numeric body fields. */
export function openGatewayRetryAfterMs({ headers, body } = {}) {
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
	if (typeof body === "string") {
		try {
			body = JSON.parse(body);
		} catch {
			body = undefined;
		}
	}
	if (isRecord(body)) {
		for (const field of OPENGATEWAY_RESET_FIELDS) {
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
 * Build the OpenGateway adapter class. `deps` is the exact set the host
 * injects for OpenCode/CommandCode (`aggregatorTranslatorDeps`); the shared
 * base comes from `deps.createAggregatorAdapterClass` when provided, else the
 * in-repo import. Only families whose translators are available are exposed.
 */
export function createOpenGatewayAdapterClass(deps = {}) {
	const {
		LlmError,
		EMPTY_RESPONSE_CODE,
		QUOTA_EXCEEDED_CODE,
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

	const quotaCode = typeof QUOTA_EXCEEDED_CODE === "string" && QUOTA_EXCEEDED_CODE.length > 0
		? QUOTA_EXCEEDED_CODE
		: "QUOTA";

	const wireForHost = (row) => {
		const candidates = [];
		if (typeof row?.aggregatorWire === "string") candidates.push(row.aggregatorWire);
		for (const wire of openGatewayWiresFor(row?.endpoints)) {
			if (!candidates.includes(wire)) candidates.push(wire);
		}
		for (const wire of candidates) {
			if (availableTranslator(openGatewayFamilyOf(wire)) !== undefined) return wire;
		}
		return undefined;
	};

	const createBase = typeof deps.createAggregatorAdapterClass === "function"
		? deps.createAggregatorAdapterClass
		: createAggregatorAdapterClass;
	const Base = createBase(deps, {
		name: OPENGATEWAY_DISPLAY_NAME,
		fetchModels: async (session, fetchFn, signal) => {
			const rows = await fetchOpenGatewayModels(session, fetchFn, signal);
			const visible = [];
			for (const row of rows) {
				const wire = wireForHost(row);
				if (wire === undefined) continue;
				visible.push({ ...row, aggregatorWire: wire });
			}
			return visible;
		},
	});

	return class OpenGatewayAdapter extends Base {
		// Overlay after cache lookup: a Models edit must not rewrite the shared
		// catalog, and both the selector and inference must see the same mapping.
		async findModel(account, model, signal) {
			const key = account ?? await this.options.tokens.defaultAccount();
			const row = await super.findModel(key, model, signal);
			if (!this.options.discovery || !this.options.reasoningEfforts || row.explicitGatewayEfforts || row.reasoning?.efforts?.length > 1) return row;
			const route = (await this.options.tokens.peek(key))?.modelsRoute;
			if (!route) return row;
			const configured = this.options.reasoningEfforts(route, model);
			if (configured === false) return { ...row, reasoning: undefined };
			if (!isRecord(configured)) return row;
			const effortMap = Object.fromEntries(Object.entries(configured).filter(([id, value]) =>
				OPEN_GATEWAY_EFFORT_PATTERN.test(id) && (value === null || (typeof value === 'string' && value.trim()))));
			const ids = Object.keys(effortMap);
			const defaultWire = row.reasoning?.defaultEffort;
			const reasoning = openGatewayReasoning({ supported_efforts: ids, default_effort: ids.find(id => effortMap[id] === defaultWire) });
			return reasoning ? { ...row, reasoning, effortMap } : row;
		}

		/**
		 * The shared base fills omitted context/output metadata with its spec
		 * defaults. OpenGateway's catalog is authoritative: omit a field the
		 * gateway did not publish instead of advertising an invented capacity.
		 */
		async resolveOwnModel(provider, model, account) {
			const info = await super.resolveOwnModel(provider, model, account);
			if (info.context !== undefined && info.context.contextWindow === undefined) delete info.context;
			if (info.defaultMaxTokens === undefined) delete info.defaultMaxTokens;
			return info;
		}

		requestHeaders(session, wire) {
			const apiKey = isRecord(session) ? session.accessToken : undefined;
			const extra = typeof attributionHeaders === "function" ? attributionHeaders() : {};
			return {
				...buildOpenGatewayHeaders({ apiKey, wire }),
				...extra,
			};
		}

		/**
		 * Resolve one persisted row to a wire + translator. Persisted catalogs
		 * keep `aggregatorWire`; live rows also carry the raw `endpoints`. If a
		 * row predates both, re-read the authenticated catalog instead of
		 * guessing a family.
		 */
		async resolveDispatch(row, model, account, signal) {
			const ErrorCtor = typeof LlmError === "function" ? LlmError : Error;
			const candidates = (candidate) => {
				const wires = [];
				for (const value of [candidate?.aggregatorWire, candidate?.api]) {
					if (typeof value !== "string") continue;
					const wire = OPENGATEWAY_WIRES.includes(value) ? value : wireForEndpoint(value);
					if (wire !== undefined && !wires.includes(wire)) wires.push(wire);
				}
				for (const wire of openGatewayWiresFor(candidate?.endpoints)) {
					if (!wires.includes(wire)) wires.push(wire);
				}
				return wires;
			};
			let source = row;
			let wires = candidates(source);
			if (wires.length === 0) {
				const session = await this.options.tokens.session(account);
				const live = await fetchOpenGatewayModels(
					session,
					this.options.fetchFn ?? proxiedFetch,
					signal,
				).catch(() => undefined);
				source = live?.find((entry) => entry.id === model);
				wires = candidates(source);
			}
			if (wires.length === 0) {
				throw new ErrorCtor("opengateway model has no supported API family", "UNSUPPORTED");
			}
			let firstFamily;
			for (const wire of wires) {
				const family = openGatewayFamilyOf(wire);
				if (family === undefined) continue;
				firstFamily ??= family;
				const translator = availableTranslator(family);
				if (translator !== undefined) return { row: source ?? row, wire, family, translator };
			}
			throw new ErrorCtor(
				firstFamily === undefined
					? "opengateway model has no supported API family"
					: `opengateway API family "${firstFamily}" has no stream translator`,
				"UNSUPPORTED",
			);
		}

		async resolvedMessages(options, signal) {
			return typeof resolveImages === "function"
				? resolveImages(options.messages, this.options.resolveAttachments?.(), signal)
				: options.messages;
		}

		async buildChatBody(options, signal, effort) {
			const messages = await this.resolvedMessages(options, signal);
			return {
				model: options.model,
				messages: toChatMessages(messages, options.system, { reasoningField: "reasoning_content" }),
				...(options.tools !== undefined && options.tools.length > 0
					? { tools: toChatTools(options.tools), tool_choice: "auto" }
					: {}),
				...(options.maxTokens !== undefined ? { max_completion_tokens: options.maxTokens } : {}),
				...(effort === undefined ? {} : { reasoning_effort: effort }),
				stream: true,
				stream_options: { include_usage: true },
			};
		}

		async buildResponsesBody(options, signal, effort) {
			const messages = await this.resolvedMessages(options, signal);
			const converted = toResponsesInput(messages, options.system, undefined, {
				provider: options.provider,
				model: options.model,
			});
			const input = typeof reconcileResponsesInputToolCalls === "function"
				? reconcileResponsesInputToolCalls(converted.input)
				: converted.input;
			return {
				model: options.model,
				...(converted.instructions === undefined ? {} : { instructions: converted.instructions }),
				input,
				...(options.tools !== undefined && options.tools.length > 0
					? { tools: toResponsesTools(options.tools, { strict: false }), tool_choice: "auto", parallel_tool_calls: true }
					: {}),
				...(options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
				...(effort === undefined ? {} : { reasoning: { effort, summary: "auto" } }),
				include: ["reasoning.encrypted_content"],
				store: false,
				stream: true,
			};
		}

		async buildAnthropicBody(options, signal, effort, row) {
			const messages = await this.resolvedMessages(options, signal);
			const catalogMax = row?.maxOutputTokens ?? row?.maxTokens;
			const contextWindow = row?.contextWindow;
			const fallback = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
				? Math.min(OPENGATEWAY_MESSAGES_DEFAULT_MAX_TOKENS, contextWindow)
				: OPENGATEWAY_MESSAGES_DEFAULT_MAX_TOKENS;
			return {
				model: options.model,
				system: toAnthropicSystem(options.system, messages),
				messages: toAnthropicMessages(messages),
				...(options.tools !== undefined && options.tools.length > 0 ? { tools: toAnthropicTools(options.tools) } : {}),
				max_tokens: options.maxTokens ?? catalogMax ?? fallback,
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
			if (typeof fetchFn !== "function") throw new Error("opengateway: no fetch transport available");
			try {
				const session = await this.options.tokens.session(account);
				const row = await this.findModel(account, options.model, watchdog.signal);
				const dispatch = await this.resolveDispatch(row, options.model, account, watchdog.signal);
				const effort = openGatewayWireEffort(options.reasoningEffort, dispatch.row, dispatch.wire);
				if (dispatch.translator !== "chat" && dispatch.translator !== "responses" && dispatch.translator !== "anthropic") {
					throw new ErrorCtor(`opengateway API family "${dispatch.family}" has no stream translator`, "UNSUPPORTED");
				}
				const body = dispatch.translator === "chat"
					? await this.buildChatBody(options, watchdog.signal, effort)
					: dispatch.translator === "responses"
						? await this.buildResponsesBody(options, watchdog.signal, effort)
						: await this.buildAnthropicBody(options, watchdog.signal, effort, dispatch.row);
				const response = await fetchFn(openGatewayInferenceUrl(dispatch.wire), {
					method: "POST",
					headers: this.requestHeaders(session, dispatch.wire),
					body: JSON.stringify(body),
					redirect: "error",
					signal: watchdog.signal,
				});
				if (!response.ok) {
					const status = response.status;
					const text = await response.text().catch(() => "");
					const code = classifyOpenGatewayFailure(status, text);
					const retryAfterMs = openGatewayRetryAfterMs({ headers: response.headers, body: text });
					const retry = retryAfterMs !== undefined && retryAfterMs > 0 ? { providerRetryAfterMs: retryAfterMs } : {};
					if (code === "INVALID_CREDENTIAL") {
						throw new ErrorCtor("opengateway login expired or was revoked; sign in again", code, { status });
					}
					if (code === "QUOTA") {
						throw new ErrorCtor("opengateway account has insufficient balance or quota", quotaCode, { status, ...retry });
					}
					if (code === "FORBIDDEN") {
						throw new ErrorCtor(`opengateway request forbidden (HTTP ${status})`, code, { status });
					}
					const detail = openGatewayErrorReason(text, session.accessToken);
					throw new ErrorCtor(
						`opengateway API failed (HTTP ${status})${detail === undefined ? "" : `: ${detail}`}`,
						code,
						{ status, ...retry },
					);
				}
				if (response.body === null || response.body === undefined) {
					throw new ErrorCtor(
						"opengateway API returned no response body",
						typeof EMPTY_RESPONSE_CODE === "string" ? EMPTY_RESPONSE_CODE : "EMPTY_RESPONSE",
					);
				}
				const pulse = () => watchdog.pulse?.();
				const rawStream = dispatch.translator === "chat"
					? streamChatCompletions(response.body, pulse)
					: dispatch.translator === "responses"
						? streamResponses(response.body, pulse)
						: streamAnthropic(response.body, pulse, undefined);
				yield* observeUsage(rawStream, {
					sink: this.options.onMetrics,
					provider: "opengateway",
					options,
					delegated: this.options.isDelegated?.(options.sessionId) === true,
				});
			} catch (error) {
				if (typeof mapFetchFailure === "function") throw mapFetchFailure("opengateway API", error, watchdog, options.signal);
				throw error;
			} finally {
				watchdog.stop?.();
			}
		}
	};
}
