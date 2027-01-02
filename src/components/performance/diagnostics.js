/**
 * On-demand environment diagnostics for the Performance component.
 *
 * Zero background timers or polling: runs only when the user requests
 * `spig-performance.diagnostics`. Never exposes raw host filesystem paths,
 * session IDs, filenames, prompts, or credentials — returns only numeric
 * counts/byte totals, matched known plugin IDs, and structured advisory codes.
 */
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_STAT_FILES = 20_000;
const STAT_BATCH_SIZE = 64;
const LARGE_WAL_BYTES = 50 * 1024 * 1024;
const LARGE_SESSIONS_BYTES = 500 * 1024 * 1024;
const LARGE_SESSIONS_COUNT = 500;

const HEAVY_PLUGIN_MATCHERS = Object.freeze([
  Object.freeze({ id: 'dsh-better-sidebar', patterns: ['dsh-better-sidebar'] }),
  Object.freeze({ id: 'experimental-inspector', patterns: ['experimental-inspector', '@deepseek-ai/dsh-experimental-inspector'] }),
  Object.freeze({ id: 'client-ui-stats', patterns: ['client-ui-stats', '@deepseek-ai/dsh-experimental-client-ui-stats'] }),
  Object.freeze({ id: 'dsh-connect-workbuddy', patterns: ['dsh-connect-workbuddy'] }),
]);

async function safeStatSize(filePath) {
  try {
    const st = await stat(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

const MAX_SCAN_DEPTH = 4;

async function scanDirBytes(dirPath, { maxFiles = MAX_STAT_FILES, maxDepth = MAX_SCAN_DEPTH } = {}) {
  let rootEntries;
  try {
    rootEntries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return { count: 0, totalBytes: 0, largestBytes: 0, truncated: false, available: false };
  }
  const filePaths = [];
  let totalCount = 0;
  let truncated = false;
  const queue = [{ dir: dirPath, entries: rootEntries, depth: 0 }];
  while (queue.length > 0) {
    const { dir, entries, depth } = queue.shift();
    for (const entry of entries) {
      if (entry.isFile()) {
        totalCount += 1;
        if (filePaths.length < maxFiles) {
          filePaths.push(join(dir, entry.name));
        } else {
          truncated = true;
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        const childDir = join(dir, entry.name);
        try {
          const childEntries = await readdir(childDir, { withFileTypes: true });
          queue.push({ dir: childDir, entries: childEntries, depth: depth + 1 });
        } catch {
          // Ignore unreadable subdirectories.
        }
      }
    }
  }
  let totalBytes = 0;
  let largestBytes = 0;
  for (let i = 0; i < filePaths.length; i += STAT_BATCH_SIZE) {
    const batch = filePaths.slice(i, i + STAT_BATCH_SIZE);
    const sizes = await Promise.all(batch.map((filePath) => safeStatSize(filePath)));
    for (const size of sizes) {
      totalBytes += size;
      if (size > largestBytes) largestBytes = size;
    }
  }
  return { count: totalCount, totalBytes, largestBytes, truncated, available: true };
}

function resolveDshHome(ctx, dshHomePathFn, explicitHome) {
  if (typeof explicitHome === 'string' && explicitHome.trim() !== '') return explicitHome.trim();
  const profileHome = ctx?.get?.('profileContext')?.home;
  if (typeof profileHome === 'string' && profileHome.trim() !== '') return profileHome.trim();
  if (typeof dshHomePathFn === 'function') {
    try {
      return dshHomePathFn();
    } catch {}
  }
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '') return process.env.DSH_HOME.trim();
  return join(homedir(), '.dsh');
}

export async function collectStorageFootprint({ dshHomeDir } = {}) {
  if (!dshHomeDir) {
    return {
      sessions: { count: 0, totalBytes: 0, largestBytes: 0, truncated: false, available: false },
      searchDb: { dbBytes: 0, walBytes: 0, shmBytes: 0 },
      projCacheBytes: 0,
    };
  }
  const [sessions, dbBytes, walBytes, shmBytes, projCache] = await Promise.all([
    scanDirBytes(join(dshHomeDir, 'sessions')),
    safeStatSize(join(dshHomeDir, 'session-search.db')),
    safeStatSize(join(dshHomeDir, 'session-search.db-wal')),
    safeStatSize(join(dshHomeDir, 'session-search.db-shm')),
    scanDirBytes(join(dshHomeDir, 'storages', 'session_projcache')),
  ]);
  return {
    sessions,
    searchDb: { dbBytes, walBytes, shmBytes },
    projCacheBytes: projCache.totalBytes,
  };
}

export async function detectHeavyPlugins(ctx, { configEditor: overrideEditor } = {}) {
  const tokens = new Set();
  const editor = overrideEditor ?? ctx?.get?.('configEditor');
  if (editor && typeof editor.configuration === 'function') {
    try {
      for (const row of editor.configuration() ?? []) {
        const entry = row?.entry;
        if (!entry || entry.options?.disabled === true) continue;
        if (entry.fiber && entry.fiber.state !== 2) continue;
        if (typeof entry.options?.id === 'string') tokens.add(entry.options.id);
        if (typeof entry.options?.name === 'string') tokens.add(entry.options.name);
      }
    } catch {}
  }
  const pluginManager = ctx?.get?.('pluginManager');
  if (pluginManager && typeof pluginManager.listBundles === 'function') {
    try {
      const bundles = await Promise.race([
        Promise.resolve(pluginManager.listBundles()),
        new Promise((resolve) => setTimeout(() => resolve([]), 1500)),
      ]);
      for (const bundle of Array.isArray(bundles) ? bundles : []) {
        if (bundle?.enabled === false) continue;
        if (typeof bundle?.name === 'string') tokens.add(bundle.name);
      }
    } catch {}
  }
  const detected = [];
  for (const matcher of HEAVY_PLUGIN_MATCHERS) {
    if (matcher.patterns.some((pattern) => tokens.has(pattern))) {
      detected.push(matcher.id);
    }
  }
  return detected;
}

export function buildAdvisories({ ui, host, storage, heavyPlugins }) {
  const advisories = [];
  const targets = host?.targets ?? {};

  if (targets.inspectorCaptureFetch?.active && targets.inspectorCaptureFetch.live === true) {
    advisories.push({ id: 'inspector-capture-fetch-on', severity: 'high' });
  }
  if (targets.inspectorProfileStalls?.active && targets.inspectorProfileStalls.live === true) {
    advisories.push({ id: 'inspector-profile-stalls-on', severity: 'high' });
  }
  if (!(ui?.masterEnabled && ui?.chatContentVisibility)) {
    advisories.push({ id: 'chat-cv-off', severity: 'high' });
  }
  if (targets.preparedSessionCacheSize?.active && typeof targets.preparedSessionCacheSize.live === 'number' && targets.preparedSessionCacheSize.live < 16) {
    advisories.push({
      id: 'session-cache-small',
      severity: 'medium',
      metrics: { current: targets.preparedSessionCacheSize.live, recommended: 32 },
    });
  }
  if (Array.isArray(heavyPlugins) && heavyPlugins.includes('dsh-better-sidebar')) {
    advisories.push({ id: 'better-sidebar-active', severity: 'medium' });
  }
  if (Array.isArray(heavyPlugins) && heavyPlugins.includes('client-ui-stats')) {
    advisories.push({ id: 'stats-active', severity: 'info' });
  }
  if ((storage?.searchDb?.walBytes ?? 0) >= LARGE_WAL_BYTES) {
    advisories.push({
      id: 'search-wal-large',
      severity: 'info',
      metrics: { walBytes: storage.searchDb.walBytes },
    });
  }
  if ((storage?.sessions?.count ?? 0) >= LARGE_SESSIONS_COUNT || (storage?.sessions?.totalBytes ?? 0) >= LARGE_SESSIONS_BYTES) {
    advisories.push({
      id: 'large-session-store',
      severity: 'info',
      metrics: {
        count: storage.sessions.count,
        totalBytes: storage.sessions.totalBytes,
      },
    });
  }
  return advisories;
}

export function createDiagnosticsCollector(ctx, { dshHomePathFn, dshHomeDir, configEditor } = {}) {
  return {
    async collect({ ui, host }) {
      const home = resolveDshHome(ctx, dshHomePathFn, dshHomeDir);
      const [storage, heavyPlugins] = await Promise.all([
        collectStorageFootprint({ dshHomeDir: home }),
        detectHeavyPlugins(ctx, { configEditor }),
      ]);
      return {
        collectedAt: Date.now(),
        storage,
        heavyPlugins,
        advisories: buildAdvisories({ ui, host, storage, heavyPlugins }),
      };
    },
  };
}
