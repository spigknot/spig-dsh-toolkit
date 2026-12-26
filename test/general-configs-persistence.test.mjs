// General Configs persistence: merge inside the queue, publish after persist.
// A refused write must never leak into memory or disk, and overlapping
// updates must merge over the last COMMITTED state, never a stale snapshot.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GeneralConfigsStore } from '../src/components/general-configs/store.js';

const REMINDER = { conversationHeader: { todoReminder: true, todoReminderMessage: '' } };

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'spig-general-configs-test-'));
}

function storedSettings(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8')).settings;
}

// First persist call waits on the gate (and optionally fails); the rest go
// straight to the real writer. Lets two updates overlap deterministically.
function gateFirstPersist(store, { failFirst = false } = {}) {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const orig = store._persistState.bind(store);
  store._persistState = async (state) => {
    calls += 1;
    if (calls === 1) {
      await gate;
      if (failFirst) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    return orig(state);
  };
  return { release, calls: () => calls };
}

test('overlapping updates merge over the last committed state', async () => {
  const dir = makeTempDir();
  const filePath = join(dir, 'general-configs.json');
  try {
    const store = new GeneralConfigsStore({ filePath, onWarn: () => {} });
    assert.deepEqual(store.snapshot(), { sidebarBottom: { settingsGear: true }, ...REMINDER });
    const gate = gateFirstPersist(store);
    const first = store.update({ sidebarBottom: { settingsGear: false } });
    // An empty overlay computed from a stale snapshot must not clobber the
    // in-flight update once the queue commits it.
    const second = store.update({});
    gate.release();
    await Promise.all([first, second]);
    assert.deepEqual(store.snapshot(), { sidebarBottom: { settingsGear: false }, ...REMINDER });
    assert.deepEqual(storedSettings(filePath), { sidebarBottom: { settingsGear: false }, ...REMINDER });
    assert.equal(gate.calls(), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a refused write never leaks into memory or disk', async () => {
  const dir = makeTempDir();
  const filePath = join(dir, 'general-configs.json');
  try {
    const store = new GeneralConfigsStore({ filePath, onWarn: () => {} });
    store._persistState = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
    await assert.rejects(store.update({ sidebarBottom: { settingsGear: false } }), /disk full/);
    assert.deepEqual(store.snapshot(), { sidebarBottom: { settingsGear: true }, ...REMINDER });
    assert.throws(() => readFileSync(filePath, 'utf8'), /ENOENT/);
    // Recovery without restart once the disk is writable again.
    delete store._persistState;
    await store.update({ sidebarBottom: { settingsGear: false } });
    assert.deepEqual(store.snapshot(), { sidebarBottom: { settingsGear: false }, ...REMINDER });
    assert.deepEqual(storedSettings(filePath), { sidebarBottom: { settingsGear: false }, ...REMINDER });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failure does not poison the queue: later updates still commit', async () => {
  const dir = makeTempDir();
  const filePath = join(dir, 'general-configs.json');
  try {
    const store = new GeneralConfigsStore({ filePath, onWarn: () => {} });
    const gate = gateFirstPersist(store, { failFirst: true });
    const first = store.update({ sidebarBottom: { settingsGear: false } });
    const second = store.update({});
    gate.release();
    await assert.rejects(first, /disk full/);
    await second;
    // The rejected change is gone from memory and disk alike.
    assert.deepEqual(store.snapshot(), { sidebarBottom: { settingsGear: true }, ...REMINDER });
    assert.deepEqual(storedSettings(filePath), { sidebarBottom: { settingsGear: true }, ...REMINDER });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('newer configs versions fall back without overwriting the file', async () => {
  const dir = makeTempDir();
  const filePath = join(dir, 'general-configs.json');
  try {
    const original = JSON.stringify({ version: 999, settings: { sidebarBottom: { settingsGear: false } } });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(filePath, original, 'utf8');
    const warnings = [];
    const store = new GeneralConfigsStore({ filePath, onWarn: (msg) => warnings.push(msg) });
    assert.deepEqual(store.snapshot(), { sidebarBottom: { settingsGear: true }, ...REMINDER });
    assert.equal(warnings.length, 1);
    await assert.rejects(store.update({ sidebarBottom: { settingsGear: false } }), /read-only/);
    assert.equal(readFileSync(filePath, 'utf8'), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
