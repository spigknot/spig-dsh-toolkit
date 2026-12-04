# MAPA-TOOLKIT — spig-dsh-toolkit v2.3.6

> Mapa objetivo do plugin e seus 7 componentes: arquivos + função em 1 frase. Para consulta futura rápida.
> Fonte da verdade arquitetural: `docs/ARCHITECTURE.md`. Mapa anterior: `docs/MAPA-GERAL-SPIG-DSH-TOOLKIT.md` (não substituído).
> Gerado em 2026-12-04. Entrypoint host: `lib/index.js` → `src/components/index.js` (7 ids) → `src/core/*`.

## 0. Entrypoints e manifesto

| Arquivo | Exports | Função |
|---|---|---|
| `lib/index.js` | `name`, `inject`, `Config`, `apply(ctx,config)` | Boot host: cria `registry + ComponentStateStore + ToolkitComponentManager`, registra RPC, monta habilitados, agenda `disposeAll`. |
| `lib/client.js` | bundle `__ModuleLoader__` | Bundle client gerado por `scripts/build.mjs`. Não editar à mão. |
| `src/components/index.js` | `DEFAULT_COMPONENTS` (7) | Declara `subscriptions`, `thinking-provider`, `session-search`, `general-configs`, `subagent-selection`, `archive-manager`, `compaction-selector`. |
| `package.json` | `main=lib/index.js`, `exports`, `dsh.client.inject` (5 remotes), `dsh.bundle.patch` (2 yml) | Manifesto do bundle + scripts `build/check/test/diagnose`. |
| `cordis.patch.yml` | insert `spig-dsh-toolkit` | Registra só o orquestrador no host; componentes ligam/desligam via forks. |
| `subagent-presets.patch.yml` | presets `standard/ptc/cordis` | Isola `subagents` no grupo `spig-subagent-routing` (bridge + `tool-subagent/fork` + `workflow-ptc`). |
| `icon.svg` | SVG 64×64 | Ícone do plugin (grade 2×2). |
| `src/components/*.js` (7 descritores) | `*Component` (`id`, `title`, `defaultEnabled`, `hostPlugin`, `resolveConfig`) | Cada um declara mount isolado em fork Cordis (`ctx.plugin`/`fork.dispose`). |

Ciclo: boot `apply()` → `registry + store (components.json)` → `manager.mountEnabled()` (só `isEnabled && sem conflito legado`) → toggle via `POST /api/spig-toolkit.setComponent` → persiste (tmp+rename) → monta/desmonta fork. Client assina SSE `spig-toolkit.events` e remonta só o fork de UI.

## 1. Subscriptions — `src/components/subscriptions.js` + `components/subscriptions/lib/`

Descritor: `id="subscriptions"`, `defaultEnabled:true`, `legacyPluginNames=["spig-dsh-subscriptions","dsh-plugin-subscriptions"]`, `hostPlugin inject:["llm"]` via `mountWithLifecycleJournal`. Preserva paths `$DSH_HOME/plugins/subscriptions/`. Desligar o toggle desmonta tudo (adapters, recovery, RPC auth).

| Arquivo | Exports | Função |
|---|---|---|
| `index.js` (bundle ~13.7k linhas) | `apply, Config, SubscriptionsAuthController` | Registra rotas, adapters, RPC auth, tools e refresh de catálogos. |
| `antigravity-acp-client.js` | `createAcpClient()`, `isSupportedCliVersion()`, `ACP_DENIED_ANSWER`, `VERIFIED_CLI_VERSIONS` | Sessão ACP (`initialize/prompt/load`), gate CLI `>=1.5.17 <2.0.0`, FS/sandbox isolado. |
| `antigravity-acp-transport.js` | `createAcpTransport()` | Rota Antigravity via ACP, fallback CLI só pré-1º chunk, binding `agy-acp-sessions.json`. |
| `antigravity-cli-local.js` | `createAgy/runAgy/listAgyModels/readAgyVersion`, `buildPrompt/renderPrompt/finalPrompt/splitPrompt`, `classifyFailure()`, `AgyCliError`, toggles `agyTransport/agyRouteFix/agyPromptGuard/agyToolBridge` | Transporte `stream-json` via binário `agy`: monta/mede prompt em bytes, classifica falha. |
| `antigravity-cli-adapter.js` | `createCliAdapter()`, `CLI_CONTEXT_WINDOW`, `CLI_DEFAULT_MAX_TOKENS` | Adapta CLI ao contrato `LlmAdapter`. |
| `antigravity-cli-catalog.js` | `groupCliModels()`, `pickCliModel()` | Agrupa variantes `-low/medium/high/xhigh/max`, escolhe wire id por effort. |
| `antigravity-cli-recovery.js` | `installAgyOverflowRecovery()`, `installAdapterRecovery()`, `compactHistoryForAgy()`, `chooseCompactionRange()` | Compacta histórico oldest-first quando estoura o teto; instalado pelo registro do adapter. |
| `antigravity-budget.js` | `AGY_TEXT_LIMITS {acp:150k, stream-json:180k}`, `measureAgyText()`, `utf8Bytes()` | Tetos em bytes UTF-8 do texto final (não tokens). |
| `antigravity-budget-metrics.js` | `createRequestCorrelation()`, `beginBudgetOperation()`, `emitAgyBudget()`, `AGY_BUDGET_STAGES/OUTCOMES/REASON_CODES` | Correlação por operação, estágios e outcomes do evento `agy-budget`. |
| `antigravity-budget-event.js` | `safeBudgetEvent()` | Sanitiza evento `agy-budget` (allowlist). |
| `antigravity-timeouts.js` | `ANTIGRAVITY_TIMEOUTS`, `formatTimeoutDiagnostic()` | Política central de timeouts (startup 30s, ACP idle 180s/total 15min, CLI total 60min). |
| `antigravity-context-delivery.js` | `deliverAcpContext()` | Pagina tarefa ativa; arquiva `agy-context-*.md` / `agy-tool-results-*.md`. |
| `antigravity-tool-bridge.js` | `shouldBridge()`, `bridgeHeader/Tag()`, `serializeToolsCompact()`, `parseToolBridgeOutput()` | Bridge DSH ↔ `agy` via blocos taggeados; módulo puro sem I/O. |
| `antigravity-model-id.js` | `antigravityModelId()`, `sameAntigravityModel()`, `antigravityQuotaScope()` | Normaliza ids (remove sufixo effort) e mapeia escopos de quota. |
| `compaction-switch-wire.js` | `mark/isSwitchSummaryMessages()`, `switchSummaryHint()` | Marca resumo de troca via `WeakSet`; compartilhado com o Compaction Selector. |
| `lifecycle-journal.js` | `mountWithLifecycleJournal()`, `registerAdapterWithJournal()`, `computeCodeFingerprint()`, `lifecycleLog/agyBudgetLog` | Journal rotativo (`subscriptions-lifecycle.log`, 256 KB): mount, donos adapter/recovery, paridade disco×host. |
| `provider-settings.js` | `ProviderSettingsStore`, toggles `agyTransport/agyFix/agyPromptGuard/agyToolBridge` | Settings só-Antigravity. |
| `compat.js` | `ToolCallId` | Compat `CallId` (rc.2) vs `ToolCallId` (alpha). |
| `http.js` | `proxiedFetch()`, `proxyGet/SetConfig()`, `parseProxyUrl()` | Proxy de todo outbound (undici `ProxyAgent`) + `proxy.json`. |
| `json-text.js` | `parseJsonText()` | `JSON.parse` tolerante a BOM. |
| `model-defaults.js` | `loadModelDefaults()`, `setDefaultEffort()`, `defaultEffortOf()` | Overrides de effort default por modelo (`model-defaults.json`). |
| `model-speeds.js` | `ModelSpeeds` | Tier composer (`standard`/`fast`) por modelo. |
| `codex-budget-defaults.js` | `CODEX_CONTEXT_WINDOW`, `CODEX_DEFAULT_MAX_TOKENS` | Fallbacks Codex (400k janela, 8k saída). |
| `providers/antigravity.js` | `AntigravityAdapter`, `antigravityFlow/Headers/BaseURL` | Provider HTTP Antigravity (OAuth Google + envelope v1internal). |
| `providers/antigravity-models.js` | `groupAntigravityModels()`, `selectAntigravityVariant()` | Filtra não-chat, agrupa variantes por effort. |
| `providers/antigravity-oauth-client.js` | `ANTIGRAVITY_DEFAULT_CLIENT_ID/SECRET` (vazios) | Remove credencial upstream; exige par via config/env. |
| `providers/antigravity-usage.js` | `parseAntigravityQuotaSummary()` | Normaliza janelas de quota por escopo. |
| `providers/claude.js` | `ClaudeAdapter`, `claudeFlow/Request` | Provider Claude Pro/Max via OAuth + Messages API (identidade Claude Code). |
| `providers/claude-cli-version.js` | `ClaudeCliVersionCache` | Versão mais nova do CLI Claude no npm. |
| `providers/codex.js` | `CodexAdapter`, `codexFlow`, `fetchCodexModels/Usage`, `consumeCodexResetCredit()` | Provider ChatGPT/Codex via OAuth + Responses endpoint + créditos reset. |
| `providers/codex-client-version.js` | `CodexClientVersionCache` | Versão estável do CLI Codex no npm. |
| `providers/codex-search.js` | `CodexWebSearchProvider` | Provider `web_search` nativo via backend Codex. |
| `providers/copilot.js` | `CopilotAdapter`, `copilotDeviceFlow` | Provider Copilot via device-flow GitHub, dual chat/responses. |
| `providers/grok.js` | `GrokAdapter`, `grokFlow` | Provider Grok via OIDC `auth.x.ai` + Responses xAI. |
| `providers/pool.js` | `PoolAdapter` | Multi-conta: união de catálogos, sticky por sessão, failover. |
| `providers/pool-family.js` | `poolKey()`, `buildAccountPools()` | Rotas `provider/model` com failover (≥2 contas) ou pin (1 conta). |
| `providers/pool-health.js` | `PoolHealthRegistry`, `classifyPoolFailure()` | Cooldowns em memória por membro/conta. |
| `providers/pool-usage.js` | `PoolUsageTracker`, `normalizedWindowUrgency()` | Score quota-aware por burn-rate; esgotadas saem (salvo créditos Codex). |
| `providers/image-pool.js` | `ImageAccountPool` | Scheduling de contas p/ image generate/edit. |
| `providers/common.js` | `TokenManager`, `ModelCatalogCache`, `mapFetchFailure()`, `idleWatchdog()` | Plumbing compartilhado: erros HTTP, watchdog, cache catálogo. |
| `providers/rate-limit.js` | `resolveRateLimitWait()`, `subscriptionRetryPolicy()` | Extrai reset de 429; fail-fast ~2min. |
| `providers/replay.js` | `streamAccountWithReplay()` | Liga replay opaco à conta/modelo atrás de alias de pool. |
| `providers/reset-redemption.js` | `ResetRedemption` | Resgate manual single-use de créditos Codex. |
| `providers/catalog-store.js` | `catalogStore`, `accountCatalogStore` | Cache em disco do catálogo (`models.json`). |
| `providers/catalog-refresh.js` | `startCatalogRefresh()` | Loop horário de refresh de catálogos. |
| `providers/npm-cli-version.js` | `NpmCliVersionCache` | Lookup lazy de versão CLI no npm. |
| `providers/account-preferences.js` | `accountModelId()`, `AccountPreferencesAdapter` | Ids `~account:` p/ pinar conta. |
| `providers/accounts.js` | `unionAccountCatalogs()`, `AccountTokenManager` | Um TokenManager lazy por conta; merge multi-conta. |
| `translate/anthropic.js` | `toAnthropic*()`, `AnthropicStreamTranslator` | Tradução harness ↔ Anthropic Messages (cache breakpoints, tool_search diferido). |
| `translate/antigravity.js` | `toAntigravityRequest/Contents/Tools()`, `AntigravityStreamTranslator` | Tradução harness ↔ envelope Gemini v1internal. |
| `translate/antigravity-images.js` | `AntigravityOutputImages` | Persiste `inlineData` como attachments. |
| `translate/antigravity-schema.js` | `antigravityToolParameters()` | Converte schemas (`$ref` locais, rejeita ciclos/remotos). |
| `translate/antigravity-thinking.js` | `antigravityReasoning/Thinking()` | Budgets de thinking por família. |
| `translate/chat-completions.js` | `ChatCompletionsStreamTranslator` | Tradução harness ↔ OpenAI chat-completions (Copilot). |
| `translate/resolved.js` | `resolveImages()`, `withToolResultImages()` | Plumbing de imagens pré-tradutor (offload via attachment store). |
| `translate/responses.js` | `ResponsesStreamTranslator` | Tradução harness ↔ OpenAI Responses (Codex/Grok). |
| `translate/sse.js` | `parseSse()` | Parser SSE mínimo. |
| `auth/store.js` | `loadStore()`, `listAccounts()`, `get/save/deleteAccountSession()` | Store OAuth multi-conta em `auth.json` (0600, atômico). |
| `auth/rpc.js` | `registerAuthRpc()`, `SUBSCRIPTIONS_AUTH_PREFIX/ENDPOINTS` | Endpoints `/api/subscriptions-auth.*` (status/login/logout/usage/speed/proxy/modelDefaults). |
| `auth/oauth-flow.js` | `OAuthFlowManager` | Authorization-code com loopback + `state`. |
| `auth/device-flow.js` | `DeviceFlowManager` | Device-authorization RFC 8628 (Copilot/GitHub). |
| `auth/jwt.js` | `decodeJwtPayload()` | Lê claims JWT sem verificar assinatura. |
| `auth/pkce.js` | `createPkce()` | PKCE S256 + tokens `state`/`nonce`. |
| `auth/claude-code-creds.js` | `readClaudeCodeCredentials()` | Importa/sincroniza sessão do Claude Code. |
| `tools/image-generate.js` | `createImageGenerateTool()` | Tool `image_generate` (gpt-image-2 + fallback grok), salva em disco. |
| `tools/video-generate.js` | `createVideoGenerateTool()` | Tool `video_generate` assíncrono (submit→poll→MP4). |
| `tools/x-search.js` | `createXSearchTool()` | Tool `x_search` via Responses xAI. |
| `tools/registration.js` | `registerWithAlias()` | Registro canônico com fallback `dsh_subscriptions_*`. |
| `client/` (Settings) | `SubscriptionsSection.js`, `subscriptions-rpc.js`, `quota-display.js`, `usage-cache.js`, `SubscriptionUsageBadge.js`, `ProviderAccountManager.js`, `ProviderModelEditor.js`, `model-filter.js`, `account-preferences.js` + toolviews/imagens/locales | Só UI: cards por provider (login, contas, modelos, uso), badge de quota no composer, Speed, toolviews; fala via `subscriptions-rpc`. |

## 2. Thinking Provider — `src/components/thinking-provider.js` + `components/thinking-provider/lib/`

Wrapper fino; runtime encapsulado. `defaultEnabled:true`. Monta 4 forks: `core` (levels/slider), `opencode` (header), `compaction` (política nativa), `migration` (namespace legado). Cliente agora é opcional (se off, o card de subagentes usa seletor nativo).

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/thinking-provider.js` | `thinkingProviderComponent` | Descritor que monta os 4 sub-plugins host. |
| `lib/index.js` | `apply`, `Config` | Auto-preenche níveis default por modelo (máx. 5 passes) via watcher de settings. |
| `lib/client.js` (~12k linhas) | `Slider`, `mountSelectorLocale` | UI do chat (seletor + slider de effort) e painel settings. |
| `lib/entries/opencode.js` | header `x-opencode-session` | Avalia modos OpenCode e anexa header por modelo. |
| `lib/entries/compaction.js` | `policyForModel()` (`THRESHOLD 0.6`, `RETAIN 0.16`) | Compactação via `agentPresets.serviceFor(agent,'compaction')`. |
| `lib/entries/migration.js` | decisões `migrate/dismiss/scan` | Migra documentos legados via seção própria. |
| `lib/entries/composer.js`, `settings.js` | `apply(){}` (noop) | Só declaram assentos toggláveis; código real no `client.js`. |
| `lib/entries/subagent.js` | `readSubagentEffort()` | Compat de effort; delegação real no `subagent-selection`. |

## 3. Subagent Selection — `src/components/subagent-selection/` + seletor nativo

`defaultEnabled:true`, `settingsSectionId: spig-subagent-selection`. Seleção por sessão raiz; ausência = herdar do chat.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/subagent-selection.js` | `subagentSelectionComponent` (`inject: subagents,llm,agents,agentPresets,connection`) | Descritor; instala o runtime host. |
| `subagent-selection/store.js` | `normalizeSelection()`, `SubagentSelectionStore` | `{provider,model,reasoningEffort?}` por sessão raiz em `subagent-model-selection.json` (0600, tmp+rename). |
| `subagent-selection/runtime.js` | `installSubagentSelection()`, `SubagentSelectionError` | Intercepta `spawn`/`fork`, valida via `llm` e injeta `agentOptions`; fixa em `agent/created`. |
| `subagent-selection/rpc.js` | `registerSubagentSelectionRpc()` | `POST /api/spig-subagent.get/set`, só owner no browser. |
| `subagent-selection/bridge.js` | `apply()`, `name: spig-subagent-routing-bridge` | Fachada isolada dos presets; delega ao nativo se seletor desmontado. |
| `src/client/subagent-selection-client.js` | `createSubagentSelectionClient()`, `nativePickerSelection()`, `Section()` | Card com 2 renderers: `Slider` (Thinking on) ↔ `ModelSelect` (Thinking off). |
| `src/client/native-model-picker.js` (~33 linhas + ~40 KB) | `createNativeModelPicker()` → `{ModelSelect, modelPickerCss, modelPickerLocales}` | Seletor oficial vendored; CSS `spig-native-model-picker_*`. |
| `src/client/toolkit-client.js` (trecho) | `loadComponent("native-model-picker")`, `useThinkingPicker()` | Tenta Thinking em `try/catch`; nunca passa seleção do composer aos renderers. |
| `scripts/vendor-native-model-picker.cjs` | pin `0.2.2-rc.5` + `SHA-256 48ccaa…`, `--check` | Gera o vendored a partir do DSH instalado; build normal nunca lê o ASAR. |

Regra: Thinking ON → slider de effort; Thinking OFF → `ModelSelect` nativo. A seleção salva sobrevive à troca, só a UI muda.

## 4. Session Search — `src/components/session-search*` + `src/client/search-*`

`defaultEnabled:false`. Busca exata sobre o corpus nativo, read-only, sem índice e sem escrita. Isolador de busca que não mexe no chat.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/session-search.js` | `sessionSearchComponent` | Descritor + `installSessionSearch`. |
| `session-search/rpc.js` | `registerSessionSearchRpc()`, `spig-search.scanSession/scanGlobal` | 2 endpoints owner-only de scan via `sessionQuery`. |
| `session-search/runtime.js` | `createSessionSearchHost()`, `installSessionSearch()`, `SCAN_TIME_BUDGET_MS` (1500) | Host read-only com `observeSession` + cursores stateless; oculta ids do trash. |
| `session-search/scan.js` | `compileSearchQuery()`, `scanSessionRecords()`, `encode/decodeCursor()`, `excerpt()` | Scanner puro: AND literal com frases entre aspas, paginação opaca, snippets 240 chars. |
| `src/client/session-search-client.js` | `createSearchHandoff()`, `createSessionSearchClient()` | Lazy bundle; abre sessão via `uiWorkspace` e transfere termo ao find. |
| `src/client/search-driver.js` | `createSearchDriver()` (`scanSession/scanGlobal/page`) | Transporte RPC com paginação; global em lotes de 200 ids. |
| `src/client/search-find.js` | `createSearchFind()` → `{open, dispose}` | Find in-session nos slots nativos; navega via `loadThrough` + `CSS.highlights`. |
| `src/client/search-find-view.js` | `createSearchFindView()` → `{Trigger, Panel}` | Só apresentação do painel/trigger do find. |
| `src/client/search-global.js` | `createSearchGlobal()` | Busca global em DOM imperativo; abre hit via `openFind`. |

RPCs: `spig-search.scanSession {sessionId, term, limit≤100, cursor?}`, `spig-search.scanGlobal {ids≤200, term, limit≤50, cursor?}`. Nada persistido.

## 5. Archive Manager — `src/components/archive-manager*`

`defaultEnabled:false`. Catálogo read-only de arquivadas + lixeira simulada (DSH 0.2.2 sem delete físico).

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/archive-manager.js` | `archiveManagerComponent` | Descritor (`settingsSectionId: spig-archive-manager`). |
| `archive-manager/catalog.js` | `createArchiveCatalog()`, `ALL_PROJECTS_ID`, `LIST_MAX_LIMIT` (200) | Catálogo via `workspaceRegistry` + `sessionQuery` (só metadados), excluindo trash. |
| `archive-manager/rpc.js` | `registerArchiveManagerRpc()`, `ARCHIVE_METHODS` (11) | `spig-archive.*`; gate owner nos mutáveis. |
| `archive-manager/runtime.js` | `createArchiveManagerHost()`, `installArchiveManager()` | Compõe catalog+search+`TrashStore`: capabilities/list/trash/restore/purge/unarchive. |
| `archive-manager/search.js` | `createArchiveSearch()` | Full-text só no corpus arquivado (reusa scanner do session-search). |
| `src/client/archive-manager-client.js` | `createArchiveManagerClient()` | UI PT/EN: abas Archived/Trash, busca por projeto, lote, undo, purge com confirmação. |

RPCs: `capabilities|projects|listArchived|searchArchived|listTrash|trash|trashAll|restore|preparePurge|confirmPurge|unarchive`. Lixeira em `archive-trash.json` (só hide, `physicalDeleteSupported:false`).

## 6. General Configs — `src/components/general-configs*`

`defaultEnabled:true`. Só layout do PC (Sidebar Bottom, engrenagem); sem routing de compactação, sem recovery, sem RPC de busca. Autostart/restart foram para o `spig-dsh-supervisor`.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/general-configs.js` | `generalConfigsComponent` (`generalApiVersion: 2`) | Descritor do menu geral, geração 2 sem autostart/restart. |
| `general-configs/store.js` | `GeneralConfigsStore`, `DEFAULT_GENERAL_CONFIGS`, `defaultGeneralConfigsPath()` | `{version:1, sidebarBottom}` em `general-configs.json` (allowlist, BOM-strip). |
| `general-configs/rpc.js` | `dispatchGeneralRpc()`, `registerGeneralRpc()`, `GENERAL_RPC_ENDPOINTS (get/update)` | `POST /api/spig-general.get/update` com envelope `client-request/rpcId`. |
| `general-configs/compaction-model.js` | `CompactionModelStore`, `installCompactionRouting()`, `summaryChunkBudget()` | Legado testado fora de produção; preterido pelo Compaction Selector. |
| `src/client/general-configs-client.js` | `createGeneralConfigsClient()` | Settings Spig Toolkit (Sidebar Bottom gear); i18n en/pt-BR. |

## 7. Compaction Selector — `src/components/compaction-selector*`

`defaultEnabled:true`, mas só atua com escolha salva; sem escolha/off vale o modelo da conversa + teto CLI. Dono exclusivo da preferência do resumidor.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/compaction-selector.js` | `compactionSelectorComponent` | Monta store+board+routing+RPC; dimensiona recovery via budget. |
| `compaction-selector/store.js` | `CompactionSelectorStore`, `validateSelection()`, `migrateOnce()` | `{primary, fallback, scope, useAntigravity?}` em `compaction-selector.json`; importa legados 1× (tombstone no clear). |
| `compaction-selector/routing.js` | `installCompactionRouting()`, `summaryChunkBudget()` | Intercepta `llm/stream purpose=compaction`: primary→fallback→sessão (8s resolve, 120s stream, 4 MB). |
| `compaction-selector/rpc.js` | `dispatchCompactionRpc()`, `COMPACTION_RPC_ENDPOINTS (get/set/notices)` | `POST /api/spig-compaction.*`; só `set` exige owner. |
| `compaction-selector/notices.js` | `createNoticeBoard()` | Board em memória (10/sessão, 50 sessões) só `{outcome, reasonCode, model, at}`. |
| `compaction-selector/outcome-event.js` | `safeCompactionOutcomeEvent()` | Sanitiza evento p/ journal (allowlist). |
| `src/client/compaction-selector-client.js` | `createCompactionSelectorClient()`, `createNoticeSource()` | Seletor primary/fallback/scope/effort + linha `compaction-notice` no `turnTail` via event-source. |

## 8. Core — `src/core/`

| Arquivo | Exports | Função |
|---|---|---|
| `registry.js` | `createComponentRegistry()` → `{list/get/has/defaults}` | Registro declarativo (id único, deriva defaults). |
| `state-store.js` | `ComponentStateStore`, `defaultStatePath()` | Toggles em `components.json` (persist-then-publish via rename). |
| `lifecycle.js` | `ToolkitComponentManager` (`mountEnabled/setEnabled/status/subscribe/disposeAll`) | Monta cada componente em fork isolado; cache de conflito + SSE. |
| `conflict-detector.js` | `detectLegacyConflict()` | Evita duplicar plugin legado ativo. |
| `rpc.js` | `dispatchToolkitRpc()`, `registerToolkitRpc()` | `POST /api/spig-toolkit.status/setComponent` + `GET /api/spig-toolkit.events` (SSE). |
| `trash-registry.js` | `TrashStore`, `defaultTrashPath()`, `readHiddenSessionIds()` | Lixeira simulada (`archive-trash.json`, append-only). |
| `build-identity.js` | `computeBuildIdentity()`, `compareBuildIdentity()` | SHA-256 (16 hex) de `src/`+`components/` excluindo `lib/client.js`. |

## 9. Client orquestrador, scripts, locale/docs/testes

| Arquivo | Função |
|---|---|
| `src/client/toolkit-client.js` (`createToolkitClient()`) | Seção `Plugins → Spig Toolkit`: toggles, `setComponent`, SSE, remonta forks sem reload; avisa `buildMismatch`. |
| `scripts/build.mjs` (`buildClientBundle()`) | Gera `lib/client.js` a partir das factories dos clients. |
| `scripts/check.mjs` | `node --check` + imports Antigravity + rebuild p/ paridade. |
| `scripts/run-tests.mjs` | Wrapper `node --test` (focado ou gate `DSH_STRICT_INTEGRATION=1`). |
| `scripts/diagnose-antigravity.mjs` (+ `antigravity-live-parity.mjs`) | Resumo read-only do journal + fingerprints + budget; códigos `0` paridade / `1` drift / `2` unknown. |
| `scripts/strict-integration.mjs` | Integração no DSH instalado/Electron via ASAR, sem skips. |
| `scripts/verify-release.mjs` | Valida tgz (versão/buildId host×client). |
| `scripts/install-hooks.mjs` | Fixa `core.hooksPath=.githooks` (Windows-safe). |
| `scripts/subagent-presets.mjs` (`adaptPreset()`) | Reescreve só delegação dos 3 presets, preservando YAML upstream. |
| `locale/en.json`, `pt-BR.json` | Só `meta{title,description,detail}` dos 7 componentes. |
| `docs/` (8 .md) | `ARCHITECTURE.md` (fonte da verdade), `MAPA-GERAL-*` (mapa anterior), `SESSION-SEARCH.md`, `archive-manager-design.md`, `COMPACTION-SELECTOR-DESIGN.md`, `SUBAGENT-MODEL-DESIGN.md`, 2 prompts de aceite do seletor. |
| `test/` (~64 `.test.mjs`) | `toolkit*` (ciclo/persistência/bundle), `subagent*` (store/pinning/RPC/preflight), `antigravity*/budget/tool-bridge/context-delivery` (ACP/CLI/overflow), `compaction*/thinking*` (routing/seletor), `search*/archive*` (scan/host/RPC/trash), `provider-settings-contract` + `general-configs-persistence`. |

## 10. Cola rápida — RPCs e JSONs

| Área | RPCs | JSON |
|---|---|---|
| Toolkit | `POST /api/spig-toolkit.status`, `setComponent`, `GET events` (SSE) | `plugins/spig-dsh-toolkit/components.json` |
| Subscriptions | `/api/subscriptions-auth.*` (status/login/logout/usage/speed/proxy/modelDefaults) | `plugins/subscriptions/auth.json` (0600), `proxy.json`, `models.json`, `model-defaults.json` |
| Subagentes | `POST /api/spig-subagent.get/set` (owner) | `plugins/spig-dsh-toolkit/subagent-model-selection.json` (0600) |
| Busca | `spig-search.scanSession/scanGlobal` (owner) | nada (stateless) |
| Archive | `spig-archive.capabilities/projects/listArchived/searchArchived/listTrash/trash/trashAll/restore/preparePurge/confirmPurge/unarchive` | `archive-trash.json` (só hide) |
| General | `POST /api/spig-general.get/update` | `plugins/spig-dsh-toolkit/general-configs.json` |
| Compaction | `POST /api/spig-compaction.get/set/notices` | `plugins/spig-dsh-toolkit/compaction-selector.json` (legados migrados 1×) |

Gates: `npm run check && npm test` antes de todo commit; nunca `--no-verify/--force`. Diagnóstico Antigravity: `node scripts/diagnose-antigravity.mjs [sessão] [--check-live]`.
