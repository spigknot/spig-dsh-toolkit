import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	MUSE_API_VERSION,
	MUSE_CLIENT_RESTRICTED_CODE,
	MUSE_COLLIDING_TOOL_NAMES,
	adaptMuseResponsesBody,
	createMuseSseTransform,
	isMuseClientAttestationDenied,
	planMuseToolAliases,
} from '../components/subscriptions/lib/muse-wire.js';
import {
	MUSE_API_KEY_SENTINEL,
	MUSE_API_URL,
	MUSE_KEY_MINT_URL,
	MUSE_MODELS_URL,
	completeMuseLogin,
	createMuseAdapterClass,
	createMuseApiKeySession,
	fetchMuseModels,
	fetchMuseUsage,
	isMuseChatModelId,
	isMusePermanentRefreshError,
	mintMuseKey,
	museDeviceFlow,
	museUsageStream,
	parseMuseUsage,
	prettifyMuseModelName,
	refreshMuse,
} from '../components/subscriptions/lib/muse-provider.js';

it('Muse reads the late usage event even on incomplete responses and keeps the terminal frame intact', async () => {
	const events = [{ type: 'response.incomplete' }, { type: 'response.subscription_usage', subscription: {
		window: { used_percent: 0, window_duration_mins: 300, resets_at: 1800000000 },
		weekly: { used_percent: 70, resets_at: 1800200000 },
	} }];
	const snapshots = [];
	const text = await new Response(museUsageStream(sseResponse(events).body, data => snapshots.push(data))).text();
	assert.equal(text, 'data: {"type":"response.incomplete"}\n\n');
	assert.deepEqual(snapshots[0].windows.map(w => w.usedPercent), [0, 70]);
});

it('Muse never hangs on an open connection with a missing trailer', { timeout: 1500 }, async () => {
	const source = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"response.completed"}\n\n')); } });
	const text = await new Response(museUsageStream(source, assert.fail, undefined, 20)).text();
	assert.match(text, /response.completed/);
});

function jsonResponse(body, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

function sseResponse(events) {
	const encoder = new TextEncoder();
	const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
	return new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(encoder.encode(payload));
			controller.close();
		},
	}), {
		status: 200,
		headers: { 'content-type': 'text/event-stream' },
	});
}

describe('muse-wire: tool aliasing and Responses normalization', () => {
	it('aliases only colliding flat function tools and avoids collisions with existing names', () => {
		const tools = [
			{ type: 'function', name: 'read_file' },
			{ type: 'function', name: 'client_read_file' },
			{ type: 'function', name: 'custom_lookup' },
			{ type: 'namespace', name: 'read_file' },
		];
		const plan = planMuseToolAliases(tools);
		assert.equal(plan.aliases.get('read_file'), 'client_read_file_2');
		assert.equal(plan.aliases.has('custom_lookup'), false);
		assert.equal(plan.reverse.get('client_read_file_2'), 'read_file');
		assert.ok(MUSE_COLLIDING_TOOL_NAMES.has('web_search'));
	});

	it('adapts request body without mutating input (aliasing, tool_choice, max_output_tokens, include)', () => {
		const original = {
			model: 'muse-spark-1.3',
			tools: [
				{ type: 'function', name: 'bash' },
				{ type: 'function', name: 'my_tool' },
			],
			input: [
				{ type: 'function_call', name: 'bash', call_id: 'c1', arguments: '{}' },
			],
			tool_choice: { type: 'function', name: 'bash' },
			reasoning_effort: 'high',
			max_output_tokens: 4,
		};
		const { body, plan } = adaptMuseResponsesBody(original);
		assert.equal(original.tools[0].name, 'bash');
		assert.equal(body.tools[0].name, 'client_bash');
		assert.equal(body.tools[1].name, 'my_tool');
		assert.equal(body.input[0].name, 'client_bash');
		assert.equal(body.tool_choice, 'auto');
		assert.equal(body.reasoning_effort, undefined);
		assert.deepEqual(body.reasoning, { effort: 'high' });
		assert.equal(body.max_output_tokens, 16);
		assert.ok(body.include.includes('reasoning.encrypted_content'));
		assert.equal(plan.reverse.get('client_bash'), 'bash');
	});

	it('supports aliasMode=none and aliasMode=all', () => {
		const req = { tools: [{ type: 'function', name: 'bash' }, { type: 'function', name: 'custom_x' }] };
		const none = adaptMuseResponsesBody(req, { aliasMode: 'none' });
		assert.equal(none.plan.aliases.size, 0);
		assert.equal(none.body.tools[0].name, 'bash');

		const all = adaptMuseResponsesBody(req, { aliasMode: 'all' });
		assert.equal(all.body.tools[0].name, 'client_bash');
		assert.equal(all.body.tools[1].name, 'client_custom_x');
	});

	it('restores aliased names across SSE events and repairs empty arguments from deltas', () => {
		const reverse = new Map([['client_bash', 'bash']]);
		const transform = createMuseSseTransform(reverse);

		const added = transform({
			type: 'response.output_item.added',
			item: { id: 'item_1', type: 'function_call', name: 'client_bash', call_id: 'call_1', arguments: '' },
		});
		assert.equal(added.item.name, 'bash');

		transform({ type: 'response.function_call_arguments.delta', item_id: 'item_1', delta: '{"cmd":' });
		transform({ type: 'response.function_call_arguments.delta', item_id: 'item_1', delta: '"ls"}' });

		const argsDone = transform({
			type: 'response.function_call_arguments.done',
			item_id: 'item_1',
			name: 'client_bash',
		});
		assert.equal(argsDone.name, 'bash');

		const done = transform({
			type: 'response.output_item.done',
			item: { id: 'item_1', type: 'function_call', name: 'client_bash', call_id: 'call_1', arguments: '' },
		});
		assert.equal(done.item.name, 'bash');
		assert.equal(done.item.arguments, '{"cmd":"ls"}');

		const completed = transform({
			type: 'response.completed',
			response: {
				tools: [{ type: 'function', name: 'client_bash' }],
				output: [{ id: 'item_1', type: 'function_call', name: 'client_bash', call_id: 'call_1', arguments: '' }],
			},
		});
		assert.equal(completed.response.tools[0].name, 'bash');
		assert.equal(completed.response.output[0].name, 'bash');
		assert.equal(completed.response.output[0].arguments, '{"cmd":"ls"}');
	});

	it('detects client_attestation_denied 403 responses', () => {
		assert.equal(isMuseClientAttestationDenied(403, '{"error":{"code":"client_attestation_denied"}}'), true);
		assert.equal(isMuseClientAttestationDenied(403, 'Muse Code subscriptions cover requests from the Muse Code client only.'), true);
		assert.equal(isMuseClientAttestationDenied(401, 'client_attestation_denied'), false);
		assert.equal(isMuseClientAttestationDenied(403, 'forbidden'), false);
	});
});

describe('muse-provider: OAuth key mint, API key validation, usage windows and catalog', () => {
	it('exposes RFC 8628 device-flow spec without scope', () => {
		const spec = museDeviceFlow();
		assert.equal(spec.clientId, '1031625952748946');
		assert.equal(spec.scope, undefined);
		assert.match(spec.deviceCodeUrl, /auth\.meta\.com\/oidc\/device\/authorization/); 
		assert.match(spec.tokenUrl, /auth\.meta\.com\/oidc\/device\/token/);
	});

	it('completes OAuth login, extracts account/plan, and refreshes via /muse-code/key', async () => {
		const calls = [];
		const fakeFetch = async (url, init) => {
			calls.push({ url, init });
			return jsonResponse({
				api_key: 'LLM|fresh-key-1',
				is_subs_active: true,
				email: 'user@example.com',
				plan: 'Muse Pro',
			});
		};
		const session = await completeMuseLogin('dca:identity-123', fakeFetch);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, MUSE_KEY_MINT_URL);
		assert.equal(calls[0].init.headers['x-api-version'], MUSE_API_VERSION);
		assert.equal(session.accessToken, 'LLM|fresh-key-1');
		assert.equal(session.refreshToken, 'dca:identity-123');
		assert.equal(session.authMode, 'oauth');
		assert.equal(session.account, 'user@example.com');
		assert.equal(session.plan, 'Muse Pro');

		const refreshed = await refreshMuse(session, async () => jsonResponse({ api_key: 'LLM|fresh-key-2', is_subs_active: true }));
		assert.equal(refreshed.accessToken, 'LLM|fresh-key-2');
		assert.equal(refreshed.account, 'user@example.com');
		assert.equal(refreshed.plan, 'Muse Pro');
	});

	it('marks 401/403 from /muse-code/key as permanent refresh error', async () => {
		await assert.rejects(
			() => mintMuseKey('dca:expired', async () => jsonResponse({ detail: 'expired' }, 401)),
			(err) => isMusePermanentRefreshError(err) && /expired/i.test(err.message),
		);
	});

	it('parses 5-hour and weekly usage windows, and handles idle omitted subs_usage honestly', () => {
		const active = parseMuseUsage({
			is_subs_active: true,
			plan: 'Muse Max',
			subs_usage: {
				window: { window_duration_mins: 300, used_percent: 42, resets_at: 1_800_000_000 },
				weekly: { used_percent: 15, resets_at: 1_800_500_000 },
			},
		});
		assert.equal(active.supported, true);
		assert.equal(active.plan, 'Muse Max');
		assert.equal(active.windows.length, 2);
		assert.deepEqual(active.windows[0], {
			kind: 'session',
			usedPercent: 42,
			durationMs: 5 * 3600 * 1000,
			resetsAt: 1_800_000_000 * 1000,
		});
		assert.deepEqual(active.windows[1], {
			kind: 'weekly',
			usedPercent: 15,
			durationMs: 7 * 86400 * 1000,
			resetsAt: 1_800_500_000 * 1000,
		});

		const idle = parseMuseUsage({
			is_subs_active: true,
			subs_tier_name: 'Muse Code Everyday Usage',
			subs_usage: null,
		});
		assert.equal(idle.supported, true);
		assert.equal(idle.usageIdle, true);
		assert.equal(idle.plan, 'Muse Code Everyday Usage');
		assert.deepEqual(idle.windows, []);

		const omitted = parseMuseUsage({ is_subs_active: true });
		assert.equal(omitted.usageIdle, true);
		const present = parseMuseUsage({ is_subs_active: true, subs_usage: {} });
		assert.equal(present.usageIdle, undefined);

		assert.throws(() => parseMuseUsage({ require_payment: true }), /payment method/i);
		assert.throws(() => parseMuseUsage({ is_subs_active: false }), /No active Meta Muse subscription/i);
	});

	it('uses the minted subscription tier name as the real plan', () => {
		const usage = parseMuseUsage({
			is_subs_active: true,
			subs_tier_name: 'Muse Code Everyday Usage',
			subs_usage: {
				window: { window_duration_mins: 300, used_percent: 0, resets_at: 1_800_000_000 },
				weekly: { used_percent: 17, resets_at: 1_800_500_000 },
			},
		});
		assert.equal(usage.plan, 'Muse Code Everyday Usage');
		assert.equal(usage.windows.length, 2);
	});

	it('validates API keys against /v1/models, skips refresh, and reports usage unsupported', async () => {
		const okFetch = async (url) => {
			assert.equal(url, MUSE_MODELS_URL);
			return jsonResponse({
				data: [
					{ id: 'muse-spark-1.3' },
					{ id: 'muse-wonder-full-1.0' },
					{ id: 'sam-2' },
					{ id: 'muse-image-1' },
					{ id: 'muse-voice-transcribe' },
				],
			});
		};
		const session = await createMuseApiKeySession('LLM|payg-secret-9876', 'Work Key', okFetch);
		assert.equal(session.authMode, 'api_key');
		assert.equal(session.refreshToken, MUSE_API_KEY_SENTINEL);
		assert.equal(session.account, 'Work Key');
		assert.equal(await refreshMuse(session, async () => { throw new Error('must not refresh'); }), session);
		assert.deepEqual(await fetchMuseUsage(session, async () => { throw new Error('must not fetch'); }), { supported: false });

		await assert.rejects(
			() => createMuseApiKeySession('LLM|bad-key', undefined, async () => jsonResponse({ error: 'invalid_api_key' }, 401)),
			/401/,
		);
	});

	it('filters non-chat models and prettifies new Muse model ids', async () => {
		assert.equal(isMuseChatModelId('muse-wonder-full-1.0'), true);
		assert.equal(isMuseChatModelId('sam-3'), false);
		assert.equal(isMuseChatModelId('muse-image-2'), false);
		assert.equal(isMuseChatModelId('muse-voice-1'), false);
		assert.equal(prettifyMuseModelName('muse-spark-1.3'), 'Muse Spark 1.3');
		assert.equal(prettifyMuseModelName('muse-wonder-full-1.0'), 'Muse Wonder Full 1.0');

		const models = await fetchMuseModels({ accessToken: 'k' }, async () => jsonResponse({
			data: [{ id: 'muse-spark-1.3' }, { id: 'muse-wonder-full-1.0' }, { id: 'muse-image-1' }],
		}));
		assert.deepEqual(models.map((m) => m.id), ['muse-spark-1.3', 'muse-wonder-full-1.0']);
		assert.ok(models[0].reasoning.efforts.some((e) => e.id === 'max'));
		assert.ok(models[1].reasoning.efforts.some((e) => e.id === 'max'));
	});

	it('MuseAdapter retries once with all tools aliased on 403 client_attestation_denied and restores names', async () => {
		const sentBodies = [];
		let callCount = 0;
		const fakeFetch = async (url, init) => {
			assert.equal(url, MUSE_API_URL);
			assert.equal(init.headers['x-api-version'], MUSE_API_VERSION);
			const parsed = JSON.parse(init.body);
			sentBodies.push(parsed);
			callCount += 1;
			if (callCount === 1) {
				return jsonResponse({ error: { code: 'client_attestation_denied', message: 'blocked' } }, 403);
			}
			return sseResponse([
				{ type: 'response.output_item.added', item: { id: 'i1', type: 'function_call', name: 'client_custom_tool', call_id: 'c1', arguments: '' } },
				{ type: 'response.function_call_arguments.delta', item_id: 'i1', delta: '{"x":1}' },
				{ type: 'response.output_item.done', item: { id: 'i1', type: 'function_call', name: 'client_custom_tool', call_id: 'c1', arguments: '' } },
				{ type: 'response.completed', response: { output: [{ id: 'i1', type: 'function_call', name: 'client_custom_tool', call_id: 'c1', arguments: '' }] } },
			]);
		};

		class FakeLlmAdapter {}
		class FakeLlmError extends Error {
			constructor(message, code, extra) {
				super(message);
				this.code = code;
				Object.assign(this, extra);
			}
		}
		const MuseAdapter = createMuseAdapterClass({
			LlmAdapter: FakeLlmAdapter,
			LlmError: FakeLlmError,
			EMPTY_RESPONSE_CODE: 'EMPTY_RESPONSE',
			ModelCatalogCache: class { invalidate() {} },
			ReasoningEffortId: (v) => v,
			attributionHeaders: () => ({}),
			discoverAcrossAccounts: async () => undefined,
			discoverOrRetryAuth: async () => [],
			errorChain: (e) => String(e),
			httpLlmError: async (res) => new FakeLlmError(`HTTP ${res.status}`, 'HTTP_ERROR'),
			idleWatchdog: () => ({ signal: new AbortController().signal, pulse() {}, stop() {} }),
			isDiscoveryAborted: () => false,
			isMissingOrInvalidCredential: () => false,
			jsonBody: () => undefined,
			mapFetchFailure: (_label, err) => err,
			mergeReasoning: (_pref, base) => base,
			proxiedFetch: fakeFetch,
			resetFromFields: () => undefined,
			resolveImages: async (msgs) => msgs,
			streamResponses: async function* (body, _onActivity, transform) {
				const text = await new Response(body).text();
				for (const line of text.split('\n')) {
					if (!line.startsWith('data: ')) continue;
					const event = JSON.parse(line.slice(6));
					yield transform ? transform(event) : event;
				}
			},
			subscriptionRetryPolicy: () => ({}),
			toResponsesInput: (msgs) => ({ input: msgs }),
			toResponsesTools: (tools) => tools.map((t) => ({ type: 'function', name: t.name })),
			unionAccountCatalogs: async () => [],
			DEFAULT_RETRY: {},
			DEFAULT_RATE_LIMIT_WAIT: {},
			DISCOVERY_TIMEOUT_MS: 5000,
		});

		const warnings = [];
		const adapter = new MuseAdapter({
			models: [],
			streamIdleTimeoutMs: 10000,
			tokens: { session: async () => ({ accessToken: 'LLM|sub-key', authMode: 'oauth' }) },
			fetchFn: fakeFetch,
			onWarn: (m) => warnings.push(m),
		});

		const events = [];
		for await (const ev of adapter.stream({ provider: 'muse', model: 'muse-spark-1.3', messages: [], tools: [{ name: 'custom_tool' }] })) {
			events.push(ev);
		}

		assert.equal(sentBodies.length, 2);
		assert.equal(sentBodies[0].tools[0].name, 'custom_tool');
		assert.equal(sentBodies[1].tools[0].name, 'client_custom_tool');
		assert.equal(warnings.length, 1);
		const doneEvent = events.find((e) => e.type === 'response.output_item.done');
		assert.equal(doneEvent.item.name, 'custom_tool');
		assert.equal(doneEvent.item.arguments, '{"x":1}');
	});

	it('reports OAuth usage activity only after a 2xx response with a body', async () => {
		class FakeLlmAdapter {}
		class FakeLlmError extends Error {
			constructor(message, code, extra) {
				super(message);
				this.code = code;
				Object.assign(this, extra);
			}
		}
		const makeAdapter = ({ session, response, onUsageActivity }) => {
			const MuseAdapter = createMuseAdapterClass({
				LlmAdapter: FakeLlmAdapter,
				LlmError: FakeLlmError,
				EMPTY_RESPONSE_CODE: 'EMPTY_RESPONSE',
				ModelCatalogCache: class { invalidate() {} },
				ReasoningEffortId: (v) => v,
				attributionHeaders: () => ({}),
				discoverAcrossAccounts: async () => undefined,
				discoverOrRetryAuth: async () => [],
				errorChain: (e) => String(e),
				httpLlmError: async (res) => new FakeLlmError(`HTTP ${res.status}`, 'HTTP_ERROR'),
				idleWatchdog: () => ({ signal: new AbortController().signal, pulse() {}, stop() {} }),
				isDiscoveryAborted: () => false,
				isMissingOrInvalidCredential: () => false,
				jsonBody: () => undefined,
				mapFetchFailure: (_label, err) => err,
				mergeReasoning: (_pref, base) => base,
				proxiedFetch: async () => response,
				resetFromFields: () => undefined,
				resolveImages: async (msgs) => msgs,
				streamResponses: async function* (body) {
					await new Response(body).text();
				},
				subscriptionRetryPolicy: () => ({}),
				toResponsesInput: (msgs) => ({ input: msgs }),
				toResponsesTools: (tools) => tools.map((t) => ({ type: 'function', name: t.name })),
				unionAccountCatalogs: async () => [],
				DEFAULT_RETRY: {},
				DEFAULT_RATE_LIMIT_WAIT: {},
				DISCOVERY_TIMEOUT_MS: 5000,
			});
			return new MuseAdapter({
				models: [],
				streamIdleTimeoutMs: 10000,
				tokens: { session: async () => session },
				onUsageActivity,
			});
		};
		const consume = async (adapter) => {
			for await (const _ of adapter.streamAccount({ provider: 'muse', model: 'muse-spark-1.3', messages: [] }, 'acct-1')) {}
		};
		const oauth = { accessToken: 'LLM|test-oauth', authMode: 'oauth' };
		const apiKey = { accessToken: 'LLM|test-api-key', authMode: 'api_key' };

		const seen = [];
		await consume(makeAdapter({
			session: oauth,
			response: sseResponse([]),
			onUsageActivity: (account) => seen.push(account),
		}));
		assert.deepEqual(seen, ['acct-1']);

		const seenApiKey = [];
		await consume(makeAdapter({
			session: apiKey,
			response: sseResponse([]),
			onUsageActivity: (account) => seenApiKey.push(account),
		}));
		assert.deepEqual(seenApiKey, []);

		const seenEmpty = [];
		const emptyAdapter = makeAdapter({
			session: oauth,
			response: new Response(null, { status: 204 }),
			onUsageActivity: (account) => seenEmpty.push(account),
		});
		await assert.rejects(() => consume(emptyAdapter), (err) => err.code === 'EMPTY_RESPONSE');
		assert.deepEqual(seenEmpty, []);

		const seenError = [];
		const errorAdapter = makeAdapter({
			session: oauth,
			response: jsonResponse({ error: 'boom' }, 500),
			onUsageActivity: (account) => seenError.push(account),
		});
		await assert.rejects(() => consume(errorAdapter));
		assert.deepEqual(seenError, []);
	});

	it('surfaces MUSE_CODE_CLIENT_RESTRICTED when Meta still returns 403 after full aliasing', async () => {
		class FakeLlmAdapter {}
		class FakeLlmError extends Error {
			constructor(message, code, extra) {
				super(message);
				this.code = code;
				Object.assign(this, extra);
			}
		}
		const MuseAdapter = createMuseAdapterClass({
			LlmAdapter: FakeLlmAdapter,
			LlmError: FakeLlmError,
			EMPTY_RESPONSE_CODE: 'EMPTY_RESPONSE',
			ModelCatalogCache: class { invalidate() {} },
			ReasoningEffortId: (v) => v,
			attributionHeaders: () => ({}),
			discoverAcrossAccounts: async () => undefined,
			discoverOrRetryAuth: async () => [],
			errorChain: (e) => String(e),
			httpLlmError: async (res) => new FakeLlmError(`HTTP ${res.status}`, 'HTTP_ERROR'),
			idleWatchdog: () => ({ signal: new AbortController().signal, pulse() {}, stop() {} }),
			isDiscoveryAborted: () => false,
			isMissingOrInvalidCredential: () => false,
			jsonBody: () => undefined,
			mapFetchFailure: (_label, err) => err,
			mergeReasoning: (_pref, base) => base,
			proxiedFetch: async () => jsonResponse({ error: { code: 'client_attestation_denied' } }, 403),
			resetFromFields: () => undefined,
			resolveImages: async (msgs) => msgs,
			streamResponses: async function* () {},
			subscriptionRetryPolicy: () => ({}),
			toResponsesInput: (msgs) => ({ input: msgs }),
			toResponsesTools: (tools) => tools.map((t) => ({ type: 'function', name: t.name })),
			unionAccountCatalogs: async () => [],
			DEFAULT_RETRY: {},
			DEFAULT_RATE_LIMIT_WAIT: {},
			DISCOVERY_TIMEOUT_MS: 5000,
		});
		const adapter = new MuseAdapter({
			models: [],
			streamIdleTimeoutMs: 10000,
			tokens: { session: async () => ({ accessToken: 'LLM|sub-key', authMode: 'oauth' }) },
		});
		await assert.rejects(async () => {
			for await (const _ of adapter.stream({ provider: 'muse', model: 'muse-spark-1.3', messages: [], tools: [{ name: 'bash' }] })) {}
		}, (err) => err.code === MUSE_CLIENT_RESTRICTED_CODE && err.status === 403);
	});
});

it('Muse persists only numeric quota data, isolated by account, and drops expired windows', async t => {
  const { mkdtemp, rm, readdir, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createMuseUsageCache } = await import('../components/subscriptions/lib/muse-provider.js');
  const dir = await mkdtemp(join(tmpdir(), 'muse-windows-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = Date.now();
  const account = 'private@example.com';
  await createMuseUsageCache(dir).record(account, { secret: 'DO_NOT_SAVE', windows: [
    { kind: 'session', usedPercent: 0, resetsAt: start + 60000, extra: 'DO_NOT_SAVE' },
    { kind: 'weekly', usedPercent: 70, resetsAt: start + 120000 },
  ] }, start);
  const [file] = await readdir(dir);
  assert.ok(!file.includes(account));
  assert.doesNotMatch(await readFile(join(dir, file), 'utf8'), /private|DO_NOT_SAVE/);
  const cache = createMuseUsageCache(dir);
  assert.equal(await cache.read('other'), undefined);
  assert.equal((await cache.read(account, start)).measuredAt, start);
  assert.deepEqual((await cache.read(account, start + 60000)).windows.map(w => w.usedPercent), [70]);
  assert.equal(await cache.read(account, start + 120000), undefined);
});

it('MuseAdapter records local numeric metrics on success without persisting content or IDs', async (t) => {
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createAgyMetricsStore } = await import('../components/subscriptions/lib/antigravity-metrics-store.js');
  const dir = mkdtempSync(join(tmpdir(), 'muse-metrics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'metrics.json');
  const store = createAgyMetricsStore({ file });
  class LocalAdapter {}
  class LocalError extends Error { constructor(m, code, extra) { super(m); this.code = code; if (extra) Object.assign(this, extra); } }
  class LocalCatalog { async get(fn) { return fn(); } lastKnown() { return undefined; } invalidate() {} }
  const MuseAdapter = createMuseAdapterClass({
    LlmAdapter: LocalAdapter,
    LlmError: LocalError,
    EMPTY_RESPONSE_CODE: 'EMPTY_RESPONSE',
    ModelCatalogCache: LocalCatalog,
    ReasoningEffortId: (v) => v,
    attributionHeaders: () => ({}),
    discoverAcrossAccounts: async () => undefined,
    discoverOrRetryAuth: async () => [],
    errorChain: (e) => String(e?.message ?? e),
    httpLlmError: async (res) => new LocalError(`HTTP ${res.status}`, 'REQUEST', { status: res.status }),
    idleWatchdog: (signal) => ({ signal, pulse() {}, stop() {} }),
    isDiscoveryAborted: () => false,
    isMissingOrInvalidCredential: () => false,
    jsonBody: () => undefined,
    mapFetchFailure: (_label, err) => err,
    mergeReasoning: (_pref, base) => base,
    proxiedFetch: async () => new Response('data: {}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    resetFromFields: () => undefined,
    resolveImages: async (msgs) => msgs,
    streamResponses: async function* () {
      yield { type: 'text-delta', text: 'secret answer' };
      yield { type: 'usage', usage: { inputTokens: 88, outputTokens: 21, cacheReadTokens: 512 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
    subscriptionRetryPolicy: () => ({}),
    toResponsesInput: (msgs) => ({ input: msgs }),
    toResponsesTools: (tools) => tools.map((tool) => ({ type: 'function', name: tool.name })),
    unionAccountCatalogs: async () => [],
    DEFAULT_RETRY: {},
    DEFAULT_RATE_LIMIT_WAIT: {},
    DISCOVERY_TIMEOUT_MS: 5000,
  });
  const adapter = new MuseAdapter({
    models: [],
    streamIdleTimeoutMs: 10000,
    tokens: { session: async () => ({ accessToken: 'LLM|sub-key', authMode: 'oauth' }) },
    onMetrics: store.record,
    isDelegated: (sessionId) => sessionId === 'subagent-session-secret',
  });
  for await (const _ of adapter.stream({
    provider: 'muse',
    model: 'muse-spark-1.3',
    sessionId: 'subagent-session-secret',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'secret muse prompt' }] }],
  })) {}
  await store.flush();
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /subagent-session-secret|secret muse prompt|secret answer|muse-spark-1\.3/u);
  const day = store.snapshot().days.find((d) => d.provider === 'muse');
  assert.ok(day);
  assert.equal(day.transport, 'http');
  assert.equal(day.requests, 1);
  assert.equal(day.measured, 1);
  assert.equal(day.inputTokens, 88);
  assert.equal(day.cacheReadTokens, 512);
  assert.equal(day.cacheWriteTokens, 0);
  assert.equal(day.outputTokens, 21);
  assert.equal(day.delegated, 1);
});
