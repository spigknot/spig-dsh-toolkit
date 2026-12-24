/**
 * Microphone of the device showing this page → 100 ms PCM16 LE 16 kHz chunks.
 */

/**
 * Average input samples down to 16 kHz and cut fixed chunks. Self-contained:
 * its source also runs inside the AudioWorklet.
 */
function createSttResampler(inputRate, chunkSamples, emit) {
  const ratio = inputRate / 16000;
  let chunk = new Int16Array(chunkSamples), filled = 0;
  let sum = 0, weight = 0;
  const push = (value) => {
    const clipped = Math.max(-1, Math.min(1, value));
    chunk[filled++] = Math.round(clipped * (clipped < 0 ? 32768 : 32767));
    if (filled === chunkSamples) {
      emit(chunk);
      chunk = new Int16Array(chunkSamples);
      filled = 0;
    }
  };
  return {
    write(samples) {
      if (ratio === 1) { for (const sample of samples) push(sample); return; }
      for (const sample of samples) {
        // Each input sample spans one unit; an output sample spans `ratio` units.
        let left = 1;
        while (weight + left >= ratio) {
          const part = ratio - weight;
          push((sum + sample * part) / ratio);
          left -= part;
          sum = 0;
          weight = 0;
        }
        sum += sample * left;
        weight += left;
      }
    },
    /** Emit the last partial chunk padded with silence: some providers reject short ones. */
    flush() {
      if (filled === 0) return;
      emit(chunk);
      chunk = new Int16Array(chunkSamples);
      filled = 0;
    },
  };
}

const sttWorkletSource = () => `const createResampler = ${createSttResampler.toString()};
registerProcessor("spig-stt-capture", class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.done = false;
    const resampler = createResampler(sampleRate, ${STT_CHUNK_SAMPLES}, (chunk) => this.port.postMessage(chunk.buffer, [chunk.buffer]));
    this.resampler = resampler;
    this.port.onmessage = () => { this.done = true; resampler.flush(); this.port.postMessage(null); };
  }
  process(inputs) {
    if (!this.done && inputs[0][0]) this.resampler.write(inputs[0][0]);
    return !this.done;
  }
});`;

function createSttCapture() {
  let context, stream, node, disposed = false, stopped = null;

  async function dispose() {
    if (disposed) return;
    disposed = true;
    stream?.getTracks().forEach((track) => track.stop());
    node?.disconnect();
    if (context && context.state !== "closed") await context.close().catch(() => {});
  }

  /** Firefox refuses a microphone source in a context with another rate; use the device rate there. */
  async function openGraph(rate) {
    const opened = context ?? new AudioContext(rate ? { sampleRate: rate } : {});
    context = opened;
    void opened.resume();
    const url = URL.createObjectURL(new Blob([sttWorkletSource()], { type: "text/javascript" }));
    try { await opened.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
    if (disposed) return;
    const source = opened.createMediaStreamSource(stream);
    node = new AudioWorkletNode(opened, "spig-stt-capture", { numberOfInputs: 1, numberOfOutputs: 1 });
    source.connect(node);
    // The worklet writes silence; the connection only keeps the graph running.
    node.connect(opened.destination);
  }

  return {
    async start(onChunk, onError) {
      if (globalThis.isSecureContext === false) throw sttError("insecure");
      if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") throw sttError("unavailable");
      // Both calls belong to the click: Safari ignores them after an await.
      context = new AudioContext({ sampleRate: STT_SAMPLE_RATE });
      void context.resume();
      const pending = navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
      });
      try {
        stream = await pending;
      } catch (error) {
        throw sttError(error?.name === "NotAllowedError" ? "permission"
          : error?.name === "NotFoundError" || error?.name === "OverconstrainedError" ? "no-device" : "unavailable");
      }
      if (disposed) { stream.getTracks().forEach((track) => track.stop()); return; }
      stream.getAudioTracks()[0].addEventListener("ended", () => { if (!disposed && !stopped) onError(sttError("interrupted")); });
      try {
        await openGraph(STT_SAMPLE_RATE);
      } catch {
        if (disposed) return;
        await context.close().catch(() => {});
        context = undefined;
        try { await openGraph(); } catch { throw sttError("unavailable"); }
      }
      if (disposed) return;
      node.port.onmessage = ({ data }) => { if (data) onChunk(new Uint8Array(data)); else stopped?.(); };
    },
    /** Deliver the last partial chunk, then release the microphone. */
    async stop() {
      if (node && !disposed) {
        await new Promise((resolve) => {
          stopped = resolve;
          node.port.postMessage("stop");
          setTimeout(resolve, 300);
        });
      }
      await dispose();
    },
    dispose,
  };
}
