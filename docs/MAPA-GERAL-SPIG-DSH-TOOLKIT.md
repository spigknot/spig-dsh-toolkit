# Mapa geral — spig-dsh-toolkit

> **Retrato histórico de integração.** Para localizar código atual, comece por [Rotas por tarefa no mapa da raiz](../MAPA-TOOLKIT.md#rotas-por-tarefa). Este arquivo registra a árvore descrita abaixo; não é um segundo inventário a manter.
> Mapa da integração: `main` (archive-manager + rebuild da busca) + `fix/compaction-selector-fechamento-1` (`c891150`, seletor de compactação aprovado no reaceite). Descreve a árvore de integração, não o perfil instalado.

## Entrypoints

| Arquivo | Função |
|---|---|
| `lib/index.js` | `apply()` — entrypoint Cordis host. Cria `registry + ComponentStateStore + ToolkitComponentManager` e monta o que está habilitado (`mountEnabled()`). |
| `lib/client.js` | Bundle client gerado por `scripts/build.mjs` (~864 KB após native-picker). Não editar à mão. |
| `src/components/index.js` | `DEFAULT_COMPONENTS` com 7 componentes alternáveis (`subscriptions`, `thinking-provider`, `session-search`, `general-configs`, `subagent-selection`, `archive-manager`, `compaction-selector`). |
| `src/client/toolkit-client.js` | Orquestrador Settings → Spig Toolkit. Passa `Slider` (Thinking ativo) ou seletor nativo à factory de subagentes; remonta a seção ao alternar o Thinking. |

## 1. Subscriptions — `components/subscriptions/lib/`

Transporte, orçamento e recovery Antigravity. O recovery é instalado pelo registro do adapter (Subscriptions) e dimensionado pelo seletor via `spigCompactionBudget`. Desligar o toggle desmonta tudo aqui.

| Arquivo | Principais exports | O que faz |
|---|---|---|
| `antigravity-acp-client.js` | `createAcpClient()`, `isSupportedCliVersion()`, `ACP_DENIED_ANSWER`, `VERIFIED_CLI_VERSIONS` | Sessão ACP, handshake, `session/prompt`, gate CLI `>=1.5.17 <2.0.0`. |
| `antigravity-acp-transport.js` | `createAcpTransport()` | Roteador ACP → fallback `stream-json` só pré-1º chunk, binding `agy-acp-sessions.json`. |
| `antigravity-cli-local.js` | `createAgy()`, `runAgy/listAgyModels/readAgyUsage/readAgyVersion`, `buildPrompt/renderPrompt/finalPrompt/renderMeasuredPrompt/splitPrompt`, `classifyFailure()`, `AgyCliError`, `agyTransport/agyRouteFix/agyPromptGuard/agyToolBridge`, `activeRequestStart/safeToolCuts/isExplicitUserRequest` | Spawn do `agy`, montagem e medição do prompt em bytes reais, classificação de falha, toggles, proteção do pedido ativo. |
| `antigravity-cli-adapter.js` | `createCliAdapter()`, `CLI_CONTEXT_WINDOW`, `CLI_DEFAULT_MAX_TOKENS` | Adapta CLI à interface do provider. |
| `antigravity-cli-catalog.js` | `groupCliModels()`, `pickCliModel()` | Agrupa `agy models`, escolhe variante por effort. |
| `antigravity-cli-recovery.js` | `installAgyOverflowRecovery()`, `installAdapterRecovery()`, `compactHistoryForAgy()`, `chooseCompactionRange()`, `activeTailStart()`, `surfaceBytes()` | Compacta histórico em spans dentro do teto. Instalado pelo registro do adapter; dimensionado pelo seletor via `spigCompactionBudget`. |
| `antigravity-budget.js` | `AGY_TEXT_LIMITS {acp:150_000, stream-json:180_000}`, `measureAgyText()`, `utf8Bytes()` | Tetos em bytes UTF-8. |
| `antigravity-budget-metrics.js` | `createRequestCorrelation()`, `beginBudgetOperation()`, `emitAgyBudget()`, `note/takeBudgetOverflow()`, `armBudgetRetry()`, `AGY_BUDGET_STAGES/OUTCOMES/REASON_CODES` | Correlação por operação, estágios e outcomes. |
| `antigravity-budget-event.js` | `safeBudgetEvent()` | Sanitiza evento `agy-budget`. |
| `antigravity-timeouts.js` | `ANTIGRAVITY_TIMEOUTS`, `formatTimeoutDiagnostic()` | Política central de timeout. |
| `antigravity-context-delivery.js` | `deliverAcpContext()` | Pagina tarefa ativa, arquiva `agy-context-*.md` / `agy-tool-results-*.md`. |
| `antigravity-tool-bridge.js` | `shouldBridge()`, `bridgeHeader/bridgeTag()`, `serializeToolsCompact()`, `parseToolBridgeOutput()`, `canonicalAnswer()`, `noteInvalidCalls()` | Bridge DSH ↔ `agy` via blocos taggeados. |
| `antigravity-model-id.js` | `antigravityModelId()`, `sameAntigravityModel()`, `antigravityQuotaScope/Applies()` | IDs e escopos de quota. |
| `compaction-switch-wire.js` | `mark/isSwitchSummaryMessages()`, `switchSummaryHint()` | Marca o resumo de troca para que o CLI aplique a instrução de orçamento apenas onde cabe; compartilhado com o Compaction Selector. |
| `lifecycle-journal.js` | `mountWithLifecycleJournal()`, `registerAdapterWithJournal()`, `computeCodeFingerprint()`, `lifecycleLog/agyBudgetLog`, `newMountId()` | Journal rotativo, paridade disco × host. |
| `provider-settings.js` | toggles `agyTransport/agyFix/agyPromptGuard/agyToolBridge` | Settings só-Antigravity. |
| `index.js` | `apply()` | Host plugin Subscriptions. Monta adapters, instala o recovery Antigravity e rotas de contas/configuração `subscriptions-auth.*`. |
| `providers/antigravity*.js`, `translate/antigravity*.js`, `auth/*`, `http.js`, `model-defaults.js`, `model-speeds.js` | `antigravityFlow/Headers/BaseURL`, `toAntigravityRequest/Contents/Tools`, `AntigravityStreamTranslator`, OAuth/contas/proxy | Rota HTTP, tradução de protocolo, contas e proxy. |

## 2. General Configs — `src/components/general-configs*`

Alternável (default on). Layout do PC; sem routing de compactação, sem recovery e sem RPC de compactação ou busca.

| Arquivo | Principais exports | O que faz |
|---|---|---|
| `src/components/general-configs.js` | `generalConfigsComponent` | Descritor + `GeneralConfigsStore`; registra `spig-general.get/update`. |
| `general-configs/compaction-model.js` | `CompactionModelStore`, `installCompactionRouting()`, `summaryChunkBudget()` | Legado testado, fora de produção (o seletor tem roteamento e orçamento próprios). |
| `general-configs/store.js` | `GeneralConfigsStore`, `defaultGeneralConfigsPath()`, `DEFAULT_GENERAL_CONFIGS` | Toggles `sidebarBottom {sessionSearch, settingsGear}` em `general-configs.json`. |
| `general-configs/rpc.js` | `GENERAL_RPC_PREFIX`, `GENERAL_RPC_ENDPOINTS`, `dispatchGeneralRpc()`, `registerGeneralRpc()` | `POST /api/spig-general.get/update`. |
| `src/client/general-configs-client.js` | `createGeneralConfigsClient()` | Engrenagem e Sidebar Bottom. i18n en/pt-BR. |

### 2A. Compaction Selector — independente de General Configs

| Arquivo | Responsabilidade |
|---|---|
| `src/components/compaction-selector.js` | Monta o proprietário da preferência, o roteamento, o `spigCompactionBudget` e a interface RPC. |
| `src/components/compaction-selector/store.js` | Única escrita em `plugins/spig-dsh-toolkit/compaction-selector.json`; importa a configuração anterior (tombstone no clear). |
| `src/components/compaction-selector/routing.js` | Intercepta resumos, tenta principal, fallback configurado e sessão; dimensiona o recovery via `summaryChunkBudget()`. |
| `src/components/compaction-selector/rpc.js`, `notices.js`, `outcome-event.js` | Consulta, configuração e avisos efêmeros (`spig-compaction.get/set/notices`); sanitização do evento de journal. |
| `src/client/compaction-selector-client.js` | Seletor do principal, fallback opcional e linha de resultado da compactação. |

## 3. Thinking Provider — `src/components/thinking-provider.js`

Wrapper fino; runtime em `components/thinking-provider/lib/`.
`thinkingProviderComponent` monta 4 forks: `core` (levels/slider), `opencode` (header), `compaction` (política nativa), `migration` (namespace legado). Cliente agora é **opcional**: se o fork estiver off, o card de subagentes usa o seletor nativo (seção 4A).

## 4. Subagent-selection — `src/components/subagent-selection/` + seletor nativo

| Arquivo | Principais exports | O que faz |
|---|---|---|
| `store.js` | `normalizeSelection()`, `SubagentSelectionStore` | Seleção por sessão raiz em `subagent-model-selection.json` (0600, tmp+rename). |
| `runtime.js` | `installSubagentSelection()`, `SubagentSelectionError` | Valida via `llm`, injeta em `spawn/fork`, fixa `agent/created`. |
| `rpc.js` | `registerSubagentSelectionRpc()` | `POST /api/spig-subagent.get/set`, só owner no browser. |
| `bridge.js` | `apply()`, `name: spig-subagent-routing-bridge` | Fachada isolada dos presets. |
| `src/client/subagent-selection-client.js` | `createSubagentSelectionClient(require, Slider, ModelSelect, {modelPickerCss, modelPickerLocales})`, `nativePickerSelection()`, `sliderDirectory(catalog, preference, explicitOnly)`, `Section({useThinkingPicker})` | Card com 2 renderers: `Slider` (Thinking on) ↔ `ModelSelect` (Thinking off). `data-spig-subagent-card`, locale próprio `spig-toolkit.subagent-native-model`, `explicitOnly` permite fixar mesmo modelo do chat. |
| `src/client/toolkit-client.js` (trecho subagente) | `controller.loadComponent("native-model-picker")`, `useThinkingPicker()` via `controller.subscribe` | Tenta Thinking em `try/catch`; `useThinking = Slider && (prefereThinking \|\| !ModelSelect)`. Nunca passa seleção do composer aos renderers. |

### 4A. Seletor nativo vendored — novo em `03f51ca`

| Arquivo | Principais exports | O que faz |
|---|---|---|
| `src/client/native-model-picker.js` (33 linhas, ~40 KB) | `createNativeModelPicker(require)` → `{ModelSelect, modelPickerCss, modelPickerLocales}` | Cópia gerada do seletor MIT do DSH. CSS com classes `spig-native-model-picker_*`, toast ancora em `[data-spig-subagent-card]`. |
| `scripts/vendor-native-model-picker.cjs` | pin `0.2.2-rc.5` + `SHA-256 48ccaa…5040a96e`, `between()`, `--check` | Gera o arquivo a partir de `@deepseek-ai/dsh-client-ui-model-selection` instalado (`DSH_INSTALL_DIR`, `ELECTRON_RUN_AS_NODE=1`). Build normal nunca lê o ASAR. |
| `docs/SUBAGENT-MODEL-DESIGN.md` (seção nova) | — | Comportamento dual + procedimento de atualização (revisar versão/hash, comparar abertura/busca/teclado/níveis). |
| `test/subagent-selection-client.test.mjs`, `test/subagent-settings-integration.test.mjs` | `nativePickerSelection`, alternância com toggle, render isolado | Prova que desligar Thinking não remove o card e que save falho não fecha o picker. |

## 5. Session-search — `src/components/session-search.js`

`sessionSearchComponent` (`defaultEnabled:false`) → busca exata sobre o corpus nativo via RPC próprio (`spig-search.scanSession/scanGlobal`, só owner). Isolador de busca sem afetar o chat.

## 6. Core — `src/core/`

| Arquivo | Principais exports | O que faz |
|---|---|---|
| `registry.js` | `createComponentRegistry()` | Registro declarativo (`list/get/has/defaults`). |
| `state-store.js` | `ComponentStateStore`, `defaultStatePath()` | Toggles em `components.json`. |
| `lifecycle.js` | `ToolkitComponentManager` | `mountEnabled/setEnabled`, forks `ctx.plugin/dispose`. |
| `conflict-detector.js` | `detectLegacyConflict()` | Evita duplicar plugin legado. |
| `rpc.js` | `registerToolkitRpc()` | Rotas `spig-toolkit.*`. |

## 7. Scripts — `scripts/`

| Script | O que faz |
|---|---|
| `build.mjs` | Gera `lib/client.js` com 7 componentes client (`native-model-picker` e `compaction-selector` como `inline-factory`; `session-search` com `parts`); normaliza LF e verifica identidade de build; `--check` compara sem reescrever. |
| `vendor-native-model-picker.cjs` | Novo. Gera/pina o seletor MIT (`--check` no CI/gate). |
| `check.mjs` | Syntax + paridade bundle + imports de orçamento. |
| `run-tests.mjs` | Runner com `DSH_AGY_DEBUG=0` (isola `agy-debug.log`). |
| `diagnose-antigravity.mjs` | Diagnóstico read-only; `--check-live` (0 parity, 1 drift, 2 unknown). |
| `strict-integration.mjs` | Gate offline com DSH+ASAR (`DSH_STRICT_INTEGRATION=1`). |
| `antigravity-live-parity.mjs` | Checagem viva pós-restart. |
| `subagent-presets.mjs` | Gera `subagent-presets.patch.yml` (não editar à mão). |
| `install-hooks.mjs` | Aponta `core.hooksPath` para `.githooks`. |
