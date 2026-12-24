/**
 * Writes live text into the composer, replacing only its own provisional text.
 *
 * The public composer actions insert at a revision-guarded span. Between two
 * updates the user may edit the draft: edits elsewhere move our span, edits
 * inside our text hand that text over to the user, and only words recognized
 * after it are added.
 */
function createSttDraft(actions, getInput) {
  let region = null; // { start, end, shown, body, rev, base }
  let owned = 0; // words of the current utterance the user has taken over
  let started = false;

  const countWords = (text) => text === "" ? 0 : text.split(" ").length;
  const open = (start, end, rev, base) => ({ start, end, shown: "", body: "", rev, base });

  /** Where our text sits after the user changed `base` into `draft`. */
  function relocate({ start, end, shown, base }, draft) {
    // Reference chips make draft offsets differ from editor offsets.
    if (base === null || base.slice(start, end) !== shown) return null;
    const max = Math.min(base.length, draft.length);
    let head = 0, tail = 0;
    while (head < max && base[head] === draft[head]) head++;
    while (tail < max - head && base[base.length - 1 - tail] === draft[draft.length - 1 - tail]) tail++;
    const changedEnd = base.length - tail, shift = draft.length - base.length;
    if (head >= end) return { start, end, intact: true };
    if (changedEnd <= start) return { start: start + shift, end: end + shift, intact: true };
    const at = changedEnd <= end ? end + shift : draft.length - tail;
    return { start: at, end: at, intact: false };
  }

  /** @returns false when the composer cannot take the text yet; call again. */
  function write(text, final) {
    const caret = actions.captureInsertion();
    const input = getInput();
    const draft = input.draftRev === caret.draftRev ? input.draft : null;
    if (region === null) {
      if (text === "") return true;
      // A selection is replaced only when dictation starts on it.
      region = open(started ? caret.end : caret.start, caret.end, caret.draftRev, draft);
    } else if (region.rev !== caret.draftRev) {
      if (draft === null) return false;
      const moved = relocate(region, draft);
      if (moved?.intact) region = { ...region, start: moved.start, end: moved.end, rev: caret.draftRev, base: draft };
      else {
        owned += countWords(region.body);
        const at = moved?.end ?? caret.end;
        region = open(at, at, caret.draftRev, draft);
      }
    }
    const body = owned === 0 ? text : text.split(" ").slice(owned).join(" ");
    if (body !== region.body) {
      const { start, end, base } = region;
      const before = base === null ? "" : base[start - 1] ?? "", next = base === null ? "" : base[end] ?? "";
      const lead = base === null ? start > 0 : before !== "" && !/\s/.test(before);
      const full = body === "" ? "" : `${lead ? " " : ""}${body}${/[\p{L}\p{N}]/u.test(next) ? " " : ""}`;
      if (!actions.insertText(full, { start, end, draftRev: caret.draftRev })) return false;
      started = true;
      region = {
        start, end: start + full.length, shown: full, body, rev: actions.captureInsertion().draftRev,
        base: base === null ? null : base.slice(0, start) + full + base.slice(end),
      };
    }
    if (final) {
      region = null;
      owned = 0;
    }
    return true;
  }

  // Finals must all land, in order; only the newest provisional text matters.
  let pending = [], timer = 0, disposed = false, attempts = 0;
  function flush() {
    timer = 0;
    while (pending.length > 0) {
      if (!write(pending[0].text, pending[0].final)) {
        // The composer publishes its state right after an edit; a frozen one is
        // sending, and the owner ends the dictation then.
        if (attempts++ < 40) timer = setTimeout(flush, 50);
        else pending = [];
        return;
      }
      attempts = 0;
      pending.shift();
    }
  }
  return {
    update(text, final) {
      if (disposed) return;
      if (pending.at(-1)?.final === false) pending.pop();
      pending.push({ text, final });
      if (!timer) flush();
    },
    dispose() {
      disposed = true;
      pending = [];
      clearTimeout(timer);
    },
  };
}
