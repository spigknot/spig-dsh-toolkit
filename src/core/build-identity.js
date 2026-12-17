import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function collectFiles(rootDir, subDir, results) {
  const fullDir = join(rootDir, subDir);
  if (!existsSync(fullDir)) return;
  const entries = readdirSync(fullDir).sort();
  for (const entry of entries) {
    // An atomic editor can retire this staging directory between readdir and stat.
    if (/^\..+\.\d+\.[\da-f-]{36}\.tmpdir$/iu.test(entry)) continue;
    const full = join(fullDir, entry);
    const st = statSync(full);
    const rel = relative(rootDir, full).replace(/\\/g, "/");
    if (st.isDirectory()) {
      collectFiles(rootDir, rel, results);
    } else if (/\.m?js$/u.test(entry)) {
      results.push(rel);
    }
  }
}

/**
 * Compute a reproducible build identity from source files only.
 * Deliberately excludes generated `lib/client.js` so there is no circular hash.
 */
export function computeBuildIdentity(rootDir = DEFAULT_ROOT) {
  try {
    return snapshotIdentity(rootDir);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    // A concurrent rename invalidates the file list and any partial hash.
    // Restart once from scratch; never skip an unreadable listed source.
    return snapshotIdentity(rootDir);
  }
}

function snapshotIdentity(rootDir) {
  const pkgPath = join(rootDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const files = [];
  for (const fixed of ["package.json", "lib/index.js", "cordis.patch.yml", "subagent-presets.patch.yml"]) {
    if (existsSync(join(rootDir, fixed))) files.push(fixed);
  }
  collectFiles(rootDir, "src", files);
  collectFiles(rootDir, "components", files);
  files.sort();

  const hash = createHash("sha256");
  for (const rel of files) {
    hash.update(rel);
    hash.update("\0");
    // These inputs are UTF-8 sources, not the distribution checksum. Package
    // verification still compares SHA-256 over the unmodified tarball bytes.
    hash.update(readFileSync(join(rootDir, rel), 'utf8').replaceAll('\r\n', '\n'));
    hash.update("\n");
  }
  return {
    version: typeof pkg.version === "string" ? pkg.version : "unknown",
    buildId: hash.digest("hex").slice(0, 16),
    fileCount: files.length,
  };
}

/**
 * Compare host and client build identities.
 * Absence of an ID (older version) is always `unknown`, never `matched`.
 */
export function compareBuildIdentity({ hostVersion, hostBuildId, clientVersion, clientBuildId } = {}) {
  const hasHost = typeof hostBuildId === "string" && hostBuildId.length > 0;
  const hasClient = typeof clientBuildId === "string" && clientBuildId.length > 0;
  if (!hasHost || !hasClient) {
    return {
      status: "unknown",
      match: false,
      reason: "missing-build-id",
      action: "reload",
    };
  }
  if (hostBuildId !== clientBuildId) {
    return {
      status: "mismatch",
      match: false,
      reason: "build-id-differs",
      action: "reload",
    };
  }
  if (hostVersion !== clientVersion) {
    return {
      status: "mismatch",
      match: false,
      reason: "version-label-differs",
      action: "reload",
    };
  }
  return {
    status: "matched",
    match: true,
    reason: "ok",
    action: "none",
  };
}

let cachedDefaultIdentity;
export function getDefaultBuildIdentity() {
  if (!cachedDefaultIdentity) cachedDefaultIdentity = computeBuildIdentity(DEFAULT_ROOT);
  return cachedDefaultIdentity;
}
