import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SCAN_GLOBAL_MAX_IDS,
  SCAN_GLOBAL_MAX_LIMIT,
  SCAN_SESSION_MAX_LIMIT,
  SCAN_SNIPPET_CHARS,
  SearchError,
  compileSearchQuery,
  compileTermPattern,
  decodeCursor,
  encodeCursor,
  excerpt,
  normalizeTerm,
  parseSearchUnits,
  requestFingerprint,
  scanSessionRecords,
} from '../src/components/session-search/scan.js';

function textEvent(seq, role, text, surface = 'current', sourceKind = 'user') {
  return {
    seq,
    type: role === 'user' ? 'user/message' : 'assistant/message',
    surface,
    sourceKind,
    content: [{ type: 'text', text }],
  };
}

async function scan(records, options) {
  return scanSessionRecords(records, options);
}

test('term validation rejects empty input without touching any service', () => {
  for (const bad of ['', '   ', '\n\t ', null, undefined, 42]) {
    assert.throws(() => normalizeTerm(bad), (error) => {
      assert.ok(error instanceof SearchError);
      assert.equal(error.code, 'search/bad-request');
      return true;
    }, JSON.stringify(bad));
  }
  assert.equal(normalizeTerm('  hello world  '), 'hello world');
});

test('pattern is literal, case-insensitive and whitespace-flexible', () => {
  const pattern = compileTermPattern('foo (bar).*');
  assert.ok(!pattern.test('foo XXX'), 'regex syntax must be literal');
  assert.ok(pattern.test('FOO (BAR).*'), 'must match case-insensitively');
  const across = compileTermPattern('hello world');
  assert.ok(across.test('hello\n   world'), 'whitespace runs must match flexibly');
});

test('offsets use UTF-16 code units and ordinals restart per message', async () => {
  const records = [
    textEvent(3, 'user', '😀 hello hello'),
    textEvent(4, 'assistant', 'nothing here'),
    textEvent(5, 'user', 'hello'),
  ];
  const { items, nextResume } = await scan(records, {
    pattern: compileTermPattern('hello'),
    resume: null,
    limit: 10,
  });
  assert.equal(items.length, 3);
  assert.deepEqual(
    { seq: items[0].seq, block: items[0].block, offset: items[0].offset, length: items[0].length, ordinal: items[0].ordinal },
    { seq: 3, block: 0, offset: 3, length: 5, ordinal: 0 },
  );
  assert.ok(items[0].snippet.includes('hello'));
  assert.equal(items[1].offset, 9);
  assert.equal(items[1].ordinal, 1);
  assert.equal(items[2].seq, 5);
  assert.equal(items[2].ordinal, 0, 'ordinal is zero-based within each message event');
  assert.equal(nextResume, null, 'exhausted scan returns no resume');
});

test('resume skips consumed occurrences and keeps stable ordinals', async () => {
  const records = [
    textEvent(3, 'user', 'alpha beta alpha'),
    textEvent(4, 'user', 'alpha'),
  ];
  const pattern = compileTermPattern('alpha');
  const first = await scan(records, { pattern, resume: null, limit: 1 });
  assert.equal(first.items.length, 1);
  assert.deepEqual([first.items[0].seq, first.items[0].ordinal], [3, 0]);
  assert.ok(first.nextResume);
  const second = await scan(records, { pattern, resume: first.nextResume, limit: 10 });
  assert.deepEqual(second.items.map((item) => [item.seq, item.ordinal]), [[3, 1], [4, 0]]);
  assert.equal(second.nextResume, null);
});

test('resume carries the ordinal so paging never re-scans consumed matches', async () => {
  const records = [textEvent(3, 'user', 'n1 n2 n1 n2 n1')];
  const pattern = compileTermPattern('n1|n2');
  assert.ok(!pattern.test('n1 n2'), 'pipe syntax stays literal: no match without the literal bars');
  const literal = compileTermPattern('n');
  const first = await scan(records, { pattern: literal, resume: null, limit: 2 });
  assert.deepEqual(first.items.map((item) => item.ordinal), [0, 1]);
  assert.ok(first.nextResume);
  assert.equal(first.nextResume.ordinal, 2);
  const second = await scan(records, { pattern: literal, resume: first.nextResume, limit: 10 });
  assert.deepEqual(second.items.map((item) => item.ordinal), [2, 3, 4]);
  assert.equal(second.nextResume, null);
});

test('resume cursor jumps directly to the next UTF-16 offset on dense pages', async () => {
 const pattern=compileTermPattern('abc');let execs=0;const real=pattern.exec.bind(pattern);pattern.exec=text=>{execs++;return real(text);};
 const records=[textEvent(33,'user','abc '.repeat(16000))];let resume=null;
 for(let i=0;i<60;i++){const result=await scan(records,{pattern,resume,limit:100});resume=result.nextResume;assert.equal(result.items[0].ordinal,i*100);}
 assert.ok(execs<=6100,`6000 published occurrences consumed ${execs} RegExp executions`);
});
test('synthetic, system and log-only messages are never scanned', async () => {
  const records = [
    { seq: 1, type: 'user/message', surface: 'current', sourceKind: 'runtime-context', content: [{ type: 'text', text: 'secret-marker' }] },
    { seq: 2, type: 'system/message', surface: 'current', sourceKind: undefined, content: [{ type: 'text', text: 'secret-marker' }] },
    { seq: 3, type: 'user/message', surface: 'log-only', sourceKind: 'user', content: [{ type: 'text', text: 'secret-marker' }] },
    { seq: 4, type: 'tool/result', surface: 'current', sourceKind: undefined, content: [{ type: 'text', text: 'secret-marker' }] },
    { seq: 5, type: 'user/message', surface: 'shadowed', sourceKind: 'user', content: [{ type: 'text', text: 'secret-marker pre-compaction' }] },
    { seq: 6, type: 'assistant/message', surface: 'current', sourceKind: 'model', content: [{ type: 'text', text: 'visible secret-marker' }] },
  ];
  const { items } = await scan(records, {
    pattern: compileTermPattern('secret-marker'),
    resume: null,
    limit: 10,
  });
  assert.deepEqual(items.map((item) => item.seq), [5, 6]);
});

test('only text blocks are scanned and block indexes follow content order', async () => {
  const records = [{
    seq: 7,
    type: 'assistant/message',
    surface: 'current',
    sourceKind: 'model',
    content: [
      { type: 'reasoning', text: 'hidden-marker' },
      { type: 'text', text: 'first hidden-marker' },
      { type: 'tool-call', name: 'hidden-marker', arguments: '{}' },
      { type: 'text', text: 'second hidden-marker' },
    ],
  }];
  const { items } = await scan(records, {
    pattern: compileTermPattern('hidden-marker'),
    resume: null,
    limit: 10,
  });
  assert.deepEqual(items.map((item) => [item.block, item.ordinal]), [[1, 0], [3, 1]]);
});

test('huge blocks stream matches without materializing every occurrence', async () => {
  const chunk = 'x'.repeat(4096);
  const text = `${chunk} needle ${chunk} needle ${chunk}`.repeat(30);
  const records = [textEvent(9, 'user', text)];
  const { items, nextResume } = await scan(records, {
    pattern: compileTermPattern('needle'),
    resume: null,
    limit: 5,
  });
  assert.equal(items.length, 5);
  assert.ok(nextResume, 'a bounded page over a huge block must resume');
  assert.ok(items.every((item) => item.snippet.length <= SCAN_SNIPPET_CHARS + 1));
  const rest = await scan(records, {
    pattern: compileTermPattern('needle'),
    resume: nextResume,
    limit: 100,
  });
  assert.equal(rest.items.length, 60 - 5);
  assert.equal(rest.nextResume, null);
  assert.ok(rest.items.every((item) => item.ordinal >= 5));
});

test('an expired deadline returns partial progress instead of blocking', async () => {
  const records = [textEvent(1, 'user', 'no match here'), textEvent(2, 'user', 'nothing either')];
  const { items, nextResume } = await scan(records, {
    pattern: compileTermPattern('absent-term'),
    resume: null,
    limit: 10,
    deadlineMs: Date.now() - 1,
  });
  assert.equal(items.length, 0);
  assert.ok(nextResume, 'even a match-free page reports progress when the budget expires');
});

test('snippets stay bounded at both edges of the text', () => {
  const start = excerpt('needle' + 'z'.repeat(1000), 0, 6);
  assert.ok(start.startsWith('needle'));
  assert.ok(start.length <= SCAN_SNIPPET_CHARS + 1);
  const endText = 'z'.repeat(1000) + 'needle';
  const end = excerpt(endText, endText.length - 6, 6);
  assert.ok(end.endsWith('needle'));
  assert.ok(end.length <= SCAN_SNIPPET_CHARS + 1);
});

test('cursors are opaque, bound to the request and reject tampering', () => {
  const fp = requestFingerprint({ endpoint: 'scanSession', sessionId: 's1', term: 'a b', limit: 20 });
  assert.equal(requestFingerprint({ endpoint: 'scanSession', sessionId: 's1', term: 'a b', limit: 20 }), fp);
  assert.notEqual(requestFingerprint({ endpoint: 'scanSession', sessionId: 's1', term: 'a  b', limit: 20 }), fp);
  const token = encodeCursor({ fp, seq: 12, block: 0, index: 3, ordinal: 7 });
  assert.deepEqual(decodeCursor(token, fp), { fp, seq: 12, block: 0, index: 3, ordinal: 7 });
  assert.throws(() => decodeCursor(token.slice(0, -2) + 'xx', fp), (error) => error.code === 'search/invalid-cursor');
  assert.throws(() => decodeCursor(token, 'deadbeef'), (error) => error.code === 'search/stale-cursor');
  assert.throws(() => decodeCursor('!!!not-base64!!!', fp), (error) => error.code === 'search/invalid-cursor');
  assert.throws(() => decodeCursor(encodeCursor({ fp, seq: -1 }), fp), (error) => error.code === 'search/invalid-cursor');
});

test('an aborted signal cancels the scan instead of returning partial hits', async () => {
  const controller = new AbortController();
  controller.abort(new Error('client went away'));
  await assert.rejects(scan([textEvent(1, 'user', 'hit hit hit')], {
    pattern: compileTermPattern('hit'),
    resume: null,
    limit: 10,
    signal: controller.signal,
  }), (error) => error.code === 'search/cancelled');
});

test('documented paging bounds are exported for the client drivers', () => {
  assert.ok(SCAN_SESSION_MAX_LIMIT >= 20);
  assert.ok(SCAN_GLOBAL_MAX_LIMIT >= 1);
  assert.ok(SCAN_GLOBAL_MAX_IDS >= 1);
});

test('parseSearchUnits splits unquoted words, preserves quoted phrases, and handles edge cases', () => {
  assert.deepEqual(parseSearchUnits('lupa sessão'), ['lupa', 'sessão']);
  assert.deepEqual(parseSearchUnits('  lupa   sessão  '), ['lupa', 'sessão']);
  assert.deepEqual(parseSearchUnits('"lupa sessão"'), ['lupa sessão']);
  assert.deepEqual(parseSearchUnits('"foo bar" baz'), ['foo bar', 'baz']);
  assert.deepEqual(parseSearchUnits('baz "foo bar"'), ['baz', 'foo bar']);
  assert.deepEqual(parseSearchUnits('"foo bar'), ['"foo', 'bar']);
  assert.deepEqual(parseSearchUnits('foo "bar'), ['foo', '"bar']);
  assert.deepEqual(parseSearchUnits('"'), ['"']);
  assert.deepEqual(parseSearchUnits('"" foo'), ['foo']);
  assert.deepEqual(parseSearchUnits('"   " foo'), ['foo']);
  assert.deepEqual(parseSearchUnits('type="text"'), ['type="text"']);
  assert.deepEqual(parseSearchUnits('日本語'), ['日本語']);
  for (const emptyQuoted of ['""', '"   "', '"" ""']) {
    assert.throws(() => parseSearchUnits(emptyQuoted), (error) => {
      assert.ok(error instanceof SearchError);
      assert.equal(error.code, 'search/bad-request');
      return true;
    }, emptyQuoted);
  }
});

test('compileSearchQuery skips filters for single unit, deduplicates, and sorts filters longest-first', () => {
  const single = compileSearchQuery('storm');
  assert.equal(single.filters.length, 0);
  const quoted = compileSearchQuery('"storm damage"');
  assert.equal(quoted.filters.length, 0);
  const dup = compileSearchQuery('storm STORM');
  assert.equal(dup.filters.length, 0);
  const multi = compileSearchQuery('a lighthouse storm');
  assert.equal(multi.primary.source, 'a');
  assert.equal(multi.primary.flags.includes('g'), true);
  assert.deepEqual(multi.filters.map((r) => r.source), ['lighthouse', 'storm', 'a']);
  assert.ok(multi.filters.every((r) => !r.global), 'filters must be non-global');
});

test('multi-word AND matches all words in any order within a block and enumerates first unit', async () => {
  const records = [
    textEvent(1, 'user', 'apenas lupa aqui'),
    textEvent(2, 'user', 'na sessão inteira a lupa acha outra lupa'),
    textEvent(3, 'assistant', 'apenas sessão aqui'),
    textEvent(4, 'user', 'LUPA e SESSÃO em caixa alta'),
  ];
  const { items, nextResume } = await scan(records, {
    pattern: compileSearchQuery('lupa sessão'),
    resume: null,
    limit: 10,
  });
  assert.equal(nextResume, null);
  assert.deepEqual(
    items.map((i) => ({ seq: i.seq, offset: i.offset, length: i.length, ordinal: i.ordinal })),
    [
      { seq: 2, offset: 20, length: 4, ordinal: 0 },
      { seq: 2, offset: 36, length: 4, ordinal: 1 },
      { seq: 4, offset: 0, length: 4, ordinal: 0 },
    ],
  );
  assert.ok(items[0].snippet.includes('lupa'));
});

test('multi-word AND is block-scoped: words split across separate blocks do not match', async () => {
  const records = [{
    seq: 10,
    type: 'assistant/message',
    surface: 'current',
    sourceKind: 'model',
    content: [
      { type: 'text', text: 'first block has lupa' },
      { type: 'text', text: 'second block has sessão' },
    ],
  }];
  const { items } = await scan(records, {
    pattern: compileSearchQuery('lupa sessão'),
    resume: null,
    limit: 10,
  });
  assert.equal(items.length, 0);
});

test('quoted phrase enforces exact order with flexible whitespace; mixed query combines phrase AND word', async () => {
  const records = [
    textEvent(1, 'user', 'sessão com lupa fora de ordem'),
    textEvent(2, 'user', 'lupa   sessão na ordem certa'),
    textEvent(3, 'user', 'lupa\nsessão com extra'),
  ];
  const exact = await scan(records, {
    pattern: compileSearchQuery('"lupa sessão"'),
    resume: null,
    limit: 10,
  });
  assert.deepEqual(exact.items.map((i) => i.seq), [2, 3]);

  const mixed = await scan(records, {
    pattern: compileSearchQuery('"lupa sessão" extra'),
    resume: null,
    limit: 10,
  });
  assert.deepEqual(mixed.items.map((i) => i.seq), [3]);
});

test('multi-word AND paging resumes cleanly across pages with stable ordinals', async () => {
  const records = [
    textEvent(1, 'user', 'alpha beta alpha beta alpha'),
    textEvent(2, 'user', 'only alpha here'),
    textEvent(3, 'user', 'beta then alpha'),
  ];
  const query = compileSearchQuery('alpha beta');
  const p1 = await scan(records, { pattern: query, resume: null, limit: 2 });
  assert.deepEqual(p1.items.map((i) => [i.seq, i.ordinal]), [[1, 0], [1, 1]]);
  assert.ok(p1.nextResume);
  const p2 = await scan(records, { pattern: query, resume: p1.nextResume, limit: 10 });
  assert.deepEqual(p2.items.map((i) => [i.seq, i.ordinal]), [[1, 2], [3, 0]]);
  assert.equal(p2.nextResume, null);
});

test('multi-word AND short-circuits on longest filter without invoking primary.exec on non-matching blocks', async () => {
  const query = compileSearchQuery('a extraordinarilylongtoken');
  let primaryExecs = 0;
  const realExec = query.primary.exec.bind(query.primary);
  query.primary.exec = (text) => { primaryExecs += 1; return realExec(text); };
  const records = Array.from({ length: 50 }, (_, i) => textEvent(i + 1, 'user', 'a lot of a characters without the long word'));
  const { items } = await scan(records, { pattern: query, resume: null, limit: 10 });
  assert.equal(items.length, 0);
  assert.equal(primaryExecs, 0, 'primary.exec must never run when a filter fails');
});
