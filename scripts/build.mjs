import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { computeBuildIdentity } from "../src/core/build-identity.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

/**
 * Extract the inner `(require) => { ... }` factory from a DSH client bundle
 * wrapped in `window.__ModuleLoader__.load({ id: ..., factory: ... });`.
 */
function extractClientFactory(source, label) {
  const marker = "factory:";
  const idx = source.indexOf(marker);
  if (idx === -1) {
    throw new Error(`Could not locate "factory:" in ${label}`);
  }
  const start = source.indexOf("(", idx + marker.length);
  if (start === -1) {
    throw new Error(`Could not locate factory function start in ${label}`);
  }
  // Strip trailing `});` (and optional sourceMappingURL comment)
  let trimmed = source.replace(/\/\/#\s*sourceMappingURL=.*$/m, "").trimEnd();
  if (trimmed.endsWith(";")) trimmed = trimmed.slice(0, -1).trimEnd();
  if (!trimmed.endsWith(")")) {
    throw new Error(`Unexpected end of client bundle in ${label}`);
  }
  trimmed = trimmed.slice(0, -1).trimEnd(); // remove closing `)` of load(...)
  if (!trimmed.endsWith("}")) {
    throw new Error(`Unexpected end of load options object in ${label}`);
  }
  trimmed = trimmed.slice(0, -1).trimEnd(); // remove closing `}` of { id, factory }
  return trimmed.slice(start);
}

const CLIENT_COMPONENTS = [
  {
    id: "subscriptions",
    path: join(root, "components", "subscriptions", "lib", "client.js"),
    kind: "bundle",
  },
  {
    id: "thinking-provider",
    path: join(root, "components", "thinking-provider", "lib", "client.js"),
    kind: "bundle",
  },
  {
    id: "native-model-picker",
    path: join(root, "src", "client", "native-model-picker.js"),
    kind: "inline-factory",
    factoryFn: "createNativeModelPicker",
  },
  {
    id: "settings-picker",
    path: join(root, "src", "client", "settings-picker.js"),
    kind: "inline-factory",
    factoryFn: "createSettingsPicker",
  },
  {
    id: "subagent-selection",
    path: join(root, "src", "client", "subagent-selection-client.js"),
    kind: "inline-factory",
    parts: ["subagent-model-dialog.js"],
    factoryFn: "createSubagentSelectionClient",
  },
  {
    id: "session-search",
    path: join(root, "src", "client", "session-search-client.js"),
    parts: ["search-global.js", "search-find-view.js", "search-find.js", "search-driver.js"],
    kind: "inline-factory",
    factoryFn: "createSessionSearchClient",
  },
  {
    id: "compaction-selector",
    path: join(root, "src", "client", "compaction-selector-client.js"),
    kind: "inline-factory",
    factoryFn: "createCompactionSelectorClient",
  },
  {
    id: "general-configs",
    path: join(root, "src", "client", "general-configs-client.js"),
    parts: ["general-configs/settings-gear.js", "general-configs/todo-reminder.js"],
    kind: "inline-factory",
    factoryFn: "createGeneralConfigsClient",
  },
  {
    id: "operations",
    path: join(root, "src", "client", "operations-client.js"),
    kind: "inline-factory",
    factoryFn: "createOperationsClient",
  },
  {
    id: "performance",
    path: join(root, "src", "client", "performance-client.js"),
    kind: "inline-factory",
    factoryFn: "createPerformanceClient",
  },
  {
    id: "archive-manager",
    path: join(root, "src", "client", "archive-manager-client.js"),
    kind: "inline-factory",
    factoryFn: "createArchiveManagerClient",
  },
  {
    id: "mobile",
    path: join(root, "src", "client", "mobile-client.js"),
    parts: [
      "mobile/locales.js",
      "mobile/styles-base.js",
      "mobile/styles-layout.js",
      "mobile/styles-compat.js",
      "mobile/styles-misc.js",
      "mobile/platform.js",
      "mobile/core.js",
      "mobile/components.js",
      "mobile/effects-shell.js",
      "mobile/effects-gestures.js",
      "mobile/effects-composer.js",
      "mobile/effects-compat.js",
    ],
    kind: "scoped-factory",
    factoryFn: "createMobileClient",
  },
  {
    id: "stt",
    path: join(root, "src", "client", "stt-client.js"),
    parts: ["stt/protocols.js", "stt/nemotron.js", "stt/session.js", "stt/capture.js", "stt/draft.js"],
    kind: "scoped-factory",
    factoryFn: "createSttClient",
  },
];

// A removed client is optional. An existing entry requires all its parts.
const PRESENT_CLIENT_COMPONENTS = CLIENT_COMPONENTS.filter(entry => {
  const present = existsSync(entry.path);
  for (const part of entry.parts ?? []) {
    if (existsSync(join(dirname(entry.path), part)) !== present) {
      throw new Error(`Incomplete client ${entry.id}: missing ${present ? part : entry.path}`);
    }
  }
  return present;
});

export function buildClientBundle() {
  // Deterministic output: normalize every input to LF before embedding, so the
  // bundle is byte-identical on every platform regardless of checkout EOL.
  // `.gitattributes` pins lib/client.js to LF; --check compares byte-exact.
  const normalize = (text) => text.replaceAll("\r\n", "\n");
  const toolkitClientSrc = normalize(readFileSync(join(root, "src", "client", "toolkit-client.js"), "utf8"));
  const identity = computeBuildIdentity(root);

  const inlineSources = [];
  const factoryEntries = PRESENT_CLIENT_COMPONENTS.map((entry) => {
    const raw = normalize(readFileSync(entry.path, "utf8"));
    if (entry.kind === "inline-factory") {
      for (const part of entry.parts ?? []) inlineSources.push(normalize(readFileSync(join(dirname(entry.path), part), "utf8")));
      inlineSources.push(raw);
      return `  ${JSON.stringify(entry.id)}: ${entry.factoryFn}`;
    }
    if (entry.kind === "scoped-factory") {
      const scopedParts = (entry.parts ?? []).map((part) => normalize(readFileSync(join(dirname(entry.path), part), "utf8")));
      scopedParts.push(raw);
      return `  ${JSON.stringify(entry.id)}: (() => {\n${scopedParts.join("\n\n")}\nreturn ${entry.factoryFn};\n})()`;
    }
    const factory = extractClientFactory(raw, entry.id);
    return `  ${JSON.stringify(entry.id)}: ${factory}`;
  });

  return `// Auto-generated by scripts/build.mjs — do not edit directly.
(() => {
// A hot reload replaces this closure, but not the page or its pending write.
const archiveBarrierKey = Symbol.for('spig-dsh-toolkit.archive.sidebar-writes.v1');
const toolkitArchiveWrites = window[archiveBarrierKey] ??= { pending: null };
window.__ModuleLoader__.load({ id: "spig-dsh-toolkit", factory: (require) => {
var module = { exports: {} };
var exports = module.exports;

${toolkitClientSrc}

${inlineSources.join("\n\n")}

const TOOLKIT_CLIENT_FACTORIES = {
${factoryEntries.join(",\n")}
};

const TOOLKIT_CLIENT_IDENTITY = ${JSON.stringify({ version: identity.version, buildId: identity.buildId })};
const toolkitExports = createToolkitClient(require, TOOLKIT_CLIENT_FACTORIES, TOOLKIT_CLIENT_IDENTITY);
exports.name = toolkitExports.name;
exports.inject = toolkitExports.inject;
exports.apply = toolkitExports.apply;
exports.version = TOOLKIT_CLIENT_IDENTITY.version;
exports.buildId = TOOLKIT_CLIENT_IDENTITY.buildId;
module.exports = exports;
return module.exports;
} });
})();
`;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1]);
if (isMain) {
  const output = buildClientBundle();
  const outPath = join(root, "lib", "client.js");
  if (output.includes("\r")) {
    console.error("[spig-dsh-toolkit] build output contains CR; inputs were not normalized to LF.");
    process.exit(1);
  }
  if (process.argv.includes("--check")) {
    const current = readFileSync(outPath, "utf8");
    if (current !== output) {
      console.error(`[spig-dsh-toolkit] lib/client.js is out of sync with client sources. Run "npm run build".`);
      process.exit(1);
    }
    console.log(`[spig-dsh-toolkit] lib/client.js is up to date (${output.length} bytes)`);
  } else {
    writeFileSync(outPath, output, "utf8");
    console.log(`[spig-dsh-toolkit] built ${outPath} (${output.length} bytes, ${PRESENT_CLIENT_COMPONENTS.length} client components)`);
  }
}
