// Plan the entire recovery before the first paid call. `fits` measures the actual
// route envelope, including repeated instructions; it must not send a request.
const LIMIT = 16;
const INSTRUCTION = 'You are now acting as a compaction engine for this AI coding assistant.';
const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });

// Only text and self-describing tool records can be safely paged. Do not
// silently drop an image, truncate arguments, or detach a native tool result.
function asTranscript(m) {
  if (!['assistant', 'user', 'tool', 'system'].includes(m?.role) || !Array.isArray(m.content)) return null;
  // The CLI omits reasoning metadata from its visible conversation. Keep that
  // boundary even when serializing a mixed text/tool record for paging.
  const content = m.content.filter(b => b?.type !== 'reasoning');
  if (content.some(b => !b || !['text', 'tool-call'].includes(b.type) || (b.type === 'text' && typeof b.text !== 'string'))) return null;
  if (m.role !== 'tool' && content.length === 1 && content[0].type === 'text') return msg(m.role, content[0].text);
  const record = JSON.stringify({ role: m.role, toolCallId: m.toolCallId, content });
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
