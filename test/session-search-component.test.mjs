import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DEFAULT_COMPONENTS } from '../src/components/index.js';
import { GENERAL_RPC_ENDPOINTS } from '../src/components/general-configs/rpc.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('session search is an opt-in toolkit component independent of Sidebar Bottom', () => {
  const search = DEFAULT_COMPONENTS.find(component => component.id === 'session-search');
  assert.ok(search, 'bundle component status must expose its own switch');
  assert.equal(search.defaultEnabled, false);
  assert.ok(!GENERAL_RPC_ENDPOINTS.includes('ftsSearch'), 'General Configs must not mount the search route');
  assert.doesNotMatch(read('src/client/general-configs-client.js'), /sb\.sessionSearch|toggleSidebarBottom\("sessionSearch"/);
  assert.ok(!read('src/client/general-configs-client.js').includes('mountSessionSearch'), 'General Configs must not own the search client');
  assert.match(read('scripts/build.mjs'), /id: "session-search"/);
});
