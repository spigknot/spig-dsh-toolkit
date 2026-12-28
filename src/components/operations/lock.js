import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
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

/**
 * Changes `filePath` under its lock, replacing it in one step.
 * @param update runs with the lock held and returns the new text, or undefined
 *   to leave the file alone.
 */
export async function replaceFile(filePath, update) {
  await mkdir(dirname(filePath), { recursive: true });
  await withFileLock(`${filePath}.lock`, async (owns) => {
    const text = update();
    if (text === undefined) return;
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    try {
      const file = await open(tmp, 'wx', 0o600);
      try {
        await file.writeFile(text, 'utf8');
        await file.sync();
      } finally { await file.close(); }
      for (let attempt = 0; ; attempt += 1) {
        if (!await owns()) throw new Error('lock lost');
        // Windows refuses to replace a file while another process reads it.
        try { await rename(tmp, filePath); return; } catch (error) {
          if (attempt === 9) throw error;
          await sleep(10);
        }
      }
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  });
}
