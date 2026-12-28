// Isolated Cordis Host using the installed DSH services, without a profile or a model.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dshIntegrationRuntime, runDshIntegrationFile } from '../scripts/strict-integration.mjs';

const { executable, requireDsh, skip } = dshIntegrationRuntime(['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-pwsh-local', '@deepseek-ai/dsh-subprocess-local']);
if (executable) {
  test('PowerShell protection with installed DSH services', () => runDshIntegrationFile(executable, import.meta.url, 30_000));
} else {
  test('DSH checks the guard after pre-execute, including after switching executors, and removes it with SPIG Ops', { skip, timeout: 20_000 }, async t => {
    const { Context } = requireDsh('@deepseek-ai/cordis');
    const { ToolsService } = requireDsh('@deepseek-ai/dsh-tools');
    const { LocalSubprocessRuntime } = requireDsh('@deepseek-ai/dsh-subprocess-local');
    const { PwshLocalExecutor } = requireDsh('@deepseek-ai/dsh-pwsh-local');
    const { PowerShell } = await import('../src/components/operations/powershell.js');
    const ctx = new Context();
    const dir = await mkdtemp(join(tmpdir(), 'spig-ps-dsh-'));
    t.after(async () => { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true, maxRetries: 4 }); });
    ctx.reflect.provide('systemPrompt', { tools() {} });
    await ctx.plugin(ToolsService).await();
    let source;
    ctx.tools.setRoot({ include(entries) { source = entries; return () => {}; }, get: name => source.get(name), getAll: () => source.getAll() });
    let service;
    const ops = ctx.plugin({ name: 'ops-ps', apply(scope) { service = new PowerShell(scope, join(dir, 'policy.json')); } });
    await ops.await(); await new Promise(setImmediate);
    const exec = { name: 'pwsh', signal: new AbortController().signal };
    const deny = () => ctx.tools.checkGuards(exec)?.reason;
    const prepare = () => ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
    assert.ok(ctx.tools.get('spig_pwsh_status'));
    await service.setEnabled(true);
    await prepare();
    assert.match(deny(), /unverified/u);
    if (process.platform === 'win32') {
      await ctx.plugin(LocalSubprocessRuntime).await();
      const shell = ctx.plugin(PwshLocalExecutor, {});
      await shell.await();
      const result = await service.status(exec.signal);
      assert.equal(result.path, ctx.shell.program.executable);
      assert.match(result.version, /^\d+\./u);
      assert.equal(deny() === undefined, Number.parseInt(result.version, 10) >= 7);
      const report = await ctx.tools.get('spig_pwsh_status').execute({}, exec);
      assert.ok(report.includes(result.version));
      t.diagnostic(`DSH executor: ${result.version}, guard: ${deny() ?? 'allow'}`);
      await shell.dispose();
      assert.match(deny(), /unverified/u);
      // Desktop uses the sandbox executor. Agentless probes get the deployment
      // default, NOT the current session's permission mode or its workspace grants.
      const { LocalSandboxProvider } = requireDsh('@deepseek-ai/dsh-sandbox-local');
      const { SandboxPwshExecutor } = requireDsh('@deepseek-ai/dsh-pwsh-sandbox');
      await ctx.plugin(LocalSandboxProvider).await();
      const policy = Object.freeze({ mode: 'workspace-write', workspaceRoot: dir });
      ctx.reflect.provide('sandboxPolicy', { defaultMode: policy.mode, resolve: () => policy });
      const sandbox = ctx.plugin(SandboxPwshExecutor, { cwd: dir });
      await sandbox.await();
      const confined = await service.status(exec.signal);
      assert.equal(confined.version, result.version, 'version check must work without a Windows write grant');
      assert.equal(ctx.shell.resolve({ command: 'echo user' }).sandboxPolicy.mode, 'workspace-write');
      assert.equal(deny() === undefined, result.compatible);
      t.diagnostic(`Sandbox executor: ${confined.version}, guard: ${deny() ?? 'allow'}`);
      await sandbox.dispose();
      const legacy = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      if (existsSync(legacy)) {
        const older = ctx.plugin(SandboxPwshExecutor, { pwshPath: legacy, cwd: dir });
        await older.await();
        await prepare();
        assert.match(deny(), /5\.1\./u);
        assert.equal(ctx.tools.checkGuards({ ...exec, name: 'read' }), undefined);
        t.diagnostic(`Windows fallback: ${deny()}`);
        await older.dispose();
      }
    }
    await ops.dispose();
    assert.equal(ctx.tools.get('spig_pwsh_status'), undefined);
    assert.equal(deny(), undefined);
  });
}
