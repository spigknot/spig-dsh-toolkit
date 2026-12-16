import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { revealDirectoryInSystem, openAuthorizedWorkspaceFolder } from '../src/components/archive-manager/explorer.js';

const workspaceRegistry = { list: () => [{ id: 'w', path: '/example' }] };
function openWith(spawner, platform = 'linux') {
  return openAuthorizedWorkspaceFolder({ workspaceId: 'w', workspaceRegistry,
    reveal: path => revealDirectoryInSystem(path, { nativeModule: {}, platform, spawner }) });
}

test('missing folder opener: handle asynchronous ENOENT and offer the authorized path', async () => {
  const child = new EventEmitter();
  const result = openWith((cmd, args) => {
    assert.deepEqual([cmd, args], ['xdg-open', ['/example']]);
    return child;
  });
  assert.ok(child.listenerCount('error') > 0, 'error listener must precede the next tick');
  child.emit('error', Object.assign(Error('no binary'), { code: 'ENOENT' }));
  assert.deepEqual(await result, { workspaceId: 'w', path: '/example', opened: false, via: 'unavailable' });
});

test('a launched xdg-open may still reject the request', async () => {
  for (const code of [0, 3, null]) {
    const child = new EventEmitter();
    const result = openWith(() => child);
    child.emit('spawn');
    child.emit('exit', code, code === null ? 'SIGTERM' : null);
    assert.equal((await result).opened, code === 0);
  }
});

test('launching Explorer is not confirmation that the window opened', async () => {
  const child = new EventEmitter();
  const result = openWith(() => child, 'win32');
  child.emit('spawn');
  const reply = await result;
  assert.equal(reply.via, 'spawn');
  assert.equal(reply.requested, true);
  assert.equal(reply.opened, false);
});
