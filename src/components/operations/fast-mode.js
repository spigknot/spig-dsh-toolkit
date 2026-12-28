import { fastOffer, fastViews } from './agy-fast.js';
import { replaceFile } from './lock.js';
import { SeriesError, readJson, refused } from './series.js';

const VERSION = 1;

/**
 * The Antigravity Fast Mode switch and its policy.
 *
 * Until someone chooses here, the choice saved by an older Toolkit in
 * Subscriptions still counts. Only that one value is read from its file, and
 * nothing is written there. The file is read on each use, so every DSH window
 * follows the switch.
 */
export class FastMode {
  #effect = null;
  /** Used while the system refuses to read a file someone is replacing. */
  #last = { enabled: false, problem: null };

  constructor({ filePath, legacyPath }) {
    this.filePath = filePath;
    this.legacyPath = legacyPath;
  }

  #read() {
    try { return (this.#last = this.#load()); } catch { return this.#last; }
  }

  /** Throws when the system refuses the read. */
  #load() {
    try {
      const doc = readJson(this.filePath);
      if (doc?.version === VERSION && typeof doc.agyFast === 'boolean') return { enabled: doc.agyFast, problem: null };
      return { enabled: false, problem: Number.isSafeInteger(doc?.version) && doc.version > VERSION ? 'newer' : 'invalid' };
    } catch (error) {
      if (refused(error)) throw error;
      if (error?.code !== 'ENOENT') return { enabled: false, problem: 'invalid' };
    }
    try {
      return { enabled: readJson(this.legacyPath).providers.antigravity.agyFastMode === true, problem: null };
    } catch (error) {
      if (refused(error)) throw error;
      return { enabled: false, problem: null };
    }
  }

  /** `effect`: what the last offered catalog allowed, null before the first one. */
  status() {
    return { ...this.#read(), effect: this.#effect };
  }

  async setEnabled(enabled) {
    try {
      await replaceFile(this.filePath, () => {
        if (this.#load().problem === 'newer') throw new SeriesError('operations/read-only', 'The settings file cannot be changed by this version.');
        return JSON.stringify({ version: VERSION, agyFast: enabled });
      });
    } catch (error) {
      if (error instanceof SeriesError) throw error;
      throw new SeriesError('operations/unavailable', 'The setting could not be saved.');
    }
  }

  /** Whether a new chain of calls should start in Fast Mode. */
  fastEnabled = () => this.#read().enabled;

  fastOffer = (request) => {
    const offer = fastOffer(request);
    const shortcuts = Object.keys(offer?.capabilities ?? {}).length;
    this.#effect = !offer ? 'none' : shortcuts === 4 ? 'full' : shortcuts > 0 ? 'partial' : 'results';
    return offer;
  };

  fastViews = fastViews;
}
