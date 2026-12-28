/**
 * Translate between the harness message vocabulary and the OpenAI chat
 * completions wire format the Copilot provider speaks: request message/tool
 * assembly and a push-model SSE-chunk → StreamChunk state machine
 * ({@link ChatCompletionsStreamTranslator}) mirroring the Responses
 * translator, so tests need no streams.
 */
import { CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, LlmError, QUOTA_EXCEEDED_CODE, isContextWindowExceededError, isQuotaExceededError } from '@deepseek-ai/dsh-llm';
import { createHash } from 'node:crypto';
import { ToolCallId } from '../compat.js';
import { parseSse } from './sse.js';
import { withToolResultImages } from './resolved.js';
/** Flatten a tool result's content to plain text for a `tool` message. */
function toolResultText(block) {
    return block.content.map(part => (part.type === 'text' ? part.text : '')).join('');
}
/**
 * Ensure a replayed tool-call `arguments` payload is valid JSON without
 * re-serializing already-valid strings (which would perturb cached prompt
 * prefixes). Falls back to `'{}'` for empty, whitespace, non-string, or
 * malformed payloads.
 */
function normalizeChatToolArguments(raw) {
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
export const CHAT_CALL_ID_MAX_LENGTH = 64;
const CHAT_CALL_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;
/**
 * Keep chat-completions tool call ids (`tool_calls[].id` and `tool_call_id`)
 * within the gateway's 64-character, safe-charset limit while keeping every
 * call and its tool result paired deterministically across turns.
 */
export function normalizeChatCallIds(messages) {
    if (!Array.isArray(messages))
        return messages;
    const isLegal = (id) => typeof id === 'string' && id.length > 0 && id.length <= CHAT_CALL_ID_MAX_LENGTH && CHAT_CALL_ID_PATTERN.test(id);
    const mapping = new Map();
    const used = new Set();
    const collect = (id) => {
        if (isLegal(id)) {
            mapping.set(id, id);
            used.add(id);
        }
    };
    for (const message of messages) {
        if (message === null || typeof message !== 'object')
            continue;
        if (typeof message.tool_call_id === 'string')
            collect(message.tool_call_id);
        if (Array.isArray(message.tool_calls)) {
            for (const call of message.tool_calls) {
                if (typeof call?.id === 'string')
                    collect(call.id);
            }
        }
    }
    const rewrite = (id) => {
        if (typeof id !== 'string')
            return id;
        const existing = mapping.get(id);
        if (existing !== undefined)
            return existing;
        let attempt = 0;
        let shortened;
        do {
            const hash = createHash('sha256');
            if (attempt > 0)
                hash.update(String(attempt)).update('\0');
            shortened = `call_${hash.update(id).digest('hex').slice(0, CHAT_CALL_ID_MAX_LENGTH - 5)}`;
            attempt += 1;
        } while (used.has(shortened));
        mapping.set(id, shortened);
        used.add(shortened);
        return shortened;
    };
    let changed = false;
    const next = messages.map((message) => {
        if (message === null || typeof message !== 'object')
            return message;
        let updated = message;
        if (typeof message.tool_call_id === 'string') {
            const id = rewrite(message.tool_call_id);
            if (id !== message.tool_call_id) {
                changed = true;
                updated = { ...updated, tool_call_id: id };
            }
        }
        if (Array.isArray(message.tool_calls)) {
            let callsChanged = false;
            const calls = message.tool_calls.map((call) => {
                if (typeof call?.id !== 'string')
                    return call;
                const id = rewrite(call.id);
                if (id === call.id)
                    return call;
                callsChanged = true;
                return { ...call, id };
            });
            if (callsChanged) {
                changed = true;
                updated = { ...updated, tool_calls: calls };
            }
        }
        return updated;
    });
    return changed ? next : messages;
}
/**
 * Convert harness messages into chat completions `messages`. System-role
 * messages become one leading `system` message; an explicit `system` argument
 * wins over them when both exist. Reasoning blocks are replayed only when the
 * caller opts into a wire field (e.g. `options.reasoningField === 'reasoning_content'`
 * for DeepSeek/GLM/Kimi chat endpoints). Images must arrive pre-resolved; an
 * unresolved ImageBlock is skipped because its bytes are unreachable here. A
 * user message carrying only text collapses to a plain string body (some
 * endpoints still reject content-part arrays); tool results become separate
 * `tool` messages.
 * @param messages - ordered conversation messages with resolved images.
 * @param system - explicit system prompt, which takes precedence.
 * @param options - optional wire flags (e.g. `{ reasoningField: 'reasoning_content' }`).
 * @returns the wire `messages` array.
 */
export function toChatMessages(messages, system, options) {
    const replayReasoningField = options?.reasoningField === 'reasoning_content' ? 'reasoning_content' : undefined;
    const out = [];
    const systemTexts = [];
    for (const message of withToolResultImages(messages)) {
        if (message.role === 'system') {
            for (const block of message.content) {
                if (block.type === 'text')
                    systemTexts.push(block.text);
            }
            continue;
        }
        if (message.role === 'tool') {
            const callId = message.toolCallId ?? message.tool_call_id
                ?? (message.source?.kind === 'tool' ? String(message.source.callId) : undefined);
            if (callId === undefined)
                throw new LlmError('tool result has no call id', 'INVALID_REQUEST');
            out.push({ role: 'tool', tool_call_id: callId, content: message.content.map(block => block.type === 'text' ? block.text : '').join('') });
            continue;
        }
        if (message.role === 'developer') {
            const content = message.content.filter(block => block.type === 'text').map(block => block.text).join('');
            if (content.length > 0)
                out.push({ role: 'developer', content });
            continue;
        }
        if (message.role === 'user') {
            // Tool results ride inside user-role messages; they become their own
            // `tool` messages while ordinary blocks accumulate into one user entry.
            let texts = [];
            let parts = [];
            const flushUser = () => {
                if (parts.length > 0) {
                    if (texts.length > 0)
                        parts.unshift({ type: 'text', text: texts.join('\n') });
                    out.push({ role: 'user', content: parts });
                }
                else if (texts.length > 0) {
                    out.push({ role: 'user', content: texts.join('\n') });
                }
                texts = [];
                parts = [];
            };
            for (const block of message.content) {
                switch (block.type) {
                    case 'text':
                        if (parts.length > 0)
                            parts.push({ type: 'text', text: block.text });
                        else
                            texts.push(block.text);
                        break;
                    case 'image':
                        if ('dataBase64' in block) {
                            parts.push({
                                type: 'image_url',
                                image_url: { url: `data:${block.mediaType};base64,${block.dataBase64}` },
                            });
                        }
                        break;
                    case 'tool-result':
                        flushUser();
                        out.push({
                            role: 'tool',
                            tool_call_id: String(block.toolCallId),
                            content: toolResultText(block),
                        });
                        break;
                    default:
                        break;
                }
            }
            flushUser();
            continue;
        }
        // assistant: text becomes content, tool calls become the tool_calls array.
        const texts = [];
        const reasonings = [];
        const toolCalls = [];
        for (const block of message.content) {
            switch (block.type) {
                case 'text':
                    texts.push(block.text);
                    break;
                case 'reasoning':
                    if (replayReasoningField !== undefined && typeof block.text === 'string' && block.text.length > 0)
                        reasonings.push(block.text);
                    break;
                case 'tool-call':
                    toolCalls.push({
                        id: String(block.id),
                        type: 'function',
                        function: { name: block.name, arguments: normalizeChatToolArguments(block.arguments) },
                    });
                    break;
                default:
                    break;
            }
        }
        if (texts.length === 0 && toolCalls.length === 0)
            continue;
        const reasoningText = reasonings.join('\n');
        out.push({
            role: 'assistant',
            content: texts.join('\n'),
            ...replayReasoningField !== undefined && reasoningText.length > 0 ? { [replayReasoningField]: reasoningText } : {},
            ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {},
        });
    }
    const systemText = system ?? (systemTexts.length > 0 ? systemTexts.join('\n\n') : undefined);
    if (systemText !== undefined)
        out.unshift({ role: 'system', content: systemText });
    return normalizeChatCallIds(out);
}
/**
 * Map harness tool schemas to chat completions function tools.
 * @param tools - tool schemas from the request.
 * @returns the wire `tools` array.
 */
export function toChatTools(tools) {
    return [...tools]
        .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
        .map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
        },
    }));
}
/**
 * Map chat completions usage to disjoint harness counts (cached input is
 * subtracted out of `inputTokens` and reported as `cacheReadTokens`).
 * @param usage - wire usage from the terminal chunk.
 * @returns harness token usage.
 */
export function mapChatCompletionsUsage(usage) {
    const cached = usage.prompt_tokens_details?.cached_tokens;
    const reasoning = usage.completion_tokens_details?.reasoning_tokens;
    return {
        inputTokens: usage.prompt_tokens - (cached ?? 0),
        outputTokens: usage.completion_tokens,
        ...cached !== undefined ? { cacheReadTokens: cached } : {},
        ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
    };
}
/**
 * Classify a mid-stream Chat Completions error payload into a thrown
 * {@link LlmError}. Providers deliver failures inside an otherwise-200 SSE
 * stream as `{ "error": { code, message, type, param } }` (code may be a
 * string like `rate_limit_exceeded` or an HTTP status number); some gateways
 * send a bare string. Without this mapping the payload was ignored and the
 * stream collapsed to a silent `[DONE]` success or a generic STREAM_CLOSED,
 * losing the quota/auth/server classification the pool failover keys on.
 * Only the provider's code/message strings and its disclosed backoff reach
 * the error — the raw payload is never serialized into it.
 * @param error - the wire `error` member.
 * @returns the classified error.
 */
function chatCompletionsFailure(error) {
    const record = error !== null && typeof error === 'object' ? error : {};
    const textOf = (value) => typeof value === 'string' && value.length > 0 ? value : undefined;
    const codeText = textOf(record.code) ?? textOf(record.type);
    const message = typeof error === 'string' && error.length > 0
        ? error
        : textOf(record.message) ?? textOf(record.code) ?? 'the provider reported a failed response';
    const detail = [record.code, record.type, record.message].filter(value => typeof value === 'string').join(' ');
    const statusRaw = typeof record.status === 'number' ? record.status
        : typeof record.status === 'string' ? Number(record.status)
            : typeof record.code === 'number' ? record.code : undefined;
    const status = statusRaw !== undefined && Number.isInteger(statusRaw) && statusRaw >= 100 && statusRaw <= 599 ? statusRaw : undefined;
    let providerRetryAfterMs;
    const headers = record.headers !== null && typeof record.headers === 'object' ? record.headers : undefined;
    if (headers !== undefined) {
        for (const [name, multiplier] of [['retry-after-ms', 1], ['retry-after', 1000]]) {
            const raw = headers[name];
            if (typeof raw !== 'number' && typeof raw !== 'string')
                continue;
            const value = Number(raw);
            if (!Number.isFinite(value) || value <= 0)
                continue;
            const delay = Math.max(1, Math.round(value * multiplier));
            if (Number.isSafeInteger(delay) && delay <= 2147483647) {
                providerRetryAfterMs = delay;
                break;
            }
        }
    }
    if (providerRetryAfterMs === undefined && typeof record.retry_after === 'number' && Number.isFinite(record.retry_after) && record.retry_after > 0) {
        const delay = Math.max(1, Math.round(record.retry_after * 1000));
        if (Number.isSafeInteger(delay) && delay <= 2147483647)
            providerRetryAfterMs = delay;
    }
    const extra = providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs };
    if (codeText === 'context_window_exceeded' || isContextWindowExceededError(detail))
        return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE, extra);
    if ((codeText !== undefined && /insufficient|quota/i.test(codeText)) || isQuotaExceededError(detail))
        return new LlmError(message, QUOTA_EXCEEDED_CODE, extra);
    if (status === 429 || /rate[_\s-]*limit|too[_\s-]*many[_\s-]*requests/i.test(detail))
        return new LlmError(message, 'RATE_LIMIT', extra);
    if (status === 401 || status === 403 || /invalid_api_key|incorrect_api_key|invalid_grant|authentication|unauthorized|access_denied/i.test(detail))
        return new LlmError(message, 'AUTH', extra);
    if (status === 408 || status === 504 || /time[_\s-]*out/i.test(detail))
        return new LlmError(message, 'TIMEOUT', extra);
    if ((status !== undefined && status >= 500) || /server_error|server_is_overloaded|overloaded|internal_error|service_unavailable/i.test(detail))
        return new LlmError(message, 'SERVER', extra);
    if (status !== undefined)
        return new LlmError(message, `HTTP_${status}`, extra);
    return new LlmError(message, 'SERVER', extra);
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
 * Push-model chat completions SSE translator: feed each parsed chunk object
 * to {@link push} and collect the emitted harness StreamChunks. The terminal
 * `finish_reason` chunk closes every block but only ARMS the finish chunk —
 * usage must precede the terminal finish, and where usage lives differs by
 * upstream: OpenAI-style streams send a trailing usage-only chunk
 * (stream_options.include_usage), while Copilot's Gemini models attach a
 * (zero) usage object to EVERY chunk and fold the real usage into the
 * finish chunk itself. A chunk therefore never early-returns on `usage`
 * alone: its deltas are always processed, and the terminal pair is drained
 * when the finish is armed and usage arrived (or when a usage-only chunk
 * follows an armed finish). `flush()` emits whatever remains when the
 * stream's `[DONE]` (or EOF) arrives.
 */
export class ChatCompletionsStreamTranslator {
    /** Text/reasoning blocks keyed by kind; tool calls keyed by their wire index. */
    blocks = new Map();
    order = [];
    nextIndex = 0;
    sawToolCall = false;
    pendingUsage;
    armedFinish;
    /** Set once the terminal finish chunk was emitted. */
    terminated = false;
    open(key, kind, chunks, callId = '', name) {
        const block = {
            index: this.nextIndex++,
            kind,
            text: '',
            callId,
            ...name === undefined ? {} : { name },
        };
        this.blocks.set(key, block);
        this.order.push(block);
        chunks.push({ type: 'block-start', index: block.index, blockType: kind });
        return block;
    }
    close(key, chunks) {
        const block = this.blocks.get(key);
        if (block === undefined)
            return;
        this.blocks.delete(key);
        chunks.push({ type: 'block-end', index: block.index, block: closeBlock(block) });
    }
    closeAll(chunks) {
        for (const key of [...this.blocks.keys()])
            this.close(key, chunks);
    }
    /** Build the terminal finish chunk for one wire finish reason. */
    finishChunk(finishReason) {
        if (this.order.length === 0) {
            return {
                type: 'finish',
                reason: {
                    kind: 'error',
                    failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE },
                },
            };
        }
        switch (finishReason) {
            case 'tool_calls':
                return { type: 'finish', reason: { kind: 'tool-calls' } };
            case 'length':
                return { type: 'finish', reason: { kind: 'max-tokens' } };
            case 'content_filter':
                return {
                    type: 'finish',
                    reason: {
                        kind: 'error',
                        failure: { message: 'the response was blocked by the provider content filter', code: 'CONTENT_FILTER' },
                    },
                };
            default:
                return { type: 'finish', reason: { kind: this.sawToolCall ? 'tool-calls' : 'stop' } };
        }
    }
    /** Usage, then the armed finish: the only order the harness accepts. */
    drainTerminal(chunks) {
        if (this.pendingUsage !== undefined) {
            chunks.push({ type: 'usage', usage: mapChatCompletionsUsage(this.pendingUsage) });
            this.pendingUsage = undefined;
        }
        if (this.armedFinish !== undefined) {
            chunks.push(this.armedFinish);
            this.armedFinish = undefined;
            this.terminated = true;
        }
    }
    /**
     * Process one parsed chat-completion chunk.
     * @param event - the parsed chunk object.
     * @returns the StreamChunks this event produced (possibly none).
     */
    push(event) {
        if (this.terminated)
            return [];
        // A mid-stream provider failure arrives as a top-level `error`
        // payload (some gateways nest it on the choice). Throw the classified
        // error BEFORE touching usage or deltas, so a following `[DONE]` or
        // EOF can never mask it as a silent success or STREAM_CLOSED, and no
        // delta riding in the same chunk is ever emitted.
        const errorPayload = event?.error ?? event?.choices?.[0]?.error;
        if (errorPayload !== undefined && errorPayload !== null && errorPayload !== '')
            throw chatCompletionsFailure(errorPayload);
        const chunks = [];
        const usage = event.usage;
        const hasUsage = usage !== undefined && usage !== null;
        if (hasUsage)
            this.pendingUsage = usage;
        const choice = event.choices?.[0];
        const delta = choice?.delta;
        if (delta !== undefined) {
            if (typeof delta.content === 'string' && delta.content.length > 0) {
                const block = this.blocks.get('content') ?? this.open('content', 'text', chunks);
                block.text += delta.content;
                chunks.push({ type: 'text-delta', index: block.index, text: delta.content });
            }
            const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
                : typeof delta.reasoning_text === 'string' ? delta.reasoning_text
                    : undefined;
            if (reasoning !== undefined && reasoning.length > 0) {
                const block = this.blocks.get('reasoning') ?? this.open('reasoning', 'reasoning', chunks);
                block.text += reasoning;
                chunks.push({ type: 'reasoning-delta', index: block.index, text: reasoning });
            }
            for (const call of delta.tool_calls ?? []) {
                if (call === null || typeof call !== 'object')
                    continue;
                const key = `call:${String(call.index ?? 0)}`;
                let block = this.blocks.get(key);
                if (block === undefined) {
                    this.sawToolCall = true;
                    block = this.open(key, 'tool-call', chunks, call.id ?? '', call.function?.name);
                    chunks.push({
                        type: 'tool-call-delta',
                        index: block.index,
                        id: ToolCallId(block.callId),
                        ...block.name === undefined ? {} : { name: block.name },
                        argumentsDelta: '',
                    });
                }
                else {
                    // Some gateways open the block with an empty first delta and
                    // only send the call id / tool name on a later chunk. Adopt
                    // whichever is still missing (first non-empty wins: a later
                    // conflicting id/name never rewrites the opened block) and
                    // publish the adoption before this chunk's arguments.
                    const lateId = typeof call.id === 'string' && call.id.length > 0 ? call.id : undefined;
                    const lateName = typeof call.function?.name === 'string' && call.function.name.length > 0 ? call.function.name : undefined;
                    const adoptId = lateId !== undefined && block.callId.length === 0;
                    const adoptName = lateName !== undefined && !block.name;
                    if (adoptId)
                        block.callId = lateId;
                    if (adoptName)
                        block.name = lateName;
                    if (adoptId || adoptName) {
                        chunks.push({
                            type: 'tool-call-delta',
                            index: block.index,
                            id: ToolCallId(block.callId),
                            ...block.name === undefined ? {} : { name: block.name },
                            argumentsDelta: '',
                        });
                    }
                }
                if (call.function?.arguments !== undefined && call.function.arguments.length > 0) {
                    block.text += call.function.arguments;
                    chunks.push({
                        type: 'tool-call-delta',
                        index: block.index,
                        id: ToolCallId(block.callId),
                        argumentsDelta: call.function.arguments,
                    });
                }
            }
        }
        if (choice?.finish_reason !== undefined && choice.finish_reason !== null) {
            this.closeAll(chunks);
            // Only arm: usage must be emitted before the terminal finish, and it
            // may still arrive (OpenAI's trailing usage-only chunk) or may have
            // arrived in this very chunk (Gemini folds it in). The drain below or
            // flush() releases the pair.
            if (this.armedFinish === undefined)
                this.armedFinish = this.finishChunk(choice.finish_reason);
        }
        // Drain at the terminal point: this chunk carried usage AND either the
        // finish is armed (usage + finish pair complete — same chunk for Gemini,
        // trailing chunk for OpenAI) or the chunk is usage-only (no choices to
        // process). Mid-stream usage carriers (Gemini's zero-usage deltas) keep
        // their pendingUsage for a later drain; only the final real usage is
        // emitted.
        if (hasUsage && (this.armedFinish !== undefined || choice === undefined)) {
            this.drainTerminal(chunks);
        }
        return chunks;
    }
    /**
     * Emit whatever the stream left pending (`[DONE]` or EOF without a final
     * usage chunk). Safe to call repeatedly.
     * @returns the remaining terminal chunks.
     */
    flush() {
        const chunks = [];
        this.drainTerminal(chunks);
        return chunks;
    }
}
/**
 * Consume a chat completions SSE byte stream and yield harness StreamChunks.
 * @param stream - raw response body.
 * @param onActivity - transport-activity callback for the idle watchdog.
 * @returns the chunk stream; throws when the stream ends before any finish chunk.
 */
export async function* streamChatCompletions(stream, onActivity) {
    const translator = new ChatCompletionsStreamTranslator();
    for await (const sseEvent of parseSse(stream, onActivity)) {
        if (sseEvent.data === '[DONE]') {
            yield* translator.flush();
            return;
        }
        let event;
        try {
            event = JSON.parse(sseEvent.data);
        }
        catch {
            throw new LlmError(`malformed SSE payload: ${sseEvent.data.slice(0, 120)}`, 'MALFORMED_RESPONSE');
        }
        yield* translator.push(event);
        if (translator.terminated)
            return;
    }
    yield* translator.flush();
    if (!translator.terminated) {
        throw new LlmError('chat completions SSE stream ended before a finish chunk', 'STREAM_CLOSED');
    }
}
