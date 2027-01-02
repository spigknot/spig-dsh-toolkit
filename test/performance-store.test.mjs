import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_PERFORMANCE_UI,
  PerformanceStore,
  RECOMMENDED_PERFORMANCE_UI,
  validateUiPatch,
} from '../src/components/performance/store.js';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-perf-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('starts with all browser fixes off and master switch enabled when file is absent', (t) => {
  const dir = makeTempDir(t);
  const store = new PerformanceStore({ filePath: join(dir, 'performance-settings.json'), onWarn() {} });
  assert.deepEqual(store.snapshot(), {
    ui: { ...DEFAULT_PERFORMANCE_UI },
    readOnly: false,
    problem: null,
  });
  assert.equal(store.snapshot().ui.masterEnabled, true);
  assert.equal(store.snapshot().ui.chatContentVisibility, false);
  assert.equal(store.snapshot().ui.sidebarContentVisibility, false);
  assert.equal(store.snapshot().ui.containToolBlocks, false);
});

test('persists atomic updates, presets, and reloads BOM-prefixed files', async (t) => {
  const dir = makeTempDir(t);
  const filePath = join(dir, 'performance-settings.json');
  const store = new PerformanceStore({ filePath, onWarn() {} });

  const afterRec = await store.applyRecommendedUi();
  assert.deepEqual(afterRec.ui, { ...RECOMMENDED_PERFORMANCE_UI });

  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.version, 1);
  assert.deepEqual(parsed.ui, { ...RECOMMENDED_PERFORMANCE_UI });

  writeFileSync(filePath, '\ufeff' + JSON.stringify({ version: 1, ui: { ...parsed.ui, unknownFlag: true } }));
  const reloaded = new PerformanceStore({ filePath, onWarn() {} });
  assert.deepEqual(reloaded.snapshot().ui, { ...RECOMMENDED_PERFORMANCE_UI });
  assert.equal(reloaded.snapshot().readOnly, false);

  const afterReset = await reloaded.resetUi();
  assert.deepEqual(afterReset.ui, { ...DEFAULT_PERFORMANCE_UI });
});

test('serializes overlapping updates without dropping concurrent fields', async (t) => {
  const dir = makeTempDir(t);
  const filePath = join(dir, 'performance-settings.json');
  const store = new PerformanceStore({ filePath, onWarn() {} });

  const [r1, r2, r3] = await Promise.all([
    store.updateUi({ chatContentVisibility: true }),
    store.updateUi({ sidebarContentVisibility: true }),
    store.updateUi({ containToolBlocks: true }),
  ]);
  assert.equal(r1.ui.chatContentVisibility, true);
  assert.equal(r2.ui.sidebarContentVisibility, true);
  assert.deepEqual(r3.ui, {
    masterEnabled: true,
    chatContentVisibility: true,
    sidebarContentVisibility: true,
    containToolBlocks: true,
  });

  const reloaded = new PerformanceStore({ filePath, onWarn() {} });
  assert.deepEqual(reloaded.snapshot().ui, r3.ui);
});

test('fails closed (readOnly) without overwriting corrupt or newer-version files', async (t) => {
  const dir = makeTempDir(t);
  const corruptPath = join(dir, 'corrupt.json');
  writeFileSync(corruptPath, '{ not valid json');
  const warnings = [];
  const corruptStore = new PerformanceStore({ filePath: corruptPath, onWarn: (m) => warnings.push(m) });
  assert.equal(corruptStore.snapshot().readOnly, true);
  assert.equal(corruptStore.snapshot().problem, 'corrupt');
  assert.deepEqual(corruptStore.snapshot().ui, { ...DEFAULT_PERFORMANCE_UI });
  await assert.rejects(() => corruptStore.updateUi({ chatContentVisibility: true }), { code: 'performance/read-only' });
  assert.equal(readFileSync(corruptPath, 'utf8'), '{ not valid json');

  const newerPath = join(dir, 'newer.json');
  const newerContent = JSON.stringify({ version: 99, ui: { chatContentVisibility: true } });
  writeFileSync(newerPath, newerContent);
  const newerStore = new PerformanceStore({ filePath: newerPath, onWarn: (m) => warnings.push(m) });
  assert.equal(newerStore.snapshot().readOnly, true);
  assert.equal(newerStore.snapshot().problem, 'newer-version');
  await assert.rejects(() => newerStore.updateUi({ chatContentVisibility: true }), { code: 'performance/read-only' });
  assert.equal(readFileSync(newerPath, 'utf8'), newerContent);
  assert.equal(warnings.length, 2);

  const badVersionPath = join(dir, 'bad-version.json');
  const badVersionContent = JSON.stringify({ version: '2', ui: { chatContentVisibility: true } });
  writeFileSync(badVersionPath, badVersionContent);
  const badVersionStore = new PerformanceStore({ filePath: badVersionPath, onWarn: (m) => warnings.push(m) });
  assert.equal(badVersionStore.snapshot().readOnly, true);
  assert.equal(badVersionStore.snapshot().problem, 'corrupt');
  await assert.rejects(() => badVersionStore.updateUi({ chatContentVisibility: true }), { code: 'performance/read-only' });
  assert.equal(readFileSync(badVersionPath, 'utf8'), badVersionContent);
});

test('validateUiPatch rejects empty, unknown, and non-boolean patches', () => {
  assert.equal(validateUiPatch({ chatContentVisibility: true }), true);
  assert.equal(validateUiPatch({ masterEnabled: false, sidebarContentVisibility: true }), true);
  assert.equal(validateUiPatch({}), false);
  assert.equal(validateUiPatch(null), false);
  assert.equal(validateUiPatch([]), false);
  assert.equal(validateUiPatch({ unknownKey: true }), false);
  assert.equal(validateUiPatch({ chatContentVisibility: 'yes' }), false);
});
