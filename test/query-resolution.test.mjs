import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const name = '@deepseek-ai/dsh-session-query';

test('a failed local fallback preserves the original loader diagnostic', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'query-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'query.mjs');
  await cp('src/core/session-query-library.js', file);
  const dep = join(dir, 'node_modules', name);
  await mkdir(dep, { recursive: true });
  await writeFile(join(dep, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.js' }));
  await writeFile(join(dep, 'index.js'), `import './missing.mjs';`);
  const { loadSessionQueryLibrary } = await import(pathToFileURL(file));
  const original = Object.assign(new Error(`Cannot find package '${name}' imported from external config`), { code: 'ERR_MODULE_NOT_FOUND' });
  await assert.rejects(loadSessionQueryLibrary({ import: async () => { throw original; } }), error => error === original);
  assert.equal(original.cause?.code, 'ERR_MODULE_NOT_FOUND');
  assert.match(original.cause.message, /missing\.mjs/);
});
for (const [id, install] of [['session-search', 'installSessionSearch'], ['archive-manager', 'installArchiveManager']]) {
  test(`${id}: external config cannot hide query library available from plugin scope`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'query-scope-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await cp('src', join(dir, 'src'), { recursive: true });
    const dep = join(dir, 'node_modules', name);
    await mkdir(dep, { recursive: true });
    await writeFile(join(dep, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.js' }));
    await writeFile(join(dep, 'index.js'), 'export function buildSessionEventRecords() { return []; }');
    const module = await import(pathToFileURL(join(dir, 'src/components', id, 'runtime.js')));
    const routes = [];
    const services = { sessionQuery: { filterSessions: async () => [], observeSession: async () => ({ events: [] }) }, workspaceRegistry: { list: () => [] },
      connection: { fetch: { register(route) { routes.push(route.path); return () => {}; } } } };
    const ctx = { get: key => services[key], effect(fn) { fn(); }, loader: { async import(key) {
      assert.equal(key, name);
      throw Object.assign(new Error(`Cannot find package '${key}' imported from external config`), { code: 'ERR_MODULE_NOT_FOUND' });
    } } };
    await module[install](ctx, { trashPath: join(dir, 'trash.json') });
    assert.ok(routes.includes(id === 'session-search' ? '/api/spig-search.scanSession' : '/api/spig-archive.capabilities'));
    ctx.loader.import = async key => {
      throw Object.assign(new Error(`Cannot find module "${key}" imported from external config`), { code: 'ERR_MODULE_NOT_FOUND' });
    };
    routes.length = 0;
    await module[install](ctx, { trashPath: join(dir, 'trash.json') });
    assert.ok(routes.includes(id === 'session-search' ? '/api/spig-search.scanSession' : '/api/spig-archive.capabilities'));
    const broken = join(dep, 'broken.mjs');
    await writeFile(broken, `import './missing-internal.mjs';`);
    let original;
    ctx.loader.import = async () => {
      try { return await import(pathToFileURL(broken)); }
      catch (error) { original = error; throw error; }
    };
    await assert.rejects(module[install](ctx), error => error === original && error.code === 'ERR_MODULE_NOT_FOUND');
    ctx.loader.import = async () => { throw new Error('module initialization failed'); };
    await assert.rejects(module[install](ctx), /module initialization failed/);
  });
}
