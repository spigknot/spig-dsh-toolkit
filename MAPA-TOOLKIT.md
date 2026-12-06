# MAPA-TOOLKIT — spig-dsh-toolkit v2.3.6

> Mapa objetivo do plugin e dos 7 componentes: arquivos, exports reais e função em 1 frase. Para consulta futura.
> **Revisão 2026-12-05** (leitura completa: 47 `.js` em `src/`, 114 em `components/`, 70 testes). Substitui a versão de 2026-12-04, que veio de glob truncado e omitia arquivos (`settings-picker.js`, `route-attempt.js`).
> Fonte da verdade arquitetural: `AGENTS.md` + `docs/ARCHITECTURE.md`. Design de subagentes: `docs/SUBAGENT-MODEL-DESIGN.md`. Rodadas/aceite: `docs/RODADAS-SELETORES-FALLBACK.md`.

## 0. Delta vs revisão anterior (o que mudou de fato)

| Área | Mudança |
|---|---|
| Settings | Uma única entrada **Spig Toolkit** com abas `Subscriptions` (10) → `Compaction` (20) → `Subagent` (30) → `Archive` (40); antes cada componente registrava `settings.section` própria. |
| Subscriptions | Provider novo **Muse Code** (Meta, device-flow OAuth + API key), 6 providers, aba Google renomeada, toggles no rodapé, tema por tokens. |
| Subagentes | **Fallback por papel** + **padrão global do perfil** (sessão → reserva → global → reserva global), probe de admissão e edições *staged* (só gravam no Save). |
| Compactação | Reserva (`fallback`) + `effort` por rota, `useAntigravity`, notificações com `failedAttempts`/`sessionEqualsPrimary`. |
| Archive | **Safe** (`archive-safe.json`): sessões protegidas, fora de toda busca, sem purge. |
| General Configs | Virou só a **engrenagem** em `settings.launcher` (priority −100); página e toggle removidos. |
| Novo módulo | `src/components/route-attempt.js` — deadline de resolução (8 s) + abort ligado, compartilhado pelos dois seletores. |
| Build | `lib/client.js` = 1.019.541 bytes, 9 factories (inclui `settings-picker` e `native-model-picker`). |

## 1. Entrypoints e manifesto

| Arquivo | Exports | Função |
|---|---|---|
| `lib/index.js` | `name`, `inject`, `Config`, `apply()` | Boot host: `registry` + `ComponentStateStore` + `ToolkitComponentManager`, registra RPC e monta só o habilitado (`mountEnabled()`); `ctx.effect` agenda `disposeAll()`. |
| `lib/client.js` | bundle `__ModuleLoader__` | Bundle browser gerado por `scripts/build.mjs` (~1,0 MB). Nunca editar. |
| `src/components/index.js` | `DEFAULT_COMPONENTS` (7) | `subscriptions`, `thinking-provider`, `session-search`, `general-configs`, `subagent-selection`, `archive-manager`, `compaction-selector`. |
| `package.json` | `2.3.6`, `main=lib/index.js`, `exports`, `dsh.client.inject` (5 remotes), `dsh.bundle.patch` (2 yml), `engines node>=22.15.0` | Manifesto do bundle + scripts `build/check/test/hooks:install/diagnose:antigravity`. |
| `cordis.patch.yml` | insert `spig-dsh-toolkit` | Registra só o orquestrador; componentes ligam/desligam via forks Cordis. |
| `subagent-presets.patch.yml` | presets `standard`, `ptc`, `cordis` | Isola `subagents` no subgrupo `spig-subagent-routing` (bridge + `tool-subagent`, `tool-subagent-fork`, `workflow-ptc`). |
| `icon.svg` | SVG 64×64 | Ícone do plugin. |

Descritores (um por componente) carregam `id`, `title`, `description`, `defaultEnabled`, `settingsSectionId?`, `legacyPluginNames?`, `resolveConfig()` e `hostPlugin{name,inject,apply}`.

Ciclo: `apply()` → `components.json` dita o que monta → toggle `POST /api/spig-toolkit.setComponent` → persiste (tmp+rename) → monta/desmonta fork isolado → SSE `spig-toolkit.events` atualiza a UI sem reload.

## 2. UI de Settings — uma página, abas por componente

| Arquivo | Exports | Função |
|---|---|---|
| `src/client/toolkit-client.js` | `createToolkitClient(require, factories, identity)` → `{name,inject,apply}`; internas `createSettingsTabs()`, `ToolkitSettingsPage`, `createToolkitClientController()` | Dono da entrada `settings.section#spig-toolkit` (order 85) e do painel `plugins.bundle.config#spig-dsh-toolkit`; as abas são registradas pelos componentes via `host.registerSettingsTab`. |
| `src/client/settings-picker.js` | `createSettingsPicker(require, Slider, ModelSelect)` → `{SettingsPicker}` | Renderer só-de-settings: usa `Slider` (Thinking ligado) ou `ModelSelect` nativo; não escreve composer nem ocupa slot. |

Abas e ordens: `subscriptions` (10) · `compaction` (20) · `subagent` (30) · `archive` (40). `SECTION_TABS` remapeia `spig-compaction-selector|spig-subagent-selection|spig-archive-manager` para `spig-toolkit` + aba, e cada client ainda tem fallback para `settings.section` próprio quando montado sem host.

Seleção do renderer: `thinkingActive = enabled && active && !conflict`; `loadComponent` passa `Slider` + `ModelSelect` + `{...nativePicker, ...settingsPicker}` apenas para `subagent-selection`/`compaction-selector`; alternar o Thinking descarta fork e módulo em cache para trocar o picker. Locale único `spig-toolkit.subagent-native-model` vive em fork `selector-locale` enquanto qualquer um dos dois estiver ativo.

Status: `refresh()` inicial + `EventSource('/api/spig-toolkit.events')` (com resync no `open`); `setEnabled` aceita resposta mais nova por `revision`/nº de requisição; `getDiagnostics()` compara identidade host×client (`matched|mismatch|unknown`) e exibe aviso de reload.

## 3. Subscriptions — `src/components/subscriptions.js` + `components/subscriptions/lib/`

Descritor: `id="subscriptions"`, `defaultEnabled:true`, `settingsSectionId:"subscriptions"`, legados `spig-dsh-subscriptions`/`dsh-plugin-subscriptions`, `hostPlugin.inject = subscriptionsModule.inject ?? ["llm"]`, montado por `mountWithLifecycleJournal` preservando `$DSH_HOME/plugins/subscriptions/`.

Settings → Subscriptions: **Direct** (Codex → Claude → Google/Antigravity → Muse → Grok → Copilot) e **Providers** (CommandCode → OpenCode). As categorias não fazem parte das chaves de conta; nenhum dado dos seis serviços Direct precisa ser migrado. Veja [acesso, cotas e faturamento](docs/SUBSCRIPTION-AGGREGATORS.md).

### 3.1 Núcleo

| Arquivo | Exports | Função |
|---|---|---|
| `index.js` (~13,9k linhas, bundle) | `apply`, `inject`, `name`, `Config`, `SubscriptionsAuthController`, `presentedVersion`, `withTimeout` | Bundle host versionado (regiões `//#region src/...`): registra 6 adapters (embrulhados em `AccountPreferencesAdapter` + `PoolAdapter`), rotas `subscriptions-auth.*`, tools, search provider Codex e Speed. |
| `client.js` (~262 KB, bundle) | wrapper do browser | Bundle gerado do client (sourcemap `client.js.map`); não editar. |
| `lifecycle-journal.js` | `DEFAULT_MAX_LOG_BYTES` (256 KB), `computeCodeFingerprint`, `loadedCodeFingerprint`, `newMountId`, `isRoutineBudgetFit`, `createLifecycleLogger`, `lifecycleLog`, `agyBudgetLog`, `flushLifecycleLogs`, `mountWithLifecycleJournal`, `registerAdapterWithJournal` | Journal rotativo always-on (`subscriptions-lifecycle.log`): mounts, donos de adapter/recovery, budget e fingerprint de código. |
| `compat.js` | `ToolCallId` | Compat `CallId` (rc.2) × `ToolCallId` (alpha). |
| `http.js` | `proxiedFetch`, `proxyGetConfig/SetConfig/TestConnection`, `parseProxyUrl`, `matchesBypass`, `describeFetchError`, `ensure/restoreConnectAttemptTimeout`, `DEFAULT_PROXY_TEST_*`, `MIN_CONNECT_ATTEMPT_TIMEOUT_MS`, `proxyFilePath` | Fetch com proxy (undici `ProxyAgent`) usado por todo provider; `proxy.json`. |
| `json-text.js` | `parseJsonText` | `JSON.parse` tolerante a BOM. |
| `model-defaults.js` | `modelDefaultsFilePath`, `loadModelDefaults`, `defaultEffortOf`, `modelDefaultsSnapshot`, `setDefaultEffort`, `modelDefaultsLoadError`, helpers de teste | Overrides duráveis de effort default por modelo (`model-defaults.json`, 0600). |
| `model-speeds.js` | `ModelSpeeds` | Tier Standard/Fast por modelo (`model-speeds.json`). |
| `provider-settings.js` | `PROVIDER_TOOLS`, `PROMPT_CACHE_TTLS` (`5m`,`1h`), `validatePreferences`, `ProviderSettingsStore` | Preferências por provider: displayName, visibleModels, context windows, cache TTL (Claude), toggles agy (Antigravity), fast/rotation (Codex), tools, subagentSpeeds. |
| `compaction-switch-wire.js` | `switchSummaryHint`, `markSwitchSummaryMessages`, `isSwitchSummaryMessages` | Marca (via `WeakSet`) o resumo de troca de modelo; compartilhado com o Compaction Selector. |
| `codex-budget-defaults.js` | `CODEX_CONTEXT_WINDOW` (400k), `CODEX_DEFAULT_MAX_TOKENS` (8 192) | Fallbacks de orçamento do Codex. |

### 3.2 Muse Code (novo)

| Arquivo | Exports | Função |
|---|---|---|
| `muse-provider.js` | `MUSE_CLIENT_ID`, `MUSE_DEVICE_AUTH_URL/TOKEN_URL`, `MUSE_KEY_MINT_URL`, `MUSE_API_URL/MODELS_URL`, `MUSE_KEY_LIFETIME_MS` (24 h), `MUSE_PREEMPT_MS` (6 h), `MUSE_CONTEXT_WINDOW` (1 048 576), `MUSE_DEFAULT_MAX_TOKENS` (131 072), `MUSE_API_KEY_SENTINEL`, `MUSE_DEFAULT_MODELS`, `MusePermanentRefreshError`, `museDeviceFlow`, `mintMuseKey`, `completeMuseLogin`, `refreshMuse`, `createMuseApiKeySession`, `parseMuseUsage`, `fetchMuseUsage`, `fetchMuseModels`, `isMuseChatModelId`, `prettifyMuseModelName`, `museModelReasoning`, `createMuseAdapterClass` | Provider Meta Muse Code: device-flow OIDC em `auth.meta.com` cunha chaves `LLM|` de ~24 h em `api.meta.ai/muse-code/key`; modo API key (pay-as-you-go) com sentinel; quota 5 h + semanal. |
| `muse-wire.js` | `MUSE_API_VERSION`, `MUSE_CLIENT_RESTRICTED_CODE/MESSAGE`, `MUSE_COLLIDING_TOOL_NAMES`, `planMuseToolAliases`, `adaptMuseResponsesBody`, `createMuseSseTransform`, `isMuseClientAttestationDenied` | Regras puras do wire Responses da Meta: renomeia tools colidentes com builtins (`client_*`), força `tool_choice:auto`/`max_output_tokens>=16`, adiciona `reasoning.encrypted_content`, repara `arguments` vazios. |

### Provedores agregadores (Providers)

| Arquivo | Função |
|---|---|
| `aggregator-adapter.js` | Ciclo comum dos catálogos por conta, resolução de modelo e delegação para o protocolo de inferência. O protocolo (`aggregatorWire`) é preservado pelo cache de catálogo. |
| `commandcode-provider.js` | Cadastro de chave e autorização local do CommandCode, catálogo público `?view=client`, cotas privadas e inferência via protocolo anunciado pelo gateway. Níveis de reasoning só de `reasoningEfforts`; o wire recebe o nível escolhido só se a linha o anunciou (`commandCodeReasoning`, `commandCodeWireEffort`). |
| `commandcode-login.js` | Listener loopback real do login (`POST /callback` em `127.0.0.1`, `Host`/`Origin https://commandcode.ai`/`state`/corpo 10 KB/one-use, fecha em todo caminho; `CommandCodeLoginListener`, `createCommandCodeLoginState`). Sem validação/persistência: o host controla, valida via whoami e persiste após `waitResult()`. |
| `opencode-provider.js` | Go (assinatura) e Zen (por uso). Modelos incluem a modalidade de cobrança no ID, antes da formação dos pools; cotas da assinatura são exclusivas do Go. Níveis de reasoning só de `capabilities.reasoning.effort`; um booleano sem lista não publica dropdown (`openCodeReasoning`, `openCodeWireEffort`). |

As rotas LLM `spig-commandcode` e `spig-opencode` são distintas das rotas dos plugins de referência. O store/RPC usa `commandcode` e `opencode`.

### 3.3 Antigravity (CLI/ACP)

| Arquivo | Exports | Função |
|---|---|---|
| `antigravity-acp-client.js` | `VERIFIED_CLI_VERSIONS` (`1.5.17`,`1.5.18`), `isSupportedCliVersion`, `ACP_DENIED_ANSWER`, `createAcpClient` | Sessão ACP sobre o CLI, gate de versão e sandbox `--cli_dir_name=spig-acp` em modo `default` fail-closed. |
| `antigravity-acp-transport.js` | `createAcpTransport` | Transporte ACP por workspace com `closeLive`/`disposeAll` e fallback só antes do 1º chunk. |
| `antigravity-cli-local.js` | `MAX_AGY_PROMPT_BYTES` (180k), `AGY_PROMPT_TOO_LARGE`, `AGY_PROMPT_OVERHEAD_BYTES`, setters `setAgyTransport/RouteFix/PromptGuard/ToolBridge` + `onAgyTransportChange`, `agyBridgeReserveBytes`, `agyBridgeFor`, `createAgy`, `runAgy`, `listAgyModels`, `readAgyVersion`, `readAgyUsage`, `buildPrompt/renderPrompt/finalPrompt/renderMeasuredPrompt/splitPrompt/estimateMessageBytes`, `classifyFailure`, `parseModels/parseUsage`, `AgyCliError`, `activeRequestStart`, `safeToolCuts`, `isExplicitUserRequest`, `agyDebugEnabled/debugLog` | Núcleo do transporte `stream-json`: spawn, montagem/medição do prompt em bytes, classificação de falha e toggles. |
| `antigravity-cli-adapter.js` | `CLI_CONTEXT_WINDOW` (1 048 576), `CLI_DEFAULT_MAX_TOKENS` (32 768), `streamCliResult`, `createCliAdapter` | Adapta o CLI ao contrato `LlmAdapter`. |
| `antigravity-cli-catalog.js` | `groupCliModels`, `pickCliModel` | Agrupa variantes e escolhe o wire id por effort. |
| `antigravity-cli-recovery.js` | `activeTailStart`, `surfaceBytes`, `chooseCompactionRange`, `compactHistoryForAgy`, `installAgyOverflowRecovery`, `installAdapterRecovery` | Compactação oldest-first quando o prompt estoura o teto; instalada pelo registro do adapter. |
| `antigravity-budget.js` | `AGY_TEXT_LIMITS {acp:150_000,'stream-json':180_000}`, `utf8Bytes`, `measureAgyText` | Tetos em bytes UTF-8 do texto final (não tokens). |
| `antigravity-budget-metrics.js` | `createRequestCorrelation`, `beginBudgetOperation`, `note/takeBudgetOverflow`, `armBudgetRetry`, `AGY_BUDGET_STAGES/OUTCOMES/REASON_CODES`, `noopBudget`, `emitAgyBudget` | Correlação por operação lógica + vocabulário do evento `agy-budget`. |
| `antigravity-budget-event.js` | `safeBudgetEvent` | Sanitiza (allowlist) o evento de budget antes do journal. |
| `antigravity-timeouts.js` | `ANTIGRAVITY_TIMEOUTS`, `formatTimeoutDiagnostic` | Fonte única de timeouts (startup/aux/ACP/CLI). |
| `antigravity-context-delivery.js` | `deliverAcpContext` | Entrega incremental de contexto ao ACP dentro do teto, arquivando `.md`. |
| `antigravity-tool-bridge.js` | `bridgeTag`, `forgetBridgeTag`, `shouldBridge`, `DEFAULT_CATALOG_MAX_BYTES` (32k), `serializeToolsCompact`, `bridgeHeader`, `parseToolBridgeOutput`, `noteInvalidCalls`, `answerChunks`, `canonicalAnswer`, `invalidCallFeedback`, `deniedNativeToolFeedback` | Tool calling DSH ↔ `agy` por blocos taggeados (módulo puro, sem I/O). |
| `antigravity-model-id.js` | `antigravityModelId`, `sameAntigravityModel`, `ANTIGRAVITY_QUOTA_SCOPES`, `antigravityQuotaScope/Applies` | Normaliza ids (remove sufixo de effort) e mapeia escopo de quota. |

### 3.4 Providers HTTP

| Arquivo | Exports | Função |
|---|---|---|
| `providers/codex.js` | `CODEX_CLIENT_ID`, `CODEX_*_URL`, `codexFlow`, `exchange/refreshCodex`, `CodexAdapter`, `fetchCodexModels/Usage/ResetCredits`, `consumeCodexResetCredit`, `codexCreditBalance`, `reconcileResponsesToolCalls`, `codexWireEffort`, `codexRequestBody`, `CODEX_FAST_SERVICE_TIER` | ChatGPT/Codex via OAuth (`auth.openai.com`) + Responses; Speed Fast = service tier `priority`. |
| `providers/claude.js` | `CLAUDE_CLIENT_ID`, `CLAUDE_*_URL`, `claudeFlow`, `exchangeClaudeCode`, `refreshClaude`, `ClaudeAdapter`, `fetchClaudeModels/Usage`, `claudeRequestBody/Request`, `withThinkingBinding`, `CLAUDE_IMAGE_LIMIT`, `CLAUDE_CLI_FALLBACK_VERSION`, `detectClaudeVersion` | Claude Pro/Max via OAuth + Messages API com identidade Claude Code; suporta conta keychain. |
| `providers/grok.js` | `GROK_CLIENT_ID`, discover/API/billing, `grokFlow`, `exchange/refreshGrok`, `GrokAdapter`, `fetchGrokUsage/Models/CliCatalog`, `grokRequestBody`, `grokTierName` | Grok via OIDC `auth.x.ai` + Responses + billing em créditos. |
| `providers/copilot.js` | `COPILOT_CLIENT_ID`, device/code/token URLs, `copilotDeviceFlow`, `exchange/completeCopilotLogin`, `refreshCopilot`, `CopilotAdapter`, `copilotWireFor`, `copilotChat/ResponsesRequestBody`, `CopilotResponsesItemNormalizer` | Copilot via device-flow GitHub + token interno; dual wire chat/responses. |
| `providers/antigravity.js` | `ANTIGRAVITY_*_URL/SCOPES`, `resolveAntigravityOAuthConfig`, `AntigravityAdapter`, `antigravityFlow/Headers/BaseURL`, `fetchAntigravityModels/Usage`, `requestAntigravityContent` | Rota HTTP Antigravity (OAuth Google + envelope v1internal); hoje o uso real é CLI/ACP. |
| `providers/antigravity-oauth-client.js` | `ANTIGRAVITY_DEFAULT_CLIENT_ID/SECRET` (vazios) | Remove credenciais upstream; exige par via config/env. |
| `providers/antigravity-models.js` | `isAntigravityChatModel`, `groupAntigravityModels`, `selectAntigravityVariant` | Filtra não-chat e agrupa variantes por effort. |
| `providers/antigravity-usage.js` | `parseAntigravityQuotaSummary` | Normaliza janelas de quota por escopo. |
| `providers/accounts.js` | `DISCOVERY_TIMEOUT_MS`, `unionAccountCatalogs`, `AccountTokenManager` | Um token manager por conta; merge de catálogos multi-conta. |
| `providers/account-preferences.js` | `ACCOUNT_MODEL_PREFIX` (`~account:`), `accountModelId`, `parseAccountModelId`, `accountAllowsPool`, `AccountPreferencesAdapter` | Rotas `provider/conta/modelo` e filtro de pool. |
| `providers/catalog-store.js` | `modelsFilePath`, `sanitizeSnapshot`, `catalogStore`, `accountCatalogStore` | Cache em disco de catálogos (global + por conta). |
| `providers/catalog-refresh.js` | `CATALOG_REFRESH_INTERVAL_MS` (1 h), `startCatalogRefresh` | Loop horário não sobreposto de refresh. |
| `providers/claude-cli-version.js` / `codex-client-version.js` / `npm-cli-version.js` | `ClaudeCliVersionCache` / `CodexClientVersionCache` / `compareVersions`, `NpmCliVersionCache` | Lookup de versão do CLI local + npm. |
| `providers/codex-search.js` | `CODEX_SEARCH_PROVIDER_ID/URL/MODEL`, `CodexWebSearchProvider`, `normalizeCodexSearchResponse` | Provider `web_search` nativo do Codex. |
| `providers/common.js` | `validateModels`, `llmErrorFromFailure`, `httpLlmError`, `idleWatchdog`, `mapFetchFailure`, `OAuthEndpointError`, `TokenManager`, `withAbortSignal/Timeout`, `effortDisplayName`, `mergeReasoning`, `discoverAcrossAccounts`, `ModelCatalogCache`, `isMissingOrInvalidCredential`, `deterministicSessionId`, `DISCOVERY_TIMEOUT_MS/TTL_MS` | Infra compartilhada: erros HTTP, watchdog, token/catálogo. |
| `providers/rate-limit.js` | `DEFAULT_RATE_LIMIT_MAX_WAIT_MS` (2 min), `resetInstantFrom*`, `durationMs`, `resetFromFields`, `earliestReset`, `waitFromReset`, `rateLimitDiagnostics`, `resolveRateLimitWait`, `subscriptionRetryPolicy` | Extrai reset de 429 e aplica fail-fast. |
| `providers/replay.js` | `streamAccountWithReplay` | Replay de prefixo ao trocar de conta. |
| `providers/reset-redemption.js` | `ResetRedemption` | Resgate manual single-use de créditos Codex. |
| `providers/pool.js` | `PoolAdapter` | Multi-conta: união de catálogos, sticky por sessão, failover só antes do 1º chunk. |
| `providers/pool-family.js` | `poolKey`, `buildAccountPools` | Monta pools automáticos `provider/modelo` → membros. |
| `providers/pool-health.js` | `memberKey`, `accountKey`, `DEFAULT_QUOTA_COOLDOWN_MS` (5 min), `AUTH_COOLDOWN_MS` (24 h), `TRANSIENT_COOLDOWN_MS` (60 s), `classifyPoolFailure`, `PoolHealthRegistry` | Cooldowns por tipo de falha. |
| `providers/pool-usage.js` | `QUOTA_FULL_PERCENT` (95), `QUOTA_EXHAUSTED_PERCENT` (100), `USAGE_TTL_MS` (5 min), `PoolUsageTracker`, `codexCreditsFunded`, `normalizedWindowUrgency` | Score quota-aware por burn-rate. |
| `providers/image-pool.js` | `ImageAccountPool` | Pool de contas para `image_generate` (rotation do Codex). |

### 3.5 Tradução de protocolo

| Arquivo | Exports | Função |
|---|---|---|
| `translate/anthropic.js` | `toAnthropicMessages/System/Tools`, `assembleAnthropicMessages`, `markMessageCache`, `CACHE_BLOCK_STRIDE/BREAKPOINTS`, `sanitizeAnthropicToolId`, `AnthropicStreamTranslator`, `streamAnthropic` | harness ↔ Anthropic Messages (system-reminders, cache breakpoints, tool_search diferido). |
| `translate/chat-completions.js` | `toChatMessages/Tools`, `mapChatCompletionsUsage`, `ChatCompletionsStreamTranslator`, `streamChatCompletions` | harness ↔ OpenAI Chat Completions (Copilot). |
| `translate/responses.js` | `toResponsesInput/Tools`, `mapResponsesUsage`, `responsesFailure`, `ResponsesStreamTranslator`, `streamResponses` | harness ↔ OpenAI Responses (Codex/Grok/Muse). |
| `translate/sse.js` | `parseSse` | Parser SSE mínimo com `onActivity`. |
| `translate/resolved.js` | `withToolResultImages`, `IMAGE_OFFLOAD_REQUIRED`, `hostSupportsImageOffload`, `requiredImageOffloadCount`, `imageRequestTarget`, `offloadedImageAccess`, `resolveImages` | Imagens resolvidas antes do tradutor (offload via attachment store). |
| `translate/antigravity.js` | `toAntigravityTools/Contents/Request`, `mapAntigravityUsage`, `AntigravityStreamTranslator`, `streamAntigravity`, `parseAntigravityResponse` | harness ↔ Gemini CloudCode (v1internal). |
| `translate/antigravity-schema.js` | `antigravityToolParameters` | Converte JSON Schema ao dialeto Antigravity (resolve `$ref` locais). |
| `translate/antigravity-thinking.js` | `antigravityReasoning`, `antigravityThinking` | Mapeia effort → thinking budget por família. |
| `translate/antigravity-images.js` | `AntigravityOutputImages` | Persiste `inlineData` como attachments. |

### 3.6 Auth (multi-conta)

| Arquivo | Exports | Função |
|---|---|---|
| `auth/store.js` | `PROVIDER_IDS` (6), `accountKeyOf`, `resolveAccountKey`, `authFilePath`, `loadStore`, `listAccounts`, `get/save/deleteAccountSession`, `setDefaultAccount` | `auth.json` (0600): `{provider:{accounts,defaultAccount}}`, migra single→multi-conta. |
| `auth/rpc.js` | `SUBSCRIPTIONS_AUTH_PREFIX`, `SUBSCRIPTIONS_AUTH_ENDPOINTS` (21), `registerAuthRpc`, `BadRequest`, `normalizeServerResult` | Endpoints `subscriptions-auth.*`: `providerSettings`, `setProviderSettings`, `status`, `statusAccounts`, `login`, `manual`, `cancel`, `logout`, `setDefault`, `usage`, `image`, `video`, `prepareReset`, `consumeReset`, `speed`, `setSpeed`, `proxyGet/Set/Test`, `modelDefaults`, `setModelDefault`. |
| `auth/oauth-flow.js` | `DEFAULT_FLOW_TIMEOUT_MS` (180 s), `OAuthFlowManager` | Authorization-code com loopback duplo (127.0.0.1 + ::1). |
| `auth/device-flow.js` | `DeviceFlowManager` | Device-authorization RFC 8628 com polling (Copilot, Muse). |
| `auth/jwt.js` | `decodeJwtPayload` | Lê claims sem verificar assinatura. |
| `auth/pkce.js` | `base64url`, `createPkce`, `randomToken`, `randomHex` | PKCE S256 + tokens. |
| `auth/claude-code-creds.js` | `readClaudeCodeCredentials`, `writeBackClaudeCodeCredentials`, `refreshClaudeSynced` | Ponte com credenciais do Claude Code (keychain). |

### 3.7 Tools

| Arquivo | Exports | Função |
|---|---|---|
| `tools/registration.js` | `TOOL_ALIASES`, `registerWithAlias` | Registra no nome canônico com alias `dsh_subscriptions_*` em colisão. |
| `tools/image-generate.js` | `imagesDirectory`, `sniffImageMediaType`, `buildImageGenerateBody/GrokBody`, `parseImageGenerateResponse`, `createImageGenerateTool` | Tool `image_generate`: Codex (`gpt-image-2`) com fallback Grok (`grok-imagine-image-2.0`). |
| `tools/video-generate.js` | `videosDirectory`, `videoStatusUrl`, `buildVideoGenerateBody`, `parseVideoStart/StatusResponse`, `createVideoGenerateTool` | Tool `video_generate`: Grok, submit → poll (3 s / 10 min) → MP4. |
| `tools/x-search.js` | `X_SEARCH_URL/MODEL`, `buildXSearchRequest`, `parseXSearchResponse`, `createXSearchTool` | Tool `x_search` via Responses da xAI. |

### 3.8 Client (Settings/aba Subscriptions)

| Arquivo | Exports | Função |
|---|---|---|
| `client/index.js` | `inject`, `apply` | Monta: aba/seção de Settings, ícone da nav, toolviews `image_generate`/`video_generate`, `SpeedSelect` em `conversation.input.right`, badge de quota em `conversation.composer.dock`, comando `/fast`; dicionários `en`/`zh`. |
| `client/SubscriptionsSection.js` | `sortedSubscriptionProviders`, `ClientVersionTag`, `usageBarColor`, `deriveModelDefaultsView`, `shouldFetchModelDefaults`, `modelDefaultsSignature`, `SubscriptionsSection` | Página: abas na ordem fixa, card por provider (status, login/logout, contas, uso, default-effort, reset Codex), rodapé com display do badge + card de proxy; tema por tokens `--dsw-alias-*`. |
| `client/SubscriptionTabs.js` | `SubscriptionTabs` | Tablist com scroll e foco. |
| `client/SubscriptionUsageBadge.js` | `usageBadgeIcon`, `accountHasSpendableCredits`, `windowLabel`, `prioritizeWindows`, `previewWindows`, `AccountWindows`, `CodexExhaustionNotice`, `SubscriptionUsageBadge`, `pinnedAccount` | Pill de quota + painel multiconta. |
| `client/SpeedSelect.js` | `createSpeedLoader/Setter`, `SpeedSelect` | Toggle Standard/Fast. |
| `client/ProviderAccountManager.js` / `ProviderModelEditor.js` / `ProviderActionIcon.js` / `ProviderRefreshButton.js` / `SettingHelp.js` / `SubscriptionNavIcon.js` | componentes | Diálogo de contas, editor de modelos/effort, ícone de ação, refresh de catálogo, ajuda, ícone da nav. |
| `client/AntigravityQuotaSummary.js` / `ImageGallery.js` / `ImageGenerateToolview.js` / `VideoGenerateToolview.js` | `AntigravityQuotaSummary`, `MessageImage`/`ImageGallery`, `createImageLoader`, `createVideoLoader` | Quotas Google por escopo e toolviews de mídia. |
| `client/quota-display.js` / `usage-cache.js` / `usage-window-filter.js` / `usage-badge-preferences.js` / `use-badge-position.js` | `quotaPercent`, `formatCreditBalance`, `quotaIsStale`, `useQuotaClock`, `UsageFreshness`; `read/publish/failUsage`, `subscribeUsage`; `visibleUsageWindows`; `read/set/subscribeUsageBadgeMode/QuotaDisplayMode`; `useBadgePosition` | Formatação de quota, cache em memória, filtro de janelas, preferências do badge e posicionamento do popover. |
| `client/subscriptions-rpc.js` / `model-filter.js` / `account-preferences.js` / `display-name-events.js` / `fast-command.js` / `host-icons.js` / `media-arguments.js` / `reset-action.js` / `provider-settings-styles.js` / `locales.js` | `SubscriptionsAuthError`, `callSubscriptionsAuth`; `modelListState`, `modelEditorState`; drafts de conta; `notifyDisplayNameChange`; `fastCommandDescription`; `hostIcon`; `mediaArguments`; `resetActionBlock`; CSS escopado; `en`/`zh` | Suporte de UI/RPC do componente. |

## 4. Thinking Provider — `src/components/thinking-provider.js` + `components/thinking-provider/lib/`

`defaultEnabled:true`; `inject ["settings","timer"]`; legados `spig-dsh-thinking-provider`, `@hytime/dsh-thinking-effort`. Monta 4 forks: `core` (níveis/slider), `opencode` (header), `compaction` (política nativa), `migration` (namespace legado).

| Arquivo | Exports | Função |
|---|---|---|
| `lib/index.js` | `apply`, `inject`, `name`, `Config` | Núcleo: watcher de settings que auto-preenche níveis de thinking por modelo (até 5 passes) e grava o marcador `$DSH_HOME/thinking-effort-loaded.json`. |
| `lib/client.js` (~471 KB, bundle) | `Slider`, `mountSelectorLocale`, `apply` | UI do seletor no chat + painel de settings (bundle gerado). |
| `lib/entries/opencode.js` | header `x-opencode-session`, avaliador de expressões | Anexa header de sessão por modelo e interpreta modos de formato. |
| `lib/entries/compaction.js` | `policyForModel`, `DEFAULT_THRESHOLD_RATIO` (0.6), `RETAIN` (0.16) | Compactação nativa aninhada abaixo do backend oficial (0.8) via `agentPresets.serviceFor`. |
| `lib/entries/migration.js` | `LEGACY_DECISIONS` (`migrate`/`dismiss`/`scan`), resultados `applied/dismissed/nothing-pending/failed` | Escaneia e migra documentos legados pela própria seção de settings. |
| `lib/entries/composer.js` / `settings.js` | `apply(){}` (noop) | Só declaram assentos toggláveis. |
| `lib/entries/subagent.js` | `readSubagentEffort`, `effortFromUserLayer`, `STANDARD_LEVELS` | Compat de leitura de effort; a delegação real mora em `subagent-selection`. |
| `lib/src-Cwr6N05S.js` | guards, schemas, leitura de settings | Chunk compartilhado pelos dois bundles. |
| `lib/opencode-session-KAA2P7O4.js` | `OPENCODE_SESSION_NAMESPACE/HEADER`, `isOpenCodeSessionEnabled` | Flag do header OpenCode por provider/modelo. |
| `lib/types-B5KklnpI.js` | `isProviderProfile`, `isAgentRequestConfig` | Type-guards triviais. |
| `lib/vendor-deps.js` | `z` (schemastery), `parse` (yaml) | Shim de `createRequire` sob `link:` do pnpm. |
| `locale/` (raiz + `entries/*`) | `en`, `ja`, `ko`, `zh` | Metadados localizados dos assentos. |
| RPC | — | Nenhuma rota `/api`; canal é a seção de settings + evento `settings/document-updated`. |

## 5. Subagent Selection — `src/components/subagent-selection/`

`defaultEnabled:true`, `settingsSectionId:"spig-subagent-selection"`, `inject ["subagents","llm","agents","agentPresets","connection"]`.

| Arquivo | Exports | Função |
|---|---|---|
| `subagent-selection/store.js` | `normalizeSelection`, `SubagentSelectionStore` | JSON v1 `{version, sessions[], fallbacks?, global?, globalFallback?}` com `{provider,model,reasoningEffort?}`; global `null` = herdar do chat; escrita atômica 0600 serializada. |
| `subagent-selection/runtime.js` | `SubagentSelectionError`, `installSubagentSelection(ctx,{store,admissionTimeoutMs=8000})` | Intercepta `startActivation` (`spawn`/`fork`): candidatos dedup **sessão → reserva → global → reserva global**, valida (`listModels` + `prepareCall`), injeta `agentOptions`, fixa em `agent/created` e revalida a raiz. |
| `subagent-selection/rpc.js` | `registerSubagentSelectionRpc(ctx, connection, {view,change})` | `POST /api/spig-subagent.get` (`{sessionId?}`/`{scope:"global"}`) e `.set` (`{sessionId?, selection|null, role?:"fallback", scope?:"global"}`); ambos owner-only. |
| `subagent-selection/bridge.js` | `name` (`spig-subagent-routing-bridge`), `apply` | Fachada isolada dos presets: `provide('subagents')` delegando ao `spigSubagentSelection.bridge` (ou ao nativo), com `spigSubagentRouting:true`. |
| `src/client/subagent-selection-client.js` | `createSubagentSelectionClient()`, `createDraftStore`, `sliderDirectory`, `nativePickerSelection`, `unavailableSelection`, `Section`, `mountLocales` | Aba Subagent: abas Sessão/Global, papéis principal+reserva, **drafts** aplicados só no Save (`data-spig-subagent-save/discard`), `Slider` ou `ModelSelect`. |
| `src/client/native-model-picker.js` | `createNativeModelPicker` → `{ModelSelect, modelPickerCss, modelPickerLocales}` | Seletor oficial vendored (`0.2.2-rc.5`, SHA fixo no header). |
| `scripts/vendor-native-model-picker.cjs` | pin de versão + `--check` | Gera o vendored a partir do DSH instalado; build normal não lê o ASAR. |

Regra de UI: Thinking ativo → `Slider`; Thinking off → `ModelSelect` nativo; a seleção salva sobrevive à troca, só o renderer muda. Composer nunca é lido nem escrito.

## 6. Session Search — `src/components/session-search*` + `src/client/search-*`

`defaultEnabled:false`, `inject ['sessionQuery','connection','loader']`. Busca exata, read-only, sem índice e sem escrita.

| Arquivo | Exports | Função |
|---|---|---|
| `session-search/scan.js` | `SCAN_SESSION_DEFAULT/MAX_LIMIT` (20/100), `SCAN_GLOBAL_DEFAULT/MAX_LIMIT` (20/50), `SCAN_GLOBAL_MAX_IDS` (200), `SCAN_SNIPPET_CHARS` (240), `SCAN_YIELD_EVERY_BLOCKS`, `SearchError`, `normalizeTerm`, `parseSearchUnits`, `compileTermPattern`, `compileSearchQuery`, `requestFingerprint`, `encode/decodeCursor`, `excerpt`, `scanSessionRecords` | Scanner puro: AND literal, `"frase"` exata, snippet 240 chars, cursor opaco e deadline. |
| `session-search/runtime.js` | `SCAN_TIME_BUDGET_MS` (1500), `SCAN_GLOBAL_MAX_SESSIONS_PER_CALL` (25), `SEARCH_QUERY_VERSION` (2), `fingerprintSessionRequest`, `fingerprintGlobalRequest`, `recordsFromObservation`, `createSessionSearchHost`, `installSessionSearch` | Host read-only via `observeSession`/`filterSessions` (`projectionMode:'none'`); oculta ids de trash **e Safe** antes de abrir corpo; inclui subagentes `delegationDepth=1`. |
| `session-search/rpc.js` | `SCAN_SESSION_METHOD`, `SCAN_GLOBAL_METHOD`, `registerSessionSearchRpc` | `spig-search.scanSession {sessionId,term,limit≤100,cursor?}` e `.scanGlobal {ids≤200,term,limit≤50,cursor?}`; owner-only. |
| `src/client/session-search-client.js` | `createSearchHandoff`, `createSessionSearchClient` | Lazy: monta driver+find+global; abre sessão via `uiWorkspace` e entrega o termo ao find. |
| `src/client/search-driver.js` | `createSearchDriver` → `{scanSession, scanGlobal}`, `consumeSearchPages` | Transporte RPC com paginação (lotes de 200 ids no global). |
| `src/client/search-find.js` | `createSearchFind` → `{open, dispose}` | Find in-session nos slots nativos (`header.utilities`, `shell.overlay`); navega por `loadThrough` + `CSS.highlights`. |
| `src/client/search-find-view.js` | `createSearchFindView` → `{Trigger, Panel}` | Só apresentação (contador, status, excerpt, atalhos). |
| `src/client/search-global.js` | `createSearchGlobal`, `dispose.controller` (`submit,setTerm,open,focus,refresh,getState`) | Busca global em DOM imperativo na sidebar: títulos ao digitar, conteúdo só no Enter; abre hit via `openFind`. |

## 7. Archive Manager — `src/components/archive-manager*`

`defaultEnabled:false`, `inject ['workspaceRegistry','sessionQuery','connection','loader']`. Lixeira simulada + **Safe**; DSH 0.2.2 não tem delete físico.

| Arquivo | Exports | Função |
|---|---|---|
| `archive-manager/catalog.js` | `ALL_PROJECTS_ID` (`__all__`), `UNASSIGNED_PROJECT_ID`, `LIST_DEFAULT_LIMIT` (50), `LIST_MAX_LIMIT` (200), `createArchiveCatalog` | Catálogo read-only por projeto via `workspaceRegistry` + `sessionQuery` (só metadados), escondendo trash+Safe. |
| `archive-manager/search.js` | `ARCHIVE_SEARCH_DEFAULT/MAX_LIMIT` (20/50), `ARCHIVE_SEARCH_TIME_BUDGET_MS` (1500), `ARCHIVE_SEARCH_MAX_SESSIONS_PER_CALL` (25), `createArchiveSearch` | Full-text só no corpus arquivado (reusa o scanner do session-search). |
| `archive-manager/runtime.js` | `createArchiveManagerHost`, `installArchiveManager` | Compõe catalog+search+`TrashStore`: `capabilities` (`mode:'simulated-trash'`, `physicalDeleteSupported:false`, `canSafe`), fluxo trash/restore/purge e Safe (`moveToSafe`, `safeToArchive`, `safeUnarchive` desarquiva antes de soltar). |
| `archive-manager/rpc.js` | `ARCHIVE_METHODS` (15), `registerArchiveManagerRpc` | `spig-archive.*`: `capabilities`, `projects`, `listArchived`, `searchArchived`, `listTrash`, `trash`, `trashAll`, `restore`, `preparePurge`, `confirmPurge`, `unarchive`, `listSafe`, `moveToSafe`, `safeToArchive`, `safeUnarchive`; **todos** owner-only. |
| `src/client/archive-manager-client.js` | `createArchiveManagerClient`, `ArchiveManagerPanel` | Abas Archived/Trash/Safe, busca por projeto, seleção em lote, undo do trash, purge em 2 fases (`preparePurge → confirmPurge`). |

## 8. General Configs — `src/components/general-configs*`

`defaultEnabled:true`, `generalApiVersion: 2` (marcador consumido pelo `spig-dsh-supervisor`), `inject []`, `settingsSectionId:"spig-toolkit"`.

| Arquivo | Exports | Função |
|---|---|---|
| `general-configs/store.js` | `DEFAULT_GENERAL_CONFIGS` (`sidebarBottom.settingsGear:false`), `defaultGeneralConfigsPath`, `GeneralConfigsStore` | JSON `{version,settings}` com allowlist de `sidebarBottom.settingsGear`; merge na fila + persist-then-publish. |
| `general-configs/rpc.js` | `GENERAL_RPC_PREFIX` (`spig-general.`), `GENERAL_RPC_ENDPOINTS` (`get`,`update`), `dispatchGeneralRpc`, `registerGeneralRpc` | `POST /api/spig-general.get/update` (sem gate owner). |
| `general-configs/compaction-model.js` | `COMPACTION_SCOPES`, `COMPACTION_EFFORTS`, `CompactionModelStore`, `installCompactionRouting`, `summaryChunkBudget` | **Legado**: nenhum import produtivo em `src/`; só `test/compaction-model.test.mjs`, `scripts/check.mjs` e docs. |
| `src/client/general-configs-client.js` | `createGeneralConfigsClient` → `{name,inject,mountInToolkit,apply}` | Só a engrenagem: registro único em `settings.launcher` com `priority:-100` (sombreia o AccountMenu nativo). Sem página e sem toggle; a preferência `settingsGear` segue no store/RPC mas a UI não a consulta. |

## 9. Compaction Selector — `src/components/compaction-selector*`

`defaultEnabled:true`, `settingsSectionId:"spig-compaction-selector"`, `inject []`. Dono exclusivo da escolha do resumidor; sem escolha salva vale o modelo da conversa + teto do CLI.

| Arquivo | Exports | Função |
|---|---|---|
| `compaction-selector/store.js` | `COMPACTION_EFFORTS` (7: `default,off,low,medium,high,xhigh,max`), `isCompactionEffortId`, `COMPACTION_SCOPES` (`all`,`antigravity`), `defaultCompactionSelectorPath`, `legacyToolkitCompactionPath`, `legacySubscriptionsCompactionPath`, `validateSelection`, `migrateLegacySelection`, `migrateOnce`, `CompactionSelectorStore` | `{primary{provider,model,effort?}, fallback?, scope, useAntigravity?}` em `compaction-selector.json`; migra os 2 legados **uma vez** (tombstone `null` impede reimport). |
| `compaction-selector/routing.js` | `RESOLVE_TIMEOUT_MS` (8 s, re-export), `STREAM_TIMEOUT_MS` (120 s), `MAX_ATTEMPT_BYTES` (4 MB), `AGY_RESERVE_BUDGET_BYTES`, `installCompactionRouting`, `summaryChunkBudget` | Hook em `llm/stream` só `purpose=compaction`: primary → fallback → sessão, com `non-shrinking`, timeouts e troca de modelo rastreada. |
| `compaction-selector/rpc.js` | `COMPACTION_RPC_PREFIX` (`spig-compaction.`), `COMPACTION_RPC_ENDPOINTS` (`get`,`set`,`notices`), `dispatchCompactionRpc`, `registerCompactionRpc` | `get {includeCatalog?}` → `{selection,providers,efforts}`; `set {value|null,...}` (só `{value:null}` limpa; revalida só a rota alterada); `notices {sessionId}`; **só `set` exige owner**. |
| `compaction-selector/notices.js` | `createNoticeBoard({limit=10,maxSessions=50})` | Board em memória por sessão: `{at,outcome,reasonCode?,model?,failedAttempts?,sessionEqualsPrimary?}`; nada de prompt/erro. |
| `compaction-selector/outcome-event.js` | `safeCompactionOutcomeEvent` | Sanitiza o evento de journal (`outcome` + `reasonCode` allowlist). |
| `src/client/compaction-selector-client.js` | `createCompactionSelectorClient`, `createCompactionSelectorController`, `createNoticeSource`, `parseSelectionView`, `buildSetPayload`, `chatLineForSession`, `Section`, `ChatNoticeLine`, `CompactionChatNotice` | Aba Compaction (primary+fallback via `SettingsPicker`, escopo, `useAntigravity`) e linha no `turnTail` (`compaction-notice`) via notices aguardando `compaction/end`. |
| `src/components/route-attempt.js` | `RESOLVE_TIMEOUT_MS` (8000), `declaresReasoningEffort`, `linkedController`, `awaitWithAbort` | Deadline de resolução + abort ligado, compartilhado por `compaction-selector/routing.js` e `subagent-selection/runtime.js`. |

## 10. Core — `src/core/`

| Arquivo | Exports | Função |
|---|---|---|
| `registry.js` | `createComponentRegistry(components)` → `{list,get,has,defaults}` | Registro puro; valida id único e deriva defaults de `defaultEnabled !== false`. |
| `state-store.js` | `ComponentStateStore`, `defaultStatePath` | `components.json` (`{version,components}`), persist-then-publish com tmp+rename; ignora versão mais nova. |
| `lifecycle.js` | `ToolkitComponentManager` (`mountEnabled`, `setEnabled`, `status`, `statusOf`, `subscribe`, `disposeAll`) | Monta cada componente em fork Cordis isolado, cacheia conflito, serializa mudanças, emite snapshot (revision) e classifica estado `disabled/conflict/failed/active/waiting`. |
| `conflict-detector.js` | `detectLegacyConflict(ctx, component)` | Bloqueia mount duplicado se um plugin legado de `legacyPluginNames` estiver ativo. |
| `rpc.js` | `TOOLKIT_RPC_PREFIX`, `TOOLKIT_RPC_ENDPOINTS` (`status`,`setComponent`), `dispatchToolkitRpc`, `registerToolkitRpc` | `POST /api/spig-toolkit.status|setComponent` + `GET /api/spig-toolkit.events` (SSE), no envelope `client-request/rpcId`. |
| `trash-registry.js` | `TRASH_FORMAT`, `PURGE_TOKEN_TTL_MS` (2 min), `TrashError`, `defaultTrashPath`, `defaultSafePath`, `readHiddenSessionIds`, `TrashStore` | Backing store de **Trash e Safe**: `archive-trash.json`/`archive-safe.json`, append-only, sem apagar bytes; cache por mtime; Safe recusa `preparePurge`/`confirmPurge`. |
| `build-identity.js` | `computeBuildIdentity`, `compareBuildIdentity`, `getDefaultBuildIdentity` | SHA-256 (16 hex) de `package.json` + `lib/index.js` + patches + `src/**` + `components/**`, excluindo `lib/client.js` (evita hash circular). |

## 11. Scripts, locale, docs, testes, CI

| Arquivo | Função |
|---|---|
| `scripts/build.mjs` (`buildClientBundle`) | Gera `lib/client.js` de 9 entradas (`subscriptions`, `thinking-provider`, `native-model-picker`, `settings-picker`, `subagent-selection`, `session-search`+4 partes, `compaction-selector`, `general-configs`, `archive-manager`); normaliza LF; `--check` compara byte a byte. |
| `scripts/check.mjs` | `node --check` em `lib/src/scripts/components` + import dos módulos de rota + paridade `lib/client.js` × build. |
| `scripts/run-tests.mjs` | Wrapper `node --test`: todos os `test/*.test.mjs`, arquivos focados, ou gate `DSH_STRICT_INTEGRATION=1` (rejeita skip/TODO). |
| `scripts/strict-integration.mjs` + `strict-integration-reporter.mjs` | Roda testes dentro do DSH instalado (Electron via ASAR) e reporta TAP por arquivo. |
| `scripts/diagnose-antigravity.mjs` + `antigravity-live-parity.mjs` | Resumo read-only do journal + fingerprints; `--check-live` → `0` paridade, `1` drift, `2` unknown/inativo. |
| `scripts/subagent-presets.mjs` (`adaptPreset`) | Regenera/valida `subagent-presets.patch.yml` a partir do `dsh-web-app` instalado (`--check`). |
| `scripts/verify-release.mjs` (`verifyReleaseTarball`) | Valida tgz: `package.json`, `lib/client.js` e identidade host×client. |
| `scripts/install-hooks.mjs` | `core.hooksPath=.githooks` (com `GIT_CONFIG_COUNT=0`). |
| `locale/en.json`, `pt-BR.json` | Só `meta {title,description,detail}`; i18n de UI fica nos bundles. |
| `.githooks/pre-commit` | Roda `npm run check` + `npm test`; falha bloqueia o commit. |
| `.github/workflows/check.yml` | `check` + `test` em `ubuntu-latest`, Node 24, `DSH_STRICT_INTEGRATION=0` (não é o gate de release). |
| `docs/` (9 `.md` + 1 `.txt`) | `ARCHITECTURE.md` (layout/fonte da verdade), `SUBAGENT-MODEL-DESIGN.md` (rota de subagentes), `RODADAS-SELETORES-FALLBACK.md` (decisão/evidências/prompts), `COMPACTION-SELECTOR-DESIGN.md`, `SESSION-SEARCH.md`, `archive-manager-design.md`, `MAPA-GERAL-SPIG-DSH-TOOLKIT.md` (mapa antigo), 2 prompts de aceite, `RELATORIO-COMPACTION-SELECTOR.txt`. |
| `test/` (70 arquivos) | toolkit/core 6 · subagent 8 · antigravity 21 · compaction 7 · search 16 · archive 6 · thinking 2 · general 1 · provider-settings 2 · muse 1. |

## 12. Cola rápida — RPCs e JSONs

| Área | RPCs | Persistência |
|---|---|---|
| Toolkit | `POST /api/spig-toolkit.status`, `.setComponent`, `GET .events` (SSE) | `plugins/spig-dsh-toolkit/components.json` |
| Subscriptions | 21 endpoints `/api/subscriptions-auth.*` | `plugins/subscriptions/auth.json` (0600), `proxy.json`, `models.json`, `model-defaults.json`, `model-speeds.json`, `provider-settings.json`, `subscriptions-lifecycle.log` |
| Subagentes | `POST /api/spig-subagent.get/set` (owner; `scope:global`, `role:fallback`) | `plugins/spig-dsh-toolkit/subagent-model-selection.json` (0600) |
| Busca | `spig-search.scanSession`, `spig-search.scanGlobal` (owner) | nada (cursores stateless) |
| Archive | 15 métodos `spig-archive.*` (owner) | `archive-trash.json` + `archive-safe.json` (só hide; purge marca `purged`) |
| General | `POST /api/spig-general.get/update` | `general-configs.json` |
| Compaction | `POST /api/spig-compaction.get/set/notices` (só `set` owner) | `compaction-selector.json` (legados migrados 1×) |

## 13. Regras operacionais

- Gates antes de todo commit: `npm run check && npm test`; nunca `--no-verify`/`--force`.
- Gate de release: `DSH_STRICT_INTEGRATION=1` com o DSH instalado (`DSH_INSTALL_DIR`, `DSH_NODE_EXECUTABLE`), sem skips.
- `npm run build` regenera só `lib/client.js`; o host carrega `src/` e `components/*/lib/` direto.
- Diagnóstico Antigravity: `node scripts/diagnose-antigravity.mjs [sessão] [--check-live]` (não vaza prompt/credencial).
- `components/subscriptions/lib/index.js` e `client.js` são bundles versionados (regiões `//#region src/...`), com módulos irmãos extraídos; editar aqui é a fonte primária neste repo.
