/**
 * Local Nemotron server: `POST {address}/v1/audio/transcriptions`, multipart
 * `file` plus optional `language`. The engine is chosen by the server, so
 * `model` is never sent.
 *
 * It speaks plain HTTP without CORS, which a browser on an HTTPS page may not
 * call, so this is the one provider whose audio passes through the host.
 */
import { SttError } from "./providers.js";

/** One 30 s window of PCM16 16 kHz mono is under 1 MB. */
export const NEMOTRON_MAX_WAV_BYTES = 2 * 1024 * 1024;

/** @returns the server base URL without a trailing slash, "" when blank, or null when invalid. */
export function normalizeNemotronAddress(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return "";
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export async function transcribeWithNemotron({ address, language, wav, signal, fetch, timeoutMs = 45_000 }) {
  const form = new FormData();
  if (language !== "multi") form.append("language", language);
  form.append("file", new Blob([wav], { type: "audio/wav" }), "dictation.wav");
  let response;
  try {
    response = await fetch(`${address}/v1/audio/transcriptions`, {
      method: "POST", headers: { accept: "application/json" }, body: form,
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    });
  } catch {
    throw new SttError("stt/unreachable", "The Nemotron server could not be reached");
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new SttError("stt/provider-error", `The Nemotron server answered HTTP ${response.status}`);
  }
  const body = await response.json().catch(() => null);
  if (typeof body?.text !== "string") throw new SttError("stt/provider-error", "The Nemotron server sent an unexpected answer");
  return body.text;
}