import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	OPENGATEWAY_API_BASE,
	OPENGATEWAY_DISPLAY_NAME,
	OPENGATEWAY_INTERNAL_PROVIDER,
	OPENGATEWAY_LLM_ROUTE,
	OPENGATEWAY_PREEMPT_MS,
	buildOpenGatewayHeaders,
	classifyOpenGatewayFailure,
	createOpenGatewayAdapterClass,
	fetchOpenGatewayModels,
	openGatewayErrorReason,
	openGatewayInferenceUrl,
	openGatewayModelsUrl,
	openGatewayRetryAfterMs,
} from "../components/subscriptions/lib/opengateway-provider.js";

// ---------------------------------------------------------------------------
// Realistic catalog fixture (shape observed on the public /v1/models endpoint)
// ---------------------------------------------------------------------------

const PRICING = {
	prompt: "0.000008",
	completion: "0.00004",
	input_cache_read: "0.0000004",
	input_cache_write: "0.00001",
	list: {
		prompt: "0.000008",
		completion: "0.00004",
		input_cache_read: "0.0000004",
		input_cache_write: "0.00001",
	},
	source: "LIST",
	team_discount_stackable: true,
};

const AUTHENTICATED_CATALOG = {
	object: "list",
	data: [
		{
			id: "openai/gpt-6.3-astra",
			object: "model",
			created: 1700000000,
			owned_by: "openai",
			status: "active",
			modalities: { input: ["text", "image"], output: ["text"] },
			endpoints: ["responses"],
			providers: [{ id: "openai", region: "global" }],
			context_window: 1050000,
			pricing: PRICING,
		},
		{
			id: "deepseek/deepseek-v4.1-flash-eco",
			object: "model",
			created: 1700000000,
			owned_by: "deepseek",
			status: "active",
			modalities: { input: ["text", "image"], output: ["text"] },
			endpoints: ["chat_completions", "messages", "responses"],
			providers: [{ id: "sionic-ai", region: "global" }],
			context_window: 1000000,
			max_output_tokens: 131072,
			pricing: { prompt: "0.00000003", completion: "0.00000012", source: "LIST" },
			reasoning: { supported_efforts: null, default_effort: "high" },
		},
		{
			id: "openai/gpt-4-turbo",
			object: "model",
			created: 1700000000,
			owned_by: "openai",
			status: "deprecated",
			modalities: { input: ["text", "image"], output: ["text"] },
			endpoints: ["chat_completions"],
			context_window: 128000,
			pricing: PRICING,
		},
		{
			id: "openai/o4-mini",
			object: "model",
			created: 1700000000,
			owned_by: "openai",
			status: "retired",
			modalities: { input: ["text", "image"], output: ["text"] },
			endpoints: ["chat_completions", "responses"],
			context_window: 200000,
			pricing: PRICING,
		},
		{
			id: "google/gemini-2.5-flash-lite",
			object: "model",
			created: 1700000000,
			owned_by: "google",
			status: "inactive",
			modalities: { input: ["text"], output: ["text"] },
			endpoints: ["chat_completions"],
			context_window: 1000000,
		},
		{
			id: "openai/gpt-image-2",
			object: "model",
			created: 1700000000,
			owned_by: "openai",
			status: "active",
			modalities: { input: ["text", "image"], output: ["image"] },
			endpoints: ["images_generations", "images_edits"],
			context_window: 32000,
		},
		{
			id: "anthropic/claude-sonnet-4-6",
			object: "model",
			created: 1700000000,
			owned_by: "openai",
			status: "active",
			modalities: { input: ["text", "image"], output: ["text"] },
			endpoints: ["chat_completions", "messages", "responses"],
			context_window: 1000000,
		},
	],
};

const MESSAGES_CATALOG = {
	object: "list",
	data: [
		{
			id: "anthropic/claude-sonnet-4-6",
			object: "model",
			created: 1700000000,
			owned_by: "anthropic",
			status: "active",
			modalities: { input: ["text", "image"], output: ["text"] },
			endpoints: ["messages"],
			context_window: 1000000,
			max_output_tokens: 64000,
			pricing: PRICING,
			reasoning: { supported_efforts: ["low", "high"], default_effort: "high" },
		},
	],
};

function catalogFetch(payload, calls, options = {}) {
	return (url, init) => {
		calls?.push([url, init]);
		if (options.throws) return Promise.reject(options.throws);
		const status = options.status ?? 200;
		return Promise.resolve(new Response(
			typeof payload === "string" ? payload : JSON.stringify(payload),
			{ status, headers: { "content-type": "application/json" } },
		));
	};
}

// ---------------------------------------------------------------------------
// Minimal host doubles (the exact dependency names the host injects for
// aggregators: the same set OpenCode/CommandCode receive)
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
		QUOTA_EXCEEDED_CODE: "QUOTA",
		ModelCatalogCache: StubCatalog,
		ReasoningEffortId: (value) => value,
		attributionHeaders: () => ({}),
		discoverAcrossAccounts: undefined,
		discoverOrRetryAuth: undefined,
		errorChain: (error) => String(error?.message ?? error),
		httpLlmError: async (response, label) => {
			throw new StubLlmError(`${label} HTTP ${response.status}`, "SERVER", { status: response.status });
		},
		idleWatchdog: (signal) => ({ signal, pulse() {}, stop() {} }),
		isDiscoveryAborted: () => false,
		isMissingOrInvalidCredential: () => false,
		jsonBody: (text) => JSON.parse(text),
		mapFetchFailure: (label, error) => error,
		mergeReasoning: stubMergeReasoning,
		proxiedFetch: undefined,
		resolveImages: async (messages) => messages,
		streamResponses: async function* () {
			yield { type: "text", text: "responses" };
		},
		toResponsesInput: (messages) => ({ input: messages }),
		toResponsesTools: (tools) => tools,
		reconcileResponsesInputToolCalls: (input) => input,
		streamChatCompletions: async function* () {
			yield { type: "text", text: "chat" };
		},
		toChatMessages: (messages) => messages,
		toChatTools: (tools) => tools,
		streamAnthropic: async function* () {
			yield { type: "text", text: "anthropic" };
		},
		toAnthropicMessages: (messages) => messages,
		toAnthropicSystem: (system) => [{ type: "text", text: system ?? "" }],
		toAnthropicTools: (tools) => tools,
		subscriptionRetryPolicy: () => ({}),
		unionAccountCatalogs: stubUnion,
		DEFAULT_RETRY: {},
		DEFAULT_RATE_LIMIT_WAIT: {},
		DISCOVERY_TIMEOUT_MS: 10_000,
		...extra,
	};
}

function responsesOnlyDeps(extra = {}) {
	return stubDeps({
		streamChatCompletions: undefined,
		toChatMessages: undefined,
		toChatTools: undefined,
		streamAnthropic: undefined,
		toAnthropicMessages: undefined,
		toAnthropicSystem: undefined,
		toAnthropicTools: undefined,
		...extra,
	});
}

function hostFor(fetchFn, session = { accessToken: "og_test_key" }) {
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

describe("opengateway adapter: shared base contract", () => {
	it("uses the shared aggregator base, OpenGateway name and untouched ids", async () => {
		const Adapter = createOpenGatewayAdapterClass(stubDeps());
		const adapter = new Adapter(hostFor(catalogFetch(AUTHENTICATED_CATALOG)));
		assert.equal(adapter.providerInfo("opengateway").name, "OpenGateway");
		const rows = await adapter.listOwnModels("opengateway", "a", undefined);
		assert.deepEqual(rows.map((row) => row.id), [
			"openai/gpt-6.3-astra",
			"deepseek/deepseek-v4.1-flash-eco",
			"openai/gpt-4-turbo",
		]);
		assert.ok(rows.every((row) => row.provider === "opengateway"));
		const resolved = await adapter.resolveOwnModel("opengateway", "openai/gpt-6.3-astra", "a");
		assert.equal(resolved.id, "openai/gpt-6.3-astra");
		assert.equal(resolved.name, "openai/gpt-6.3-astra");
		assert.equal(resolved.context.contextWindow, 1050000);
		assert.equal(Object.hasOwn(resolved, "defaultMaxTokens"), false);
		const eco = await adapter.resolveOwnModel("opengateway", "deepseek/deepseek-v4.1-flash-eco", "a");
		assert.equal(eco.defaultMaxTokens, 131072);
		assert.equal(eco.reasoning.defaultEffort, "high");
	});

	it("uses the linked demo row without inventing context or output limits", async () => {
		const catalog = {
			data: [
				{
					id: "deepseek/demo",
					status: "active",
					endpoints: ["chat_completions"],
					modalities: { input: ["text"], output: ["text"] },
					context_window: 64000,
				},
				{
					id: "minimax/MiniMax-M3",
					status: "active",
					endpoints: ["chat_completions"],
					modalities: { input: ["text"], output: ["text"] },
				},
			],
		};
		const Adapter = createOpenGatewayAdapterClass(stubDeps());
		const adapter = new Adapter(hostFor(catalogFetch(catalog)));
		const rows = await adapter.listOwnModels("opengateway", "a", undefined);
		assert.deepEqual(rows.map((row) => row.id), ["deepseek/demo", "minimax/MiniMax-M3"]);
		const demo = await adapter.resolveOwnModel("opengateway", "deepseek/demo", "a");
		assert.equal(demo.id, "deepseek/demo");
		assert.equal(demo.name, "deepseek/demo");
		assert.equal(demo.context.contextWindow, 64000);
		assert.equal(Object.hasOwn(demo, "defaultMaxTokens"), false, "the catalog published no output cap");
		const noContext = await adapter.resolveOwnModel("opengateway", "minimax/MiniMax-M3", "a");
		assert.equal(Object.hasOwn(noContext, "context"), false, "the catalog published no context window");
		assert.equal(Object.hasOwn(noContext, "defaultMaxTokens"), false);
	});

	it("chooses a supported wire from the endpoints available to this host", async () => {
		const Adapter = createOpenGatewayAdapterClass(responsesOnlyDeps());
		const adapter = new Adapter(hostFor(catalogFetch(AUTHENTICATED_CATALOG)));
		const rows = await adapter.listOwnModels("opengateway", "a", undefined);
		assert.deepEqual(rows.map((row) => row.id), [
			"openai/gpt-6.3-astra",
			"deepseek/deepseek-v4.1-flash-eco",
		], "chat-only rows are dropped; a multi-endpoint row still uses responses");
	});
});

describe("opengateway inference: Chat Completions", () => {
	it("posts the exact creator/model id with tools, streaming usage and catalog effort", async () => {
		const calls = [];
		let chatArgs;
		let chatTools;
		const deps = stubDeps({
			attributionHeaders: () => ({ "x-attribution": "spig" }),
			resolveImages: async (messages) => messages,
			toChatMessages: (messages, system, options) => {
				chatArgs = { messages, system, options };
				return [{ role: "user", content: "hi" }];
			},
			toChatTools: (tools) => {
				chatTools = tools;
				return [{ type: "function", function: { name: "weather" } }];
			},
		});
		const Adapter = createOpenGatewayAdapterClass(deps);
		const adapter = new Adapter(hostFor((url, init) => {
			if (String(url).endsWith("/v1/models")) return catalogFetch(AUTHENTICATED_CATALOG)(url, init);
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "text/event-stream" } }));
		}));
		const chunks = [];
		for await (const chunk of adapter.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			system: "be useful",
			messages: [{ role: "user", content: "hi" }],
			tools: [{ name: "weather", description: "weather", parameters: {} }],
			maxTokens: 1234,
			reasoningEffort: "high",
			sessionId: "s1",
		}, "a")) {
			chunks.push(chunk);
		}
		assert.deepEqual(chunks, [{ type: "text", text: "chat" }]);
		assert.equal(calls.length, 1);
		assert.equal(calls[0][0], "https://apis.opengateway.ai/v1/chat/completions");
		assert.equal(calls[0][1].method, "POST");
		assert.equal(calls[0][1].headers.authorization, "Bearer og_test_key");
		assert.equal(calls[0][1].headers.accept, "text/event-stream");
		assert.equal(calls[0][1].headers["content-type"], "application/json");
		assert.equal(calls[0][1].headers["x-attribution"], "spig");
		assert.equal(calls[0][1].headers["anthropic-version"], undefined);
		assert.equal(calls[0][1].redirect, "error");
		const body = JSON.parse(calls[0][1].body);
		assert.equal(body.model, "deepseek/deepseek-v4.1-flash-eco");
		assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
		assert.deepEqual(body.tools, [{ type: "function", function: { name: "weather" } }]);
		assert.equal(body.tool_choice, "auto");
		assert.equal(body.max_completion_tokens, 1234);
		assert.equal(body.reasoning_effort, "high");
		assert.equal(body.stream, true);
		assert.deepEqual(body.stream_options, { include_usage: true });
		assert.equal(chatArgs.system, "be useful");
		assert.deepEqual(chatArgs.messages, [{ role: "user", content: "hi" }]);
		assert.equal(chatArgs.options.reasoningField, "reasoning_content");
		assert.equal(chatTools.length, 1);
	});

	it("omits an effort the catalog did not advertise", async () => {
		const calls = [];
		const Adapter = createOpenGatewayAdapterClass(stubDeps());
		const adapter = new Adapter(hostFor((url, init) => {
			if (String(url).endsWith("/v1/models")) return catalogFetch(AUTHENTICATED_CATALOG)(url, init);
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200 }));
		}));
		for await (const _ of adapter.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [{ role: "user", content: "hi" }],
			reasoningEffort: "low",
		}, "a")) { /* drain */ }
		const body = JSON.parse(calls[0][1].body);
		assert.equal(body.reasoning_effort, undefined);
		assert.equal(body.max_completion_tokens, undefined);
	});
});

describe("opengateway inference: Responses", () => {
	it("routes openai/gpt-6.3-astra to /v1/responses with reconciled input and tools", async () => {
		const calls = [];
		let inputArgs;
		let toolsArgs;
		const deps = stubDeps({
			toResponsesInput: (messages, system, reasoningFor, replay) => {
				inputArgs = { messages, system, reasoningFor, replay };
				return { input: [{ type: "message", role: "user", content: "hi" }], instructions: "be useful" };
			},
			toResponsesTools: (tools, options) => {
				toolsArgs = { tools, options };
				return [{ type: "function", name: "weather" }];
			},
			reconcileResponsesInputToolCalls: (input) => [...input, { type: "reconciled" }],
		});
		const Adapter = createOpenGatewayAdapterClass(deps);
		const adapter = new Adapter(hostFor((url, init) => {
			if (String(url).endsWith("/v1/models")) return catalogFetch(AUTHENTICATED_CATALOG)(url, init);
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "text/event-stream" } }));
		}));
		const chunks = [];
		for await (const chunk of adapter.streamCore({
			provider: "spig-opengateway",
			model: "openai/gpt-6.3-astra",
			system: "be useful",
			messages: [{ role: "user", content: "hi" }],
			tools: [{ name: "weather", description: "weather", parameters: {} }],
			maxTokens: 2048,
			sessionId: "s1",
		}, "a")) {
			chunks.push(chunk);
		}
		assert.deepEqual(chunks, [{ type: "text", text: "responses" }]);
		assert.equal(calls.length, 1);
		assert.equal(calls[0][0], "https://apis.opengateway.ai/v1/responses");
		assert.equal(calls[0][1].headers.authorization, "Bearer og_test_key");
		assert.equal(calls[0][1].headers["anthropic-version"], undefined);
		assert.equal(calls[0][1].redirect, "error");
		const body = JSON.parse(calls[0][1].body);
		assert.equal(body.model, "openai/gpt-6.3-astra");
		assert.equal(body.instructions, "be useful");
		assert.deepEqual(body.input, [
			{ type: "message", role: "user", content: "hi" },
			{ type: "reconciled" },
		]);
		assert.deepEqual(body.tools, [{ type: "function", name: "weather" }]);
		assert.equal(body.tool_choice, "auto");
		assert.equal(body.parallel_tool_calls, true);
		assert.equal(body.max_output_tokens, 2048);
		assert.equal(body.stream, true);
		assert.equal(body.store, false);
		assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
		assert.equal(body.prompt_cache_key, undefined);
		assert.equal(body.reasoning, undefined);
		assert.equal(inputArgs.system, "be useful");
		assert.equal(inputArgs.reasoningFor, undefined);
		assert.deepEqual(inputArgs.replay, { provider: "spig-opengateway", model: "openai/gpt-6.3-astra" });
		assert.equal(toolsArgs.options.strict, false);
	});

	it("forwards the catalog effort and keeps the creator/model wire intact", async () => {
		const calls = [];
		const Adapter = createOpenGatewayAdapterClass(responsesOnlyDeps());
		const adapter = new Adapter(hostFor((url, init) => {
			if (String(url).endsWith("/v1/models")) return catalogFetch(AUTHENTICATED_CATALOG)(url, init);
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200 }));
		}));
		for await (const _ of adapter.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [{ role: "user", content: "hi" }],
			maxTokens: 777,
			reasoningEffort: "high",
		}, "a")) { /* drain */ }
		assert.equal(calls[0][0], "https://apis.opengateway.ai/v1/responses");
		const body = JSON.parse(calls[0][1].body);
		assert.equal(body.model, "deepseek/deepseek-v4.1-flash-eco");
		assert.equal(body.max_output_tokens, 777);
		assert.deepEqual(body.reasoning, { effort: "high", summary: "auto" });
		assert.equal(body.stream, true);
	});
});

describe("opengateway inference: Messages", () => {
	it("routes a messages-only catalog row to /v1/messages with Anthropic shape", async () => {
		const calls = [];
		let systemArgs;
		let messageArgs;
		let toolsArgs;
		const deps = stubDeps({
			toAnthropicSystem: (system, messages) => {
				systemArgs = { system, messages };
				return [{ type: "text", text: system ?? "" }];
			},
			toAnthropicMessages: (messages) => {
				messageArgs = messages;
				return [{ role: "user", content: "hi" }];
			},
			toAnthropicTools: (tools) => {
				toolsArgs = tools;
				return [{ name: "weather", input_schema: {} }];
			},
		});
		const Adapter = createOpenGatewayAdapterClass(deps);
		const adapter = new Adapter(hostFor((url, init) => {
			if (String(url).endsWith("/v1/models")) return catalogFetch(MESSAGES_CATALOG)(url, init);
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "text/event-stream" } }));
		}));
		const chunks = [];
		for await (const chunk of adapter.streamCore({
			provider: "spig-opengateway",
			model: "anthropic/claude-sonnet-4-6",
			system: "be useful",
			messages: [{ role: "user", content: "hi" }],
			tools: [{ name: "weather", description: "weather", parameters: {} }],
			maxTokens: 1024,
			reasoningEffort: "high",
		}, "a")) {
			chunks.push(chunk);
		}
		assert.deepEqual(chunks, [{ type: "text", text: "anthropic" }]);
		assert.equal(calls.length, 1);
		assert.equal(calls[0][0], "https://apis.opengateway.ai/v1/messages");
		assert.equal(calls[0][1].headers.authorization, "Bearer og_test_key");
		assert.equal(calls[0][1].headers["anthropic-version"], "2023-06-01");
		assert.equal(calls[0][1].headers.accept, "text/event-stream");
		assert.equal(calls[0][1].headers["content-type"], "application/json");
		const body = JSON.parse(calls[0][1].body);
		assert.equal(body.model, "anthropic/claude-sonnet-4-6");
		assert.deepEqual(body.system, [{ type: "text", text: "be useful" }]);
		assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
		assert.deepEqual(body.tools, [{ name: "weather", input_schema: {} }]);
		assert.equal(body.max_tokens, 1024);
		assert.deepEqual(body.output_config, { effort: "high" });
		assert.equal(body.stream, true);
		assert.equal(systemArgs.system, "be useful");
		assert.equal(messageArgs.length, 1);
		assert.equal(toolsArgs.length, 1);
	});

	it("prefers the catalog output cap for the required Messages max_tokens", async () => {
		const calls = [];
		const Adapter = createOpenGatewayAdapterClass(stubDeps());
		const adapter = new Adapter(hostFor((url, init) => {
			if (String(url).endsWith("/v1/models")) return catalogFetch(MESSAGES_CATALOG)(url, init);
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200 }));
		}));
		for await (const _ of adapter.streamCore({
			provider: "spig-opengateway",
			model: "anthropic/claude-sonnet-4-6",
			messages: [{ role: "user", content: "hi" }],
		}, "a")) { /* drain */ }
		const body = JSON.parse(calls[0][1].body);
		assert.equal(body.max_tokens, 64000);
	});

	it("uses a conservative Messages fallback capped by the real context window", async () => {
		const calls = [];
		const catalog = {
			data: [{
				id: "anthropic/claude-demo",
				status: "active",
				owned_by: "anthropic",
				endpoints: ["messages"],
				modalities: { input: ["text"], output: ["text"] },
				context_window: 2048,
			}],
		};
		const Adapter = createOpenGatewayAdapterClass(stubDeps());
		const adapter = new Adapter(hostFor((url, init) => {
			if (String(url).endsWith("/v1/models")) return catalogFetch(catalog)(url, init);
			calls.push([url, init]);
			return Promise.resolve(new Response("{}", { status: 200 }));
		}));
		for await (const _ of adapter.streamCore({
			provider: "spig-opengateway",
			model: "anthropic/claude-demo",
			messages: [{ role: "user", content: "hi" }],
		}, "a")) { /* drain */ }
		const body = JSON.parse(calls[0][1].body);
		assert.equal(body.max_tokens, 2048);
	});
});

describe("opengateway identity and authenticated catalog", () => {
	it("uses the fixed OpenGateway identity, route and API base", () => {
		assert.equal(OPENGATEWAY_DISPLAY_NAME, "OpenGateway");
		assert.equal(OPENGATEWAY_INTERNAL_PROVIDER, "opengateway");
		assert.equal(OPENGATEWAY_LLM_ROUTE, "spig-opengateway");
		assert.equal(OPENGATEWAY_PREEMPT_MS, 0);
		assert.equal(OPENGATEWAY_API_BASE, "https://apis.opengateway.ai/v1");
	});

	it("lists the allowlisted catalog with the session key and real metadata", async () => {
		const calls = [];
		const signal = new AbortController().signal;
		const rows = await fetchOpenGatewayModels(
			{ accessToken: "og_test_key" },
			catalogFetch(AUTHENTICATED_CATALOG, calls),
			signal,
		);
		assert.ok(Array.isArray(rows), "fetchOpenGatewayModels returns catalog rows");
		assert.equal(calls.length, 1);
		assert.equal(calls[0][0], "https://apis.opengateway.ai/v1/models");
		assert.equal(calls[0][1].headers.authorization, "Bearer og_test_key");
		assert.equal(calls[0][1].headers.accept, "application/json");
		assert.equal(calls[0][1].redirect, "error");
		assert.equal(calls[0][1].signal, signal);

		const astra = rows.find((row) => row.id === "openai/gpt-6.3-astra");
		assert.ok(astra, "responses-only GPT model must be present");
		assert.equal(astra.name, "openai/gpt-6.3-astra", "creator/model id stays intact");
		assert.equal(astra.ownedBy, "openai");
		assert.equal(astra.aggregatorWire, "responses");
		assert.deepEqual(astra.endpoints, ["responses"]);
		assert.deepEqual(astra.inputModalities, ["text", "image"]);
		assert.equal(astra.contextWindow, 1050000);
		assert.deepEqual(astra.pricing, PRICING);
		assert.equal(astra.status, "active");

		const eco = rows.find((row) => row.id === "deepseek/deepseek-v4.1-flash-eco");
		assert.ok(eco);
		assert.equal(eco.aggregatorWire, "chat-completions");
		assert.equal(eco.maxOutputTokens, 131072);
		// null means no published allowlist: keep only the explicit default.
		assert.deepEqual(eco.reasoning, {
			efforts: [{ id: "high", name: "High" }],
			defaultEffort: "high",
		});

		const deprecated = rows.find((row) => row.id === "openai/gpt-4-turbo");
		assert.ok(deprecated, "deprecated models are still served during their grace period");
		assert.equal(rows.some((row) => row.id === "openai/o4-mini"), false);
		assert.equal(rows.some((row) => row.id === "openai/gpt-image-2"), false);
		assert.equal(rows.some((row) => row.id === "google/gemini-2.5-flash-lite"), false);
		assert.equal(rows.some((row) => row.id === "anthropic/claude-sonnet-4-6"), false, "creator/owned_by mismatch is not trusted");
	});

	it("requires a session key, never redirects, and does not echo failure bodies", async () => {
		await assert.rejects(
			() => fetchOpenGatewayModels({}, catalogFetch(AUTHENTICATED_CATALOG), undefined),
			/access token|API key/i,
		);
		const secret = "og_sk_SECRET-ECHO-PROBE-12345";
		const failure = await fetchOpenGatewayModels(
			{ accessToken: "og_test_key" },
			catalogFetch(`{"error":{"message":"${secret}"}}`, undefined, { status: 401 }),
			undefined,
		).catch((error) => error);
		assert.ok(failure instanceof Error);
		assert.match(String(failure.message), /HTTP 401|401/u);
		assert.ok(!String(failure.message).includes(secret), "upstream body leaked into the catalog error");
	});

	it("rejects malformed or empty chat catalogs", async () => {
		await assert.rejects(
			() => fetchOpenGatewayModels({ accessToken: "k" }, catalogFetch({ object: "list" }), undefined),
			/no data array|invalid/i,
		);
		await assert.rejects(
			() => fetchOpenGatewayModels({ accessToken: "k" }, catalogFetch({ object: "list", data: [{ id: "openai/o4-mini", status: "retired", endpoints: ["responses"] }] }), undefined),
			/empty chat catalog/i,
		);
	});
});

describe("opengateway URLs, headers and failure helpers", () => {
	it("derives only fixed official URLs", () => {
		assert.equal(openGatewayModelsUrl(), "https://apis.opengateway.ai/v1/models");
		assert.equal(openGatewayInferenceUrl("chat-completions"), "https://apis.opengateway.ai/v1/chat/completions");
		assert.equal(openGatewayInferenceUrl("responses"), "https://apis.opengateway.ai/v1/responses");
		assert.equal(openGatewayInferenceUrl("messages"), "https://apis.opengateway.ai/v1/messages");
		assert.throws(() => openGatewayInferenceUrl("embeddings"), /unsupported/i);
		assert.deepEqual(buildOpenGatewayHeaders({ apiKey: "k", wire: "messages" }), {
			authorization: "Bearer k",
			accept: "text/event-stream",
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
		});
		assert.deepEqual(buildOpenGatewayHeaders({ apiKey: "k", wire: "responses" }), {
			authorization: "Bearer k",
			accept: "text/event-stream",
			"content-type": "application/json",
		});
		assert.throws(() => buildOpenGatewayHeaders({ apiKey: "", wire: "responses" }), /API key/i);
	});

	it("classifies documented gateway failures without guessing", () => {
		assert.equal(classifyOpenGatewayFailure(401, '{"error":{"code":"invalid_api_key"}}'), "INVALID_CREDENTIAL");
		assert.equal(classifyOpenGatewayFailure(401, '{"error":{"code":"model_access_denied"}}'), "FORBIDDEN");
		assert.equal(classifyOpenGatewayFailure(402, ""), "QUOTA");
		assert.equal(classifyOpenGatewayFailure(403, ""), "FORBIDDEN");
		assert.equal(classifyOpenGatewayFailure(429, '{"error":{"code":"budget_exceeded"}}'), "QUOTA");
		assert.equal(classifyOpenGatewayFailure(429, ""), "RATE_LIMIT");
		assert.equal(classifyOpenGatewayFailure(408, ""), "TIMEOUT");
		assert.equal(classifyOpenGatewayFailure(504, ""), "TIMEOUT");
		assert.equal(classifyOpenGatewayFailure(500, ""), "SERVER");
		assert.equal(classifyOpenGatewayFailure(529, '{"type":"error","error":{"type":"overloaded_error"}}'), "SERVER");
		assert.equal(classifyOpenGatewayFailure(400, ""), "REQUEST");
	});

	it("parses Retry-After from headers/body and caps at 120s", () => {
		assert.equal(openGatewayRetryAfterMs({ headers: { "retry-after": "15" } }), 15000);
		assert.equal(openGatewayRetryAfterMs({ headers: { "retry-after": "999" } }), 120000);
		assert.equal(openGatewayRetryAfterMs({ headers: {}, body: { retry_after: 18 } }), 18000);
		assert.equal(openGatewayRetryAfterMs({ headers: {}, body: { reset_at: "later" } }), undefined);
		assert.equal(openGatewayRetryAfterMs({}), undefined);
	});

	it("keeps only structured, bounded and redacted error reasons", () => {
		const secret = "og_sk_SECRET-ECHO-PROBE-12345";
		const reason = openGatewayErrorReason(JSON.stringify({
			error: {
				type: "invalid_request_error",
				code: "unsupported_endpoint",
				message: `The model does not support this endpoint (${secret}).`,
				param: "model",
				leaked: secret,
			},
		}));
		assert.match(reason, /invalid_request_error/u);
		assert.match(reason, /does not support/u);
		assert.match(reason, /param=model/u);
		assert.ok(!reason.includes(secret), "secret leaked into the sanitized reason");
		assert.equal(openGatewayErrorReason("not json"), undefined);
		assert.equal(openGatewayErrorReason('{"error":"plain string"}'), undefined);
	});
});

describe("opengateway inference failures", () => {
	function chatAdapter(post, session, deps = stubDeps()) {
		const Adapter = createOpenGatewayAdapterClass(deps);
		return new Adapter(hostFor((url, init) => {
			if (String(url).endsWith("/v1/models")) return catalogFetch(AUTHENTICATED_CATALOG)(url, init);
			return post(url, init);
		}, session));
	}

	it("never echoes upstream payloads and preserves status plus Retry-After", async () => {
		const secret = "og_sk_SECRET-ECHO-PROBE-500";
		const adapter = chatAdapter(() => Promise.resolve(new Response(JSON.stringify({
			error: { type: "server_error", message: "boom", leaked: secret },
			key: secret,
		}), { status: 500, headers: { "content-type": "application/json", "retry-after": "7" } })));
		const failure = await adapter.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [],
		}, "a").next().catch((error) => error);
		assert.equal(failure.code, "SERVER");
		assert.equal(failure.failure.status, 500);
		assert.equal(failure.failure.providerRetryAfterMs, 7000);
		assert.match(failure.message, /HTTP 500/u);
		assert.ok(!failure.message.includes(secret), "upstream payload leaked into the error");
	});

	it("reports the gateway's structured 400 reason without leaking the body", async () => {
		const secret = "og_sk_SECRET-ECHO-PROBE-400";
		const adapter = chatAdapter(() => Promise.resolve(new Response(JSON.stringify({
			error: {
				type: "invalid_request_error",
				code: "unsupported_endpoint",
				message: "The model does not support this endpoint.",
				param: "model",
				leaked: secret,
			},
		}), { status: 400, headers: { "content-type": "application/json" } })));
		const failure = await adapter.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [],
		}, "a").next().catch((error) => error);
		assert.equal(failure.code, "REQUEST");
		assert.equal(failure.failure.status, 400);
		assert.match(failure.message, /invalid_request_error/u);
		assert.match(failure.message, /does not support/u);
		assert.ok(!failure.message.includes(secret), "upstream payload leaked into the error");
	});

	it("maps authentication failures once and separates invalid keys from model access", async () => {
		let posts = 0;
		const invalidKey = chatAdapter(() => {
			posts += 1;
			return Promise.resolve(new Response(JSON.stringify({
				error: { type: "invalid_request_error", code: "invalid_api_key", message: "bad key og_sk_SECRET-KEY" },
			}), { status: 401 }));
		});
		const credential = await invalidKey.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [],
		}, "a").next().catch((error) => error);
		assert.equal(credential.code, "INVALID_CREDENTIAL");
		assert.equal(posts, 1, "an API key failure must not be retried");
		assert.ok(!credential.message.includes("og_sk_SECRET-KEY"));

		const denied = chatAdapter(() => {
			posts += 1;
			return Promise.resolve(new Response(JSON.stringify({
				error: { type: "authentication_error", code: "model_access_denied", message: "not allowed for this model" },
			}), { status: 401 }));
		});
		const forbidden = await denied.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [],
		}, "a").next().catch((error) => error);
		assert.equal(forbidden.code, "FORBIDDEN");
		assert.equal(posts, 2);
	});

	it("maps insufficient balance to quota and an empty body to EMPTY_RESPONSE", async () => {
		const broke = chatAdapter(() => Promise.resolve(new Response(JSON.stringify({
			error: { type: "insufficient_quota", code: "insufficient_balance", message: "no balance" },
		}), { status: 402 })));
		const quota = await broke.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [],
		}, "a").next().catch((error) => error);
		assert.equal(quota.code, "QUOTA");

		const empty = chatAdapter(() => Promise.resolve(new Response(null, { status: 200 })));
		const failure = await empty.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [],
		}, "a").next().catch((error) => error);
		assert.equal(failure.code, "EMPTY_RESPONSE");
	});

	it("uses the host QUOTA_EXCEEDED_CODE for 402 balance and 429 budget failures", async () => {
		for (const [status, body] of [
			[402, { error: { type: "insufficient_quota", code: "insufficient_balance", message: "no balance" } }],
			[429, { error: { type: "budget_exceeded", code: "budget_exceeded", message: "budget hit" } }],
		]) {
			const adapter = chatAdapter(
				() => Promise.resolve(new Response(JSON.stringify(body), { status })),
				undefined,
				stubDeps({ QUOTA_EXCEEDED_CODE: "HOST_QUOTA" }),
			);
			const failure = await adapter.streamCore({
				provider: "spig-opengateway",
				model: "deepseek/deepseek-v4.1-flash-eco",
				messages: [],
			}, "a").next().catch((error) => error);
			assert.equal(failure.code, "HOST_QUOTA", `status ${status}`);
		}
	});

	it("redacts the live key even when it carries no recognized prefix", async () => {
		const key = "plain-fixture-key-SECRET";
		const adapter = chatAdapter(
			() => Promise.resolve(new Response(JSON.stringify({
				error: { type: "server_error", message: `upstream rejected ${key}` },
			}), { status: 500 })),
			{ accessToken: key },
		);
		const failure = await adapter.streamCore({
			provider: "spig-opengateway",
			model: "deepseek/deepseek-v4.1-flash-eco",
			messages: [],
		}, "a").next().catch((error) => error);
		assert.equal(failure.code, "SERVER");
		assert.ok(!failure.message.includes(key), "the live key leaked into the error message");
	});
});
