/**
 * One dictation: a microphone capture feeding one provider WebSocket at a time.
 *
 * Capture starts with the click (iOS requires the gesture), and audio is queued
 * until the provider confirms the session. An established connection that drops
 * is reopened with a fresh ticket; a connection that never became ready fails
 * at once, because that is a key, plan or network problem the user must see.
 *
 * `onText(text, final)`: `text` replaces the previous non-final text.
 * `onState("connecting" | "recording" | "reconnecting" | "finishing")`.
 * `onEnd(error | null)` runs exactly once.
 */
const STT_MAX_QUEUE = 80; // 8 s
const STT_MAX_RETRIES = 7;
const STT_MAX_BUFFERED = 1024 * 1024;

function sttError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function createSttSession({ capture, getTicket, onText, onState, onEnd, WebSocket = globalThis.WebSocket }) {
  let state = "connecting", ended = false, stopping = false;
  let socket = null, protocol = null, handler = null, providerId, ready = false, everReady = false;
  let queue = [], retries = 0, rotateDue = false, endSent = false;
  const timers = { connect: 0, retry: 0, rotate: 0, pace: 0, idle: 0, cap: 0 };
  const clear = (...names) => { for (const name of names) { clearTimeout(timers[name]); timers[name] = 0; } };
  const after = (name, ms, run) => { clear(name); timers[name] = setTimeout(run, ms); };
  const setState = (next) => { if (state !== next && !ended) { state = next; onState(next); } };

  const turns = createSttTurns((text, final) => {
    if (text) retries = 0;
    onText(text, final);
    if (final && rotateDue) rotate();
  });

  function detach() {
    const old = socket;
    socket = null;
    ready = false;
    clear("connect", "rotate");
    if (!old) return;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try { old.close(); } catch {}
  }

  function finish(error = null, { discard = false } = {}) {
    if (ended) return;
    detach();
    clear(...Object.keys(timers));
    if (!discard) turns.commit();
    ended = true;
    queue = [];
    void capture.dispose();
    onEnd(error);
  }

  function send(limit) {
    let sent = 0;
    while (ready && queue.length > 0 && sent < limit && socket.bufferedAmount < STT_MAX_BUFFERED) {
      socket.send(handler.audio(queue.shift()));
      sent++;
    }
  }

  /** After stop: drain the queue, add trailing silence, then close the stream. */
  function drainAndEnd() {
    if (ended || !ready || endSent) return;
    send(protocol.paced ? 2 : Infinity);
    if (queue.length > 0) { after("pace", 100, drainAndEnd); return; }
    let silence = protocol.tailSilence ?? 0;
    const close = () => {
      if (ended || !ready) return;
      if (silence-- > 0) {
        socket.send(handler.audio(new Uint8Array(STT_CHUNK_SAMPLES * 2)));
        after("pace", 100, close);
        return;
      }
      endSent = true;
      for (const frame of handler.end()) socket.send(frame);
      if (!protocol.finishMs) after("idle", 3000, () => finish());
      after("cap", protocol.finishMs ?? 10_000, () => finish());
    };
    close();
  }

  function disconnected(reason) {
    if (ended) return;
    const wasReady = ready;
    detach();
    if (stopping && (endSent || everReady)) { finish(); return; }
    if (!wasReady && !everReady) { finish(sttError("connection", reason)); return; }
    if (retries >= STT_MAX_RETRIES) { finish(sttError("lost", reason)); return; }
    turns.commit();
    setState("reconnecting");
    after("retry", Math.min(500 * 2 ** retries++, 7000), () => void connect());
  }

  /** Planned renewal of a session the provider limits in time. */
  function rotate() {
    if (ended || stopping || !socket) return;
    rotateDue = false;
    turns.commit();
    detach();
    setState("reconnecting");
    void connect();
  }

  async function connect() {
    let ticket;
    try {
      ticket = await getTicket(providerId);
    } catch (error) {
      if (ended) return;
      if (everReady && error?.code === "stt/unreachable") disconnected(error.message);
      else finish(error);
      return;
    }
    if (ended) return;
    providerId = ticket.provider;
    protocol = STT_PROTOCOLS[providerId];
    if (!protocol) { finish(sttError("connection", `unsupported provider ${providerId}`)); return; }
    let current;
    try {
      if (protocol.socket) current = protocol.socket();
      else {
        const { url, protocols } = protocol.open(ticket.credential, ticket.language);
        current = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
      }
    } catch {
      // Never surface the constructor message: it can quote the URL or token.
      finish(sttError("connection", ""));
      return;
    }
    socket = current;
    current.binaryType = "arraybuffer";
    handler = protocol.connect(ticket.credential, ticket.language);
    const active = handler;
    const out = {
      ready() {
        if (ready || current !== socket) return;
        ready = everReady = true;
        clear("connect");
        if (protocol.replay === false) queue = [];
        if (protocol.rotateAfterMs) after("rotate", protocol.rotateAfterMs, () => { rotateDue = true; });
        if (stopping) drainAndEnd();
        else { setState("recording"); send(protocol.paced ? 2 : Infinity); }
      },
      text(id, text, final) {
        turns.set(id, text, final);
        if (endSent && !ended && !protocol.finishMs) after("idle", 3000, () => finish());
      },
      done() { if (endSent) finish(); },
      fail(message, code = "provider") { finish(sttError(code, String(message ?? ""))); },
      rotate,
    };
    after("connect", 20_000, () => { if (current === socket) disconnected("timeout"); });
    current.onopen = () => {
      if (active.hello) current.send(active.hello);
      if (active.readyOnOpen) out.ready();
    };
    current.onmessage = async ({ data }) => {
      let message;
      try {
        // Gemini answers with binary frames that carry JSON.
        message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
      } catch { return; }
      if (current === socket && !ended && message !== null) active.receive(message, out);
    };
    current.onclose = (event) => { if (current === socket) disconnected(event?.reason ?? ""); };
  }

  function onChunk(bytes) {
    if (ended || (stopping && endSent)) return;
    queue.push(bytes);
    if (queue.length > STT_MAX_QUEUE) queue.shift();
    if (ready && !stopping) send(protocol.paced ? 2 : Infinity);
  }

  return {
    get state() { return state; },
    start() {
      onState(state);
      capture.start(onChunk, (error) => finish(error)).catch((error) => finish(error));
      void connect();
    },
    /** Stop listening and wait for the provider's last words. */
    async stop() {
      if (ended || stopping) return;
      stopping = true;
      setState("finishing");
      after("cap", 25_000, () => finish());
      await capture.stop();
      if (ended) return;
      if (!everReady && queue.length === 0) { finish(); return; }
      if (ready) drainAndEnd();
      else if (timers.retry) finish();
    },
    /** Drop everything now, without waiting for or writing more text. */
    abort() { finish(null, { discard: true }); },
  };
}
