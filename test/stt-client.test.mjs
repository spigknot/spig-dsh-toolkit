// Spig STT browser half without a browser: provider protocols, the WebSocket
// session, resampling and live text in the composer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const source = ['protocols', 'nemotron', 'session', 'capture', 'draft']
  .map((name) => readFileSync(new URL(`../src/client/stt/${name}.js`, import.meta.url), 'utf8')).join('\n');
const { createSttWindowSocket, STT_PROTOCOLS, createSttTurns, createSttSession, createSttResampler, createSttCapture, createSttDraft } = new Function(
  `${source}\nreturn { createSttWindowSocket, STT_PROTOCOLS, createSttTurns, createSttSession, createSttResampler, createSttCapture, createSttDraft };`)();

const credential = { scheme: 'temporary', value: 'tok/1+2' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Feed provider events and collect what the composer would be told. */
function transcribe(id, events, language = 'pt') {
  const handler = STT_PROTOCOLS[id].connect(credential, language), log = [];
  const turns = createSttTurns((text, final) => log.push(final ? `${text}|` : text));
  const out = { ready: () => log.push('READY'), done: () => log.push('DONE'), fail: (m) => log.push(`FAIL ${m}`), rotate: () => log.push('ROTATE'), text: turns.set };
  for (const event of events) event === 'END' ? handler.end() : handler.receive(event, out);
  return log;
}

test('credentials and options travel without headers', () => {
  const open = (id, language = 'pt', cred = credential) => {
    const { url, protocols } = STT_PROTOCOLS[id].open(cred, language);
    return { url: new URL(url), protocols };
  };
  const deepgram = open('deepgram');
  assert.deepEqual(deepgram.protocols, ['bearer', 'tok/1+2']);
  assert.deepEqual(open('deepgram', 'pt', { scheme: 'key', value: 'k' }).protocols, ['token', 'k']);
  assert.deepEqual(deepgram.url.searchParams.getAll('language'), ['pt-BR']);
  assert.equal(open('deepgram', 'multi').url.searchParams.get('language'), 'multi');
  assert.deepEqual(open('xai').protocols, ['xai-client-secret.tok/1+2']);
  assert.equal(open('xai', 'multi').url.searchParams.has('language'), false);
  assert.equal(open('assemblyai').url.searchParams.get('token'), 'tok/1+2');
  assert.equal(open('assemblyai', 'multi').url.searchParams.has('language_codes'), false);
  assert.equal(open('elevenlabs').url.searchParams.get('token'), 'tok/1+2');
  assert.equal(open('alibaba').url.searchParams.get('api_key'), 'tok/1+2');
  assert.equal(open('gemini').url.searchParams.get('key'), 'tok/1+2');
  assert.equal(open('muse').url.search, '');
  const hello = (id, language) => JSON.parse(STT_PROTOCOLS[id].connect(credential, language).hello);
  assert.equal(hello('muse', 'pt').authorization.accessToken, 'tok/1+2');
  assert.deepEqual(hello('muse', 'pt').languageBias, ['Portuguese']);
  assert.equal('languageBias' in hello('muse', 'multi'), false);
  assert.deepEqual(hello('gemini', 'pt').setup.inputAudioTranscription.languageCodes, ['pt-BR']);
  assert.match(hello('alibaba', 'pt').header.task_id, /^[0-9a-f]{32}$/);
});

test('audio and end frames follow each provider', () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const at = (id) => STT_PROTOCOLS[id].connect(credential, 'pt');
  for (const id of ['deepgram', 'assemblyai', 'xai', 'muse', 'alibaba']) assert.equal(at(id).audio(bytes), bytes);
  assert.deepEqual(JSON.parse(at('elevenlabs').audio(bytes)), { message_type: 'input_audio_chunk', audio_base_64: 'AQIDBA==', commit: false, sample_rate: 16000 });
  assert.deepEqual(JSON.parse(at('gemini').audio(bytes)), { realtimeInput: { audio: { data: 'AQIDBA==', mimeType: 'audio/pcm;rate=16000' } } });
  const end = (id) => JSON.parse(at(id).end()[0]);
  assert.equal(end('deepgram').type, 'CloseStream');
  assert.equal(end('assemblyai').type, 'Terminate');
  assert.equal(end('elevenlabs').commit, true);
  assert.equal(end('xai').type, 'audio.done');
  assert.equal(end('muse').type, 'endStream');
  assert.equal(end('gemini').realtimeInput.audioStreamEnd, true);
  const alibaba = at('alibaba');
  assert.equal(JSON.parse(alibaba.end()[0]).header.task_id, JSON.parse(alibaba.hello).header.task_id);
});

test('provider events become live text without duplicated finals', () => {
  const dg = (transcript, is_final) => ({ type: 'Results', is_final, channel: { alternatives: [{ transcript }] } });
  assert.deepEqual(transcribe('deepgram', [dg('olá', false), dg('', false), dg('olá mundo', true), dg('sim', false), { type: 'Metadata' }]),
    ['olá', 'olá mundo|', 'sim', 'DONE']);
  assert.deepEqual(transcribe('assemblyai', [{ type: 'Begin' }, { type: 'Turn', turn_order: 0, transcript: 'oi' },
    { type: 'Turn', turn_order: 0, transcript: 'Oi.', end_of_turn: true }, { type: 'Turn', turn_order: 0, transcript: 'Oi.', end_of_turn: true },
    { type: 'Error', error: 'Unauthorized' }]), ['READY', 'oi', 'Oi.|', 'FAIL Unauthorized']);
  assert.deepEqual(transcribe('elevenlabs', [{ message_type: 'session_started' }, { message_type: 'partial_transcript', text: 'a' },
    { message_type: 'committed_transcript', text: 'A.' }, { message_type: 'committed_transcript_with_timestamps', text: 'A.' }, 'END',
    { message_type: 'committed_transcript', text: '' }, { message_type: 'auth_error', error: 'x' }]), ['READY', 'a', 'A.|', '|', 'DONE', 'FAIL x']);
  // xAI restates the whole utterance in speech_final, after locking chunks.
  const xai = (text, is_final, speech_final) => ({ type: 'transcript.partial', text, is_final, speech_final });
  assert.deepEqual(transcribe('xai', [{ type: 'transcript.created' }, xai('um', false, false), xai('um dois', true, false), xai('três', false, false),
    xai('Um dois três.', true, true), { type: 'transcript.done', text: 'Um dois três.' }]), ['READY', 'um', 'um dois', 'um dois três', 'Um dois três.|', 'DONE']);
  assert.deepEqual(transcribe('alibaba', [{ header: { event: 'task-started' } },
    { header: { event: 'result-generated' }, payload: { output: { sentence: { text: 'oi', end_time: null } } } },
    { header: { event: 'result-generated' }, payload: { output: { sentence: { text: 'Oi.', sentence_end: true } } } },
    { header: { event: 'task-finished' } }]), ['READY', 'oi', 'Oi.|', 'DONE']);
  assert.deepEqual(transcribe('gemini', [{ setupComplete: {} }, { serverContent: { interimInputTranscription: { text: 'oi' } } },
    { serverContent: { inputTranscription: { text: 'Oi.' } } }, { goAway: {} }]), ['READY', 'oi', 'Oi.|', 'ROTATE']);
});

test('a Muse turn that opens before the previous one is final keeps the order', () => {
  assert.deepEqual(transcribe('muse', [{ sessionId: 's' }, { type: 'speechStart', turnId: 1 }, { type: 'transcript', transcript: 'um' },
    { type: 'speechEnd', turnId: 1 }, { type: 'speechStart', turnId: 2 }, { type: 'transcript', transcript: 'dois' },
    { type: 'speechComplete', turnId: 1, transcript: 'Um.' }, { type: 'speechComplete', turnId: 2, transcript: 'Dois.' }]),
  ['READY', 'um', 'um dois', 'Um.|', 'dois', 'Dois.|']);
});

test('resampling keeps duration and level and pads the last chunk', () => {
  for (const rate of [16000, 44100, 48000]) {
    const chunks = [];
    const resampler = createSttResampler(rate, 1600, (chunk) => chunks.push(chunk));
    const input = new Float32Array(rate).fill(0.5); // 1 s
    for (let i = 0; i < input.length; i += 128) resampler.write(input.subarray(i, i + 128));
    resampler.flush();
    assert.equal(chunks.length, 10, `${rate}`);
    assert.ok(chunks.flatMap((c) => [...c]).slice(0, 15990).every((v) => Math.abs(v - 16384) <= 1), `${rate}`);
  }
});

test('plain HTTP is reported before asking for a microphone', async (t) => {
  globalThis.isSecureContext = false;
  t.after(() => { delete globalThis.isSecureContext; });
  await assert.rejects(createSttCapture().start(() => {}, () => {}), { code: 'insecure' });
});

function sessionHarness(t, tickets = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [], log = [], asked = [];
  class FakeSocket {
    constructor(url, protocols) { Object.assign(this, { url, protocols, sent: [], bufferedAmount: 0, closed: false }); sockets.push(this); }
    send(frame) { this.sent.push(frame); }
    close() { this.closed = true; }
    message(value) { return this.onmessage({ data: JSON.stringify(value) }); }
  }
  const capture = { released: 0, start: async (onChunk, onError) => Object.assign(capture, { onChunk, onError }), stop: async () => { capture.released++; }, dispose: async () => { capture.released++; } };
  const session = createSttSession({
    capture, WebSocket: FakeSocket,
    getTicket: async (provider) => { asked.push(provider); return { provider: 'xai', language: 'pt', credential, ...tickets }; },
    onText: (text, final) => log.push(final ? `${text}|` : text), onState: (s) => log.push(`<${s}>`), onEnd: (e) => log.push(`END ${e?.code ?? 'ok'}`),
  });
  return { session, sockets, log, asked, capture };
}
const chunk = (n) => new Uint8Array([n]);

test('session: queue, live text and graceful stop', async (t) => {
  const { session, sockets, log, capture } = sessionHarness(t);
  session.start();
  await tick();
  capture.onChunk(chunk(1));
  sockets[0].onopen();
  assert.deepEqual(sockets[0].sent, []);
  await sockets[0].message({ type: 'transcript.created' });
  capture.onChunk(chunk(2));
  assert.deepEqual(sockets[0].sent, [chunk(1), chunk(2)]);
  await sockets[0].message({ type: 'transcript.partial', text: 'oi' });
  await session.stop();
  assert.equal(sockets[0].sent.at(-1), '{"type":"audio.done"}');
  await sockets[0].message({ type: 'transcript.partial', text: 'Oi, tudo bem?', is_final: true, speech_final: true });
  await sockets[0].message({ type: 'transcript.done', text: 'Oi, tudo bem?' });
  assert.deepEqual(log, ['<connecting>', '<recording>', 'oi', '<finishing>', 'Oi, tudo bem?|', 'END ok']);
  assert.ok(capture.released > 0 && sockets[0].closed);
});

test('session: a drop reconnects to the same provider and replays queued audio', async (t) => {
  const { session, sockets, log, asked, capture } = sessionHarness(t);
  session.start();
  await tick();
  await sockets[0].message({ type: 'transcript.created' });
  await sockets[0].message({ type: 'transcript.partial', text: 'primeira' });
  sockets[0].onclose({ reason: '' });
  capture.onChunk(chunk(7));
  t.mock.timers.tick(500);
  await tick();
  await sockets[1].message({ type: 'transcript.created' });
  assert.deepEqual(sockets[1].sent, [chunk(7)]);
  assert.deepEqual(asked, [undefined, 'xai']);
  assert.deepEqual(log, ['<connecting>', '<recording>', 'primeira', 'primeira|', '<reconnecting>', '<recording>']);
  session.abort();
});

test('session: a connection that never becomes ready fails once, without retries', async (t) => {
  const { session, sockets, log } = sessionHarness(t);
  session.start();
  await tick();
  sockets[0].onclose({ reason: 'bad key' });
  t.mock.timers.tick(60_000);
  await tick();
  assert.equal(sockets.length, 1);
  assert.deepEqual(log, ['<connecting>', 'END connection']);
});

test('session: retries are bounded', async (t) => {
  const { session, sockets, log } = sessionHarness(t);
  session.start();
  await tick();
  await sockets[0].message({ type: 'transcript.created' });
  for (let i = 0; i < 20 && !log.at(-1).startsWith('END'); i++) {
    sockets.at(-1).onclose({ reason: '' });
    t.mock.timers.tick(7000);
    await tick();
  }
  assert.equal(log.at(-1), 'END lost');
  assert.equal(sockets.length, 8);
});

test('session: Muse drops late audio; Gemini ends with paced silence', async (t) => {
  const muse = sessionHarness(t, { provider: 'muse' });
  muse.session.start();
  await tick();
  muse.capture.onChunk(chunk(1));
  muse.sockets[0].onopen();
  await muse.sockets[0].message({ sessionId: 's' });
  muse.capture.onChunk(chunk(2));
  assert.deepEqual(muse.sockets[0].sent.slice(1), [chunk(2)]);
  muse.session.abort();
  t.mock.timers.reset();

  const gemini = sessionHarness(t, { provider: 'gemini' });
  gemini.session.start();
  await tick();
  gemini.sockets[0].onopen();
  // Gemini sends its JSON in binary frames.
  await gemini.sockets[0].onmessage({ data: new TextEncoder().encode('{"setupComplete":{}}').buffer });
  await gemini.session.stop();
  for (let i = 0; i < 20; i++) t.mock.timers.tick(100);
  const frames = gemini.sockets[0].sent.slice(1).map((frame) => JSON.parse(frame).realtimeInput);
  assert.equal(frames.filter((frame) => frame.audio).length, 20);
  assert.equal(frames.at(-1).audioStreamEnd, true);
  t.mock.timers.tick(3000);
  assert.equal(gemini.log.at(-1), 'END ok');
});

/** Local server double: each request waits until the test answers it. */
function windowHarness() {
  const requests = [], messages = [];
  const socket = createSttWindowSocket((wav, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
    requests.push({ seconds: (wav.length - 44) / 32000, signal, wav, async answer(text) { resolve(text); await tick(); }, async fail(code) { reject(Object.assign(new Error('x'), { code })); await tick(); } });
  }));
  socket.onmessage = ({ data }) => messages.push(JSON.parse(data));
  // 100 ms chunks: loud unless asked for silence.
  const speak = (chunks, level = 9000) => { for (let i = 0; i < chunks; i++) socket.send(new Uint8Array(new Int16Array(1600).fill(level).buffer)); };
  return { socket, requests, messages, speak };
}

test('nemotron: drafts run one at a time and stopping refines the whole window', async () => {
  const { socket, requests, messages, speak } = windowHarness();
  speak(9);
  assert.equal(requests.length, 0);
  speak(1);
  speak(20);
  assert.deepEqual(requests.map((r) => r.seconds), [1]);
  assert.equal(new TextDecoder().decode(requests[0].wav.subarray(0, 4)), 'RIFF');
  await requests[0].answer('Bom');
  assert.deepEqual(requests.map((r) => r.seconds), [1, 3]);
  speak(5);
  socket.send('end');
  await tick();
  // The running draft is dropped: the refined pass covers all the audio.
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(requests[2].seconds, 3.5);
  await requests[2].answer('Bom dia.');
  assert.deepEqual(messages, [{ turn: 0, text: 'Bom', final: false }, { turn: 0, text: 'Bom dia.', final: true }, { finished: true }]);
});

test('nemotron: a 30 s window closes in the quietest moment without losing audio', async () => {
  const { socket, requests, messages, speak } = windowHarness();
  speak(270);
  speak(1, 0);
  speak(29);
  await tick();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].seconds, 27.1);
  await requests[1].answer('Primeira.');
  assert.equal(requests[2].seconds, 2.9);
  await requests[2].answer('segunda');
  socket.send('end');
  await requests[3].answer('Segunda.');
  assert.deepEqual(messages.filter((m) => m.final).map((m) => m.text), ['Primeira.', 'Segunda.']);
  assert.equal(messages.at(-1).finished, true);
});

test('nemotron: a failed refinement is retried once, then reported', async () => {
  const { socket, requests, messages, speak } = windowHarness();
  speak(5);
  socket.send('end');
  await requests[0].fail('stt/unreachable');
  assert.equal(requests.length, 2);
  await requests[1].fail('stt/unreachable');
  assert.equal(messages[0].code, 'stt/unreachable');
  socket.close();
  assert.equal(requests.length, 2);
});

test('nemotron: the session waits for a slow refinement', async (t) => {
  const answers = [];
  const original = STT_PROTOCOLS.nemotron.socket;
  STT_PROTOCOLS.nemotron.socket = () => createSttWindowSocket(() => new Promise((resolve) => answers.push(resolve)));
  t.after(() => { STT_PROTOCOLS.nemotron.socket = original; });
  const { session, capture, log } = sessionHarness(t, { provider: 'nemotron', credential: null });
  session.start();
  await tick();
  for (let i = 0; i < 10; i++) capture.onChunk(new Uint8Array(3200));
  answers[0]('rascunho');
  await tick();
  await session.stop();
  t.mock.timers.tick(40_000);
  answers[1]('Texto final.');
  await tick();
  assert.deepEqual(log, ['<connecting>', '<recording>', 'rascunho', '<finishing>', 'Texto final.|', 'END ok']);
});

/** Editor double with the composer's revision-guarded span semantics. */
function editor(text = '', caret = text.length) {
  const state = { text, start: caret, end: caret, rev: 1, frozen: false };
  const input = () => ({ draft: state.text, draftRev: state.rev });
  const actions = {
    captureInsertion: () => ({ start: state.start, end: state.end, draftRev: state.rev }),
    insertText(value, span) {
      if (state.frozen || span.draftRev !== state.rev) return false;
      state.text = state.text.slice(0, span.start) + value + state.text.slice(span.end);
      state.start = state.end = span.start + value.length;
      state.rev++;
      return true;
    },
  };
  const type = (at, removed, value) => {
    state.text = state.text.slice(0, at) + value + state.text.slice(at + removed);
    state.start = state.end = at + value.length;
    state.rev++;
  };
  return { state, type, draft: createSttDraft(actions, input) };
}

test('draft: provisional text is replaced in place, with spacing', () => {
  const { state, draft } = editor('Nota:');
  draft.update('bom', false);
  assert.equal(state.text, 'Nota: bom');
  draft.update('bom dia', false);
  draft.update('Bom dia.', true);
  draft.update('tudo', false);
  draft.update('Tudo bem?', true);
  assert.equal(state.text, 'Nota: Bom dia. Tudo bem?');
  const middle = editor('antes depois', 6);
  middle.draft.update('meio', false);
  middle.draft.update('no meio', true);
  assert.equal(middle.state.text, 'antes no meio depois');
});

test('draft: edits elsewhere move the live text; edits inside it are kept', () => {
  const outside = editor('abc');
  outside.draft.update('um', false);
  outside.type(0, 0, 'XX ');
  outside.draft.update('um dois', false);
  assert.equal(outside.state.text, 'XX abc um dois');
  outside.type(outside.state.text.length, 0, ' fim');
  outside.draft.update('Um dois três', true);
  assert.equal(outside.state.text, 'XX abc Um dois três fim');

  const inside = editor();
  inside.draft.update('casa azul', false);
  inside.type(0, 4, 'Mesa');
  inside.draft.update('casa azul grande', false);
  inside.draft.update('Casa azul grande.', true);
  assert.equal(inside.state.text, 'Mesa azul grande.');
  inside.draft.update('fim', true);
  assert.equal(inside.state.text, 'Mesa azul grande. fim');
});

test('draft: a selection is replaced once, and disposed drafts write nothing', () => {
  const { state, draft } = editor('trocar isto');
  Object.assign(state, { start: 7, end: 11 });
  draft.update('aquilo', true);
  assert.equal(state.text, 'trocar aquilo');
  draft.dispose();
  draft.update('tarde demais', true);
  assert.equal(state.text, 'trocar aquilo');
});
