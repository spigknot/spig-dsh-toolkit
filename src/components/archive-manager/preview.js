import { TrashError } from '../../core/trash-registry.js';

export const PREVIEW_MAX_MESSAGES = 8;
export const PREVIEW_MAX_TEXT_CHARS = 2000;

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

/**
 * Extract only user and assistant conversation text (excluding tool outputs,
 * reasoning blocks, attachments, and non-user injected prompts).
 */
export function extractConversationMessages(sessionId, events, buildSessionEventRecords) {
  const messages = [];
  if (!Array.isArray(events)) return messages;

  if (typeof buildSessionEventRecords === 'function') {
    for (const record of buildSessionEventRecords(sessionId, events)) {
      if (record.type !== 'user/message' && record.type !== 'assistant/message') continue;
      if (record.surface !== 'current' && record.surface !== 'shadowed') continue;
      const event = events[record.seq];
      if (!event || event.seq !== record.seq) continue;
      if (record.type === 'user/message') {
        if (event.data?.source?.kind !== 'user') continue;
        const text = extractText(event.data?.content);
        if (text.trim()) messages.push({ seq: record.seq, role: 'user', text });
      } else {
        const text = extractText(event.data?.message?.content ?? event.data?.content);
        if (text.trim()) messages.push({ seq: record.seq, role: 'assistant', text });
      }
    }
    return messages;
  }

  for (const event of events) {
    if (!event || (event.type !== 'user/message' && event.type !== 'assistant/message')) continue;
    const role = event.type === 'user/message' ? 'user' : 'assistant';
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    const msg = data.message && typeof data.message === 'object' ? data.message : data;
    if (role === 'user' && msg.source?.kind && msg.source.kind !== 'user') continue;
    const text = extractText(msg.content);
    if (text.trim()) messages.push({ seq: Number(event.seq ?? 0), role, text });
  }
  return messages;
}

export function findTextRange(text, query) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!needle || typeof text !== 'string') return null;
  const pos = text.toLowerCase().indexOf(needle);
  if (pos < 0) return null;
  let original = 0;
  let folded = 0;
  let start;
  for (const ch of text) {
    const next = folded + ch.toLowerCase().length;
    if (start === undefined && next > pos) start = original;
    original += ch.length;
    if (next >= pos + needle.length) return { start: start ?? original, end: original };
    folded = next;
  }
  return null;
}

function sliceWholeCharacters(text, start, end) {
  const splitsPair = (i) => i > 0 && /[\uD800-\uDBFF]/.test(text[i - 1]) && /[\uDC00-\uDFFF]/.test(text[i] ?? '');
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  if (splitsPair(s)) s += 1;
  if (splitsPair(e)) e -= 1;
  return text.slice(s, e);
}

/**
 * Return up to 8 messages: either the context around the first match of `term`
 * or the most recent 8 messages, truncating each body to 2000 chars.
 */
export function buildPreview(messages, term = '') {
  const query = typeof term === 'string' ? term.trim() : '';
  const hitIndex = query ? messages.findIndex((m) => findTextRange(m.text, query) !== null) : -1;
  const start = hitIndex >= 0
    ? Math.max(0, hitIndex - 2)
    : Math.max(0, messages.length - PREVIEW_MAX_MESSAGES);
  const slice = messages.slice(start, start + PREVIEW_MAX_MESSAGES);
  return {
    hasEarlier: start > 0,
    hasLater: start + PREVIEW_MAX_MESSAGES < messages.length,
    messages: slice.map((row) => {
      const match = query ? findTextRange(row.text, query) : null;
      const offset = match && match.start >= PREVIEW_MAX_TEXT_CHARS
        ? Math.max(0, match.start - 300)
        : 0;
      const text = sliceWholeCharacters(row.text, offset, offset + PREVIEW_MAX_TEXT_CHARS);
      return {
        seq: row.seq,
        role: row.role,
        text,
        truncated: row.text.length > PREVIEW_MAX_TEXT_CHARS || offset > 0,
      };
    }),
  };
}

function disposeObservation(obs) {
  try { obs?.[Symbol.dispose]?.(); } catch {}
}

export function createArchivePreview({
  sessionQuery,
  buildSessionEventRecords,
  lifetimeSignal,
} = {}) {
  if (!sessionQuery || typeof sessionQuery.observeSession !== 'function') {
    throw new Error('archive-manager preview requires sessionQuery.observeSession');
  }

  const combine = (signal) => lifetimeSignal === undefined || signal === undefined
    ? (signal ?? lifetimeSignal)
    : AbortSignal.any([signal, lifetimeSignal]);

  async function previewSession({ sessionId, term = '' } = {}, signal) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TrashError('archive/bad-request', 'sessionId must be a non-empty string.');
    }
    const combined = combine(signal);
    if (combined?.aborted) {
      throw new TrashError('archive/cancelled', 'Preview was cancelled.');
    }
    let observation;
    try {
      observation = await sessionQuery.observeSession(sessionId, { signal: combined, projectionMode: 'none' });
      const events = observation?.events ?? [];
      const messages = extractConversationMessages(sessionId, events, buildSessionEventRecords);
      return {
        sessionId,
        ...buildPreview(messages, term),
      };
    } catch (error) {
      if (error instanceof TrashError) throw error;
      if (combined?.aborted || error?.code === 'SESSION_QUERY_ABORTED') {
        throw new TrashError('archive/cancelled', 'Preview was cancelled.');
      }
      throw new TrashError('archive/unavailable', `Could not read session preview: ${error?.message ?? String(error)}`);
    } finally {
      disposeObservation(observation);
    }
  }

  return { previewSession };
}
