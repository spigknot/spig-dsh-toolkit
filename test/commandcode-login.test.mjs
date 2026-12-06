/** Offline contract for the CommandCode loopback login listener.
 *
 * No external traffic: every test drives a real HTTP server on an ephemeral
 * loopback port (`127.0.0.1:0`) plus raw `node:net` sockets for hostile
 * `Host`/`Origin`/body control. The host owns validation + persistence; here
 * the fakes stop at `waitResult()` and assert the listener half only.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import {
  COMMANDCODE_LOGIN_ALLOWED_ORIGINS,
  COMMANDCODE_LOGIN_BODY_LIMIT_BYTES,
  COMMANDCODE_LOGIN_CALLBACK_PATH,
  COMMANDCODE_LOGIN_HOST,
  COMMANDCODE_LOGIN_MAX_PORT_ATTEMPTS,
  COMMANDCODE_LOGIN_PRODUCTION_ORIGIN,
  COMMANDCODE_LOGIN_PRODUCTION_ORIGINS,
  COMMANDCODE_LOGIN_START_PORT,
  COMMANDCODE_LOGIN_TIMEOUT_MS,
  CommandCodeLoginListener,
  createCommandCodeLoginState,
  isCommandCodeLoginState,
} from '../components/subscriptions/lib/commandcode-login.js';

const ORIGIN = COMMANDCODE_LOGIN_PRODUCTION_ORIGIN;

function validCredentials(state, tag = 'ok') {
  return {
    apiKey: `user_logintest_${tag}_abcdef`,
    state,
    userId: `u-${tag}`,
    userName: `Ada ${tag}`,
    keyName: `dev-${tag}`,
  };
}

async function withLogin(startOptions, fn) {
  const events = [];
  const login = new CommandCodeLoginListener({ onEvent: (event) => events.push(event) });
  try {
    const bound = await login.start({ port: 0, ...startOptions });
    return await fn(login, bound, events);
  } finally {
    login.dispose();
  }
}

function postCallback(port, payload, { origin = ORIGIN, host } = {}) {
  return fetch(`http://127.0.0.1:${port}${COMMANDCODE_LOGIN_CALLBACK_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // null means "send no Origin header at all" (fail-closed servers must 403).
      ...(origin === undefined || origin === null ? {} : { Origin: origin }),
      ...(host === undefined ? {} : { Host: host }),
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

async function readJson(response) {
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: JSON.parse(text), text };
}

/** Raw HTTP over loopback for full Host/Origin control (undici owns Host otherwise). */
function rawRequest(port, { method = 'POST', path = COMMANDCODE_LOGIN_CALLBACK_PATH, host, origin, body = '', extraHeaders = [] } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sock = connect(port, '127.0.0.1', () => {
      const head = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${host}`,
        'Connection: close',
        ...origin === undefined ? [] : [`Origin: ${origin}`],
        ...extraHeaders,
        `Content-Length: ${Buffer.byteLength(body)}`,
        '',
        '',
      ].join('\r\n');
      sock.write(head + body);
    });
    sock.on('data', (chunk) => chunks.push(chunk));
    sock.on('error', reject);
    sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    setTimeout(() => {
      sock.destroy();
      resolve(`${Buffer.concat(chunks).toString('utf8')}<client-timeout>`);
    }, 3000).unref?.();
  });
}

function rawStatus(raw) {
  return Number(raw.split(' ')[1]);
}

function rawBody(raw) {
  const index = raw.indexOf('\r\n\r\n');
  return index === -1 ? '' : raw.slice(index + 4).replace(/<client-timeout>$/, '');
}

describe('commandcode-login: production confinement constants', () => {
  it('pins 127.0.0.1, CLI-mirrored callback path/body cap/ports/timeout', () => {
    assert.equal(COMMANDCODE_LOGIN_HOST, '127.0.0.1');
    assert.equal(COMMANDCODE_LOGIN_CALLBACK_PATH, '/callback');
    assert.equal(COMMANDCODE_LOGIN_BODY_LIMIT_BYTES, 10_000);
    assert.equal(COMMANDCODE_LOGIN_START_PORT, 5959);
    assert.equal(COMMANDCODE_LOGIN_MAX_PORT_ATTEMPTS, 10);
    assert.equal(COMMANDCODE_LOGIN_TIMEOUT_MS, 120_000);
  });

  it('defaults to the production Studio origin only', () => {
    assert.deepEqual([...COMMANDCODE_LOGIN_PRODUCTION_ORIGINS], ['https://commandcode.ai']);
    assert.ok(COMMANDCODE_LOGIN_ALLOWED_ORIGINS.includes('https://commandcode.ai'));
  });

  it('mints strong states and rejects weak ones', () => {
    const state = createCommandCodeLoginState();
    assert.equal(isCommandCodeLoginState(state), true);
    for (const weak of ['', 'short', 'has space in it!!!!', 'a'.repeat(15), 42, undefined, null]) {
      assert.equal(isCommandCodeLoginState(weak), false);
    }
  });
});

describe('commandcode-login: success path (host validates/persists afterwards)', () => {
  it('serves one decisive POST, settles credentials, then closes the listener', async () => {
    await withLogin({}, async (login, bound) => {
      assert.match(bound.callbackUrl, new RegExp(`^http://localhost:${bound.port}/callback$`));
      assert.ok(bound.authUrl.includes(`/studio/auth/cli?callback=${encodeURIComponent(bound.callbackUrl)}`));
      assert.ok(bound.authUrl.includes(`state=${encodeURIComponent(bound.state)}`));
      assert.deepEqual(login.status(), { state: 'waiting', port: bound.port, callbackUrl: bound.callbackUrl });

      const response = await readJson(await postCallback(bound.port, validCredentials(bound.state)));
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { success: true });

      const result = await login.waitResult();
      assert.equal(result.ok, true);
      assert.deepEqual(result.credentials, validCredentials(bound.state));
      assert.deepEqual(login.status(), { state: 'success' });
      // Idempotent for a host that awaits twice.
      assert.equal(await login.waitResult(), result);

      // One-use: the listener is gone (refused) or explicitly settled (410).
      try {
        const late = await readJson(await postCallback(bound.port, validCredentials(bound.state)));
        assert.equal(late.status, 410);
        assert.deepEqual(late.body, { success: false, error: 'Login attempt already settled' });
      } catch (error) {
        assert.match(String(error?.cause?.code ?? error?.code ?? error), /ECONNREFUSED/u);
      }
    });
  });

  it('accepts a localhost Host header on the loopback bind', async () => {
    await withLogin({}, async (login, bound) => {
      const raw = await rawRequest(bound.port, {
        host: `localhost:${bound.port}`,
        origin: ORIGIN,
        body: JSON.stringify(validCredentials(bound.state, 'local')),
      });
      assert.equal(rawStatus(raw), 200);
      assert.deepEqual(JSON.parse(rawBody(raw)), { success: true });
      const result = await login.waitResult();
      assert.equal(result.ok, true);
      assert.equal(result.credentials.userId, 'u-local');
    });
  });

  it('answers CORS preflight for the Studio origin only', async () => {
    await withLogin({}, async (login, bound) => {
      const preflight = await fetch(`http://127.0.0.1:${bound.port}${COMMANDCODE_LOGIN_CALLBACK_PATH}`, {
        method: 'OPTIONS',
        headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), ORIGIN);
      const evil = await fetch(`http://127.0.0.1:${bound.port}${COMMANDCODE_LOGIN_CALLBACK_PATH}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
      });
      assert.equal(evil.status, 403);
      assert.deepEqual(login.status().state, 'waiting');
    });
  });
});

describe('commandcode-login: hostile requests never settle the attempt', () => {
  it('rejects state mismatches and stays waiting for the real callback', async () => {
    await withLogin({}, async (login, bound) => {
      const bad = await readJson(await postCallback(bound.port, validCredentials('wrong-state-value-000000000000000000', 'x')));
      assert.equal(bad.status, 403);
      assert.deepEqual(bad.body, { success: false, error: 'Invalid state token' });
      assert.equal(login.status().state, 'waiting');
      const good = await readJson(await postCallback(bound.port, validCredentials(bound.state)));
      assert.equal(good.status, 200);
      assert.equal((await login.waitResult()).ok, true);
    });
  });

  it('rejects foreign/missing origins and foreign hosts (DNS-rebinding fail-closed)', async () => {
    await withLogin({}, async (login, bound) => {
      const evilOrigin = await readJson(await postCallback(bound.port, validCredentials(bound.state), { origin: 'https://evil.example' }));
      assert.equal(evilOrigin.status, 403);
      const noOrigin = await readJson(await postCallback(bound.port, validCredentials(bound.state), { origin: null }));
      assert.equal(noOrigin.status, 403);
      const evilHost = await rawRequest(bound.port, {
        host: 'evil.example',
        origin: ORIGIN,
        body: JSON.stringify(validCredentials(bound.state)),
      });
      assert.equal(rawStatus(evilHost), 403);
      assert.deepEqual(JSON.parse(rawBody(evilHost)), { success: false, error: 'Forbidden' });
      assert.equal(login.status().state, 'waiting');
      const good = await readJson(await postCallback(bound.port, validCredentials(bound.state)));
      assert.equal(good.status, 200);
      assert.equal((await login.waitResult()).ok, true);
    });
  });

  it('rejects wrong method/path, oversize bodies, bad JSON and missing fields', async () => {
    await withLogin({}, async (login, bound) => {
      const get = await fetch(`http://127.0.0.1:${bound.port}${COMMANDCODE_LOGIN_CALLBACK_PATH}`, { headers: { Origin: ORIGIN } });
      assert.equal(get.status, 405);
      const badPath = await fetch(`http://127.0.0.1:${bound.port}/nope`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(badPath.status, 404);
      const badJson = await readJson(await postCallback(bound.port, '{not json'));
      assert.equal(badJson.status, 400);
      assert.deepEqual(badJson.body, { success: false, error: 'Invalid JSON' });
      const missing = await readJson(await postCallback(bound.port, { apiKey: 'user_k', state: bound.state }));
      assert.equal(missing.status, 400);
      assert.deepEqual(missing.body, { success: false, error: 'Missing required fields' });
      const big = await readJson(await postCallback(bound.port, { pad: 'x'.repeat(COMMANDCODE_LOGIN_BODY_LIMIT_BYTES + 1), ...validCredentials(bound.state) }));
      assert.equal(big.status, 413);
      assert.deepEqual(big.body, { success: false, error: 'Body too large' });
      assert.equal(login.status().state, 'waiting');
      const good = await readJson(await postCallback(bound.port, validCredentials(bound.state)));
      assert.equal(good.status, 200);
      assert.equal((await login.waitResult()).ok, true);
    });
  });

  it('destroys mid-stream overflows and stays waiting', async () => {
    await withLogin({}, async (login, bound) => {
      const raw = await new Promise((resolve, reject) => {
        const chunks = [];
        const sock = connect(bound.port, '127.0.0.1', () => {
          sock.write(
            `POST ${COMMANDCODE_LOGIN_CALLBACK_PATH} HTTP/1.1\r\n`
            + `Host: 127.0.0.1:${bound.port}\r\n`
            + `Origin: ${ORIGIN}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n`
            + `{"apiKey":"user_drip","state":"${bound.state}",`
            + `"pad":"${'x'.repeat(COMMANDCODE_LOGIN_BODY_LIMIT_BYTES + 512)}"}`,
          );
        });
        sock.on('data', (chunk) => chunks.push(chunk));
        sock.on('error', reject);
        sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
        setTimeout(() => {
          sock.destroy();
          resolve(`${Buffer.concat(chunks).toString('utf8')}<client-timeout>`);
        }, 3000).unref?.();
      });
      // No HTTP response: the socket is destroyed past the 10 KB cap.
      assert.ok(!raw.startsWith('HTTP/1.1 200'), `unexpected response: ${raw.slice(0, 60)}`);
      assert.equal(login.status().state, 'waiting');
      const good = await readJson(await postCallback(bound.port, validCredentials(bound.state)));
      assert.equal(good.status, 200);
      assert.equal((await login.waitResult()).ok, true);
    });
  });
});

describe('commandcode-login: denials settle generically without echoing the page', () => {
  it('access_denied resolves denied with a fixed error (no error_description echo)', async () => {
    await withLogin({}, async (login, bound) => {
      const response = await readJson(await postCallback(bound.port, {
        error: 'access_denied',
        error_description: '<leak-marker>',
        state: bound.state,
      }));
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { success: true });
      const result = await login.waitResult();
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'denied');
      assert.ok(!String(result.error).includes('<leak-marker>'));
      assert.deepEqual(login.status(), { state: 'failed', reason: 'denied', message: result.error });
    });
  });

  it('denials with a bad state never settle the attempt', async () => {
    await withLogin({}, async (login, bound) => {
      const response = await readJson(await postCallback(bound.port, {
        error: 'access_denied',
        state: 'wrong-state-value-000000000000000000',
      }));
      assert.equal(response.status, 403);
      assert.equal(login.status().state, 'waiting');
      const good = await readJson(await postCallback(bound.port, validCredentials(bound.state)));
      assert.equal(good.status, 200);
      assert.equal((await login.waitResult()).ok, true);
    });
  });
});

describe('commandcode-login: timeout, cancel, dispose and abort (host-driven)', () => {
  it('times out a waiting attempt and closes the listener', async () => {
    const events = [];
    const login = new CommandCodeLoginListener({ onEvent: (event) => events.push(event) });
    try {
      const bound = await login.start({ port: 0, timeoutMs: 40 });
      const result = await login.waitResult();
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'timeout');
      assert.deepEqual(login.status(), { state: 'failed', reason: 'timeout', message: result.error });
      assert.ok(events.some((event) => event.type === 'timeout'));
      await assert.rejects(fetch(`http://127.0.0.1:${bound.port}${COMMANDCODE_LOGIN_CALLBACK_PATH}`));
    } finally {
      login.dispose();
    }
  });

  it('cancel ends waiting as cancelled; terminal states are untouched and cancel is idempotent', async () => {
    await withLogin({}, async (login, bound) => {
      login.cancel();
      login.cancel();
      const result = await login.waitResult();
      assert.deepEqual(result, { ok: false, reason: 'cancelled', error: 'CommandCode login was cancelled.' });
      assert.deepEqual(login.status(), { state: 'failed', reason: 'cancelled', message: result.error });
      await assert.rejects(fetch(`http://127.0.0.1:${bound.port}${COMMANDCODE_LOGIN_CALLBACK_PATH}`));
      login.cancel();
      assert.equal((await login.waitResult()).reason, 'cancelled');
    });
  });

  it('cancel on idle is a no-op and dispose is idempotent; start after dispose throws', async () => {
    const login = new CommandCodeLoginListener();
    login.cancel();
    login.dispose();
    login.dispose();
    await assert.rejects(() => login.start({ port: 0 }), /disposed/u);
    await assert.rejects(() => login.waitResult(), /not started/u);
  });

  it('an aborted signal cancels the wait', async () => {
    const controller = new AbortController();
    const login = new CommandCodeLoginListener();
    try {
      const bound = await login.start({ port: 0, signal: controller.signal, timeoutMs: 5000 });
      assert.equal(login.status().state, 'waiting');
      controller.abort();
      const result = await login.waitResult();
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'cancelled');
      assert.deepEqual(login.status(), { state: 'failed', reason: 'cancelled', message: result.error });
      assert.ok(bound.port > 0);
    } finally {
      login.dispose();
    }
  });

  it('a pre-aborted signal fails fast without binding', async () => {
    const controller = new AbortController();
    controller.abort();
    const login = new CommandCodeLoginListener();
    try {
      await assert.rejects(() => login.start({ port: 0, signal: controller.signal }), /cancelled/u);
      assert.equal((await login.waitResult()).reason, 'cancelled');
    } finally {
      login.dispose();
    }
  });

  it('weak supplied states throw fail-closed and allow retry', async () => {
    const login = new CommandCodeLoginListener();
    try {
      await assert.rejects(() => login.start({ port: 0, state: 'short' }), /strong state/u);
      const bound = await login.start({ port: 0 });
      assert.equal(isCommandCodeLoginState(bound.state), true);
      assert.equal(login.status().state, 'waiting');
    } finally {
      login.dispose();
    }
  });
});

describe('commandcode-login: never echo body, secret or state', () => {
  it('keeps events, statuses and rejections free of secrets across hostile inputs', async () => {
    const events = [];
    const login = new CommandCodeLoginListener({ onEvent: (event) => events.push(event) });
    try {
      const bound = await login.start({ port: 0 });
      const secretKey = 'user_SUPERSECRET_zzz999';
      const secretBody = JSON.stringify({ apiKey: secretKey, state: 'wrong-state-value-000000000000000000', userId: 'u', userName: 'n', keyName: 'k' });
      await rawRequest(bound.port, { host: 'evil.example', origin: 'https://evil.example', body: secretBody });
      await rawRequest(bound.port, {
        host: `127.0.0.1:${bound.port}`,
        origin: ORIGIN,
        body: JSON.stringify({ apiKey: secretKey, state: 'wrong-state-value-000000000000000000', userId: 'u', userName: 'n', keyName: 'k' }),
      });
      await postCallback(bound.port, { pad: `prefix-${secretKey}-suffix`.padEnd(COMMANDCODE_LOGIN_BODY_LIMIT_BYTES + 8, 'x') });
      const dump = JSON.stringify({ events, status: login.status() });
      assert.ok(!dump.includes(secretKey), 'events/status must never carry the body secret');
      assert.ok(!dump.includes(bound.state), 'events/status must never carry the state token');
      const good = await readJson(await postCallback(bound.port, validCredentials(bound.state)));
      assert.equal(good.status, 200);
      assert.ok(!good.text.includes(bound.state));
      const statusDump = JSON.stringify(login.status());
      assert.ok(!statusDump.includes(secretKey));
      assert.ok(!statusDump.includes(bound.state));
      assert.ok(!statusDump.includes(validCredentials(bound.state).apiKey));
    } finally {
      login.dispose();
    }
  });
});
