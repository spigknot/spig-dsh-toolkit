/**
 * GitHub release/tag update checker for `spig-dsh-toolkit`.
 *
 * Runs on the Host so the browser never calls external APIs directly and
 * works identically for local `link:` checkouts and registry installs.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const GITHUB_REPO = "spigknot/spig-dsh-toolkit";
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

export function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ? match[4].split(".").filter(Boolean) : [];
  return {
    raw: trimmed,
    version: `${major}.${minor}.${patch}${prerelease.length ? `-${prerelease.join(".")}` : ""}`,
    major,
    minor,
    patch,
    prerelease,
  };
}

export function compareSemver(a, b) {
  const pa = typeof a === "string" ? parseSemver(a) : a;
  const pb = typeof b === "string" ? parseSemver(b) : b;
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

function readPackageVersion() {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function normalizeReleaseEntries(items, repo) {
  const byVersion = new Map();
  for (const item of items) {
    if (!item || typeof item !== "object" || item.draft) continue;
    const tag = typeof item.tag_name === "string" ? item.tag_name : typeof item.name === "string" ? item.name : "";
    const parsed = parseSemver(tag);
    if (!parsed) continue;
    const publishedAt = typeof item.published_at === "string" ? Date.parse(item.published_at) : undefined;
    const url = typeof item.html_url === "string" && /^https:\/\//.test(item.html_url)
      ? item.html_url
      : `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
    if (!byVersion.has(parsed.version)) {
      byVersion.set(parsed.version, {
        version: parsed.version,
        tag,
        prerelease: Boolean(item.prerelease) || parsed.prerelease.length > 0,
        publishedAt: Number.isFinite(publishedAt) ? publishedAt : undefined,
        url,
      });
    }
  }
  return [...byVersion.values()];
}

export function createVersionChecker({
  getInstalledVersion = readPackageVersion,
  repo = GITHUB_REPO,
  fetchImpl = globalThis.fetch,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  now = () => Date.now(),
} = {}) {
  let cached = null;
  let inFlight = null;

  async function fetchJson(url, installed) {
    const res = await fetchImpl(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `spig-dsh-toolkit/${installed}`,
      },
      signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
    });
    if (!res.ok) {
      const err = new Error(`GitHub HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  async function runCheck() {
    const installed = String((typeof getInstalledVersion === "function" ? getInstalledVersion() : null) || readPackageVersion());
    const checkedAt = now();
    if (typeof fetchImpl !== "function") {
      return { status: "refused", installed, checkedAt, repo, source: "github", problem: "unknown", reason: "fetch unavailable" };
    }
    try {
      let items = await fetchJson(`https://api.github.com/repos/${repo}/releases?per_page=15`, installed);
      if (!Array.isArray(items) || items.length === 0) {
        const tags = await fetchJson(`https://api.github.com/repos/${repo}/tags?per_page=15`, installed);
        items = Array.isArray(tags) ? tags : [];
      }
      const parsedInstalled = parseSemver(installed);
      const versions = normalizeReleaseEntries(items, repo)
        .filter((entry) => !parsedInstalled || compareSemver(entry.version, parsedInstalled) > 0)
        .sort((a, b) => compareSemver(b.version, a.version));
      const result = { status: "listed", installed, checkedAt, repo, source: "github", versions };
      cached = result;
      return result;
    } catch (error) {
      const status = error?.status;
      let problem = "network";
      if (status === 404) problem = "not-found";
      else if (status === 403 || status === 429) problem = "rate-limit";
      else if (typeof status === "number") problem = "unknown";
      const reason = typeof status === "number"
        ? `HTTP ${status}`
        : (error?.name === "TimeoutError" ? "Request timed out" : "Network error");
      return { status: "refused", installed, checkedAt, repo, source: "github", problem, reason };
    }
  }

  return {
    async check({ force = false } = {}) {
      if (!force && cached && (now() - cached.checkedAt) < cacheTtlMs) {
        return cached;
      }
      if (!inFlight) {
        inFlight = runCheck().finally(() => { inFlight = null; });
      }
      return inFlight;
    },
  };
}
