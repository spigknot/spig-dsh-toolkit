/**
 * CommandCode browser-login loopback listener for spig-dsh-toolkit.
 *
 * Scope: ONLY the real `/callback` HTTP listener. The host owns the login
 * controller: it generates the state, opens the Studio URL, validates the
 * delivered key against `GET {apiBase}/v1/whoami`, and persists the session.
 * This module never validates keys, never stores credentials, and never
 * performs external requests — Studio POSTs to loopback, the host reads the
 * result from `waitResult()`.
 *
 * Studied contract (no dependency): the installed
 * `@mars-sea/dsh-commandcode-provider` bundle (`src/login.ts`, itself
 * CLI-mirrored from `command-code login`):
 * - temporary server on `127.0.0.1`, first free port from 5959 (10 attempts);
 * - Studio URL `{studio}/studio/auth/cli?callback=http://localhost:{port}/callback&state={state}`;
 * - Studio POSTs credential JSON `{ apiKey, state, userId, userName, keyName }`;
 * - POST-only `/callback`, 10 KB body cap, JSON
 *   `{success:true}` / `{success:false,error}`, state-token equality as the
 *   anti-forgery check, `Connection: close`, CORS origin echoed only when
 *   allowlisted, denial branch checks state before settling.
 *
 * Hardenings applied here (production):
 * - binds `127.0.0.1` only — never `0.0.0.0`, `::` or `::1`;
 * - default origin allowlist is production-only (`https://commandcode.ai`);
 *   staging/localhost origins are dev/test-only via explicit injection;
 * - `Host` header must be loopback for the bound port (`127.0.0.1:{port}` or
 *   `localhost:{port}`) — DNS-rebinding fail-closed;
 * - `Origin` must be allowlisted and present — missing/foreign origins get
 *   403 without settling the attempt;
 * - `Content-Length` pre-check plus incremental 10 KB cap (mid-stream
 *   overflow destroys the socket, mirroring the CLI);
 * - strong state required (`createCommandCodeLoginState`, >= 16 base64url
 *   chars); comparison is constant-time;
 * - one-use: the first decisive callback settles and the listener closes;
 *   late callbacks get 410; stray/replayed requests never settle;
 * - the listener closes on every path (success, denial, timeout, cancel,
 *   dispose, bind/server error);
 * - denial `error_description` is never echoed (response, result, status and
 *   events all use fixed generic strings);
 * - status faces and `onEvent` payloads never carry `apiKey`, body, or
 *   `state` — only stable codes (`accepted`, `denied`, `rejected`, …) plus
 *   numeric HTTP codes.
 *
 * Immediate signatures agreed with the host (host implements the controller
 * and persists the session after whoami validation):
 * - `new CommandCodeLoginListener({ timeoutMs?, allowedOrigins?, studioBase?, onEvent? })`
 * - `await login.start({ state?, port?, startPort?, maxPortAttempts?, timeoutMs?, studioBase?, signal? })`
 *   → `{ port, callbackUrl, authUrl, state }` (status becomes `waiting`);
 * - `await login.waitResult()` → `{ ok:true, credentials }` or
 *   `{ ok:false, reason, error }` (never hangs: every path settles it);
 * - `login.cancel()`, `login.dispose()` (idempotent; a waiting attempt ends
 *   `failed`/`cancelled`), `login.status()`, `login.onStatusChange(fn)`.
 */
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  COMMANDCODE_LOGIN_ALLOWED_ORIGINS,
  COMMANDCODE_LOGIN_BODY_LIMIT_BYTES,
  COMMANDCODE_LOGIN_MAX_PORT_ATTEMPTS,
  COMMANDCODE_LOGIN_START_PORT,
  COMMANDCODE_LOGIN_TIMEOUT_MS,
  buildCommandCodeAuthUrl,
  parseLoginCallback,
} from './commandcode-provider.js';
import { randomToken } from './auth/pkce.js';

export {
  COMMANDCODE_LOGIN_ALLOWED_ORIGINS,
  COMMANDCODE_LOGIN_BODY_LIMIT_BYTES,
  COMMANDCODE_LOGIN_MAX_PORT_ATTEMPTS,
  COMMANDCODE_LOGIN_START_PORT,
  COMMANDCODE_LOGIN_TIMEOUT_MS,
};

/** Production bind host. Never widened: the callback carries credentials. */
export const COMMANDCODE_LOGIN_HOST = '127.0.0.1';
/** Callback path mirrored from the CLI (`http://localhost:{port}/callback`). */
export const COMMANDCODE_LOGIN_CALLBACK_PATH = '/callback';
/** Production Studio origin. The only default allowed callback origin. */
export const COMMANDCODE_LOGIN_PRODUCTION_ORIGIN = 'https://commandcode.ai';
/** Production default: exactly the Studio origin, nothing else. */
export const COMMANDCODE_LOGIN_PRODUCTION_ORIGINS = Object.freeze([COMMANDCODE_LOGIN_PRODUCTION_ORIGIN]);
/** Minimum state length (chars) for the anti-forgery token. */
export const COMMANDCODE_LOGIN_MIN_STATE_LENGTH = 16;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/** Strong anti-forgery token required for every attempt (32 random bytes). */
export function createCommandCodeLoginState(bytes = 32) {
  return randomToken(bytes);
}

/** Whether a value is acceptable as an attempt state (strong, base64url). */
export function isCommandCodeLoginState(value) {
  return typeof value === 'string'
    && value.length >= COMMANDCODE_LOGIN_MIN_STATE_LENGTH
    && value.length <= 256
    && /^[A-Za-z0-9_-]+$/u.test(value);
}

/** Constant-time state comparison (both sides must be strings). */
function stateEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** CORS origin echo: allowlisted origins only, otherwise no header. */
function corsAllowOrigin(origin, allowedOrigins) {
  return typeof origin === 'string' && allowedOrigins.includes(origin) ? origin : undefined;
}

function genericMessageFor(reason) {
  switch (reason) {
    case 'denied': return 'CommandCode login was denied.';
    case 'cancelled': return 'CommandCode login was cancelled.';
    case 'timeout': return 'CommandCode login timed out.';
    case 'port-unavailable': return 'CommandCode login could not bind a loopback port.';
    default: return 'CommandCode login failed.';
  }
}

/**
 * One browser-login callback listener. One instance serves one attempt;
 * starting twice (or after dispose) throws. The host drives cancel/timeout/
 * dispose and persists the session only after whoami validation.
 */
export class CommandCodeLoginListener {
  constructor(options = {}) {
    const origins = options.allowedOrigins ?? COMMANDCODE_LOGIN_PRODUCTION_ORIGINS;
    if (!Array.isArray(origins) || origins.length === 0 || !origins.every(isNonEmptyString)) {
      throw new Error('CommandCodeLoginListener: allowedOrigins must be a non-empty string array');
    }
    this.allowedOrigins = Object.freeze([...origins]);
    this.studioBase = options.studioBase;
    this.defaultTimeoutMs = options.timeoutMs ?? COMMANDCODE_LOGIN_TIMEOUT_MS;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : undefined;
    this.listeners = new Set();
    this.statusValue = { state: 'idle' };
    this.server = undefined;
    this.timer = undefined;
    this.settleWait = undefined;
    this.settledResult = undefined;
    this.settled = false;
    this.started = false;
    this.starting = undefined;
    this.cancelPending = false;
    this.disposed = false;
    this.expectedState = undefined;
    this.boundPort = undefined;
    this.attemptSignal = undefined;
    this.attemptAbort = undefined;
  }

  /** Current status face. Never contains apiKey, body, or state. */
  status() {
    return this.statusValue;
  }

  /** Subscribe to status transitions. Returns the disposer. */
  onStatusChange(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(type, extra) {
    if (this.onEvent === undefined) return;
    try {
      this.onEvent({ type, ...extra });
    } catch {
      // Host event hooks must never break the login attempt.
    }
  }

  setStatus(next) {
    this.statusValue = next;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A host status listener must never break the attempt.
      }
    }
  }

  /**
   * Bind `127.0.0.1` and publish the `waiting` status with the Studio URL.
   * The host opens `authUrl` in the browser. Resolves with
   * `{ port, callbackUrl, authUrl, state }`.
   */
  async start(startOptions = {}) {
    if (this.disposed) throw new Error('CommandCode login has been disposed.');
    if (this.started) throw new Error('CommandCode login has already started.');
    if (this.starting !== undefined) return this.starting;
    const attempt = this.bindAttempt(startOptions);
    this.starting = attempt;
    try {
      return await attempt;
    } finally {
      if (this.starting === attempt) this.starting = undefined;
    }
  }

  async bindAttempt(startOptions) {
    const { signal } = startOptions;
    if (signal?.aborted === true) {
      this.setStatus({ state: 'failed', reason: 'cancelled', message: genericMessageFor('cancelled') });
      this.settledResult = new Promise((resolve) => {
        this.settleWait = resolve;
      });
      const result = Object.freeze({ ok: false, reason: 'cancelled', error: genericMessageFor('cancelled') });
      this.settled = true;
      this.settleWait(result);
      this.started = true;
      throw new Error('CommandCode login was cancelled.');
    }
    let state = startOptions.state;
    if (state === undefined) {
      state = createCommandCodeLoginState();
    } else if (!isCommandCodeLoginState(state)) {
      throw new Error('CommandCode login requires a strong state token (see createCommandCodeLoginState).');
    }
    const timeoutMs = startOptions.timeoutMs ?? this.defaultTimeoutMs;
    const studioBase = startOptions.studioBase ?? this.studioBase;
    const explicitPort = startOptions.port;
    const startPort = startOptions.startPort ?? COMMANDCODE_LOGIN_START_PORT;
    const maxPortAttempts = startOptions.maxPortAttempts ?? COMMANDCODE_LOGIN_MAX_PORT_ATTEMPTS;
    this.cancelPending = false;
    this.expectedState = state;
    this.started = true;
    this.settledResult = new Promise((resolve) => {
      this.settleWait = resolve;
    });
    let port;
    try {
      port = explicitPort !== undefined
        ? await this.bindExplicitPort(explicitPort)
        : await this.findPort(startPort, maxPortAttempts);
    } catch (error) {
      this.teardown();
      const result = Object.freeze({ ok: false, reason: 'port-unavailable', error: genericMessageFor('port-unavailable') });
      this.settled = true;
      this.settleWait(result);
      this.setStatus({ state: 'failed', reason: 'port-unavailable', message: genericMessageFor('port-unavailable') });
      this.emit('bind-error', {});
      throw error instanceof Error ? error : new Error('CommandCode login could not bind a loopback port.');
    }
    this.boundPort = port;
    const callbackUrl = `http://localhost:${port}${COMMANDCODE_LOGIN_CALLBACK_PATH}`;
    if (this.disposed || this.cancelPending || signal?.aborted === true) {
      this.cancelPending = false;
      this.teardown();
      const result = Object.freeze({ ok: false, reason: 'cancelled', error: genericMessageFor('cancelled') });
      this.settled = true;
      this.settleWait(result);
      if (!this.disposed) {
        this.setStatus({ state: 'failed', reason: 'cancelled', message: genericMessageFor('cancelled') });
      }
      this.emit('cancel', {});
      return this.statusValue;
    }
    if (signal !== undefined) {
      this.attemptSignal = signal;
      this.attemptAbort = () => this.cancel();
      signal.addEventListener('abort', this.attemptAbort, { once: true });
    }
    this.setStatus({ state: 'waiting', port, callbackUrl });
    this.emit('listener-start', { port });
    this.timer = setTimeout(() => {
      if (this.settled || this.statusValue.state !== 'waiting') return;
      this.teardown();
      const result = Object.freeze({ ok: false, reason: 'timeout', error: genericMessageFor('timeout') });
      this.settled = true;
      this.settleWait(result);
      this.setStatus({ state: 'failed', reason: 'timeout', message: genericMessageFor('timeout') });
      this.emit('timeout', {});
    }, timeoutMs);
    this.timer.unref?.();
    const authUrl = buildCommandCodeAuthUrl({
      port,
      state,
      ...(studioBase === undefined ? {} : { studioBase }),
    });
    return { port, callbackUrl, authUrl, state };
  }

  /** Resolves with the callback outcome. Never hangs: every path settles it. */
  async waitResult() {
    if (!this.started || this.settleWait === undefined) throw new Error('CommandCode login has not started.');
    if (this.settled) return this.settledResult;
    return this.settledResult;
  }

  /** Cancel a waiting attempt. Terminal states are untouched. Idempotent. */
  cancel() {
    if (this.disposed) return;
    if (this.starting !== undefined) {
      this.cancelPending = true;
      return;
    }
    if (this.statusValue.state !== 'waiting' || this.settled) return;
    this.teardown();
    const result = Object.freeze({ ok: false, reason: 'cancelled', error: genericMessageFor('cancelled') });
    this.settled = true;
    this.settleWait(result);
    this.setStatus({ state: 'failed', reason: 'cancelled', message: genericMessageFor('cancelled') });
    this.emit('cancel', {});
  }

  /** Stop everything; a waiting attempt ends cancelled. Idempotent. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPending = false;
    const wasWaiting = this.statusValue.state === 'waiting' && !this.settled;
    this.teardown();
    if (wasWaiting) {
      const result = Object.freeze({ ok: false, reason: 'cancelled', error: genericMessageFor('cancelled') });
      this.settled = true;
      this.settleWait?.(result);
      this.setStatus({ state: 'failed', reason: 'cancelled', message: genericMessageFor('cancelled') });
    }
    this.emit('dispose', {});
  }

  async bindExplicitPort(port) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('CommandCode login could not bind a loopback port.');
    }
    return new Promise((resolve, reject) => {
      let binding = true;
      const server = createServer((request, response) => this.handleCallback(request, response));
      server.once('error', (error) => {
        if (this.server === server) this.server = undefined;
        try {
          server.close();
        } catch {
          // Ignore close errors on a failed bind.
        }
        if (binding) {
          binding = false;
          reject(error);
        } else {
          this.failListener('error');
        }
      });
      server.listen(port, COMMANDCODE_LOGIN_HOST, () => {
        if (!binding) return;
        binding = false;
        this.server = server;
        const address = server.address();
        resolve(typeof address === 'object' && address !== null ? address.port : port);
      });
    });
  }

  async findPort(startPort, maxPortAttempts) {
    if (!Number.isInteger(startPort) || startPort < 0 || startPort > 65535) {
      throw new Error('CommandCode login could not bind a loopback port.');
    }
    if (!Number.isInteger(maxPortAttempts) || maxPortAttempts < 1 || maxPortAttempts > 100) {
      throw new Error('CommandCode login could not bind a loopback port.');
    }
    // Port 0 means one ephemeral loopback bind (tests): no scanning.
    if (startPort === 0) return this.bindExplicitPort(0);
    let lastError;
    for (let index = 0; index < maxPortAttempts; index += 1) {
      const candidate = startPort + index;
      if (candidate > 65535) break;
      try {
        return await this.bindExplicitPort(candidate);
      } catch (error) {
        if (error?.code !== 'EADDRINUSE') throw error;
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('CommandCode login could not bind a loopback port.');
  }

  /** Whether a request arrives with a loopback Host for the bound port. */
  isLoopbackHost(hostHeader) {
    if (typeof hostHeader !== 'string' || this.boundPort === undefined) return false;
    const host = hostHeader.trim().toLowerCase();
    return host === `127.0.0.1:${this.boundPort}` || host === `localhost:${this.boundPort}`;
  }

  /** One request against the attempt's callback endpoint (CLI-mirrored). */
  handleCallback(request, response) {
    response.setHeader('Connection', 'close');
    response.setHeader('Content-Type', 'application/json');
    const origin = corsAllowOrigin(request.headers.origin, this.allowedOrigins);
    if (origin !== undefined) response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    const json = (code, body) => {
      // Explicit length: deterministic framing for a credential endpoint (no chunked ambiguity).
      const text = JSON.stringify(body);
      response.setHeader('Content-Length', Buffer.byteLength(text));
      response.writeHead(code);
      response.end(text);
    };
    if (request.method === 'OPTIONS') {
      if (origin === undefined) {
        this.emit('callback', { code: 403 });
        json(403, { success: false, error: 'Forbidden' });
        return;
      }
      response.writeHead(204);
      response.end();
      return;
    }
    const path = (request.url ?? '/').split('?')[0];
    if (path !== COMMANDCODE_LOGIN_CALLBACK_PATH) {
      this.emit('callback', { code: 404 });
      json(404, { success: false, error: 'Not found' });
      return;
    }
    if (this.settled) {
      this.emit('callback', { code: 410 });
      json(410, { success: false, error: 'Login attempt already settled' });
      return;
    }
    if (request.method !== 'POST') {
      this.emit('callback', { code: 405 });
      json(405, { success: false, error: 'Method not allowed. Use POST.' });
      return;
    }
    if (!this.isLoopbackHost(request.headers.host)) {
      this.emit('callback', { code: 403 });
      json(403, { success: false, error: 'Forbidden' });
      return;
    }
    if (origin === undefined) {
      this.emit('callback', { code: 403 });
      json(403, { success: false, error: 'Forbidden' });
      return;
    }
    const declared = Number(request.headers['content-length']);
    if (Number.isFinite(declared) && declared > COMMANDCODE_LOGIN_BODY_LIMIT_BYTES) {
      this.emit('callback', { code: 413 });
      json(413, { success: false, error: 'Body too large' });
      return;
    }
    let bodyBytes = 0;
    let body = '';
    request.on('data', (chunk) => {
      bodyBytes += chunk.length;
      if (bodyBytes > COMMANDCODE_LOGIN_BODY_LIMIT_BYTES) {
        try {
          request.destroy();
        } catch {
          // The socket is already gone; the attempt stays waiting.
        }
        return;
      }
      body += chunk.toString();
    });
    request.on('end', () => {
      if (request.destroyed || this.settled) return;
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        this.emit('callback', { code: 400 });
        json(400, { success: false, error: 'Invalid JSON' });
        return;
      }
      const verdict = parseLoginCallback(payload, this.expectedState);
      if (!verdict.ok) {
        if (verdict.status === 200) {
          // Decisive denial with a valid state: acknowledge the page
          // generically (HTTP 200) and settle the attempt as denied. The
          // upstream description is never echoed anywhere.
          const reason = verdict.reason === 'denied' ? 'denied' : 'error';
          json(200, { success: true });
          this.emit('callback', { code: 200 });
          this.settleFailure(reason);
          return;
        }
        // Stray or replayed requests must not kill the real attempt.
        this.emit('callback', { code: verdict.status });
        json(verdict.status, { success: false, error: verdict.error });
        return;
      }
      if (!stateEquals(verdict.credentials.state, this.expectedState)) {
        this.emit('callback', { code: 403 });
        json(403, { success: false, error: 'Invalid state token' });
        return;
      }
      const credentials = Object.freeze({
        apiKey: verdict.credentials.apiKey,
        state: verdict.credentials.state,
        userId: verdict.credentials.userId,
        userName: verdict.credentials.userName,
        keyName: verdict.credentials.keyName,
      });
      json(200, { success: true });
      this.emit('callback', { code: 200 });
      this.settleSuccess(credentials);
    });
    request.on('error', () => {
      // Transport noise on one request never settles the attempt.
    });
  }

  settleSuccess(credentials) {
    if (this.settled) return;
    this.closeCallback();
    const result = Object.freeze({ ok: true, credentials });
    this.settled = true;
    this.settleWait(result);
    this.setStatus({ state: 'success' });
    this.emit('close', {});
  }

  settleFailure(reason) {
    if (this.settled) return;
    this.teardown();
    const result = Object.freeze({ ok: false, reason, error: genericMessageFor(reason) });
    this.settled = true;
    this.settleWait(result);
    this.setStatus({ state: 'failed', reason, message: genericMessageFor(reason) });
    this.emit('close', {});
  }

  failListener(reason) {
    if (this.settled || this.statusValue.state !== 'waiting') return;
    this.teardown();
    const result = Object.freeze({ ok: false, reason, error: genericMessageFor(reason) });
    this.settled = true;
    this.settleWait?.(result);
    this.setStatus({ state: 'failed', reason, message: genericMessageFor(reason) });
    this.emit('close', {});
  }

  /** Close the loopback listener. Host-side validation runs on the host's own deadline. */
  closeCallback() {
    this.clearTimer();
    if (this.attemptSignal !== undefined && this.attemptAbort !== undefined) {
      try {
        this.attemptSignal.removeEventListener('abort', this.attemptAbort);
      } catch {
        // Listener already gone; teardown continues.
      }
      this.attemptSignal = undefined;
      this.attemptAbort = undefined;
    }
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      try {
        server.close();
        server.closeAllConnections();
      } catch {
        // "Not running" must never escape listener cleanup.
      }
    }
  }

  /** End the whole attempt: listener, timer, and abort wiring. */
  teardown() {
    this.closeCallback();
  }

  clearTimer() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
