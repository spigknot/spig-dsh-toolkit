/**
 * Regressions for audit bugs 02/19 (auth token CAS):
 *
 * 02 — A refresh that started before a logout (or before a fresh login)
 *      used to save its result unconditionally: the logged-out account was
 *      resurrected, or the new login was overwritten by the stale refresh.
 * 19 — The permanent-failure cleanup compared refresh tokens and THEN
 *      deleted in a separate step, so a login landing between the check
 *      and the delete was removed by the old failure.
 *
 * The fix is a per-account compare-and-swap executed inside the store's
 * real write lock (`serialize(path, ...)` in auth/store.js): the refresh
 * result (or the permanent-failure removal) only lands while the stored
 * credential is still the exact session the refresh attempted.
 *
 * Offline only: tmp auth files, deferred fake refreshes, no profile data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  accountKeyOf,
  deleteAccountSession,
  deleteAccountSessionIfCurrent,
  getAccountSession,
  listAccounts,
  replaceAccountSession,
  resolveAccountKey,
  saveAccountSession,
} from '../components/subscriptions/lib/auth/store.js';
import { AccountTokenManager } from '../components/subscriptions/lib/providers/accounts.js';
import { TokenManager } from '../components/subscriptions/lib/providers/common.js';

const bundle = readFileSync(new URL('../components/subscriptions/lib/index.js', import.meta.url), 'utf8');
const PROVIDER = 'claude';

for (const implementation of ['standalone', 'host']) test(`refresh across mounts is scoped to storage, provider, account and generation: ${implementation}`, async () => {
  const extract = name => bundle.slice(bundle.indexOf(`var ${name} = class`), bundle.indexOf('\n};', bundle.indexOf(`var ${name} = class`)) + 3);
  const Manager = implementation === 'standalone' ? AccountTokenManager : new Function('isDeepStrictEqual',
    `${extract('TokenManager')}\n${extract('AccountTokenManager')}\nreturn AccountTokenManager;`)((await import('node:util')).isDeepStrictEqual);
  const gate = deferred();
  let calls = 0, generation = 'old';
  const io = { get: async () => session(generation, 0), save: async () => {} };
  const make = (provider = 'one', storage = io) => new Manager({ provider, io: storage, makeOptions: () => ({
    preemptMs: 0, isPermanent: () => false, refresh: async value => { calls++; await gate.promise; return value; },
  }) });
  const requests = [make().session('a'), make().session('a'), make().session('b'), make('two').session('a'), make('one', { ...io }).session('a')];
  await new Promise(resolve => setImmediate(resolve));
  const before = calls;
  generation = 'new';
  requests.push(make().session('a'));
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const results = await Promise.all(requests);
  assert.equal(before, 4);
  assert.equal(calls, 5);
  assert.equal(results.at(-1).accessToken, 'access-new');
  await make().session('a');
  assert.equal(calls, 6, 'completed flights are not cached');
});

function tmpAuth(t) {
  const dir = mkdtempSync(join(tmpdir(), 'spig-auth-cas-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'auth.json');
}

function session(tag, expiresAt = Date.now() + 3_600_000) {
  return {
    accessToken: `access-${tag}`,
    refreshToken: `refresh-${tag}`,
    expiresAt,
    emailAddress: 'ada@example.com',
  };
}

function managerFor(path, refresh) {
  return new AccountTokenManager({
    provider: PROVIDER,
    displayName: 'Claude',
    makeOptions: () => ({
      preemptMs: 60_000,
      isPermanent: (error) => error?.permanent === true,
      refresh,
    }),
    io: {
      list: () => listAccounts(PROVIDER, path),
      get: (account) => getAccountSession(PROVIDER, account, path),
      save: (account, value) => saveAccountSession(PROVIDER, account, value, path),
      remove: (account) => deleteAccountSession(PROVIDER, account, path),
      resolve: (account) => resolveAccountKey(PROVIDER, account, path),
      replace: (account, expected, value) => replaceAccountSession(PROVIDER, account, expected, value, path),
      removeIfCurrent: (account, expected) => deleteAccountSessionIfCurrent(PROVIDER, account, expected, path),
    },
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function seedLogin(path, value) {
  const key = accountKeyOf(PROVIDER, value);
  await saveAccountSession(PROVIDER, key, value, path);
  return key;
}

test('bug02: logout during an in-flight refresh is not undone by the refresh result', async (t) => {
  const path = tmpAuth(t);
  const gate = deferred();
  const gen1 = session('gen1', Date.now() - 1_000); // already expired -> refresh
  const key = await seedLogin(path, gen1);
  const started = deferred();
  const atm = managerFor(path, async () => { started.resolve(); return gate.promise; });

  const pending = atm.session(key, true);
  // Let the refresh actually start spending the old refresh token.
  await started.promise;
  await deleteAccountSession(PROVIDER, key, path); // user logs out mid-refresh
  gate.resolve(session('gen1-refreshed'));

  await assert.rejects(pending, (error) => error.code === 'MISSING_CREDENTIAL');
  assert.equal(await getAccountSession(PROVIDER, key, path), undefined,
    'a refresh completing after logout must not resurrect the account');
});

test('bug02: fresh login during an in-flight refresh is not overwritten by the stale result', async (t) => {
  const path = tmpAuth(t);
  const gate = deferred();
  const gen1 = session('gen1', Date.now() - 1_000);
  const key = await seedLogin(path, gen1);
  const started = deferred();
  const atm = managerFor(path, async () => { started.resolve(); return gate.promise; });

  const pending = atm.session(key, true);
  await started.promise;
  const gen2 = session('gen2');
  await saveAccountSession(PROVIDER, key, gen2, path); // fresh login lands mid-refresh
  gate.resolve(session('gen1-refreshed'));

  const served = await pending;
  const stored = await getAccountSession(PROVIDER, key, path);
  assert.equal(stored.refreshToken, 'refresh-gen2', 'new login must survive the stale refresh');
  assert.equal(served.refreshToken, 'refresh-gen2', 'caller is served the winning stored session');
});

test('bug19: permanent refresh failure does not delete a login that landed during the refresh', async (t) => {
  const path = tmpAuth(t);
  const gate = deferred();
  const gen1 = session('gen1', Date.now() - 1_000);
  const key = await seedLogin(path, gen1);
  const started = deferred();
  const atm = managerFor(path, async () => { started.resolve(); return gate.promise; });

  const pending = atm.session(key, true);
  await started.promise;
  const gen2 = session('gen2');
  await saveAccountSession(PROVIDER, key, gen2, path); // re-login while refresh is failing
  gate.reject(Object.assign(new Error('revoked'), { permanent: true }));

  const served = await pending;
  assert.equal(served.refreshToken, 'refresh-gen2');
  assert.equal((await getAccountSession(PROVIDER, key, path))?.refreshToken, 'refresh-gen2',
    'the stale permanent failure must not log out the fresh login');
});

test('normal refresh still persists and is returned when nothing intervenes', async (t) => {
  const path = tmpAuth(t);
  const gen1 = session('gen1', Date.now() - 1_000);
  const key = await seedLogin(path, gen1);
  const next = session('gen1-refreshed');
  const atm = managerFor(path, async () => next);

  const served = await atm.session(key, true);
  assert.equal(served.refreshToken, 'refresh-gen1-refreshed');
  assert.equal((await getAccountSession(PROVIDER, key, path))?.refreshToken, 'refresh-gen1-refreshed');
});

test('permanent failure with no intervening login still deletes the dead session', async (t) => {
  const path = tmpAuth(t);
  const gen1 = session('gen1', Date.now() - 1_000);
  const key = await seedLogin(path, gen1);
  const atm = managerFor(path, async () => { throw Object.assign(new Error('revoked'), { permanent: true }); });

  await assert.rejects(atm.session(key, true), (error) => error.code === 'INVALID_CREDENTIAL');
  assert.equal(await getAccountSession(PROVIDER, key, path), undefined);
});

test('store CAS: replaceAccountSession only lands over the expected session', async (t) => {
  const path = tmpAuth(t);
  const gen1 = session('gen1');
  const key = await seedLogin(path, gen1);
  const gen2 = session('gen2');

  assert.equal(await replaceAccountSession(PROVIDER, key, session('other'), gen2, path), false,
    'stale expected session must not replace');
  assert.equal((await getAccountSession(PROVIDER, key, path))?.refreshToken, 'refresh-gen1');

  assert.equal(await replaceAccountSession(PROVIDER, key, gen1, gen2, path), true);
  assert.equal((await getAccountSession(PROVIDER, key, path))?.refreshToken, 'refresh-gen2');

  // After a logout the old generation matches nothing.
  await deleteAccountSession(PROVIDER, key, path);
  assert.equal(await replaceAccountSession(PROVIDER, key, gen2, session('gen3'), path), false);
  assert.equal(await getAccountSession(PROVIDER, key, path), undefined);
});

test('store CAS: deleteAccountSessionIfCurrent only removes the expected session', async (t) => {
  const path = tmpAuth(t);
  const gen1 = session('gen1');
  const key = await seedLogin(path, gen1);

  assert.equal(await deleteAccountSessionIfCurrent(PROVIDER, key, session('other'), path), false);
  assert.equal((await getAccountSession(PROVIDER, key, path))?.refreshToken, 'refresh-gen1',
    'a newer login must survive a conditional delete aimed at the old session');

  assert.equal(await deleteAccountSessionIfCurrent(PROVIDER, key, gen1, path), true);
  assert.equal(await getAccountSession(PROVIDER, key, path), undefined);
});

test('bundled auth/store region executes the same CAS semantics', async (t) => {
  const path = tmpAuth(t);
  const marker = '//#region src/auth/store.ts';
  const start = bundle.indexOf(marker);
  assert.notEqual(start, -1, 'bundle auth/store region must exist');
  const end = bundle.indexOf('//#endregion', start);
  const region = bundle.slice(start + marker.length, end);
  const { createHash } = await import('node:crypto');
  const fs = await import('node:fs/promises');
  const pathMod = await import('node:path');
  const { createParseMemo, createSharedReader } = await import('../components/subscriptions/lib/shared-read.js');
  const bundled = new Function(
    'createHash', 'decodeJwtPayload', 'chmod', 'mkdir', 'readFile', 'rename', 'rm', 'writeFile', 'dirname', 'dshHomePath', 'parseJsonText', 'createParseMemo', 'createSharedReader',
    `${region}\nreturn { saveAccountSession, replaceAccountSession, deleteAccountSessionIfCurrent, getAccountSession, accountKeyOf };`,
  )(createHash, () => undefined, fs.chmod, fs.mkdir, fs.readFile, fs.rename, fs.rm, fs.writeFile, pathMod.dirname, () => path, JSON.parse, createParseMemo, createSharedReader);

  const gen1 = session('gen1');
  const key = bundled.accountKeyOf(PROVIDER, gen1);
  await bundled.saveAccountSession(PROVIDER, key, gen1, path);
  const gen2 = session('gen2');
  assert.equal(await bundled.replaceAccountSession(PROVIDER, key, session('other'), gen2, path), false);
  assert.equal(await bundled.replaceAccountSession(PROVIDER, key, gen1, gen2, path), true);
  assert.equal((await bundled.getAccountSession(PROVIDER, key, path))?.refreshToken, 'refresh-gen2');
  // Lookups in flight while a login is replaced: a call made after the write sees it.
  const early = Array.from({ length: 50 }, () => bundled.getAccountSession(PROVIDER, key, path));
  await bundled.saveAccountSession(PROVIDER, key, session('gen2b'), path);
  const late = await Promise.all(Array.from({ length: 50 }, () => bundled.getAccountSession(PROVIDER, key, path)));
  assert.ok(late.every((s) => s.refreshToken === 'refresh-gen2b'), 'no lookup after the write returns the old token');
  await Promise.all(early);
  late[0].accessToken = 'changed-by-caller';
  assert.equal((await bundled.getAccountSession(PROVIDER, key, path)).accessToken, 'access-gen2b', 'callers get their own copy');
  await bundled.saveAccountSession(PROVIDER, key, gen2, path);
  assert.equal(await bundled.deleteAccountSessionIfCurrent(PROVIDER, key, gen1, path), false,
    'stale conditional delete must not remove the replacement');
  assert.equal(await bundled.deleteAccountSessionIfCurrent(PROVIDER, key, gen2, path), true);
  assert.equal(await bundled.getAccountSession(PROVIDER, key, path), undefined, 'a logout is visible at once');
});

test('bug02b: logout during a preemptive refresh is not masked by the transient fallback', async (t) => {
  const path = tmpAuth(t);
  const gate = deferred();
  // Still valid (30s left) but inside the preempt window -> refresh runs.
  const gen1 = session('gen1', Date.now() + 30_000);
  const key = await seedLogin(path, gen1);
  const started = deferred();
  const atm = managerFor(path, async () => { started.resolve(); return gate.promise; });

  const pending = atm.session(key);
  await started.promise;
  await deleteAccountSession(PROVIDER, key, path); // logout mid-refresh
  gate.reject(new Error('network down')); // transient, not permanent

  await assert.rejects(pending, (error) => error.code === 'MISSING_CREDENTIAL',
    'the still-valid old token must not be served after logout');
  assert.equal(await getAccountSession(PROVIDER, key, path), undefined);
});

test('bug02b: login change during a preemptive refresh wins over the transient fallback', async (t) => {
  const path = tmpAuth(t);
  const gate = deferred();
  const gen1 = session('gen1', Date.now() + 30_000);
  const key = await seedLogin(path, gen1);
  const started = deferred();
  const atm = managerFor(path, async () => { started.resolve(); return gate.promise; });

  const pending = atm.session(key);
  await started.promise;
  const gen2 = session('gen2');
  await saveAccountSession(PROVIDER, key, gen2, path);
  gate.reject(new Error('network down'));

  const served = await pending;
  assert.equal(served.refreshToken, 'refresh-gen2',
    'transient fallback must serve the winning login, not the stale session');
});

test('bug02b: a session removed before the refresh re-read is never spent', async () => {
  const sess = session('gen1', Date.now() - 1_000);
  let loads = 0;
  let refreshCalls = 0;
  const tm = new TokenManager({
    displayName: 'Fixture',
    preemptMs: 60_000,
    isPermanent: () => false,
    load: async () => { loads += 1; return loads === 1 ? sess : undefined; },
    refresh: async () => { refreshCalls += 1; return session('gen1-refreshed'); },
    save: async () => {},
    remove: async () => {},
  });

  await assert.rejects(tm.session(true), (error) => error.code === 'MISSING_CREDENTIAL');
  assert.equal(refreshCalls, 0, 'doRefresh must not spend a refresh token after the second load comes back empty');
});

test('bug02c: a reused frozen error carries no session and leaks no generation across flights', async (t) => {
  const path = tmpAuth(t);
  const genA = session('genA', Date.now() - 1_000);
  const key = await seedLogin(path, genA);
  // One shared error instance thrown by both flights (frozen between
  // them): tagging it with a flight's attempted session would leak that
  // generation — and the credential itself — into every later flight.
  const shared = Object.assign(new Error('revoked'), { permanent: true });
  const started = deferred();
  const release = deferred();
  const atm = managerFor(path, async () => { started.resolve(); await release.promise; throw shared; });

  // Flight 1 spends genA; a fresh login (genB) lands while it fails.
  const first = atm.session(key, true);
  await started.promise;
  const genB = session('genB');
  await saveAccountSession(PROVIDER, key, genB, path);
  release.resolve();
  const served = await first;
  assert.equal(served.refreshToken, 'refresh-genB',
    'permanent failure of the stale flight must serve the fresh login, not delete it');
  Object.freeze(shared);

  // Flight 2 spends genB and fails with the SAME error object: its own
  // attempted generation is genB, so the dead session is removed.
  await assert.rejects(atm.session(key, true), (error) => {
    assert.equal(error.code, 'INVALID_CREDENTIAL');
    assert.equal('attemptedSession' in error, false, 'no session may be attached to thrown errors');
    assert.ok(!String(error.message).includes('refresh-genB'), 'error text must not contain credential material');
    return true;
  });
  assert.equal(await getAccountSession(PROVIDER, key, path), undefined,
    'second flight removed its own generation despite the reused error');
  assert.equal('attemptedSession' in shared, false, 'the shared provider error was never tagged');
});

test('store CAS: same credential triple with swapped metadata is a different generation', async (t) => {
  const path = tmpAuth(t);
  const meta1 = { ...session('gen1'), account: 'Label One' };
  const key = await seedLogin(path, meta1);

  const swapped = { ...meta1, account: 'Label Two' };
  assert.equal(await replaceAccountSession(PROVIDER, key, swapped, session('gen2'), path), false,
    'identical tokens but different metadata must not CAS-match the stored generation');
  assert.equal((await getAccountSession(PROVIDER, key, path))?.account, 'Label One');
});

test('bundle carries the same auth CAS (host executes index.js, not the standalone)', () => {
  assert.match(bundle, /async function replaceAccountSession\(provider, account, expected, session, path = authFilePath\(\)\)/u);
  assert.match(bundle, /async function deleteAccountSessionIfCurrent\(provider, account, expected, path = authFilePath\(\)\)/u);
  assert.match(bundle, /this\.options\.replace\(attempted, next\)/u);
  assert.match(bundle, /this\.options\.removeIfCurrent\(attempted\)/u);
  assert.match(bundle, /replace: \(account, expected, session\) => replaceAccountSession\(provider, account, expected, session\)/u);
  assert.match(bundle, /removeIfCurrent: \(account, expected\) => deleteAccountSessionIfCurrent\(provider, account, expected\)/u);
  assert.match(bundle, /function sameStoredSession\(a, b\)/u);
  assert.doesNotMatch(bundle, /sessionFingerprint/u, 'no JSON fingerprint of stored secrets');
  assert.doesNotMatch(bundle, /tagAttempted|attemptedSession/u, 'no session is ever tagged onto a thrown error');
  assert.match(bundle, /flight\.attempted/u, 'the shared flight object carries the attempted generation');
  assert.match(bundle, /flight\.permanent \?\?= this\.resolvePermanentFailure\(error, attempted\)/u,
    'permanent post-processing is memoized once per flight');
});
