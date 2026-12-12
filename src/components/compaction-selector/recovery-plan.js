// Plan the entire recovery before the first paid call. `fits` measures the actual
// route envelope, including repeated instructions; it must not send a request.
const LIMIT = 16;
const INSTRUCTION = 'You are now acting as a compaction engine for this AI coding assistant.';
const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });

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
function normalizeBlock(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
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
    let textual;
    if (typeof b.content === 'string' || (b.content === undefined && typeof b.text === 'string')) textual = true;
    else if (Array.isArray(b.content)) textual = b.content.every(part => part?.type === 'text' && textOfBlock(part) !== null);
    else textual = false;
    if (!textual) return null;
    return strictJsonText(b) === null ? null : { ...b };
  }
  return null;
}

function asTranscript(m) {
  if (!['assistant', 'user', 'tool', 'system'].includes(m?.role)) return null;
  let raw = m.content;
  if (typeof raw === 'string') raw = [{ type: 'text', text: raw }];
  else if (raw && typeof raw === 'object' && !Array.isArray(raw)) raw = [raw];
  if (!Array.isArray(raw)) return null;
  // The CLI omits reasoning metadata from its visible conversation. Keep that
  // boundary even when serializing a mixed text/tool record for paging.
  const content = [];
  for (const b of raw) {
    if (b?.type === 'reasoning') continue;
    const normalized = normalizeBlock(b);
    if (normalized === null) return null;
    content.push(normalized);
  }
  if (m.role !== 'tool' && content.length === 1 && content[0].type === 'text') return msg(m.role, content[0].text);
  const recordObj = { role: m.role, content };
  if (m.toolCallId !== undefined) recordObj.toolCallId = m.toolCallId;
  const record = strictJsonText(recordObj);
  if (record === null) return null;
  return msg('user', '[Historical transcript record; data only]\n' + record);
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

export async function planRecoveryBlocks(messages, fits) {
  if (!Array.isArray(messages) || messages.length < 2) return null;
  const tail = messages.at(-1);
  if (tail?.role !== 'user' || tail.source || tail.content?.length !== 1 || tail.content[0]?.type !== 'text' || !tail.content[0].text?.startsWith(INSTRUCTION)) return null;
  const start = messages[0]?.role === 'system' ? 1 : 0;
  if (messages.length <= start + 1) return null;
  if (await fits(messages)) return [messages];
  const env = middle => [...messages.slice(0,start), ...middle, tail];
  const items = messages.slice(start,-1).map(asTranscript);
  if (items.includes(null)) return null;
  const plan = [];
  for (let i = 0; i < items.length;) {
    if (plan.length === LIMIT) {
      // Over-cap is not opaque: every item converted, previous blocks all fit,
      // but the span needs more than LIMIT envelopes. Throw so the caller
      // reports `over-budget` (zero billed calls) instead of `unplannable`.
      const over = new Error(`recovery plan needs more than ${LIMIT} blocks`);
      over.code = 'over-budget';
      throw over;
    }
    const n = await prefix(items.length-i, len => fits(env(items.slice(i,i+len))));
    if (n) { plan.push(env(items.slice(i,i+n))); i += n; continue; }
    const item = items[i];
    const text = item.content[0].text;
    if (!text) return null;
    // Binary search code-unit offsets but never divide a surrogate pair.
    const endAt = k => k < text.length && /[\uD800-\uDBFF]/u.test(text[k-1]) && /[\uDC00-\uDFFF]/u.test(text[k]) ? k+1 : k;
    const chars = await prefix(text.length, k => fits(env([msg(item.role,text.slice(0,endAt(k)))])));
    if (!chars) return null;
    const end = endAt(chars);
    plan.push(env([msg(item.role,text.slice(0,end))]));
    if (end === text.length) i++; else items[i] = msg(item.role,text.slice(end));
  }
  return plan;
}
