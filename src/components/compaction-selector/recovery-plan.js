// Plan the entire recovery before the first paid call. `fits` measures the actual
// route envelope, including repeated instructions; it must not send a request.
const LIMIT = 16;
/** First line of the stock DSH 0.3 compaction instruction; the only marker of a summary request. */
export const INSTRUCTION = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
const MARKER = '[Historical transcript record; data only]';
const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// Only text and self-describing tool records can be safely paged. Do not
// silently drop an image, truncate arguments, or detach a native tool result.
function strictJsonText(value) {
  try {
    return JSON.stringify(value, (_key, entry) => {
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' || typeof entry === 'bigint') throw new Error('non-json value');
      if (typeof entry === 'number' && !Number.isFinite(entry)) throw new Error('non-finite value');
      return entry;
    });
  } catch {
    return null;
  }
}

function validModelSource(source) {
  return isObject(source) && source.kind === 'model'
    && typeof source.provider === 'string' && source.provider.trim().length > 0
    && typeof source.model === 'string' && source.model.trim().length > 0
    && strictJsonText(source) !== null;
}

function textOfBlock(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  if (typeof b.text === 'string') return b.text;
  if (typeof b.content === 'string') return b.content;
  return null;
}

// Alternative textual shapes produced by other harnesses/adapters (RISCO-01):
// a tool-result block wrapping text parts, a text block carrying `content`
// instead of `text`, string message content, or a single content object.
// These are historical data for the summarizer only: they are transcribed as
// inert labelled records (never as tool/tool-call wire blocks, so nothing can
// execute), the complete original block payload is preserved in the record,
// and anything non-textual still fails closed (null) instead of being dropped.
function normalizeBlock(raw, role) {
  if (!isObject(raw)) return null;
  const { signature, redactedData, replayState, ...b } = raw;
  if (b.type === 'text') {
    const text = textOfBlock(b);
    if (text === null) return null;
    const normalized = { ...b, type: 'text', text };
    return strictJsonText(normalized) === null ? null : normalized;
  }
  if (b.type === 'tool-call') {
    const id = b.id ?? b.callId;
    const name = b.name ?? b.function?.name;
    if (id !== undefined && typeof id !== 'string') return null;
    if (name !== undefined && typeof name !== 'string') return null;
    return strictJsonText(b) === null ? null : { ...b };
  }
  if (b.type === 'tool-result') {
    if (b.isError !== undefined && typeof b.isError !== 'boolean') return null;
    let textual;
    if (typeof b.content === 'string' || (b.content === undefined && typeof b.text === 'string')) textual = true;
    else if (Array.isArray(b.content)) textual = b.content.every(part => part?.type === 'text' && textOfBlock(part) !== null);
    else textual = false;
    if (!textual || strictJsonText(b) === null) return null;
    // These are data blocks, never tool arguments: redact only private
    // metadata on the block wrappers, not fields inside a tool's payload.
    if (Array.isArray(b.content)) {
      b.content = b.content.map(({ signature, redactedData, replayState, ...part }) => part);
    }
    return b;
  }
  if (role === 'developer' && (b.type === 'tool-addition' || b.type === 'tool-removal')) {
    if (typeof b.toolName !== 'string' || b.toolName.trim().length === 0) return null;
    return strictJsonText(b) === null ? null : { ...b };
  }
  return null;
}

// One middle message as a paging unit. A plain text message stays a direct
// message in its own role — except an assistant message, which the DSH LLM
// runtime only accepts with a valid model `source` (kind 'model' with real
// provider/model ids; never invented here): without one it is transcribed
// as an inert historical record (a user-role text), never sent as a bare
// assistant message. Tool and developer messages and mixed/tool content are
// always inert records; developer content accepts textual blocks and DSH
// tool-registry updates (`tool-addition` / `tool-removal`). `isError`, when
// present, must be boolean and is kept on the record. Anything else
// unrepresentable fails closed (null).
function toUnit(m, index) {
  if (!['assistant', 'user', 'tool', 'system', 'developer'].includes(m?.role)) return null;
  if (m.isError !== undefined && typeof m.isError !== 'boolean') return null;
  let raw = m.content;
  if (typeof raw === 'string') raw = [{ type: 'text', text: raw }];
  else if (raw && typeof raw === 'object' && !Array.isArray(raw)) raw = [raw];
  if (!Array.isArray(raw)) return null;
  // The CLI omits reasoning metadata from its visible conversation. Keep that
  // boundary even when serializing a mixed text/tool record for paging.
  const content = [];
  for (const b of raw) {
    if (b?.type === 'reasoning') continue;
    const normalized = normalizeBlock(b, m.role);
    if (normalized === null) return null;
    content.push(normalized);
  }
  const calls = new Set();
  const results = new Set();
  for (const b of content) {
    if (b.type === 'tool-call') {
      const id = b.id ?? b.callId;
      if (typeof id === 'string') calls.add(id);
    } else if (b.type === 'tool-result') {
      const id = b.toolCallId ?? b.tool_use_id ?? b.id;
      if (typeof id === 'string') results.add(id);
    }
  }
  if (typeof m.toolCallId === 'string') results.add(m.toolCallId);
  const singleText = m.role !== 'tool' && m.toolCallId === undefined && m.isError === undefined && content.length === 1 && content[0].type === 'text'
    ? content[0].text
    : null;
  const validSource = m.role === 'assistant' && validModelSource(m.source);
  if (singleText !== null && (m.role === 'user' || m.role === 'system' || (m.role === 'assistant' && validSource))) {
    const source = validSource ? {kind: 'model', provider: m.source.provider, model: m.source.model} : undefined;
    return { kind: 'direct', role: m.role, source, text: singleText, calls, results };
  }
  const recordObj = { role: m.role, content };
  if (m.toolCallId !== undefined) recordObj.toolCallId = m.toolCallId;
  if (m.isError !== undefined) recordObj.isError = m.isError;
  const record = strictJsonText(recordObj);
  if (record === null) return null;
  return { kind: 'record', role: 'user', text: record, id: `record-${index + 1}`, calls, results };
}

const directMessage = (unit, text) => {
  const m = msg(unit.role, text);
  if (unit.source !== undefined) m.source = unit.source;
  return m;
};
const wholeMessage = unit => unit.kind === 'direct'
  ? directMessage(unit, unit.text)
  : msg('user', `${MARKER}\n${unit.text}`);
const fragmentMessage = (unit, start, end) =>
  msg('user', `${MARKER} [fragment ${unit.id} ${start}-${end}]\n${unit.text.slice(start, end)}`);

// Validate the envelope before even the single-call fast path. When tool
// history is malformed or lacks provenance, transcribe the entire exchange:
// converting just one side would create an orphan in an external adapter.
export function compatibleSummaryMessages(messages) {
  const pending = new Set();
  let inertTools = false;
  const fallback = new Set();
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue; // only the pager handles alternate shapes
    const invalidAssistant = m.role === 'assistant' && !validModelSource(m.source);
    if (invalidAssistant || m.role === 'developer') fallback.add(m);
    if (m.role === 'tool' && (!pending.delete(m.toolCallId) || m.source?.kind !== 'tool' || m.source.callId !== m.toolCallId)) inertTools = true;
    for (const block of m.content) {
      if (block?.type === 'tool-result') inertTools = true;
      if (block?.type !== 'tool-call') continue;
      if (invalidAssistant || m.role !== 'assistant' || !block.id || pending.has(block.id)) inertTools = true;
      pending.add(block.id);
    }
  }
  if (!fallback.size && !inertTools && !pending.size) return messages;
  return messages.map((m, index) => {
    const exchange = (inertTools || pending.size) && (m?.role === 'tool' ||
      (Array.isArray(m?.content) && m.content.some(b => b?.type === 'tool-call' || b?.type === 'tool-result')));
    if (!exchange && !fallback.has(m)) return m;
    const unit = toUnit(m, index);
    if (!unit) throw new Error('unrepresentable historical record');
    return wholeMessage(unit);
  });
}

// Largest accepted prefix with logarithmic probing; avoid testing the full
// remaining multi-MiB region for every block. The predicate is monotone.
async function prefix(count, ok) {
  let good = 0, next = 1;
  while (next <= count && await ok(next)) {
    good = next;
    if (good === count) return good;
    next = Math.min(count, next * 2);
  }
  let bad = next;
  while (bad - good > 1) {
    const mid = Math.floor((good + bad) / 2);
    if (await ok(mid)) good = mid; else bad = mid;
  }
  return good;
}

// Code-unit end trimmed back so it never divides a surrogate pair.
function safeDirectEnd(text, end) {
  let e = Math.max(0, Math.min(end, text.length));
  while (e > 0 && e < text.length) {
    const a = text.charCodeAt(e - 1);
    const b = text.charCodeAt(e);
    if (a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff) e -= 1;
    else break;
  }
  return e;
}

// Safe split positions of a serialized JSON record: never inside an escape
// sequence (\" \\ \n \uXXXX) and never between surrogate-pair halves.
function jsonSafeEnds(text) {
  const safe = new Uint8Array(text.length + 1);
  safe[0] = 1;
  const isHigh = c => c >= 0xd800 && c <= 0xdbff;
  const isLow = c => c >= 0xdc00 && c <= 0xdfff;
  let inString = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inString && ch === '\\') {
      i += text[i + 1] === 'u' && /^[0-9a-fA-F]{4}$/u.test(text.slice(i + 2, i + 6)) ? 6 : 2;
      if (i <= text.length) safe[i] = 1;
      continue;
    }
    if (ch === '"') inString = !inString;
    i += 1;
    if (i >= text.length) safe[i] = 1;
    else if (!(isHigh(text.charCodeAt(i - 1)) && isLow(text.charCodeAt(i)))) safe[i] = 1;
  }
  safe[text.length] = 1;
  return safe;
}

// Contiguous segments whose tool calls and results pair by id; a segment is
// extended to the farthest matching counterpart, then re-closed.
function pairSegments(units) {
  const segments = [];
  let i = 0;
  while (i < units.length) {
    let end = i + 1;
    for (;;) {
      const ids = new Set();
      for (let k = i; k < end; k++) {
        for (const id of units[k].calls) ids.add(id);
        for (const id of units[k].results) ids.add(id);
      }
      let extended = end;
      for (let k = end; k < units.length; k++) {
        if ([...units[k].calls, ...units[k].results].some(id => ids.has(id))) extended = k + 1;
      }
      if (extended === end) break;
      end = extended;
    }
    segments.push([i, end]);
    i = end;
  }
  return segments;
}

export async function planRecoveryBlocks(messages, fits) {
  if (!Array.isArray(messages) || messages.length < 2) return null;
  const tail = messages.at(-1);
  if (tail?.role !== 'user' || tail.source || tail.content?.length !== 1 || tail.content[0]?.type !== 'text' || !tail.content[0].text?.startsWith(INSTRUCTION)) return null;
  const start = messages[0]?.role === 'system' ? 1 : 0;
  if (messages.length <= start + 1) return null;
  // Always normalize before fitting. A byte-only predicate cannot prove
  // that a native tool exchange or a provider replay payload is safe.
  const env = middle => [...messages.slice(0, start), ...middle, tail];
  const units = messages.slice(start, -1).map((m, index) => toUnit(m, index));
  if (units.includes(null)) return null;
  // Render each unit once; probes reuse these message objects instead of
  // rebuilding (and re-measuring) the same record text for every record.
  for (const unit of units) unit.whole = wholeMessage(unit);

  const plan = [];
  let page = [];
  const overBudget = () => {
    const over = new Error(`recovery plan needs more than ${LIMIT} blocks`);
    over.code = 'over-budget';
    return over;
  };
  const emit = middle => {
    if (plan.length === LIMIT) throw overBudget();
    plan.push(env(middle));
  };
  const flush = () => {
    if (!page.length) return;
    emit(page);
    page = [];
  };
  // Split one oversized direct text: maximal fitting slices, each alone on
  // its page except the last, which stays open for following units.
  async function splitDirect(unit) {
    let text = unit.text;
    while (text.length) {
      const chars = await prefix(text.length, k => fits(env([directMessage(unit, text.slice(0, safeDirectEnd(text, k)))])));
      const end = safeDirectEnd(text, chars);
      if (!end) return false;
      const fragment = directMessage(unit, text.slice(0, end));
      if (end === text.length) { page.push(fragment); return true; }
      emit([fragment]);
      text = text.slice(end);
    }
    return true;
  }
  // Split one oversized record into identified fragments: each carries the
  // record id and its code-unit range, ranges are contiguous from 0, and
  // concatenating the slices reconstructs the record exactly.
  async function splitRecord(unit) {
    const safe = jsonSafeEnds(unit.text);
    const safeEnd = k => {
      let e = Math.max(0, Math.min(k, unit.text.length));
      while (e > 0 && !safe[e]) e -= 1;
      return e;
    };
    let offset = 0;
    while (offset < unit.text.length) {
      const remaining = unit.text.length - offset;
      const chars = await prefix(remaining, k => fits(env([fragmentMessage(unit, offset, safeEnd(offset + k))])));
      const end = safeEnd(offset + chars);
      if (end <= offset) return false;
      const fragment = fragmentMessage(unit, offset, end);
      if (end === unit.text.length) { page.push(fragment); return true; }
      emit([fragment]);
      offset = end;
    }
    return true;
  }
  const splitUnit = unit => unit.kind === 'direct' ? splitDirect(unit) : splitRecord(unit);

  // A paired segment that fits an empty page is atomic: kept together on one
  // page whenever possible. A segment that does not fit is paged unit-wise.
  const segments = [];
  for (const [segStart, segEnd] of pairSegments(units)) {
    const group = units.slice(segStart, segEnd);
    if (group.length === 1) { segments.push({ units: group, atomic: false }); continue; }
    if (await fits(env(group.map(unit => unit.whole)))) segments.push({ units: group, atomic: true });
    else for (const unit of group) segments.push({ units: [unit], atomic: false });
  }

  // Fill each page by probing how many whole segments fit (logarithmic in
  // the segment count), never by asking `fits` once per record against a
  // growing page — that re-rendered the page for every record (O(n^2)).
  const spanMessages = (from, to) => {
    const out = [];
    for (let k = from; k < to; k++) for (const unit of segments[k].units) out.push(unit.whole);
    return out;
  };
  let segIndex = 0;
  while (segIndex < segments.length) {
    if (plan.length === LIMIT) throw overBudget();
    const count = await prefix(segments.length - segIndex, k => fits(env([...page, ...spanMessages(segIndex, segIndex + k)])));
    if (count > 0) {
      page.push(...spanMessages(segIndex, segIndex + count));
      segIndex += count;
      flush();
      continue;
    }
    if (page.length) { flush(); continue; }
    const segment = segments[segIndex];
    // Atomic segments were pre-checked to fit an empty page; a contradiction
    // here means `fits` is not a pure predicate — fail closed.
    if (segment.atomic) return null;
    if (!(await splitUnit(segment.units[0]))) return null;
    segIndex += 1;
  }
  flush();
  return plan;
}
