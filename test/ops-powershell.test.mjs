import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Context } from '@deepseek-ai/cordis';
import { operationsComponent } from '../src/components/operations.js';
import { PowerShell } from '../src/components/operations/powershell.js';
import { registerOperationsRpc } from '../src/components/operations/rpc.js';

// Use a real Cordis fork and the owner endpoint; only the DSH services are doubles.
async function setup(t, simulateWindows = true) {
  const dir = await mkdtemp(join(tmpdir(), 'ops-pwsh-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const host = new Context(), routes = new Map();
  const browser = { principal: { kind: 'owner' }, signal: { aborted: false } };
  host.reflect.provide('connection', { browserPeer: browser, admit: () => ({ peer: browser }),
    fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } });
  host.reflect.provide('connection.authentication', {});
  const calls = [];
  const shell = { program: { dialect: 'pwsh', executable: join(dir, 'pwsh.exe') }, version: '7.6.11',
    resolve(input) { return { ...input, sandboxPolicy: 'default' }; },
    async execute(spec) { calls.push(spec); return { result: async () => ({ exitCode: 0, stdout: { text: shell.version + '\r\n' } }) }; } };
  await writeFile(shell.program.executable, 'not executed');
  host.reflect.provide('shell', shell);
  const guards = new Set(), tools = new Map();
  host.reflect.provide('tools', { guard(fn) { guards.add(fn); return () => guards.delete(fn); },
    register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } });
  const check = (name = 'pwsh') => [...guards][0]?.({ name });
  const plugin = simulateWindows && process.platform !== 'win32' ? { name: 'windows', apply(ctx) {
    registerOperationsRpc(ctx, {}, {}, new PowerShell(ctx, join(dir, 'operations-powershell.json')));
  } } : operationsComponent.hostPlugin;
  const ops = host.plugin(plugin, { statePath: join(dir, 'metrics.json'), settingsPath: join(dir, 'fast.json') });
  await ops.await(); await new Promise(setImmediate);
  t.after(() => ops.dispose());
  const rpc = async (endpoint, payload = {}) => {
    const method = `spig-operations.${endpoint}`;
    const response = await routes.get(`/api/${method}`).fetch(new Request('http://x/', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: '1', method, payload }) }));
    return (await response.json()).result;
  };
  return { rpc, calls, shell, host, dir, ops, check, guards, tools };
}

test('the tab detects the live Windows executor, not another PowerShell on PATH', async t => {
  const { rpc, calls, shell, tools, guards } = await setup(t, false);
  const result = await rpc('status');
  assert.equal(result.value.windows, process.platform === 'win32');
  if (!result.value.windows) {
    assert.equal((await rpc('powershell', { enabled: true })).error.code, 'operations/unsupported');
    assert.deepEqual([tools.size, guards.size, calls.length], [0, 0, 0]);
    return;
  }
  const { value } = await rpc('powershell');
  assert.deepEqual([value.path, value.version, value.compatible], [shell.program.executable, '7.6.11', true]);
  assert.equal(calls[0].sandboxPolicy, 'default');
  assert.equal(calls[0].command, '[string]$PSVersionTable.PSVersion', 'no method invocation under ConstrainedLanguage');
  shell.version = '5.1.19041.1';
  shell.program.executable = join(shell.program.executable, '..', 'powershell.exe');
  await writeFile(shell.program.executable, 'older');
  const legacy = (await rpc('powershell')).value;
  assert.deepEqual([legacy.path, legacy.version, legacy.compatible], [shell.program.executable, shell.version, false]);
});

test('Windows protection is opt-in, persists and rejects a changed or unverifiable executor before dispatch', async t => {
  const { rpc, calls, shell, check, guards, dir, ops, host } = await setup(t);
  assert.equal((await rpc('powershell')).value.enabled, false);
  assert.equal(check(), undefined);
  const on = await rpc('powershell', { enabled: true });
  assert.deepEqual([on.value.enabled, on.value.guarding, check()], [true, true, undefined]);
  const path = join(dir, 'operations-powershell.json');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { version: 1, enabled: true });
  assert.equal(guards.size, 1);
  const prepare = () => host.waterfall('tools/pre-execute', { name: 'pwsh', signal: new AbortController().signal }, () => 'next');
  const n = calls.length;
  await prepare();
  assert.equal(calls.length, n, 'does not start a second process for every command');
  shell.version = '5.1.19041.1';
  shell.program.executable = join(dir, 'powershell.exe');
  await writeFile(shell.program.executable, 'old');
  assert.match(check(), /PowerShell 7/u, 'an old positive cannot carry over');
  await prepare();
  assert.match(check(), /5\.1/u);
  assert.equal(check('read'), undefined);
  shell.version = '7.7.0';
  await writeFile(shell.program.executable, 'replacement');
  await prepare();
  assert.equal(check(), undefined);
  shell.execute = async () => { throw new Error('secret'); };
  const unknown = await rpc('powershell');
  assert.equal(unknown.value.version, null);
  assert.match(check(), /PowerShell 7/u);
  assert.doesNotMatch(JSON.stringify(unknown), /secret/u);
  assert.equal((await rpc('powershell', { enabled: false })).value.guarding, false);
  assert.equal(check(), undefined);
  await ops.dispose();
  assert.equal(guards.size, 0);
});

test('a version probe never requests workspace write access or changes the default for user commands', async t => {
  const { rpc, shell, calls, check } = await setup(t);
  for (const mode of ['workspace-write', 'read-only', 'danger-full-access']) {
    const policy = Object.freeze({ mode, workspaceRoot: 'C:\\workspace', additionalWritableRoots: ['D:\\scratch'] });
    shell.resolve = input => Object.freeze({ ...input, sandboxPolicy: input.sandboxPolicy ?? policy });
    const status = (await rpc('powershell', { enabled: true })).value;
    assert.deepEqual(calls.at(-1).sandboxPolicy, { mode: 'read-only', workspaceRoot: policy.workspaceRoot });
    assert.equal(shell.resolve({ command: 'echo user' }).sandboxPolicy, policy);
    assert.equal(status.version, '7.6.11');
    assert.equal(check(), undefined);
  }
});

test('the read-only agent diagnostic agrees with the owner and reports the optional standalone guard', async t => {
  const { tools, host, ops, rpc, shell } = await setup(t);
  assert.deepEqual([...tools.keys()], ['spig_pwsh_status']);
  const tool = tools.get('spig_pwsh_status');
  const read = () => tool.execute({}, { signal: new AbortController().signal });
  assert.equal((await rpc('powershell')).value.external, false);
  host.reflect.provide('dsh-win-pwsh7', {});
  shell.version = '5.1.0';
  const { value } = await rpc('powershell', { enabled: true });
  assert.equal(value.external, true);
  const report = await read();
  assert.match(report, /5\.1\.0.*blocked.*dsh-win-pwsh7/u);
  assert.deepEqual(tool.output.render({}, report), [{ type: 'text', text: report }]);
  await assert.rejects(tool.execute({ enabled: false }, {}));
  assert.equal((await rpc('powershell')).value.guarding, true);
  await ops.dispose();
  assert.equal(tools.size, 0);
});

test('a malformed or newer policy cannot silently remove the guard, even after loading from disk', async t => {
  const { rpc, check, dir, shell } = await setup(t);
  const path = join(dir, 'operations-powershell.json');
  shell.version = '5.1.0';
  await writeFile(path, '{bad');
  assert.equal((await rpc('powershell')).value.problem, 'invalid');
  assert.match(check(), /5\.1/u);
  await writeFile(path, '{"version":2,"enabled":false}');
  assert.equal((await rpc('powershell', { enabled: false })).error.code, 'operations/read-only');
  assert.match(check(), /5\.1/u);
  await writeFile(path, '{"version":1,"enabled":false}');
  assert.equal(check(), undefined);
});

test('reject ambiguous output, changed or hidden executables, and incomplete probes', async t => {
  const { rpc, check, shell, dir } = await setup(t);
  await rpc('powershell', { enabled: true });
  for (const result of [{ timedOut: true }, { aborted: true }, { exitCode: 1 }, { stdout: { text: '7.6.0', truncated: true } },
    { stdout: { text: '5.1\n7.6.0' } }, { sandbox: { denied: true } }, { sandbox: { runnerFailed: true } }]) {
    shell.execute = async () => ({ result: async () => ({ exitCode: 0, stdout: { text: '7.6.0' }, ...result }) });
    assert.equal((await rpc('powershell')).value.compatible, false, JSON.stringify(result));
    assert.match(check(), /unverified/u);
  }
  shell.execute = async () => ({ result: async () => {
    shell.program.executable = join(dir, 'missing.exe');
    return { exitCode: 0, stdout: { text: '7.6.0' } };
  } });
  assert.equal((await rpc('powershell')).value.compatible, false);
  shell.program.executable = 'pwsh';
  assert.equal((await rpc('powershell')).value.compatible, false);
  assert.match(check(), /unverified/u);
});
