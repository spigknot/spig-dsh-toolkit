import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createParseMemo, createSharedReader } from '../components/subscriptions/lib/shared-read.js';

test('a burst of readers costs two reads, and nobody joins a read that already started', async () => {
  let value = 'old';
  const gates = [];
  const read = createSharedReader(() => {
    const seen = value;
    return new Promise((resolve) => { gates.push(() => resolve(seen)); });
  });
  const first = read('a');
  value = 'new';
  const burst = Array.from({ length: 500 }, () => read('a'));
  assert.equal(gates.length, 1);
  gates[0]();
  assert.equal(await first, 'old');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gates.length, 2, '500 callers share one follow-up read');
  gates[1]();
  assert.deepEqual([...new Set(await Promise.all(burst))], ['new'], 'a write finished before the call is always visible');
});

test('keys are independent, failures reach every waiter and are not remembered', async () => {
  let calls = 0;
  const read = createSharedReader(async (key) => {
    calls += 1;
    if (key === 'bad' && calls < 3) throw new Error(`fail ${calls}`);
    return `${key}:${calls}`;
  });
  const results = await Promise.allSettled([read('bad'), read('bad'), read('bad')]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected', 'rejected']);
  assert.equal(await read('bad'), 'bad:3', 'the next call reads again');
  assert.equal(await read('other'), 'other:4');
});

test('sequential reads always hit storage and see each write', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spig-shared-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.json');
  let parses = 0;
  const parse = createParseMemo((text) => { parses += 1; return JSON.parse(text); });
  const read = createSharedReader(async (path) => parse(await readFile(path, 'utf8'), path));
  for (let i = 0; i < 20; i++) {
    await writeFile(file, JSON.stringify({ i }));
    assert.equal((await read(file)).i, i);
    assert.equal((await read(file)).i, i);
  }
  assert.equal(parses, 20, 'unchanged text is parsed once, changed text always');
});

const bundle = readFileSync(new URL('../components/subscriptions/lib/index.js', import.meta.url), 'utf8');
const bodyOf = (name) => {
  const at = bundle.indexOf(`async function ${name}(`);
  assert.ok(at > 0, name);
  return bundle.slice(at, bundle.indexOf('\n}', at));
};

test('account lookups share reads and hand out copies; every write still loads the file itself', () => {
  for (const name of ['resolveAccountKey', 'listAccounts', 'getAccountSession']) {
    assert.match(bodyOf(name), /await readStore\(path\)/, name);
  }
  for (const name of ['listAccounts', 'getAccountSession']) assert.match(bodyOf(name), /structuredClone\(/, name);
  for (const name of ['saveAccountSession', 'compareAndSwapAccount', 'deleteAccountSession', 'setDefaultAccount']) {
    assert.match(bodyOf(name), /await loadStore\(path\)/, name);
    assert.doesNotMatch(bodyOf(name), /readStore/, name);
  }
});
