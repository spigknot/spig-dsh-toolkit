import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/client/operations-client.js', import.meta.url), 'utf8');
const today = new Date().toISOString().slice(0, 10);
const row = (provider, extra) => ({ date: today, provider, fast: false, transport: provider === 'antigravity' ? 'acp' : 'http', requests: 2, measured: 2, inputTokens: 1000, outputTokens: 4, ...extra });
const status = extra => ({ paused: false, clearedAt: null, days: [], storageError: false, problem: null, legacyCopy: false, fast: { enabled: false, problem: null, effect: null }, ...extra });

/** Mounts the real page with a tiny hook runtime; `t` returns the key or a language. */
async function page(first, { language } = {}) {
  const states = [], calls = []; let i, effects, locales, tab, reply = first;
  const React = { Fragment: 'fragment', createElement: (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat(9).filter(c => c || c === 0) }),
    useState(init) { const n = i++; if (!(n in states)) states[n] = init; return [states[n], v => { states[n] = v; }]; }, useEffect(fn) { if (effects) effects.push(fn); } };
  const plugin = new Function(`${source}\nreturn createOperationsClient;`)()(() => React);
  const connection = { rpc: { call: async (_base, method, payload) => { calls.push([method, payload]); if (reply instanceof Error) throw reply; return { ok: true, value: reply }; } } };
  plugin.apply({ effect: fn => fn(), get: () => connection, locale: { register: (_ns, all) => { locales = all; }, bind: () => key => (language ? locales[language][key] ?? `MISSING ${key}` : key) } }, { registerSettingsTab(x) { tab = x; } });
  const draw = () => { i = 0; return tab.component(tab.inject()); };
  effects = []; draw(); const mount = effects; effects = undefined; mount[0](); await new Promise(setImmediate);
  const nodes = (n = draw()) => (typeof n === 'object' ? [n, ...n.children.flatMap(c => nodes(c))] : []);
  const text = n => (typeof n === 'object' ? n.children.map(text).join('') : String(n));
  const button = label => nodes().find(n => n.tag === 'button' && text(n) === label);
  return { calls, locales, tab, nodes, text: () => text(draw()), button, set: r => { reply = r; },
    click: async label => { button(label).props.onClick(); await new Promise(setImmediate); },
    rows: () => Object.fromEntries(nodes().filter(n => n.tag === 'tr').map(n => n.children.map(text)).map(([k, ...v]) => [k, v])) };
}

test('the tab loads once and shows each provider apart from the others', async () => {
  const p = await page(status({ days: [row('antigravity', { promptBytes: 500 }), row('antigravity', { fast: true, transport: 'cli', savedBytes: 77, newSavedBytes: 7, newSavedMeasured: 2 }), row('claude', { cacheWriteTokens: 1234, cacheWriteMeasured: 2, cacheLostPause: 3, cacheLostPauseTokens: 7654 }), row('codex')] }));
  assert.deepEqual([p.tab.id, p.calls], ['operations', [['spig-operations.status', {}]]]);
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

test('destructive actions ask first and can be cancelled', async () => {
  const p = await page(status({ legacyCopy: true }));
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
  const damaged = await page(status({ paused: true, problem: 'invalid' }));
  assert.ok(damaged.text().includes('invalid'));
  assert.deepEqual([damaged.button('resume').props.disabled, damaged.button('clear').props.disabled], [true, false]);
  assert.equal((await page(status({ paused: true, problem: 'newer' }))).button('clear').props.disabled, true);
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

test('both languages have every text and promise no savings', async () => {
  const everything = status({ paused: true, storageError: true, legacyCopy: true, days: ['antigravity', 'codex', 'claude', 'muse'].map(p => row(p)) });
  for (const language of ['en', 'pt-BR']) {
    for (const effect of [null, 'full', 'partial', 'results', 'none']) for (const problem of [null, 'invalid', 'newer']) assert.doesNotMatch((await page({ ...everything, fast: { enabled: true, problem, effect } }, { language })).text(), /MISSING/u);
    const p = await page(everything, { language });
    for (const name of ['Antigravity', 'Codex', 'Claude', 'Muse']) { await p.click(name); assert.doesNotMatch(p.text(), /MISSING/u); }
  }
  const { locales } = await page(everything);
  assert.deepEqual(Object.keys(locales.en).sort(), Object.keys(locales['pt-BR']).sort());
  assert.match(locales.en.about, /neither a bill nor a savings estimate/u);
});
