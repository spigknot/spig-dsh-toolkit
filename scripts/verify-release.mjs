import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareBuildIdentity, computeBuildIdentity } from "../src/core/build-identity.js";

function loadClientIdentity(clientPath) {
  const source = readFileSync(clientPath, "utf8");
  let loaded = null;
  new Function("window", source)({
    __ModuleLoader__: {
      load(entry) { loaded = entry; },
    },
  });
  if (!loaded || typeof loaded.factory !== "function") {
    throw new Error("lib/client.js did not register a __ModuleLoader__ factory");
  }
  const reactStub = {
    createElement: () => null,
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  };
  const mod = loaded.factory((spec) => {
    if (spec === "react") return reactStub;
    throw new Error(`unexpected client require during verification: ${spec}`);
  });
  return {
    version: typeof mod?.version === "string" ? mod.version : null,
    buildId: typeof mod?.buildId === "string" ? mod.buildId : null,
  };
}

export function verifyReleaseTarball(tgzPath, { expectedVersion, expectedBuildId } = {}) {
  const resolved = resolve(tgzPath);
  const raw = readFileSync(resolved);
  const tgzSha256 = createHash("sha256").update(raw).digest("hex");
  const work = mkdtempSync(join(tmpdir(), "spig-verify-tgz-"));
  try {
    // Windows `tar` reads a drive-letter path as a remote host, so the archive
    // is staged inside the work directory and addressed by a relative name.
    copyFileSync(resolved, join(work, "release.tgz"));
    execFileSync("tar", ["-xzf", "release.tgz", "-C", "."], { stdio: "pipe", cwd: work });
    const pkgDir = join(work, "package");
    if (!existsSync(join(pkgDir, "package.json"))) {
      return { ok: false, tgzSha256, error: "missing package/package.json" };
    }
    if (!existsSync(join(pkgDir, "lib", "client.js"))) {
      return { ok: false, tgzSha256, error: "missing package/lib/client.js" };
    }
    const host = computeBuildIdentity(pkgDir);
    const client = loadClientIdentity(join(pkgDir, "lib", "client.js"));
    const parity = compareBuildIdentity({
      hostVersion: host.version,
      hostBuildId: host.buildId,
      clientVersion: client.version,
      clientBuildId: client.buildId,
    });
    const versionOk = expectedVersion === undefined || host.version === expectedVersion;
    const buildOk = expectedBuildId === undefined || host.buildId === expectedBuildId;
    const ok = parity.match && versionOk && buildOk;
    return {
      ok,
      tgzSha256,
      version: host.version,
      buildId: host.buildId,
      fileCount: host.fileCount,
      client,
      parity,
      ...(versionOk ? {} : { expectedVersion }),
      ...(buildOk ? {} : { expectedBuildId }),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: node scripts/verify-release.mjs <path-to-tarball.tgz>");
    process.exit(2);
  }
  const report = verifyReleaseTarball(target);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}
