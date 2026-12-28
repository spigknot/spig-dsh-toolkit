import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { replaceFile } from './lock.js';
import { readJson, refused, SeriesError } from './series.js';

const TTL = 60_000;

// The Windows executor exposes the exact program it uses to construct argv.
// Never guess from PATH, accept a caller-supplied executable or patch DSH config.
function identity(ctx) {
  let path = null;
  try {
    const program = ctx.get('shell')?.program;
    if (program?.dialect === 'pwsh' && typeof program.executable === 'string') {
      path = program.executable;
      if (isAbsolute(path)) {
        // Store execution aliases can be reparse points with inaccessible targets.
        const file = lstatSync(path, { bigint: true });
        if (file.isFile() || file.isSymbolicLink()) return { path, key: `${path}:${file.ino}:${file.ctimeNs}:${file.size}` };
      }
    }
  } catch { /* missing executor or file */ }
  return { path, key: null };
}

function preference(path) {
  try {
    const doc = readJson(path);
    if (doc?.version === 1 && typeof doc.enabled === 'boolean') return { enabled: doc.enabled, problem: null };
    if (doc?.version > 1) return { enabled: true, problem: 'newer' };
  } catch (error) {
    if (error.code === 'ENOENT') return { enabled: false, problem: null };
    if (refused(error)) return { enabled: true, problem: 'unavailable' };
  }
  // A damaged policy must not silently disable an existing guard.
  return { enabled: true, problem: 'invalid' };
}

export class PowerShell {
  #reading;
  #available = false;

  constructor(ctx, filePath) {
    this.ctx = ctx;
    this.filePath = filePath;
    ctx.inject(['tools'], scope => {
      const tools = scope.get('tools');
      if (typeof tools.register === 'function') {
        scope.effect(() => {
          try {
            return tools.register(defineTool({
              name: 'spig_pwsh_status', description: 'Check the DSH PowerShell version and SPIG Ops protection on Windows.',
              parameters: {},
              output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
              execute: async (args, exec) => {
                if (Object.keys(args).length) throw new Error('Read-only diagnostic, no arguments.');
                const s = await this.status(exec.signal);
                const policy = !s.available ? 'unavailable' : !s.enabled ? 'off' : s.compatible ? 'on' : 'blocked';
                return `PowerShell ${s.version ?? 'unverified'}; SPIG Ops: ${policy}${s.external ? '; dsh-win-pwsh7 also active' : ''}.`;
              },
            }));
          } catch { ctx.logger?.warn?.('SPIG Ops: PowerShell diagnostic tool unavailable.'); }
        }, 'SPIG Ops: read-only PowerShell status');
      }
      if (typeof tools.guard !== 'function') return;
      scope.effect(() => {
        const remove = tools.guard(exec => this.#guard(exec));
        this.#available = true;
        return () => { this.#available = false; remove(); };
      }, 'SPIG Ops: PowerShell 7 guard');
      // The synchronous guard remains authoritative after approvals and reloads.
      scope.on('tools/pre-execute', async (exec, next) => {
        if (exec.name === 'pwsh' && !exec.signal.aborted && preference(this.filePath).enabled && !this.#current()) {
          await this.status(exec.signal);
        }
        return next();
      });
    });
  }

  #current() {
    const reading = this.#reading;
    if (reading?.key && reading.key === identity(this.ctx).key && performance.now() - reading.at < TTL) return reading;
  }

  #guard(exec) {
    if (exec.name !== 'pwsh' || !preference(this.filePath).enabled) return;
    const reading = this.#current();
    if (reading?.compatible) return;
    return `SPIG Ops requires PowerShell 7+ for pwsh (executor: ${reading?.version ?? 'unverified'}). Check Settings → SPIG Toolkit → SPIG Ops.`;
  }

  /** Async guard check for other SPIG Ops tools that execute shell commands. */
  async guardCheck(signal) {
    if (!preference(this.filePath).enabled) return null;
    if (!this.#current()) await this.status(signal);
    const reading = this.#current();
    if (reading?.compatible) return null;
    return `SPIG Ops requires PowerShell 7+ for shell commands (executor: ${reading?.version ?? 'unverified'}). Check Settings → SPIG Toolkit → SPIG Ops.`;
  }

  async setEnabled(enabled) {
    if (enabled && !this.#available) throw new SeriesError('operations/unavailable', 'DSH guard unavailable.');
    await replaceFile(this.filePath, () => {
      const { problem } = preference(this.filePath);
      if (problem === 'newer' || problem === 'unavailable') throw new SeriesError('operations/read-only', 'Cannot update PowerShell preferences.');
      return JSON.stringify({ version: 1, enabled });
    });
  }

  async status(signal) {
    const { path, key } = identity(this.ctx);
    let version = null;
    try {
      const shell = this.ctx.get('shell');
      if (key) {
        const spec = shell.resolve({ command: '[string]$PSVersionTable.PSVersion',
          timeoutMs: 5000, onExpiry: 'kill', stdoutMaxBytes: 512, signal });
        // The probe runs without a session. The Windows sandbox's default
        // workspace-write policy can fail while granting write access, before
        // PowerShell even starts. Narrow only this fixed query, never user calls.
        const root = spec.sandboxPolicy?.workspaceRoot;
        const probe = root ? { ...spec, sandboxPolicy: { mode: 'read-only', workspaceRoot: root } } : spec;
        const result = await (await shell.execute(probe)).result();
        const text = result.stdout.text.trim();
        if (key === identity(this.ctx).key && !result.timedOut && !result.aborted && !result.stdout.truncated && result.exitCode === 0 &&
            !result.sandbox?.denied && !result.sandbox?.runnerFailed &&
            /^\d{1,3}(?:\.\d+){1,3}(?:-[\w.-]+)?$/u.test(text)) version = text;
      }
    } catch { /* Unknown is different from an old PowerShell. Do not expose errors or output. */ }
    const compatible = version !== null && Number.parseInt(version, 10) >= 7;
    this.#reading = { version, compatible, key: version && key, at: performance.now() };
    const { enabled, problem } = preference(this.filePath);
    // Inform users about a second independent guard. Never invoke or reconfigure it.
    const external = Boolean(this.ctx.get('dsh-win-pwsh7'));
    return { path, version, compatible, enabled, problem, external, available: this.#available, guarding: enabled && this.#available };
  }
}
