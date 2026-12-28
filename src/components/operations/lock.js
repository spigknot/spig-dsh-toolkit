import { randomUUID } from 'node:crypto';
import { link, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const WAIT_MS = 2000;
/** Far above the milliseconds one write takes; only a frozen holder gets here. */
const STALE_MS = 30_000;
// Windows answers EPERM/EBUSY while another process is deleting the file.
const TAKEN = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

function running(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** Removes a lock whose holder died. A lock taken over meanwhile is put back. */
async function dropAbandoned(path) {
  try {
    const [content, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    const pid = Number.parseInt(content, 10);
    if ((!pid || running(pid)) && Date.now() - info.mtimeMs < STALE_MS) return;
    const aside = `${path}.${randomUUID()}`;
    await rename(path, aside);
    if (await readFile(aside, 'utf8') !== content) await link(aside, path).catch(() => {});
    await rm(aside, { force: true });
  } catch { /* Someone else released or replaced it. */ }
}

/**
 * Runs `work` while holding `path`, across processes that use this function.
 * An older version that ignores the lock is not stopped by it.
 * @param work receives `owns()`, to confirm the lock right before publishing.
 */
export async function withFileLock(path, work) {
  const token = `${process.pid} ${randomUUID()}`;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try { await writeFile(path, token, { flag: 'wx' }); break; } catch (error) {
      if (!TAKEN.has(error?.code)) throw error;
      if (Date.now() > deadline) throw Object.assign(new Error('The file is in use.'), { code: 'ELOCKED' });
      await dropAbandoned(path);
      await sleep(5 + Math.random() * 15);
    }
  }
  const owns = async () => await readFile(path, 'utf8').catch(() => '') === token;
  try { return await work(owns); } finally {
    if (await owns()) await rm(path, { force: true }).catch(() => {});
  }
}
