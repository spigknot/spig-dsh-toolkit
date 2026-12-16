// T5 — Archive move integrity (RED first, per TDD iron law).
//
// Synthetic fixtures live only under the test runner's temporary directory.
//
// P0 under test: initial-zstd-frame rewrite can drop events when frame0 holds
// header+events; plain rewrite must not re-encode non-header bytes; a
// preexisting target (even an empty foreign dir) or source extras must be
// refused explicitly; rollback must remove ONLY creations of this move,
// report recovery failures, surface EXDEV without copy+delete, and verify
// readback integrity instead of checking length only.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  link as fsLink,
  lstat as fsLstat,
  mkdir as fsMkdir,
  readdir as fsReaddir,
  readFile as fsReadFile,
  rename as fsRename,
  rm as fsRm,
  rmdir as fsRmdir,
  stat as fsStat,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  moveSessionToWorkspace,
  rewriteSessionArtifactCwd,
  scanFirstZstdFrame,
} from '../src/components/archive-manager/session-move.js';
import { TrashError } from '../src/core/trash-registry.js';

const fixtures = new Set();
function caseDir(tag) {
  const dir = mkdtempSync(join(resolve(tmpdir()), `am-move-${tag}-`));
  fixtures.add(dir);
  return dir;
}
function cleanup(dir) {
  assert.ok(fixtures.delete(resolve(dir)), 'cleanup requires an owned temporary fixture');
  rmSync(dir, { recursive: true, force: true });
}

function headerLine(id, cwd) {
  return JSON.stringify({ id, cwd, version: 1 });
}

function makeWs(id, path, sessionIds, hooks = {}) {
  return {
    id,
    title: id,
    path,
    sessionIds: [...sessionIds],
    async attachSession(sid) {
      if (hooks.onAttach) await hooks.onAttach(sid);
      if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid);
      if (hooks.failAttach) throw new Error(hooks.failAttach);
    },
    async detachSession(sid) {
      this.sessionIds = this.sessionIds.filter((x) => x !== sid);
    },
  };
}

function makeCtx({ dir, sessionId, cwdA, cwdB, wsAIds = [sessionId], hooksB = {}, overrides } = {}) {
  const root = join(dir, 'sessions');
  const projA = 'proj-a';
  const projB = 'proj-b';
  const locate = ({ id, cwd }) => ({
    kind: cwd === cwdB ? 'jsonl' : 'jsonl',
    path: join(root, cwd === cwdB ? projB : projA, id, 'session.jsonl'),
  });
  const wsA = makeWs('wA', cwdA, wsAIds);
  const wsB = makeWs('wB', cwdB, [], hooksB);
  const ctx = {
    workspaceRegistry: {
      list: () => [wsA, wsB],
      headers: new Map([[sessionId, { id: sessionId, cwd: cwdA, version: 1 }]]),
      sessionPaths: new Map([[sessionId, cwdA]]),
      invalidSessionPaths: new Set(),
      async readSessionHeader(id) {
        return this.headers.get(id);
      },
    },
    sessionPersistence: { root, locate },
  };
  return { ctx, wsA, wsB, root, locate, overrides };
}

function realFs() {
  return {
    link: fsLink,
    lstat: fsLstat,
    mkdir: fsMkdir,
    readdir: fsReaddir,
    readFile: fsReadFile,
    rename: fsRename,
    rm: fsRm,
    rmdir: fsRmdir,
    stat: fsStat,
    unlink: fsUnlink,
    writeFile: fsWriteFile,
  };
}

/** Split a (possibly multi-frame) zstd buffer into its frames. */
function splitZstdFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    const { end } = scanFirstZstdFrame(buf.subarray(offset));
    frames.push(buf.subarray(offset, offset + end));
    offset += end;
  }
  return frames;
}

function decompressFrames(frames) {
  return frames.map((f) => zlib.zstdDecompressSync(f).toString('utf8'));
}

// ---------------------------------------------------------------------------
// 1. zstd: frame0 holding header+events must keep every event; tail untouched.
// ---------------------------------------------------------------------------
test('zstd rewrite keeps events packed inside the first frame and tail bytes identical', () => {
  const events = ['{"seq":1}', '{"seq":2}', '{"seq":3}'];
  const frame0 = zlib.zstdCompressSync(
    Buffer.from(`${headerLine('s1', '/old')}\n${events[0]}\n${events[1]}\n`, 'utf8'),
  );
  const frame1 = zlib.zstdCompressSync(Buffer.from(`${events[2]}\n`, 'utf8'));
  const combined = Buffer.concat([frame0, frame1]);

  const rewritten = rewriteSessionArtifactCwd(combined, '/new', true);

  // Tail frame must remain byte-for-byte identical.
  assert.ok(
    rewritten.subarray(rewritten.length - frame1.length).equals(frame1),
    'tail frame bytes must be preserved exactly',
  );
  // Every event must survive, wherever it was packed.
  const texts = decompressFrames(splitZstdFrames(rewritten));
  const lines = texts.join('').trim().split('\n');
  assert.equal(JSON.parse(lines[0]).cwd, '/new');
  assert.deepEqual(lines.slice(1), events);
});

// ---------------------------------------------------------------------------
// 2. plain: non-header bytes must be preserved byte-for-byte (no re-encode).
// ---------------------------------------------------------------------------
test('plain rewrite preserves non-header bytes byte-for-byte', () => {
  const head = Buffer.from(`${headerLine('s1', '/old')}\n`, 'utf8');
  const ev1 = Buffer.from('{"seq":1,"note":"olá 🌍"}\n', 'utf8');
  const evRaw = Buffer.concat([Buffer.from('{"seq":2,"bin":"', 'utf8'), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n', 'utf8')]);
  const source = Buffer.concat([head, ev1, evRaw]);

  const rewritten = rewriteSessionArtifactCwd(source, '/new', false);

  const nl = rewritten.indexOf(0x0a);
  assert.notEqual(nl, -1, 'rewritten artifact must keep an LF-terminated header');
  assert.equal(JSON.parse(rewritten.subarray(0, nl).toString('utf8')).cwd, '/new');
  assert.ok(
    rewritten.subarray(nl + 1).equals(Buffer.concat([ev1, evRaw])),
    'event bytes after the header must be byte-identical (no utf8 re-encode)',
  );
});

// ---------------------------------------------------------------------------
// 3. Source dir with auxiliary files (attachments/extras) is refused.
// ---------------------------------------------------------------------------
test('move refuses a source directory containing auxiliary files instead of dropping them', async () => {
  const dir = caseDir('extras');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    writeFileSync(srcPath, `${headerLine(sid, cwdA)}\n{"seq":1}\n`, 'utf8');
    writeFileSync(join(dirname(srcPath), 'attachment.bin'), Buffer.from([1, 2, 3, 4]));

    await assert.rejects(
      () => moveSessionToWorkspace(ctx, sid, 'wB'),
      /unsupported-entries|auxiliary|extra/i,
    );
    assert.equal(readFileSync(srcPath, 'utf8'), `${headerLine(sid, cwdA)}\n{"seq":1}\n`);
    assert.ok(existsSync(join(dirname(srcPath), 'attachment.bin')), 'auxiliary file must be untouched');
    assert.equal(existsSync(locate({ id: sid, cwd: cwdB }).path), false, 'no target artifact may be created');
    assert.equal(
      existsSync(join(dirname(dirname(srcPath)), '..', 'spig-am-move-backup')),
      false,
      'no backup residue may remain after a refusal',
    );
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// 4. Preexisting target session dir — even empty and foreign — is refused.
// ---------------------------------------------------------------------------
test('move refuses a preexisting target directory even when it is empty', async () => {
  const dir = caseDir('targetdir');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    writeFileSync(srcPath, `${headerLine(sid, cwdA)}\n{"seq":1}\n`, 'utf8');
    const dstDir = dirname(locate({ id: sid, cwd: cwdB }).path);
    mkdirSync(dstDir, { recursive: true }); // foreign empty dir, not created by this move

    await assert.rejects(() => moveSessionToWorkspace(ctx, sid, 'wB'), /conflict|already exists/i);
    assert.equal(readFileSync(srcPath, 'utf8'), `${headerLine(sid, cwdA)}\n{"seq":1}\n`);
    assert.ok(existsSync(dstDir), 'foreign directory must be left alone');
    assert.deepEqual(readdirSync(dstDir), [], 'foreign directory contents must be untouched');
  } finally {
    cleanup(dir);
  }
});

test('move refuses when the target artifact file already exists', async () => {
  const dir = caseDir('targetfile');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    const dstPath = locate({ id: sid, cwd: cwdB }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    mkdirSync(dirname(dstPath), { recursive: true });
    writeFileSync(srcPath, `${headerLine(sid, cwdA)}\n{"seq":1}\n`, 'utf8');
    writeFileSync(dstPath, `${headerLine(sid, cwdB)}\n{"seq":9}\n`, 'utf8');

    await assert.rejects(() => moveSessionToWorkspace(ctx, sid, 'wB'), /conflict|already contains/i);
    assert.equal(readFileSync(srcPath, 'utf8'), `${headerLine(sid, cwdA)}\n{"seq":1}\n`);
    assert.equal(readFileSync(dstPath, 'utf8'), `${headerLine(sid, cwdB)}\n{"seq":9}\n`);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. Non-ENOENT target stat fails closed before touching the source.
// ---------------------------------------------------------------------------
test('move fails closed when the target cannot be proven free (non-ENOENT stat)', async () => {
  const dir = caseDir('stat');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    const dstPath = locate({ id: sid, cwd: cwdB }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    writeFileSync(srcPath, `${headerLine(sid, cwdA)}\n{"seq":1}\n`, 'utf8');
    const fs = {
      ...realFs(),
      lstat: async (p) => {
        if (resolve(String(p)) === resolve(dstPath)) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fsLstat(p);
      },
    };

    let err;
    try {
      await moveSessionToWorkspace(ctx, sid, 'wB', { fs });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof TrashError, `must fail with TrashError, got ${err?.constructor?.name}: ${err}`);
    assert.match(String(err.code || err.message), /unavailable|verify|EACCES/i);
    assert.equal(readFileSync(srcPath, 'utf8'), `${headerLine(sid, cwdA)}\n{"seq":1}\n`);
    assert.equal(existsSync(dstPath), false);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// 6. Late failure (target attach throws) rolls back ONLY own creations.
// ---------------------------------------------------------------------------
test('late attach failure restores the source and removes only the moved artifact', async () => {
  const dir = caseDir('latefail');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({
      dir,
      sessionId: sid,
      cwdA,
      cwdB,
      hooksB: { failAttach: 'late attach boom' },
    });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    const dstPath = locate({ id: sid, cwd: cwdB }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    const original = `${headerLine(sid, cwdA)}\n{"seq":1}\n`;
    writeFileSync(srcPath, original, 'utf8');

    await assert.rejects(() => moveSessionToWorkspace(ctx, sid, 'wB'), /late attach boom/);
    assert.deepEqual(ctx.workspaceRegistry.list()[1].sessionIds, [], 'undo a partial attach even if the promise rejected');
    assert.equal(readFileSync(srcPath, 'utf8'), original, 'source artifact must be restored byte-identical');
    assert.equal(existsSync(dstPath), false, 'only the moved artifact may be removed on rollback');
    assert.equal(existsSync(dirname(dstPath)), false, 'target dir created by the move may be removed when left empty');
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
test('rollback refuses to unlink a destination changed by another writer', async () => {
  const dir = caseDir('late-owner');
  try {
    const cwdA = join(dir, 'a'); const cwdB = join(dir, 'b');
    mkdirSync(cwdA); mkdirSync(cwdB);
    const { ctx, locate } = makeCtx({ dir, sessionId: 's1', cwdA, cwdB, hooksB: {
      onAttach() { writeFileSync(target, 'new owner'); throw new Error('interrupted'); },
    } });
    const src = locate({ id: 's1', cwd: cwdA }).path;
    const target = locate({ id: 's1', cwd: cwdB }).path;
    mkdirSync(dirname(src), { recursive: true });
    const original = `${headerLine('s1', cwdA)}\n`;
    writeFileSync(src, original);
    const result = await moveSessionToWorkspace(ctx, 's1', 'wB').catch(error => error);
    assert.equal(readFileSync(src, 'utf8'), original);
    assert.equal(existsSync(target), true, 'do not remove the new owner’s data');
    assert.equal(readFileSync(target, 'utf8'), 'new owner');
    assert.equal(result.code, 'archive/restore-failed');
  } finally { cleanup(dir); }
});

// 7. Rollback failure is REPORTED with the backup retained — never silent.
// ---------------------------------------------------------------------------
test('rollback failure is reported and the backup is retained', async () => {
  const dir = caseDir('rollbackfail');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate, root } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    const original = `${headerLine(sid, cwdA)}\n{"seq":1}\n`;
    writeFileSync(srcPath, original, 'utf8');
    // Sabotage recovery: re-create the source dir inside attach so the
    // backup->source rename cannot succeed; the intruder must survive.
    ctx.workspaceRegistry.list = () => [
      makeWs('wA', cwdA, [sid]),
      makeWs('wB', cwdB, [], {
        onAttach: async () => {
          mkdirSync(dirname(srcPath), { recursive: true });
          writeFileSync(join(dirname(srcPath), 'intruder.json'), '{"intruder":true}');
          throw new Error('late attach boom');
        },
      }),
    ];

    let err;
    try {
      await moveSessionToWorkspace(ctx, sid, 'wB');
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'move must reject when rollback fails');
    assert.match(String(err.message), /rollback|restore|recovery/i, 'recovery failure must be reported, not swallowed');
    assert.ok(
      existsSync(join(dirname(srcPath), 'intruder.json')),
      'foreign data created during the failure must never be deleted',
    );
    const backupRoot = join(dirname(resolve(root)), 'spig-am-move-backup');
    const leftovers = existsSync(backupRoot) ? readdirSync(backupRoot) : [];
    assert.ok(leftovers.length >= 1, 'source backup must be retained for manual recovery');
    // rename(sourceDir, backupDir) moves the directory itself, so the backup
    // holds session.jsonl directly (not nested under an extra session dir).
    const kept = readFileSync(join(backupRoot, leftovers[0], 'session.jsonl'), 'utf8');
    assert.equal(kept, original, 'retained backup must hold the original artifact bytes');
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// 8. EXDEV surfaces without any copy+delete fallback; source untouched.
// ---------------------------------------------------------------------------
test('EXDEV is surfaced without copy+delete and the source stays untouched', async () => {
  const dir = caseDir('exdev');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    const dstPath = locate({ id: sid, cwd: cwdB }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    const original = `${headerLine(sid, cwdA)}\n{"seq":1}\n`;
    writeFileSync(srcPath, original, 'utf8');
    let writeCalled = false;
    const fs = {
      ...realFs(),
      rename: async () => {
        const err = new Error('EXDEV: cross-device link not permitted');
        err.code = 'EXDEV';
        throw err;
      },
      writeFile: async (...args) => {
        writeCalled = true;
        return fsWriteFile(...args);
      },
    };

    await assert.rejects(() => moveSessionToWorkspace(ctx, sid, 'wB', { fs }), /EXDEV|cross-device/i);
    assert.equal(writeCalled, false, 'no copy may be attempted after EXDEV');
    assert.equal(readFileSync(srcPath, 'utf8'), original);
    assert.equal(existsSync(dstPath), false);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// 9. ENOSPC on the staged write: source intact, no partial target/stage.
// ---------------------------------------------------------------------------
test('ENOSPC during the staged write leaves the source intact with no partial target', async () => {
  const dir = caseDir('enospc');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    const dstPath = locate({ id: sid, cwd: cwdB }).path;
    const dstDir = dirname(dstPath);
    mkdirSync(dirname(srcPath), { recursive: true });
    const original = `${headerLine(sid, cwdA)}\n{"seq":1}\n`;
    writeFileSync(srcPath, original, 'utf8');
    const fs = {
      ...realFs(),
      writeFile: async (file, data, options) => {
        await fsWriteFile(file, data.subarray(0, 8), options);
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      },
    };

    await assert.rejects(() => moveSessionToWorkspace(ctx, sid, 'wB', { fs }), /ENOSPC|no space/i);
    assert.equal(readFileSync(srcPath, 'utf8'), original);
    assert.equal(existsSync(dstPath), false, 'no partial target may remain');
    assert.deepEqual(existsSync(dstDir) ? readdirSync(dstDir) : [], [], 'no stage residue may remain');
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// 10. Readback integrity: a corrupted staged write is detected, not kept.
// ---------------------------------------------------------------------------
test('readback verification rejects a corrupted staged write and restores the source', async () => {
  const dir = caseDir('readback');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    const dstPath = locate({ id: sid, cwd: cwdB }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    const original = `${headerLine(sid, cwdA)}\n{"seq":1}\n{"seq":2}\n`;
    writeFileSync(srcPath, original, 'utf8');
    const fs = {
      ...realFs(),
      writeFile: async (p, _data, opts) => fsWriteFile(p, Buffer.from('{"id":"s1","cwd":"/tampered"}\n', 'utf8'), opts),
    };

    await assert.rejects(
      () => moveSessionToWorkspace(ctx, sid, 'wB', { fs }),
      /integrity|readback|mismatch|changed|tamper/i,
    );
    assert.equal(readFileSync(srcPath, 'utf8'), original, 'source must be restored after integrity failure');
    assert.equal(existsSync(dstPath), false);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// 11. A racing target publication never overwrites: EEXIST on publish is a
// conflict, the foreign target is untouched, only our stage is cleaned.
// ---------------------------------------------------------------------------
test('racing target appearance during publish is a conflict, never an overwrite', async () => {
  const dir = caseDir('race');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    const dstPath = locate({ id: sid, cwd: cwdB }).path;
    const dstDir = dirname(dstPath);
    mkdirSync(dirname(srcPath), { recursive: true });
    const original = `${headerLine(sid, cwdA)}\n{"seq":1}\n`;
    writeFileSync(srcPath, original, 'utf8');
    const fs = {
      ...realFs(),
      link: async () => {
        const err = new Error('EEXIST: file already exists');
        err.code = 'EEXIST';
        throw err;
      },
    };

    await assert.rejects(
      () => moveSessionToWorkspace(ctx, sid, 'wB', { fs }),
      /conflict|appeared|concurrent|overwrite/i,
    );
    assert.equal(readFileSync(srcPath, 'utf8'), original, 'source must be restored');
    assert.equal(existsSync(dstPath), false, 'foreign target must never be created or overwritten by us');
    assert.equal(existsSync(dstDir), false, 'only our own created dirs may be removed');
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// 12. A backup that gained extras after pre-verification is retained, and
// the retention is reported instead of rm -rf + warn.
// ---------------------------------------------------------------------------
test('backup that gained extras is retained and reported, never force-deleted', async () => {
  const dir = caseDir('backupextras');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate, root } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    const dstPath = locate({ id: sid, cwd: cwdB }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    const original = `${headerLine(sid, cwdA)}\n{"seq":1}\n`;
    writeFileSync(srcPath, original, 'utf8');
    const fs = {
      ...realFs(),
      rename: async (src, dst) => {
        await fsRename(src, dst);
        if (resolve(String(src)) === resolve(dirname(srcPath))) {
          writeFileSync(join(String(dst), 'planted.json'), '{"planted":true}');
        }
      },
    };

    const res = await moveSessionToWorkspace(ctx, sid, 'wB', { fs });
    assert.equal(res.moved, true, 'the move itself completed');
    assert.ok(typeof res.backupRetained === 'string' && res.backupRetained.length > 0, 'retention must be reported in the result');
    assert.ok(
      existsSync(join(res.backupRetained, 'planted.json')),
      'extras that appeared in the backup must survive',
    );
    assert.equal(
      readFileSync(join(res.backupRetained, 'session.jsonl'), 'utf8'),
      original,
      'backup keeps the pre-move artifact bytes',
    );
    const targetHead = JSON.parse(readFileSync(dstPath, 'utf8').split('\n')[0]);
    assert.equal(targetHead.cwd, cwdB, 'target carries the new cwd');
    void root;
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
test('late writes to a backup log cannot be discarded as a pristine backup', async () => {
  const dir = caseDir('backup-write');
  try {
    const cwdA = join(dir, 'a'); const cwdB = join(dir, 'b');
    mkdirSync(cwdA); mkdirSync(cwdB);
    const { ctx, locate } = makeCtx({ dir, sessionId: 's1', cwdA, cwdB });
    const src = locate({ id: 's1', cwd: cwdA }).path;
    mkdirSync(dirname(src), { recursive: true });
    const log = `${headerLine('s1', cwdA)}\n`;
    writeFileSync(src, log);
    const updated = `${log}{"seq":2}\n`;
    const result = await moveSessionToWorkspace(ctx, 's1', 'wB', { fs: {
      async rename(from, to) {
        await fsRename(from, to);
        if (from === dirname(src)) writeFileSync(join(to, basename(src)), updated);
      },
    } });
    assert.ok(result.backupRetained, 'backup received a new event while moving');
    assert.equal(readFileSync(join(result.backupRetained, basename(src)), 'utf8'), updated);
  } finally { cleanup(dir); }
});

// 13. Symlink-like entries in the source dir are refused explicitly.
// ---------------------------------------------------------------------------
test('move refuses symlink entries in the source directory', async () => {
  const dir = caseDir('symlink');
  try {
    const sid = 's1';
    const cwdA = join(dir, 'ws-a');
    const cwdB = join(dir, 'ws-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const { ctx, locate } = makeCtx({ dir, sessionId: sid, cwdA, cwdB });
    const srcPath = locate({ id: sid, cwd: cwdA }).path;
    mkdirSync(dirname(srcPath), { recursive: true });
    writeFileSync(srcPath, `${headerLine(sid, cwdA)}\n{"seq":1}\n`, 'utf8');
    const linkDirent = {
      name: 'evil-link',
      isFile: () => false,
      isDirectory: () => false,
      isSymbolicLink: () => true,
    };
    const artifactDirent = {
      name: 'session.jsonl',
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    };
    const fs = {
      ...realFs(),
      readdir: async (p, opts) => {
        if (resolve(String(p)) === resolve(dirname(srcPath))) return [artifactDirent, linkDirent];
        return fsReaddir(p, opts);
      },
    };

    await assert.rejects(
      () => moveSessionToWorkspace(ctx, sid, 'wB', { fs }),
      /unsupported-entries|symlink|link/i,
    );
    assert.ok(existsSync(srcPath), 'source must be untouched');
    assert.equal(existsSync(locate({ id: sid, cwd: cwdB }).path), false);
  } finally {
    cleanup(dir);
  }
});
