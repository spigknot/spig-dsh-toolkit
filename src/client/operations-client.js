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
      androidHint: "Android host detected: Windows and desktop-only controls are hidden automatically; native efficiency tools, output enrichment, and local metrics stay active.",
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
      toolsTitle: "Native Efficiency Tools · All Providers",
      toolsAbout: "Exposes native quick_outline, read_slices, and batch_search tools (plus run_checks in Full) and compact efficiency rules to every provider. Off by default.",
      toolsOff: "Off", toolsReadonly: "Read-only", toolsFull: "Full",
      toolsNoShell: "Host shell unavailable: Read-only tools (quick_outline, read_slices, batch_search) work natively; run_checks (Full) requires a host shell.",
      toolsNoGit: "Git is not installed on this host: batch_search runs all file and symbol queries natively without git commands.",
      toolsSnapshot: "Session-start workspace snapshot",
      toolsSnapshotAbout: "Opt-in compact repo map (top tree + recent git) injected once per session.",
      toolsSnapshotUnavailable: "No project workspace detected for this host directory; the static snapshot stays inactive until DSH runs inside a project workspace.",
      toolsInvalid: "The tools setting is damaged, so native tools are off. Choose again to fix it.",
      toolsNewer: "The tools setting was written by a newer version. This one will not change it.",
      answersTitle: "Check the main agent's answers (Beta)",
      answersAbout: "Before an answer ends, a decision model compares what it says about tests, builds or lint with the commands of the whole session. If nothing supports it, the agent gets a notice and one more step to show the evidence or correct itself, at most once per answer. That step uses tokens of your model.",
      answersPrivacy: "Sends to the decision provider: those sentences with their section titles, the commands of the session, their results in one line, the names of changed files and what subagents said about tests. No file contents. What looks like a credential is removed first.",
      answersChecked: "Answers checked since DSH started:",
      reportsTitle: "Check subagent reports (Beta)",
      reportsAbout: "When a subagent says tests, builds or lint passed, a decision model compares that with the commands it ran. If nothing supports it, the main agent gets a notice.",
      reportsPrivacy: "Sends to the decision provider: those sentences with their section titles, the subagent's commands, their results in one line and the names of changed files. No file contents. What looks like a credential is removed first.",
      tabs: "SPIG Ops sections", tabPerformance: "Performance", tabDecisions: "Decision Features", tabMetrics: "Metrics",
      decisionsAbout: "Optional checks answered by a decision model. Each one has its own switch, is off by default and only warns: it never blocks or changes anything.",
      decisionsRestart: "Restart DSH to finish the update and see these features.",
      decisionsUses: "First provider:", decisionsNone: "Nothing is checked now: Subscriptions is off or has no decision provider ready. Everything else works as usual.",
      decisionsSetup: "The provider and fallback order come from Subscriptions → Decisions.",
      reportsChecked: "Reports checked since DSH started:", checkFlagged: "with a notice:", checkUnanswered: "without a reply from the provider, so not checked:",
      checkInvalid: "The setting is damaged, so the check is off. Choose again to fix it.",
      checkNewer: "The setting is unavailable or from a newer version. It cannot be changed here.",
      screensTitle: "Check screens by image (Beta)",
      screensAbout: "Gives agents the check_screen tool: they point to a screenshot and ask yes or no questions, such as whether a text is cut off. Only the short answers enter the conversation, not the image. While this is off, the tool does not exist.",
      screensPrivacy: "Sends to the decision provider: the whole screenshot, the questions and a sentence of context. Nothing can be removed from an image first, so avoid screens with personal data or passwords. Only Google AI Studio and Liquid AI read images; TypeSafe Jev is skipped.",
      screensChecked: "Screens checked since DSH started:",
      psTitle: "PowerShell 7 · Windows", psGuard: "Require PowerShell 7 or later", psOn: "On", psOff: "Off",
      psAbout: "Block pwsh commands if DSH uses an older version or cannot verify it. Switching this off does not uninstall PowerShell.",
      psUsing: "DSH uses PowerShell", psUnknown: "Could not verify which PowerShell DSH uses.",
      psProtected: "Protection active.", psBlocked: "Protection active: pwsh commands are blocked.",
      psUnavailable: "The DSH guard is unavailable. SPIG Ops cannot block commands.",
      psExternal: "The separate dsh-win-pwsh7 plugin is active. Its protection stays on even if you switch this one off.",
      psCheck: "Check again", psChecking: "Checking PowerShell…", psError: "Could not retrieve the current status. Check again.",
      psSaveError: "Could not confirm whether the change was saved. Check again before changing it.",
      psLast: "Last known status:", psDiagnosis: "Check again. If PowerShell is already installed, restart DSH and check the executor path.",
      psStore: "Open Microsoft Store", psWeb: "Store website",
      psInstall: "On the Windows PC running DSH, select Install in the Store. Restart DSH and check again. If it still uses an older version, check pwshPath.",
      psInvalid: "Unreadable preference. Protection defaults to on until you choose again.",
      psReadOnly: "This preference is unavailable or from a newer version. It cannot be changed here.",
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
      androidHint: "Host Android detectado: controles exclusivos de Windows e desktop ficam ocultos automaticamente; ferramentas nativas, enriquecimento de saída e métricas locais continuam ativos.",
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
      toolsTitle: "Ferramentas Nativas de Eficiência · Todos os Provedores",
      toolsAbout: "Expõe quick_outline, read_slices e batch_search nativamente (além de run_checks em Completo) e regras compactas de eficiência para todos os provedores. Desligado por padrão.",
      toolsOff: "Desligado", toolsReadonly: "Somente leitura", toolsFull: "Completo",
      toolsNoShell: "Shell do host indisponível: as ferramentas somente leitura (quick_outline, read_slices, batch_search) funcionam nativamente; run_checks (Completo) exige um shell no host.",
      toolsNoGit: "Git não encontrado neste host: o batch_search executa todas as buscas de arquivos e símbolos nativamente, sem comandos git.",
      toolsSnapshot: "Snapshot inicial do workspace",
      toolsSnapshotAbout: "Mapa compacto opcional do repositório (árvore + git recente) injetado uma vez por sessão.",
      toolsSnapshotUnavailable: "Nenhum workspace de projeto detectado para o diretório atual do host; o snapshot estático fica inativo até o DSH rodar em uma pasta de projeto.",
      toolsInvalid: "A preferência de ferramentas está danificada e foi desligada. Escolha de novo para corrigir.",
      toolsNewer: "A preferência de ferramentas é de uma versão mais nova. Esta não vai alterá-la.",
      answersTitle: "Conferir respostas do agente principal (Beta)",
      answersAbout: "Antes de uma resposta terminar, um modelo de decisão compara o que ela diz sobre testes, build ou lint com os comandos da sessão inteira. Se nada sustentar a afirmação, o agente recebe um aviso e um passo a mais para mostrar a prova ou se corrigir, no máximo uma vez por resposta. Esse passo gasta tokens do seu modelo.",
      answersPrivacy: "Envia ao provedor de decisão: essas frases com o título da seção, os comandos da sessão, o resultado de cada um em uma linha, os nomes dos arquivos alterados e o que subagentes disseram sobre testes. Nenhum conteúdo de arquivo. O que parece credencial é removido antes.",
      answersChecked: "Respostas conferidas desde que o DSH abriu:",
      reportsTitle: "Conferir relatos de subagentes (Beta)",
      reportsAbout: "Quando um subagente diz que testes, build ou lint passaram, um modelo de decisão compara isso com os comandos que ele executou. Se nada sustentar a afirmação, o agente principal recebe um aviso.",
      reportsPrivacy: "Envia ao provedor de decisão: essas frases com o título da seção, os comandos do subagente, o resultado de cada um em uma linha e os nomes dos arquivos alterados. Nenhum conteúdo de arquivo. O que parece credencial é removido antes.",
      tabs: "Seções do SPIG Ops", tabPerformance: "Performance", tabDecisions: "Decision Features", tabMetrics: "Metrics",
      decisionsAbout: "Conferências opcionais respondidas por um modelo de decisão. Cada uma tem seu próprio botão, vem desligada e só avisa: nunca bloqueia nem altera nada.",
      decisionsRestart: "Reinicie o DSH para concluir a atualização e ver estes recursos.",
      decisionsUses: "Primeiro provedor:", decisionsNone: "Nada é conferido agora: Subscriptions está desligado ou sem provedor de decisão pronto. Todo o resto funciona normalmente.",
      decisionsSetup: "O provedor e a ordem de fallback vêm de Subscriptions → Decisions.",
      reportsChecked: "Relatos conferidos desde que o DSH abriu:", checkFlagged: "com aviso:", checkUnanswered: "sem retorno do provedor, portanto não conferidos:",
      checkInvalid: "A preferência está danificada, então a conferência está desligada. Escolha de novo para corrigir.",
      checkNewer: "Preferência indisponível ou de uma versão mais nova. Não é possível alterá-la aqui.",
      screensTitle: "Conferir telas por imagem (Beta)",
      screensAbout: "Dá aos agentes a ferramenta check_screen: eles indicam um print e fazem perguntas de sim ou não, como se algum texto está cortado. Só as respostas curtas entram na conversa, não a imagem. Com isto desligado, a ferramenta não existe.",
      screensPrivacy: "Envia ao provedor de decisão: o print inteiro, as perguntas e uma frase de contexto. Não dá para remover nada de uma imagem antes, então evite telas com dados pessoais ou senhas. Só o Google AI Studio e a Liquid AI leem imagens; o TypeSafe Jev é pulado.",
      screensChecked: "Telas conferidas desde que o DSH abriu:",
      psTitle: "PowerShell 7 · Windows", psGuard: "Exigir PowerShell 7 ou superior", psOn: "Ligado", psOff: "Desligado",
      psAbout: "Bloqueia comandos pwsh se o DSH usar uma versão anterior ou não conseguir verificá-la. Desligar não desinstala o PowerShell.",
      psUsing: "O DSH usa o PowerShell", psUnknown: "Não foi possível verificar qual PowerShell o DSH usa.",
      psProtected: "Proteção ativa.", psBlocked: "Proteção ativa: comandos pwsh bloqueados.",
      psUnavailable: "A proteção do DSH está indisponível. O SPIG Ops não consegue bloquear comandos.",
      psExternal: "O plugin separado dsh-win-pwsh7 está ativo. A proteção dele continua mesmo se você desligar esta opção.",
      psCheck: "Verificar novamente", psChecking: "Verificando o PowerShell…", psError: "Não foi possível consultar o estado atual. Verifique novamente.",
      psSaveError: "Não foi possível confirmar se a mudança foi salva. Verifique novamente antes de alterar a proteção.",
      psLast: "Último estado conhecido:", psDiagnosis: "Tente verificar novamente. Se o PowerShell já estiver instalado, reinicie o DSH e confira o caminho do executor.",
      psStore: "Abrir Microsoft Store", psWeb: "Site da loja",
      psInstall: "No PC com Windows que executa o DSH, escolha Instalar na loja. Reinicie o DSH e verifique novamente. Se a versão continuar antiga, confira o caminho pwshPath.",
      psInvalid: "Preferência inválida. A proteção fica ligada até você escolher de novo.",
      psReadOnly: "Preferência indisponível ou de uma versão mais nova. Não é possível alterá-la aqui.",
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
  const PROVIDERS = [
    ["antigravity", "Antigravity"], ["codex", "Codex"], ["claude", "Claude"],
    ["grok", "Grok"], ["copilot", "Copilot"], ["muse", "Muse"],
    ["aistudio", "AI Studio"], ["opencode", "OpenCode"], ["commandcode", "CommandCode"],
    ["opengateway", "OpenGateway"], ["liquid", "Liquid"],
  ];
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
  /** Fields of the status and endpoints at the same time. */
  const DECISION_CHECKS = ["answers", "reports", "screens"];
  /** A long title wraps beside its switch, so the switches stay in one column. */
  const switchRow = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" };
  const DECISION_NAMES = { typesafe: "TypeSafe Jev", aistudio: "Google AI Studio", liquid: "Liquid AI" };
  const EFFECTS = { full: "fastFull", partial: "fastPartial", results: "fastResults", none: "fastNone" };

  const TABS = [["performance", "tabPerformance"], ["decisions", "tabDecisions"], ["metrics", "tabMetrics"]];
  /** Kept while DSH is open, so leaving the page and coming back shows the same tab. */
  let lastTab = "performance";

  function OperationsSettingsPage({ connection, t }) {
    const [state, setState] = React.useState(null);
    const [tab, setTab] = React.useState(lastTab);
    const selectTab = (id) => { lastTab = id; setAsking(null); setTab(id); };
    const [ps, setPS] = React.useState(null);
    const [checking, setChecking] = React.useState(false);
    const [psError, setPSError] = React.useState(null);
    const checkPowerShell = async (payload = {}) => {
      setChecking(true);
      try {
        const result = await connection.rpc.call("/api", "spig-operations.powershell", payload);
        if (!result?.ok || !result.value) throw new Error("powershell");
        setPS(result.value);
        setPSError(null);
      } catch { setPSError("enabled" in payload ? "psSaveError" : "psError"); }
      finally { setChecking(false); }
    };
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
        const firstLoad = !state;
        setState(result.value);
        setFailed(false);
        if (firstLoad) {
          const nextCaps = result.value?.capabilities;
          if (nextCaps && nextCaps.antigravity === false) {
            const firstDataProvider = (result.value.days ?? []).find((d) => d.provider && d.provider !== "antigravity")?.provider;
            setProvider(firstDataProvider ?? "claude");
          }
          if (result.value.windows) void checkPowerShell();
        }
      } catch {
        setFailed(true);
      }
      setBusy(false);
    };
    React.useEffect(() => { call("status", {}); }, [connection]);

    const buttonStyle = (pressed, danger, disabled) => ({
      font: "inherit", padding: "5px 10px", borderRadius: "8px", cursor: busy || disabled ? "default" : "pointer",
      border: `1px solid ${danger ? "currentColor" : pressed ? "var(--dsw-alias-label-secondary)" : "var(--dsw-alias-border-l2)"}`,
      color: danger ? "var(--dsw-alias-state-error-primary, #e5484d)" : "inherit",
      background: pressed ? "var(--dsw-alias-bg-layer-3)" : "transparent", fontWeight: pressed ? 600 : 400,
      ...(disabled ? { opacity: 0.6 } : {}),
    });
    const button = (label, onClick, { pressed, danger, disabled } = {}) => h("button", {
      key: label, type: "button", disabled: busy || disabled === true, onClick, ...(pressed === undefined ? {} : { "aria-pressed": pressed }),
      style: buttonStyle(pressed, danger, disabled === true),
    }, label);
    const choices = (name, values, current, change) => h("div", { role: "group", "aria-label": t(name), style: { display: "flex", flexWrap: "wrap", gap: "4px" } },
      ...values.map(([value, label, disabled]) => button(label, () => change(value), { pressed: current === value, disabled })));
    /** A destructive action asks once more, in place. */
    const confirmed = (id, confirm, action) => asking === id
      ? h(React.Fragment, { key: id }, button(t(confirm), action, { danger: true }), button(t("cancel"), () => setAsking(null)))
      : button(t(id), () => setAsking(id), { disabled: id === "clear" && state.problem === "newer" });
    const act = (action) => call("metrics", { action });

    const rawCaps = state?.capabilities;
    const caps = {
      windows: Boolean(rawCaps?.windows ?? state?.windows),
      android: Boolean(rawCaps?.android),
      antigravity: rawCaps?.antigravity ?? true,
      shell: rawCaps?.shell ?? true,
      git: rawCaps?.git ?? true,
      snapshot: rawCaps?.snapshot ?? true,
    };
    const psReadOnly = ps?.problem === "newer" || ps?.problem === "unavailable";
    const psDisabled = checking || !!psError || psReadOnly || (!ps?.available && !ps?.enabled);
    const psNeedsInstall = ps && !checking && !psError && !ps.compatible;
    const psCard = caps.windows && h("section", { style: card, "aria-label": t("psTitle") },
      h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("psTitle")),
      checking && h("p", { role: "status", style: muted }, t("psChecking")),
      !checking && psError && h("p", { role: "alert", style: alert }, t(psError)),
      !checking && ps && h("div", { role: "status" },
          psError && `${t("psLast")} `,
          ps.version ? `${psError ? "PowerShell" : t("psUsing")} ${ps.version}.` : t("psUnknown"),
          !psError && ps.guarding && h("strong", { style: ps.compatible ? undefined : alert }, " ", t(ps.compatible ? "psProtected" : "psBlocked")),
          ps.path && h("div", { style: { ...muted, overflowWrap: "anywhere" } }, ps.path)),
      ps && h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px" } },
        h("span", null, t("psGuard")),
        h("button", { type: "button", role: "switch", "aria-checked": ps.enabled, "aria-label": t("psGuard"),
          disabled: psDisabled, onClick: () => checkPowerShell({ enabled: !ps.enabled }),
          style: { ...buttonStyle(ps.enabled), cursor: psDisabled ? "default" : "pointer", opacity: psDisabled ? 0.65 : 1 } }, t(ps.enabled ? "psOn" : "psOff"))),
      ps && h("p", { style: muted }, t("psAbout")),
      ps && !ps.available && h("p", { role: "alert", style: alert }, t("psUnavailable")),
      ps?.problem && h("p", { role: "alert", style: alert }, t(psReadOnly ? "psReadOnly" : "psInvalid")),
      ps?.external && h("p", { style: muted }, t("psExternal")),
      psNeedsInstall && h("p", { style: muted }, t(ps.version ? "psInstall" : "psDiagnosis")),
      h("div", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" } },
        h("button", { type: "button", disabled: checking, onClick: () => checkPowerShell(), style: buttonStyle(false) }, t("psCheck")),
        psNeedsInstall && ps.version && h("a", { href: "ms-windows-store://pdp/?ProductId=9MZ1SNWT0N5D", style: buttonStyle(false) }, t("psStore")),
        h("a", { href: "https://apps.microsoft.com/detail/9MZ1SNWT0N5D", target: "_blank", rel: "noopener noreferrer", style: { color: "inherit" } }, t("psWeb"))));

    const agy = provider === "antigravity";
    const since = new Date(Date.now() - (Number(period) - 1) * 86400000).toISOString().slice(0, 10);
    const days = (state?.days ?? []).filter((d) => d.provider === provider && d.date >= since && (!agy || transport === "all" || d.transport === transport));
    const cell = (tag, key, text, right) => h(tag, { key, scope: tag === "th" ? "row" : undefined, style: { padding: "3px 4px", fontWeight: 400, textAlign: right ? "right" : "left" } }, text);
    const showFastCard = Boolean(state) && (caps.antigravity || state.fast?.enabled);
    const anyCheckOn = DECISION_CHECKS.some((id) => state?.[id]?.enabled);
    const snapshotDisabled = busy || state?.agentTools?.problem === "newer" || (!caps.snapshot && !state?.agentTools?.snapshot);

    const tabBar = h("div", { role: "tablist", "aria-label": t("tabs"), style: { display: "flex", flexWrap: "wrap", gap: "4px", borderBottom: ".5px solid var(--dsw-alias-border-l2)" } },
      ...TABS.map(([id, label], index) => h("button", {
        key: id, type: "button", role: "tab", id: `spig-ops-tab-${id}`, "aria-controls": `spig-ops-panel-${id}`, "aria-selected": tab === id, tabIndex: tab === id ? 0 : -1,
        onClick: () => selectTab(id),
        onKeyDown: (event) => {
          const next = { ArrowRight: (index + 1) % TABS.length, ArrowLeft: (index + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          selectTab(TABS[next][0]);
          event.currentTarget.parentElement?.children[next]?.focus?.();
        },
        style: {
          font: "inherit", padding: "6px 10px", border: 0, borderBottom: `2px solid ${tab === id ? "var(--dsw-alias-state-business-primary, currentColor)" : "transparent"}`, background: "transparent", cursor: "pointer",
          color: tab === id ? "inherit" : "var(--dsw-alias-label-secondary)", fontWeight: tab === id ? 600 : 400,
        },
      }, t(label))));

    const performance = () => [
      showFastCard && h("section", { style: card },
        h("div", { style: switchRow },
          h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600, minWidth: 0 } }, t("fastTitle")),
          h("button", {
            type: "button", role: "switch", "aria-checked": state.fast.enabled, "aria-label": t("fastTitle"),
            disabled: busy || state.fast.problem === "newer", onClick: () => call("fast", { enabled: !state.fast.enabled }), style: { ...buttonStyle(state.fast.enabled), flexShrink: 0 },
          }, t(state.fast.enabled ? "fastOn" : "fastOff"))),
        h("p", { style: muted }, t("fastAbout")),
        h("p", { style: muted }, t("fastNeeds")),
        state.fast.problem && h("p", { role: "alert", style: alert }, t(state.fast.problem === "newer" ? "fastNewer" : "fastInvalid")),
        state.fast.enabled && h("p", { role: "status", style: { ...muted, color: "inherit" } }, t(EFFECTS[state.fast.effect] ?? "fastPending"))),
      state?.agentTools && h("section", { style: card, "aria-label": t("toolsTitle") },
        h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px" } },
          h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600 } }, t("toolsTitle")),
          choices("toolsTitle", [
            ["off", t("toolsOff")],
            ["readonly", t("toolsReadonly")],
            ["full", t("toolsFull"), !caps.shell && state.agentTools.profile !== "full"],
          ], state.agentTools.profile, (profile) => call("tools", { profile }))),
        h("p", { style: muted }, t("toolsAbout")),
        !caps.shell && h("p", { style: muted }, t("toolsNoShell")),
        !caps.git && h("p", { style: muted }, t("toolsNoGit")),
        h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px" } },
          h("span", null, t("toolsSnapshot")),
          h("button", {
            type: "button", role: "switch", "aria-checked": state.agentTools.snapshot, "aria-label": t("toolsSnapshot"),
            disabled: snapshotDisabled,
            onClick: () => call("tools", { snapshot: !state.agentTools.snapshot }),
            style: buttonStyle(state.agentTools.snapshot, false, snapshotDisabled),
          }, t(state.agentTools.snapshot ? "fastOn" : "fastOff"))),
        h("p", { style: muted }, t("toolsSnapshotAbout")),
        !caps.snapshot && h("p", { style: muted }, t("toolsSnapshotUnavailable")),
        state.agentTools.problem && h("p", { role: "alert", style: alert }, t(state.agentTools.problem === "newer" ? "toolsNewer" : "toolsInvalid"))),
      psCard,
    ];
    /** One optional check: its switch, what it does, what leaves this computer and what happened so far. */
    const decisionCard = (id, check) => {
      if (!check) return null;
      const readOnly = check.problem === "newer" || check.problem === "unavailable";
      return h("section", { key: id, style: card, "aria-label": t(`${id}Title`) },
        h("div", { style: switchRow },
          h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 600, minWidth: 0 } }, t(`${id}Title`)),
          h("button", {
            type: "button", role: "switch", "aria-checked": check.enabled, "aria-label": t(`${id}Title`),
            disabled: busy || readOnly, onClick: () => call(id, { enabled: !check.enabled }),
            style: { ...buttonStyle(check.enabled, false, readOnly), flexShrink: 0 },
          }, t(check.enabled ? "fastOn" : "fastOff"))),
        h("p", { style: muted }, t(`${id}About`)),
        h("p", { style: muted }, t(`${id}Privacy`)),
        check.problem && h("p", { role: "alert", style: alert }, t(readOnly ? "checkNewer" : "checkInvalid")),
        check.enabled && Number.isInteger(check.checked) && h("p", { style: muted },
          `${t(`${id}Checked`)} ${check.checked}${Number.isInteger(check.flagged) ? ` · ${t("checkFlagged")} ${check.flagged}` : ""} · ${t("checkUnanswered")} ${check.unanswered}`));
    };
    const decisions = () => [
      h("p", { style: muted }, t("decisionsAbout")),
      state && !state.reports && h("p", { role: "status", style: muted }, t("decisionsRestart")),
      state?.reports && (state.reports.provider
        ? h("p", { style: muted }, `${t("decisionsUses")} ${DECISION_NAMES[state.reports.provider] ?? state.reports.provider} · ${state.reports.model}. ${t("decisionsSetup")}`)
        : h("p", { role: "status", style: anyCheckOn ? { ...muted, color: "inherit" } : muted }, t("decisionsNone"))),
      ...DECISION_CHECKS.map((id) => decisionCard(id, state?.[id])),
    ];
    const metrics = () => [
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
          confirmed("forget", "forgetConfirm", () => act("forget-legacy")))),
    ];

    return h("div", { "data-spig-operations-settings": "", style: { display: "flex", flexDirection: "column", gap: "12px", maxWidth: "760px", minWidth: 0, fontSize: "13px" } },
      h("p", { style: muted }, t("intro")),
      caps.android && h("p", { role: "status", style: muted }, t("androidHint")),
      failed && h("p", { role: "alert", style: alert }, t("error")),
      tabBar,
      h("div", { key: tab, role: "tabpanel", id: `spig-ops-panel-${tab}`, "aria-labelledby": `spig-ops-tab-${tab}`, style: { display: "flex", flexDirection: "column", gap: "12px", minWidth: 0 } },
        ...{ performance, decisions, metrics }[tab]()));
  }

  // Colours the title of SPIG Ops notices in the chat, and no other notice. DSH
  // marks a notice with its producer but has no colour for it, and CSS cannot
  // match text, so an empty animation tells when such a row enters the page.
  // Unlike an observer, it costs nothing while a reply is being written.
  const NOTICE_MARK = "data-spig-ops-notice";
  const NOTICE_ANIMATION = "spig-ops-notice-enter";
  const NOTICE_CSS = `@keyframes ${NOTICE_ANIMATION}{from{outline-color:transparent}to{outline-color:transparent}}
[data-context-source]{animation:${NOTICE_ANIMATION} 1ms}
[${NOTICE_MARK}]{color:var(--dsw-alias-state-warn-primary,#d99a00)}`;
  function highlightNotices(doc) {
    const onEnter = (event) => {
      if (event.animationName !== NOTICE_ANIMATION || event.target.textContent !== "spig-ops") return;
      const summary = event.target.parentElement?.querySelector("[data-context-summary]");
      summary?.setAttribute(NOTICE_MARK, "");
    };
    const style = doc.createElement("style");
    style.textContent = NOTICE_CSS;
    doc.addEventListener("animationstart", onEnter);
    doc.head.appendChild(style);
    return () => {
      doc.removeEventListener("animationstart", onEnter);
      style.remove();
      for (const node of doc.querySelectorAll(`[${NOTICE_MARK}]`)) node.removeAttribute(NOTICE_MARK);
    };
  }

  return {
    name: "spig-dsh-toolkit:client:operations",
    inject: ["slots", "connection", "locale"],
    apply(ctx, host) {
      ctx.effect(() => ctx.locale.register(NS, LOCALES), "spig-dsh-toolkit:operations locales");
      const t = ctx.locale.bind(NS);
      const connection = ctx.get("connection");
      if (typeof document !== "undefined") ctx.effect(() => highlightNotices(document), "spig-dsh-toolkit:operations notice colour");
      if (host?.registerSettingsTab) ctx.effect(() => host.registerSettingsTab({
        id: "operations", order: 55, label: "Spig Ops", component: OperationsSettingsPage, inject: () => ({ connection, t }),
      }), "spig-dsh-toolkit:operations settings tab");
    },
  };
}
