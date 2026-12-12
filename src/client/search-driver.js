// Page consumption has two cancellation gates: the transport may finish after abort.
async function consumeSearchPages(signal, fetchPage, publish, canRequestPage) {
  let cursor = null;
  const seen = new Set();
  do {
    signal.throwIfAborted();
    if (canRequestPage && !canRequestPage()) return false;
    const page = await fetchPage(cursor);
    signal.throwIfAborted();
    const next = page.nextCursor;
    if (next != null && (typeof next !== 'string' || !next || next === cursor || seen.has(next))) {
      throw new Error('Invalid continuation cursor');
    }
    publish(page.items, page);
    if (next != null) seen.add(next);
    cursor = next;
  } while (cursor != null);
}

function createSearchDriver(connection) {
  async function page(method, payload, signal) {
    const reply = await connection.rpc.call('/api', `spig-search.${method}`, payload, signal);
    if (!reply?.ok) {
      const error = new Error(reply?.error?.message || 'Search unavailable');
      error.code = reply?.error?.code;
      throw error;
    }
    if (!Array.isArray(reply.value?.items)) throw new Error('Invalid search page');
    return reply.value;
  }
  return {
    async scanSession({sessionId,term,signal,onPage}) {
      await consumeSearchPages(signal, cursor => page('scanSession', {sessionId,term,limit:100,...(cursor ? {cursor} : {})}, signal), onPage);
    },
    async scanGlobal({ids,term,signal,onHit,canRequestPage}) {
      const eligible = [...new Set(ids)], unreadable = new Set();
      // IDs in groups not yet fully consumed. An eligibility stop leaves the
      // current group unverified, so those IDs count as not scanned.
      let pendingCount = eligible.length;
      for (let i = 0; i < eligible.length; i += 200) {
        const group = eligible.slice(i, i + 200);
        const stopped = (await consumeSearchPages(signal, cursor => page('scanGlobal', {ids:group,term,...(cursor ? {cursor} : {})}, signal), (batch, result) => {
          for (const problem of result.unreadable ?? []) unreadable.add(problem.sessionId);
          batch.forEach(onHit);
        }, canRequestPage && (() => canRequestPage(group)))) === false;
        // BUG14: never resolve silently on an eligibility stop — the caller
        // would mark an incomplete scan as done. Surface it as a partial
        // result so healthy hits are preserved with a notice.
        if (stopped) throw Object.assign(new Error('Search stopped: eligibility changed.'), {code:'search/partial',count:pendingCount,reason:'eligibility-changed'});
        pendingCount -= group.length;
      }
      if (unreadable.size) throw Object.assign(new Error('Some conversations could not be read.'), {code:'search/partial',count:unreadable.size});
    },
  };
}
