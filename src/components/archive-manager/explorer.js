import { spawn } from 'node:child_process';
import path from 'node:path';
import { TrashError } from '../../core/trash-registry.js';

function isAbsoluteAny(p) {
  return path.win32.isAbsolute(p) || path.posix.isAbsolute(p);
}

/**
 * Resolve and authorize a workspace folder strictly by workspaceId from the
 * registered workspaces list (never accepting arbitrary filesystem paths from
 * the client).
 */
export function resolveAuthorizedWorkspacePath(workspaceId, workspaces) {
  if (typeof workspaceId !== 'string' || workspaceId.trim().length === 0) return undefined;
  const ws = (workspaces ?? []).find((w) => w && w.id === workspaceId);
  if (!ws || typeof ws.path !== 'string') return undefined;
  const trimmed = ws.path.trim();
  if (!trimmed || !isAbsoluteAny(trimmed)) return undefined;
  return trimmed;
}

export async function revealDirectoryInSystem(targetPath, { nativeModule, spawner, platform = process.platform } = {}) {
  try {
    const mod = nativeModule ?? await import('@deepseek-ai/dsh-native-command').catch(() => ({}));
    if (typeof mod?.revealNativePath === 'function') {
      await mod.revealNativePath(targetPath);
      return { opened: true, via: 'native-command' };
    }
  } catch {
    // Fall back to OS file manager below.
  }

  const runSpawn = spawner ?? ((cmd, args) => spawn(cmd, args, { detached: true, stdio: 'ignore' }));
  const command = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  const unavailable = { opened: false, via: 'unavailable' };
  const requested = { opened: false, requested: true, via: 'spawn' };
  return new Promise((resolve) => {
    let child;
    try { child = runSpawn(command, [targetPath]); }
    catch { resolve(unavailable); return; }
    // Explorer can remain alive for the whole desktop session. Other openers
    // may exit unsuccessfully even after spawn, or wait for a GUI process.
    let timer;
    const finish = (result) => {
      clearTimeout(timer);
      child.unref?.();
      resolve(result);
    };
    child.once('error', () => finish(unavailable));
    child.once('spawn', () => {
      if (platform === 'win32') finish(requested);
      else timer = setTimeout(() => finish(requested), 3000);
    });
    child.once('exit', code => finish(code === 0 ? { opened: true, via: 'spawn' } : unavailable));
  });
}

export async function openAuthorizedWorkspaceFolder({ workspaceId, workspaceRegistry, reveal = revealDirectoryInSystem }) {
  const workspaces = workspaceRegistry?.list?.() ?? [];
  const targetPath = resolveAuthorizedWorkspacePath(workspaceId, workspaces);
  if (!targetPath) {
    throw new TrashError('archive/not-found', 'Workspace folder could not be resolved or is not registered.');
  }
  try {
    const res = await reveal(targetPath);
    return { workspaceId, path: targetPath, ...res };
  } catch (error) {
    throw new TrashError('archive/unavailable', `Could not open workspace folder: ${error?.message ?? String(error)}`);
  }
}
