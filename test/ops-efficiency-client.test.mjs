import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/client/operations-client.js', import.meta.url), 'utf8');
const today = new Date().toISOString().slice(0, 10);
const row = (provider, extra) => ({ date: today, provider, fast: false, transport: provider === 'antigravity' ? 'acp' : 'http', requests: 2, measured: 2, inputTokens: 1000, outputTokens: 4, ...extra });
const status = extra => ({ paused: false, clearedAt: null, days: [], storageError: false, problem: null, legacyCopy: false, fast: { enabled: false, problem: null, effect: null }, ...extra });

/** Mounts the real page with a tiny hook runtime; `t` returns the key or a language. */
async function page(first, { language, powershell, tab: open } = {}) {
  const states = [], calls = []; let i, effects, locales, tab, reply = first, ps = powershell;
  const React = { Fragment: 'fragment', createElement: (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat(9).filter(c => c || c === 0) }),
    useState(init) { const n = i++; if (!(n in states)) states[n] = init; return [states[n], v => { states[n] = v; }]; }, useEffect(fn) { if (effects) effects.push(fn); } };
  const plugin = new Function(`${source}\nreturn createOperationsClient;`)()(() => React);
  const connection = { rpc: { call: async (_base, method, payload) => {
    calls.push([method, payload]);
    const value = method === 'spig-operations.powershell' ? ps : reply;
    if (value instanceof Error) throw value;
    return { ok: true, value };
  } } };
  plugin.apply({ effect: fn => fn(), get: () => connection, locale: { register: (_ns, all) => { locales = all; }, bind: () => key => (language ? locales[language][key] ?? `MISSING ${key}` : key) } }, { registerSettingsTab(x) { tab = x; } });
  const draw = () => { i = 0; return tab.component(tab.inject()); };
  effects = []; draw(); const mount = effects; effects = undefined; mount[0](); await new Promise(setImmediate);
  const nodes = (n = draw()) => (typeof n === 'object' ? [n, ...n.children.flatMap(c => nodes(c))] : []);
  const text = n => (typeof n === 'object' ? n.children.map(text).join('') : String(n));
  const show = id => nodes().find(n => n.props.id === `spig-ops-tab-${id}`).props.onClick();
  if (open) show(open);
  const button = label => nodes().find(n => n.tag === 'button' && text(n) === label);
  return { calls, locales, tab, nodes, show, everyText: () => ['performance', 'decisions', 'metrics'].map(id => { show(id); return text(draw()); }).join('\n'), text: () => text(draw()), button, set: r => { reply = r; }, setPS: r => { ps = r; },
    click: async label => { button(label).props.onClick(); await new Promise(setImmediate); },
    rows: () => Object.fromEntries(nodes().filter(n => n.tag === 'tr').map(n => n.children.map(text)).map(([k, ...v]) => [k, v])) };
}

test('the tab loads once and shows each provider apart from the others', async () => {
  const p = await page(status({ days: [row('antigravity', { promptBytes: 500 }), row('antigravity', { fast: true, transport: 'cli', savedBytes: 77, newSavedBytes: 7, newSavedMeasured: 2 }), row('claude', { cacheWriteTokens: 1234, cacheWriteMeasured: 2, cacheLostPause: 3, cacheLostPauseTokens: 7654 }), row('codex')] }), { tab: 'metrics' });
  assert.deepEqual([p.tab.id, p.tab.label, p.calls], ['operations', 'Spig Ops', [['spig-operations.status', {}]]]);
  assert.deepEqual(p.rows().savedBytes, ['0', '77'], 'Fast Mode off and on side by side');
  assert.deepEqual(p.rows().newSavedBytes, ['—', '7'], 'older samples did not measure it');
  assert.equal('cacheWrite' in p.rows() || 'lostPause' in p.rows(), false);
  await p.click('CLI');
  assert.deepEqual(p.rows().requests, ['0', '2']);
  await p.click('Claude');
  assert.match(p.rows().cacheWrite[0], /^1\D?234$/u);
  assert.match(p.rows().lostPause[0], /^7\D?654 \(3×\)$/u);
  assert.equal('promptBytes' in p.rows() || Boolean(p.button('ACP')), false);
  await p.click('Codex');
  assert.deepEqual([p.rows().cacheRead, p.rows().avgInput, 'cacheWrite' in p.rows()], [['—'], ['500'], false], 'an unreported cache is a dash, not zero');
  await p.click('Muse');
  assert.ok(p.text().includes('empty'));
  assert.equal(p.calls.length, 1, 'filters do not ask the Host again');
});

test('Windows shows the actual PowerShell, an independent guard switch and a Store link, never an automatic install', async () => {
  const powershell = { version: '5.1.0', path: 'C:\\Windows\\powershell.exe', compatible: false, enabled: false, available: true, guarding: false, external: true };
  const p = await page(status({ windows: true }), { powershell });
  assert.deepEqual(p.calls, [['spig-operations.status', {}], ['spig-operations.powershell', {}]]);
  assert.ok(p.text().includes('5.1.0') && p.text().includes(powershell.path) && p.text().includes('psExternal'));
  const links = p.nodes().filter(n => n.tag === 'a').map(n => n.props.href);
  assert.ok(links.includes('https://apps.microsoft.com/detail/9MZ1SNWT0N5D'));
  assert.ok(links.includes('ms-windows-store://pdp/?ProductId=9MZ1SNWT0N5D'));
  const toggle = () => p.nodes().find(n => n.props.role === 'switch' && n.props['aria-label'] === 'psGuard');
  assert.equal(toggle().props['aria-checked'], false);
  p.setPS({ ...powershell, enabled: true, guarding: true });
  toggle().props.onClick(); await new Promise(setImmediate);
  assert.deepEqual(p.calls.at(-1), ['spig-operations.powershell', { enabled: true }]);
  assert.ok(toggle().props['aria-checked'] && p.text().includes('psBlocked'));
  p.setPS({ ...powershell, enabled: true, guarding: true, compatible: true, version: '7.6.11', external: false });
  await p.click('psCheck');
  assert.deepEqual(p.calls.at(-1), ['spig-operations.powershell', {}]);
  assert.ok(p.text().includes('7.6.11') && p.text().includes('psProtected') && !p.text().includes('psExternal'));
  assert.ok(p.button('fastOff'), 'its own replies never replace Fast Mode or metrics');
  p.setPS(new Error('offline'));
  await p.click('psCheck');
  assert.ok(p.text().includes('psError') && !p.text().includes('psProtected') && p.button('psCheck'));
  assert.equal((await page(status({ windows: false }))).button('psCheck'), undefined);
});

test('the Windows card distinguishes a failed save from a failed lookup and flags stale readings', async () => {
  const powershell = { version: '7.6.11', compatible: true, enabled: true, available: true, guarding: true, external: true };
  const p = await page(status({ windows: true }), { powershell });
  p.setPS(new Error('lost reply'));
  await p.click('psOn');
  assert.deepEqual(p.calls.at(-1), ['spig-operations.powershell', { enabled: false }]);
  assert.ok(p.text().includes('psSaveError') && p.text().includes('psLast') && p.text().includes('7.6.11'));
  assert.ok(!p.text().includes('psProtected') && p.button('psOn').props.disabled);
  p.setPS({ ...powershell, enabled: false, guarding: false });
  await p.click('psCheck');
  assert.ok(!p.text().includes('psSaveError') && !p.button('psOff').props.disabled);
});

test('unknown is not an old version: offer diagnosis, not reinstall advice, in Portuguese and English', async () => {
  for (const language of ['pt-BR', 'en']) {
    for (const problem of [null, 'invalid', 'newer', 'unavailable']) {
      const powershell = { version: null, compatible: false, enabled: false, available: false, guarding: false, problem, external: true };
      const p = await page(status({ windows: true }), { language, powershell });
      const strings = p.locales[language];
      const toggle = p.nodes().find(n => n.props['aria-label'] === strings.psGuard);
      assert.ok(toggle.props.disabled && toggle.props.style.cursor !== 'pointer');
      assert.ok(p.text().includes(strings.psUnknown) && p.text().includes(strings.psUnavailable));
      assert.ok(!p.text().includes(strings.psInstall) && p.text().includes(strings.psExternal));
      assert.doesNotMatch(p.text(), /MISSING/u);
      if (language === 'pt-BR') assert.match(p.text(), /Não foi possível verificar/u);
    }
  }
});

test('three tabs share the page: each card in one of them, reachable by keyboard and remembered', async () => {
  const all = status({ windows: true, agentTools: { profile: 'off', snapshot: false, problem: null }, reports: { enabled: false, problem: null, provider: null, model: null } });
  const p = await page(all, { powershell: { version: '7.6.0', compatible: true, enabled: true, available: true, guarding: true } });
  const tabs = () => p.nodes().filter(n => n.props.role === 'tab');
  const cards = { performance: ['fastTitle', 'toolsTitle', 'psTitle'], decisions: ['reportsTitle'], metrics: ['title'] };
  const titles = () => p.nodes().filter(n => n.tag === 'h3').map(n => n.children[0]);
  assert.deepEqual([tabs().map(n => n.children[0]), titles()], [['tabPerformance', 'tabDecisions', 'tabMetrics'], cards.performance]);
  let focused; const press = (from, key) => tabs()[from].props.onKeyDown({ key, preventDefault() {}, currentTarget: { parentElement: { children: [0, 1, 2].map(i => ({ focus() { focused = i; } })) } } });
  for (const [from, key, to, id] of [[0, 'ArrowRight', 1, 'decisions'], [1, 'End', 2, 'metrics'], [2, 'ArrowRight', 0, 'performance'], [0, 'ArrowLeft', 2, 'metrics'], [2, 'Home', 0, 'performance'], [0, 'ArrowRight', 1, 'decisions']]) {
    press(from, key);
    assert.deepEqual([focused, tabs().map(n => n.props['aria-selected']), tabs().map(n => n.props.tabIndex), titles()], [to, [0, 1, 2].map(i => i === to), [0, 1, 2].map(i => (i === to ? 0 : -1)), cards[id]]);
    const panel = p.nodes().find(n => n.props.role === 'tabpanel');
    assert.deepEqual([panel.props.id, panel.props['aria-labelledby']], [tabs()[to].props['aria-controls'], tabs()[to].props.id]);
  }
  p.show('metrics'); await p.click('clear'); p.show('performance'); p.show('metrics');
  assert.equal(p.button('confirm'), undefined, 'a pending confirmation does not survive leaving the tab');
  assert.equal(p.calls.length, 2, 'switching tabs does not ask the Host again');
});

test('destructive actions ask first and can be cancelled', async () => {
  const p = await page(status({ legacyCopy: true }), { tab: 'metrics' });
  for (const [open, confirm, action] of [['clear', 'confirm', 'clear'], ['forget', 'forgetConfirm', 'forget-legacy']]) {
    await p.click(open); assert.equal(p.calls.at(-1)[0], 'spig-operations.status');
    await p.click('cancel'); assert.equal(p.button(confirm), undefined);
    await p.click(open); await p.click(confirm);
    assert.deepEqual(p.calls.pop(), ['spig-operations.metrics', { action }]);
  }
  p.set(status({ paused: true }));
  await p.click('pause');
  assert.deepEqual(p.calls.at(-1), ['spig-operations.metrics', { action: 'pause' }]);
  assert.ok(p.button('resume') && p.text().includes('paused'));
  assert.equal(p.button('forget'), undefined);
});

test('problems are explained and block what cannot work', async () => {
  const damaged = await page(status({ paused: true, problem: 'invalid' }), { tab: 'metrics' });
  assert.ok(damaged.text().includes('invalid'));
  assert.deepEqual([damaged.button('resume').props.disabled, damaged.button('clear').props.disabled], [true, false]);
  assert.equal((await page(status({ paused: true, problem: 'newer' }), { tab: 'metrics' })).button('clear').props.disabled, true);
  const offline = await page(new Error('x'));
  assert.ok(offline.text().includes('error'));
});

test('the Fast Mode switch saves, says what it can do here and what it needs', async () => {
  const fast = extra => status({ fast: { enabled: true, problem: null, effect: null, ...extra } });
  const p = await page(status());
  const toggle = () => p.nodes().find(n => n.props.role === 'switch');
  assert.equal(toggle().props['aria-checked'], false);
  assert.ok(p.text().includes('fastNeeds') && !p.text().includes('fastPending'));
  p.set(fast());
  toggle().props.onClick(); await new Promise(setImmediate);
  assert.deepEqual(p.calls.at(-1), ['spig-operations.fast', { enabled: true }]);
  assert.equal(toggle().props['aria-checked'], true);
  assert.ok(p.text().includes('fastPending'));
  for (const [effect, text] of [['full', 'fastFull'], ['partial', 'fastPartial'], ['results', 'fastResults'], ['none', 'fastNone']]) assert.ok((await page(fast({ effect }))).text().includes(text));
  const newer = await page(fast({ enabled: false, problem: 'newer' }));
  assert.ok(newer.text().includes('fastNewer') && newer.nodes().find(n => n.props.role === 'switch').props.disabled);
  const damaged = await page(fast({ enabled: false, problem: 'invalid' }));
  assert.ok(damaged.text().includes('fastInvalid') && !damaged.nodes().find(n => n.props.role === 'switch').props.disabled);
});

test('each decision check says what it sends, has its own switch and nothing breaks without a provider', async () => {
  const older = (await page(status(), { tab: 'decisions' })).text();
  assert.ok(!older.includes('reportsTitle') && older.includes('decisionsRestart'), 'an older Host has no such card');
  const off = { enabled: false, problem: null, provider: 'typesafe', model: 'jev-1.16.0' };
  const toggle = (q, id) => q.nodes().find(n => n.props.role === 'switch' && n.props['aria-label'] === `${id}Title`);
  for (const [id, other] of [['reports', 'answers'], ['answers', 'reports']]) {
    const both = extra => status({ reports: off, answers: off, [id]: { ...off, ...extra } });
    const p = await page(both(), { tab: 'decisions' });
    assert.equal(toggle(p, id).props['aria-checked'], false);
    assert.ok(p.text().includes(`${id}Privacy`) && p.text().includes('decisionsUses TypeSafe Jev · jev-1.16.0. decisionsSetup'));
    assert.ok(!p.text().includes('Checked'), 'nothing to count while off');
    p.set(both({ enabled: true, checked: 5, flagged: 2, unanswered: 1 }));
    toggle(p, id).props.onClick(); await new Promise(setImmediate);
    assert.deepEqual(p.calls.at(-1), [`spig-operations.${id}`, { enabled: true }]);
    assert.deepEqual([toggle(p, id).props['aria-checked'], toggle(p, other).props['aria-checked']], [true, false]);
    assert.ok(p.text().includes(`${id}Checked 5 · checkFlagged 2 · checkUnanswered 1`));
    for (const [problem, text, disabled] of [['invalid', 'checkInvalid', false], ['newer', 'checkNewer', true], ['unavailable', 'checkNewer', true]]) {
      const q = await page(both({ problem }), { tab: 'decisions' });
      assert.deepEqual([q.text().includes(text), toggle(q, id).props.disabled, toggle(q, other).props.disabled], [true, disabled, false]);
    }
  }
  const screens = await page(status({ screens: { ...off, enabled: true, checked: 4, unanswered: 1 } }), { tab: 'decisions' });
  assert.ok(screens.text().includes('screensPrivacy') && screens.text().includes('screensChecked 4 · checkUnanswered 1'));
  const alone = await page(status({ reports: { ...off, provider: null, model: null } }), { tab: 'decisions' });
  assert.ok(alone.text().includes('decisionsNone') && !alone.text().includes('decisionsUses'));
});

test('both languages have every text and promise no savings', async () => {
  const everything = status({ paused: true, storageError: true, legacyCopy: true, days: ['antigravity', 'codex', 'claude', 'muse'].map(p => row(p)) });
  for (const language of ['en', 'pt-BR']) {
    for (const effect of [null, 'full', 'partial', 'results', 'none']) for (const problem of [null, 'invalid', 'newer']) assert.doesNotMatch((await page({ ...everything, fast: { enabled: true, problem, effect } }, { language })).everyText(), /MISSING/u);
    for (const problem of [null, 'invalid', 'newer']) for (const provider of [null, 'liquid']) assert.doesNotMatch((await page({ ...everything, ...Object.fromEntries(['reports', 'answers', 'screens'].map(id => [id, { enabled: true, checked: 1, flagged: 1, unanswered: 1, problem, provider, model: provider && 'd1' }])) }, { language })).everyText(), /MISSING/u);
    const p = await page(everything, { language, tab: 'metrics' });
    for (const name of ['Antigravity', 'Codex', 'Claude', 'Muse']) { await p.click(name); assert.doesNotMatch(p.text(), /MISSING/u); }
  }
  const { locales } = await page(everything);
  assert.deepEqual(Object.keys(locales.en).sort(), Object.keys(locales['pt-BR']).sort());
  assert.match(locales.en.about, /neither a bill nor a savings estimate/u);
});

test('Android host hides Windows and Antigravity Fast Mode, adapts tool controls, and selects an HTTP metrics provider', async () => {
  const androidStatus = status({
    windows: false,
    days: [row('codex', { inputTokens: 2500 })],
    agentTools: { profile: 'readonly', snapshot: false, problem: null, available: true, activeTools: ['quick_outline', 'read_slices', 'batch_search'] },
    capabilities: { platform: 'android', windows: false, android: true, antigravity: false, shell: false, git: false, snapshot: false },
  });
  const p = await page(androidStatus);
  const txt = p.text();
  assert.ok(txt.includes('androidHint'), 'shows Android capability notice');
  assert.ok(!txt.includes('fastTitle'), 'hides Antigravity Fast Mode when unsupported and off');
  assert.ok(!txt.includes('psTitle'), 'hides Windows PowerShell card');
  assert.ok(txt.includes('toolsNoShell') && txt.includes('toolsNoGit') && txt.includes('toolsSnapshotUnavailable'));
  assert.equal(p.button('toolsFull').props.disabled, true, 'Full profile disabled without host shell');
  assert.equal(p.button('toolsReadonly').props.disabled, false, 'Read-only tools stay active on Android');
  const snapSwitch = p.nodes().find(n => n.props.role === 'switch' && n.props['aria-label'] === 'toolsSnapshot');
  assert.equal(snapSwitch.props.disabled, true, 'snapshot switch disabled when no project workspace is detected');
  p.show('metrics');
  // Default metrics provider switched automatically from antigravity to codex (first provider with data).
  assert.equal(p.button('Codex').props['aria-pressed'], true);
  assert.match(p.rows().inputTokens[0], /^2\D?500$/u);

  // Android with Termux (shell + git + snapshot available) unlocks Full and snapshot while still hiding Windows/Fast Mode.
  const termux = await page(status({
    windows: false,
    agentTools: { profile: 'readonly', snapshot: false, problem: null, available: true, activeTools: ['quick_outline', 'read_slices', 'batch_search'] },
    capabilities: { platform: 'android', windows: false, android: true, antigravity: false, shell: true, git: true, snapshot: true },
  }));
  assert.equal(termux.button('toolsFull').props.disabled, false);
  assert.ok(!termux.text().includes('toolsNoShell') && !termux.text().includes('toolsNoGit') && !termux.text().includes('toolsSnapshotUnavailable'));
  termux.show('metrics');
  assert.equal(termux.button('Claude').props['aria-pressed'], true, 'falls back to Claude when no non-antigravity days exist');

  // If Fast Mode was synced as enabled from desktop, the card still renders so the user can turn it off.
  const syncedFast = await page({ ...androidStatus, fast: { enabled: true, problem: null, effect: null } });
  assert.ok(syncedFast.text().includes('fastTitle'));
});

test('only SPIG Ops notices are coloured, until the component is turned off', () => {
  const node = (text) => ({ textContent: text, marks: new Set(), setAttribute(n) { this.marks.add(n); }, removeAttribute(n) { this.marks.delete(n); } });
  const row = (source, title) => { const summary = title === null ? null : node(title); const label = node(source); label.parentElement = { querySelector: () => summary }; return { label, summary }; };
  const listeners = new Set(), cleanups = [], styles = [];
  const rows = [row('spig-ops', 'Subagent report: 1 claim without evidence'), row('spig-ops', 'Context window at 80%'), row('tool-jobs', 'Subagent report: x'), row('spig-ops', null)];
  const doc = { head: { appendChild: (s) => styles.push(s) }, createElement: () => ({ remove() { styles.length = 0; } }),
    addEventListener: (_n, f) => listeners.add(f), removeEventListener: (_n, f) => listeners.delete(f), querySelectorAll: () => rows.flatMap((r) => (r.summary?.marks.size ? [r.summary] : [])) };
  const plugin = new Function('document', `${source}\nreturn createOperationsClient;`)(doc)(() => ({ createElement() {} }));
  plugin.apply({ effect: (fn) => cleanups.push(fn()), get: () => ({}), locale: { register: () => () => {}, bind: () => (k) => k } }, null);
  const [enter] = listeners;
  for (const { label } of rows) { enter({ animationName: 'other', target: label }); }
  assert.equal(rows.filter((r) => r.summary?.marks.size).length, 0);
  const animationName = /@keyframes ([\w-]+)/.exec(styles[0].textContent)[1];
  for (const { label } of rows) enter({ animationName, target: label });
  assert.deepEqual(rows.map((r) => Boolean(r.summary?.marks.size)), [true, true, false, false]);
  assert.match(styles[0].textContent, /--dsw-alias-state-warn-primary/);
  for (const stop of cleanups) stop?.();
  assert.deepEqual([listeners.size, styles.length, rows.some((r) => r.summary?.marks.size)], [0, 0, false]);
});
