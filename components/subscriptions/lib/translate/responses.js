/**
 * Translate between the harness message vocabulary and the OpenAI Responses
 * API wire format shared by the codex and grok providers: request input
 * assembly, tool schema mapping, and a push-model SSE-event → StreamChunk
 * state machine ({@link ResponsesStreamTranslator}) so tests need no streams.
 */
import { CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, isContextWindowExceededError, isQuotaExceededError, LlmError, QUOTA_EXCEEDED_CODE, } from '@deepseek-ai/dsh-llm';
import { createHash } from 'node:crypto';
import { ToolCallId } from '../compat.js';
import { parseSse } from './sse.js';
import { withToolResultImages } from './resolved.js';
/** Flatten a tool result's content to plain text for `function_call_output`. */
function toolResultText(block) {
    return block.content.map(part => (part.type === 'text' ? part.text : '')).join('');
}
/**
 * Ensure a replayed tool-call `arguments` payload is valid JSON without
 * re-serializing already-valid strings (which would perturb cached prompt
 * prefixes). Falls back to `'{}'` for empty, whitespace, non-string, or
 * malformed payloads so strict Responses gateways accept them.
 */
function normalizeResponsesToolArguments(raw) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
        try {
            JSON.parse(raw);
            return raw;
        }
        catch {
            // Malformed JSON from an earlier turn; fall back to an empty object.
        }
    }
    return '{}';
}
/**
 * The gateway rejects `input[N].call_id` longer than this with
 * `invalid_request_error: The length of the value must be <= 64`. Providers
 * that emit longer ids (Muse uses ~100 characters) would otherwise poison any
 * conversation that replays their history.
 */
export const RESPONSES_CALL_ID_MAX_LENGTH = 64;
const RESPONSES_CALL_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;
export const RESPONSES_UNKNOWN_TOOL_OUTCOME = 'The tool call has no recorded result. Its outcome is unknown; verify external state before retrying any operation that may have side effects.';
/** Clamp `prompt_cache_key` to the Responses API 64-character ceiling. */
export function clampPromptCacheKey(sessionId) {
    if (sessionId === undefined || sessionId === null)
        return undefined;
    const raw = String(sessionId);
    if (raw.length === 0)
        return undefined;
    if (raw.length <= RESPONSES_CALL_ID_MAX_LENGTH)
        return raw;
    return `pck_${createHash('sha256').update(raw, 'utf8').digest('base64url').slice(0, 56)}`;
}
/**
 * Shorten over-long or unsafe-charset tool-call ids so a `function_call` and
 * its `function_call_output` keep referring to each other. The mapping is
 * deterministic, so replaying the same history yields the same ids across
 * turns; ids already within the 64-char `[A-Za-z0-9_-]+` limit are returned
 * untouched.
 */
export function normalizeResponsesCallIds(input) {
    if (!Array.isArray(input))
        return input;
    const isLegal = (id) => typeof id === 'string' && id.length > 0 && id.length <= RESPONSES_CALL_ID_MAX_LENGTH && RESPONSES_CALL_ID_PATTERN.test(id);
    const idOf = (item) => item !== null && typeof item === 'object'
        && (item.type === 'function_call' || item.type === 'function_call_output')
        && typeof item.call_id === 'string' ? item.call_id : undefined;
    const mapping = new Map();
    const used = new Set();
    for (const item of input) {
        const id = idOf(item);
        if (id !== undefined && isLegal(id)) {
            mapping.set(id, id);
            used.add(id);
        }
    }
    for (const item of input) {
        const id = idOf(item);
        if (id === undefined || mapping.has(id))
            continue;
        let attempt = 0;
        let shortened;
        do {
            const hash = createHash('sha256');
            if (attempt > 0)
                hash.update(String(attempt)).update('\0');
            shortened = `call_${hash.update(id).digest('hex').slice(0, RESPONSES_CALL_ID_MAX_LENGTH - 5)}`;
            attempt += 1;
        } while (used.has(shortened));
        mapping.set(id, shortened);
        used.add(shortened);
    }
    return input.map((item) => {
        const id = idOf(item);
        if (id === undefined)
            return item;
        const next = mapping.get(id) ?? id;
        return next === id ? item : { ...item, call_id: next };
    });
}
/**
 * Reconcile Responses tool-call pairing after id normalization: every
 * `function_call` gets an output and every `function_call_output` matches a
 * call. Missing outputs (e.g. interrupted turn or plugin reload) receive an
 * unknown-outcome repair output; orphan outputs are dropped.
 */
export function reconcileResponsesInputToolCalls(input) {
    if (!Array.isArray(input))
        return input;
    const calls = new Set();
    const outputs = new Set();
    for (const item of input) {
        if (item !== null && typeof item === 'object' && item.type === 'function_call' && typeof item.call_id === 'string')
            calls.add(item.call_id);
        else if (item !== null && typeof item === 'object' && item.type === 'function_call_output' && typeof item.call_id === 'string')
            outputs.add(item.call_id);
    }
    const missing = new Set([...calls].filter(callId => !outputs.has(callId)));
    if (missing.size === 0 && [...outputs].every(callId => calls.has(callId)))
        return input;
    const balanced = [];
    for (const item of input) {
        if (item !== null && typeof item === 'object' && item.type === 'function_call_output' && (typeof item.call_id !== 'string' || !calls.has(item.call_id))) {
            continue;
        }
        balanced.push(item);
        if (item !== null && typeof item === 'object' && item.type === 'function_call' && typeof item.call_id === 'string' && missing.delete(item.call_id)) {
            balanced.push({ type: 'function_call_output', call_id: item.call_id, output: RESPONSES_UNKNOWN_TOOL_OUTCOME });
        }
    }
    return balanced;
}
function validMessagePhase(value) {
    return value === 'commentary' || value === 'final_answer' ? value : undefined;
}
function clampResponsesMessageId(id) {
    if (typeof id !== 'string' || id.length === 0)
        return undefined;
    if (id.length <= RESPONSES_CALL_ID_MAX_LENGTH)
        return id;
    return `msg_${createHash('sha256').update(id, 'utf8').digest('hex').slice(0, RESPONSES_CALL_ID_MAX_LENGTH - 4)}`;
}
/** Read durable Responses replay metadata (reasoning blobs + commentary/final phase) off one assistant message. */
function readResponsesReplay(message, replay) {
    if (replay === undefined || replay === false)
        return undefined;
    const source = message.source;
    const state = source?.replayState;
    if (state === null || typeof state !== 'object')
        return undefined;
    const response = state.response;
    const blocks = state.blocks;
    if (response === null || typeof response !== 'object' || !Array.isArray(blocks) || blocks.length !== message.content.length)
        return undefined;
    const sameRoute = replay === true || (source?.kind === 'model'
        && typeof replay === 'object' && replay !== null
        && source.provider === replay.provider
        && source.model === replay.model);
    if (response.kind === 'responses' && response.version === 1) {
        return { blocks, allowEncrypted: sameRoute };
    }
    // Legacy pi-ai replay envelopes (e.g. sessions started on dsh-opencode-go):
    // never forward foreign encrypted blobs, but preserve semantic message phase
    // (`commentary` vs `final_answer`) so in-context stop behavior stays intact.
    if (response.kind === 'pi-ai' && response.version === 2) {
        const mapped = blocks.map((entry) => {
            if (entry === null || typeof entry !== 'object')
                return {};
            if (entry.type === 'text' && typeof entry.textSignature === 'string') {
                try {
                    const parsed = JSON.parse(entry.textSignature);
                    const phase = validMessagePhase(parsed?.phase);
                    if (phase !== undefined)
                        return { type: 'text', phase };
                }
                catch {
                    // Ignore unparseable legacy signature.
                }
            }
            return {};
        });
        return { blocks: mapped, allowEncrypted: false };
    }
    return undefined;
}
/**
 * Convert harness messages into Responses `instructions` + `input` items.
 * System-role messages become `instructions`; an explicit `system` argument
 * wins over them when both exist. Reasoning blocks are never replayed in
 * their text form: a Responses model continuing past a tool call needs its
 * reasoning back as the provider's completed reasoning items (id, summary,
 * and the ENCRYPTED payload), carried either via durable `replayState` (when
 * `replay` is supplied) or via `reasoningFor` (per-call captured items). When
 * `replayState` recorded assistant message `phase` (`commentary` / `final_answer`),
 * it is preserved so commentary turns do not poison the model into stopping
 * without calling tools. Images must arrive pre-resolved
 * ({@link TranslatableMessage}); an unresolved ImageBlock is skipped because
 * its bytes are unreachable here.
 * @param messages - ordered conversation messages with resolved images.
 * @param system - explicit system prompt, which takes precedence.
 * @param reasoningFor - resolves one tool call id to the COMPLETED reasoning
 *   items captured for it (id, summary, status, encrypted payload), replayed
 *   ahead of the matching function_call item, when the adapter kept them.
 * @param replay - optional `{ provider, model }` route identity (or `true`) to
 *   replay durable `replayState` captured by `ResponsesStreamTranslator`.
 * @returns request fields ready to merge into the request body.
 */
export function toResponsesInput(messages, system, reasoningFor, replay) {
    const input = [];
    const systemTexts = [];
    // [2026-08-23]-[reasoning models lose their chain of thought across a tool
    // round trip unless the completed reasoning items ride back in; dedupe by
    // ARRAY REFERENCE so parallel calls of one response (which share one array
    // instance) replay the items once, before the first of them]
    let lastReplay;
    for (const message of withToolResultImages(messages)) {
        if (message.role === 'system') {
            for (const block of message.content) {
                if (block.type === 'text')
                    systemTexts.push(block.text);
            }
            continue;
        }
        // Current harness tool results are first-class role=tool messages.
        // Responses represents their text as function_call_output items.
        if (message.role === 'tool') {
            const callId = message.toolCallId ?? message.tool_call_id
                ?? (message.source?.kind === 'tool' ? String(message.source.callId) : undefined);
            if (callId === undefined)
                throw new LlmError('tool result has no call id', 'INVALID_REQUEST');
            input.push({
                type: 'function_call_output',
                call_id: callId,
                output: message.content.map(block => block.type === 'text' ? block.text : '').join(''),
            });
            continue;
        }
        const role = message.role;
        const replayInfo = role === 'assistant' ? readResponsesReplay(message, replay) : undefined;
        let emittedReplayReasoning = false;
        let content = [];
        const flushMessage = () => {
            if (content.length === 0)
                return;
            input.push({ type: 'message', role, content });
            content = [];
        };
        for (const [blockIndex, block] of message.content.entries()) {
            const rb = replayInfo?.blocks[blockIndex];
            switch (block.type) {
                case 'reasoning': {
                    const item = replayInfo?.allowEncrypted && rb !== null && typeof rb === 'object' && rb.type === 'reasoning'
                        ? rb.item
                        : undefined;
                    if (item !== null && typeof item === 'object' && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0) {
                        flushMessage();
                        input.push({
                            type: 'reasoning',
                            ...typeof item.id === 'string' && item.id.length > 0 ? { id: item.id } : {},
                            summary: Array.isArray(item.summary) ? item.summary : [],
                            status: typeof item.status === 'string' && item.status.length > 0 ? item.status : 'completed',
                            encrypted_content: item.encrypted_content,
                        });
                        emittedReplayReasoning = true;
                    }
                    break;
                }
                case 'text': {
                    const phase = role === 'assistant' && rb !== null && typeof rb === 'object' && rb.type === 'text'
                        ? validMessagePhase(rb.phase)
                        : undefined;
                    if (phase !== undefined) {
                        flushMessage();
                        const safeId = replayInfo?.allowEncrypted ? clampResponsesMessageId(rb.id) : undefined;
                        input.push({
                            type: 'message',
                            role: 'assistant',
                            status: 'completed',
                            ...safeId === undefined ? {} : { id: safeId },
                            phase,
                            content: [{ type: 'output_text', text: block.text, annotations: [] }],
                        });
                    }
                    else {
                        content.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: block.text });
                    }
                    break;
                }
                case 'tool-call': {
                    flushMessage();
                    if (!emittedReplayReasoning) {
                        const encrypted = reasoningFor?.(String(block.id));
                        if (encrypted !== undefined && encrypted !== lastReplay) {
                            for (const item of encrypted) {
                                input.push({
                                    type: 'reasoning',
                                    ...item.id === undefined ? {} : { id: item.id },
                                    ...item.summary === undefined ? {} : { summary: item.summary },
                                    ...item.status === undefined ? {} : { status: item.status },
                                    encrypted_content: item.encrypted_content,
                                });
                            }
                            lastReplay = encrypted;
                        }
                    }
                    input.push({
                        type: 'function_call',
                        call_id: String(block.id),
                        name: block.name,
                        arguments: normalizeResponsesToolArguments(block.arguments),
                    });
                    break;
                }
                case 'tool-result':
                    flushMessage();
                    input.push({
                        type: 'function_call_output',
                        call_id: String(block.toolCallId),
                        output: toolResultText(block),
                    });
                    break;
                case 'image':
                    if ('dataBase64' in block) {
                        content.push({
                            type: 'input_image',
                            image_url: `data:${block.mediaType};base64,${block.dataBase64}`,
                        });
                    }
                    // An unresolved ImageBlock carries only an attachment reference; the
                    // adapter resolves images before translation, so this is skipped.
                    break;
                default:
                    break;
            }
        }
        flushMessage();
    }
    const instructions = system ?? (systemTexts.length > 0 ? systemTexts.join('\n\n') : undefined);
    return { ...instructions === undefined ? {} : { instructions }, input: normalizeResponsesCallIds(input) };
}
/**
 * Map harness tool schemas to Responses function tools.
 *
 * `tools` sits in the cached prompt prefix, so any reordering invalidates
 * every cache entry behind it. Registration order belongs to the caller and
 * plugin load order can differ between processes, so the wire order is fixed
 * by tool name here (matching `toAnthropicTools`).
 *
 * OpenAI Responses may normalize schemas into strict mode when `strict` is
 * omitted. Codex and Copilot opt out to preserve harness optional parameters;
 * this does not prevent a model from voluntarily supplying optional fields.
 * Other providers keep their existing defaults unless explicitly opted out.
 * @param tools - tool schemas from the request.
 * @param options - provider-specific opt-out from strict schema normalization.
 * @returns Responses `tools` array entries, ordered by tool name.
 */
export function toResponsesTools(tools, options = {}) {
    return [...tools]
        .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
        .map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...options.strict === undefined ? {} : { strict: options.strict },
    }));
}
/**
 * Map Responses usage to disjoint harness counts (cached input is subtracted
 * out of `inputTokens` and reported as `cacheReadTokens`).
 * @param usage - wire usage from `response.completed`.
 * @returns harness token usage.
 */
export function mapResponsesUsage(usage) {
    const cached = usage.input_tokens_details?.cached_tokens;
    const reasoning = usage.output_tokens_details?.reasoning_tokens;
    return {
        inputTokens: usage.input_tokens - (cached ?? 0),
        outputTokens: usage.output_tokens,
        ...cached !== undefined ? { cacheReadTokens: cached } : {},
        ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
    };
}
/**
 * Read the provider's own backoff hint off a Responses error payload.
 *
 * Overload shedding arrives as
 * `{"error":{"code":"server_is_overloaded","headers":{"retry-after":"317","retry-after-ms":"317000"}}}`.
 * The retry plugin honours `providerRetryAfterMs` for every retryable code
 * (see `httpLlmError`), so surfacing it here replaces a blind exponential
 * backoff with the delay upstream actually asked for.
 * @param headers - the error payload's `headers` member, when present.
 * @returns the wait in ms, or undefined when the payload carried none.
 */
function retryAfterMsFromPayload(headers) {
    if (typeof headers !== 'object' || headers === null)
        return undefined;
    const record = headers;
    for (const [name, multiplier] of [['retry-after-ms', 1], ['retry-after', 1000]]) {
        const raw = record[name];
        if (typeof raw !== 'number' && typeof raw !== 'string')
            continue;
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0)
            continue;
        const delay = Math.max(1, Math.round(value * multiplier));
        if (Number.isSafeInteger(delay) && delay <= 2_147_483_647)
            return delay;
    }
    return undefined;
}
/**
 * Classify a Responses failure payload into a thrown LlmError.
 * @param code - provider error code, when present.
 * @param message - provider error message, when present.
 * @param headers - the payload's `headers` member, carrying `retry-after`.
 * @returns the mapped error (context overflow, quota, otherwise SERVER).
 */
export function responsesFailure(code, message, headers) {
    const text = message ?? code ?? 'the provider reported a failed response';
    const detail = `${code ?? ''} ${message ?? ''}`;
    const retryAfterMs = retryAfterMsFromPayload(headers);
    const extra = retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs };
    if (code === 'context_window_exceeded' || isContextWindowExceededError(detail)) {
        return new LlmError(text, CONTEXT_WINDOW_EXCEEDED_CODE, extra);
    }
    if ((code !== undefined && /insufficient|quota/i.test(code)) || isQuotaExceededError(detail)) {
        return new LlmError(text, QUOTA_EXCEEDED_CODE, extra);
    }
    return new LlmError(text, 'SERVER', extra);
}
/** Assemble the final ContentBlock for one open block. */
function closeBlock(block) {
    switch (block.kind) {
        case 'text':
            return { type: 'text', text: block.text };
        case 'reasoning':
            return { type: 'reasoning', text: block.text };
        case 'tool-call':
            return {
                type: 'tool-call',
                id: ToolCallId(block.callId),
                name: block.name ?? '',
                arguments: block.text,
            };
    }
}
/**
 * Push-model Responses SSE translator: feed each parsed event object to
 * {@link push} and collect the emitted harness StreamChunks. Block indexes
 * are allocated in first-seen order; `usage` is emitted before the terminal
 * `finish`, and nothing is emitted after it. Terminal provider failures
 * throw {@link LlmError}.
 */
function reasoningReplayItem(item) {
    if (item === null || typeof item !== 'object' || item.type !== 'reasoning')
        return undefined;
    if (typeof item.encrypted_content !== 'string' || item.encrypted_content.length === 0)
        return undefined;
    return {
        type: 'reasoning',
        ...typeof item.id === 'string' && item.id.length > 0 ? { id: item.id } : {},
        status: typeof item.status === 'string' && item.status.length > 0 ? item.status : 'completed',
        summary: Array.isArray(item.summary) ? item.summary : [],
        encrypted_content: item.encrypted_content,
    };
}
function reasoningItemSummaryText(item) {
    const summary = Array.isArray(item?.summary)
        ? item.summary.map(part => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n\n')
        : '';
    if (summary.length > 0)
        return summary;
    return Array.isArray(item?.content)
        ? item.content.map(part => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n\n')
        : '';
}
export class ResponsesStreamTranslator {
    blocks = new Map();
    order = [];
    nextIndex = 0;
    sawToolCall = false;
    // Declarations are not executable calls until a tool-call block was assembled.
    declaredCalls = new Set();
    completedCallItems = new Set();
    /** Per-block durable replay metadata (index-aligned with emitted blocks). */
    replay = [];
    /** Maps wire `item.id` (which may itself contain `:`) to emitted block indexes. */
    itemBlockIndexes = new Map();
    sawReplayMetadata = false;
    responseId;
    /** Set once `response.completed` produced the terminal finish chunk. */
    terminated = false;
    open(key, kind, chunks, callId = '', name, itemId) {
        const block = {
            key,
            index: this.nextIndex++,
            kind,
            text: '',
            callId,
            ...name === undefined ? {} : { name },
        };
        this.blocks.set(key, block);
        this.order.push(block);
        if (typeof itemId === 'string' && itemId.length > 0) {
            let list = this.itemBlockIndexes.get(itemId);
            if (list === undefined) {
                list = [];
                this.itemBlockIndexes.set(itemId, list);
            }
            list.push(block.index);
        }
        chunks.push({ type: 'block-start', index: block.index, blockType: kind });
        return block;
    }
    textBlock(key, chunks, itemId) {
        return this.blocks.get(key) ?? this.open(key, 'text', chunks, '', undefined, itemId);
    }
    reasoningBlock(key, chunks, itemId) {
        return this.blocks.get(key) ?? this.open(key, 'reasoning', chunks, '', undefined, itemId);
    }
    recordReasoningItem(item, chunks) {
        const wireItem = reasoningReplayItem(item);
        const summaryText = reasoningItemSummaryText(item);
        const itemId = typeof item?.id === 'string' ? item.id : '';
        const existing = (itemId.length > 0 ? this.itemBlockIndexes.get(itemId) : undefined)
            ?.filter(index => this.order[index]?.kind === 'reasoning') ?? [];
        let targetIndex = existing[0];
        if (targetIndex === undefined && (wireItem !== undefined || summaryText.length > 0)) {
            const key = `${itemId}:reason:0`;
            const block = this.open(key, 'reasoning', chunks, '', undefined, itemId);
            block.text = summaryText;
            this.close(key, chunks);
            targetIndex = block.index;
        }
        if (wireItem !== undefined && targetIndex !== undefined) {
            this.replay[targetIndex] = { type: 'reasoning', item: wireItem };
            this.sawReplayMetadata = true;
        }
    }
    recordMessageItemMeta(item) {
        const itemId = typeof item?.id === 'string' ? item.id : '';
        const phase = validMessagePhase(item?.phase);
        if (itemId.length === 0 && phase === undefined)
            return;
        const indexes = (itemId.length > 0 ? this.itemBlockIndexes.get(itemId) : undefined)
            ?.filter(index => this.order[index]?.kind === 'text') ?? [];
        for (const index of indexes) {
            const prev = this.replay[index];
            this.replay[index] = {
                type: 'text',
                ...itemId.length > 0 ? { id: itemId } : prev?.id !== undefined ? { id: prev.id } : {},
                ...phase !== undefined ? { phase } : prev?.phase !== undefined ? { phase: prev.phase } : {},
            };
        }
        if (phase !== undefined && indexes.length > 0)
            this.sawReplayMetadata = true;
    }
    replayState() {
        if (!this.sawReplayMetadata)
            return undefined;
        const blocks = [];
        for (let index = 0; index < this.nextIndex; index++) {
            const entry = this.replay[index];
            const block = this.order[index];
            blocks.push(entry ?? { type: block?.kind ?? 'text' });
        }
        return {
            response: {
                kind: 'responses',
                version: 1,
                ...this.responseId === undefined ? {} : { responseId: this.responseId },
            },
            blocks,
        };
    }
    close(key, chunks) {
        const block = this.blocks.get(key);
        if (block === undefined)
            return;
        this.blocks.delete(key);
        chunks.push({ type: 'block-end', index: block.index, block: closeBlock(block) });
    }
    /** Close every still-open block for one output item (prefix match on the key). */
    closeItem(itemId, chunks) {
        for (const key of [...this.blocks.keys()]) {
            if (key.startsWith(`${itemId}:`))
                this.close(key, chunks);
        }
    }
    /** Close every still-open block (provider ended the response without done events). */
    closeAll(chunks) {
        for (const block of this.order)
            this.closeKeyIfOpen(block, chunks);
    }
    closeKeyIfOpen(block, chunks) {
        for (const [key, candidate] of this.blocks) {
            if (candidate === block) {
                this.blocks.delete(key);
                chunks.push({ type: 'block-end', index: block.index, block: closeBlock(block) });
                return;
            }
        }
    }
    /**
     * Process one parsed Responses SSE event.
     * @param event - the parsed event object.
     * @returns the StreamChunks this event produced (possibly none).
     */
    push(event) {
        if (this.terminated)
            return [];
        const chunks = [];
        if ((event.type === 'response.output_item.added' || event.type === 'response.output_item.done')
            && event.item?.type === 'function_call') {
            this.declaredCalls.add(typeof event.item.call_id === 'string' ? event.item.call_id : '');
        }
        if (event.type === 'response.function_call_arguments.done') {
            this.completedCallItems.add(typeof event.item_id === 'string' ? `${event.item_id}:call` : '');
        }
        switch (event.type) {
            case 'response.created': {
                if (typeof event.response?.id === 'string' && event.response.id.length > 0)
                    this.responseId = event.response.id;
                return chunks;
            }
            case 'response.output_item.added': {
                const item = event.item;
                if (item?.type === 'function_call' && item.id !== undefined) {
                    this.sawToolCall = true;
                    const callId = item.call_id ?? '';
                    const block = this.open(`${item.id}:call`, 'tool-call', chunks, callId, item.name, item.id);
                    chunks.push({
                        type: 'tool-call-delta',
                        index: block.index,
                        id: ToolCallId(callId),
                        ...item.name === undefined ? {} : { name: item.name },
                        argumentsDelta: '',
                    });
                }
                return chunks;
            }
            case 'response.output_text.delta': {
                const itemId = typeof event.item_id === 'string' ? event.item_id : '';
                const key = `${itemId}:text:${String(event.content_index ?? 0)}`;
                const block = this.textBlock(key, chunks, itemId);
                block.text += event.delta ?? '';
                chunks.push({ type: 'text-delta', index: block.index, text: event.delta ?? '' });
                return chunks;
            }
            case 'response.reasoning_summary_text.delta':
            case 'response.reasoning_text.delta': {
                const itemId = typeof event.item_id === 'string' ? event.item_id : '';
                const sub = event.summary_index ?? event.content_index ?? 0;
                const key = `${itemId}:reason:${String(sub)}`;
                const block = this.reasoningBlock(key, chunks, itemId);
                block.text += event.delta ?? '';
                chunks.push({ type: 'reasoning-delta', index: block.index, text: event.delta ?? '' });
                return chunks;
            }
            case 'response.function_call_arguments.delta': {
                const itemId = typeof event.item_id === 'string' ? event.item_id : '';
                const key = `${itemId}:call`;
                let block = this.blocks.get(key);
                if (block === undefined) {
                    // The item.added event was missed; open the block from the delta alone.
                    this.sawToolCall = true;
                    block = this.open(key, 'tool-call', chunks, '', undefined, itemId);
                }
                block.text += event.delta ?? '';
                chunks.push({
                    type: 'tool-call-delta',
                    index: block.index,
                    id: ToolCallId(block.callId),
                    ...block.name === undefined ? {} : { name: block.name },
                    argumentsDelta: event.delta ?? '',
                });
                return chunks;
            }
            case 'response.output_item.done': {
                const item = event.item;
                if (item === undefined || item.id === undefined)
                    return chunks;
                if (item.type === 'function_call') {
                    const key = `${item.id}:call`;
                    // The provider may deliver the complete arguments only on done.
                    let block = this.blocks.get(key);
                    if (block === undefined) {
                        // No added/delta ever opened this call: synthesize the
                        // block from the done payload (mirrors the message
                        // branch below) instead of discarding a declared call
                        // and failing the completed response as MALFORMED.
                        this.sawToolCall = true;
                        const callId = typeof item.call_id === 'string' ? item.call_id : '';
                        const name = typeof item.name === 'string' && item.name.length > 0 ? item.name : undefined;
                        block = this.open(key, 'tool-call', chunks, callId, name, item.id);
                        chunks.push({
                            type: 'tool-call-delta',
                            index: block.index,
                            id: ToolCallId(block.callId),
                            ...block.name === undefined ? {} : { name: block.name },
                            argumentsDelta: '',
                        });
                        if (typeof item.arguments === 'string' && item.arguments.length > 0) {
                            block.text = item.arguments;
                            chunks.push({
                                type: 'tool-call-delta',
                                index: block.index,
                                id: ToolCallId(block.callId),
                                ...block.name === undefined ? {} : { name: block.name },
                                argumentsDelta: item.arguments,
                            });
                        }
                    }
                    else {
                        // A block opened by a bare arguments delta carries no
                        // call_id/name yet; adopt them from done (first wins).
                        const adoptId = typeof item.call_id === 'string' && item.call_id.length > 0 && block.callId.length === 0;
                        const adoptName = typeof item.name === 'string' && item.name.length > 0 && !block.name;
                        if (adoptId || adoptName) {
                            if (adoptId)
                                block.callId = item.call_id;
                            if (adoptName)
                                block.name = item.name;
                            chunks.push({
                                type: 'tool-call-delta',
                                index: block.index,
                                id: ToolCallId(block.callId),
                                ...block.name === undefined ? {} : { name: block.name },
                                argumentsDelta: '',
                            });
                        }
                        if (block.text.length === 0 && typeof item.arguments === 'string') {
                            block.text = item.arguments;
                        }
                    }
                    this.close(key, chunks);
                }
                else if (item.type === 'message') {
                    if (![...this.blocks.keys()].some(key => key.startsWith(`${item.id}:text:`)) && !(this.itemBlockIndexes.get(item.id)?.some(i => this.order[i]?.kind === 'text'))) {
                        // No deltas arrived for this item; synthesize blocks from the done payload.
                        for (const [partIndex, part] of (item.content ?? []).entries()) {
                            // An explicit empty string is valid silent output, just like an empty delta.
                            if (part?.type !== 'output_text' || typeof part.text !== 'string')
                                continue;
                            const block = this.open(`${item.id}:text:${partIndex}`, 'text', chunks, '', undefined, item.id);
                            block.text = part.text;
                            this.close(`${item.id}:text:${partIndex}`, chunks);
                        }
                    }
                    this.recordMessageItemMeta(item);
                    this.closeItem(item.id, chunks);
                }
                else if (item.type === 'reasoning') {
                    this.recordReasoningItem(item, chunks);
                    this.closeItem(item.id, chunks);
                }
                else {
                    this.closeItem(item.id, chunks);
                }
                return chunks;
            }
            case 'response.completed': {
                if (typeof event.response?.id === 'string' && event.response.id.length > 0)
                    this.responseId = event.response.id;
                // Do not let an empty text block hide a call that was declared but never
                // assembled. Compare call_id, not item.id: gateways may rewrite item IDs.
                for (const item of event.response?.output ?? []) {
                    if (item.type === 'function_call') {
                        this.declaredCalls.add(typeof item.call_id === 'string' ? item.call_id : '');
                    }
                    else if (item.type === 'reasoning') {
                        this.recordReasoningItem(item, chunks);
                    }
                    else if (item.type === 'message') {
                        this.recordMessageItemMeta(item);
                    }
                }
                const callBlocks = this.order.filter(block => block.kind === 'tool-call');
                const representedCalls = new Set(callBlocks.map(block => block.callId));
                const representedItems = new Set(callBlocks.map(block => block.key));
                const missingCall = [...this.declaredCalls].some(id => id.length === 0 || !representedCalls.has(id))
                    || [...this.completedCallItems].some(key => key.length === 0 || !representedItems.has(key));
                this.terminated = true;
                this.closeAll(chunks);
                const usage = event.response?.usage;
                if (usage !== undefined)
                    chunks.push({ type: 'usage', usage: mapResponsesUsage(usage) });
                const hasVisibleContent = this.order.some(block => block.kind !== 'reasoning' || block.text.length > 0);
                if (missingCall) {
                    chunks.push({
                        type: 'finish',
                        reason: {
                            kind: 'error',
                            failure: { message: 'completed response contains an unassembled function call', code: 'MALFORMED_RESPONSE' },
                        },
                    });
                }
                else if (!hasVisibleContent) {
                    chunks.push({
                        type: 'finish',
                        reason: {
                            kind: 'error',
                            failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE },
                        },
                    });
                }
                else {
                    const replayState = this.replayState();
                    chunks.push({
                        type: 'finish',
                        reason: { kind: this.sawToolCall ? 'tool-calls' : 'stop' },
                        ...replayState === undefined ? {} : { replayState },
                    });
                }
                return chunks;
            }
            case 'response.failed':
                throw responsesFailure(event.response?.error?.code, event.response?.error?.message, event.response?.error?.headers);
            case 'response.incomplete':
                throw responsesFailure(event.response?.incomplete_details?.reason, event.response?.error?.message
                    ?? `the provider reported an incomplete response (${event.response?.incomplete_details?.reason ?? 'unknown reason'})`);
            case 'error':
                // The wire shape is `{"type":"error","error":{"code","message","headers"}}`.
                // Reading `event.code` / `event.message` here yielded undefined for both,
                // so every streamed upstream failure collapsed to the generic "the
                // provider reported a failed response" and lost its retry hint.
                throw responsesFailure(event.error?.code ?? event.code, event.error?.message ?? event.message, event.error?.headers);
            default:
                // response.created, response.in_progress, content_part events, etc.: no chunks.
                return chunks;
        }
    }
}
/**
 * Consume a Responses SSE byte stream and yield harness StreamChunks.
 * @param stream - raw response body.
 * @param onActivity - transport-activity callback for the idle watchdog.
 * @param transform - optional per-event rewrite applied before translation
 *   (Copilot's gateway mints a fresh item id per event; the adapter rewrites
 *   them into stable per-item keys).
 * @returns the chunk stream; throws when the stream ends before `response.completed`.
 */
export async function* streamResponses(stream, onActivity, transform) {
    const translator = new ResponsesStreamTranslator();
    for await (const sseEvent of parseSse(stream, onActivity)) {
        let event;
        try {
            event = JSON.parse(sseEvent.data);
        }
        catch {
            throw new LlmError(`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`, 'MALFORMED_RESPONSE');
        }
        if (transform !== undefined)
            event = transform(event);
        yield* translator.push(event);
        if (translator.terminated)
            return;
    }
    throw new LlmError('Responses SSE stream ended before response.completed', 'STREAM_CLOSED');
}
