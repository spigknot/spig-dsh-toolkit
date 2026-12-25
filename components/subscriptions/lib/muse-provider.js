/**
 * Meta Muse Code subscription & API-key provider for spig-dsh-toolkit.
 *
 * Supports two authentication modes in the same provider route (`muse`):
 *   1. OAuth (RFC 8628 device flow via `auth.meta.com`) — stores the non-renewable
 *      `dca:` identity token as `refreshToken`, mints short-lived `LLM|` inference
 *      keys via `POST https://api.meta.ai/muse-code/key`, and reads 5-hour + weekly
 *      subscription quota from `response.subscription_usage` or legacy `subs_usage`.
 *   2. API Key (Meta Model API pay-as-you-go or direct key) — validated against
 *      `GET https://api.meta.ai/v1/models` on save, never expires, and reports
 *      `{ supported: false }` for subscription quota windows.
 */

import { createHash } from "node:crypto";
import { parseSse } from "./translate/sse.js";
import { observeProviderMetrics } from "./antigravity-metrics-store.js";
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
	MUSE_API_VERSION,
	MUSE_CLIENT_RESTRICTED_CODE,
	MUSE_CLIENT_RESTRICTED_MESSAGE,
	adaptMuseResponsesBody,
	createMuseSseTransform,
	isMuseClientAttestationDenied,
} from "./muse-wire.js";

export const MUSE_CLIENT_ID = "1031625952748946";
export const MUSE_DEVICE_AUTH_URL = "https://auth.meta.com/oidc/device/authorization/";
export const MUSE_DEVICE_TOKEN_URL = "https://auth.meta.com/oidc/device/token/";
export const MUSE_KEY_MINT_URL = "https://api.meta.ai/muse-code/key";
export const MUSE_API_URL = "https://api.meta.ai/v1/responses";
export const MUSE_MODELS_URL = "https://api.meta.ai/v1/models";

/** Meta's minted inference keys live ~24h; re-mint 6h ahead of expiry. */
export const MUSE_KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const MUSE_PREEMPT_MS = 6 * 60 * 60 * 1000;
export const MUSE_CONTEXT_WINDOW = 1_048_576;
export const MUSE_DEFAULT_MAX_TOKENS = 131_072;
export const MUSE_API_KEY_SENTINEL = "muse-api-key";

const SESSION_WINDOW_SECONDS = 5 * 3600;
const WEEKLY_WINDOW_SECONDS = 7 * 86400;
const NON_CHAT_PREFIXES = ["sam-", "muse-image-", "muse-voice-"];
const MUSE_MODALITIES = ["text", "image"];
const MUSE_RESET_FIELDS = ["retry_after", "retry_after_seconds", "resets_at", "reset_at"];

/** Known Spark models with display names and whether they support `max` effort. */
const KNOWN_MUSE_MODELS = {
	"muse-spark-1.1": { name: "Muse Spark 1.1", max: false },
	"muse-spark-1.2": { name: "Muse Spark 1.2", max: false },
	"muse-spark-1.2-contributor": { name: "Muse Spark 1.2 Contributor", max: false },
	"muse-spark-1.3": { name: "Muse Spark 1.3", max: true },
	"muse-spark-1.3-contributor": { name: "Muse Spark 1.3 Contributor", max: false },
};

export const MUSE_DEFAULT_MODELS = Object.entries(KNOWN_MUSE_MODELS).map(([id, meta]) => ({
	id,
	name: meta.name,
	contextWindow: MUSE_CONTEXT_WINDOW,
	maxTokens: MUSE_DEFAULT_MAX_TOKENS,
	inputModalities: MUSE_MODALITIES,
}));

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function trustedHttpUrl(value) {
	if (typeof value !== "string" || value.length === 0) return undefined;
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
		return parsed.href;
	} catch {
		return undefined;
	}
}

function matchesWindow(seconds, expected) {
	return seconds >= expected * 0.95 && seconds <= expected * 1.05;
}

function errorDetailFromJson(payload) {
	if (!isRecord(payload)) return "";
	for (const field of ["error_description", "detail", "message", "error"]) {
		const value = payload[field];
		if (typeof value === "string" && value.trim().length > 0) return `: ${value.trim()}`;
	}
	return "";
}

/** Permanent refresh failure when Meta rejects a non-renewable `dca:` identity token. */
export class MusePermanentRefreshError extends Error {
	constructor(message, status) {
		super(message);
		this.name = "MusePermanentRefreshError";
		this.permanent = true;
		this.status = status;
	}
}

export function isMusePermanentRefreshError(error) {
	return error instanceof MusePermanentRefreshError || error?.permanent === true;
}

/** RFC 8628 device-flow spec for Meta Muse Code. */
export function museDeviceFlow(fetchFn) {
	return {
		clientId: MUSE_CLIENT_ID,
		deviceCodeUrl: MUSE_DEVICE_AUTH_URL,
		tokenUrl: MUSE_DEVICE_TOKEN_URL,
		...(fetchFn === undefined ? {} : { fetchFn }),
	};
}

function extractAccountAndPlan(payload) {
	if (!isRecord(payload)) return {};
	const email = nonEmptyString(payload.email)
		?? (isRecord(payload.user) ? nonEmptyString(payload.user.email) : undefined);
	const plan = nonEmptyString(payload.subs_tier_name)
		?? nonEmptyString(payload.plan)
		?? nonEmptyString(payload.plan_name)
		?? nonEmptyString(payload.subscription_tier)
		?? (isRecord(payload.subscription) ? nonEmptyString(payload.subscription.plan ?? payload.subscription.tier) : undefined);
	return {
		...(email === undefined ? {} : { account: email }),
		...(plan === undefined ? {} : { plan }),
	};
}

/**
 * Exchange a `dca:` device identity token for a short-lived Meta Model API key.
 * @param {string} identityToken
 * @param {typeof fetch} fetchFn
 * @param {AbortSignal} [signal]
 */
export async function mintMuseKey(identityToken, fetchFn, signal) {
	const response = await fetchFn(MUSE_KEY_MINT_URL, {
		method: "POST",
		headers: {
			"accept": "application/json",
			"authorization": `Bearer ${identityToken}`,
			"content-type": "application/json",
			"x-api-version": MUSE_API_VERSION,
		},
		body: "{}",
		...(signal === undefined ? {} : { signal }),
	});
	const payload = await response.json().catch(() => undefined);
	if (response.status === 401 || response.status === 403) {
		throw new MusePermanentRefreshError(
			`Meta Muse session expired (HTTP ${response.status}); sign in again${errorDetailFromJson(payload)}`,
			response.status,
		);
	}
	if (!response.ok) {
		throw new Error(`Meta Muse key mint failed (HTTP ${response.status})${errorDetailFromJson(payload)}`);
	}
	if (!isRecord(payload)) {
		throw new Error("Meta Muse key mint returned an invalid JSON payload");
	}
	if (payload.require_payment === true) {
		const actionUrl = trustedHttpUrl(payload.action_url);
		throw new Error(
			`Meta Muse requires a payment method before issuing a key.${actionUrl ? ` Complete setup at ${actionUrl}` : " Finish setup at dev.meta.ai."}`,
		);
	}
	if (payload.is_subs_active === false) {
		const actionUrl = trustedHttpUrl(payload.action_url);
		throw new Error(
			`No active Muse Code subscription was found for this Meta account.${actionUrl ? ` Manage subscription at ${actionUrl}` : ""}`,
		);
	}
	const apiKey = nonEmptyString(payload.api_key);
	if (apiKey === undefined) {
		const actionUrl = trustedHttpUrl(payload.action_url);
		throw new Error(
			`Meta Muse did not issue an inference key.${actionUrl ? ` Complete setup at ${actionUrl}` : ""}`,
		);
	}
	return {
		apiKey,
		...extractAccountAndPlan(payload),
		payload,
	};
}

/** Complete a Meta OAuth device-flow login into a storable subscription session. */
export async function completeMuseLogin(identityToken, fetchFn, signal) {
	const minted = await mintMuseKey(identityToken, fetchFn, signal);
	return {
		accessToken: minted.apiKey,
		refreshToken: identityToken,
		expiresAt: Date.now() + MUSE_KEY_LIFETIME_MS,
		authMode: "oauth",
		...(minted.account === undefined ? {} : { account: minted.account }),
		...(minted.plan === undefined ? {} : { plan: minted.plan }),
	};
}

/** Re-mint an OAuth session's inference key; API-key sessions do not expire. */
export async function refreshMuse(session, fetchFn, signal) {
	if (session.authMode === "api_key") return session;
	const minted = await mintMuseKey(session.refreshToken, fetchFn, signal);
	const account = minted.account ?? session.account;
	const plan = minted.plan ?? session.plan;
	return {
		...session,
		accessToken: minted.apiKey,
		expiresAt: Date.now() + MUSE_KEY_LIFETIME_MS,
		authMode: "oauth",
		...(account === undefined ? {} : { account }),
		...(plan === undefined ? {} : { plan }),
	};
}

function maskedApiKeyLabel(apiKey) {
	const tail = apiKey.length >= 4 ? apiKey.slice(-4) : apiKey;
	return `API Key (…${tail})`;
}

/**
 * Validate a Meta Model API key against `GET /v1/models` and build a storable session.
 * @param {string} rawApiKey
 * @param {string | undefined} rawLabel
 * @param {typeof fetch} fetchFn
 * @param {AbortSignal} [signal]
 */
export async function createMuseApiKeySession(rawApiKey, rawLabel, fetchFn, signal) {
	const apiKey = typeof rawApiKey === "string" ? rawApiKey.trim() : "";
	if (apiKey.length === 0 || /[\s\u0000-\u001f\u007f]/.test(apiKey)) {
		throw new Error("API key must be a non-empty string without whitespace or control characters.");
	}
	const label = nonEmptyString(rawLabel);
	if (label !== undefined && (label.length > 80 || /[\u0000-\u001f\u007f]/.test(label))) {
		throw new Error("Account label must be a single line of at most 80 characters.");
	}

	// Validate live against /v1/models so invalid or revoked keys fail immediately.
	const models = await fetchMuseModels({ accessToken: apiKey }, fetchFn, signal);
	if (models.length === 0) {
		throw new Error("Meta API key was accepted, but no chat models were returned for this account.");
	}

	return {
		accessToken: apiKey,
		refreshToken: MUSE_API_KEY_SENTINEL,
		expiresAt: Number.MAX_SAFE_INTEGER,
		authMode: "api_key",
		account: label ?? maskedApiKeyLabel(apiKey),
		plan: "API Key",
	};
}

function parseEpochResetMs(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	// Meta reports resets_at in Unix epoch seconds.
	const ms = value < 1e12 ? value * 1000 : value;
	return Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

/**
 * Parse Meta's `POST /muse-code/key` response into the Subscriptions `UsageSnapshot` shape.
 * @param {unknown} payload
 */
export function parseMuseUsage(payload) {
	if (!isRecord(payload)) throw new Error("Meta Muse usage: invalid response payload");
	if (payload.require_payment === true) {
		throw new Error("Meta Muse requires a payment method; finish setup at dev.meta.ai.");
	}
	if (payload.is_subs_active === false) {
		throw new Error("No active Meta Muse subscription was found for this login.");
	}
	const { plan } = extractAccountAndPlan(payload);
	const meta = plan === undefined ? {} : { plan };

	// Meta omits `subs_usage` while the 5-hour rolling window is idle; the whole
	// object may be absent even when the weekly window has usage. Keep that
	// state explicit so consumers can distinguish it from an active window.
	if (payload.subs_usage === undefined || payload.subs_usage === null) {
		return { supported: true, usageIdle: true, windows: [], ...meta };
	}
	if (!isRecord(payload.subs_usage)) {
		throw new Error("Meta Muse usage: malformed subs_usage object");
	}

	const windows = [];
	const primary = payload.subs_usage.window;
	if (isRecord(primary) && typeof primary.used_percent === "number" && Number.isFinite(primary.used_percent) && primary.used_percent >= 0) {
		const mins = typeof primary.window_duration_mins === "number" && Number.isFinite(primary.window_duration_mins) && primary.window_duration_mins > 0
			? primary.window_duration_mins
			: 300;
		const seconds = Math.round(mins) * 60;
		const resetsAt = parseEpochResetMs(primary.resets_at);
		windows.push({
			kind: matchesWindow(seconds, SESSION_WINDOW_SECONDS) ? "session" : matchesWindow(seconds, WEEKLY_WINDOW_SECONDS) ? "weekly" : "other",
			usedPercent: primary.used_percent,
			durationMs: seconds * 1000,
			...(resetsAt === undefined ? {} : { resetsAt }),
		});
	}

	const weekly = payload.subs_usage.weekly;
	if (isRecord(weekly) && typeof weekly.used_percent === "number" && Number.isFinite(weekly.used_percent) && weekly.used_percent >= 0) {
		const resetsAt = parseEpochResetMs(weekly.resets_at);
		windows.push({
			kind: "weekly",
			usedPercent: weekly.used_percent,
			durationMs: WEEKLY_WINDOW_SECONDS * 1000,
			...(resetsAt === undefined ? {} : { resetsAt }),
		});
	}

	return {
		supported: true,
		windows,
		...meta,
	};
}

/** Per-account last observation, not a new measurement on every poll. Never
 * persist the event itself, the account id, the plan, credentials or prompts. */
export function createMuseUsageCache(directory) {
	const file = account => join(directory, createHash('sha256').update(account).digest('hex') + '.json');
	const pending = new Map();
	function clean(snapshot, now) {
		if (!Number.isFinite(snapshot?.measuredAt) || snapshot.measuredAt > now || !Array.isArray(snapshot.windows)) return;
		const windows = snapshot.windows.filter(w => ['session', 'weekly'].includes(w?.kind)
			&& Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && Number.isFinite(w.resetsAt) && w.resetsAt > now)
			.map(({ kind, usedPercent, resetsAt, durationMs }) => ({ kind, usedPercent, resetsAt,
				...(Number.isFinite(durationMs) ? { durationMs } : {}) }));
		if (windows.length) return { supported: true, measuredAt: snapshot.measuredAt, windows };
	}
	return {
		async read(account, now = Date.now()) {
			await pending.get(account);
			try { return clean(JSON.parse(await readFile(file(account), 'utf8')), now); } catch { return undefined; }
		},
		record(account, snapshot, measuredAt = Date.now()) {
			const data = clean({ measuredAt, windows: snapshot.windows }, measuredAt);
			if (!data) return Promise.resolve();
			const write = async () => {
				const path = file(account);
				const temp = `${path}.${randomUUID()}.tmp`;
				try {
					await mkdir(directory, { recursive: true });
					await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
					await rename(temp, path);
				} catch { await rm(temp, { force: true }).catch(() => {}); }
			};
			const task = (pending.get(account) ?? Promise.resolve()).then(write);
			pending.set(account, task);
			return task.finally(() => { if (pending.get(account) === task) pending.delete(account); });
		},
	};
}

/** Meta sends subscription_usage *after* completed/incomplete. Forward ordinary
 * frames immediately, holding only the terminal frame for a bounded trailer.
 * The generic Responses translator still owns finish, failure and replay. */
export function museUsageStream(body, onUsage, onActivity, trailerMs = 750) {
	const abort = new AbortController();
	const input = body.pipeThrough(new TransformStream(), { signal: abort.signal });
	const encoder = new TextEncoder();
	async function* frames() {
		let terminal, timer, measured = false;
		try {
			for await (const { data } of parseSse(input, onActivity)) {
				let event;
				try { event = JSON.parse(data); } catch { /* leave malformed non-trailer data to the translator */ }
				if (event?.type === 'response.subscription_usage') {
					if (isRecord(event.subscription)) {
						const snapshot = parseMuseUsage({ subs_usage: event.subscription });
						if (snapshot.windows.length) {
							onUsage(snapshot);
							measured = true;
						}
					}
					if (terminal && measured) break;
					continue;
				}
				if (terminal) {
					if (data === '[DONE]') break;
					continue;
				}
				const bytes = encoder.encode(`data: ${data.replaceAll('\n', '\ndata: ')}\n\n`);
				if (event?.type === 'response.completed' || event?.type === 'response.incomplete') {
					terminal = bytes;
					if (measured) break;
					timer = setTimeout(() => abort.abort(), trailerMs);
				} else yield bytes;
			}
		} catch (error) {
			// A trailer timeout/transport failure cannot undo a complete response.
			if (!terminal) throw error;
		} finally {
			clearTimeout(timer);
			abort.abort();
		}
		if (terminal) yield terminal;
	}
	const iterator = frames();
	return new ReadableStream({
		async pull(controller) {
			const { value, done } = await iterator.next();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		cancel() { abort.abort(); return iterator.return(); },
	});
}

/**
 * Fetch 5-hour and weekly quota windows for a Muse OAuth session.
 * API-key sessions do not have a `dca:` device token and report `{ supported: false }`.
 */
export async function fetchMuseUsage(session, fetchFn, signal) {
	if (session.authMode === "api_key" || typeof session.refreshToken !== "string" || !session.refreshToken.startsWith("dca:")) {
		return { supported: false };
	}
	const response = await fetchFn(MUSE_KEY_MINT_URL, {
		method: "POST",
		headers: {
			"accept": "application/json",
			"authorization": `Bearer ${session.refreshToken}`,
			"content-type": "application/json",
			"x-api-version": MUSE_API_VERSION,
		},
		body: "{}",
		...(signal === undefined ? {} : { signal }),
	});
	const payload = await response.json().catch(() => undefined);
	if (response.status === 401 || response.status === 403) {
		throw new Error(`Meta Muse session expired (HTTP ${response.status}); sign in again${errorDetailFromJson(payload)}`);
	}
	if (!response.ok) {
		throw new Error(`Meta Muse usage failed (HTTP ${response.status})${errorDetailFromJson(payload)}`);
	}
	return parseMuseUsage(payload);
}

export function isMuseChatModelId(id) {
	return typeof id === "string" && id.length > 0 && !NON_CHAT_PREFIXES.some((prefix) => id.startsWith(prefix));
}

export function prettifyMuseModelName(id) {
	const known = KNOWN_MUSE_MODELS[id];
	if (known !== undefined) return known.name;
	if (!id.startsWith("muse-")) return id;
	return id
		.split("-")
		.map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
		.join(" ");
}

export function museModelReasoning(id, ReasoningEffortId = (value) => value) {
	const supportsMax = KNOWN_MUSE_MODELS[id]?.max === true || /^muse-wonder/i.test(id);
	const tiers = ["minimal", "low", "medium", "high", "xhigh", ...(supportsMax ? ["max"] : [])];
	const labels = {
		minimal: "Minimal",
		low: "Low",
		medium: "Medium",
		high: "High",
		xhigh: "Extra High",
		max: "Max",
	};
	return {
		efforts: tiers.map((tier) => ({ id: ReasoningEffortId(tier), name: labels[tier] })),
		defaultEffort: ReasoningEffortId("high"),
	};
}

/**
 * Fetch live chat models from `GET https://api.meta.ai/v1/models`.
 * @param {{ accessToken: string }} session
 * @param {typeof fetch} fetchFn
 * @param {AbortSignal} [signal]
 * @param {(id: string) => unknown} [ReasoningEffortId]
 */
export async function fetchMuseModels(session, fetchFn, signal, ReasoningEffortId = (value) => value) {
	const response = await fetchFn(MUSE_MODELS_URL, {
		headers: {
			"authorization": `Bearer ${session.accessToken}`,
			"accept": "application/json",
			"x-api-version": MUSE_API_VERSION,
		},
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		const payload = await response.json().catch(() => undefined);
		throw new Error(`Meta Muse models request failed (HTTP ${response.status})${errorDetailFromJson(payload)}`);
	}
	const payload = await response.json().catch(() => undefined);
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		throw new Error("Meta Muse models endpoint returned no data array");
	}
	const seen = new Set();
	const discovered = [];
	for (const entry of payload.data) {
		if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0 || seen.has(entry.id)) continue;
		if (!isMuseChatModelId(entry.id)) continue;
		seen.add(entry.id);
		discovered.push({
			id: entry.id,
			name: prettifyMuseModelName(entry.id),
			contextWindow: MUSE_CONTEXT_WINDOW,
			maxTokens: MUSE_DEFAULT_MAX_TOKENS,
			inputModalities: MUSE_MODALITIES,
			reasoning: museModelReasoning(entry.id, ReasoningEffortId),
		});
	}
	if (discovered.length === 0) {
		throw new Error("Meta Muse models endpoint returned an empty chat catalog");
	}
	return discovered;
}

/**
 * Build the `MuseAdapter` class bound to the subscriptions runtime helpers.
 * Keeping runtime dependencies injected avoids duplicating host plumbing and
 * allows offline unit tests without loading the full DSH host.
 */
export function createMuseAdapterClass(deps) {
	const {
		LlmAdapter,
		LlmError,
		EMPTY_RESPONSE_CODE,
		ModelCatalogCache,
		ReasoningEffortId,
		attributionHeaders,
		discoverAcrossAccounts,
		discoverOrRetryAuth,
		errorChain,
		httpLlmError,
		idleWatchdog,
		isDiscoveryAborted,
		isMissingOrInvalidCredential,
		jsonBody,
		mapFetchFailure,
		mergeReasoning,
		proxiedFetch,
		resetFromFields,
		resolveImages,
		streamResponses,
		subscriptionRetryPolicy,
		toResponsesInput,
		toResponsesTools,
		reconcileResponsesInputToolCalls,
		unionAccountCatalogs,
		DEFAULT_RETRY,
		DEFAULT_RATE_LIMIT_WAIT,
		DISCOVERY_TIMEOUT_MS,
	} = deps;

	const museRateLimitReset = (_response, body, now) => resetFromFields(jsonBody(body), MUSE_RESET_FIELDS, now);

	return class MuseAdapter extends LlmAdapter {
		constructor(options) {
			super();
			this.options = options;
			this.accountCatalogs = new Map();
			this.accountCatalogsInvalidated = false;
			this.invalidatedAccounts = new Set();
			this.catalogOwner = undefined;
			this.catalog = new ModelCatalogCache(options.catalogStore, undefined, options.onCatalogChanged);
		}

		async fetchCatalog(account, signal) {
			const session = await this.options.tokens.session(account);
			return fetchMuseModels(session, this.options.fetchFn ?? proxiedFetch, signal, ReasoningEffortId);
		}

		clearAccountCatalog(account) {
			if (account === undefined) {
				this.accountCatalogsInvalidated = true;
				this.invalidatedAccounts.clear();
				for (const cache of this.accountCatalogs.values()) cache.invalidate();
				this.accountCatalogs.clear();
			} else {
				this.invalidatedAccounts.add(account);
				this.accountCatalogs.get(account)?.invalidate();
				this.accountCatalogs.delete(account);
			}
			if (account === undefined || this.catalogOwner === account || this.catalogOwner === undefined) {
				this.catalogOwner = undefined;
				this.catalog.invalidate();
			}
		}

		async catalogFor(account) {
			const defaultKey = await this.options.tokens.defaultAccount();
			const key = account ?? defaultKey;
			if (key === undefined || key === defaultKey) {
				if (this.catalogOwner !== undefined && this.catalogOwner !== defaultKey) this.catalog.invalidate();
				this.catalogOwner = defaultKey;
				return this.catalog;
			}
			let cache = this.accountCatalogs.get(key);
			if (cache === undefined) {
				cache = new ModelCatalogCache(this.options.accountCatalogStore?.(key), undefined, this.options.onCatalogChanged);
				const invalidated = this.invalidatedAccounts.delete(key);
				if (this.accountCatalogsInvalidated || invalidated) cache.invalidate();
				this.accountCatalogs.set(key, cache);
			}
			return cache;
		}

		listed(provider, discovered) {
			return discovered.map((model) => ({
				provider,
				id: model.id,
				name: model.name,
				inputModalities: model.inputModalities ?? MUSE_MODALITIES,
			}));
		}

		providerInfo(provider) {
			return { id: provider, name: "Muse (Spig Toolkit)" };
		}

		providerRetryPolicy(provider) {
			return subscriptionRetryPolicy(DEFAULT_RETRY, this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT, `muse: provider "${provider}" retryPolicy`);
		}

		staticModels(provider) {
			return this.options.models.map((model) => ({
				provider,
				id: model.id,
				name: model.name ?? prettifyMuseModelName(model.id),
				inputModalities: model.inputModalities ?? MUSE_MODALITIES,
			}));
		}

		async listModels(provider) {
			const own = await this.listOwnModels(provider, undefined, undefined, true);
			const pool = this.options.pool?.();
			if (pool === undefined) return own;
			const extra = await pool.modelsForProvider(provider);
			const seen = new Set(own.map((model) => model.id));
			return [...own, ...extra.filter((model) => !seen.has(model.id))];
		}

		async listOwnModels(provider, account, signal, preferCached = false) {
			if (account === undefined) {
				const accounts = (await this.options.tokens.list()).map((entry) => entry.key);
				if (accounts.length === 0) return [];
				return unionAccountCatalogs(accounts, (key, accountSignal) => this.listOwnModels(provider, key, accountSignal, preferCached), {
					timeoutMs: DISCOVERY_TIMEOUT_MS,
					...(signal === undefined ? {} : { signal }),
				});
			}
			if (!await this.options.tokens.hasSession(account)) return [];
			if (!this.options.discovery) return this.staticModels(provider);
			const catalog = await this.catalogFor(account);
			try {
				return this.listed(
					provider,
					await catalog.get(
						() => discoverOrRetryAuth((force) => this.options.tokens.session(account, force), catalog, () => this.fetchCatalog(account, signal)),
						preferCached,
					),
				);
			} catch (error) {
				if (isDiscoveryAborted(error, signal)) throw error;
				if (isMissingOrInvalidCredential(error)) return [];
				this.options.onWarn?.(`muse model discovery failed; using the built-in catalog (${errorChain(error)})`);
				return this.staticModels(provider);
			}
		}

		async discovered(model) {
			if (!this.options.discovery) return undefined;
			return discoverAcrossAccounts((await this.options.tokens.list()).map((entry) => entry.key), async (account) => {
				return (await (await this.catalogFor(account)).resolve(() => this.fetchCatalog(account)))?.find((entry) => entry.id === model);
			});
		}

		async resolveModel(provider, model) {
			const pool = this.options.pool?.();
			if (pool !== undefined && await pool.owns(provider, model)) return pool.resolveModel(provider, model);
			return this.resolveOwnModel(provider, model);
		}

		async resolveOwnModel(provider, model) {
			const discovered = await this.discovered(model);
			const configured = this.options.models.find((entry) => entry.id === model);
			const baseReasoning = discovered?.reasoning ?? museModelReasoning(model, ReasoningEffortId);
			const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), baseReasoning);
			return {
				provider,
				id: model,
				name: discovered?.name ?? configured?.name ?? prettifyMuseModelName(model),
				inputModalities: configured?.inputModalities ?? discovered?.inputModalities ?? MUSE_MODALITIES,
				context: { contextWindow: discovered?.contextWindow ?? configured?.contextWindow ?? MUSE_CONTEXT_WINDOW },
				defaultMaxTokens: configured?.maxTokens ?? discovered?.maxTokens ?? MUSE_DEFAULT_MAX_TOKENS,
				...(reasoning === undefined ? {} : { reasoning }),
			};
		}

		async *stream(options) {
			const pool = this.options.pool?.();
			if (pool !== undefined && await pool.owns(options.provider, options.model)) {
				yield* pool.stream(options);
				return;
			}
			yield* this.streamCore(options);
		}

		streamAccount(options, account) {
			return this.streamCore(options, account);
		}

		async buildBaseBody(options, signal) {
			const resolved = toResponsesInput(
				await resolveImages(options.messages, this.options.resolveAttachments?.(), signal),
				options.system,
				undefined,
				{ provider: options.provider, model: options.model },
			);
			const input = typeof reconcileResponsesInputToolCalls === "function"
				? reconcileResponsesInputToolCalls(resolved.input)
				: resolved.input;
			const rawCacheKey = options.sessionId !== undefined && options.sessionId !== null ? String(options.sessionId) : "";
			const cacheKey = rawCacheKey.length === 0
				? undefined
				: rawCacheKey.length <= 64
					? rawCacheKey
					: `pck_${createHash("sha256").update(rawCacheKey, "utf8").digest("base64url").slice(0, 56)}`;
			return {
				model: options.model,
				...(resolved.instructions === undefined ? {} : { instructions: resolved.instructions }),
				input,
				...(options.tools !== undefined && options.tools.length > 0 ? {
					tools: toResponsesTools(options.tools, { strict: false }),
					tool_choice: "auto",
					parallel_tool_calls: true,
				} : {}),
				...(options.maxTokens !== undefined ? { max_output_tokens: options.maxTokens } : {}),
				...(options.reasoningEffort !== undefined ? { reasoning: { effort: String(options.reasoningEffort), summary: "auto" } } : {}),
				...(cacheKey === undefined ? {} : { prompt_cache_key: cacheKey }),
				store: false,
				stream: true,
			};
		}

		async sendRequest(baseBody, session, aliasMode, signal) {
			const adapted = adaptMuseResponsesBody(baseBody, { aliasMode });
			const fetchFn = this.options.fetchFn ?? proxiedFetch;
			const response = await fetchFn(MUSE_API_URL, {
				method: "POST",
				headers: {
					"authorization": `Bearer ${session.accessToken}`,
					"accept": "text/event-stream",
					"content-type": "application/json",
					"x-api-version": MUSE_API_VERSION,
					...attributionHeaders(),
				},
				body: JSON.stringify(adapted.body),
				signal,
			});
			return { response, plan: adapted.plan };
		}

		async *streamCore(options, account) {
			const startedAt = performance.now();
			const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
			try {
				let session = await this.options.tokens.session(account);
				const baseBody = await this.buildBaseBody(options, watchdog.signal);
				let aliasMode = session.authMode === "api_key" ? "none" : "colliding";
				let attempt = await this.sendRequest(baseBody, session, aliasMode, watchdog.signal);

				if (attempt.response.status === 401 && session.authMode !== "api_key") {
					session = await this.options.tokens.session(account, true);
					attempt = await this.sendRequest(baseBody, session, aliasMode, watchdog.signal);
				}

				// One-shot reactive fallback: if Meta refuses with client_attestation_denied,
				// retry once with every flat function tool aliased.
				if (attempt.response.status === 403 && Array.isArray(baseBody.tools) && baseBody.tools.length > 0 && aliasMode !== "all") {
					const errorBody = await attempt.response.clone().text().catch(() => "");
					if (isMuseClientAttestationDenied(attempt.response.status, errorBody)) {
						aliasMode = "all";
						this.options.onWarn?.(`muse gate refused tool names; retrying with all ${baseBody.tools.length} tool(s) aliased`);
						attempt = await this.sendRequest(baseBody, session, aliasMode, watchdog.signal);
					}
				}

				if (!attempt.response.ok) {
					if (attempt.response.status === 403) {
						const errorBody = await attempt.response.clone().text().catch(() => "");
						if (isMuseClientAttestationDenied(attempt.response.status, errorBody)) {
							throw new LlmError(MUSE_CLIENT_RESTRICTED_MESSAGE, MUSE_CLIENT_RESTRICTED_CODE, { status: 403 });
						}
					}
					throw await httpLlmError(attempt.response, "muse API", {
						rateLimitReset: museRateLimitReset,
						...(this.options.onWarn === undefined ? {} : { onWarn: this.options.onWarn }),
					});
				}

				if (attempt.response.body === null) {
					throw new LlmError("muse API returned no response body", EMPTY_RESPONSE_CODE);
				}

				// A successful OAuth inference can open a rolling window that the last
				// key-mint reported as idle. Let the runtime invalidate that idle
				// snapshot before the next usage poll.
				if (session.authMode === "oauth") this.options.onUsageActivity?.(account);

				const transform = createMuseSseTransform(attempt.plan.reverse);
				const pulse = () => watchdog.pulse();
				const body = session.authMode === 'oauth' && account && this.options.onSubscriptionUsage
					? museUsageStream(attempt.response.body, usage => this.options.onSubscriptionUsage(account, usage), pulse)
					: attempt.response.body;
				yield* observeProviderMetrics(streamResponses(body, pulse, transform), {
					sink: this.options.onMetrics,
					provider: "muse",
					options,
					delegated: this.options.isDelegated?.(options.sessionId) === true,
					startedAt,
				});
			} catch (error) {
				throw mapFetchFailure("muse API", error, watchdog, options.signal);
			} finally {
				watchdog.stop();
			}
		}
	};
}
