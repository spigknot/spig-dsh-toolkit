/**
 * Nemotron has no live socket: this object looks like a WebSocket to the
 * session and turns the audio into 30 s windows of REST requests.
 *
 * While a window is open its audio so far is transcribed again and again as a
 * draft; when it closes, or the dictation stops, the whole window is
 * transcribed once more and that refined text replaces the draft.
 *
 * One request runs at a time. The server takes 1-4 s per draft, so replacing a
 * running draft every second would mean no draft ever finishing.
 */
const STT_WINDOW_CHUNKS = 300; // 30 s; longer audio comes back truncated
const STT_DRAFT_CHUNKS = 10; // at least 1 s of new audio per draft
const STT_CUT_CHUNKS = 50; // close a window at the quietest of its last 5 s

function sttWav(chunks) {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const bytes = new Uint8Array(44 + length), view = new DataView(bytes.buffer);
  const text = (at, value) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i); };
  text(0, "RIFF"); view.setUint32(4, 36 + length, true); text(8, "WAVEfmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, STT_SAMPLE_RATE, true); view.setUint32(28, STT_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, length, true);
  let at = 44;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  return bytes;
}

async function sttTranscribeWindow(wav, signal) {
  const response = await fetch("/api/spig-stt.transcribe", { method: "POST", headers: { "content-type": "audio/wav" }, body: wav, signal });
  const result = await response.json().catch(() => null);
  if (!result?.ok) throw sttError(result?.error?.code ?? "stt/error", result?.error?.message ?? `HTTP ${response.status}`);
  return result.value.text;
}

function sttQuietestCut(chunks) {
  let cut = chunks.length, lowest = Infinity;
  for (let i = chunks.length - STT_CUT_CHUNKS; i < chunks.length; i++) {
    const samples = new Int16Array(chunks[i].buffer, chunks[i].byteOffset, chunks[i].length >> 1);
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    if (energy < lowest) { lowest = energy; cut = i + 1; }
  }
  return cut;
}

function createSttWindowSocket(transcribe = sttTranscribeWindow) {
  let open = [], turn = 0, drafted = 0, ending = false, closed = false, busy = false, failures = 0;
  let draft = null; // AbortController of the running draft
  const finals = [];
  const socket = {
    bufferedAmount: 0, onopen: null, onmessage: null, onclose: null, onerror: null,
    send(data) {
      if (typeof data === "string") { ending = true; seal(open.length); }
      else {
        open.push(data);
        if (open.length >= STT_WINDOW_CHUNKS) seal(sttQuietestCut(open));
      }
      pump();
    },
    close() { closed = true; current?.abort(); },
  };
  let current = null;
  const emit = (message) => { if (!closed) socket.onmessage?.({ data: JSON.stringify(message) }); };

  /** Close the open window: its refined pass outranks any running draft. */
  function seal(count) {
    if (count === 0) return;
    finals.push({ turn: turn++, chunks: open.slice(0, count), final: true, retried: false });
    open = open.slice(count);
    drafted = 0;
    draft?.abort();
  }

  async function pump() {
    if (busy || closed) return;
    let job = finals[0];
    if (!job && !ending && open.length - drafted >= STT_DRAFT_CHUNKS) {
      drafted = open.length;
      job = { turn, chunks: open.slice(), final: false };
    }
    if (!job) { if (ending) emit({ finished: true }); return; }
    busy = true;
    current = new AbortController();
    draft = job.final ? null : current;
    try {
      const text = await transcribe(sttWav(job.chunks), current.signal);
      failures = 0;
      if (job.final) finals.shift();
      // A draft of a window that has just closed must not replace anything.
      if (job.final || job.turn === turn) emit({ turn: job.turn, text, final: job.final });
    } catch (error) {
      if (!current.signal.aborted) {
        failures++;
        if (job.final ? job.retried : failures >= 3) {
          emit({ error: error?.message ?? "", code: error?.code });
          closed = true;
        } else job.retried = true;
      }
    }
    draft = null;
    busy = false;
    void pump();
  }

  queueMicrotask(() => { if (!closed) socket.onopen?.(); });
  return socket;
}