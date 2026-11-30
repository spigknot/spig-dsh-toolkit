import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const bundle = JSON.parse(read('package.json')).dsh.bundle;
const patches = [bundle.patch].flat().flatMap(file => parse(read(file), {
  customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
}));

function insertedRows(rows) {
  return rows.flatMap(row => row.insert ?? []);
}

test('activating the toolkit does not replace the web SessionController query provider', () => {
  const globalRows = [...patches, ...insertedRows(patches)];
  assert.ok(globalRows.every(row => row.id !== 'session-query-sqlite'
    && row.name !== '@deepseek-ai/dsh-session-query-sqlite'),
  'bundle enable/disable must not reconfigure or add a global sessionQuery provider');
});

test('toolkit content search keeps its first-search index in a private sessionQuery scope', () => {
  const owner = insertedRows(patches).find(row => row.config?.some?.(child => child.name === 'spig-dsh-toolkit'));
  assert.equal(owner?.name, 'cordis:group');
  assert.equal(owner?.group, true);
  assert.equal(owner?.isolate?.sessionQuery, true);
  const search = owner.config.find(row => row.name === '@deepseek-ai/dsh-session-query-sqlite');
  assert.equal(search?.config?.openAt, 'first-search');
});
