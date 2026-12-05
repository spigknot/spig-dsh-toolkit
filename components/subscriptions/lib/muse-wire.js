/**
 * Pure wire-adaptation rules for Meta's Muse Code Responses API (`api.meta.ai/v1/responses`).
 *
 * Meta's subscription gate rejects requests whose flat function tool names
 * collide with Muse Code's builtin tool catalog (`HTTP 403 client_attestation_denied`),
 * requires `tool_choice: "auto"`, `max_output_tokens >= 16`, and
 * `include: ["reasoning.encrypted_content"]`, and occasionally emits empty
 * `arguments` on `response.output_item.done` even when deltas carried them.
 *
 * Keeping these transformations pure and dependency-free lets `MuseAdapter`
 * apply them directly on the wire without spinning up a loopback HTTP proxy.
 */

export const MUSE_API_VERSION = "1.0.0";

const ALIAS_PREFIX = "client_";
const MIN_MAX_OUTPUT_TOKENS = 16;
const REASONING_ENCRYPTED_CONTENT = "reasoning.encrypted_content";

export const MUSE_CLIENT_RESTRICTED_CODE = "MUSE_CODE_CLIENT_RESTRICTED";
export const MUSE_CLIENT_RESTRICTED_MESSAGE =
	"Meta rejected this request because Muse Code subscriptions restrict certain client tool shapes. Try again or use a Meta Model API key.";

/** Flat function tool names known to collide with Muse Code builtins. */
export const MUSE_COLLIDING_TOOL_NAMES = new Set([
	"workflow",
	"read_file",
	"write_file",
	"edit_file",
	"bash",
	"bash_input",
	"search",
	"web_search",
	"web_fetch",
	"powershell",
	"powershell_input",
	"read_memory",
	"add_memory",
	"edit_memory",
	"read_skill",
	"write_todos",
	"monitor",
	"work_status",
	"work_list",
	"work_stop",
	"snooze_reminder",
	"apply_patch",
	"shell",
	"create_goal",
	"get_goal",
	"update_goal",
	"report_progress",
	"request_user_input",
	"cron_create",
	"cron_delete",
	"cron_list",
	"send_session_message",
	"list_peer_sessions",
	"subagent_send_message",
	"subagent_cancel",
	"subagent_spawn",
	"subagent_status",
	"subagent_wait",
	"subagent_read_result",
	"tool_search",
]);

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build a collision-free alias map for flat `type: "function"` tools.
 * @param {unknown} tools - declared tools array.
 * @param {{ all?: boolean }} [options] - when `all: true`, alias every flat function tool.
 * @returns {{ aliases: Map<string, string>, reverse: Map<string, string> }}
 */
export function planMuseToolAliases(tools, options = {}) {
	const aliases = new Map();
	const reverse = new Map();
	if (!Array.isArray(tools) || tools.length === 0) return { aliases, reverse };

	const taken = new Set();
	for (const tool of tools) {
		if (isRecord(tool) && typeof tool.name === "string") taken.add(tool.name);
	}

	const aliasAll = options.all === true;
	for (const tool of tools) {
		if (!isRecord(tool) || tool.type !== "function") continue;
		const name = tool.name;
		if (typeof name !== "string" || name.length === 0) continue;
		if (!aliasAll && !MUSE_COLLIDING_TOOL_NAMES.has(name)) continue;
		if (aliases.has(name)) continue;

		let candidate = `${ALIAS_PREFIX}${name}`;
		let suffix = 2;
		while (taken.has(candidate)) {
			candidate = `${ALIAS_PREFIX}${name}_${suffix}`;
			suffix += 1;
		}
		taken.add(candidate);
		aliases.set(name, candidate);
		reverse.set(candidate, name);
	}

	return { aliases, reverse };
}

/**
 * Apply Muse wire rules to a Responses API request body without mutating input.
 * @param {Record<string, unknown>} body - Responses API request payload.
 * @param {{ aliasMode?: "none" | "colliding" | "all" }} [options]
 * @returns {{ body: Record<string, unknown>, plan: { aliases: Map<string, string>, reverse: Map<string, string> } }}
 */
export function adaptMuseResponsesBody(body, options = {}) {
	const next = { ...body };
	const aliasMode = options.aliasMode ?? "colliding";
	const plan = aliasMode === "none"
		? { aliases: new Map(), reverse: new Map() }
		: planMuseToolAliases(next.tools, { all: aliasMode === "all" });

	if (plan.aliases.size > 0) {
		if (Array.isArray(next.tools)) {
			next.tools = next.tools.map((tool) => {
				if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string") return tool;
				const aliased = plan.aliases.get(tool.name);
				return aliased === undefined ? tool : { ...tool, name: aliased };
			});
		}
		if (Array.isArray(next.input)) {
			next.input = next.input.map((item) => {
				if (!isRecord(item) || item.type !== "function_call" || typeof item.name !== "string") return item;
				const aliased = plan.aliases.get(item.name);
				return aliased === undefined ? item : { ...item, name: aliased };
			});
		}
		if (isRecord(next.tool_choice) && next.tool_choice.type === "function" && typeof next.tool_choice.name === "string") {
			const aliased = plan.aliases.get(next.tool_choice.name);
			if (aliased !== undefined) next.tool_choice = { ...next.tool_choice, name: aliased };
		}
	}

	// Meta's Responses endpoint only accepts "auto" when tool_choice is set.
	if (next.tool_choice !== undefined && next.tool_choice !== "auto") {
		next.tool_choice = "auto";
	}

	if (typeof next.reasoning_effort === "string") {
		const reasoning = isRecord(next.reasoning) ? next.reasoning : {};
		next.reasoning = { ...reasoning, effort: reasoning.effort ?? next.reasoning_effort };
		delete next.reasoning_effort;
	}

	if (typeof next.max_output_tokens === "number" && next.max_output_tokens < MIN_MAX_OUTPUT_TOKENS) {
		next.max_output_tokens = MIN_MAX_OUTPUT_TOKENS;
	}

	const include = Array.isArray(next.include) ? next.include : [];
	if (!include.includes(REASONING_ENCRYPTED_CONTENT)) {
		next.include = [...include, REASONING_ENCRYPTED_CONTENT];
	}

	return { body: next, plan };
}

function restoreWireItemName(item, reverse) {
	if (!isRecord(item) || reverse.size === 0) return;
	if (item.type !== "function_call" && item.type !== "function") return;
	if (typeof item.name !== "string") return;
	const original = reverse.get(item.name);
	if (original !== undefined) item.name = original;
}

/**
 * Create a stateful per-stream SSE event transform for `streamResponses`:
 * restores aliased tool names and repairs empty `arguments` on `output_item.done`
 * using accumulated `response.function_call_arguments.delta` chunks.
 * @param {ReadonlyMap<string, string>} reverseAliases
 * @returns {(event: unknown) => unknown}
 */
export function createMuseSseTransform(reverseAliases = new Map()) {
	const accumulatedArgs = new Map();

	const rememberArgs = (item) => {
		if (!isRecord(item) || item.type !== "function_call") return;
		if (typeof item.id === "string" && typeof item.arguments === "string" && item.arguments.length > 0) {
			accumulatedArgs.set(item.id, item.arguments);
		}
	};

	const repairArgs = (item) => {
		if (!isRecord(item) || item.type !== "function_call") return;
		if (typeof item.id !== "string") return;
		if (typeof item.arguments === "string" && item.arguments.length > 0) return;
		const saved = accumulatedArgs.get(item.id);
		if (saved !== undefined && saved.length > 0) item.arguments = saved;
	};

	return (event) => {
		if (!isRecord(event)) return event;

		if (typeof event.name === "string" && reverseAliases.has(event.name)) {
			event.name = reverseAliases.get(event.name);
		}

		if (event.type === "response.function_call_arguments.delta") {
			if (typeof event.item_id === "string" && typeof event.delta === "string") {
				accumulatedArgs.set(event.item_id, (accumulatedArgs.get(event.item_id) ?? "") + event.delta);
			}
		}

		if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
			rememberArgs(event.item);
			restoreWireItemName(event.item, reverseAliases);
			repairArgs(event.item);
		}

		if (isRecord(event.response)) {
			if (Array.isArray(event.response.tools)) {
				for (const tool of event.response.tools) restoreWireItemName(tool, reverseAliases);
			}
			if (Array.isArray(event.response.output)) {
				for (const item of event.response.output) {
					rememberArgs(item);
					restoreWireItemName(item, reverseAliases);
					repairArgs(item);
				}
			}
		}

		return event;
	};
}

/**
 * Whether an HTTP response represents Meta's subscription tool-attestation refusal.
 * @param {number} status
 * @param {string} bodyText
 * @returns {boolean}
 */
export function isMuseClientAttestationDenied(status, bodyText) {
	if (status !== 403 || typeof bodyText !== "string") return false;
	return /client_attestation_denied/i.test(bodyText)
		|| /muse code subscriptions cover requests from the muse code client only/i.test(bodyText);
}
