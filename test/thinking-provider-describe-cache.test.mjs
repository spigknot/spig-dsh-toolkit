import assert from 'node:assert/strict';
import test from 'node:test';
import {
  o as readSettingsSection,
  s as readSettingsSectionUser,
} from '../components/thinking-provider/lib/src-Cwr6N05S.js';

function makeSettings(counter, sections) {
  return {
    describe() {
      counter.calls += 1;
      return sections.map((section) => structuredClone(section));
    },
  };
}

test('one synchronous turn shares a single describe result per settings object', () => {
  const counter = { calls: 0 };
  const settings = makeSettings(counter, [
    { ns: 'alpha', value: { version: 1 }, user: { version: 1 } },
    { ns: 'beta', value: { other: true }, user: { other: true } },
  ]);
  assert.deepEqual(readSettingsSection(settings, 'alpha'), { version: 1 });
  assert.deepEqual(readSettingsSectionUser(settings, 'beta'), { other: true });
  assert.deepEqual(readSettingsSectionUser(settings, 'alpha'), { version: 1 });
  assert.equal(counter.calls, 1, 'all section reads in the turn share one describe');
});

test('the shared describe result never survives a microtask await', async () => {
  const counter = { calls: 0 };
  let version = 1;
  const settings = {
    describe() {
      counter.calls += 1;
      return [{ ns: 'alpha', value: { version }, user: { version } }];
    },
  };
  assert.equal(readSettingsSection(settings, 'alpha').version, 1);
  assert.equal(readSettingsSectionUser(settings, 'alpha').version, 1);
  assert.equal(counter.calls, 1, 'reads in the same turn are shared');
  version = 2;
  await Promise.resolve();
  assert.equal(readSettingsSection(settings, 'alpha').version, 2, 'an await forces a fresh describe');
  assert.equal(counter.calls, 2, 'the cached result was cleared at the microtask boundary');
});

test('different settings objects never share a describe result', () => {
  const first = { calls: 0 };
  const second = { calls: 0 };
  const a = makeSettings(first, [{ ns: 'alpha', value: { from: 'a' }, user: { from: 'a' } }]);
  const b = makeSettings(second, [{ ns: 'alpha', value: { from: 'b' }, user: { from: 'b' } }]);
  assert.equal(readSettingsSection(a, 'alpha').from, 'a');
  assert.equal(readSettingsSection(b, 'alpha').from, 'b');
  assert.equal(first.calls, 1);
  assert.equal(second.calls, 1);
});
