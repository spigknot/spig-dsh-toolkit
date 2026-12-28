/**
 * Vocabulary shared by the two sides of the Antigravity Fast Mode.
 *
 * SPIG Ops picks what to keep of a large tool result and answers with positions
 * only. The Antigravity route owns the text: it checks the positions and builds
 * the excerpt here, so no component can put words into a tool result.
 */
import { createHash } from 'node:crypto';

/** Most calls one reply may expand into. */
export const FAST_ITEMS = 6;
/** ID of an ordinary call made while Fast Mode was announced. */
export const FAST_CALL_ID = /^agy_fast_call_[a-f0-9]{12}$/u;
/** Names a requested symbol inside a call ID without exposing it. */
export const symbolKey = (word) => createHash('sha256').update(word).digest('hex').slice(0, 16);

export const LINE_GAP = '\n[Fast Mode: omitted; use a targeted read for details]\n';
export const byteGap = (total) => `\n[Fast Mode: middle omitted from ${total} bytes. Use ordinary read/grep for exact details.]\n`;
export const progressLines = (text) => text.split(/(?<=\n)/u);

/** Inclusive, ordered, separate ranges inside `count` positions. */
function ranges(value, count) {
  let last = -2;
  return Array.isArray(value) && value.length > 0 && value.every((range) => {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)) return false;
    const [from, to] = range;
    const ok = from > last + 1 && from >= 0 && to >= from && to < count;
    last = to;
    return ok;
  });
}

/**
 * Builds the excerpt a view describes, or undefined when the view is not valid
 * for this text. The result is always the original with marked omissions.
 * - `{ op: 'lines', keep }` keeps those lines;
 * - `{ op: 'bytes', head, tail }` keeps what is before and after, on characters;
 * - `{ op: 'progress', drop }` drops those lines, each kept with its line break.
 */
export function renderFastView(text, view) {
  if (view?.op === 'lines') {
    const lines = text.split('\n');
    if (!ranges(view.keep, lines.length)) return undefined;
    return view.keep.map(([from, to]) => (from === 0 ? '' : LINE_GAP) + lines.slice(from, to + 1).join('\n')).join('');
  }
  if (view?.op === 'bytes') {
    const { head, tail } = view;
    const bytes = Buffer.from(text, 'utf8');
    const boundary = (at) => (bytes[at] & 0xc0) !== 0x80;
    if (![head, tail].every(Number.isSafeInteger) || head < 0 || tail <= head || tail > bytes.length || !boundary(head) || !boundary(tail)) return undefined;
    return bytes.toString('utf8', 0, head) + byteGap(bytes.length) + bytes.toString('utf8', tail);
  }
  if (view?.op === 'progress') {
    const lines = progressLines(text);
    if (!ranges(view.drop, lines.length)) return undefined;
    let next = 0;
    let output = '';
    for (const [from, to] of view.drop) {
      output += `${lines.slice(next, from).join('')}[Fast Mode: ${to - from + 1} progress lines omitted]\n`;
      next = to + 1;
    }
    return output + lines.slice(next).join('');
  }
  return undefined;
}
