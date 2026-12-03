import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';

const source = new URL('../src/client/session-search-client.js', import.meta.url);
function run({ global, find }) {
  assert.ok(existsSync(source), 'dedicated client lifecycle is missing');
  const load = new Function('createSearchGlobal', 'createSearchFind', 'createSearchDriver', readFileSync(source, 'utf8') + '\nreturn createSessionSearchClient;');
  const client = load(global, find, () => ({ scanGlobal() {}, scanSession() {} }))(() => ({}));
  const owned = [];
  const ctx = { get: key => key === 'locale' ? {getSnapshot: () => ({ active: 'pt-BR' })} : {}, effect(cb) { const off = cb(); if (typeof off === 'function') owned.push(off); } };
  client.apply(ctx);
  return () => owned.reverse().forEach(fn => fn());
}
test('a refused sidebar integration does not leak the internal search or interrupt other components', () => {
  let disposed = 0;
  const off = run({ find() { return { open() {}, dispose() { disposed++; } }; }, global() { throw new Error('incompatible sidebar'); } });
  assert.equal(disposed, 1); off(); assert.equal(disposed, 1);
});
