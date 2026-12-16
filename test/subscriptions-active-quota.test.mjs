import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const bundle = readFileSync(new URL('../components/subscriptions/lib/client.js', import.meta.url), 'utf8');
const start = bundle.indexOf('function pillAccountOf(');
const end = bundle.indexOf('function collapsedDisplays(', start);
assert.ok(start > 0 && end > start);
const { compactSegment, createCurrentModelReader } = new Function('quotaText', 'callSubscriptionsAuth',
  `${bundle.slice(bundle.indexOf('function quotaUnavailableText('), bundle.indexOf('function validTimestamp('))}\n${bundle.slice(start, end)}\nreturn { compactSegment, createCurrentModelReader };`)(
  (n, mode) => `${mode === 'used' ? n : 100 - n}%`, (rpc, name, payload) => rpc(name, payload));
const accounts = [
  { key: 'secondary:1', windows: [{ kind: 'weekly', usedPercent: 42 }, { kind: 'session', usedPercent: 11 }] },
  { key: 'default', isDefault: true, windows: [{ kind: 'session', usedPercent: 12 }, { kind: 'weekly', usedPercent: 73 }] },
];
const display = { provider: 'codex', name: 'ChatGPT', accounts };
const t = key => key;

test('ChatGPT multiconta exibe as duas cotas da conta padrão, nunca a contagem', () => {
  assert.equal(compactSegment(display, 'gpt', t), 'ChatGPT · 12% / 73%');
});

test('conta fixada prevalece sobre a rotação; conta removida não herda quota incorreta', () => {
  assert.equal(compactSegment(display, '~account:secondary%3A1:gpt', t, 'remaining', 'default'), 'ChatGPT · 89% / 58%');
  assert.equal(compactSegment(display, '~account:gone:gpt', t), 'ChatGPT · quotaUnknown');
});

test('a sessão acompanha a conta que respondeu após o failover', async () => {
  const models = () => ({ directoryFor: () => ({ load: async () => ({ current: { provider: 'codex', model: 'gpt' } }) }) });
  const rpc = async (name, payload) => {
    assert.equal(name, 'servingAccount');
    assert.deepEqual(payload, { provider: 'codex', sessionId: 'a', model: 'gpt' });
    return { account: 'secondary:1' };
  };
  const current = await createCurrentModelReader(models, 'a', rpc)({ providers: { codex: { accounts } } });
  assert.equal(compactSegment(display, current.model, t, 'used', current.servingAccount), 'ChatGPT · 11% / 42%');
});

test('Muse conserva só janelas válidas da mesma conta para exibição, nunca para rotação', async () => {
  const { PoolUsageTracker } = await import('../components/subscriptions/lib/providers/pool-usage.js');
  let active = true;
  const now = Date.now();
  const tracker = new PoolUsageTracker(() => async () => active ? { supported: true, windows: [
    { kind: 'session', usedPercent: 95, resetsAt: now - 1 }, { kind: 'weekly', usedPercent: 100, resetsAt: now + 86400000 },
  ] } : { supported: true, usageIdle: true, windows: [] });
  const first = await tracker.displaySnapshotFor('muse', 'a');
  active = false;
  const idle = await tracker.displaySnapshotFor('muse', 'a', true);
  assert.deepEqual(idle.windows.map(w => w.kind), ['weekly']);
  assert.equal(idle.stale, true);
  assert.equal(idle.fetchedAt, first.fetchedAt);
  assert.deepEqual((await tracker.displaySnapshotFor('muse', 'b')).windows, []);
  assert.equal((await tracker.quotaFor({ provider: 'muse', account: 'a', model: 'm' })).available, true);
  tracker.expireIdle('muse', 'a');
  active = true;
  assert.equal((await tracker.displaySnapshotFor('muse', 'a')).windows.length, 2);
  active = false;
  tracker.invalidate('muse', 'a');
  assert.deepEqual((await tracker.displaySnapshotFor('muse', 'a')).windows, []);
});

test('Muse inativo mostra o plano e explica a ausência de porcentagens', () => {
  const usage = { supported: true, usageIdle: true, plan: 'Muse Pro', windows: [] };
  const label = compactSegment({ provider: 'muse', name: 'Muse', accounts: [{ key: 'a', windows: [], usage }] }, 'm', t);
  assert.equal(label, 'Muse · Muse Pro · museQuotaIdle');
});

test('a rota original de Models só mostra a cota de um vínculo OpenGateway explícito', async () => {
  const models = () => ({ directoryFor: () => ({ load: async () => ({ current: { provider: 'my-og', model: 'deepseek/demo' } }) }) });
  const read = createCurrentModelReader(models, 's1');
  const linked = { key: 'linked', modelsRoute: 'my-og' };
  const status = { providers: { opengateway: { accounts: [linked, { key: 'other', isDefault: true }] } } };
  assert.deepEqual(await read(status), { provider: 'spig-opengateway', model: 'deepseek/demo', servingAccount: 'linked' });
  assert.equal((await read()).provider, 'my-og');
});
