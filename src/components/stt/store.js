import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { normalizeNemotronAddress } from "./nemotron.js";
import { isSttProvider } from "./providers.js";

const STORE_VERSION = 1;
export const STT_LANGUAGES = Object.freeze(["pt", "en", "es", "multi"]);
const DEFAULTS = Object.freeze({ provider: null, language: "pt", nemotronAddress: "http://servidor:8100" });

function normalize(raw) {
  return {
    provider: isSttProvider(raw?.provider) ? raw.provider : DEFAULTS.provider,
    language: STT_LANGUAGES.includes(raw?.language) ? raw.language : DEFAULTS.language,
    // Blank is a choice: it takes Nemotron out of the list.
    nemotronAddress: normalizeNemotronAddress(raw?.nemotronAddress) ?? DEFAULTS.nemotronAddress,
  };
}

/** Selected provider, language and Nemotron address. API keys live in the DSH credential store, never here. */
export class SttSettingsStore {
  constructor({ filePath, onWarn = () => {} }) {
    this.filePath = filePath;
    this.readOnly = false;
    this.state = normalize(null);
    this._writes = Promise.resolve();
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (parsed?.version !== STORE_VERSION) throw new Error("unsupported version");
      this.state = normalize(parsed.settings);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      // Keep an unreadable or newer file intact instead of overwriting it.
      this.readOnly = true;
      onWarn(`stt settings at ${filePath} could not be read; using defaults without overwriting the file`);
    }
  }

  snapshot() {
    return { ...this.state };
  }

  update(patch) {
    if (this.readOnly) return Promise.reject(new Error("STT settings are read-only: the settings file could not be read."));
    const run = this._writes.then(async () => {
      const next = normalize({ ...this.state, ...patch });
      await this._persist(next);
      this.state = next;
      return this.snapshot();
    });
    this._writes = run.catch(() => undefined);
    return run;
  }

  async _persist(settings) {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      await writeFile(tmp, `${JSON.stringify({ version: STORE_VERSION, settings }, null, 2)}\n`, "utf8");
      await rename(tmp, this.filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
}
