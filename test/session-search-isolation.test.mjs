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

test('bundle exposes only its orchestrator: search has no independently toggleable loader row', () => {
  assert.deepEqual(insertedRows(patches).map(row => row.name), ['spig-dsh-toolkit']);
  assert.equal(insertedRows(patches)[0].config?.length, undefined);
});
