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
  if (platform === 'win32') {
    const cp = runSpawn('explorer.exe', [targetPath]);
    cp?.unref?.();
  } else if (platform === 'darwin') {
    const cp = runSpawn('open', [targetPath]);
    cp?.unref?.();
  } else {
    const cp = runSpawn('xdg-open', [targetPath]);
    cp?.unref?.();
  }
  return { opened: true, via: 'spawn' };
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
