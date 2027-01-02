/**
 * Spig DSH Toolkit — Compaction Selector Client Component.
 * Bundled into `lib/client.js` by `scripts/build.mjs` (LF-normalized, deterministic).
 * Contract: `POST /api/spig-compaction.<get|set|notices>` with the
 * `client-request/rpcId/method/payload` envelope. Notices are ephemeral,
 * per-session outcome metadata only (no prompt text).
 *
 * Chat line: `conversation.chat.turnTail` occupant `compaction-notice`,
 * injected per sessionId. The slot renders on every completed turn, so the
 * line is anchored: it shows only on the turn whose number matches
 * `notice.turn` (stamped by the host from `compaction/start`); other turns
 * and unanchored notices render nothing. It fetches `notices {sessionId}` on mount/session
 * change and re-fetches on the session's verified event source
 * (`binding.eventSource`: durable accepted `compaction/end` appends reload
 * the board, reconnect replaces reconcile it). A bounded stale-retry covers
 * the query-before-board.push race; a bounded attach-retry covers bindings
 * that materialize after mount. No polling, no catalog fetch on the
 * dock: route names come from `notice.model`, the model that really ran the
 * summary (the stored choice may have changed since). The settings section
 * only edits the stored choice.
 */
// Thinking toggles recreate the factory, not the connection. Keep only the
// write barrier and revision shared; catalog, notices and views remain local.
const compactionWriteBarriers = new WeakMap();
function createCompactionSelectorClient(require, Slider, ModelSelect, { SettingsPicker, modelPickerCss } = {}) {
  const NS = "spig-toolkit.compaction-selector";
  // Literal RPC methods (kept greppable for contract tests):
  // `spig-compaction.get`, `spig-compaction.set`, `spig-compaction.notices`.
  const RPC_PREFIX = "spig-compaction.";
  const ENDPOINTS = ["get", "set", "notices"];
  const VALID_OUTCOMES = ["primary", "fallback", "session"];
  // Health diagnostics (`onHealth`) are informative only: fixed reason/stage/
  // code allowlists, a 16-call budget, and bounded counts. Anything else is
  // dropped client-side too, so a malformed notice can never echo raw text.
  const HEALTH_LIMIT = 16;
  const MAX_HEALTH_BYTES = 1_000_000_000;
  const MAX_HEALTH_CALLS = HEALTH_LIMIT;
  const MAX_HEALTH_REJECTED = 8;
  const HEALTH_REASON_CODES = new Set([
    "over-budget", "unplannable", "deadline", "no-safe-range",
    "recovery-failed", "pressure", "unchanged",
  ]);
  const HEALTH_STAGES = new Set(["primary", "fallback", "hydrogen", "session"]);
  const HEALTH_REJECTED_CODES = new Set([
    "single-only", "over-budget", "unplannable", "unsupported-effort",
    "provider-unavailable", "oversized-blocks", "non-shrinking",
    "empty-summary", "finish-error", "resolve-failed", "no-planner",
    "plan-failed", "timeout", "failed",
  ]);
  const RETRY_DELAYS_MS = [300, 900];
  // Bounded attach retries: bindings are exposed lazily, so a missing
  // binding at mount is retried a few times, then the source degrades to
  // mount-time fetch only. No steady-state polling.
  const ATTACH_RETRY_DELAYS_MS = [1000, 2000, 4000];

  const LOCALES = {
    en: {
      nav: "Compaction",
      title: "Compaction selector",
      subtitle: "Chooses which model summarizes history. The chat model is always the last resort.",
      statusDefault: "Same model as the conversation (DSH default).",
      statusChosen: "{primary} · {scope}",
      primaryLabel: "Primary model",
      fallbackLabel: "Fallback model (optional)",
      clearFallback: "Clear fallback",
      providerLabel: "Provider",
      modelLabel: "Model",
      effortLabel: "Reasoning effort",
      effortDefault: "Default (the model's own)",
      scopeLabel: "Use it for",
      scopeAll: "all conversations",
      scopeAntigravity: "Antigravity conversations only",
      allowAgyLabel: "Allow external summarizers for Antigravity conversations",
      allowAgyHint: "Authorizes sending eligible Antigravity history to the configured primary/fallback summarizers and, when needed, the Antigravity reserves. This does not guarantee a summary or a model switch: each step runs only when available and safe, within 16 total calls.",
      choose: "Choose…",
      configure: "Configure…",
      save: "Save",
      saving: "Saving…",
      clear: "Use the conversation model",
      cancel: "Cancel",
      loading: "Loading compaction selector…",
      refresh: "Refresh",
      noticeLabel: "Last compaction outcome",
      errorPrefix: "Compaction selector failed",
      chatDoneBy: "Compacted by {route} ({effort})",
      chatSessionTag: " (session model)",
      chatFallbackMark: "->fallback",
      chatPrimaryNoRoute: "Summarized (primary)",
      chatFallbackNoRoute: "Summarized (fallback — primary failed)",
      chatSession: "Summarized with the session model",
      chatRecovery: "Recovered via {routes} — {blocks} blocks in {calls} calls",
      chatRecoveryNoRoute: "Recovered with the session model",
      chainLabel: "Effective chain (conditional)",
      chainSession: "conversation model (current effort)",
      chainBlocksNote: "Primary/fallback may split into safe regions (1-16 calls) and the Antigravity reserves may paginate; the total limit is 16 calls per operation, and each step runs only when available and safe.",
      chainHydrogenConditional: "medium if available",
      diagnosticLabel: "Last compaction diagnosis",
      "healthReason_over-budget": "over the call budget",
      healthReason_unplannable: "could not be planned safely",
      healthReason_deadline: "deadline exceeded",
      "healthReason_no-safe-range": "no safe range to compact",
      "healthReason_recovery-failed": "recovery failed on every route",
      healthReason_pressure: "context pressure",
      healthReason_unchanged: "unchanged",
      healthBytes: "~{bytes} bytes of eligible history",
      healthCallsLimit: "{calls} of {limit} calls used",
      healthCallsOnly: "{calls} calls used",
      healthRejected: "rejected: {items}",
      healthActionFailure: "Action: start a new session from a handoff summary and continue there; retrying this same region is unlikely to fit.",
      healthActionPressure: "Pressure only: compaction is attempted at the next safe point; if failures repeat, start a new session from a handoff summary.",
      healthActionUnchanged: "No change accepted: treat this as no compaction progress; if it persists, start a new session from a handoff summary.",
    },
    "pt-BR": {
      nav: "Compactação",
      title: "Seletor de compactação",
      subtitle: "Escolhe qual modelo resume o histórico. O modelo da conversa é sempre a última alternativa.",
      statusDefault: "Mesmo modelo da conversa (padrão DSH).",
      statusChosen: "{primary} · {scope}",
      primaryLabel: "Modelo principal",
      fallbackLabel: "Modelo reserva (opcional)",
      clearFallback: "Limpar reserva",
      providerLabel: "Provedor",
      modelLabel: "Modelo",
      effortLabel: "Esforço de raciocínio",
      effortDefault: "Padrão (do próprio modelo)",
      scopeLabel: "Aplicar em",
      scopeAll: "todas as conversas",
      scopeAntigravity: "apenas conversas Antigravity",
      allowAgyLabel: "Autorizar resumidores externos para conversas Antigravity",
      allowAgyHint: "Autoriza enviar o histórico elegível do Antigravity aos resumidores principal/reserva configurados e, quando necessário, às reservas Antigravity. Não garante resumo nem troca de modelo: cada etapa só roda quando disponível e segura, dentro de 16 chamadas no total.",
      choose: "Escolher…",
      configure: "Configurar…",
      save: "Salvar",
      saving: "Salvando…",
      clear: "Usar o modelo da conversa",
      cancel: "Cancelar",
      loading: "Carregando seletor de compactação…",
      refresh: "Atualizar",
      noticeLabel: "Último resultado de compactação",
      errorPrefix: "Falha no seletor de compactação",
      chatDoneBy: "Compactação feita pelo {route} ({effort})",
      chatSessionTag: " (modelo da sessão)",
      chatFallbackMark: "->fallback",
      chatPrimaryNoRoute: "Resumido (principal)",
      chatFallbackNoRoute: "Resumido (reserva — principal falhou)",
      chatSession: "Compactado com modelo da sessão",
      chatRecovery: "Recuperação via {routes} — {blocks} blocos em {calls} chamadas",
      chatRecoveryNoRoute: "Recuperado com o modelo da sessão",
      chainLabel: "Cadeia efetiva (condicional)",
      chainSession: "modelo da conversa (esforço atual)",
      chainBlocksNote: "O principal e a reserva podem dividir em regiões seguras (1-16 chamadas) e as reservas Antigravity podem paginar; o limite total é de 16 chamadas por operação, e cada etapa só roda quando disponível e segura.",
      chainHydrogenConditional: "médio se disponível",
      diagnosticLabel: "Último diagnóstico de compactação",
      "healthReason_over-budget": "acima do orçamento de chamadas",
      healthReason_unplannable: "não pôde ser planejado com segurança",
      healthReason_deadline: "prazo excedido",
      "healthReason_no-safe-range": "sem região segura para compactar",
      "healthReason_recovery-failed": "a recuperação falhou em todas as rotas",
      healthReason_pressure: "pressão de contexto",
      healthReason_unchanged: "sem alteração",
      healthBytes: "~{bytes} bytes de histórico elegível",
      healthCallsLimit: "{calls} de {limit} chamadas usadas",
      healthCallsOnly: "{calls} chamadas usadas",
      healthRejected: "descartadas: {items}",
      healthActionFailure: "Ação: inicie uma nova sessão a partir de um resumo de retomada e continue nela; repetir essa mesma região provavelmente não caberá.",
      healthActionPressure: "Apenas pressão: a compactação é tentada no próximo ponto seguro; se as falhas se repetirem, inicie uma nova sessão a partir de um resumo de retomada.",
      healthActionUnchanged: "Nenhuma alteração aceita: trate como ausência de progresso de compactação; se persistir, inicie uma nova sessão a partir de um resumo de retomada.",
    },
  };

  function isRoute(value) {
    return (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.provider === "string" &&
      value.provider.trim().length > 0 &&
      typeof value.model === "string" &&
      value.model.trim().length > 0
    );
  }

  function cleanRoute(value) {
    if (value === null || value === undefined) return undefined;
    if (!isRoute(value)) throw new Error("compaction route needs {provider, model}");
    const out = { provider: value.provider.trim(), model: value.model.trim() };
    const effort = value.effort ?? "default";
    if (effort !== "default") out.effort = effort;
    return out;
  }

  function parseSelectionView(value) {
    if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) {
      return { selection: null, providers: [], efforts: [], notices: [] };
    }
    let selection = null;
    const raw = value.selection;
    if (raw !== null && raw !== undefined) {
      if (typeof raw !== "object" || Array.isArray(raw) || !isRoute(raw.primary)) {
        throw new Error("compaction selection needs primary {provider, model}");
      }
      const scope = raw.scope ?? "all";
      if (scope !== "all" && scope !== "antigravity") throw new Error("compaction scope must be 'all' or 'antigravity'");
      selection = {
        primary: cleanRoute(raw.primary),
        scope,
        ...(typeof raw.useAntigravity === "boolean" ? { useAntigravity: raw.useAntigravity } : {}),
      };
      const fallback = raw.fallback === undefined || raw.fallback === null ? undefined : cleanRoute(raw.fallback);
      if (fallback !== undefined) selection.fallback = fallback;
    }
    return {
      selection,
      providers: Array.isArray(value.providers) ? value.providers : [],
      efforts: Array.isArray(value.efforts) ? value.efforts : [],
      notices: Array.isArray(value.notices) ? value.notices : [],
    };
  }

  function cleanFallback(value) {
    if (value === null || value === undefined) return undefined;
    try {
      return cleanRoute(value);
    } catch {
      return undefined;
    }
  }

  function buildSetPayload(selection, sessionId) {
    if (selection === null || selection === undefined) {
      return sessionId === undefined ? { value: null } : { value: null, sessionId };
    }
    if (typeof selection !== "object" || Array.isArray(selection) || !isRoute(selection.primary)) {
      throw new Error("compaction selection needs primary {provider, model}");
    }
    const scope = selection.scope ?? "all";
    const value = {
      primary: cleanRoute(selection.primary),
      scope,
      ...(typeof selection.useAntigravity === "boolean" ? { useAntigravity: selection.useAntigravity } : {}),
    };
    const fallback = cleanFallback(selection.fallback);
    if (fallback !== undefined) value.fallback = fallback;
    const payload = { value };
    if (sessionId !== undefined) payload.sessionId = sessionId;
    return payload;
  }

  function isSafeCount(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  function cleanRecoveryRoutes(routes) {
    if (!Array.isArray(routes)) return [];
    const out = [];
    for (const route of routes) {
      if (route === null || route === undefined || typeof route !== "object" || Array.isArray(route)) continue;
      if (typeof route.provider !== "string" || route.provider.trim().length === 0) continue;
      if (typeof route.model !== "string" || route.model.trim().length === 0) continue;
      const entry = { provider: route.provider.trim(), model: route.model.trim() };
      if (typeof route.effort === "string" && route.effort.trim().length > 0) entry.effort = route.effort.trim();
      if (isSafeCount(route.blocks)) entry.blocks = route.blocks;
      out.push(entry);
      if (out.length >= 16) break;
    }
    return out;
  }

  function recoveryDetailOf(notice) {
    const recovery = notice?.recovery;
    if (recovery === null || recovery === undefined || typeof recovery !== "object" || Array.isArray(recovery)) return undefined;
    return recovery;
  }

  function recoveryTotals(recovery, routes) {
    const list = Array.isArray(routes) ? routes : [];
    let summed = 0;
    let hasBlocks = false;
    for (const route of list) {
      if (isSafeCount(route.blocks)) {
        summed += route.blocks;
        hasBlocks = true;
      }
    }
    const blocks = isSafeCount(recovery?.blocks)
      ? recovery.blocks
      : (hasBlocks ? summed : list.length);
    const calls = isSafeCount(recovery?.calls) ? recovery.calls : blocks;
    return { blocks, calls };
  }

  function formatRecoveryRoutes(routes) {
    return routes.map((route) => {
      const base = `${route.provider}/${route.model}`;
      const effort = typeof route.effort === "string" && route.effort.length > 0 ? route.effort : "default";
      const sized = isSafeCount(route.blocks) && route.blocks !== 1 ? `${base} (${effort}) ×${route.blocks}` : `${base} (${effort})`;
      return sized;
    }).join(" → ");
  }

  function formatRecoveryLine(notice, t) {
    const recovery = recoveryDetailOf(notice);
    if (recovery === undefined) return null;
    const routes = cleanRecoveryRoutes(recovery.routes);
    if (routes.length === 0) return null;
    const { blocks, calls } = recoveryTotals(recovery, routes);
    return t("chatRecovery")
      .replace("{routes}", formatRecoveryRoutes(routes))
      .replace("{blocks}", String(blocks))
      .replace("{calls}", String(calls));
  }

  function localize(t, key) {
    const value = typeof t === "function" ? t(key) : undefined;
    return typeof value === "string" && value !== key ? value : (LOCALES.en[key] ?? key);
  }

  function cleanHealth(health) {
    if (health === null || health === undefined || typeof health !== "object" || Array.isArray(health)) return undefined;
    const out = {};
    if (Number.isSafeInteger(health.bytes) && health.bytes > 0 && health.bytes <= MAX_HEALTH_BYTES) out.bytes = health.bytes;
    if (health.limit === HEALTH_LIMIT) out.limit = HEALTH_LIMIT;
    if (Number.isSafeInteger(health.calls) && health.calls >= 0 && health.calls <= MAX_HEALTH_CALLS) out.calls = health.calls;
    if (Array.isArray(health.rejected)) {
      const rejected = [];
      for (const entry of health.rejected) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
        if (!HEALTH_STAGES.has(entry.stage) || !HEALTH_REJECTED_CODES.has(entry.code)) continue;
        rejected.push({ stage: entry.stage, code: entry.code });
        if (rejected.length >= MAX_HEALTH_REJECTED) break;
      }
      if (rejected.length > 0) out.rejected = rejected;
    }
    return out.bytes === undefined && out.calls === undefined && out.rejected === undefined ? undefined : out;
  }

  function cleanHealthNotice(notice) {
    if (notice === null || notice === undefined || typeof notice !== "object" || Array.isArray(notice)) return undefined;
    if (notice.outcome !== "health" || !HEALTH_REASON_CODES.has(notice.reasonCode)) return undefined;
    const health = cleanHealth(notice.health);
    return health === undefined ? undefined : { reasonCode: notice.reasonCode, health };
  }

  /**
   * One actionable diagnosis from the latest `health` notice: estimated
   * eligible-history bytes, calls used against the 16-call budget, the
   * discarded stages with allowlisted codes, and a next step. Returns null
   * for anything that does not clean — never echoes raw reason/error text.
   */
  function formatHealthLine(notice, t) {
    const cleaned = cleanHealthNotice(notice);
    if (cleaned === undefined) return null;
    const { reasonCode, health } = cleaned;
    const parts = [localize(t, `healthReason_${reasonCode}`)];
    if (health.bytes !== undefined) parts.push(localize(t, "healthBytes").replace("{bytes}", String(health.bytes)));
    if (health.calls !== undefined) {
      parts.push(health.limit !== undefined
        ? localize(t, "healthCallsLimit").replace("{calls}", String(health.calls)).replace("{limit}", String(health.limit))
        : localize(t, "healthCallsOnly").replace("{calls}", String(health.calls)));
    }
    if (health.rejected !== undefined) {
      const items = health.rejected.map((entry) => `${entry.stage} ${entry.code}`).join(", ");
      parts.push(localize(t, "healthRejected").replace("{items}", items));
    }
    parts.push(localize(t, reasonCode === "pressure" ? "healthActionPressure" : reasonCode === "unchanged" ? "healthActionUnchanged" : "healthActionFailure"));
    return parts.join(" · ");
  }

  function formatNotice(notice, t) {
    if (notice === null || notice === undefined || typeof notice !== "object") return "";
    if (notice.outcome === "health") return formatHealthLine(notice, t) ?? "";
    const outcome = typeof notice.outcome === "string" ? notice.outcome : "unknown";
    const reason = typeof notice.reasonCode === "string" ? notice.reasonCode : "";
    const recovery = recoveryDetailOf(notice);
    if (recovery !== undefined) {
      const routes = cleanRecoveryRoutes(recovery.routes);
      if (routes.length === 0) {
        const model = routeNameOf(notice.model);
        return [outcome, reason, model].filter((part) => part !== null && part !== "").join(" · ");
      }
      const { blocks, calls } = recoveryTotals(recovery, routes);
      return [outcome, reason, formatRecoveryRoutes(routes), `${blocks} blocks`, `${calls} calls`]
        .filter((part) => part !== null && part !== "")
        .join(" · ");
    }
    const model = routeNameOf(notice.model);
    return [outcome, reason, model].filter((part) => part !== null && part !== "").join(" · ");
  }

  function formatOutcomeLine(notices, t) {
    if (!Array.isArray(notices) || notices.length === 0) return "";
    const last = notices[notices.length - 1];
    if (last?.outcome === "health") {
      const diagnosis = formatHealthLine(last, t);
      if (diagnosis !== null) return diagnosis;
      const previous = latestValidNotice(notices);
      return previous === undefined ? "" : formatNotice(previous, t);
    }
    return formatNotice(last, t);
  }

  function isValidNotice(notice) {
    return (
      notice !== null &&
      typeof notice === "object" &&
      !Array.isArray(notice) &&
      VALID_OUTCOMES.includes(notice.outcome)
    );
  }

  function latestValidNotice(notices) {
    if (!Array.isArray(notices)) return undefined;
    for (let i = notices.length - 1; i >= 0; i--) {
      if (isValidNotice(notices[i])) return notices[i];
    }
    return undefined;
  }

  function latestAt(notices) {
    if (!Array.isArray(notices) || notices.length === 0) return null;
    const last = notices[notices.length - 1];
    return last && typeof last === "object" && typeof last.at === "string" ? last.at : null;
  }

  /**
   * Durable, accepted `compaction/end` seq from a session-window entry.
   * Verified shape (`dsh-api-session-controller` contract + `dsh-session`
   * types): `{type:'event', event:{type:'compaction/end', seq, data?}}`.
   * Rejected ends (`data.error`) never drive the line; transient live-chunks
   * and non-compaction events are ignored. Anything else yields undefined.
   */
  function compactionEndSeq(entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry.type !== "event") return undefined;
    const event = entry.event;
    if (!event || typeof event !== "object" || Array.isArray(event) || event.type !== "compaction/end") return undefined;
    if (typeof event.seq !== "number" || !Number.isSafeInteger(event.seq)) return undefined;
    if (event.data && typeof event.data === "object" && !Array.isArray(event.data) && event.data.error) return undefined;
    return event.seq;
  }

  /**
   * The model that really ran the summary, from the allowlisted notice
   * metadata. Object `{provider,model}` or plain string; anything else means
   * the route is unknown (never the stored choice: it may have changed since
   * the compaction ran).
   */
  function routeNameOf(model) {
    if (model && typeof model === "object" && !Array.isArray(model)) {
      if (typeof model.provider === "string" && typeof model.model === "string") {
        return `${model.provider}/${model.model}`;
      }
      return null;
    }
    if (typeof model === "string" && model.length > 0) return model;
    return null;
  }

  function routeEffortOf(model) {
    if (model && typeof model === "object" && !Array.isArray(model)
      && typeof model.effort === "string" && model.effort.length > 0) return model.effort;
    return "default";
  }

  /**
   * The discreet per-session chat line. Latest valid notice wins; unknown or
   * malformed entries are filtered out. The line names the route that ran
   * and its effort, then appends one (->fallback) marker per failed
   * candidate before it. A session run with no prior failure keeps the
   * session tag. Without a valid notice nothing renders.
   */
  function chatLineForSession(notices, t) {
    const notice = latestValidNotice(notices);
    if (notice === undefined) return null;
    const recovered = formatRecoveryLine(notice, t);
    if (recovered !== null) return recovered;
    const name = routeNameOf(notice.model);
    if (name === null) {
      if (notice.outcome === "fallback") return t("chatFallbackNoRoute");
      if (notice.outcome === "session") return t("chatSession");
      return t("chatPrimaryNoRoute");
    }
    const effort = routeEffortOf(notice.model);
    const fails = Number.isSafeInteger(notice.failedAttempts) && notice.failedAttempts > 0
      ? notice.failedAttempts
      : 0;
    let line = t("chatDoneBy").replace("{route}", name).replace("{effort}", effort);
    if (fails > 0) line += `(${t("chatFallbackMark").repeat(fails)})`;
    if (notice.outcome === "session" && fails === 0 && notice.sessionEqualsPrimary !== true) line += t("chatSessionTag");
    return line;
  }

  function isTurnNumber(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  /**
   * Turn number of a turn-tail owner context. Verified owner props
   * (`TurnTailOwnerProps`): `{ turn: TurnLocation, seq, openFile }` with
   * `TurnLocation.turn: number`. A bare number is accepted too; anything
   * else is unknown.
   */
  function turnNumberOf(...args) {
    for (const arg of args) {
      if (!arg || typeof arg !== "object" || Array.isArray(arg)) continue;
      const turn = arg.turn;
      if (isTurnNumber(turn)) return turn;
      if (turn && typeof turn === "object" && isTurnNumber(turn.turn)) return turn.turn;
    }
    return undefined;
  }

  /**
   * Notices anchored to one turn. The turn tail renders on every completed
   * turn, so the line must only show on the turn whose compaction produced
   * the notice (`notice.turn`, stamped by the host). An unknown turn or an
   * unanchored notice matches nothing: no line beats a repeated line.
   */
  function noticesForTurn(notices, turn) {
    if (!Array.isArray(notices) || !isTurnNumber(turn)) return [];
    return notices.filter((notice) => isValidNotice(notice) && notice.turn === turn);
  }

  function shouldCloseAfterSave(saveState) {
    return !saveState || !saveState.error;
  }

  function emptyEditor() {
    return {
      primaryProvider: "",
      primaryModel: "",
      primaryEffort: "default",
      fallbackProvider: "",
      fallbackModel: "",
      fallbackEffort: "default",
      scope: "all",
      useAntigravity: false,
    };
  }

  function editorFromSelection(selection) {
    const base = emptyEditor();
    if (!selection) return base;
    return {
      primaryProvider: selection.primary?.provider ?? "",
      primaryModel: selection.primary?.model ?? "",
      primaryEffort: selection.primary?.effort ?? "default",
      fallbackProvider: selection.fallback?.provider ?? "",
      fallbackModel: selection.fallback?.model ?? "",
      fallbackEffort: selection.fallback?.effort ?? "default",
      scope: selection.scope ?? "all",
      useAntigravity: selection.useAntigravity,
    };
  }

  /**
   * Single editor state transition. Effort belongs to the chosen model: it
   * resets whenever its provider or model changes, so a stale effort from
   * another model is never saved.
   */
  function editorFieldReducer(prev, field, value) {
    const next = { ...prev, [field]: value };
    if (field === "primaryProvider") {
      next.primaryModel = "";
      next.primaryEffort = "default";
    } else if (field === "primaryModel") {
      next.primaryEffort = "default";
    } else if (field === "fallbackProvider") {
      next.fallbackModel = "";
      next.fallbackEffort = "default";
    } else if (field === "fallbackModel") {
      next.fallbackEffort = "default";
    }
    return next;
  }

  function createCompactionSelectorController(connection, ctx) {
    const key = connection?.[Symbol.for('cordis.original')] ?? connection;
    const barrier = compactionWriteBarriers.get(key) ?? { revision: 0, pending: null };
    if (key && typeof key === 'object') compactionWriteBarriers.set(key, barrier);
    let viewRevision = 0;
    let catalogGroups;
    async function readCatalog() {
      try {
        const result = await ctx?.get("remote.models")?.catalog?.();
        if (result?.ok && Array.isArray(result.value?.groups)) return result.value.groups;
      } catch { /* Legacy deployments still expose provider names through the preference RPC. */ }
    }
    const withCatalog = raw => ({ ...parseSelectionView(raw), ...(catalogGroups ? { providers: catalogGroups } : {}) });
    let state = {
      view: { selection: null, providers: [], efforts: [], notices: [] },
      loading: false,
      ready: false,
      error: undefined,
    };
    const listeners = new Set();
    const notify = () => { for (const fn of listeners) fn(state); };

    const callRpc = async (endpoint, payload) => {
      const res = await connection.rpc.call("/api", `${RPC_PREFIX}${endpoint}`, payload ?? {});
      if (!res || !res.ok) throw new Error(res?.error?.message ?? `Failed to call ${RPC_PREFIX}${endpoint}`);
      return res.value;
    };

    const refresh = async () => {
      state = { ...state, loading: true, error: undefined };
      notify();
      try {
        catalogGroups = await readCatalog();
        while (barrier.pending) await barrier.pending;
        const revision = barrier.revision;
        const raw = await callRpc("get", catalogGroups ? { includeCatalog: false } : {});
        if (revision !== barrier.revision) return refresh();
        if (!raw || !("selection" in raw)) throw new Error("Invalid compaction preference response");
        viewRevision = revision;
        state = { view: withCatalog(raw), loading: false, ready: true, error: undefined };
      } catch (err) {
        state = { ...state, loading: false, ready: false, error: err instanceof Error ? err.message : String(err) };
      }
      notify();
      return state;
    };

    const save = async (selection, sessionId) => {
      if (!state.ready || state.loading) return state;
      if (barrier.pending || viewRevision !== barrier.revision) return refresh();
      state = { ...state, loading: true, error: undefined };
      viewRevision = ++barrier.revision;
      const write = Promise.resolve().then(() => callRpc("set", { ...buildSetPayload(selection, sessionId), ...(catalogGroups ? { includeCatalog: false } : {}) }));
      barrier.pending = write.then(() => {}, () => {}).finally(() => { barrier.pending = null; });
      notify();
      try {
        const raw = await write;
        state = { view: withCatalog(raw), loading: false, ready: true, error: undefined };
      } catch (err) {
        state = { ...state, loading: false, ready: true, error: err instanceof Error ? err.message : String(err) };
      }
      notify();
      return state;
    };

    const loadNotices = async (sessionId) => {
      if (sessionId === undefined || sessionId === null || sessionId === "") return state;
      try {
        const raw = await callRpc("notices", { sessionId });
        const notices = Array.isArray(raw?.notices) ? raw.notices : [];
        state = { ...state, view: { ...state.view, notices }, error: undefined };
      } catch (err) {
        state = { ...state, error: err instanceof Error ? err.message : String(err) };
      }
      notify();
      return state;
    };

    return {
      getSnapshot: () => state,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      refresh,
      save,
      loadNotices,
    };
  }

  /**
   * Event-driven per-session notice source for the chat dock occupant.
   * Trigger: the session's verified `binding.eventSource`
   * (`dsh-api-session-controller` contract): an `append` change carrying a
   * durable, accepted `compaction/end` entry refetches the board; `replace`
   * reconciles it without relaunching history; prepend/settle-assistant and
   * live chunks are ignored. Entries are filtered by validated seq with
   * dedupe, never by scanning the window. One `notices` fetch on start;
   * a bounded stale-retry covers the query-before-board.push race, and a
   * bounded attach-retry covers bindings that materialize after mount.
   * No polling, no catalog fetch. Concurrent triggers coalesce via a dirty
   * flag; stop() settles everything. Without a session store it degrades to
   * the mount-time fetch.
   */
  function createNoticeSource(connection, sessionId, sessionsOf, delays = RETRY_DELAYS_MS, attachDelays = []) {
    let state = { notices: [], loading: false, error: undefined, revision: 0 };
    const listeners = new Set();
    let stopped = false;
    let inflight = false;
    let dirty = false;
    let latestOpts = null;
    let sessionUnsub = null;
    let sessionSource = null;
    let lastRevision = null;
    let maxSeq = null;
    let retryTimer = null;
    let attachTimer = null;
    let sleepResolve = null;
    const notify = () => { for (const fn of listeners) fn(state); };

    const callNotices = async () => {
      const res = await connection.rpc.call("/api", `${RPC_PREFIX}notices`, { sessionId });
      if (!res || !res.ok) throw new Error(res?.error?.message ?? `Failed to call ${RPC_PREFIX}notices`);
      const raw = res.value;
      return Array.isArray(raw?.notices) ? raw.notices : [];
    };

    const sleep = (ms) => new Promise((resolve) => {
      sleepResolve = resolve;
      retryTimer = setTimeout(() => { retryTimer = null; sleepResolve = null; resolve(); }, ms);
    });

    const runOnce = async ({ retryIfStale = false, knownAt = null } = {}) => {
      state = { ...state, loading: true, error: undefined };
      notify();
      try {
        const notices = await callNotices();
        if (stopped) return;
        state = { notices, loading: false, error: undefined, revision: state.revision + 1 };
        notify();
        if (retryIfStale) {
          for (let i = 0; i < delays.length; i++) {
            if (stopped || latestAt(state.notices) !== knownAt) break;
            await sleep(delays[i]);
            if (stopped) return;
            const again = await callNotices();
            if (stopped) return;
            state = { notices: again, loading: false, error: undefined, revision: state.revision + 1 };
            notify();
          }
        }
      } catch (err) {
        if (stopped) return;
        state = { ...state, loading: false, error: err instanceof Error ? err.message : String(err) };
        notify();
      }
    };

    const load = async (options = {}) => {
      if (stopped) return state;
      // Bindings materialize lazily: re-attempt the attach whenever a load
      // finds no source, so a binding that appears later still gets watched.
      if (!sessionSource) attachSession();
      if (inflight) {
        dirty = true;
        latestOpts = options;
        return state;
      }
      inflight = true;
      try {
        let opts = options;
        for (;;) {
          dirty = false;
          latestOpts = null;
          await runOnce(opts);
          if (stopped) return state;
          if (!dirty) break;
          opts = latestOpts ?? { retryIfStale: false, knownAt: null };
        }
      } finally {
        inflight = false;
      }
      return state;
    };

    const readWindow = () => {
      try {
        if (!sessionSource || typeof sessionSource.getSnapshot !== "function") return null;
        const snap = sessionSource.getSnapshot();
        if (!snap || typeof snap !== "object") return null;
        return snap;
      } catch {
        return null;
      }
    };

    const checkSessionEvent = () => {
      if (stopped || !sessionSource) return;
      const snap = readWindow();
      if (!snap) return;
      const rev = typeof snap.revision === "number" ? snap.revision : null;
      if (rev !== null && rev === lastRevision) return;
      lastRevision = rev;
      const change = snap.change;
      if (!change || typeof change !== "object") return;
      if (change.kind === "replace") {
        // Reconnect reconcile: refetch the board, never relaunch history.
        void load({ retryIfStale: false, knownAt: null });
        return;
      }
      // Only durable appends drive the line; prepend, settle-assistant and
      // live chunks are ignored without touching the window entries.
      if (change.kind !== "append") return;
      const entries = Array.isArray(change.entries) ? change.entries : [];
      let fresh = false;
      for (const entry of entries) {
        const seq = compactionEndSeq(entry);
        if (seq === undefined) continue;
        if (maxSeq === null || seq > maxSeq) {
          maxSeq = seq;
          fresh = true;
        }
      }
      if (fresh) void load({ retryIfStale: true, knownAt: latestAt(state.notices) });
    };

    const detachSession = () => {
      if (typeof sessionUnsub === "function") {
        try {
          sessionUnsub();
        } catch {
          // Detach is best-effort.
        }
      }
      sessionUnsub = null;
      sessionSource = null;
    };

    const attachSession = () => {
      detachSession();
      let eventSource = null;
      try {
        const sessions = typeof sessionsOf === "function" ? sessionsOf() : undefined;
        const binding = typeof sessions?.binding === "function" ? sessions.binding(sessionId) : undefined;
        // The event source is a separate face from binding.session; a
        // borrowed binding may simply not have one.
        eventSource = binding?.eventSource ?? null;
      } catch {
        eventSource = null;
      }
      if (
        !eventSource ||
        typeof eventSource.subscribe !== "function" ||
        typeof eventSource.getSnapshot !== "function"
      ) {
        return false;
      }
      sessionSource = eventSource;
      try {
        sessionUnsub = eventSource.subscribe(() => checkSessionEvent());
      } catch {
        sessionUnsub = null;
        sessionSource = null;
        return false;
      }
      return true;
    };

    const start = () => {
      stopped = false;
      dirty = false;
      latestOpts = { retryIfStale: false, knownAt: null };
      attachSession();
      const before = readWindow();
      lastRevision = before && typeof before.revision === "number" ? before.revision : null;
      void load({ retryIfStale: false, knownAt: null }).then(() => {
        if (stopped || !sessionSource) return;
        // Closes the fetch/subscribe gap: a compaction that landed between
        // the fetch and the subscribe still triggers a reconciling reload.
        checkSessionEvent();
      });
      if (!sessionSource) scheduleAttachRetry(0);
      return state;
    };

    const scheduleAttachRetry = (index) => {
      if (stopped || sessionSource || index >= attachDelays.length) return;
      attachTimer = setTimeout(() => {
        attachTimer = null;
        if (stopped || sessionSource) return;
        if (attachSession()) {
          // Late binding: catch up once, so a notice pushed meanwhile shows.
          void load({ retryIfStale: false, knownAt: null });
        } else {
          scheduleAttachRetry(index + 1);
        }
      }, attachDelays[index]);
    };

    const stop = () => {
      stopped = true;
      dirty = false;
      latestOpts = null;
      detachSession();
      if (attachTimer !== null) {
        clearTimeout(attachTimer);
        attachTimer = null;
      }
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (sleepResolve !== null) {
        const resolve = sleepResolve;
        sleepResolve = null;
        resolve();
      }
    };

    const reloadStale = () => load({ retryIfStale: true, knownAt: latestAt(state.notices) });

    return {
      getSnapshot: () => state,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      start,
      stop,
      reload: () => load({ retryIfStale: false, knownAt: null }),
      reloadStale,
    };
  }

  const EMPTY_NOTICE_SNAPSHOT = Object.freeze({ notices: Object.freeze([]), loading: false, error: undefined, revision: 0 });
  const EMPTY_NOTICE_SOURCE = Object.freeze({
    getSnapshot: () => EMPTY_NOTICE_SNAPSHOT,
    subscribe: () => () => {},
    start: () => EMPTY_NOTICE_SNAPSHOT,
    stop: () => {},
    reload: async () => EMPTY_NOTICE_SNAPSHOT,
    reloadStale: async () => EMPTY_NOTICE_SNAPSHOT,
  });
  // Per-factory shared notice source pool keyed weakly by connection and
  // strongly by sessionId while at least one turn-tail consumer holds a lease.
  // Prevents N rendered turns in a conversation from firing N simultaneous
  // `spig-compaction.notices` RPCs and N duplicate eventSource subscriptions.
  const sharedNoticePool = new WeakMap();

  function acquireSharedNoticeSource(connection, sessionId, sessionsOf, attachDelays = ATTACH_RETRY_DELAYS_MS) {
    if (!connection || typeof connection !== "object" || typeof sessionId !== "string" || sessionId.length === 0) {
      return EMPTY_NOTICE_SOURCE;
    }
    let bySession = sharedNoticePool.get(connection);
    if (!bySession) {
      bySession = new Map();
      sharedNoticePool.set(connection, bySession);
    }
    let entry = bySession.get(sessionId);
    if (!entry) {
      let latestSessionsOf = sessionsOf;
      const resolveSessions = () => (typeof latestSessionsOf === "function" ? latestSessionsOf() : undefined);
      const inner = createNoticeSource(connection, sessionId, resolveSessions, undefined, attachDelays);
      entry = {
        inner,
        refs: 0,
        setSessionsOf(fn) {
          if (typeof fn === "function") latestSessionsOf = fn;
        },
      };
      bySession.set(sessionId, entry);
    } else {
      entry.setSessionsOf(sessionsOf);
    }
    let held = false;
    return {
      getSnapshot: () => entry.inner.getSnapshot(),
      subscribe: (fn) => entry.inner.subscribe(fn),
      start() {
        if (held) return entry.inner.getSnapshot();
        held = true;
        // Re-register if React StrictMode re-runs the effect on the same
        // memoized lease after a 1->0 cleanup and no newer entry replaced it.
        let map = sharedNoticePool.get(connection);
        if (!map) {
          map = new Map();
          sharedNoticePool.set(connection, map);
        }
        if (!map.has(sessionId)) map.set(sessionId, entry);
        entry.refs += 1;
        if (entry.refs === 1) return entry.inner.start();
        const snap = entry.inner.getSnapshot();
        // Recover from a transient initial RPC failure when another turn mounts
        // instead of leaving the whole session stuck on the errored snapshot.
        if (snap.error && !snap.loading) void entry.inner.reload();
        return entry.inner.getSnapshot();
      },
      stop() {
        if (!held) return;
        held = false;
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs === 0) {
          entry.inner.stop();
          const map = sharedNoticePool.get(connection);
          if (map && map.get(sessionId) === entry) {
            map.delete(sessionId);
            if (map.size === 0) sharedNoticePool.delete(connection);
          }
        }
      },
      reload: () => entry.inner.reload(),
      reloadStale: () => entry.inner.reloadStale(),
    };
  }

  function routeLabel(route, providers) {
    if (!isRoute(route)) return "";
    const provider = (providers ?? []).find((p) => p.id === route.provider);
    const model = provider?.models?.find((m) => m.id === route.model);
    return `${provider?.name ?? route.provider} / ${model?.name ?? route.model}`;
  }

  function cleanChainRoute(route) {
    if (!isRoute(route)) return undefined;
    const out = { provider: route.provider.trim(), model: route.model.trim() };
    if (typeof route.effort === "string" && route.effort.trim().length > 0 && route.effort.trim() !== "default") {
      out.effort = route.effort.trim();
    }
    return out;
  }

  function antigravityHydrogenRoute(providers) {
    if (!Array.isArray(providers)) return undefined;
    for (const provider of providers) {
      if (provider === null || provider === undefined || typeof provider !== "object" || Array.isArray(provider)) continue;
      if (provider.id !== "antigravity") continue;
      const models = Array.isArray(provider.models) ? provider.models : [];
      for (const model of models) {
        const id = typeof model === "string" ? model : (model && typeof model.id === "string" ? model.id : undefined);
        if (typeof id === "string" && id.toLowerCase().includes("hydrogen")) {
          return { provider: "antigravity", model: "gemini-4-hydrogen", effort: "medium" };
        }
      }
    }
    return undefined;
  }

  function effectiveCompactionChain(selection, providers) {
    if (selection === null || selection === undefined || typeof selection !== "object" || Array.isArray(selection)) return null;
    if (selection.useAntigravity !== true) return null;
    const primary = cleanChainRoute(selection.primary);
    if (primary === undefined) return null;
    const steps = [{ kind: "primary", route: primary }];
    const fallback = cleanChainRoute(selection.fallback);
    if (fallback !== undefined) steps.push({ kind: "fallback", route: fallback });
    // Catalog is only a display hint: when inconclusive the Hydrogen step is
    // kept with an availability qualifier instead of being hidden.
    const hydrogen = antigravityHydrogenRoute(providers);
    if (hydrogen !== undefined) {
      steps.push({ kind: "hydrogen", route: hydrogen });
    } else {
      steps.push({ kind: "hydrogen", route: { provider: "antigravity", model: "gemini-4-hydrogen", effort: "medium" }, conditional: true });
    }
    steps.push({ kind: "session" });
    return steps;
  }

  function chainStepLabel(step, providers, t) {
    if (step.kind === "session") return t("chainSession");
    if (step.kind === "hydrogen" && step.conditional === true) {
      return `${routeLabel(step.route, providers)} (${t("chainHydrogenConditional")})`;
    }
    const label = routeLabel(step.route, providers);
    const effort = typeof step.route?.effort === "string" && step.route.effort.length > 0 ? step.route.effort : "default";
    return effort === "default" ? label : `${label} (${effort})`;
  }

  function chainLineForSelection(selection, providers, t) {
    const chain = effectiveCompactionChain(selection, providers);
    if (chain === null) return null;
    const labels = chain.map((step) => chainStepLabel(step, providers, t));
    return `${t("chainLabel")}: ${labels.join(" → ")}. ${t("chainBlocksNote")}`;
  }

  function EditorRow({ t, label, value, onChange, options, disabled, emptyLabel, allowEmpty = true }) {
    const h = require("react").createElement;
    const empty = allowEmpty ? [h("option", { key: "__empty", value: "" }, emptyLabel ?? t("choose"))] : [];
    return h(
      "label",
      { style: { display: "flex", flexDirection: "column", gap: "4px", flex: "1 1 180px" } },
      h("span", { style: { fontSize: "12px", opacity: 0.8 } }, label),
      h(
        "select",
        {
          value,
          disabled,
          onChange: (e) => onChange(e.target.value),
          style: {
            padding: "6px 8px",
            borderRadius: "6px",
            border: "1px solid var(--dsh-border, rgba(148,163,184,0.3))",
            background: "var(--dsh-surface, rgba(15,23,42,0.06))",
            color: "inherit",
            fontSize: "13px",
          },
        },
        [...empty, ...(options ?? []).map((o) => h("option", { key: o.id, value: o.id }, o.name ?? o.id))],
      ),
    );
  }

  function SelectorCard({ ctx, connection, t, sessionId }) {
    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect, useMemo } = React;
    const controller = useMemo(() => createCompactionSelectorController(connection, ctx), [connection, ctx]);
    const [snapshot, setSnapshot] = useState(controller.getSnapshot());

    const [busy, setBusy] = useState(false);
    const [editor, setEditor] = useState(emptyEditor);

    useEffect(() => controller.subscribe(setSnapshot), [controller]);
    useEffect(() => { void controller.refresh(); }, [controller]);
    useEffect(() => {
      if (sessionId) void controller.loadNotices(sessionId);
    }, [controller, sessionId]);

    const view = snapshot.view;
    const current = view.selection;

    const status = snapshot.loading && current === null
      ? t("loading")
      : current === null
        ? t("statusDefault")
        : t("statusChosen")
          .replace("{primary}", routeLabel(current.primary, view.providers))
          .replace("{scope}", t(current.scope === "antigravity" ? "scopeAntigravity" : "scopeAll"));
    const outcomeLine = formatOutcomeLine(view.notices, t);
    const lastNotice = Array.isArray(view.notices) && view.notices.length > 0 ? view.notices[view.notices.length - 1] : undefined;
    const chainLine = chainLineForSelection(current, view.providers, t);
    const patch = (field) => (value) => setEditor((prev) => editorFieldReducer(prev, field, value));

    useEffect(() => {
      setEditor(editorFromSelection(current));
    }, [current]);

    const saveSelection = async (selection) => {
      setBusy(true);
      try {
        await controller.save(selection, sessionId);
      } finally {
        setBusy(false);
      }
    };

    const canConfigure = !busy && !snapshot.loading && snapshot.ready;
    function roleField(role) {
      const provider = editor[role + "Provider"], model = editor[role + "Model"], effort = editor[role + "Effort"];
      const current = provider && model ? { provider, model, ...(effort !== "default" ? { reasoningEffort: effort } : {}) } : null;
      const directoryState = { current, pending: null, groups: view.providers, failures: [], status: snapshot.loading ? "loading" : "ready", error: null };
      const directory = { subscribe: () => () => {}, getSnapshot: () => directoryState };
      const set = (selection) => {
        if (!canConfigure) return false;
        setEditor(prev => ({ ...prev, [role + "Provider"]: selection?.provider ?? "", [role + "Model"]: selection?.model ?? "", [role + "Effort"]: selection?.reasoningEffort ?? "default" }));
        return true;
      };
      return h("fieldset", { key: role, style: { margin: 0, minWidth: 0 } },
        h("legend", null, t(role === "primary" ? "primaryLabel" : "fallbackLabel")),
        SettingsPicker && h(SettingsPicker, { ctx, directory, set, locked: !canConfigure || view.providers.length === 0,
          useThinking: Boolean(Slider), load: () => {}, translate: ctx?.locale.bind("settings.thinkingEffort") }),
        role === "fallback" && current && h("button", { type: "button", disabled: !canConfigure, onClick: () => set(null) }, t("clearFallback")),
      );
    }
    return h(
      "div",
      {
        "data-spig-compaction-selector": "1",
        style: {
          padding: "14px 16px",
          borderRadius: "10px",
          border: "1px solid var(--dsh-border, rgba(148,163,184,0.22))",
          background: "var(--dsh-surface, rgba(15,23,42,0.04))",
          display: "flex",
          flexDirection: "column",
          gap: "10px",
        },
      },
      h(
        "div",
        { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" } },
        h(
          "div",
          null,
          h("strong", { style: { fontSize: "14px" } }, t("title")),
          h("div", { role: "status", style: { fontSize: "12px", opacity: 0.78, marginTop: "2px" } }, status),
        ),
      ),
      !Slider && modelPickerCss && h("style", null, modelPickerCss),
      h("p", { style: { margin: 0, fontSize: "12px", opacity: 0.75, lineHeight: 1.45 } }, t("subtitle")),
      snapshot.error && h("div", { role: "alert", style: { fontSize: "12px", color: "#ef4444" } }, `${t("errorPrefix")}: ${snapshot.error}`),
      outcomeLine && h(
        "div",
        { role: "status", style: { fontSize: "12px", opacity: 0.75 } },
        `${t(lastNotice?.outcome === "health" ? "diagnosticLabel" : "noticeLabel")}: ${outcomeLine}`,
      ),
      h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: "10px", marginTop: "4px" } },
        roleField("primary"), roleField("fallback"),
        h(
          "div",
          { style: { display: "flex", flexWrap: "wrap", gap: "10px" } },
          h(EditorRow, {
            t,
            label: t("scopeLabel"),
            value: editor.scope,
            disabled: !canConfigure,
            options: [{ id: "all", name: t("scopeAll") }, { id: "antigravity", name: t("scopeAntigravity") }],
            allowEmpty: false,
            onChange: patch("scope"),
          }),
        ),
        h(
          "label",
          { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "12px" } },
          h("input", { type: "checkbox", checked: editor.useAntigravity === true, disabled: !canConfigure, onChange: (e) => patch("useAntigravity")(e.target.checked) }),
          h("span", null, t("allowAgyLabel")),
        ),
        h("div", { style: { fontSize: "11px", opacity: 0.7 } }, t("allowAgyHint")),
        chainLine && h(
          "div",
          { role: "note", style: { fontSize: "12px", opacity: 0.75, lineHeight: 1.45 } },
          chainLine,
        ),
        h(
          "div",
          { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
          h(
            "button",
            {
              type: "button",
              disabled: !canConfigure || !editor.primaryProvider || !editor.primaryModel,
              onClick: () => saveSelection({
                primary: {
                  provider: editor.primaryProvider,
                  model: editor.primaryModel,
                  ...(editor.primaryEffort !== "default" ? { effort: editor.primaryEffort } : {}),
                },
                ...(editor.fallbackProvider && editor.fallbackModel ? {
                  fallback: {
                    provider: editor.fallbackProvider,
                    model: editor.fallbackModel,
                    ...(editor.fallbackEffort !== "default" ? { effort: editor.fallbackEffort } : {}),
                  },
                } : {}),
                scope: editor.scope,
                useAntigravity: editor.useAntigravity,
              }),
              style: {
                padding: "6px 12px", borderRadius: "8px", border: "none",
                background: "var(--dsh-accent, #38bdf8)", color: "#0f172a",
                fontWeight: 600, fontSize: "12px",
                cursor: busy || !editor.primaryProvider || !editor.primaryModel ? "not-allowed" : "pointer",
                opacity: busy || !editor.primaryProvider || !editor.primaryModel ? 0.6 : 1,
              },
            },
            busy ? t("saving") : t("save"),
          ),
          h(
            "button",
            {
              type: "button",
              disabled: busy || !snapshot.ready,
              onClick: () => saveSelection(null),
              style: {
                padding: "6px 12px", borderRadius: "8px",
                border: "1px solid var(--dsh-border, rgba(148,163,184,0.3))",
                background: "transparent", color: "inherit", fontSize: "12px",
                cursor: busy || !snapshot.ready ? "not-allowed" : "pointer",
                opacity: busy || !snapshot.ready ? 0.6 : 1,
              },
            },
            t("clear"),
          ),
          h(
            "button",
            {
              type: "button",
              disabled: !canConfigure,
              onClick: () => setEditor(editorFromSelection(current)),
              style: {
                padding: "6px 12px", borderRadius: "8px",
                border: "1px solid var(--dsh-border, rgba(148,163,184,0.3))",
                background: "transparent", color: "inherit", fontSize: "12px", cursor: "pointer",
              },
            },
            t("cancel"),
          ),
        ),
      ),
    );
  }

  function ChatNoticeLine({ notices, t }) {
    const h = require("react").createElement;
    const line = chatLineForSession(notices, t);
    if (line === null) return null;
    // In the chat flow the position (latest turn) already frames it as the
    // last confirmed outcome, so the line renders bare.
    return h(
      "div",
      {
        role: "status",
        "data-spig-compaction-notice": "1",
        style: { fontSize: "12px", opacity: 0.75, lineHeight: 1.45, width: "100%", marginTop: "2px" },
      },
      line,
    );
  }

  /**
   * Chat turn-tail occupant: one discreet line per session after each
   * compaction. Event-driven via the session's verified event source
   * (`binding.eventSource`): durable accepted `compaction/end` appends reload
   * the board, reconnect replaces reconcile it. A bounded stale-retry covers
   * the query-before-board.push race. No polling, no catalog fetch: route
   * names come from `notice.model`. Session switches remount per sessionId,
   * so the previous session's line never flashes. RPC failures render
   * nothing — never raw text.
   */
  function CompactionChatNotice({ connection, sessionId, sessionsOf, t, turnNumber, turn }) {
    const React = require("react");
    const h = React.createElement;
    const anchor = isTurnNumber(turnNumber) ? turnNumber : turnNumberOf({ turn });
    const source = React.useMemo(
      () => acquireSharedNoticeSource(connection, sessionId, sessionsOf, ATTACH_RETRY_DELAYS_MS),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [connection, sessionId, sessionsOf],
    );
    const snapshot = React.useSyncExternalStore(source.subscribe, source.getSnapshot);

    React.useEffect(() => {
      source.start();
      return () => source.stop();
    }, [source]);

    if (snapshot.error) return null;
    // Only the turn the compaction ran in shows the line.
    return h(ChatNoticeLine, { notices: noticesForTurn(snapshot.notices, anchor), t });
  }

  function mountLocales(ctx) {
    ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit: compaction selector locale");
  }

  const mountedContexts = new WeakSet();

  function mountInToolkit(ctx, connection, host) {
    if (mountedContexts.has(ctx)) return;
    mountedContexts.add(ctx);
    mountLocales(ctx);
    const t = ctx.locale.bind(NS);
    // Verified client runtime face (same pattern as the subscriptions dock):
    // the sessions service exposes per-session bindings lazily.
    // The turn tail injects per-turn context; the session id is read
    // defensively (plain id, { sessionId }, or { session: { id } }).
    // Without a session id the line degrades to nothing, as before.
    const sessionIdFromTurn = (...args) => {
      for (const arg of args) {
        if (typeof arg === "string" && arg) return arg;
        if (arg && typeof arg === "object") {
          for (const key of ["sessionId", "session", "id"]) {
            const value = arg[key];
            if (typeof value === "string" && value) return value;
            if (value && typeof value === "object" && typeof value.id === "string" && value.id) return value.id;
          }
        }
      }
      return undefined;
    };
    const sessionsOf = () => {
      try {
        return ctx.get("sessions");
      } catch {
        return undefined;
      }
    };
    const CompactionSelectorPage = function CompactionSelectorPage({ connection: conn, t: tt }) {
      const React = require("react");
      const h = React.createElement;
      return h(SelectorCard, { ctx, connection: conn, t: tt, sessionId: undefined });
    };
    if (host?.registerSettingsTab) {
      ctx.effect(() => host.registerSettingsTab({
        id: "compaction", order: 20, label: "Compaction",
        inject: () => ({ connection, t }), component: CompactionSelectorPage,
      }), "spig-dsh-toolkit: compaction settings tab");
    } else {
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "spig-compaction-selector",
        order: 86,
        label: () => t("nav"),
        inject: () => ({ connection, t }),
      }, CompactionSelectorPage));
    }
    ctx.slots.inject("conversation.chat.turnTail", () => ctx.slots.register({
      name: "conversation.chat.turnTail",
      id: "compaction-notice",
      order: 11,
      locale: NS,
      inject: (...turnArgs) => ({ connection, sessionId: sessionIdFromTurn(...turnArgs), turnNumber: turnNumberOf(...turnArgs), sessionsOf, t }),
    }, CompactionChatNotice));
  }

  return {
    name: "spig-dsh-toolkit:client:compaction-selector",
    inject: ["slots", "connection", "locale"],
    NS,
    RPC_PREFIX,
    ENDPOINTS,
    LOCALES,
    RETRY_DELAYS_MS,
    VALID_OUTCOMES,
    parseSelectionView,
    buildSetPayload,
    formatNotice,
    formatOutcomeLine,
    cleanHealth,
    formatHealthLine,
    chatLineForSession,
    latestValidNotice,
    latestAt,
    turnNumberOf,
    noticesForTurn,
    routeNameOf,
    routeEffortOf,
    recoveryDetailOf,
    cleanRecoveryRoutes,
    recoveryTotals,
    formatRecoveryRoutes,
    formatRecoveryLine,
    antigravityHydrogenRoute,
    effectiveCompactionChain,
    chainLineForSelection,
    compactionEndSeq,
    shouldCloseAfterSave,
    emptyEditor,
    editorFromSelection,
    editorFieldReducer,
    createCompactionSelectorController,
    createNoticeSource,
    acquireSharedNoticeSource,
    Section: SelectorCard,
    ChatNoticeLine,
    CompactionChatNotice,
    mountLocales,
    mountInToolkit,
    apply(ctx, host) {
      mountInToolkit(ctx, ctx.get("connection"), host);
    },
  };
}
