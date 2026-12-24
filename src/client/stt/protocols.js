/**
 * Wire protocol of each live STT provider, as pure data in / data out.
 *
 * `open(credential, language)` → `{ url, protocols }` (browsers cannot send
 * headers, so the credential travels in the query, subprotocol or first frame).
 * `connect(credential, language)` → per-connection handler:
 *   - `hello`: first text frame, if any;
 *   - `readyOnOpen`: audio may start as soon as the socket opens;
 *   - `audio(bytes)`: frame for one PCM16 LE 16 kHz mono chunk;
 *   - `end()`: frames that close the audio stream;
 *   - `receive(message, out)`: maps one JSON event to
 *     `out.ready()`, `out.text(turnId, text, final)`, `out.done()`, `out.fail(text)`.
 * `socket()` replaces the WebSocket for a provider that has none, and
 * `finishMs` lets its last answer take longer than a live socket's.
 * `replay: false` drops audio captured while disconnected; `paced` limits how
 * fast queued audio may be sent; `tailSilence` is the silence sent before `end`.
 */
const STT_SAMPLE_RATE = 16000;
const STT_CHUNK_SAMPLES = 1600; // 100 ms

const STT_LANGUAGE_CODES = {
  deepgram: { pt: "pt-BR", en: "en", es: "es", multi: "multi" },
  muse: { pt: "Portuguese", en: "English", es: "Spanish" },
  gemini: { pt: "pt-BR", en: "en-US", es: "es-419" },
};

function sttBase64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

function sttUrl(base, params) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) if (value !== undefined) query.append(name, String(value));
  return `${base}?${query}`;
}

const sttSingleLanguage = (language) => language === "multi" ? undefined : language;
const sttRaw = (bytes) => bytes;

const STT_PROTOCOLS = {
  deepgram: {
    open: (credential, language) => ({
      url: sttUrl("wss://api.deepgram.com/v1/listen", {
        model: "nova-3", language: STT_LANGUAGE_CODES.deepgram[language], smart_format: false, numerals: false, punctuate: true,
        encoding: "linear16", sample_rate: STT_SAMPLE_RATE, channels: 1, interim_results: true, endpointing: 900,
      }),
      protocols: [credential.scheme === "temporary" ? "bearer" : "token", credential.value],
    }),
    connect() {
      let turn = 0;
      return {
        readyOnOpen: true, audio: sttRaw, end: () => [JSON.stringify({ type: "CloseStream" })],
        receive(message, out) {
          if (message.type === "Results") {
            const text = message.channel?.alternatives?.find((item) => item.transcript?.trim())?.transcript ?? "";
            const final = message.is_final === true || message.speech_final === true;
            if (text) out.text(turn, text, final);
            if (final) turn++;
          } else if (message.type === "Metadata") out.done();
          else if (message.type === "Error") out.fail(message.description ?? message.message);
        },
      };
    },
  },

  assemblyai: {
    open: (credential, language) => ({
      url: sttUrl("wss://streaming.assemblyai.com/v3/ws", {
        speech_model: "universal-3-5-pro", encoding: "pcm_s16le", sample_rate: STT_SAMPLE_RATE, continuous_partials: true,
        language_codes: sttSingleLanguage(language), token: credential.value,
      }),
    }),
    connect() {
      let turn = 0;
      return {
        // An invalid token still opens the socket, so wait for Begin.
        audio: sttRaw, end: () => [JSON.stringify({ type: "Terminate" })],
        receive(message, out) {
          if (message.type === "Begin") out.ready();
          else if (message.type === "Turn") {
            const id = message.turn_order ?? turn;
            if (message.transcript?.trim()) out.text(id, message.transcript, message.end_of_turn === true);
            if (message.end_of_turn === true) turn++;
          } else if (message.type === "Termination") out.done();
          else if (message.type === "Error" || message.error) out.fail(message.error);
        },
      };
    },
  },

  elevenlabs: {
    open: (credential, language) => ({
      url: sttUrl("wss://api.elevenlabs.io/v1/speech-to-text/realtime", {
        model_id: "scribe_v2_realtime", audio_format: "pcm_16000", language_code: sttSingleLanguage(language),
        commit_strategy: "vad", vad_silence_threshold_secs: "1.0", token: credential.value,
      }),
    }),
    connect() {
      let turn = 0, ending = false;
      const audio = (bytes, commit = false) => JSON.stringify({
        message_type: "input_audio_chunk", audio_base_64: sttBase64(bytes), commit, sample_rate: STT_SAMPLE_RATE,
      });
      return {
        audio: (bytes) => audio(bytes),
        end() { ending = true; return [audio(new Uint8Array(STT_CHUNK_SAMPLES * 2), true)]; },
        receive(message, out) {
          const type = message.message_type;
          if (type === "session_started") out.ready();
          else if (type === "partial_transcript" || type === "final_transcript") {
            if (message.text?.trim()) out.text(turn, message.text, false);
          } else if (type === "committed_transcript") {
            out.text(turn++, message.text ?? "", true);
            if (ending) out.done();
          } else if (message.error) out.fail(message.error);
        },
      };
    },
  },

  xai: {
    open: (credential, language) => ({
      url: sttUrl("wss://api.x.ai/v1/stt", {
        sample_rate: STT_SAMPLE_RATE, encoding: "pcm", interim_results: true, language: sttSingleLanguage(language),
        format: true, smart_turn: 0.65, endpointing: 900, filler_words: false,
      }),
      protocols: [`xai-client-secret.${credential.value}`],
    }),
    connect() {
      // Chunk finals lock ~3 s of speech; the utterance final (speech_final)
      // restates the whole utterance, so the chunks are provisional until then.
      let turn = 0, locked = "", heard = false;
      const stitch = (text) => !locked || text.startsWith(locked) ? text : `${locked} ${text}`;
      return {
        audio: sttRaw, end: () => [JSON.stringify({ type: "audio.done" })],
        receive(message, out) {
          const text = message.text?.trim() ?? "";
          if (message.type === "transcript.created") out.ready();
          else if (message.type === "transcript.partial") {
            if (!text && !message.speech_final) return;
            heard ||= text !== "";
            if (message.speech_final) {
              out.text(turn++, text || locked, true);
              locked = "";
            } else {
              const all = stitch(text);
              if (message.is_final) locked = all;
              out.text(turn, all, false);
            }
          } else if (message.type === "transcript.done") {
            if (!heard && text) out.text(turn, text, true);
            out.done();
          } else if (message.type === "error") out.fail(message.message);
        },
      };
    },
  },

  muse: {
    replay: false, paced: true,
    open: () => ({ url: "wss://api.meta.ai/v1/asr/realtime" }),
    connect(credential, language) {
      const bias = STT_LANGUAGE_CODES.muse[language];
      let turn = 0;
      return {
        hello: JSON.stringify({
          authorization: { accessToken: credential.value }, audioEncoding: "PCM_16KHZ", model: "muse-voice-transcribe-1.0",
          mode: "ENDPOINTING", partialMode: "CUMULATIVE", emitAudioProgress: false, ...(bias ? { languageBias: [bias] } : {}),
        }),
        audio: sttRaw, end: () => [JSON.stringify({ type: "endStream" })],
        receive(message, out) {
          if (message.type === undefined && message.sessionId) out.ready();
          // Partials carry no turnId: they belong to the latest speechStart.
          else if (message.type === "speechStart") turn = message.turnId ?? turn + 1;
          else if (message.type === "transcript") {
            if (message.transcript?.trim()) out.text(turn, message.transcript, false);
          } else if (message.type === "speechComplete") out.text(message.turnId ?? turn, message.transcript ?? "", true);
          else if (message.type === "error") out.fail(message.message);
        },
      };
    },
  },

  alibaba: {
    // `api_key` is undocumented but is the only header-free form the endpoint accepts.
    open: (credential) => ({ url: sttUrl("wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference", { api_key: credential.value }) }),
    connect(_credential, language) {
      const task_id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const hint = sttSingleLanguage(language);
      let turn = 0;
      return {
        hello: JSON.stringify({
          header: { action: "run-task", task_id, streaming: "duplex" },
          payload: {
            task_group: "audio", task: "asr", function: "recognition", model: "qwen-audio-3.0-asr-flash-streaming",
            parameters: { format: "pcm", sample_rate: STT_SAMPLE_RATE, heartbeat: true, ...(hint ? { language_hints: [hint] } : {}) },
            input: {},
          },
        }),
        audio: sttRaw,
        end: () => [JSON.stringify({ header: { action: "finish-task", task_id, streaming: "duplex" }, payload: { input: {} } })],
        receive(message, out) {
          const event = message.header?.event;
          if (event === "task-started") out.ready();
          else if (event === "result-generated") {
            const sentence = message.payload?.output?.sentence;
            if (!sentence?.text?.trim() || sentence.heartbeat === true) return;
            const final = sentence.sentence_end === true || (sentence.end_time !== undefined && sentence.end_time !== null);
            out.text(turn, sentence.text, final);
            if (final) turn++;
          } else if (event === "task-finished") out.done();
          else if (event === "task-failed") out.fail(message.header.error_message ?? message.header.error_code);
        },
      };
    },
  },

  gemini: {
    paced: true, tailSilence: 20, rotateAfterMs: 540_000,
    open: (credential) => ({
      url: sttUrl("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent", { key: credential.value }),
    }),
    connect(_credential, language) {
      const code = STT_LANGUAGE_CODES.gemini[language];
      let turn = 0;
      return {
        hello: JSON.stringify({ setup: {
          model: "models/gemini-3.5-transcribe-live", generationConfig: { responseModalities: ["TEXT"] },
          inputAudioTranscription: { mode: "VERBATIM", ...(code ? { languageCodes: [code] } : {}) },
        } }),
        audio: (bytes) => JSON.stringify({ realtimeInput: { audio: { data: sttBase64(bytes), mimeType: `audio/pcm;rate=${STT_SAMPLE_RATE}` } } }),
        end: () => [JSON.stringify({ realtimeInput: { audioStreamEnd: true } })],
        receive(message, out) {
          if (message.error) { out.fail(message.error.message); return; }
          if (message.setupComplete) out.ready();
          const draft = message.serverContent?.interimInputTranscription?.text;
          const final = message.serverContent?.inputTranscription?.text;
          if (draft?.trim()) out.text(turn, draft, false);
          if (final?.trim()) out.text(turn++, final, true);
          if (message.goAway) out.rotate();
        },
      };
    },
  },

  nemotron: {
    finishMs: 100_000,
    socket: () => createSttWindowSocket(),
    connect: () => ({
      readyOnOpen: true, audio: sttRaw, end: () => ["end"],
      receive(message, out) {
        if (message.error !== undefined) out.fail(message.error, message.code);
        else if (message.finished) out.done();
        else if (message.text.trim() || message.final) out.text(message.turn, message.text, message.final);
      },
    }),
  },
};

/**
 * Order overlapping turns: a later turn may open before an earlier one is
 * final (Muse). `emit(text, final)` receives finals in order, and otherwise the
 * joined text of every open turn.
 */
function createSttTurns(emit) {
  let open = [], closed = new Set();
  const joined = (turns) => turns.map((turn) => turn.text).filter(Boolean).join(" ");
  return {
    set(id, text, final) {
      if (closed.has(id)) return;
      let turn = open.find((item) => item.id === id);
      if (!turn) open.push(turn = { id, text: "", final: false });
      // An empty final keeps the words already shown instead of erasing them.
      turn.text = text.replace(/\s+/g, " ").trim() || (final ? turn.text : "");
      turn.final = final;
      while (open[0]?.final) {
        const { id: done, text: finished } = open.shift();
        closed.add(done);
        emit(finished, true);
      }
      if (open.length > 0) emit(joined(open), false);
    },
    /** Keep what is on screen when the connection that owned these turns ends. */
    commit() {
      const text = joined(open);
      open = [];
      closed = new Set();
      if (text) emit(text, true);
    },
  };
}
