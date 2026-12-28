/** Antigravity limits and permissions with SPIG Ops absent, mounted, dead or broken. No CLI, account or network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Context } from '@deepseek-ai/cordis';
import { AGY_PROMPT_TOO_LARGE, createAgy } from '../components/subscriptions/lib/antigravity-cli-local.js';
import { createAcpTransport } from '../components/subscriptions/lib/antigravity-acp-transport.js';
import { operationsComponent } from '../src/components/operations.js';

const READ = { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } };
const user = text => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
const bytes = text => Buffer.byteLength(text, 'utf8');

/** One CLI call against an in-memory child: what would be sent and under which policy. */
async function cli(text, { tools = [READ], ...readers } = {}) {
  let sent;
  const spawn = (bin, args) => {
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 1, kill() {} });
    let input = '';
    child.stdin.on('data', chunk => { input += chunk; });
    child.stdin.on('end', () => {
      sent = { prompt: JSON.parse(input.trim()).message.content[0].text, permissions: JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8')).permissions };
      child.stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
      child.emit('close', 0);
    });
    return child;
  };
  const agy = createAgy({ spawn, bin: 'fake', bridgeOf: () => true, guardOf: () => true, fixOf: () => true, ...readers });
  try { await agy.run({ model: 'm', sessionId: 'ops-limits', messages: [user(text)], tools }); } catch (error) { return { sent, code: error.code }; }
  return { sent };
}

async function acp(t, text) {
  const root = await mkdtemp(join(tmpdir(), 'spig-ops-acp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prompts = []; let fallbacks = 0;
  const transport = createAcpTransport({ root, modeOf: () => 'acp', bridgeEnabledOf: () => true, fallback: async function* () { fallbacks++; },
    clientFactory: options => ({ alive: true, async initialize() {}, async newSession() { return 'agy'; }, dispose() { this.alive = false; },
      async *prompt({ text: prompt }) { prompts.push({ prompt, denied: options.denyNativeTools });
        yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }; yield { type: 'finish', reason: { kind: 'stop' } }; } }) });
  let code;
  try { for await (const _ of transport.stream({ sessionId: 'ops-limits', model: 'm', messages: [user(text)], tools: [READ] })); } catch (error) { code = error.code; }
  await transport.disposeAll();
  return { prompts, fallbacks, code };
}

const SCENARIOS = {
  absent: async () => async () => {},
  mounted: async host => { const f = host.plugin(operationsComponent.hostPlugin, { statePath: join(tmpdir(), 'spig-ops-unwritten.json'), legacyMetricsPath: join(tmpdir(), 'spig-ops-absent.json'), settingsPath: join(tmpdir(), 'spig-ops-absent-settings.json'), legacySettingsPath: join(tmpdir(), 'spig-ops-absent.json') }); await f.await(); return () => f.dispose(); },
  removed: async host => { const f = host.plugin(operationsComponent.hostPlugin, { statePath: join(tmpdir(), 'spig-ops-unwritten.json'), legacyMetricsPath: join(tmpdir(), 'spig-ops-absent.json'), settingsPath: join(tmpdir(), 'spig-ops-absent-settings.json'), legacySettingsPath: join(tmpdir(), 'spig-ops-absent.json') }); await f.await(); await f.dispose(); return async () => {}; },
  throwing: async host => { host.reflect.provide('spigOpsEfficiencyV1', { version: 1, live: true, record() { throw new Error('x'); } }); return async () => {}; },
};

for (const [name, setup] of Object.entries(SCENARIOS)) {
  test(`SPIG Ops ${name}: the final UTF-8 prompt never passes 180,000 (CLI) or 150,000 (ACP) bytes`, async t => {
    const undo = await setup(new Context()); t.after(undo);
    const cliBase = bytes((await cli('x')).sent.prompt) - 1;
    for (const [delta, filler] of [[-1, 'x'], [0, 'x'], [1, 'x'], [0, 'é'], [1, 'é']]) {
      const room = 180_000 + delta - cliBase;
      const text = filler.repeat(Math.floor(room / bytes(filler))) + 'x'.repeat(room % bytes(filler));
      const { sent, code } = await cli(text);
      if (delta > 0) {
        assert.equal(sent, undefined, 'nothing is sent over the ceiling');
        assert.ok(['INVALID_REQUEST', AGY_PROMPT_TOO_LARGE].includes(code), code);
      } else {
        assert.equal(bytes(sent.prompt), 180_000 + delta);
        assert.ok(sent.prompt.endsWith(text), 'nothing was cut');
        assert.deepEqual(sent.permissions.allow, []);
      }
    }
    const acpBase = bytes((await acp(t, 'x')).prompts[0].prompt) - 1;
    for (const delta of [-1, 0, 1]) {
      const text = 'é'.repeat(Math.floor((150_000 + delta - acpBase) / 2)) + 'x'.repeat((150_000 + delta - acpBase) % 2);
      const { prompts, fallbacks } = await acp(t, text);
      assert.equal(fallbacks, 0);
      for (const { prompt, denied } of prompts) { assert.ok(bytes(prompt) <= 150_000); assert.equal(denied, true); }
      if (delta <= 0) { assert.equal(bytes(prompts[0].prompt), 150_000 + delta); assert.ok(prompts[0].prompt.endsWith(text)); }
    }
  });
}

test('with tools present the bridge denies every native tool, whatever the route fix says', async () => {
  for (const fix of [true, false]) {
    const { sent } = await cli('x', { fixOf: () => fix });
    assert.deepEqual(sent.permissions.allow, []);
    assert.ok(sent.permissions.deny.includes('command(*)') && sent.permissions.deny.includes('write_file(*)'));
  }
});

test('an empty catalog keeps the read-only policy while the route fix is on', async () => {
  const { sent } = await cli('x', { tools: [] });
  assert.deepEqual(sent.permissions.allow, ['read_file(*)', 'read_url(*)']);
  assert.ok(sent.permissions.deny.includes('command(*)'));
});
