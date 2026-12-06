import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	OPENCODE_DISPLAY_NAME,
	OPENCODE_INTERNAL_PROVIDER,
	OPENCODE_LLM_ROUTE,
	OPENCODE_PREEMPT_MS,
	acceptsOpenCodeModel,
	buildOpenCodeHeaders,
	classifyOpenCodeFailure,
	createOpenCodeAdapterClass,
	createOpenCodeApiKeySession,
	fetchOpenCodeLaneModels,
	fetchOpenCodeModels,
	fetchOpenCodeUsage,
	normalizeOpenCodeCallIds,
	openCodeFamilyOf,
	openCodeReasoning,
	openCodeWireEffort,
	openCodeInferenceUrl,
	openCodeLaneOf,
	openCodeModelsUrl,
	openCodeRetryAfterMs,
	openCodeSessionMode,
	openCodeSessionValue,
	openCodeUsageUrl,
	parseOpenCodeModelEntry,
	parseOpenCodeModels,
	parseOpenCodeUsage,
	prefixOpenCodeLane,
	stripOpenCodeLane,
} from "../components/subscriptions/lib/opencode-provider.js";

// ---------------------------------------------------------------------------
// Minimal host doubles (same dependency names the host injects for Muse)
// ---------------------------------------------------------------------------

class StubLlmAdapter {}
class StubLlmError extends Error {
	constructor(message, code, failure) {
		super(message);
		this.code = code;
		this.failure = failure;
	}
}
class StubCatalog {
	async get(run) {
		return run();
	}
	lastKnown() {
		return undefined;
	}
	invalidate() {}
}
const stubMergeReasoning = (configured, base) => base ?? undefined;
const stubUnion = async (keys, fn) => {
	const out = [];
	for (const key of keys) out.push(...(await fn(key)));
	return [...new Map(out.map((model) => [model.id, model])).values()];
};

function stubDeps(extra = {}) {
	return {
		LlmAdapter: StubLlmAdapter,
		LlmError: StubLlmError,
		EMPTY_RESPONSE_CODE: "EMPTY_RESPONSE",
		ModelCatalogCache: StubCatalog,
		ReasoningEffortId: (value) => value,
		attributionHeaders: () => ({}),
		discoverAcrossAccounts: undefined,
		discoverOrRetryAuth: undefined,
		errorChain: (error) => String(error?.message ?? error),
		httpLlmError: async (response, label) => {
			throw new StubLlmError(`${label} HTTP ${response.status}`, response.status === 429 ? "RATE_LIMIT" : "SERVER", { status: response.status });
		},
		idleWatchdog: (signal) => ({ signal, pulse() {}, stop() {} }),
		isDiscoveryAborted: () => false,
		isMissingOrInvalidCredential: () => false,
		jsonBody: (text) => JSON.parse(text),
		mapFetchFailure: (label, error) => error,
		mergeReasoning: stubMergeReasoning,
		proxiedFetch: undefined,
		resetFromFields: () => undefined,
		resolveImages: async (messages) => messages,
		streamResponses: async function* (stream, onActivity) {
			yield { type: "text", text: "ok" };
		},
		subscriptionRetryPolicy: () => ({}),
		toResponsesInput: (messages) => ({ input: messages }),
		toResponsesTools: (tools) => tools,
		unionAccountCatalogs: stubUnion,
		DEFAULT_RETRY: {},
		DEFAULT_RATE_LIMIT_WAIT: {},
		DISCOVERY_TIMEOUT_MS: 10_000,
		...extra,
	};
}

const GO_MODELS = {
	data: [
		{ id: "gpt-5.6", name: "GPT 5.6", recommended_api: "responses", limit: { context: 400000, output: 32000 }, modalities: { input: ["text", "image/jpeg"] }, capabilities: { reasoning: { supported: true, effort: ["low", "medium", "high", "xhigh"] } } },
		{ id: "kimi-k3", recommended_api: "chat-completions", limit: { context: 256000, output: 64000 }, modalities: { input: ["text"] } },
		{ id: "claude-sonnet-5", recommended_api: "messages", limit: { context: 200000, output: 16000 }, modalities: { input: ["text", "image/png"] } },
		{ id: "qwen3-embedding-8b", recommended_api: "embeddings" },
		{ id: "jev-1.14", recommended_api: "systemone" },
	],
};
const ZEN_MODELS = {
	data: [
		{ id: "gpt-5.6", recommended_api: "responses", limit: { context: 400000, output: 32000 } },
	],
};

function laneFetch(url, options) {
	if (url === "https://opencode.ai/inference/go/v1/models") {
		return Promise.resolve(new Response(JSON.stringify(GO_MODELS), { status: 200 }));
	}
	if (url === "https://opencode.ai/inference/v1/models") {
		return Promise.resolve(new Response(JSON.stringify(ZEN_MODELS), { status: 200 }));
	}
	throw new Error(`unexpected url ${url}`);
}

describe("opencode lanes: explicit go/zen prefixes, no custom base", () => {
	it("prefix/strip round-trip and rejects bare ids", () => {
		assert.equal(prefixOpenCodeLane("go", "gpt-5.6"), "go/gpt-5.6");
		assert.equal(openCodeLaneOf("zen/kimi-k3"), "zen");
		assert.equal(openCodeLaneOf("gpt-5.6"), undefined);
		assert.deepEqual(stripOpenCodeLane("go/gpt-5.6"), { lane: "go", id: "gpt-5.6" });
		assert.throws(() => stripOpenCodeLane("gpt-5.6"));
		assert.throws(() => prefixOpenCodeLane("custom", "x"));
	});

	it("fixed endpoint map per lane/family (never row URLs)", () => {
		assert.equal(openCodeModelsUrl("go"), "https://opencode.ai/inference/go/v1/models");
		assert.equal(openCodeModelsUrl("zen"), "https://opencode.ai/inference/v1/models");
		assert.equal(openCodeUsageUrl(), "https://opencode.ai/inference/go/v1/usage");
		assert.equal(
			openCodeInferenceUrl("go", "openai-responses"),
			"https://opencode.ai/inference/go/openai/v1/responses",
		);
		assert.equal(
			openCodeInferenceUrl("go", "openai-chat"),
			"https://opencode.ai/inference/go/openai/v1/chat/completions",
		);
		assert.equal(
			openCodeInferenceUrl("go", "anthropic"),
			"https://opencode.ai/inference/go/anthropic/v1/messages",
		);
		assert.equal(
			openCodeInferenceUrl("zen", "openai-chat"),
			"https://opencode.ai/inference/openai/v1/chat/completions",
		);
		assert.throws(() => openCodeInferenceUrl("custom", "openai-chat"));
	});
});

describe("opencode catalog: recommended_api gating, aggregatorWire, modalities", () => {
	it("keeps exact recommended_api as aggregatorWire, drops unsupported rows", () => {
		const { models, omitted } = parseOpenCodeModels(GO_MODELS);
		assert.deepEqual(models.map((model) => model.id), ["gpt-5.6", "kimi-k3", "claude-sonnet-5"]);
		assert.deepEqual(models.map((model) => model.aggregatorWire), ["responses", "chat-completions", "messages"]);
		assert.equal(omitted, 2);
		assert.equal(models[0].maxOutputTokens, 32000);
		assert.equal(models[0].contextWindow, 400000);
		assert.deepEqual(models[0].inputModalities, ["text", "image"]);
		assert.deepEqual(models[0].reasoning.efforts.map((effort) => effort.id), ["low", "medium", "high", "xhigh"]);
		assert.equal(models[0].reasoning.efforts[3].name, "Extra High");
		assert.equal(models[1].reasoning, undefined);
	});

	it("publishes only advertised efforts and never a boolean-only capability", () => {
		assert.equal(openCodeReasoning({ reasoning: { supported: true } }), undefined);
		assert.equal(openCodeReasoning({ reasoning: { supported: false, effort: ["low"] } }), undefined);
		assert.equal(openCodeReasoning(undefined), undefined);
		assert.deepEqual(openCodeReasoning({ reasoning: { effort: ["low", "HIGH", "low"] } }).efforts.map((effort) => effort.id), ["low"]);
		const row = { reasoning: { efforts: [{ id: "low" }, { id: "max" }] } };
		assert.equal(openCodeWireEffort("max", row), "max");
		assert.equal(openCodeWireEffort("xhigh", row), undefined);
		assert.equal(openCodeWireEffort(undefined, row), undefined);
	});

	it("openCodeFamilyOf is an exact map with no guessing", () => {
		assert.equal(openCodeFamilyOf("chat-completions"), "openai-chat");
		assert.equal(openCodeFamilyOf("messages"), "anthropic");
		assert.equal(openCodeFamilyOf("responses"), "openai-responses");
		assert.equal(openCodeFamilyOf("embeddings"), undefined);
		assert.equal(openCodeFamilyOf(undefined), undefined);
	});

	it("fetchOpenCodeLaneModels is keyless and bounded", async () => {
		const seen = [];
		const fetchFn = (url, init) => {
			seen.push([url, init]);
			return laneFetch(url, init);
		};
		const { models } = await fetchOpenCodeLaneModels("go", fetchFn, undefined);
		assert.equal(models.length, 3);
		assert.equal(seen[0][1].headers.authorization, undefined);
	});

	it("fetchOpenCodeModels prefixes the session mode lane only; invalid mode fails closed", async () => {
		const goOnly = await fetchOpenCodeModels({ mode: "go" }, laneFetch, undefined);
		assert.ok(goOnly.models.some((model) => model.id === "go/gpt-5.6"));
		assert.ok(goOnly.models.every((model) => model.id.startsWith("go/")));
		assert.ok(goOnly.models.every((model) => model.aggregatorWire !== undefined));
		const zenOnly = await fetchOpenCodeModels({ mode: "zen" }, laneFetch, undefined);
		assert.ok(zenOnly.models.every((model) => model.id.startsWith("zen/")));
		await assert.rejects(() => fetchOpenCodeModels({}, laneFetch, undefined), /no valid mode/);
		await assert.rejects(() => fetchOpenCodeModels({ mode: "custom" }, laneFetch, undefined), /no valid mode/);
	});

	it("acceptsModel confines config catalogs to the session mode, fail closed", () => {
		assert.equal(acceptsOpenCodeModel({ mode: "zen" }, "zen/gpt-5.6"), true);
		assert.equal(acceptsOpenCodeModel({ mode: "zen" }, "go/gpt-5.6"), false);
		assert.equal(acceptsOpenCodeModel({ mode: "go" }, "go/kimi-k3"), true);
		assert.equal(acceptsOpenCodeModel({ mode: "go" }, "zen/kimi-k3"), false);
		assert.equal(acceptsOpenCodeModel({}, "go/kimi-k3"), false);
		assert.equal(acceptsOpenCodeModel({ mode: "custom" }, "go/kimi-k3"), false);
		assert.equal(acceptsOpenCodeModel({ mode: "zen" }, "gpt-5.6"), false);
		assert.equal(openCodeSessionMode({ mode: "go" }), "go");
		assert.equal(openCodeSessionMode({}), undefined);
		assert.equal(openCodeSessionMode(undefined), undefined);
	});
});

describe("opencode auth: explicit mandatory mode, never inferred", () => {
	it("go: 200 usage → go-only session", async () => {
		const fetchFn = (url) => {
			assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
			return Promise.resolve(new Response(JSON.stringify({ usage: { rolling: { status: "ok", percent: 1, resetsAt: new Date(Date.now() + 3600_000).toISOString() }, weekly: { status: "ok", percent: 2, resetsAt: new Date(Date.now() + 86400_000).toISOString() }, monthly: { status: "ok", percent: 3, resetsAt: new Date(Date.now() + 86400_000 * 30).toISOString() } } }), { status: 200 }));
		};
		const session = await createOpenCodeApiKeySession("oc_sk_test", "main", "go", fetchFn, undefined);
		assert.equal(session.authMode, "api_key");
		assert.equal(session.mode, "go");
	});

	it("go: 403 rejects instead of saving zen; 401 rejects the key; mode is mandatory", async () => {
		const entitlement = () => Promise.resolve(new Response(JSON.stringify({ type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } }), { status: 403 }));
		await assert.rejects(() => createOpenCodeApiKeySession("oc_sk_test", undefined, "go", entitlement, undefined), /no Go subscription/);
		const denied = () => Promise.resolve(new Response("nope", { status: 401 }));
		await assert.rejects(() => createOpenCodeApiKeySession("oc_sk_test", undefined, "go", denied, undefined), /401/);
		await assert.rejects(() => createOpenCodeApiKeySession("oc_sk_test", undefined, undefined, denied, undefined), /explicit mode/);
		await assert.rejects(() => createOpenCodeApiKeySession("oc_sk_test", undefined, "custom", denied, undefined), /explicit mode/);
		await assert.rejects(() => createOpenCodeApiKeySession("bad", undefined, "go", denied, undefined));
		await assert.rejects(() => createOpenCodeApiKeySession("   ", undefined, "zen", denied, undefined));
	});

	it("zen: 200 Console list → zen-only session (proves key, not Go)", async () => {
		const seen = [];
		const fetchFn = (url, init) => {
			seen.push([url, init]);
			assert.equal(url, "https://opencode.ai/console/api/v1/models");
			assert.ok(!String(url).includes("/inference/go/"), "zen validation must not touch the Go endpoint");
			return Promise.resolve(new Response(JSON.stringify({ opencode: { id: "opencode", models: {} } }), { status: 200 }));
		};
		const session = await createOpenCodeApiKeySession("oc_sk_test", undefined, "zen", fetchFn, undefined);
		assert.equal(session.mode, "zen");
		assert.equal(seen[0][1].headers.authorization, "Bearer oc_sk_test");
		assert.equal(seen[0][1].redirect, "error");
	});

	it("zen: 401 rejects; 403 rejects (needs Models Read); invalid payload rejects", async () => {
		const denied = () => Promise.resolve(new Response("no", { status: 401 }));
		await assert.rejects(() => createOpenCodeApiKeySession("oc_sk_test", undefined, "zen", denied, undefined), /401/);
		const forbidden = () => Promise.resolve(new Response("no", { status: 403 }));
		await assert.rejects(() => createOpenCodeApiKeySession("oc_sk_test", undefined, "zen", forbidden, undefined), /Models .* Read/);
		const broken = () => Promise.resolve(new Response("[", { status: 200 }));
		await assert.rejects(() => createOpenCodeApiKeySession("oc_sk_test", undefined, "zen", broken, undefined), /invalid payload|invalid JSON/);
	});
});

describe("opencode usage: go windows scoped to go/, zen unsupported", () => {
	const payload = {
		usage: {
			rolling: { status: "ok", percent: 30, resetsAt: "2026-11-21T15:00:00.000Z" },
			weekly: { status: "ok", percent: 50, resetsAt: "2026-11-23T00:00:00.000Z" },
			monthly: { status: "ok", percent: 10, resetsAt: "2026-12-01T00:00:00.000Z" },
		},
	};

	it("parses windows with go/ scope and monthly kind", () => {
		const usage = parseOpenCodeUsage(payload);
		assert.equal(usage.supported, true);
		assert.deepEqual(usage.windows.map((window) => window.kind), ["session", "weekly", "monthly"]);
		assert.ok(usage.windows.every((window) => window.scope === "go/"));
		assert.equal(usage.windows[0].usedPercent, 30);
	});

	it("shows present windows when one is missing; throws when none usable", () => {
		const partial = parseOpenCodeUsage({ usage: { rolling: payload.usage.rolling, weekly: payload.usage.weekly } });
		assert.deepEqual(partial.windows.map((window) => window.kind), ["session", "weekly"]);
		const limited = parseOpenCodeUsage({ usage: { rolling: { status: "rate-limited" } } });
		assert.equal(limited.windows[0].usedPercent, 100);
		assert.equal(limited.windows[0].kind, "session");
		assert.throws(() => parseOpenCodeUsage({}), /no usage object/);
		assert.throws(() => parseOpenCodeUsage({ usage: {} }), /no usable quota windows/);
		assert.throws(() => parseOpenCodeUsage({ usage: { rolling: { status: "ok" } } }), /no usable quota windows/);
	});

	it("fetch: zen never queries Go; 403 on Go usage → supported false; 401 throws; invalid mode throws", async () => {
		let calls = 0;
		const counting = () => {
			calls += 1;
			return Promise.resolve(new Response("{}", { status: 200 }));
		};
		assert.deepEqual(await fetchOpenCodeUsage({ accessToken: "k", mode: "zen" }, counting, undefined), { supported: false });
		assert.equal(calls, 0);
		const entitlement = () => Promise.resolve(new Response("OpenCode Go subscription required", { status: 403 }));
		assert.deepEqual(await fetchOpenCodeUsage({ accessToken: "k", mode: "go" }, entitlement, undefined), { supported: false });
		const denied = () => Promise.resolve(new Response("no", { status: 401 }));
		await assert.rejects(() => fetchOpenCodeUsage({ accessToken: "k", mode: "go" }, denied, undefined), /401/);
		await assert.rejects(() => fetchOpenCodeUsage({ accessToken: "k", mode: "custom" }, counting, undefined), /no valid mode/);
		await assert.rejects(() => fetchOpenCodeUsage({}, laneFetch, undefined), /missing API key|no valid mode/);
	});

	it("public catalog fetch sends no key and forbids redirects", async () => {
		let init;
		const fetchFn = (url, options) => {
			init = options;
			return laneFetch(url, options);
		};
		await fetchOpenCodeLaneModels("go", fetchFn, undefined);
		assert.equal(init.headers.authorization, undefined);
		assert.equal(init.redirect, "error");
	});
});

describe("opencode failures: stable codes, no key material", () => {
	it("classifies auth/entitlement/client/rate/server", () => {
		assert.equal(classifyOpenCodeFailure(401, ""), "INVALID_CREDENTIAL");
		assert.equal(classifyOpenCodeFailure(403, "EntitlementError: OpenCode Go subscription required."), "SUBSCRIPTION_REQUIRED");
		assert.equal(classifyOpenCodeFailure(403, "Free-tier chat models are only available from within OpenCode"), "CLIENT_RESTRICTED");
		assert.equal(classifyOpenCodeFailure(429, ""), "RATE_LIMIT");
		assert.equal(classifyOpenCodeFailure(500, ""), "SERVER");
	});

	it("retry-after parsing caps at 120s", () => {
		assert.equal(openCodeRetryAfterMs({ headers: { "retry-after": "15" } }), 15000);
		assert.equal(openCodeRetryAfterMs({ headers: {}, body: { retry_after: 18 } }), 18000);
		assert.equal(openCodeRetryAfterMs({}), undefined);
	});

	it("session header is stable ascii, hashed otherwise", () => {
		assert.equal(openCodeSessionValue("abc-123"), "abc-123");
		const hashed = openCodeSessionValue("sessão com espaço");
		assert.ok(hashed.startsWith("opencode-"));
		assert.equal(hashed, openCodeSessionValue("sessão com espaço"));
		const headers = buildOpenCodeHeaders({ apiKey: "k", sessionId: "s1" });
		assert.equal(headers.authorization, "Bearer k");
		assert.equal(headers["x-opencode-session"], "s1");
	});

	it("always sends x-opencode-session, minting one when the caller has none", () => {
		// The gateway answers HTTP 400 MissingSessionID before it checks the key.
		for (const sessionId of [undefined, null, ""]) {
			const headers = buildOpenCodeHeaders({ apiKey: "k", sessionId });
			assert.equal(typeof headers["x-opencode-session"], "string", `sessionId=${String(sessionId)}`);
			assert.ok(headers["x-opencode-session"].length > 0);
		}
		const a = buildOpenCodeHeaders({ apiKey: "k" })["x-opencode-session"];
		const b = buildOpenCodeHeaders({ apiKey: "k" })["x-opencode-session"];
		assert.notEqual(a, b, "a sessionless request gets a fresh value, not a shared constant");
	});
});

describe("opencode adapter: prefixed ids, pinned origin, single attempt", () => {
	function hostFor(fetchFn, mode = "go") {
		const session = { accessToken: "test-key", authMode: "api_key", mode };
		return {
			tokens: {
				list: async () => [{ key: "a" }],
				defaultAccount: async () => "a",
				hasSession: async () => true,
				session: async () => session,
				peek: async () => session,
			},
			discovery: true,
			fetchFn,
			models: [],
			pool: undefined,
			streamIdleTimeoutMs: undefined,
			onWarn: undefined,
		};
	}

	it("listOwnModels returns prefixed rows gated by available translators", async () => {
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps());
		const adapter = new OpenCodeAdapter(hostFor(laneFetch));
		const rows = await adapter.listOwnModels("opencode", "a", undefined);
		// stub deps only wire responses → only responses rows of the go lane exposed
		assert.deepEqual(rows.map((row) => row.id), ["go/gpt-5.6"]);
		assert.ok(rows.every((row) => row.provider === "opencode"));
	});

	it("zen-only session lists no go/ rows", async () => {
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps());
		const adapter = new OpenCodeAdapter(hostFor(laneFetch, "zen"));
		const rows = await adapter.listOwnModels("opencode", "a", undefined);
		assert.deepEqual(rows.map((row) => row.id), ["zen/gpt-5.6"]);
	});

	it("resolveOwnModel keeps the prefixed id (pool strips nothing)", async () => {
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps());
		const adapter = new OpenCodeAdapter(hostFor(laneFetch));
		const resolved = await adapter.resolveOwnModel("opencode", "go/gpt-5.6", "a");
		assert.equal(resolved.id, "go/gpt-5.6");
		assert.equal(resolved.name, "GPT 5.6");
	});

	it("stream posts stripped model to the pinned responses URL with headers", async () => {
		const calls = [];
		const fetchFn = (url, init) => {
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "text/event-stream" } }));
		};
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps());
		const adapter = new OpenCodeAdapter({
			...hostFor(laneFetch),
			fetchFn: async (url, init) => {
				if (String(url).endsWith("/v1/models")) return laneFetch(url, init);
				return fetchFn(url, init);
			},
		});
		const chunks = [];
		for await (const chunk of adapter.streamCore({ provider: "opencode", model: "go/gpt-5.6", messages: [{ role: "user", content: "hi" }], sessionId: "s1" }, "a")) {
			chunks.push(chunk);
		}
		assert.equal(chunks.length, 1);
		assert.equal(calls.length, 1);
		assert.equal(calls[0][0], "https://opencode.ai/inference/go/openai/v1/responses");
		const sent = JSON.parse(calls[0][1].body);
		assert.equal(sent.model, "gpt-5.6");
		assert.equal(calls[0][1].headers.authorization, "Bearer test-key");
		assert.equal(calls[0][1].headers["x-opencode-session"], "s1");
	});

	it("a request without a caller session still carries x-opencode-session", async () => {
		const calls = [];
		const fetchFn = (url, init) => {
			if (String(url).endsWith("/v1/models")) return laneFetch(url, init);
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "text/event-stream" } }));
		};
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps());
		const adapter = new OpenCodeAdapter(hostFor(fetchFn));
		for await (const _ of adapter.streamCore({ provider: "opencode", model: "go/gpt-5.6", messages: [{ role: "user", content: "hi" }] }, "a")) { /* drain */ }
		assert.equal(calls.length, 1);
		const header = calls[0][1].headers["x-opencode-session"];
		assert.equal(typeof header, "string");
		assert.ok(header.length > 0, "gateway answers 400 MissingSessionID without it");
	});

	it("never echoes upstream bodies: status + Retry-After survive sanitized", async () => {
		const secret = "oc_sk_SECRET-ECHO-PROBE-12345";
		const fetchFn = (url) => {
			if (String(url).endsWith("/v1/models")) return laneFetch(url);
			return Promise.resolve(new Response(`{"error":"boom","key":"${secret}"}`, {
				status: 500,
				headers: { "content-type": "application/json", "retry-after": "7" },
			}));
		};
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps());
		const adapter = new OpenCodeAdapter(hostFor(fetchFn));
		const failure = await adapter.streamCore({ provider: "opencode", model: "go/gpt-5.6", messages: [] }, "a").next().catch((error) => error);
		assert.equal(failure.code, "SERVER");
		assert.ok(!String(failure.message).includes(secret), "upstream body leaked into the error message");
		assert.equal(failure.failure.status, 500);
		assert.equal(failure.failure.providerRetryAfterMs, 7000);
	});

	it("reports the gateway's own reason for a rejected request, without leaking payloads", async () => {
		const secret = "oc_sk_SECRET-ECHO-PROBE-400";
		const fetchFn = (url) => {
			if (String(url).endsWith("/v1/models")) return laneFetch(url);
			return Promise.resolve(new Response(JSON.stringify({
				error: { code: null, message: "The request contains invalid parameters.", param: null, type: "invalid_request_error", leaked: secret },
			}), { status: 400, headers: { "content-type": "application/json" } }));
		};
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps());
		const adapter = new OpenCodeAdapter(hostFor(fetchFn));
		const failure = await adapter.streamCore({ provider: "opencode", model: "go/gpt-5.6", messages: [] }, "a").next().catch((error) => error);
		assert.equal(failure.code, "REQUEST");
		assert.match(String(failure.message), /invalid_request_error/u, "the gateway's own error type must survive so a 400 is diagnosable");
		assert.match(String(failure.message), /invalid parameters/u);
		assert.ok(!String(failure.message).includes(secret), "upstream payload leaked into the error message");
	});

	it("keeps every call_id within the gateway's 64-character limit, pair intact", () => {
		const long = 'call_rh1_' + 'a'.repeat(90);
		const short = 'call_01a24a2f841773f08f44f8381d46c8a9';
		const input = [
			{ type: 'function_call', call_id: long, name: 'read', arguments: '{}' },
			{ type: 'function_call_output', call_id: long, output: 'ok' },
			{ type: 'function_call', call_id: short, name: 'read', arguments: '{}' },
			{ type: 'function_call_output', call_id: short, output: 'ok' },
		];
		const out = normalizeOpenCodeCallIds(input);
		const ids = out.filter((item) => item.call_id !== undefined).map((item) => item.call_id);
		for (const id of ids) assert.ok(id.length <= 64, `call_id too long: ${id.length}`);
		// A short id is already valid: it must not be rewritten.
		assert.equal(out[2].call_id, short);
		// The long id is shortened deterministically and both halves still match.
		assert.equal(out[0].call_id, out[1].call_id);
		assert.notEqual(out[0].call_id, long);
		assert.deepEqual(normalizeOpenCodeCallIds(input).map((i) => i.call_id), ids, 'deterministic');
	});

	it("go registration rejects without echoing the upstream body", async () => {
		const secret = "oc_sk_SECRET-ECHO-PROBE-67890";
		const fetchFn = () => Promise.resolve(new Response(`EntitlementError ${secret}`, { status: 403 }));
		const failure = await createOpenCodeApiKeySession("oc_sk_test", undefined, "go", fetchFn, undefined).catch((error) => error);
		assert.ok(failure instanceof Error);
		assert.ok(!String(failure.message).includes(secret), "upstream body leaked into the registration error");
	});

	it("anthropic always sends system and max_tokens", async () => {
		const calls = [];
		const modelsFetch = (url, init) => {
			if (String(url).endsWith("/v1/models")) return laneFetch(url, init);
			calls.push([url, JSON.parse(init.body)]);
			return Promise.resolve(new Response("{}", { status: 200 }));
		};
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps({
			streamAnthropic: async function* () {
				yield { type: "text", text: "a" };
			},
			toAnthropicMessages: (messages) => messages,
			toAnthropicSystem: (system) => [{ type: "text", text: system ?? "identity" }],
			toAnthropicTools: (tools) => tools,
		}));
		const adapter = new OpenCodeAdapter(hostFor(modelsFetch));
		const chunks = [];
		for await (const chunk of adapter.streamCore({ provider: "opencode", model: "go/claude-sonnet-5", messages: [{ role: "user", content: "hi" }] }, "a")) {
			chunks.push(chunk);
		}
		assert.equal(chunks.length, 1);
		assert.equal(calls[0][0], "https://opencode.ai/inference/go/anthropic/v1/messages");
		assert.equal(calls[0][1].model, "claude-sonnet-5");
		assert.ok(Array.isArray(calls[0][1].system), "system always present");
		assert.equal(calls[0][1].max_tokens, 65536);
	});

	it("403 entitlement → SUBSCRIPTION_REQUIRED, 401 api_key → INVALID_CREDENTIAL once", async () => {
		let count = 0;
		const fetchFn = (url) => {
			if (String(url).endsWith("/v1/models")) return laneFetch(url);
			count += 1;
			return Promise.resolve(new Response("EntitlementError: OpenCode Go subscription required.", { status: 403 }));
		};
		const OpenCodeAdapter = createOpenCodeAdapterClass(stubDeps());
		const adapter = new OpenCodeAdapter(hostFor(fetchFn));
		const subError = await adapter.streamCore({ provider: "opencode", model: "go/gpt-5.6", messages: [] }, "a").next().catch((error) => error);
		assert.equal(subError.code, "SUBSCRIPTION_REQUIRED");
		const denied = (url) => {
			if (String(url).endsWith("/v1/models")) return laneFetch(url);
			count += 1;
			return Promise.resolve(new Response("no", { status: 401 }));
		};
		const adapter2 = new OpenCodeAdapter(hostFor(denied));
		const before = count;
		const credError = await adapter2.streamCore({ provider: "opencode", model: "go/gpt-5.6", messages: [] }, "a").next().catch((error) => error);
		assert.equal(credError.code, "INVALID_CREDENTIAL");
		assert.equal(count, before + 1);
	});

	it("reports display name and zero preempt (keys do not expire)", () => {
		assert.equal(OPENCODE_DISPLAY_NAME, "OpenCode");
		assert.equal(OPENCODE_PREEMPT_MS, 0);
		assert.equal(OPENCODE_INTERNAL_PROVIDER, "opencode");
		assert.equal(OPENCODE_LLM_ROUTE, "spig-opencode");
	});
});

