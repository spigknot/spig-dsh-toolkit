import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { createNoticeBoard, cleanRecovery } from "../src/components/compaction-selector/notices.js";

const selectorSource = new URL("../src/client/compaction-selector-client.js", import.meta.url);
const descriptorSource = new URL("../src/components/compaction-selector.js", import.meta.url);

function loadFactory() {
  assert.ok(existsSync(selectorSource), "src/client/compaction-selector-client.js is not implemented");
  const factory = new Function(`${readFileSync(selectorSource, "utf8")}\nreturn createCompactionSelectorClient;`)();
  return factory(() => { throw new Error("pure client tests must not load React"); });
}

function enT() {
  const { LOCALES } = loadFactory();
  return (key) => LOCALES.en[key] ?? key;
}

function ptT() {
  const { LOCALES } = loadFactory();
  return (key) => LOCALES["pt-BR"][key] ?? key;
}

test("recovery is nested: outcome stays in the existing enum, detail lives in notice.recovery", () => {
  const mod = loadFactory();
  assert.deepEqual([...mod.VALID_OUTCOMES].sort(), ["fallback", "primary", "session"]);
  assert.equal(typeof mod.recoveryDetailOf, "function");
  assert.equal(typeof mod.formatRecoveryLine, "function");
  // Legacy notices without recovery still validate and render via the winner model.
  const legacy = { at: "1", outcome: "primary", reasonCode: "ok", model: { provider: "p", model: "m" } };
  assert.equal(mod.chatLineForSession([legacy], enT()), "Compacted by p/m (default)");
});

test("chat line shows the real recovery conclusion with nested routes + count", () => {
  const { chatLineForSession } = loadFactory();
  const notice = {
    at: "2026-12-11T00:00:00.000Z",
    outcome: "primary",
    reasonCode: "ok",
    model: { provider: "p", model: "a", effort: "low" },
    failedAttempts: 0,
    recovery: {
      routes: [
        { provider: "p", model: "a", effort: "low", blocks: 2 },
        { provider: "q", model: "b", effort: "default", blocks: 1 },
      ],
      blocks: 3,
      calls: 3,
    },
  };
  const en = chatLineForSession([notice], enT());
  assert.match(en, /p\/a/u, "names the first attempted route");
  assert.match(en, /q\/b/u, "names the second attempted route");
  assert.match(en, /3/u, "shows the block/call count");
  const pt = chatLineForSession([notice], ptT());
  assert.match(pt, /p\/a/u);
  assert.match(pt, /q\/b/u);
  assert.match(pt, /3/u);
  assert.doesNotMatch(en, /CONTEXT CHECKPOINT COMPACTION/u);
});

test("chat line falls back to the winner model when recovery is absent or empty", () => {
  const { chatLineForSession, LOCALES } = loadFactory();
  assert.ok(typeof LOCALES.en.chatRecovery === "string" && LOCALES.en.chatRecovery.length > 0);
  assert.ok(typeof LOCALES["pt-BR"].chatRecovery === "string");
  const winner = { at: "1", outcome: "fallback", reasonCode: "ok", model: { provider: "p", model: "m" } };
  assert.equal(chatLineForSession([winner], enT()), "Compacted by p/m (default)");
  // Empty recovery never masks the winner model.
  const emptyRecovery = { ...winner, recovery: { routes: [], blocks: 0, calls: 0 } };
  assert.equal(chatLineForSession([emptyRecovery], enT()), "Compacted by p/m (default)");
});

test("formatNotice renders nested recovery routes + counts without prompt text", () => {
  const { formatNotice } = loadFactory();
  const line = formatNotice({
    outcome: "fallback",
    reasonCode: "ok",
    model: { provider: "q", model: "b" },
    recovery: {
      routes: [{ provider: "p", model: "a", effort: "low", blocks: 2 }],
      blocks: 2,
      calls: 2,
    },
  });
  assert.match(line, /fallback/u);
  assert.match(line, /ok/u);
  assert.match(line, /p\/a/u);
  assert.match(line, /2/u);
  assert.doesNotMatch(line, /CONTEXT CHECKPOINT COMPACTION/u);
});

test("effective chain appears only with include Antigravity + primary", () => {
  const { effectiveCompactionChain } = loadFactory();
  assert.equal(typeof effectiveCompactionChain, "function");
  // No primary -> no chain.
  assert.equal(effectiveCompactionChain(null, []), null);
  assert.equal(effectiveCompactionChain({ scope: "all", useAntigravity: true }, []), null);
  // Opt-out -> no chain even with primary.
  assert.equal(
    effectiveCompactionChain({ primary: { provider: "p", model: "m" }, scope: "all", useAntigravity: false }, []),
    null,
  );
  assert.equal(
    effectiveCompactionChain({ primary: { provider: "p", model: "m" }, scope: "all" }, []),
    null,
  );
  // Opt-in + primary -> chain ending at the session step (Hydrogen kept even when inconclusive).
  const chain = effectiveCompactionChain(
    { primary: { provider: "p", model: "m" }, scope: "all", useAntigravity: true },
    [],
  );
  assert.deepEqual(chain.map((s) => s.kind), ["primary", "hydrogen", "session"]);
  assert.equal(chain[0].kind, "primary");
  assert.equal(chain[chain.length - 1].kind, "session");
  assert.equal(chain[1].conditional, true, "inconclusive catalog keeps Hydrogen with qualifier");
});

test("effective chain inserts reserve before hydrogen and session last", () => {
  const { effectiveCompactionChain } = loadFactory();
  const providers = [
    { id: "p", name: "P", models: [{ id: "m", name: "M" }] },
    { id: "antigravity", name: "Antigravity", models: [{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] },
  ];
  const chain = effectiveCompactionChain(
    {
      primary: { provider: "p", model: "m" },
      fallback: { provider: "q", model: "n" },
      scope: "all",
      useAntigravity: true,
    },
    providers,
  );
  const kinds = chain.map((s) => s.kind);
  assert.deepEqual(kinds, ["primary", "fallback", "hydrogen", "session"]);
  assert.equal(chain[2].route.provider, "antigravity");
  assert.equal(chain[2].route.model, "gemini-4-hydrogen");
  assert.equal(chain[2].route.effort, "medium");
  assert.equal(chain[2].conditional, undefined, "supported Hydrogen needs no qualifier");
  // Inconclusive catalog keeps Hydrogen with qualifier instead of hiding it.
  const without = effectiveCompactionChain(
    {
      primary: { provider: "p", model: "m" },
      fallback: { provider: "q", model: "n" },
      scope: "all",
      useAntigravity: true,
    },
    [{ id: "p", name: "P", models: [{ id: "m", name: "M" }] }],
  );
  assert.deepEqual(without.map((s) => s.kind), ["primary", "fallback", "hydrogen", "session"]);
  assert.equal(without[2].conditional, true);
});

test("chain line explains conditional plans and uses existing labels", () => {
  const { chainLineForSelection, LOCALES } = loadFactory();
  assert.ok(typeof LOCALES.en.chainBlocksNote === "string" && LOCALES.en.chainBlocksNote.length > 0);
  assert.ok(typeof LOCALES["pt-BR"].chainBlocksNote === "string");
  assert.ok(typeof LOCALES.en.chainSession === "string" && LOCALES.en.chainSession.length > 0);
  assert.ok(typeof LOCALES["pt-BR"].chainSession === "string");
  assert.ok(typeof LOCALES.en.chainHydrogenConditional === "string" && LOCALES.en.chainHydrogenConditional.length > 0);
  assert.ok(typeof LOCALES["pt-BR"].chainHydrogenConditional === "string");
  const providers = [{ id: "p", name: "P", models: [{ id: "m", name: "M" }] }];
  const selection = { primary: { provider: "p", model: "m" }, scope: "all", useAntigravity: true };
  const en = chainLineForSelection(selection, providers, enT());
  assert.match(en, /P \/ M/u, "reuses the existing route label, not a hardcoded id");
  assert.match(en, new RegExp(LOCALES.en.chainSession.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.match(en, new RegExp(LOCALES.en.chainHydrogenConditional.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), "inconclusive Hydrogen shows availability qualifier");
  assert.match(en, new RegExp(LOCALES.en.chainBlocksNote.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").slice(0, 20), "u"));
  const supported = chainLineForSelection(
    { primary: { provider: "p", model: "m" }, scope: "all", useAntigravity: true },
    [
      { id: "p", name: "P", models: [{ id: "m", name: "M" }] },
      { id: "antigravity", name: "Antigravity", models: [{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] },
    ],
    enT(),
  );
  assert.doesNotMatch(supported, new RegExp(LOCALES.en.chainHydrogenConditional.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.match(supported, /\(medium\)/u);
  const pt = chainLineForSelection(selection, providers, ptT());
  assert.match(pt, new RegExp(LOCALES["pt-BR"].chainSession.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  // No chain without opt-in.
  assert.equal(chainLineForSelection({ primary: { provider: "p", model: "m" }, useAntigravity: false }, [], enT()), null);
});

test("client source uses existing labels/locales and never hardcodes Neon", () => {
  const source = readFileSync(selectorSource, "utf8");
  assert.doesNotMatch(source, /neon/iu, "sem hardcode Neon");
  assert.match(source, /chainLineForSelection/u);
  assert.match(source, /effectiveCompactionChain/u);
  assert.match(source, /recoveryDetailOf/u);
});

test("board allowlists nested recovery counts and drops prompt-shaped fields", () => {
  const board = createNoticeBoard();
  board.push("s1", {
    outcome: "primary",
    reasonCode: "ok",
    model: { provider: "p", model: "a", effort: "low" },
    failedAttempts: 0,
    sessionEqualsPrimary: false,
    turn: 3,
    recovery: {
      routes: [
        { provider: "p", model: "a", effort: "low", blocks: 2 },
        { provider: "q", model: "b", blocks: 1 },
      ],
      blocks: 3,
      calls: 3,
    },
    messages: "PRIVATE-PROMPT",
    prompt: "PRIVATE",
    sessionId: "s1",
  });
  const [notice] = board.forSession("s1");
  assert.equal(notice.outcome, "primary");
  assert.equal(notice.model.provider, "p");
  assert.deepEqual(notice.recovery.routes.map((r) => `${r.provider}/${r.model}`), ["p/a", "q/b"]);
  assert.equal(notice.recovery.blocks, 3);
  assert.equal(notice.recovery.calls, 3);
  assert.equal(notice.turn, 3);
  assert.equal(notice.messages, undefined);
  assert.equal(notice.prompt, undefined);
  assert.equal(notice.sessionId, undefined);
});

test("board enforces recovery limits: max routes, valid ids, bounded counts", () => {
  assert.equal(cleanRecovery(null), undefined);
  assert.equal(cleanRecovery({ routes: [] }), undefined);
  const many = {
    routes: [
      { provider: "p", model: "a", blocks: 1 },
      { provider: "p", model: "b", blocks: 1 },
      { provider: "p", model: "c", blocks: 1 },
      { provider: "p", model: "d", blocks: 1 },
      { provider: "p", model: "e", blocks: 1 },
      { provider: "p", model: "f", blocks: 1 },
    ],
    blocks: 6,
    calls: 6,
  };
  const capped = cleanRecovery(many);
  assert.equal(capped.routes.length, 4, "bounded to 4 routes");
  // Invalid routes are dropped; effort defaults; invalid counts are omitted.
  const mixed = cleanRecovery({
    routes: [
      { provider: "", model: "a" },
      { provider: "p", model: "" },
      { provider: "p", model: "ok", effort: "BAD\nPRIVATE", blocks: -1 },
      { provider: "p", model: "good", blocks: 2 },
    ],
    blocks: -5,
    calls: 999999,
  });
  assert.deepEqual(mixed.routes.map((r) => r.model), ["ok", "good"]);
  assert.equal(mixed.routes[0].effort, "default");
  assert.equal(mixed.routes[0].blocks, undefined);
  assert.equal(mixed.blocks, undefined);
  assert.equal(mixed.calls, undefined);
  // Board stores the cleaned shape, never the raw oversized one.
  const board = createNoticeBoard();
  board.push("s", { outcome: "fallback", reasonCode: "ok", model: { provider: "p", model: "m" }, recovery: many });
  assert.equal(board.forSession("s")[0].recovery.routes.length, 4);
});

test("host-to-UI counting: board output renders routes + totals in the chat line", () => {
  const { chatLineForSession, formatNotice } = loadFactory();
  const board = createNoticeBoard();
  // Shape the router emits via onOutcome: winner model + nested recovery.
  board.push("sess-1", {
    outcome: "fallback",
    reasonCode: "ok",
    model: { provider: "q", model: "b", effort: "medium" },
    failedAttempts: 1,
    recovery: {
      routes: [
        { provider: "p", model: "a", effort: "low", blocks: 2 },
        { provider: "q", model: "b", effort: "medium", blocks: 1 },
      ],
      blocks: 3,
      calls: 4,
    },
  });
  const notices = board.forSession("sess-1");
  const line = chatLineForSession(notices, enT());
  assert.match(line, /p\/a/u);
  assert.match(line, /q\/b/u);
  assert.match(line, /3/u, "unified block total");
  assert.match(line, /4/u, "total stream calls");
  assert.match(formatNotice(notices[0]), /3 blocks/u);
  assert.match(formatNotice(notices[0]), /4 calls/u);
});

test("onOutcome forwards recovery to the board (descriptor passthrough)", () => {
  const source = readFileSync(descriptorSource, "utf8");
  assert.match(source, /recovery[^]*board\.push|board\.push\([^]*recovery/u, "onOutcome must forward recovery");
  assert.match(source, /\{\s*sessionId,\s*outcome,\s*reasonCode,\s*model,\s*failedAttempts,\s*sessionEqualsPrimary,\s*turn,\s*recovery\s*\}/u);
});

test("board stores only the allowlisted health diagnosis, never raw fields", () => {
  const board = createNoticeBoard();
  board.push("s1", {
    outcome: "health",
    reasonCode: "over-budget",
    turn: 55,
    health: {
      bytes: 3306809,
      limit: 16,
      calls: 0,
      rejected: [
        { stage: "primary", code: "single-only", prompt: "PRIVATE-PROMPT" },
        { stage: "fallback", code: "single-only" },
        { stage: "hydrogen", code: "over-budget" },
        { stage: "session", code: "over-budget" },
      ],
      prompt: "PRIVATE-PROMPT",
      error: "PRIVATE-STACK",
    },
    model: { provider: "p", model: "must-not-stick" },
    recovery: { routes: [{ provider: "p", model: "must-not-stick" }], blocks: 9, calls: 9 },
    messages: "PRIVATE-PROMPT",
  });
  const [notice] = board.forSession("s1");
  assert.deepEqual(Object.keys(notice).sort(), ["at", "health", "outcome", "reasonCode", "turn"]);
  assert.equal(notice.outcome, "health");
  assert.equal(notice.reasonCode, "over-budget");
  assert.equal(notice.turn, 55);
  assert.deepEqual(notice.health, {
    bytes: 3306809,
    limit: 16,
    calls: 0,
    rejected: [
      { stage: "primary", code: "single-only" },
      { stage: "fallback", code: "single-only" },
      { stage: "hydrogen", code: "over-budget" },
      { stage: "session", code: "over-budget" },
    ],
  });
  assert.doesNotMatch(JSON.stringify(notice), /PRIVATE|must-not-stick/u);
});

test("board drops malformed health notices and invalid rejected entries fail closed", () => {
  const board = createNoticeBoard();
  // Unknown reason codes are not diagnostics.
  board.push("s", { outcome: "health", reasonCode: "bogus", health: { bytes: 10, limit: 16, calls: 0 } });
  // Non-integer / out-of-contract numbers leave nothing substantive to show.
  const impossible = { outcome: "health", reasonCode: "pressure", health: { bytes: "3MB", limit: 15, calls: 17 } };
  board.push("s", impossible);
  assert.equal(loadFactory().formatOutcomeLine([impossible], enT()), "");
  board.push("s", { outcome: "health", reasonCode: "pressure", health: { bytes: 0, limit: 16 } });
  assert.deepEqual(board.forSession("s"), []);
  // Invalid rejected entries are dropped individually; valid siblings survive cleaned.
  board.push("s", {
    outcome: "health",
    reasonCode: "recovery-failed",
    health: {
      bytes: 1401788,
      limit: 16,
      calls: 4,
      rejected: [
        { stage: "primary", code: "bogus-code" },
        { stage: "evil<script>", code: "failed" },
        { stage: "hydrogen", code: "finish-error", error: "RAW-ERROR" },
        { stage: "session", code: "timeout" },
      ],
    },
  });
  const [notice] = board.forSession("s");
  assert.deepEqual(notice.health, {
    bytes: 1401788,
    limit: 16,
    calls: 4,
    rejected: [
      { stage: "hydrogen", code: "finish-error" },
      { stage: "session", code: "timeout" },
    ],
  });
  assert.doesNotMatch(JSON.stringify(notice), /RAW-ERROR|bogus-code|evil/u);
});

test("Antigravity checkbox authorizes external summarizers without guaranteeing a result", () => {
  const { LOCALES } = loadFactory();
  for (const lang of ["en", "pt-BR"]) {
    assert.ok(LOCALES[lang].allowAgyLabel.length > 0, `${lang} label`);
    assert.ok(LOCALES[lang].allowAgyHint.length > 0, `${lang} hint`);
    assert.match(LOCALES[lang].allowAgyHint, /16/u, `${lang} hint states the call budget`);
  }
  assert.match(LOCALES.en.allowAgyLabel, /external summarizers/iu);
  assert.match(LOCALES.en.allowAgyHint, /authoriz/iu);
  assert.match(LOCALES.en.allowAgyHint, /does not guarantee/iu);
  assert.match(LOCALES.en.allowAgyHint, /only when available/iu);
  assert.match(LOCALES["pt-BR"].allowAgyLabel, /resumidores externos/iu);
  assert.match(LOCALES["pt-BR"].allowAgyHint, /autoriza/iu);
  assert.match(LOCALES["pt-BR"].allowAgyHint, /não garante/iu);
});

test("chain copy describes conditional regional splits under one 16-call total", () => {
  const { LOCALES } = loadFactory();
  assert.match(LOCALES.en.chainLabel, /conditional/iu);
  assert.match(LOCALES["pt-BR"].chainLabel, /condicional/iu);
  assert.match(LOCALES.en.chainBlocksNote, /regions/iu);
  assert.match(LOCALES.en.chainBlocksNote, /16 total|total limit is 16/iu);
  assert.match(LOCALES.en.chainBlocksNote, /only when available and safe/iu);
  assert.match(LOCALES["pt-BR"].chainBlocksNote, /regiões/iu);
  assert.match(LOCALES["pt-BR"].chainBlocksNote, /limite total é de 16/iu);
  assert.match(LOCALES["pt-BR"].chainBlocksNote, /disponível e segura/iu);
});

test("settings diagnosis renders last health plan and route rejections without raw data", () => {
  const { formatOutcomeLine, chatLineForSession, LOCALES } = loadFactory();
  const success = { outcome: "primary", reasonCode: "ok", model: { provider: "p", model: "m" } };
  const health = {
    outcome: "health",
    reasonCode: "over-budget",
    turn: 55,
    health: {
      bytes: 3306809,
      limit: 16,
      calls: 0,
      rejected: [
        { stage: "primary", code: "single-only" },
        { stage: "fallback", code: "single-only" },
        { stage: "hydrogen", code: "over-budget" },
        { stage: "session", code: "over-budget" },
      ],
    },
  };
  const en = formatOutcomeLine([success, health], enT());
  assert.match(en, /3306809/u, "shows eligible-history size, not a prompt");
  assert.match(en, /16/u, "shows the call limit");
  assert.match(en, /primary single-only/u);
  assert.match(en, /hydrogen over-budget/u);
  assert.match(en, /session over-budget/u);
  assert.match(en, /new session/iu, "failure is actionable");
  const pt = formatOutcomeLine([success, health], ptT());
  assert.match(pt, /3306809/u);
  assert.match(pt, /primary single-only/u);
  assert.match(pt, /nova sessão/iu);
  // Pressure is a diagnosis, not a completed compaction: reason is localized
  // and the chat dock line ignores health notices entirely.
  const pressure = { outcome: "health", reasonCode: "pressure", health: { bytes: 629174, limit: 16, calls: 0 } };
  assert.match(formatOutcomeLine([pressure], ptT()), new RegExp(LOCALES["pt-BR"].healthReason_pressure, "u"));
  assert.equal(chatLineForSession([health], enT()), null);
  // Client-side cleaning fails closed too: nothing raw is echoed.
  const dirty = { outcome: "health", reasonCode: "PRIVATE-REASON", health: { bytes: "RAW-BYTES", limit: 16, calls: 99, rejected: [{ stage: "primary", code: "RAW-CODE" }] } };
  const cleaned = formatOutcomeLine([success, dirty], enT());
  assert.doesNotMatch(cleaned, /PRIVATE-REASON|RAW-BYTES|RAW-CODE/u);
  // Section wires the translator and a diagnosis label (informative only).
  const source = readFileSync(selectorSource, "utf8");
  assert.match(source, /formatOutcomeLine\(view\.notices,\s*t\)/u);
  assert.match(source, /diagnosticLabel/u);
});
