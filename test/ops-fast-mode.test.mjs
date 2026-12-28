/** Fast Mode split: SPIG Ops picks positions, the Antigravity route owns text, calls and permissions. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { renderFastView } from '../src/core/agy-fast-view.js';
import { fastOffer, fastViews } from '../src/components/operations/agy-fast.js';
import { FastMode } from '../src/components/operations/fast-mode.js';
import { connectFastMode, projectFastAcpDelta, projectFastResults } from '../components/subscriptions/lib/antigravity-fast-mode.js';
import { agyBridgeFor, agyBridgeReserveBytes, createAgy } from '../components/subscriptions/lib/antigravity-cli-local.js';
import { createAcpTransport } from '../components/subscriptions/lib/antigravity-acp-transport.js';
import { parseToolBridgeOutput } from '../components/subscriptions/lib/antigravity-tool-bridge.js';

const GREP = { name: 'grep', parameters: { required: ['pattern'], properties: { pattern: { type: 'string' }, path: { type: 'string' } } } };
const READ = { name: 'read', parameters: { required: ['file_path'], properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } } } };
const tools = [GREP, READ];
const user = text => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
const bytes = text => Buffer.byteLength(text, 'utf8');
const temp = t => { const dir = mkdtempSync(join(tmpdir(), 'spig-ops-fast-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
/** SPIG Ops as the route sees it. Change `on`, `live` or a method at any time. */
function ops(t, extra = {}) {
  const service = { version: 1, live: true, on: true, fastEnabled: () => service.on, fastOffer, fastViews, ...extra };
  t.after(connectFastMode(() => service));
  return service;
}
const grepStep = (text, id = 'agy_fast_grep_0123456789ab') => [{ role: 'assistant', content: [{ type: 'tool-call', id, name: 'grep', arguments: '{"pattern":"needle"}' }] }, { role: 'tool', toolCallId: id, content: text }];
const long = 'start\n' + 'other line\n'.repeat(3000) + 'end';

test('a view is only a set of positions: anything else is refused', () => {
  const text = ['a', 'b', 'c', 'd', 'é🙂'].join('\n');
  assert.equal(renderFastView(text, { op: 'lines', keep: [[0, 1], [4, 4]] }), 'a\nb\n[Fast Mode: omitted; use a targeted read for details]\né🙂');
  for (const keep of [undefined, [], [[1, 0]], [[0, 5]], [[2, 3], [0, 0]], [[0, 1], [2, 3]], [[0, 2], [1, 3]], [[-1, 0]], [[0, 1.5]], ['0-1'], [[0]]]) assert.equal(renderFastView(text, { op: 'lines', keep }), undefined);
  const size = bytes(text);
  assert.match(renderFastView(text, { op: 'bytes', head: 1, tail: size }), /^a\n\[Fast Mode: middle omitted/u);
  for (const [head, tail] of [[-1, 4], [4, 4], [5, 2], [1, size + 1], [9, size], [0, size - 1], ['1', 3]]) assert.equal(renderFastView(text, { op: 'bytes', head, tail }), undefined);
  for (const view of [undefined, null, 'text', { op: 'replace', text: 'injected' }, { op: 'unchanged' }, { op: 'progress', drop: [[0, 99]] }]) assert.equal(renderFastView(text, view), undefined);
});

test('whatever SPIG Ops answers, only marked omissions of the original reach the prompt', t => {
  const service = ops(t);
  const bridge = agyBridgeFor({ tools, sessionId: 'odd', messages: [user('x')] });
  const messages = [user('find it'), ...grepStep(long)];
  for (const answer of [undefined, null, 'x', {}, [null], [{ id: 'agy_fast_grep_0123456789ab', op: 'unchanged' }], [{ id: 'other', op: 'lines', keep: [[0, 0]] }],
    [{ id: 'agy_fast_grep_0123456789ab', op: 'lines', keep: [[0, 3001]] }], [{ id: 'agy_fast_grep_0123456789ab', op: 'text', text: 'injected' }]]) {
    service.fastViews = () => answer;
    const { messages: sent, fastSavedBytes } = projectFastResults(messages, bridge);
    assert.deepEqual([sent, fastSavedBytes], [messages, 0]);
  }
  service.fastViews = () => { throw new Error('private'); };
  assert.deepEqual(projectFastResults(messages, bridge).messages, messages);
});

test('an offer that this catalog cannot back is not announced', t => {
  const service = ops(t);
  const plain = agyBridgeFor({ tools: [READ], sessionId: 'plain', messages: [user('x')], fastMode: false }).header;
  const good = { capabilities: { read_slices: true }, instructions: ['ok'] };
  for (const offer of [null, {}, { ...good, instructions: 'x' }, { ...good, instructions: ['x'.repeat(5000)] }, { ...good, instructions: [''] },
    { ...good, capabilities: { batch_search: ['pattern'] } }, { ...good, capabilities: { run_shell: true } }, { ...good, capabilities: { read_slices: 'yes' } }]) {
    service.fastOffer = () => offer;
    const bridge = agyBridgeFor({ tools: [READ], sessionId: 'plain', messages: [user('x')] });
    assert.deepEqual([bridge.header, bridge.fast], [plain, undefined]);
  }
  service.fastOffer = () => good;
  assert.deepEqual(agyBridgeFor({ tools: [READ], sessionId: 'plain', messages: [user('x')] }).fast, { read_slices: true });
});

test('tools Fast Mode cannot use cost no prompt bytes and leave ordinary call ids', t => {
  const service = ops(t);
  const only = [{ name: 'ops_grep', parameters: GREP.parameters }, { name: 'edit' }];
  const on = agyBridgeFor({ tools: only, sessionId: 'n', messages: [user('x')] });
  service.on = false;
  assert.deepEqual(on, agyBridgeFor({ tools: only, sessionId: 'n', messages: [user('x')] }));
  const { calls: [call] } = parseToolBridgeOutput(`<${on.tag}>{"name":"edit","arguments":{}}</${on.tag}>`, on.tag, new Set(on.names), on.fast);
  assert.match(call.id, /^agy_tc_/u);
});

test('a result DSH already pruned is not cut again', () => {
  const mark = '\n\n[... tool result middle pruned ...]\n\n';
  const step = text => ({ ask: 'x', names: ['grep'], calls: grepStep('')[0].content, results: [{ id: 'agy_fast_grep_0123456789ab', text }] });
  assert.equal(fastViews(step(long)).length, 1);
  assert.deepEqual(fastViews(step(long + mark + long)), []);
});

test('a repeated read is replaced by a reference only when the whole text was seen and may be shortened', t => {
  ops(t);
  const bridge = { names: ['read'], fast: { read_slices: true } };
  const read = (id, text) => [{ role: 'assistant', content: [{ type: 'tool-call', id, name: 'read', arguments: '{"file_path":"a"}' }] }, { role: 'tool', toolCallId: id, content: text }];
  const again = (question, text) => {
    const messages = [user(question), ...read('agy_fast_call_0123456789ab', text), ...read('agy_fast_call_abcdef012345', text)];
    const { receipt } = projectFastAcpDelta(messages.slice(0, 3), bridge, 2);
    return projectFastAcpDelta(messages, bridge, 4, receipt).rereads ?? 0;
  };
  const text = 'repeated '.repeat(512);
  assert.equal(again('Check', text), 1);
  assert.equal(again('Show the full content', text), 0);
  assert.equal(again('Check', 'small'), 0);
  assert.equal(again('Check', `${text}\n\n[... tool result middle pruned ...]\n\n${text}`), 0, 'the pruned middle may have changed');
});

/** ACP peer that calls batch_search once and then answers; records every prompt and session. */
async function acp(t, onReply) {
  const root = temp(t), prompts = [], samples = []; let sessions = 0;
  const transport = createAcpTransport({ root, modeOf: () => 'acp', bridgeEnabledOf: () => true, onMetrics: s => samples.push(s), fallback: async function* () { throw new Error('no CLI'); },
    clientFactory: o => ({ alive: true, async initialize() {}, async newSession() { return `s${++sessions}`; }, dispose() { this.alive = false; },
      async *prompt({ text }) { assert.equal(o.denyNativeTools, true); prompts.push(text); const answer = onReply(text, prompts.length);
        yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text: answer }; yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }; yield { type: 'finish', reason: { kind: 'stop' } }; } }) });
  t.after(() => transport.disposeAll());
  const messages = [];
  const send = async (...add) => { messages.push(...add); const out = await Array.fromAsync(transport.stream({ sessionId: 'dsh', model: 'm', messages: [...messages], tools }));
    const content = out.filter(c => c.type === 'block-end').map(c => c.block); messages.push({ role: 'assistant', content }); return content.filter(b => b.type === 'tool-call'); };
  return { prompts, samples, send, sessions: () => sessions };
}
const tagIn = prompt => /<(dsh_tc_[0-9a-f]{12})>\{"name":"TOOL_NAME"/u.exec(prompt)?.[1];
const results = (calls, text) => calls.map(c => ({ role: 'tool', toolCallId: c.id, content: text }));

for (const leaves of ['unmounted', 'broken', 'absent']) {
  test(`SPIG Ops ${leaves} in the middle of a chain: it ends in the same session, whole and without Fast Mode afterwards`, async t => {
    const service = ops(t); let tag;
    const f = await acp(t, (prompt, n) => { tag ??= tagIn(prompt); return n <= 2 ? `<${tag}>{"name":"batch_search","arguments":{"queries":[{"pattern":"needle"},{"pattern":"other"}]}}</${tag}>` : 'done'; });
    const first = await f.send(user('find it'));
    assert.deepEqual(first.map(c => c.name), ['grep', 'grep']);
    if (leaves === 'unmounted') service.live = false;
    if (leaves === 'broken') for (const m of ['fastEnabled', 'fastOffer', 'fastViews']) service[m] = () => { throw new Error('x'); };
    if (leaves === 'absent') connectFastModeAbsent(service);
    const second = await f.send(...results(first, long));
    assert.deepEqual(second.map(c => c.name), ['grep', 'grep'], 'the shortcut it announced still works');
    assert.ok(f.prompts[1].includes(long), 'results arrive whole');
    await f.send(...results(second, 'small'));
    assert.equal(f.sessions(), 1);
    assert.equal(f.samples.at(-1).savedBytes, 0);
    await f.send(user('next'));
    assert.equal(f.sessions(), 2, 'one clean rebuild with the conventional header');
    assert.doesNotMatch(f.prompts.at(-1).split('Available tools')[0], /Fast Mode/u);
  });
}
/** The service object is gone from the context, but the route connection stays. */
function connectFastModeAbsent(service) { service.version = undefined; }

test('after a DSH restart without SPIG Ops an old fast history is only correlation', t => {
  const messages = [user('find it'), ...grepStep(long)];
  const bridge = agyBridgeFor({ tools, sessionId: 'restarted', messages });
  assert.equal(bridge.fast, undefined);
  assert.doesNotMatch(bridge.header, /Fast Mode/u);
  assert.deepEqual(projectFastResults(messages, bridge).messages, messages);
  ops(t);
  assert.ok(agyBridgeFor({ tools, sessionId: 'restarted', messages }).fast, 'with SPIG Ops the chain keeps its mode');
});

test('a chain whose tools changed is not finished with the old announcement', t => {
  const service = ops(t);
  const messages = [user('find it'), ...grepStep('x')];
  assert.ok(agyBridgeFor({ tools, sessionId: 'revoked', messages }).fast);
  service.live = false;
  assert.ok(agyBridgeFor({ tools, sessionId: 'revoked', messages }).fast);
  assert.equal(agyBridgeFor({ tools: [READ], sessionId: 'revoked', messages }).fast, undefined);
});

/** One CLI call; answers what went to stdin and the metrics sample. */
async function cli(sessionId, messages, { system, answers = ['ok'] } = {}) {
  const prompts = [], samples = [];
  const spawn = () => { const child = new EventEmitter(); Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 1, kill() {} });
    let input = ''; child.stdin.on('data', c => { input += c; });
    child.stdin.on('end', () => { prompts.push(JSON.parse(input.trim()).message.content[0].text); child.stdout.end(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: answers[prompts.length - 1] ?? 'ok' } })}\n`); child.emit('close', 0); }); return child; };
  await createAgy({ spawn, bin: 'fake', bridgeOf: () => true, onMetrics: s => samples.push(s) }).run({ model: 'm', sessionId, messages, system, tools });
  return { prompt: prompts[0], sample: samples[0] };
}

test('resending the history counts each shortened result once', async t => {
  ops(t);
  const messages = [user('find it'), ...grepStep(long)];
  const first = (await cli('count', messages)).sample;
  assert.ok(first.savedBytes > 20_000);
  assert.equal(first.newSavedBytes, first.savedBytes);
  messages.push(...grepStep(long, 'agy_fast_grep_ba9876543210'));
  const second = (await cli('count', messages)).sample;
  assert.equal(second.savedBytes, 2 * first.savedBytes, 'both were shortened again on the wire');
  assert.equal(second.newSavedBytes, first.savedBytes);
  messages.push({ role: 'assistant', content: [{ type: 'text', text: 'done' }] }, user('thanks'));
  assert.equal((await cli('count', messages)).sample.newSavedBytes, 0);
  messages.push(...grepStep(long, 'agy_fast_grep_111111111111'));
  assert.equal((await cli('count', messages)).sample.newSavedBytes, first.savedBytes, 'a new result after a new message');
});

test('the compaction reserve covers the system prompt also after a large cut', async t => {
  const service = ops(t);
  const system = 'S'.repeat(20_000), messages = [user('find it'), ...grepStep('g'.repeat(120_000))];
  const { prompt } = await cli('reserve-on', messages, { system });
  assert.ok(bytes(prompt) < 60_000);
  service.on = false;
  await cli('reserve-off', messages.map(m => (m.role === 'assistant' ? { ...m, content: [{ ...m.content[0], id: 'agy_tc_0123456789ab' }] } : m.role === 'tool' ? { ...m, toolCallId: 'agy_tc_0123456789ab' } : m)), { system });
  const [on, off] = [agyBridgeReserveBytes('reserve-on'), agyBridgeReserveBytes('reserve-off')];
  assert.ok(on >= 20_000, `${on}`);
  assert.ok(on - off < 3000, 'they differ by the announcement only');
});

test('the switch: off by default, follows the choice saved before, then only its own file', async t => {
  const dir = temp(t), filePath = join(dir, 'ops', 'settings.json'), legacyPath = join(dir, 'provider-settings.json');
  const open = () => new FastMode({ filePath, legacyPath });
  assert.deepEqual(open().status(), { enabled: false, problem: null, effect: null });
  for (const raw of ['{broken', '{}', '{"providers":{"antigravity":{"agyFastMode":"yes"}}}']) { writeFileSync(legacyPath, raw); assert.equal(open().fastEnabled(), false); }
  const legacy = JSON.stringify({ providers: { antigravity: { agyFastMode: true, displayName: 'private' } } });
  writeFileSync(legacyPath, legacy);
  const a = open(), b = open();
  assert.equal(a.fastEnabled(), true, 'an update keeps the choice');
  await a.setEnabled(false);
  assert.equal(b.fastEnabled(), false, 'another window follows at once');
  assert.equal(readFileSync(filePath, 'utf8'), '{"version":1,"agyFast":false}');
  assert.equal(readFileSync(legacyPath, 'utf8'), legacy);
  await b.setEnabled(true);
  assert.equal(a.fastEnabled(), true);
  assert.deepEqual(readdirSync(join(dir, 'ops')), ['settings.json']);
  writeFileSync(filePath, '{broken');
  assert.deepEqual(a.status(), { enabled: false, problem: 'invalid', effect: null }, 'damage never falls back to the old choice');
  await a.setEnabled(true);
  assert.equal(a.status().problem, null);
  writeFileSync(filePath, '{"version":2,"agyFast":true}');
  assert.equal(a.status().problem, 'newer');
  await assert.rejects(a.setEnabled(false), { code: 'operations/read-only' });
  assert.equal(readFileSync(filePath, 'utf8'), '{"version":2,"agyFast":true}');
});

test('the switch keeps its last value while its file cannot be read', async t => {
  const dir = temp(t), filePath = join(dir, 'settings.json');
  const mode = new FastMode({ filePath, legacyPath: join(dir, 'none.json') });
  await mode.setEnabled(true);
  assert.equal(mode.fastEnabled(), true);
  const real = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...rest) => { if (file === filePath) throw Object.assign(new Error('busy'), { code: 'EBUSY', errno: -4082, syscall: 'open' }); return real(file, ...rest); });
  syncBuiltinESMExports();
  try {
    assert.deepEqual([mode.status().enabled, mode.status().problem], [true, null]);
    await assert.rejects(mode.setEnabled(false), { code: 'operations/unavailable' }, 'it could be a newer file');
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(mode.fastEnabled(), true);
});

test('the switch reports what the tools in use allow', () => {
  const mode = new FastMode({ filePath: 'absent', legacyPath: 'absent' });
  for (const [list, effect] of [[tools, 'full'], [[GREP], 'partial'], [[{ name: 'pwsh' }, { name: 'ops_grep' }], 'results'], [[{ name: 'edit' }], 'none']]) {
    mode.fastOffer({ tools: list, delegated: false });
    assert.equal(mode.status().effect, effect);
  }
});
