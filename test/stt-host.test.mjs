// Spig STT host half: keys stay in the credential store, only keyed providers
// are selectable, and one ticket authorizes one browser WebSocket.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SttSettingsStore } from '../src/components/stt/store.js';
import { STT_PROVIDERS, issueSttCredential } from '../src/components/stt/providers.js';
import { STT_RPC_ENDPOINTS, dispatchSttRpc, registerSttRpc } from '../src/components/stt/rpc.js';

function fakeCredentials(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    describe: async (ref) => ({ configured: values.has(ref), writable: true, ...(values.has(ref) ? { masked: '••••' } : {}) }),
    resolve: async (ref) => values.has(ref) ? { value: values.get(ref), source: 'store' } : undefined,
    set: async (ref, value) => { values.set(ref, value); },
    unset: async (ref) => { values.delete(ref); },
  };
}
function setup(t, keys = {}, fetch = async () => assert.fail('unexpected request')) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-stt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'stt.json');
  const credentials = fakeCredentials(keys);
  return { filePath, credentials, deps: { store: new SttSettingsStore({ filePath }), credentials: () => credentials, fetch } };
}
const json = (body, status = 200) => async () => Response.json(body, { status });

test('only providers with a saved key are selectable, and keys never leave the store', async (t) => {
  const { deps, credentials, filePath } = setup(t);
  // The local server needs no key, so it is available from the start.
  assert.equal((await dispatchSttRpc(deps, 'get')).value.active, 'nemotron');
  assert.equal((await dispatchSttRpc(deps, 'update', { nemotronAddress: '' })).value.active, null);
  assert.equal((await dispatchSttRpc(deps, 'update', { provider: 'xai' })).error.code, 'stt/no-key');
  assert.equal((await dispatchSttRpc(deps, 'ticket', {})).error.code, 'stt/no-provider');

  const saved = await dispatchSttRpc(deps, 'setKey', { provider: 'xai', key: '  fake-xai-key \n' });
  assert.equal(credentials.values.get('SPIG_STT_XAI_API_KEY'), 'fake-xai-key');
  assert.equal(saved.value.active, 'xai');
  assert.ok(!JSON.stringify(saved).includes('fake-xai-key'));

  await dispatchSttRpc(deps, 'setKey', { provider: 'muse', key: 'fake-muse-key' });
  const chosen = await dispatchSttRpc(deps, 'update', { provider: 'muse', language: 'multi' });
  assert.deepEqual([chosen.value.active, chosen.value.language], ['muse', 'multi']);
  assert.ok(!readFileSync(filePath, 'utf8').includes('fake'));
  assert.deepEqual(new SttSettingsStore({ filePath }).snapshot(), { provider: 'muse', language: 'multi', nemotronAddress: '' });

  // Removing the selected key falls back to a provider that still has one.
  assert.equal((await dispatchSttRpc(deps, 'setKey', { provider: 'muse', key: '' })).value.active, 'xai');
});

test('rejects keys that cannot travel in a header or subprotocol', async (t) => {
  const { deps, credentials } = setup(t);
  for (const key of ['two words', 'line\nbreak', 'acentuação']) {
    assert.equal((await dispatchSttRpc(deps, 'setKey', { provider: 'deepgram', key })).error.code, 'stt/bad-key');
  }
  assert.equal(credentials.values.size, 0);
});

test('every provider authorizes a browser connection as documented', async () => {
  const cases = {
    deepgram: [{ access_token: 'tok' }, 'https://api.deepgram.com/v1/auth/grant', 'authorization', 'Token KEY'],
    assemblyai: [{ token: 'tok' }, 'https://streaming.assemblyai.com/v3/token?expires_in_seconds=60', 'authorization', 'KEY'],
    elevenlabs: [{ token: 'tok' }, 'https://api.elevenlabs.io/v1/single-use-token/realtime_scribe', 'xi-api-key', 'KEY'],
    xai: [{ value: 'tok' }, 'https://api.x.ai/v1/realtime/client_secrets', 'authorization', 'Bearer KEY'],
    alibaba: [{ token: 'tok' }, 'https://dashscope-intl.aliyuncs.com/api/v1/tokens?expire_in_seconds=60', 'authorization', 'Bearer KEY'],
  };
  for (const { id, secret } of STT_PROVIDERS) {
    if (secret === null) continue;
    const seen = [];
    const credential = await issueSttCredential(id, 'KEY', { fetch: async (...call) => { seen.push(call); return Response.json(cases[id][0]); } });
    if (!cases[id]) {
      assert.deepEqual([credential, seen.length], [{ scheme: 'key', value: 'KEY' }, 0], id);
      continue;
    }
    assert.deepEqual(credential, { scheme: 'temporary', value: 'tok' }, id);
    assert.equal(seen[0][0], cases[id][1]);
    assert.equal(seen[0][1].headers[cases[id][2]], cases[id][3]);
  }
});

test('ticket failures are classified without quoting the provider body', async (t) => {
  const keys = { SPIG_STT_DEEPGRAM_API_KEY: 'fake-dg' };
  const ticket = async (fetch) => dispatchSttRpc(setup(t, keys, fetch).deps, 'ticket', {});
  // A key without the Member role cannot mint tokens but still transcribes.
  assert.deepEqual((await ticket(json({}, 403))).value.credential, { scheme: 'key', value: 'fake-dg' });
  const rejected = await ticket(json({ err_msg: 'bad key fake-dg' }, 401));
  assert.equal(rejected.error.code, 'stt/key-rejected');
  assert.ok(!JSON.stringify(rejected).includes('fake-dg'));
  assert.equal((await ticket(json({}, 500))).error.code, 'stt/provider-error');
  assert.equal((await ticket(json({}))).error.code, 'stt/provider-error');
  assert.equal((await ticket(async () => { throw new Error('getaddrinfo fake-dg'); })).error.code, 'stt/unreachable');
});

test('an unreadable settings file is kept and becomes read-only', async (t) => {
  const { filePath } = setup(t);
  writeFileSync(filePath, '{"version":99}');
  const store = new SttSettingsStore({ filePath });
  assert.deepEqual(store.snapshot(), { provider: null, language: 'pt', nemotronAddress: 'http://servidor:8100' });
  await assert.rejects(store.update({ language: 'en' }), /read-only/);
  assert.equal(readFileSync(filePath, 'utf8'), '{"version":99}');
});

test('routes answer only the owner browser', async (t) => {
  const { deps } = setup(t, { SPIG_STT_MUSE_API_KEY: 'fake-muse' });
  const routes = new Map();
  const browserPeer = { principal: { kind: 'owner' } };
  let peer = browserPeer;
  const connection = { browserPeer, admit: () => ({ peer }), fetch: { register: (route) => { routes.set(route.path, route); return () => {}; } } };
  const ctx = { inject: (_names, run) => run({ get: () => connection, effect: (start) => start() }) };
  registerSttRpc(ctx, deps);
  assert.deepEqual([...routes.keys()].slice(1), STT_RPC_ENDPOINTS.map((name) => `/api/spig-stt.${name}`));
  const post = () => routes.get('/api/spig-stt.ticket').fetch(new Request('http://x/api/spig-stt.ticket', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: '1', method: 'spig-stt.ticket', payload: {} }),
  }));
  const accepted = await post();
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  assert.equal((await accepted.json()).result.value.provider, 'muse');
  for (const other of [undefined, { principal: { kind: 'owner' } }, { principal: { kind: 'guest' } }]) {
    peer = other;
    assert.equal((await post()).status, 403);
    assert.equal((await routes.get('/api/spig-stt.transcribe').fetch(new Request('http://x/', { method: 'POST', body: 'x' }))).status, 403);
  }
});

test('Nemotron: one WAV window goes out as documented and only text comes back', async (t) => {
  const seen = [];
  let answer = async () => Response.json({ text: 'Bom dia.' });
  const { deps } = setup(t, {}, async (url, init) => { seen.push([url, init]); return answer(); });
  let route;
  const browserPeer = { principal: { kind: 'owner' } };
  const connection = { browserPeer, admit: () => ({ peer: browserPeer }), fetch: { register: (item) => { if (item.path.endsWith('transcribe')) route = item; return () => {}; } } };
  registerSttRpc({ inject: (_names, run) => run({ get: () => connection, effect: (start) => start() }) }, deps);
  const post = (body = new Uint8Array(100), type = 'audio/wav') => route.fetch(new Request('http://x/', { method: 'POST', headers: { 'content-type': type }, body }));

  assert.deepEqual(await (await post()).json(), { ok: true, value: { text: 'Bom dia.' } });
  const [url, { body }] = seen[0];
  assert.equal(url, 'http://servidor:8100/v1/audio/transcriptions');
  assert.deepEqual([...body.keys()], ['language', 'file']);
  assert.equal(body.get('language'), 'pt');
  assert.equal(body.get('file').size, 100);
  await dispatchSttRpc(deps, 'update', { language: 'multi', nemotronAddress: 'https://outro:9000/base/' });
  await post();
  assert.equal(seen[1][0], 'https://outro:9000/base/v1/audio/transcriptions');
  assert.deepEqual([...seen[1][1].body.keys()], ['file']);
  assert.deepEqual((await dispatchSttRpc(deps, 'ticket', {})).value, { provider: 'nemotron', language: 'multi', credential: null });

  assert.equal((await post('x', 'text/plain')).status, 415);
  assert.equal((await post(new Uint8Array(2 * 1024 * 1024 + 1))).status, 413);
  answer = async () => new Response('', { status: 500 });
  assert.equal((await (await post()).json()).error.code, 'stt/provider-error');
  answer = async () => { throw new Error('ENOTFOUND'); };
  assert.equal((await (await post()).json()).error.code, 'stt/unreachable');
  for (const nemotronAddress of ['ftp://x', 'http://user:pw@x', 'http://x/?a=1', 'http://']) {
    assert.equal((await dispatchSttRpc(deps, 'update', { nemotronAddress })).error.code, 'stt/bad-address', nemotronAddress);
  }
});
