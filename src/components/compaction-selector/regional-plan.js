import { safeToolCuts } from '../../../components/subscriptions/lib/antigravity-cli-local.js';

/** Minimum number of contiguous groups at a given capacity. Since weights
 * are nonnegative, taking the longest prefix cannot hurt a later group. */
function pack(units, capacity, limit) {
  const ends = [];
  let used = 0;
  for (const {tokens, start} of units) {
    if (tokens > capacity) return null;
    if (used + tokens > capacity) {
      ends.push(start);
      if (ends.length >= limit) return null;
      used = 0;
    }
    used += tokens;
  }
  return ends;
}

/** Subdivide only the DSH-selected span, not the session. One accepted
 * checkpoint covers the entire span or none of it. The head and instruction
 * are repeated verbatim and priced on every request. The caller checks the
 * final envelopes again before dispatch. */
export function planSummaryRegions(messages, meter, inputBudget, limit) {
  const start = messages[0]?.role === 'system' ? 1 : 0;
  const middle = messages.slice(start, -1);
  if (middle.length < 2 || !Number.isSafeInteger(inputBudget) || inputBudget <= 0) return null;
  const head = messages.slice(0, start);
  const tail = messages.at(-1);
  const cuts = safeToolCuts(middle);
  if (!cuts.at(-1)) return null;
  const price = m => {
    const tokens = meter.estimateMessage(m);
    if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('invalid message price');
    return tokens;
  };
  const room = inputBudget - price(tail) - (head.length ? price(head[0]) : 0);
  if (room <= 0) return null;
  const units = [];
  let tokens = 0;
  let from = 0;
  for (let i = 0; i < middle.length; i++) {
    tokens += price(middle[i]);
    if (tokens > room) return null; // no legal cut inside this tool group
    if (!cuts[i + 1]) continue;
    units.push({start:from, tokens});
    tokens = 0;
    from = i + 1;
  }
  const greedy = pack(units, room, limit);
  if (!greedy || limit <= 0) throw Object.assign(new Error('regional call limit'), {code:'over-budget'});
  // Minimize the largest region without buying any additional calls. This
  // avoids a huge first envelope and a last one too small to shrink.
  const count = greedy.length + 1;
  let lo = 0, hi = room;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (pack(units, mid, count)) hi = mid;
    else lo = mid + 1;
  }
  let offset = 0;
  return [...pack(units, hi, count), middle.length].map(end => {
    const region = [...head, ...middle.slice(offset, end), tail];
    offset = end;
    return region;
  });
}
