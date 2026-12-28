/**
 * Spig DSH Toolkit — SPIG Ops client.
 * Bundled into `lib/client.js` by `scripts/build.mjs`.
 */
function createOperationsClient(require) {
  const React = require("react");
  const h = React.createElement;
  const NS = "settings.spigOperations";
  const LOCALES = {
    en: {
      intro: "Optional efficiency. Turning SPIG Ops off never affects access to your models.",
      fastTitle: "Fast Mode (Beta) · Antigravity", fastOn: "On", fastOff: "Off",
      fastAbout: "Groups searches and reads, and shortens large results before sending them. Same model and permissions, and your history keeps the full results. Applies from your next message.",
      fastNeeds: "It needs “Run DSH tools (shell, files) through the harness”, in Subscriptions → Antigravity.",
      fastPending: "What it can do here shows after the next Antigravity message.",
      fastFull: "Last message: all four shortcuts were available.",
      fastPartial: "Last message: only some shortcuts were available with the tools in use.",
      fastResults: "Last message: no shortcut was available, because the tools in use differ from the DSH ones. Only long test and build logs or plain reads can be shortened.",
      fastNone: "Last message: the tools in use do not support Fast Mode, so nothing changed.",
      fastInvalid: "The setting is damaged, so Fast Mode is off. Choose again to fix it.",
      fastNewer: "The setting was written by a newer version. This one will not change it.",
      title: "Local usage metrics (30 days)",
      about: "Daily totals (UTC) of successful calls, stored on this computer without prompts, model names or ids. Tasks differ, so this is neither a bill nor a savings estimate.",
      shared: "Pause and clear apply to all providers and to every DSH window of this user.",
      provider: "Provider", period: "Period (UTC)", transport: "Transport", today: "Today", all: "All",
      refresh: "Refresh", pause: "Pause", resume: "Resume", clear: "Clear", cancel: "Cancel", confirm: "Clear all providers",
      paused: "Collection is paused. Nothing is being recorded.", empty: "No metrics for this filter.",
      error: "SPIG Ops could not be reached. Reload and try again.",
      storageError: "The last metrics could not be saved. They will be retried with the next call.",
      invalid: "The metrics file is damaged. It was kept as is; Clear starts a new one.",
      newer: "The metrics file was written by a newer version. This one will not change it.",
      legacy: "A copy from before SPIG Ops still exists. An older Toolkit version would show it again.",
      forget: "Delete the old copy", forgetConfirm: "Delete for good",
      metric: "Metric", total: "Total", off: "Fast Mode OFF", on: "Fast Mode ON",
      requests: "Successful prompts", measured: "With tokens", inputTokens: "New tokens", avgInput: "New tokens per prompt",
      cacheRead: "Cache read tokens", cacheWrite: "Cache write tokens", outputTokens: "Output tokens", avgDuration: "Average duration",
      promptBytes: "Bytes sent", avgBytes: "Bytes per prompt", newSavedBytes: "Bytes shortened, each result once", savedBytes: "Bytes shortened, summed per send",
      optimizations: "Results shortened", rereads: "Rereads replaced", delegated: "From subagents",
      lostPause: "Cache lost: over 5 min idle", lostModel: "Cache lost: model changed", lostEffort: "Cache lost: effort changed", lostOther: "Cache lost: other",
      lostNote: "Cache lost = tokens of the earlier conversation processed again (times it happened). They are already part of the new or cache write tokens. The first call after restarting DSH is not compared.",
      savedNote: "The CLI resends the history, so the sum per send counts the same result again. A dash means it was not measured.",
    },
    "pt-BR": {
      intro: "Eficiência opcional. Desligar o SPIG Ops nunca afeta o acesso aos seus modelos.",
      fastTitle: "Fast Mode (Beta) · Antigravity", fastOn: "Ligado", fastOff: "Desligado",
      fastAbout: "Agrupa buscas e leituras e encurta resultados grandes antes de enviar. Mesmo modelo e permissões, e o seu histórico mantém os resultados completos. Vale a partir da próxima mensagem.",
      fastNeeds: "Precisa de “Run DSH tools (shell, files) through the harness”, em Subscriptions → Antigravity.",
      fastPending: "O que ele consegue fazer aqui aparece após a próxima mensagem do Antigravity.",
      fastFull: "Última mensagem: os quatro atalhos estavam disponíveis.",
      fastPartial: "Última mensagem: só parte dos atalhos estava disponível com as ferramentas em uso.",
      fastResults: "Última mensagem: nenhum atalho disponível, porque as ferramentas em uso são diferentes das do DSH. Só logs longos de teste e build ou leituras simples podem ser encurtados.",
      fastNone: "Última mensagem: as ferramentas em uso não permitem o Fast Mode, então nada mudou.",
      fastInvalid: "A preferência está danificada, então o Fast Mode está desligado. Escolha de novo para corrigir.",
      fastNewer: "A preferência é de uma versão mais nova. Esta não vai alterá-la.",
      title: "Métricas locais de uso (30 dias)",
      about: "Totais diários (UTC) das chamadas concluídas, guardados neste computador sem prompts, nomes de modelo ou identificadores. As tarefas variam: isto não é fatura nem estimativa de economia.",
      shared: "Pausar e limpar valem para todos os provedores e para todas as janelas do DSH deste usuário.",
      provider: "Provedor", period: "Período (UTC)", transport: "Transporte", today: "Hoje", all: "Todos",
      refresh: "Atualizar", pause: "Pausar", resume: "Retomar", clear: "Limpar", cancel: "Cancelar", confirm: "Limpar todos os provedores",
      paused: "A coleta está pausada. Nada está sendo registrado.", empty: "Sem métricas para este filtro.",
      error: "Não foi possível falar com o SPIG Ops. Recarregue e tente de novo.",
      storageError: "As últimas métricas não puderam ser salvas. Haverá nova tentativa na próxima chamada.",
      invalid: "O arquivo de métricas está danificado. Ele foi mantido; Limpar cria um novo.",
      newer: "O arquivo de métricas é de uma versão mais nova. Esta não vai alterá-lo.",
      legacy: "Ainda existe uma cópia anterior ao SPIG Ops. Uma versão antiga do Toolkit voltaria a mostrá-la.",
      forget: "Apagar a cópia antiga", forgetConfirm: "Apagar de vez",
      metric: "Métrica", total: "Total", off: "Fast Mode desligado", on: "Fast Mode ligado",
      requests: "Prompts concluídos", measured: "Com tokens", inputTokens: "Tokens novos", avgInput: "Tokens novos por prompt",
      cacheRead: "Tokens lidos do cache", cacheWrite: "Tokens gravados no cache", outputTokens: "Tokens de saída", avgDuration: "Duração média",
      promptBytes: "Bytes enviados", avgBytes: "Bytes por prompt", newSavedBytes: "Bytes encurtados, cada resultado uma vez", savedBytes: "Bytes encurtados, somados por envio",
      optimizations: "Resultados encurtados", rereads: "Releituras substituídas", delegated: "De subagentes",
      lostPause: "Cache perdido: mais de 5 min parado", lostModel: "Cache perdido: troca de modelo", lostEffort: "Cache perdido: troca de esforço", lostOther: "Cache perdido: outra causa",
      lostNote: "Cache perdido = tokens da conversa anterior processados de novo (quantas vezes). Já fazem parte dos tokens novos ou gravados no cache. A primeira chamada após reiniciar o DSH não é comparada.",
      savedNote: "A CLI reenvia o histórico, então a soma por envio conta o mesmo resultado de novo. Traço significa que não foi medido.",
    },
  };
  const PROVIDERS = [["antigravity", "Antigravity"], ["codex", "Codex"], ["claude", "Claude"], ["muse", "Muse"]];
  const muted = { margin: 0, fontSize: "12px", lineHeight: "18px", color: "var(--dsw-alias-label-secondary)" };
  const alert = { ...muted, color: "var(--dsw-alias-state-error-primary, #e5484d)" };

  /** One label and one text per column. A count the provider never reported shows a dash. */
  function metricRows(provider, days, t) {
    const sum = (rows) => { const all = {}; for (const d of rows) for (const [k, v] of Object.entries(d)) if (typeof v === "number") all[k] = (all[k] ?? 0) + v; return (k) => all[k] ?? 0; };
    const agy = provider === "antigravity";
    const groups = agy ? [sum(days.filter((d) => !d.fast)), sum(days.filter((d) => d.fast))] : [sum(days)];
    const n = (v) => Math.round(v).toLocaleString();
    const per = (total, by, unit = "") => (g) => g(by) > 0 ? n(g(total) / g(by)) + unit : "—";
    const known = (k, by) => (g) => g(by) > 0 || g(k) > 0 ? n(g(k)) : "—";
    const lost = (k) => (g) => g(k) > 0 ? `${n(g(`${k}Tokens`))} (${n(g(k))}×)` : "0";
    return [
      ["requests", (g) => n(g("requests"))], ["measured", (g) => n(g("measured"))],
      ["inputTokens", known("inputTokens", "measured")], ["avgInput", per("inputTokens", "measured")],
      ["cacheRead", known("cacheReadTokens", "cacheReadMeasured")],
      ...(provider === "claude" ? [["cacheWrite", known("cacheWriteTokens", "cacheWriteMeasured")]] : []),
      ["outputTokens", known("outputTokens", "measured")], ["avgDuration", per("durationMs", "requests", " ms")],
      ...(agy ? [["promptBytes", (g) => n(g("promptBytes"))], ["avgBytes", per("promptBytes", "requests")], ["newSavedBytes", known("newSavedBytes", "newSavedMeasured")], ["savedBytes", (g) => n(g("savedBytes"))],
        ["optimizations", (g) => n(g("optimizations"))], ["rereads", (g) => n(g("rereads"))]] : []),
      ["delegated", (g) => n(g("delegated"))],
      ...(agy ? [] : [["lostPause", lost("cacheLostPause")], ["lostModel", lost("cacheLostModel")], ["lostEffort", lost("cacheLostEffort")], ["lostOther", lost("cacheLostOther")]]),
    ].map(([key, text]) => [t(key), ...groups.map(text)]);
  }

  const card = { display: "flex", flexDirection: "column", gap: "10px", padding: "14px 16px", border: ".5px solid var(--dsw-alias-border-l2)", borderRadius: "10px", minWidth: 0 };
  const EFFECTS = { full: "fastFull", partial: "fastPartial", results: "fastResults", none: "fastNone" };

  function OperationsSettingsPage({ connection, t }) {
    const [state, setState] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const [failed, setFailed] = React.useState(false);
    const [asking, setAsking] = React.useState(null);
    const [provider, setProvider] = React.useState("antigravity");
    const [period, setPeriod] = React.useState("30");
    const [transport, setTransport] = React.useState("all");
    const call = async (endpoint, payload) => {
      setBusy(true);
      setAsking(null);
      try {
        const result = await connection.rpc.call("/api", `spig-operations.${endpoint}`, payload);
        if (!result?.ok) throw new Error(endpoint);
        setState(result.value);
        setFailed(false);
      } catch {
        setFailed(true);
      }
      setBusy(false);
    };
    React.useEffect(() => { call("status", {}); }, [connection]);

    const buttonStyle = (pressed, danger) => ({
      font: "inherit", padding: "5px 10px", borderRadius: "8px", cursor: busy ? "default" : "pointer",
      border: `1px solid ${danger ? "currentColor" : pressed ? "var(--dsw-alias-label-secondary)" : "var(--dsw-alias-border-l2)"}`,
      color: danger ? "var(--dsw-alias-state-error-primary, #e5484d)" : "inherit",
      background: pressed ? "var(--dsw-alias-bg-layer-3)" : "transparent", fontWeight: pressed ? 600 : 400,
    });
    const button = (label, onClick, { pressed, danger, disabled } = {}) => h("button", {
      key: label, type: "button", disabled: busy || disabled === true, onClick, ...(pressed === undefined ? {} : { "aria-pressed": pressed }),
      style: buttonStyle(pressed, danger),
    }, label);
    const choices = (name, values, current, change) => h("div", { role: "group", "aria-label": t(name), style: { display: "flex", flexWrap: "wrap", gap: "4px" } },
      ...values.map(([value, label]) => button(label, () => change(value), { pressed: current === value })));
    /** A destructive action asks once more, in place. */
    const confirmed = (id, confirm, action) => asking === id
      ? h(React.Fragment, { key: id }, button(t(confirm), action, { danger: true }), button(t("cancel"), () => setAsking(null)))
      : button(t(id), () => setAsking(id), { disabled: id === "clear" && state.problem === "newer" });
    const act = (action) => call("metrics", { action });

    const agy = provider === "antigravity";
    const since = new Date(Date.now() - (Number(period) - 1) * 86400000).toISOString().slice(0, 10);
    const days = (state?.days ?? []).filter((d) => d.provider === provider && d.date >= since && (!agy || transport === "all" || d.transport === transport));
    const cell = (tag, key, text, right) => h(tag, { key, scope: tag === "th" ? "row" : undefined, style: { padding: "3px 4px", fontWeight: 400, textAlign: right ? "right" : "left" } }, text);

    return h("div", { "data-spig-operations-settings": "", style: { display: "flex", flexDirection: "column", gap: "12px", maxWidth: "760px", minWidth: 0, fontSize: "13px" } },
      h("p", { style: muted }, t("intro")),
      failed && h("p", { role: "alert", style: alert }, t("error")),
      state && h("section", { style: card },
        h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px" } },
          h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("fastTitle")),
          h("button", {
            type: "button", role: "switch", "aria-checked": state.fast.enabled, "aria-label": t("fastTitle"),
            disabled: busy || state.fast.problem === "newer", onClick: () => call("fast", { enabled: !state.fast.enabled }), style: buttonStyle(state.fast.enabled),
          }, t(state.fast.enabled ? "fastOn" : "fastOff"))),
        h("p", { style: muted }, t("fastAbout")),
        h("p", { style: muted }, t("fastNeeds")),
        state.fast.problem && h("p", { role: "alert", style: alert }, t(state.fast.problem === "newer" ? "fastNewer" : "fastInvalid")),
        state.fast.enabled && h("p", { role: "status", style: { ...muted, color: "inherit" } }, t(EFFECTS[state.fast.effect] ?? "fastPending"))),
      state && h("section", { style: card },
        h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("title")),
        h("p", { style: muted }, t("about")),
        state.problem && h("p", { role: "alert", style: alert }, t(state.problem)),
        state.storageError && h("p", { role: "alert", style: alert }, t("storageError")),
        state.paused && !state.problem && h("p", { role: "status", style: { margin: 0, fontWeight: 600 } }, t("paused")),
        choices("provider", PROVIDERS, provider, setProvider),
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: "12px" } },
          choices("period", [["1", t("today")], ["7", "7d"], ["30", "30d"]], period, setPeriod),
          agy && choices("transport", [["all", t("all")], ["acp", "ACP"], ["cli", "CLI"]], transport, setTransport)),
        days.length === 0 ? h("p", { style: muted }, t("empty")) : h("div", { style: { overflowX: "auto" } },
          h("table", { "aria-label": t("title"), style: { width: "100%", borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" } },
            h("thead", null, h("tr", null, ...[t("metric"), ...(agy ? [t("off"), t("on")] : [t("total")])].map((text, i) =>
              h("th", { key: text, scope: "col", style: { padding: "3px 4px", textAlign: i ? "right" : "left" } }, text)))),
            h("tbody", null, ...metricRows(provider, days, t).map(([label, ...values]) => h("tr", { key: label },
              cell("th", "label", label), ...values.map((text, i) => cell("td", i, text, true))))))),
        days.length > 0 && h("p", { style: muted }, t(agy ? "savedNote" : "lostNote")),
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
          button(t("refresh"), () => call("status", {})),
          button(t(state.paused ? "resume" : "pause"), () => act(state.paused ? "resume" : "pause"), { disabled: Boolean(state.problem) }),
          confirmed("clear", "confirm", () => act("clear"))),
        h("p", { style: muted }, t("shared")),
        state.legacyCopy && h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" } },
          h("p", { style: { ...muted, flex: "1 1 280px" } }, t("legacy")),
          confirmed("forget", "forgetConfirm", () => act("forget-legacy")))));
  }

  return {
    name: "spig-dsh-toolkit:client:operations",
    inject: ["slots", "connection", "locale"],
    apply(ctx, host) {
      ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit:operations locales");
      const t = ctx.locale.bind(NS);
      const connection = ctx.get("connection");
      if (host?.registerSettingsTab) ctx.effect(() => host.registerSettingsTab({
        id: "operations", order: 55, label: "SPIG Ops", component: OperationsSettingsPage, inject: () => ({ connection, t }),
      }), "spig-dsh-toolkit:operations settings tab");
    },
  };
}
