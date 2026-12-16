import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('compareBuildIdentity distinguishes matched, version-label mismatch, build-id mismatch, and unknown', async () => {
  const { compareBuildIdentity } = await import('../src/core/build-identity.js');

  const matched = compareBuildIdentity({
    hostVersion: '2.2.10', hostBuildId: 'abcdef0123456789',
    clientVersion: '2.2.10', clientBuildId: 'abcdef0123456789',
  });
  assert.equal(matched.status, 'matched');
  assert.equal(matched.match, true);
  assert.equal(matched.action, 'none');

  // Host novo com cliente antigo (buildId diferente)
  const staleClient = compareBuildIdentity({
    hostVersion: '2.2.10', hostBuildId: 'abcdef0123456789',
    clientVersion: '2.2.9', clientBuildId: '0000000000000000',
  });
  assert.equal(staleClient.status, 'mismatch');
  assert.equal(staleClient.match, false);
  assert.equal(staleClient.reason, 'build-id-differs');
  assert.equal(staleClient.action, 'reload');

  // Arquivos iguais com rótulo de versão diferente
  const labelDiff = compareBuildIdentity({
    hostVersion: '2.2.10', hostBuildId: 'abcdef0123456789',
    clientVersion: '2.2.9', clientBuildId: 'abcdef0123456789',
  });
  assert.equal(labelDiff.status, 'mismatch');
  assert.equal(labelDiff.match, false);
  assert.equal(labelDiff.reason, 'version-label-differs');
  assert.equal(labelDiff.action, 'reload');

  // Ausência de ID (versão antiga) = unknown, nunca OK
  for (const pair of [
    { hostVersion: '2.1.0', hostBuildId: null, clientVersion: '2.2.10', clientBuildId: 'abcdef0123456789' },
    { hostVersion: '2.2.10', hostBuildId: 'abcdef0123456789', clientVersion: '2.1.0', clientBuildId: undefined },
    { hostVersion: null, hostBuildId: '', clientVersion: null, clientBuildId: '' },
  ]) {
    const unknown = compareBuildIdentity(pair);
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.match, false);
  }
});

for (const method of ['statSync', 'readFileSync']) test(`build identity retries a transient ENOENT at ${method} without dropping sources`, async t => {
  const { computeBuildIdentity } = await import('../src/core/build-identity.js');
  const root = mkdtempSync(join(tmpdir(), 'identity-race-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'package.json'), '{"version":"1"}');
  const target = join(root, 'src', 'entry.js');
  writeFileSync(target, 'export default 1;');
  const expected = computeBuildIdentity(root);
  const original = fs[method];
  let calls = 0;
  let code = 'ENOENT';
  try {
    fs[method] = (file, ...args) => {
      if (file === target && ++calls !== 2) throw Object.assign(new Error('synthetic race'), { code });
      return original(file, ...args);
    };
    syncBuiltinESMExports();
    assert.deepEqual(computeBuildIdentity(root), expected);
    assert.equal(calls, 2);
    assert.throws(() => computeBuildIdentity(root), { code: 'ENOENT' });
    assert.equal(calls, 4);
    code = 'EACCES';
    assert.throws(() => computeBuildIdentity(root), { code: 'EACCES' });
    assert.equal(calls, 5);
  } finally { fs[method] = original; syncBuiltinESMExports(); }
});

test('build identity tolerates checkout EOLs and ignores transient tooling directories, not source edits', async (t) => {
  const { computeBuildIdentity } = await import('../src/core/build-identity.js');
  const root = mkdtempSync(join(tmpdir(), 'spig-identity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'package.json'), '{"version":"0.0.0"}\n');
  const file = join(root, 'src', 'demo.js');
  writeFileSync(file, 'export const n = 42;\n');
  const before = computeBuildIdentity(root);
  writeFileSync(file, 'export const n = 42;\r\n');
  assert.deepEqual(computeBuildIdentity(root), before, 'same JS on LF and CRLF checkouts');
  const temp = join(root, 'src', '.demo.js.60344.b043aafb-7d78-4222-b79f-dd081e2c84d0.tmpdir');
  mkdirSync(temp);
  writeFileSync(join(temp, 'draft.js'), 'incomplete');
  assert.deepEqual(computeBuildIdentity(root), before, 'atomic write still pending');
  writeFileSync(file, 'export const n = 43;\n');
  assert.notEqual(computeBuildIdentity(root).buildId, before.buildId);
});

test('computeBuildIdentity is reproducible, excludes lib/client.js, and matches built lib/client.js', async () => {
  const { computeBuildIdentity } = await import('../src/core/build-identity.js');
  const a = computeBuildIdentity(ROOT);
  const b = computeBuildIdentity(ROOT);
  assert.deepEqual(a, b, 'identity must be deterministic');
  assert.match(a.buildId, /^[a-f0-9]{16}$/u);

  const clientSrc = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  let loaded;
  new Function('window', clientSrc)({
    __ModuleLoader__: { load(entry) { loaded = entry; } },
  });
  const mod = loaded.factory((spec) => {
    if (spec === 'react') return { createElement: () => null, useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (fn) => fn };
    throw new Error(`unexpected ${spec}`);
  });
  assert.equal(mod.version, a.version, 'client version matches host package.json');
  assert.equal(mod.buildId, a.buildId, 'client buildId matches host computeBuildIdentity');
});

test('verifyReleaseTarball accepts a coherent tarball and rejects a tampered client buildId', async (t) => {
  const { verifyReleaseTarball } = await import('../scripts/verify-release.mjs');
  const { computeBuildIdentity } = await import('../src/core/build-identity.js');
  const work = mkdtempSync(join(tmpdir(), 'spig-verify-rel-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Build a minimal valid package directory
  const pkgDir = join(work, 'package');
  mkdirSync(join(pkgDir, 'lib'), { recursive: true });
  mkdirSync(join(pkgDir, 'src'), { recursive: true });
  mkdirSync(join(pkgDir, 'components'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'spig-dsh-toolkit', version: '2.2.99' }));
  writeFileSync(join(pkgDir, 'lib', 'index.js'), 'export const name = "spig-dsh-toolkit";\n');
  writeFileSync(join(pkgDir, 'src', 'a.js'), 'export const x = 1;\n');
  writeFileSync(join(pkgDir, 'cordis.patch.yml'), 'plugins: {}\n');
  writeFileSync(join(pkgDir, 'subagent-presets.patch.yml'), 'plugins: {}\n');
  const id = computeBuildIdentity(pkgDir);

  const clientStub = (version, buildId) =>
    `window.__ModuleLoader__.load({ id: "spig-dsh-toolkit", factory: () => ({ name: "spig-dsh-toolkit", inject: [], apply() {}, version: ${JSON.stringify(version)}, buildId: ${JSON.stringify(buildId)} }) });\n`;

  writeFileSync(join(pkgDir, 'lib', 'client.js'), clientStub(id.version, id.buildId));
  // Windows `tar` reads a drive-letter path as a remote host: pack from inside
  // the work directory with relative names only.
  const goodTgz = join(work, 'good.tgz');
  execFileSync('tar', ['-czf', 'good.tgz', '-C', '.', 'package'], { cwd: work });

  const good = verifyReleaseTarball(goodTgz);
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.version, '2.2.99');
  assert.equal(good.buildId, id.buildId);
  assert.match(good.tgzSha256, /^[a-f0-9]{64}$/u);

  // Tamper lib/client.js buildId inside the tarball
  writeFileSync(join(pkgDir, 'lib', 'client.js'), clientStub(id.version, 'deadbeefdeadbeef'));
  const badTgz = join(work, 'bad.tgz');
  execFileSync('tar', ['-czf', 'bad.tgz', '-C', '.', 'package'], { cwd: work });

  const bad = verifyReleaseTarball(badTgz);
  assert.equal(bad.ok, false);
  assert.equal(bad.parity.status, 'mismatch');
});
