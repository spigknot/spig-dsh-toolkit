# MAPA-TOOLKIT — spig-dsh-toolkit

> Mapa objetivo do plugin e dos 10 componentes: **rotas por tarefa no topo** (§ Rotas) e inventário arquivo→função por área detalhado por componente.
> Fonte da verdade arquitetural: `AGENTS.md` + `docs/ARCHITECTURE.md`. Este mapa é o **operacional** (onde ir primeiro, com prova); [mapa geral](docs/MAPA-GERAL-SPIG-DSH-TOOLKIT.md) é o **histórico** de integração (`main` + ramo do seletor de compactação) — consulta arqueológica, não roteador.
> Manutenção: `npm run check` verifica inventário, rotas e espelho. Para sincronizar apenas o bloco curado do `AGENTS.md`, use `node scripts/code-map.mjs --sync`.

## Rotas por tarefa

| id | Pedido / sinônimos | Primeiro arquivo | Prova / guia |
|---|---|---|---|
| provider-add | novo provider, adapter LLM, rota nova, catálogo de modelos, custo por uso | [aggregator-adapter.js](components/subscriptions/lib/aggregator-adapter.js) | [aggregators-runtime.test.mjs](test/aggregators-runtime.test.mjs) |
| wire-translate | corpo de requisição, Responses, Chat, Messages, call_id, replayState, prompt_cache_key | [responses.js](components/subscriptions/lib/translate/responses.js) | [SUBSCRIPTIONS-RESPONSES-CONTRACT.md](docs/SUBSCRIPTIONS-RESPONSES-CONTRACT.md) |
| antigravity-cli | CLI, ACP, versão do CLI, sandbox, stream-json, prompt em bytes | [antigravity-cli-local.js](components/subscriptions/lib/antigravity-cli-local.js) | [antigravity-cli-local.test.mjs](test/antigravity-cli-local.test.mjs) |
| antigravity-budget | orçamento, quota, journal, log rotativo, fingerprint de código | [antigravity-budget.js](components/subscriptions/lib/antigravity-budget.js) | [diagnose-antigravity.mjs](scripts/diagnose-antigravity.mjs) |
| auth-conta | login, logout, multi-conta, device flow, token, credencial, sentinel | [accounts.js](components/subscriptions/lib/providers/accounts.js) | [commandcode-login.test.mjs](test/commandcode-login.test.mjs) |
| rotacao-contas | ordem das contas, arrastar, cota, trocar conta, limite de uso | [pool-family.js](components/subscriptions/lib/providers/pool-family.js) | [aggregators-runtime.test.mjs](test/aggregators-runtime.test.mjs) |
| tools-provider | tool_use, tool bridge, toolviews, imagem, vídeo | [antigravity-tool-bridge.js](components/subscriptions/lib/antigravity-tool-bridge.js) | [antigravity-tool-bridge.test.mjs](test/antigravity-tool-bridge.test.mjs) |
| settings-ui | aba, painel, engrenagem, sidebar, settings.section, ordem de abas | [toolkit-client.js](src/client/toolkit-client.js) | [toolkit-client-lifecycle.test.mjs](test/toolkit-client-lifecycle.test.mjs) |
| toggles-componentes | ligar, desligar, toggle, fork Cordis, conflito, RPC status, SSE | [lifecycle.js](src/core/lifecycle.js) | [toolkit.test.mjs](test/toolkit.test.mjs) |
| thinking-slider | Model Picker (antigo Thinking Provider), Thinking, slider, picker de modelo, esforço, overlay | [thinking-provider.js](src/components/thinking-provider.js) | [thinking-provider-overlay.test.mjs](test/thinking-provider-overlay.test.mjs) |
| delegacao-subagentes | subagente, delegação, spawn, fork, fallback de rota, herança global | [runtime.js](src/components/subagent-selection/runtime.js) | [subagent-selection.test.mjs](test/subagent-selection.test.mjs) |
| busca-sessoes | busca em sessões, scan, cursor, busca global, snippet, Contrato A | [runtime.js](src/components/session-search/runtime.js) | [search-contract-a-host.test.mjs](test/search-contract-a-host.test.mjs) |
| arquivadas-lixeira | arquivadas, lixeira, Trash, Safe, purge físico, órfãos, favoritas | [runtime.js](src/components/archive-manager/runtime.js) | [archive-manager-phase2.test.mjs](test/archive-manager-phase2.test.mjs) |
| preferencias-gerais | aba General, pequenas features, sidebar bottom, engrenagem de settings, lembrete da to-do list, general api | [general-configs.js](src/components/general-configs.js) | [general-configs-persistence.test.mjs](test/general-configs-persistence.test.mjs) |
| compactacao | resumidor, compactação, resumo, fallback de resumo, escopo | [routing.js](src/components/compaction-selector/routing.js) | [compaction-selector-routing.test.mjs](test/compaction-selector-routing.test.mjs) |
| recuperacao-antigravity | troca Neon → Astra, regiões, paginação, diagnóstico de pressão, limites, replay | [routing.js](src/components/compaction-selector/routing.js) | [guia](docs/ANTIGRAVITY-RECUPERABILIDADE.md) e [integração](test/agy-regional-dsh.test.mjs) |
| resposta-antigravity | resposta perdida, cópia pública, alegação de arquivo salvo | [antigravity-answer-backup.js](components/subscriptions/lib/antigravity-answer-backup.js) | [antigravity-answer-backup.test.mjs](test/antigravity-answer-backup.test.mjs) |
| mobile-ui | UI mobile, celular, touch, drawer, gestos, compressão nativa, apagar sessão, transferência de arquivos, download nativo | [runtime.js](src/components/mobile/runtime.js) | [mobile-host.test.mjs](test/mobile-host.test.mjs) |
| stt-ditado | microfone, ditado, STT, transcrição ao vivo, API key de voz, Spig STT | [stt-client.js](src/client/stt-client.js) | [stt-client.test.mjs](test/stt-client.test.mjs) e [design](docs/STT-DESIGN.md) |
| operations | SPIG Ops, eficiência opcional, spigOpsEfficiencyV1, métricas locais de eficiência | [service.js](src/components/operations/service.js) | [ops-efficiency-port.test.mjs](test/ops-efficiency-port.test.mjs) |
| operations-pwsh | SPIG Ops, PowerShell 7, proteção de pwsh no Windows, Microsoft Store | [powershell.js](src/components/operations/powershell.js) | [ops-powershell.test.mjs](test/ops-powershell.test.mjs) |
| build-bundle | build, bundle browser, lib/client.js, paridade, factories | [build.mjs](scripts/build.mjs) | [bundle-parity-contract.test.mjs](test/bundle-parity-contract.test.mjs) |
| gates-validacao | check, test, pre-commit, hook, release, strict integration | [strict-integration.mjs](scripts/strict-integration.mjs) | [check.mjs](scripts/check.mjs) |
| worktree-limpeza | worktree, node_modules, junction, symlink, remoção segura | [safe-worktree-remove.mjs](scripts/safe-worktree-remove.mjs) | [safe-worktree-remove.test.mjs](test/safe-worktree-remove.test.mjs) |
| mapa-ferramenta | mapa, rotas, cobertura, drift, code-map, bloco curado | [code-map.mjs](scripts/code-map.mjs) | [code-map.test.mjs](test/code-map.test.mjs) |

<!-- code-map:begin -->
Rotas por tarefa: [Rotas por tarefa](MAPA-TOOLKIT.md#rotas-por-tarefa).
1. Leia só o começo do mapa (primeiras 35 a 45 linhas): ali está a tabela de rotas.
2. Localize o `id` da rota e abra só o primeiro arquivo indicado, por faixa curta (o trecho com o símbolo).
3. Confirme o símbolo no código e a prova/teste citada na mesma linha.
4. Sem rota: busque o termo no mapa com `grep -n` (saída delimitada) e leia só a seção da área; nunca o arquivo inteiro nem varredura de `src/` e `components/`.
5. Estrutura mudou (arquivo, RPC, JSON)? Atualize o mapa, rode `node scripts/code-map.mjs --sync` e depois `npm run check`.
<!-- code-map:end -->

## Panorama — escala, camadas e divergências

- Escala: `src/` (host + clients) + `components/*/lib/` (runtimes encapsulados) + `scripts/` + `lib/` + `docs/` + `locale/` + manifests raiz. Fora do escopo 1 a 1 (com seção informativa própria): `*.d.ts` (sombras de tipos, §3) e `components/thinking-provider/locale/**` (pacote upstream, §4).
- Bundles e fonte primária (distinção que o gate de paridade impõe):
  - `lib/client.js` (raiz) é **artefato** de `scripts/build.mjs`: nunca editar; regenerar com `npm run build` e o `check` compara byte a byte.
  - `components/subscriptions/lib/index.js`, `components/subscriptions/lib/client.js` e `components/thinking-provider/lib/client.js` são **bundles versionados** (carregam regiões `//#region src/...` inline). Onde a lógica vive só na região, a região é a fonte primária e se edita ali.
  - Quando o módulo tem **irmão extraído** (`translate/*`, `providers/*`, `auth/*`, `client/*`, `antigravity-*.js`, `lifecycle-journal.js`), o irmão é a fonte e a cópia inline precisa manter **paridade**: `test/bundle-parity-contract.test.mjs` executa o código de dentro do bundle e falha se um lado só recebeu a correção. Região marcada `TOOLKIT DIVERGENCE` existe justamente por divergir do irmão e tem contrato próprio — não "sincronize" por reflexo.
  - Host carrega `src/` + `components/*/lib/` direto (sem build); só o browser passa por `npm run build`.
- Camadas: host (`lib/index.js` → descritores `src/components/*.js` → runtimes, cada componente num fork Cordis isolado) · browser (`lib/client.js` gerado; abas via `registerSettingsTab`, §2) · tooling (`scripts/`, gates `check` + `test` + `code-map`).
- Rotas RPC críticas: `subscriptions-auth.*` (31 no Host) · `spig-subagent.*` (3, owner) · `spig-search.*` (2, owner) · `spig-archive.*` (29, owner) · `spig-general.*` (2) · `spig-compaction.*` (3, só `set` owner) · `spig-toolkit.*` (2 + SSE) · Mobile: `POST /api/mobile-nav.session.delete` + `/api/dsha/files/{prepare,resolve,content,release}` (§10) · `spig-stt.*` (5, owner; §10.1). Cola rápida em §13.
- Divergências deliberadas: `general-configs/compaction-model.js` legado sem import produtivo; `COMMANDCODE_DEFAULT_MAX_TOKENS` exportada sem consumidor; `clampPromptCacheKey` exportada com cópias locais em Muse/OpenCode; `client/UsageBadgeDisplaySetting.js` em estilo JSX compilado (`jsx-runtime`), destoando do `h()` manual dos demais clients.

## Integridade e concorrência

[Decisões e critérios](docs/INTEGRIDADE-E-CONCORRENCIA.md). Regressões adicionais por área:

- Credenciais: `test/subscriptions-auth-cas.test.mjs` (verificação sob a fila de escrita). Streams: `test/translate-stream-errors-tools.test.mjs` (módulos e host empacotado).
- Thinking: `test/thinking-bug04-bug05.test.mjs` e `test/thinking-model-switch-dsh.test.mjs` (seleção de pré-passo antes do cabeçalho anterior; `thinkingProvider` explícito antes da seção legada).
- Arquivo: `test/archive-manager-delete-safety.test.mjs`, `test/archive-manager-pagination-client.test.mjs` e `test/archive-manager-trash-state-client.test.mjs` (reserva durável, Cofre, retomada e escopo). Busca interrompida: `test/search-driver.test.mjs` e `test/search-global.test.mjs`.
- Modelos: `test/subagent-addressed.test.mjs` (prazo e invalidação durável), `test/compaction-selector-host.test.mjs` (ordem e cancelamento), `test/compaction-recovery-plan.test.mjs` (histórico textual como dados).
- Persistência e estados: `test/toolkit.test.mjs`, `test/general-configs-persistence.test.mjs` e `test/toolkit-client-lifecycle.test.mjs`.

## 0. Delta vs revisão anterior (registro histórico; o estado atual está no inventário)

| Área | Mudança |
|---|---|
| Busca (Contrato A) | `session-search` agora exige `workspaceRegistry` e lê `archivedSessionIds` nativo **antes** de abrir qualquer corpo — inclusive busca direta e retomada de cursor. Arquivada = `search/not-found` na direta, excluída do lote global. Nada de lixeira/Safe do Archive aqui: `src/` não importa mais `readHiddenSessionIds`; o teste congela a fronteira. Client filtra por `workspaces.list` (`archiveKnown/archiveReady`, modos `show`/`only`), Enter só envia ids não arquivados. |
| OpenCode (gateway) | `x-opencode-session` sempre enviado (sessão cunhada quando ausente, antes era omitida → 400 `MissingSessionID`); `normalizeOpenCodeCallIds`/`normalizeOpenCodeChatMessages` encurtam `call_id` acima de 64 chars (Muse histórico); razão do gateway no erro (`openCodeErrorReason`, redigida). |
| Orçamento saída | Removido o teto artificial `min(4096, contextWindow)` da base agregadora: sem teto publicado pelo gateway, `defaultMaxTokens` fica ausente (CommandCode: wire Messages supre `4096` no dispatch). CommandCode mostra levels só de `reasoningEfforts`. |
| Codex (conta) | `streamCore`/`request` vinculam credencial + tier Fast à mesma conta local (inclui retry 401); rota passa por `registerAdapterWithJournal`; `speedFor(sessionId, model, account)` agora recebe a conta. Teste novo `codex-route-dsh`. |
| Subagentes (UI) | Herança do global chega ao picker sem gravar override: `inheritedRoute()` mostra global/reserva na sessão nova (Thinking e nativo), sem `spig-subagent.set`. |
| Muse | Nome de exibição vira `Muse (Spig Toolkit)`; rota `muse` ≠ rota `meta` (plugin externo). |
| Docs/testes | `SESSION-SEARCH.md` + `archive-manager-design.md` documentam o Contrato A; 4 arquivos novos: 3 de `search-contract-a-*` (client/host/native) + `codex-route-dsh`. README.md ganha seção Muse. |
| Settings | Sem mudança estrutural: página única **Spig Toolkit**, abas `subscriptions` (10) · `compaction` (20) · `subagent` (30) · `archive` (40). |
| Build | `package.json` → `2.3.7`; `lib/client.js` = 1.073.911 bytes, 9 factories (números daquele delta). |
| Responses replay + `call_id` 64 (todos os wires) | `toResponsesInput`/`toChatMessages` normalizam `call_id` na saída (`call_`+sha256, estável entre turnos); `reconcileResponsesInputToolCalls` fecha pares órfãos (CommandCode/OpenCode/Muse); `ResponsesStreamTranslator` captura `reasoning.encrypted_content` + `message.phase` em `replayState` (só mesma rota+conta reusa o blob, via `providers/replay.js`); `reasoning.summary:'auto'`, `include:['reasoning.encrypted_content']`, `store:false`, `strict:false`, `prompt_cache_key` clampado (`pck_…`, cópia local em Muse/OpenCode). Anthropic também: `tool_use.id` ≤64. |
| Worktrees | Incidente 2026-12-06: junction `node_modules` num worktree + `git worktree remove --force` esvaziou o `node_modules` do checkout principal (plugin sumiu do DSH). Regra no `AGENTS.md`: worktree tem deps próprias; remoção via `scripts/safe-worktree-remove.mjs` (exit 0/1/2). |
| Testes novos | `subscriptions-responses-replay` (replay + call_id nos 3 wires + bodies), `translate-responses-call-id` (normalização), `safe-worktree-remove` (regressão da data loss). `bundle-parity-contract` agora importa os standalones `responses.js`/`chat-completions.js` e exige id ≤64. `check.mjs` checa sintaxe dos 2 translates. Naquele delta, `lib/client.js` só trocou o `buildId`. |
| Archive v2, fases 1–3 (`ddcb345`, 22 arquivos) | Preview sem desarquivar, aba Unarchived + idle cleanup, sidebar opcional (`sidebar.panellist` + `main`), filtros/sorts/favoritos, deleção física real (`sessionPersistence.locate`), órfãos, rebuild de cache, mover workspace, abrir mantendo arquivada. 14 RPCs novos (29 total), 10 módulos host novos, `archive-favorites.json` + `archive-settings.json`. Ver `docs/archive-manager-v2.md`. |

## 1. Entrypoints e manifesto

| Arquivo | Exports | Função |
|---|---|---|
| `lib/index.js` | `name`, `inject`, `Config`, `apply()` | Boot host: `registry` + `ComponentStateStore` + `ToolkitComponentManager`, registra RPC e monta só o habilitado (`mountEnabled()`); `ctx.effect` agenda `disposeAll()`. |
| `lib/client.js` | bundle `__ModuleLoader__` | Bundle browser gerado por `scripts/build.mjs`. Nunca editar. |
| `docs/UNIVERSAL-LAB.md` | Decisões de laboratório | Contratos de autorização, exclusividade, ciclo de vida e reversão. |
| `src/components/index.js` | `DEFAULT_COMPONENTS` (9) | `subscriptions`, `thinking-provider`, `session-search`, `general-configs`, `subagent-selection`, `archive-manager`, `compaction-selector`, `mobile`, `stt`. |
| `src/components/subscriptions.js` | `subscriptionsComponent` | Descritor do Subscriptions: `id`, `defaultEnabled:true`, legados, `hostPlugin.inject`, montagem por `mountWithLifecycleJournal`. |
| `src/components/thinking-provider.js` | `thinkingProviderComponent` | Descritor do Model Picker (id interno `thinking-provider`, mantido por compatibilidade): settingsSectionId e `installThinkingProvider` (overlay de níveis no chat). |
| `.ignore` | contexto de busca do ripgrep | Exclui da busca textual só o que é gerado/artefato/lockfile (`lib/client.js`, `*.map`, `pnpm-lock.yaml`) e mantém, com negação explícita, os três bundles **grandes editados à mão** (`components/subscriptions/lib/index.js`, `components/subscriptions/lib/client.js`, `components/thinking-provider/lib/client.js`). Fonte grande nunca é escondida por tamanho sozinho. |
| `README.md` | visão de uso e seção Muse | Porta de entrada para quem consome o bundle; não repete o inventário deste mapa. |
| `package.json` | `main=lib/index.js`, `exports`, `dsh.client.inject` (5 remotes), `dsh.bundle.patch` (2 yml), `engines node>=22.15.0` | Manifesto do bundle + scripts `build/check/test/hooks:install/diagnose:antigravity`. A linha do versionamento fica no título deste mapa e no próprio `package.json`. |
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

Abas e ordens: `subscriptions` (10) · `compaction` (20) · `subagent` (30) · `stt` (35) · `archive` (40) · `general` (50) · `operations` (55). `SECTION_TABS` remapeia `spig-compaction-selector|spig-subagent-selection|spig-archive-manager` para `spig-toolkit` + aba, e cada client ainda tem fallback para `settings.section` próprio quando montado sem host.

Seleção do renderer: `thinkingActive = enabled && active && !conflict`; `loadComponent` passa `Slider` + `ModelSelect` + `{...nativePicker, ...settingsPicker}` apenas para `subagent-selection`/`compaction-selector`; alternar o Thinking descarta fork e módulo em cache para trocar o picker. Locale único `spig-toolkit.subagent-native-model` vive em fork `selector-locale` enquanto qualquer um dos dois estiver ativo.

Status: `refresh()` inicial + `EventSource('/api/spig-toolkit.events')` (com resync no `open`); `setEnabled` e `refresh` seguem `instanceId` + `revision` (nº de requisição apenas para snapshots legados sem revisão); `getDiagnostics()` compara identidade host×client (`matched|mismatch|unknown`) e exibe aviso de reload.

## 3. Subscriptions — `src/components/subscriptions.js` + `components/subscriptions/lib/`

Descritor: `id="subscriptions"`, `defaultEnabled:true`, `settingsSectionId:"subscriptions"`, legados `spig-dsh-subscriptions`/`dsh-plugin-subscriptions`, `hostPlugin.inject = subscriptionsModule.inject ?? ["llm"]`, montado por `mountWithLifecycleJournal` preservando `$DSH_HOME/plugins/subscriptions/`.

Settings → Subscriptions: **Direct** em 2 linhas — linha 1 (Codex → Claude → Antigravity → Muse → Grok → Copilot) e linha 2 (TypeSafe Jev → Google AI Studio → Liquid AI) — e **Providers** (CommandCode → OpenCode → OpenGateway). `PROVIDER_IDS` = 12: `codex, claude, grok, copilot, antigravity, muse, typesafe, aistudio, liquid, commandcode, opencode, opengateway`. As rotas LLM `spig-commandcode`/`spig-opencode`/`spig-opengateway`/`spig-aistudio`/`spig-liquid` são isoladas; `typesafe` gerencia credencial/catálogo e serve decisões via tool `systemone_decide` (sem rota de chat); Muse usa a rota `muse` (≠ rota `meta`). As categorias não fazem parte das chaves de conta; nenhum dado dos seis serviços Direct anteriores precisa ser migrado. Veja [acesso, cotas e faturamento](docs/SUBSCRIPTION-AGGREGATORS.md).

Corpo da requisição e stream são contrato, não detalhe: `include`/`summary`/`strict`, replay de `reasoning.encrypted_content` + `message.phase` via `replayState`, limite de 64 chars em `call_id` e `prompt_cache_key` por wire, e reconciliação de pares órfãos. Antes de mexer em `translate/*`, nas rotas agregadoras ou nas regiões embutidas de `lib/index.js`, leia [contrato de wire e replay](docs/SUBSCRIPTIONS-RESPONSES-CONTRACT.md) — ele é travado por `test/subscriptions-responses-replay.test.mjs` e `test/bundle-parity-contract.test.mjs`.

### 3.1 Núcleo — `components/subscriptions/lib/`

| Arquivo | Exports | Função |
|---|---|---|
| `components/subscriptions/lib/index.js` (bundle host) | `apply`, `inject`, `name`, `Config`, `SubscriptionsAuthController`, `presentedVersion`, `withTimeout` | Bundle versionado com regiões `//#region src/...` inline: registra 9 adapters (embrulhados em `AccountPreferencesAdapter` + `PoolAdapter`), rotas `subscriptions-auth.*`, tools, search provider Codex e Speed. Região sem irmão = fonte primária aqui; região espelhada em `translate/*`/`providers/*` mantém paridade travada por `test/bundle-parity-contract.test.mjs`. Codex passa por `registerAdapterWithJournal`; `speedFor(sessionId, model, account)` vincula tier à conta. |
| `components/subscriptions/lib/client.js` (bundle browser) | wrapper do browser | Bundle versionado do client (sourcemap `client.js.map`) com regiões inline: editar a região correspondente e manter paridade com o irmão `client/*.js` que tiver sido extraído. |
| `components/subscriptions/lib/lifecycle-journal.js` | `DEFAULT_MAX_LOG_BYTES` (256 KB), `computeCodeFingerprint`, `loadedCodeFingerprint`, `newMountId`, `isRoutineBudgetFit`, `createLifecycleLogger`, `lifecycleLog`, `agyBudgetLog`, `flushLifecycleLogs`, `mountWithLifecycleJournal`, `registerAdapterWithJournal` | Journal rotativo always-on (`subscriptions-lifecycle.log`): mounts, donos de adapter/recovery, budget e fingerprint de código. |
| `components/subscriptions/lib/shared-read.js` | Leitura compartilhada do arquivo de contas: consultas simultâneas dividem uma leitura iniciada após o pedido, sem cache por tempo |
| `components/subscriptions/lib/compat.js` | `ToolCallId` | Compat `CallId` (rc.2) × `ToolCallId` (alpha). |
| `components/subscriptions/lib/http.js` | `proxiedFetch`, `proxyGetConfig/SetConfig/TestConnection`, `parseProxyUrl`, `matchesBypass`, `describeFetchError`, `ensure/restoreConnectAttemptTimeout`, `DEFAULT_PROXY_TEST_*`, `MIN_CONNECT_ATTEMPT_TIMEOUT_MS`, `proxyFilePath` | Fetch com proxy (undici `ProxyAgent`) usado por todo provider; `proxy.json`. |
| `components/subscriptions/lib/json-text.js` | `parseJsonText` | `JSON.parse` tolerante a BOM. |
| `components/subscriptions/lib/model-defaults.js` | `modelDefaultsFilePath`, `loadModelDefaults`, `defaultEffortOf`, `modelDefaultsSnapshot`, `setDefaultEffort`, `modelDefaultsLoadError`, helpers de teste | Overrides duráveis de effort default por modelo (`model-defaults.json`, 0600). |
| `components/subscriptions/lib/model-speeds.js` | `ModelSpeeds` | Tier Standard/Fast por modelo (`model-speeds.json`). |
| `components/subscriptions/lib/provider-settings.js` | `PROVIDER_TOOLS`, `PROMPT_CACHE_TTLS` (`5m`,`1h`), `validatePreferences`, `ProviderSettingsStore` | Preferências por provider: displayName, visibleModels, context windows, cache TTL (Claude), toggles agy (Antigravity), fast (Codex), ordem de contas e limites de rotação, tools, subagentSpeeds. |
| `components/subscriptions/lib/compaction-switch-wire.js` | `switchSummaryHint`, `markSwitchSummaryMessages`, `isSwitchSummaryMessages` | Marca (via `WeakSet`) o resumo de troca de modelo; compartilhado com o Compaction Selector. |
| `components/subscriptions/lib/codex-budget-defaults.js` | `CODEX_CONTEXT_WINDOW` (400k), `CODEX_DEFAULT_MAX_TOKENS` (8 192) | Fallbacks de orçamento do Codex. |

Sombras de tipos: cada módulo `.js` de `components/subscriptions/lib/` mantém um `.d.ts` irmão no mesmo commit; o mapa cobre o `.js` e o gate `check-map` exclui os `.d.ts` do escopo (exceção documentada, não cobertura implícita).

### 3.2 Muse Code — `components/subscriptions/lib/`

| Arquivo | Exports | Função |
|---|---|---|
| `components/subscriptions/lib/muse-provider.js` | `MUSE_CLIENT_ID`, `MUSE_DEVICE_AUTH_URL/TOKEN_URL`, `MUSE_KEY_MINT_URL`, `MUSE_API_URL/MODELS_URL`, `MUSE_KEY_LIFETIME_MS` (24 h), `MUSE_PREEMPT_MS` (6 h), `MUSE_CONTEXT_WINDOW` (1 048 576), `MUSE_DEFAULT_MAX_TOKENS` (131 072), `MUSE_API_KEY_SENTINEL`, `MUSE_DEFAULT_MODELS`, `MusePermanentRefreshError`, `museDeviceFlow`, `mintMuseKey`, `completeMuseLogin`, `refreshMuse`, `createMuseApiKeySession`, `parseMuseUsage`, `fetchMuseUsage`, `museUsageStream`, `createMuseUsageCache`, `fetchMuseModels`, `isMuseChatModelId`, `prettifyMuseModelName`, `museModelReasoning`, `createMuseAdapterClass` | Provider Meta (não usa a base agregadora; `defaultMaxTokens` cai em 131 072). Device-flow OIDC cunha chaves `LLM|` de ~24 h; modo API key com sentinel; quota 5 h + semanal; `providerInfo` exibe `Muse (Spig Toolkit)`, rota `muse` ≠ `meta`. Body com `summary:'auto'` + `prompt_cache_key` clampado local (`pck_…`); reconcilia órfãos via deps. |
| `components/subscriptions/lib/muse-wire.js` | `MUSE_API_VERSION`, `MUSE_CLIENT_RESTRICTED_CODE/MESSAGE`, `MUSE_COLLIDING_TOOL_NAMES`, `planMuseToolAliases`, `adaptMuseResponsesBody`, `createMuseSseTransform`, `isMuseClientAttestationDenied` | Regras puras do wire Responses da Meta: renomeia tools colidentes com builtins (`client_*`), força `tool_choice:auto`/`max_output_tokens>=16`, adiciona `reasoning.encrypted_content`, repara `arguments` vazios. |

### Provedores agregadores — `components/subscriptions/lib/`

| Arquivo | Função |
|---|---|
| `components/subscriptions/lib/aggregator-adapter.js` | Ciclo comum dos catálogos por conta, resolução de modelo e delegação para o protocolo de inferência. Sem clamp de 4096: sem teto publicado, `defaultMaxTokens` cai em `spec.maxTokens` (undefined no CommandCode). |
| `components/subscriptions/lib/commandcode-provider.js` | Cadastro de chave e autorização local do CommandCode, catálogo público `?view=client`, cotas privadas e inferência via protocolo anunciado (`supported_endpoints` autoritativo; prefixo `claude-` só fallback). Níveis de reasoning só de `reasoningEfforts` (`commandCodeReasoning`, `commandCodeWireEffort`); `maxTokens` não sintetizado (sem teto publicado = sem orçamento; Messages supre `max_tokens: 4096` no dispatch). Responses envia `include:['reasoning.encrypted_content']` + `store:false` + `summary:'auto'` e reconcilia órfãos; chat passa `reasoning_content` quando a linha tem reasoning ou o modelo é deepseek/glm/kimi/moonshot. Órfã: `COMMANDCODE_DEFAULT_MAX_TOKENS` (131 072) sem referência. |
| `components/subscriptions/lib/opengateway-account.js` | Vincula Models ou guarda chave manual em credentials. `/v1/credits`: saldo disponível, créditos por modelo e limites de gasto por chave. |
| `components/subscriptions/lib/opengateway-provider.js` | Catálogo autenticado e inferência por Chat Completions, Responses ou Messages, conforme endpoints publicados pelo OpenGateway. |
| `components/subscriptions/lib/commandcode-login.js` | Listener loopback real do login (`POST /callback` em `127.0.0.1`, `Host`/`Origin https://commandcode.ai`/`state`/corpo 10 KB/one-use, fecha em todo caminho; `CommandCodeLoginListener`, `createCommandCodeLoginState`). Sem validação/persistência: o host controla, valida via whoami e persiste após `waitResult()`. |
| `components/subscriptions/lib/opencode-provider.js` | Go (assinatura) e Zen (por uso). Modelos incluem a modalidade de cobrança no ID; cotas da assinatura exclusivas do Go. Níveis de reasoning só de `capabilities.reasoning.effort`; catálogo pode anunciar `reasoningField: 'reasoning_content'` (compat chat). `buildOpenCodeHeaders` cunha sessão `opencode-<hex>` quando ausente; `normalizeOpenCodeCallIds`/`ChatMessages` agora exigem charset `[A-Za-z0-9_-]` além de ≤64 (`clampOpenCodeCacheKey` local p/ `prompt_cache_key`); `openCodeErrorReason` lê `type`/`code`+`message`; bodies Responses com `include`+`store:false`+`summary:'auto'` e reconciliação, chat com `reasoning_content` por linha. |
| `components/subscriptions/lib/typesafe-provider.js` | TypeSafe AI (Jev — System One): cadastro/validação de API key contra `GET https://api.typesafe.ai/v1/models`, catálogo para Settings e helper `callTypeSafeSystemOne` (`POST /v1/systemone` com headers opt-in Danger-Zone). Não registra rota de chat em `ctx.llm`. |
| `components/subscriptions/lib/aistudio-provider.js` | Google AI Studio (Gemini Developer API): cadastro/validação via header `x-goog-api-key` (`AIza...` e `AQ....`), catálogo paginado `GET /v1beta/models` (chat `generateContent` na rota isolada `spig-aistudio` + descoberta separada de modelos de decisão `gemini-decision-*` via `listDecisionModels`), inferência SSE nativa `POST /v1beta/models/{model}:streamGenerateContent?alt=sse` e helper `callAiStudioDecision` (`POST /v1beta/decisions`). |
| `components/subscriptions/lib/liquid-provider.js` | Liquid AI (`https://api.liquid.ai`): API key validada em `/decisions/v1/models` (fallback `/openai/v1/models`), catálogo LFM chat + inferência `POST /openai/v1/chat/completions` (omite `top_p`; 402 → `QUOTA_EXCEEDED`) na rota isolada `spig-liquid`, catálogo de decisão `listDecisionModels` (`/decisions/v1/models`) e helper `callLiquidSystemOne` (`POST /decisions/v1/systemone`) para modelos d1. |

As rotas `spig-commandcode`, `spig-opencode` e `spig-opengateway` são isoladas. O badge consulta `servingAccount` para a sessão/modelo com rotação; uma rota fixada prevalece.

Na aba Direct/Provider, a ordem salva por provedor é independente do login padrão. A seleção segue a fila no próximo pedido, sem trocar no meio da resposta. Quando outra conta começa a responder, ela passa para o início e a anterior vai para o fim, preservando a ordem das demais. A aba e o painel do composer acompanham a mesma fila pelo `statusAccounts` enquanto abertos; a estrela continua indicando o login padrão. Cadastros novos entram no fim de uma ordem salva. A cota é a maior porcentagem consumida entre as janelas limitantes do modelo; sem medição, usa-se a ordem. A conta atual pode continuar se nenhuma substituta cumprir o teto e ela ainda puder servir. A rotação por cota está disponível nas rotas de texto do Codex, CommandCode, OpenCode e OpenGateway; imagens só usam a ordem, pois têm limites próprios.

### 3.3 Antigravity (CLI/ACP) — `components/subscriptions/lib/`

| Arquivo | Exports | Função |
|---|---|---|
| `components/subscriptions/lib/antigravity-acp-client.js` | `VERIFIED_CLI_VERSIONS` (`1.5.17`,`1.5.18`), `isSupportedCliVersion`, `ACP_DENIED_ANSWER`, `createAcpClient` | Sessão ACP sobre o CLI, gate de versão e sandbox `--cli_dir_name=spig-acp` em modo `default` fail-closed. |
| `components/subscriptions/lib/antigravity-acp-transport.js` | `createAcpTransport` | Transporte ACP por workspace com `closeLive`/`disposeAll` e fallback só antes do 1º chunk. |
| `components/subscriptions/lib/antigravity-answer-backup.js` | `assessPublicAnswer`, `savePublicAnswerIfNeeded`, `neutralizeHistoricalBridgeMarkers` | Cópia pública ACP (`agy-answer-t<N>.md`): texto sem chamadas ou segmento público emitido após a última chamada; sem eco anterior, sem sobrescrita (`-rK`, depois UUID). Sinaliza possível alegação de gravação não verificada; não prova execução. |
| `components/subscriptions/lib/antigravity-cli-local.js` | `MAX_AGY_PROMPT_BYTES` (180k), `AGY_PROMPT_TOO_LARGE`, `AGY_PROMPT_OVERHEAD_BYTES`, setters `setAgyTransport/RouteFix/PromptGuard/ToolBridge`, `fastModeForRequest` + `onAgyTransportChange`, `agyBridgeReserveBytes`, `agyBridgeFor`, `createAgy`, `runAgy`, `listAgyModels`, `readAgyVersion`, `readAgyUsage`, `buildPrompt/renderPrompt/finalPrompt/renderMeasuredPrompt/splitPrompt/estimateMessageBytes`, `classifyFailure`, `parseModels/parseUsage`, `AgyCliError`, `activeRequestStart`, `publicHistoryBytes`, `safeToolCuts`, `isExplicitUserRequest`, `agyDebugEnabled/debugLog` | Núcleo do transporte `stream-json`: spawn, montagem/medição do prompt em bytes, classificação de falha e toggles. |
| `components/subscriptions/lib/antigravity-cli-adapter.js` | `CLI_CONTEXT_WINDOW` (1 048 576), `CLI_DEFAULT_MAX_TOKENS` (32 768), `streamCliResult`, `createCliAdapter` | Adapta o CLI ao contrato `LlmAdapter`. |
| `components/subscriptions/lib/antigravity-cli-catalog.js` | `groupCliModels`, `pickCliModel` | Agrupa variantes e escolhe o wire id por effort. |
| `components/subscriptions/lib/antigravity-cli-recovery.js` | `activeTailStart`, `surfaceBytes`, `chooseCompactionRange`, `compactHistoryForAgy`, `installAgyOverflowRecovery`, `installAdapterRecovery` | Compactação oldest-first quando o prompt estoura o teto; instalada pelo registro do adapter. |
| `components/subscriptions/lib/antigravity-budget.js` | `AGY_TEXT_LIMITS {acp:150_000,'stream-json':180_000}`, `utf8Bytes`, `measureAgyText` | Tetos em bytes UTF-8 do texto final (não tokens). |
| `components/subscriptions/lib/antigravity-budget-metrics.js` | `createRequestCorrelation`, `beginBudgetOperation`, `note/takeBudgetOverflow`, `armBudgetRetry`, `AGY_BUDGET_STAGES/OUTCOMES/REASON_CODES`, `noopBudget`, `emitAgyBudget`, `recordAgyPrompt`, `incompleteAgyUsage` | Correlação por operação lógica, evento `agy-budget` e amostras numéricas dos prompts bem-sucedidos. |
| `components/subscriptions/lib/usage-observer.js` | `observeUsage`, `usageSink` | Informa ao SPIG Ops, se houver, os números de cada chamada HTTP concluída; sem conteúdo, modelo ou IDs legíveis. Prova: `test/usage-observer.test.mjs`. |
| `components/subscriptions/lib/antigravity-budget-event.js` | `safeBudgetEvent` | Sanitiza (allowlist) o evento de budget antes do journal. |
| `components/subscriptions/lib/antigravity-timeouts.js` | `ANTIGRAVITY_TIMEOUTS`, `formatTimeoutDiagnostic` | Fonte única de timeouts (startup/aux/ACP/CLI). |
| `components/subscriptions/lib/antigravity-context-delivery.js` | `deliverAcpContext` | Entrega incremental de contexto ao ACP dentro do teto, arquivando `.md`. |
| `components/subscriptions/lib/antigravity-fast-mode.js` | `connectFastMode`, `offerFastMode`, `expandFastCall`, `projectFastResults`, `projectFastAcpDelta`, `receiptDelivered` | Lado da rota do Fast Mode: valida a oferta do SPIG Ops, traduz atalhos em chamadas comuns, aplica as posições escolhidas e termina a cadeia se ele sair. Provas: `test/antigravity-fast-mode.test.mjs`, `test/ops-fast-mode.test.mjs`. |
| `components/subscriptions/lib/antigravity-tool-bridge.js` | `bridgeTag`, `forgetBridgeTag`, `shouldBridge`, `DEFAULT_CATALOG_MAX_BYTES` (32k), `serializeToolsCompact`, `bridgeHeader`, `parseToolBridgeOutput`, `noteInvalidCalls`, `answerChunks`, `canonicalAnswer`, `invalidCallFeedback`, `deniedNativeToolFeedback` | Tool calling DSH ↔ `agy` por blocos taggeados (módulo puro, sem I/O). |
| `components/subscriptions/lib/antigravity-model-id.js` | `antigravityModelId`, `sameAntigravityModel`, `ANTIGRAVITY_QUOTA_SCOPES`, `antigravityQuotaScope/Applies` | Normaliza ids (remove sufixo de effort) e mapeia escopo de quota. |

### 3.4 Providers HTTP — `components/subscriptions/lib/`

| Arquivo | Exports | Função |
|---|---|---|
| `components/subscriptions/lib/providers/codex.js` (+ `.d.ts`) | `CODEX_CLIENT_ID`, `CODEX_*_URL`, `codexFlow`, `exchange/refreshCodex`, `CodexAdapter`, `fetchCodexModels/Usage/ResetCredits`, `consumeCodexResetCredit`, `codexCreditBalance`, `reconcileResponsesToolCalls`, `codexWireEffort`, `codexRequestBody`, `CODEX_FAST_SERVICE_TIER` | ChatGPT/Codex via OAuth (`auth.openai.com`) + Responses; Speed Fast = tier `priority`. `streamCore`/`request` vinculam credencial + tier à mesma conta (inclui retry 401); `speedFor(sessionId, model, account)` recebe a conta. |
| `components/subscriptions/lib/providers/claude.js` | `CLAUDE_CLIENT_ID`, `CLAUDE_*_URL`, `claudeFlow`, `exchangeClaudeCode`, `refreshClaude`, `ClaudeAdapter`, `fetchClaudeModels/Usage`, `claudeRequestBody/Request`, `withThinkingBinding`, `CLAUDE_IMAGE_LIMIT`, `CLAUDE_CLI_FALLBACK_VERSION`, `detectClaudeVersion` | Claude Pro/Max via OAuth + Messages API com identidade Claude Code; suporta conta keychain. |
| `components/subscriptions/lib/providers/grok.js` | `GROK_CLIENT_ID`, discover/API/billing, `grokFlow`, `exchange/refreshGrok`, `GrokAdapter`, `fetchGrokUsage/Models/CliCatalog`, `grokRequestBody`, `grokTierName` | Grok via OIDC `auth.x.ai` + Responses + billing em créditos. |
| `components/subscriptions/lib/providers/copilot.js` | `COPILOT_CLIENT_ID`, device/code/token URLs, `copilotDeviceFlow`, `exchange/completeCopilotLogin`, `refreshCopilot`, `CopilotAdapter`, `copilotWireFor`, `copilotChat/ResponsesRequestBody`, `CopilotResponsesItemNormalizer` | Copilot via device-flow GitHub + token interno; dual wire chat/responses. |
| `components/subscriptions/lib/providers/antigravity.js` | `ANTIGRAVITY_*_URL/SCOPES`, `resolveAntigravityOAuthConfig`, `AntigravityAdapter`, `antigravityFlow/Headers/BaseURL`, `fetchAntigravityModels/Usage`, `requestAntigravityContent` | Rota HTTP Antigravity (OAuth Google + envelope v1internal); hoje o uso real é CLI/ACP. |
| `components/subscriptions/lib/providers/antigravity-oauth-client.js` | `ANTIGRAVITY_DEFAULT_CLIENT_ID/SECRET` (vazios) | Remove credenciais upstream; exige par via config/env. |
| `components/subscriptions/lib/providers/antigravity-models.js` | `isAntigravityChatModel`, `groupAntigravityModels`, `selectAntigravityVariant` | Filtra não-chat e agrupa variantes por effort. |
| `components/subscriptions/lib/providers/antigravity-usage.js` | `parseAntigravityQuotaSummary` | Normaliza janelas de quota por escopo. |
| `components/subscriptions/lib/providers/accounts.js` | `DISCOVERY_TIMEOUT_MS`, `unionAccountCatalogs`, `AccountTokenManager` | Um token manager por conta; merge de catálogos multi-conta. |
| `components/subscriptions/lib/providers/account-preferences.js` | `ACCOUNT_MODEL_PREFIX` (`~account:`), `accountModelId`, `parseAccountModelId`, `accountAllowsPool`, `AccountPreferencesAdapter` | Rotas `provider/conta/modelo` e filtro de pool. |
| `components/subscriptions/lib/providers/catalog-store.js` | `modelsFilePath`, `sanitizeSnapshot`, `catalogStore`, `accountCatalogStore` | Cache em disco de catálogos (global + por conta). |
| `components/subscriptions/lib/providers/catalog-refresh.js` | `CATALOG_REFRESH_INTERVAL_MS` (1 h), `startCatalogRefresh` | Loop horário não sobreposto de refresh. |
| `components/subscriptions/lib/providers/claude-cli-version.js` / `components/subscriptions/lib/providers/codex-client-version.js` / `components/subscriptions/lib/providers/npm-cli-version.js` | `ClaudeCliVersionCache` / `CodexClientVersionCache` / `compareVersions`, `NpmCliVersionCache` | Lookup de versão do CLI local + npm. |
| `components/subscriptions/lib/providers/codex-search.js` | `CODEX_SEARCH_PROVIDER_ID/URL/MODEL`, `CodexWebSearchProvider`, `normalizeCodexSearchResponse` | Provider `web_search` nativo do Codex. |
| `components/subscriptions/lib/providers/common.js` | `validateModels`, `llmErrorFromFailure`, `httpLlmError`, `idleWatchdog`, `mapFetchFailure`, `OAuthEndpointError`, `TokenManager`, `withAbortSignal/Timeout`, `effortDisplayName`, `mergeReasoning`, `discoverAcrossAccounts`, `ModelCatalogCache`, `isMissingOrInvalidCredential`, `deterministicSessionId`, `DISCOVERY_TIMEOUT_MS/TTL_MS` | Infra compartilhada: erros HTTP, watchdog, token/catálogo. |
| `components/subscriptions/lib/providers/rate-limit.js` | `DEFAULT_RATE_LIMIT_MAX_WAIT_MS` (2 min), `resetInstantFrom*`, `durationMs`, `resetFromFields`, `earliestReset`, `waitFromReset`, `rateLimitDiagnostics`, `resolveRateLimitWait`, `subscriptionRetryPolicy` | Extrai reset de 429 e aplica fail-fast; repete também resposta cortada (`STREAM_CLOSED`) em todas as rotas HTTP. Prova: `test/toolkit.test.mjs`. |
| `components/subscriptions/lib/providers/replay.js` | `streamAccountWithReplay` | Replay de prefixo ao trocar de conta. |
| `components/subscriptions/lib/providers/reset-redemption.js` | `ResetRedemption` | Resgate manual single-use de créditos Codex. |
| `components/subscriptions/lib/providers/pool.js` | `PoolAdapter` | Multi-conta: união de catálogos, sticky por sessão, failover só antes do 1º chunk. |
| `components/subscriptions/lib/providers/pool-family.js` | `poolKey`, `buildAccountPools`, `orderedAccounts`, `rotationQueue`, `rotationCandidates` | Monta pools automáticos e percorre a ordem circular salva, respeitando os limites de uso. |
| `components/subscriptions/lib/providers/pool-health.js` | `memberKey`, `accountKey`, `DEFAULT_QUOTA_COOLDOWN_MS` (5 min), `AUTH_COOLDOWN_MS` (24 h), `TRANSIENT_COOLDOWN_MS` (60 s), `classifyPoolFailure`, `PoolHealthRegistry` | Cooldowns por tipo de falha. |
| `components/subscriptions/lib/providers/pool-usage.js` | `QUOTA_FULL_PERCENT` (95), `QUOTA_EXHAUSTED_PERCENT` (100), `USAGE_TTL_MS` (5 min), `PoolUsageTracker`, `codexCreditsFunded`, `normalizedWindowUrgency` | Score quota-aware por burn-rate e maior percentual consumido entre janelas aplicáveis. |
| `components/subscriptions/lib/providers/image-pool.js` | `ImageAccountPool` | Pool de contas para `image_generate` (rotation do Codex). |

### 3.5 Tradução de protocolo — `components/subscriptions/lib/`

| Arquivo | Exports | Função |
|---|---|---|
| `components/subscriptions/lib/translate/anthropic.js` | `toAnthropicMessages/System/Tools`, `assembleAnthropicMessages`, `markMessageCache`, `CACHE_BLOCK_STRIDE/BREAKPOINTS`, `ANTHROPIC_TOOL_ID_MAX_LENGTH` (64), `sanitizeAnthropicToolId`, `AnthropicStreamTranslator`, `streamAnthropic` | harness ↔ Anthropic Messages (system-reminders, cache breakpoints, tool_search diferido; `tool_use.id` e `tool_result.tool_use_id` ≤64 chars `[A-Za-z0-9_-]`, senão `tc_`+sha256 — ids válidos passam intactos p/ cache/replay). |
| `components/subscriptions/lib/translate/chat-completions.js` | `CHAT_CALL_ID_MAX_LENGTH` (64), `normalizeChatCallIds` (`changed`-guard: devolve o array original se nada mudou), `toChatMessages(messages, system, {reasoningField})`, `toChatTools`, `mapChatCompletionsUsage`, `ChatCompletionsStreamTranslator`, `streamChatCompletions` | harness ↔ OpenAI Chat Completions (Copilot/OpenCode/CommandCode; `call_id` ≤64 e replay opt-in de `reasoning_content` só com `reasoningField:'reasoning_content'`). |
| `components/subscriptions/lib/translate/responses.js` | `RESPONSES_CALL_ID_MAX_LENGTH` (64), `RESPONSES_UNKNOWN_TOOL_OUTCOME`, `clampPromptCacheKey` (exportado, sem consumidor — Muse/OpenCode têm cópia local), `normalizeResponsesCallIds` (`call_`+sha256 hex 59, par→par), `reconcileResponsesInputToolCalls` (injeta output unknown p/ call órfã, descarta output sem call), `toResponsesInput(..., reasoningFor, replay)` (já normaliza na saída), `toResponsesTools`, `mapResponsesUsage`, `responsesFailure`, `ResponsesStreamTranslator`, `streamResponses` | harness ↔ OpenAI Responses (Codex/Grok/Muse/OpenCode/CommandCode). Replay durável: captura por índice de bloco (`encrypted_content` + `phase commentary/final_answer`, só se `sawReplayMetadata`) → `message.source.replayState` no `finish`; reuso só na mesma rota (`readResponsesReplay` casa `provider`/`model`, `providers/replay.js` envelopa por provider+conta+modelo; legado `kind:'pi-ai'` v2 só reinterpreta `textSignature`). |
| `components/subscriptions/lib/translate/sse.js` | `parseSse` | Parser SSE mínimo com `onActivity`. |
| `components/subscriptions/lib/translate/resolved.js` | `withToolResultImages`, `IMAGE_OFFLOAD_REQUIRED`, `hostSupportsImageOffload`, `requiredImageOffloadCount`, `imageRequestTarget`, `offloadedImageAccess`, `resolveImages` | Imagens resolvidas antes do tradutor (offload via attachment store). |
| `components/subscriptions/lib/translate/antigravity.js` | `toAntigravityTools/Contents/Request`, `mapAntigravityUsage`, `AntigravityStreamTranslator`, `streamAntigravity`, `parseAntigravityResponse` | harness ↔ Gemini CloudCode (v1internal). |
| `components/subscriptions/lib/translate/antigravity-schema.js` | `antigravityToolParameters` | Converte JSON Schema ao dialeto Antigravity (resolve `$ref` locais). |
| `components/subscriptions/lib/translate/antigravity-thinking.js` | `antigravityReasoning`, `antigravityThinking` | Mapeia effort → thinking budget por família. |
| `components/subscriptions/lib/translate/antigravity-images.js` | `AntigravityOutputImages` | Persiste `inlineData` como attachments. |

### 3.6 Auth (multi-conta) — `components/subscriptions/lib/`

| Arquivo | Exports | Função |
|---|---|---|
| `components/subscriptions/lib/auth/store.js` | `PROVIDER_IDS` (8), `accountKeyOf`, `resolveAccountKey`, `authFilePath`, `loadStore`, `listAccounts`, `get/save/deleteAccountSession`, `setDefaultAccount` | `auth.json` (0600): `{provider:{accounts,defaultAccount}}`, migra single→multi-conta. |
| `components/subscriptions/lib/auth/rpc.js` | `SUBSCRIPTIONS_AUTH_PREFIX`, `SUBSCRIPTIONS_AUTH_ENDPOINTS` (25 no módulo isolado), `registerAuthRpc`, `BadRequest`, `normalizeServerResult` | Base: `providerSettings`, `setProviderSettings`, `status`, `statusAccounts`, `servingAccount`, `login`, `loginApiKey`, `manual`, `cancel`, `logout`, `setDefault`, `usage`, `image`, `video`, `prepareReset`, `consumeReset`, `speed`, `setSpeed`, `setAccountRotation`, `setRotationPreferences`, `proxyGet`, `proxySet`, `proxyTest`, `modelDefaults`, `setModelDefault`. O Host usa `components/subscriptions/lib/index.js`, que acrescenta `setAgyTransport`, `setAgyFix`, `setAgyPromptGuard`, `setAgyToolBridge`, `setCodexRotation` e `setCodexFast`. |
| `components/subscriptions/lib/auth/oauth-flow.js` | `DEFAULT_FLOW_TIMEOUT_MS` (180 s), `OAuthFlowManager` | Authorization-code com loopback duplo (127.0.0.1 + ::1). |
| `components/subscriptions/lib/auth/device-flow.js` | `DeviceFlowManager` | Device-authorization RFC 8628 com polling (Copilot, Muse). |
| `components/subscriptions/lib/auth/jwt.js` | `decodeJwtPayload` | Lê claims sem verificar assinatura. |
| `components/subscriptions/lib/auth/pkce.js` | `base64url`, `createPkce`, `randomToken`, `randomHex` | PKCE S256 + tokens. |
| `components/subscriptions/lib/auth/claude-code-creds.js` | `readClaudeCodeCredentials`, `writeBackClaudeCodeCredentials`, `refreshClaudeSynced` | Ponte com credenciais do Claude Code (keychain). |

### 3.7 Tools — `components/subscriptions/lib/`

| Arquivo | Exports | Função |
|---|---|---|
| `components/subscriptions/lib/tools/registration.js` | `TOOL_ALIASES`, `registerWithAlias` | Registra no nome canônico com alias `dsh_subscriptions_*` em colisão. |
| `components/subscriptions/lib/tools/image-generate.js` | `imagesDirectory`, `sniffImageMediaType`, `buildImageGenerateBody/GrokBody`, `parseImageGenerateResponse`, `createImageGenerateTool` | Tool `image_generate`: Codex (`gpt-image-2`) com fallback Grok (`grok-imagine-image-2.0`). |
| `components/subscriptions/lib/tools/video-generate.js` | `videosDirectory`, `videoStatusUrl`, `buildVideoGenerateBody`, `parseVideoStart/StatusResponse`, `createVideoGenerateTool` | Tool `video_generate`: Grok, submit → poll (3 s / 10 min) → MP4. |
| `components/subscriptions/lib/tools/x-search.js` | `X_SEARCH_URL/MODEL`, `buildXSearchRequest`, `parseXSearchResponse`, `createXSearchTool` | Tool `x_search` via Responses da xAI. |
| `components/subscriptions/lib/tools/systemone.js` | `buildSystemOneRequest`, `parseSystemOneResponse`, `createSystemOneTool` | Tool `systemone_decide` (noul/choice/score/box) via TypeSafe Jev, Google AI Studio (`gemini-decision-2`) ou Liquid AI d1. |

### 3.8 Client (Settings/aba Subscriptions) — `components/subscriptions/lib/`

| Arquivo | Exports | Função |
|---|---|---|
| `components/subscriptions/lib/client/index.js` | `inject`, `apply` | Monta: aba/seção de Settings, ícone da nav, toolviews `image_generate`/`video_generate`, `SpeedSelect` em `conversation.input.right`, badge de quota em `conversation.composer.dock`, comando `/fast`; dicionários `en`/`zh`. |
| `components/subscriptions/lib/client/SubscriptionsSection.js` | `sortedSubscriptionProviders`, `ClientVersionTag`, `usageBarColor`, `deriveModelDefaultsView`, `shouldFetchModelDefaults`, `modelDefaultsSignature`, `SubscriptionsSection` | Página: abas na ordem fixa, card por provider (status, login/logout, contas, uso, default-effort, reset Codex), rodapé com display do badge + card de proxy; tema por tokens `--dsw-alias-*`. |
| `components/subscriptions/lib/client/SubscriptionTabs.js` | `SubscriptionTabs` | Tablist com scroll e foco. |
| `components/subscriptions/lib/client/SubscriptionUsageBadge.js` | `usageBadgeIcon`, `accountHasSpendableCredits`, `windowLabel`, `prioritizeWindows`, `previewWindows`, `AccountWindows`, `CodexExhaustionNotice`, `SubscriptionUsageBadge`, `pinnedAccount` | Pill de quota + painel multiconta. |
| `components/subscriptions/lib/client/UsageBadgeDisplaySetting.js` | `UsageBadgeDisplaySetting` | Seletor local de exibição do badge (modo + quota); preferência browser-local, nunca muda conta/provider; consumido por `SubscriptionsSection`. |
| `components/subscriptions/lib/client/SpeedSelect.js` | `createSpeedLoader/Setter`, `SpeedSelect` | Toggle Standard/Fast. |
| `components/subscriptions/lib/client/ProviderAccountManager.js` / `components/subscriptions/lib/client/ProviderModelEditor.js` / `components/subscriptions/lib/client/ProviderActionIcon.js` / `components/subscriptions/lib/client/ProviderRefreshButton.js` / `components/subscriptions/lib/client/SettingHelp.js` / `components/subscriptions/lib/client/SubscriptionNavIcon.js` | componentes | Diálogo de contas, editor de modelos/effort, ícone de ação, refresh de catálogo, ajuda, ícone da nav. |
| `components/subscriptions/lib/client/AntigravityQuotaSummary.js` / `components/subscriptions/lib/client/ImageGallery.js` / `components/subscriptions/lib/client/ImageGenerateToolview.js` / `components/subscriptions/lib/client/VideoGenerateToolview.js` | `AntigravityQuotaSummary`, `MessageImage`/`ImageGallery`, `createImageLoader`, `createVideoLoader` | Quotas Google por escopo e toolviews de mídia. |
| `components/subscriptions/lib/client/quota-display.js` / `components/subscriptions/lib/client/usage-cache.js` / `components/subscriptions/lib/client/usage-window-filter.js` / `components/subscriptions/lib/client/usage-badge-preferences.js` / `components/subscriptions/lib/client/use-badge-position.js` | `quotaPercent`, `formatCreditBalance`, `quotaIsStale`, `useQuotaClock`, `UsageFreshness`; `read/publish/failUsage`, `subscribeUsage`; `visibleUsageWindows`; `read/set/subscribeUsageBadgeMode/QuotaDisplayMode`; `useBadgePosition` | Formatação de quota, cache em memória, filtro de janelas, preferências do badge e posicionamento do popover. |
| `components/subscriptions/lib/client/subscriptions-rpc.js` / `components/subscriptions/lib/client/model-filter.js` / `components/subscriptions/lib/client/account-preferences.js` / `components/subscriptions/lib/client/display-name-events.js` / `components/subscriptions/lib/client/fast-command.js` / `components/subscriptions/lib/client/host-icons.js` / `components/subscriptions/lib/client/media-arguments.js` / `components/subscriptions/lib/client/reset-action.js` / `components/subscriptions/lib/client/provider-settings-styles.js` / `components/subscriptions/lib/client/locales.js` | `SubscriptionsAuthError`, `callSubscriptionsAuth`; `modelListState`, `modelEditorState`; drafts de conta; `notifyDisplayNameChange`; `fastCommandDescription`; `hostIcon`; `mediaArguments`; `resetActionBlock`; CSS escopado; `en`/`zh` | Suporte de UI/RPC do componente. |

## 4. Model Picker — `components/thinking-provider/lib/`

`defaultEnabled:true`; `inject ["settings","timer"]`; legados `spig-dsh-thinking-provider`, `@hytime/dsh-thinking-effort`. Monta 4 forks: `core` (níveis/slider), `opencode` (header), `compaction` (política nativa), `migration` (namespace legado).

| Arquivo | Exports | Função |
|---|---|---|
| `components/thinking-provider/lib/index.js` | `apply`, `inject`, `name`, `Config` | Núcleo: watcher de settings que auto-preenche níveis de thinking por modelo (até 5 passes) e grava o marcador `$DSH_HOME/thinking-effort-loaded.json`. |
| `components/thinking-provider/lib/client.js` (bundle) | `Slider`, `orderedProviders`, `visibleProviders`, `ProviderOrderTab`, `mountSelectorLocale`, `apply` | Menu Model do composer (metade direita, até 440 px) e aba Model Picker. A aba une o catálogo às `providerRoutes` da aba Subscriptions quando montada, por ID de rota do composer (incluindo `spig-*`); só inclui rotas com conta conectada, sem receber dados das contas. Sem Subscriptions usa apenas o catálogo. Ordem e ocultação (`Hide`) aplicadas só no composer (não afetam compaction/subagents); novas entradas vão ao fim. Prova: `test/thinking-provider-overlay.test.mjs`, `test/thinking-style-lifecycle.test.mjs`, `test/toolkit-client-lifecycle.test.mjs`. |
| `components/thinking-provider/lib/entries/opencode.js` | header `x-opencode-session`, avaliador de expressões | Anexa header de sessão por modelo e interpreta modos de formato. |
| `components/thinking-provider/lib/entries/compaction.js` | `Config`, `apply`, `inject`, `name` | Política de tokens (padrões 0,6 e 0,16, via `policyForModel` do bundle) + pressão em bytes para Antigravity autorizado. `protectedTail` protege turno ativo e pares; `compactOnPressure` suprime repetição sem progresso e chama o backend oficial via `agentPresets.serviceFor`. |
| `components/thinking-provider/lib/entries/migration.js` | `LEGACY_DECISIONS` (`migrate`/`dismiss`/`scan`), resultados `applied/dismissed/nothing-pending/failed` | Escaneia e migra documentos legados pela própria seção de settings. |
| `components/thinking-provider/lib/entries/composer.js` / `components/thinking-provider/lib/entries/settings.js` | `apply(){}` (noop) | Só declaram assentos toggláveis. |
| `components/thinking-provider/lib/entries/subagent.js` | `readSubagentEffort`, `effortFromUserLayer`, `STANDARD_LEVELS` | Compat de leitura de effort; a delegação real mora em `subagent-selection`. |
| `components/thinking-provider/lib/src-Cwr6N05S.js` | guards, schemas, leitura de settings | Chunk compartilhado pelos dois bundles. |
| `components/thinking-provider/lib/opencode-session-KAA2P7O4.js` | `OPENCODE_SESSION_NAMESPACE/HEADER`, `isOpenCodeSessionEnabled` | Flag do header OpenCode por provider/modelo. |
| `components/thinking-provider/lib/types-B5KklnpI.js` | `isProviderProfile`, `isAgentRequestConfig` | Type-guards triviais. |
| `components/thinking-provider/lib/vendor-deps.js` | `z` (schemastery), `parse` (yaml) | Shim de `createRequire` sob `link:` do pnpm. |
| `locale/` (raiz + `entries/`) | `en`, `ja`, `ko`, `zh` | Metadados localizados dos assentos; pacote upstream, fora do escopo 1 a 1 do verificador. |
| RPC | — | Nenhuma rota `/api`; canal é a seção de settings + evento `settings/document-updated`. |

## 5. Subagent Selection — `src/components/subagent-selection/`

`defaultEnabled:true`, `settingsSectionId:"spig-subagent-selection"`, `inject ["subagents","llm","agents","agentPresets","connection","sessionQuery","sessionProjections","workspaceRegistry"]`.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/subagent-selection.js` | `subagentSelectionComponent` | Descritor: id, settingsSectionId, inject e `installSubagentSelection`. |
| `src/components/subagent-selection/store.js` | `normalizeSelection`, `SubagentSelectionStore` | JSON v1 `{version, sessions[], fallbacks?, global?, globalFallback?}` com `{provider,model,reasoningEffort?}`; global `null` = herdar do chat; escrita atômica 0600 serializada. |
| `src/components/subagent-selection/runtime.js` | `SubagentSelectionError`, `installSubagentSelection(ctx,{store,admissionTimeoutMs=8000})` | Intercepta `startActivation` (`spawn`/`fork`): candidatos dedup **sessão → reserva → global → reserva global**, valida (`listModels` + `prepareCall`), injeta `agentOptions`, fixa em `agent/created` e revalida a raiz. |
| `src/components/subagent-selection/rpc.js` | `registerSubagentSelectionRpc(ctx, connection, {view,change})` | `POST /api/spig-subagent.get` (`{sessionId?}`/`{scope:"global"}`) e `.set` (`{sessionId?, expectedRootSessionId?, selection|null, role?:"fallback", scope?:"global"}`; raiz esperada só no escopo sessão, conferida antes da validação e rechecagem na fila); ambos owner-only. |
| `src/core/subagent-routing-bridge.js` | `name` (`spig-subagent-routing-bridge`), `apply` | Fachada isolada dos presets: `provide('subagents')` delegando ao `spigSubagentSelection.bridge` (ou ao nativo), com `spigSubagentRouting` verdadeiro somente com o serviço opcional presente. A ponte permanece no núcleo quando o seletor é retirado. |
| `src/client/subagent-selection-client.js` | `createSubagentSelectionClient()`, `createDraftStore`, `inheritedRoute()`, `sliderDirectory`, `nativePickerSelection`, `unavailableSelection`, `Section`, `mountLocales` | Aba Subagent: Sessão/Global, principal+reserva, **drafts** só no Save (`data-spig-subagent-save/discard`), `Slider` ou `ModelSelect`. `inheritedRoute()` exibe global/reserva herdada na sessão nova **sem gravar** (`effectiveGlobal`/`current` refletem, sem `set`). |
| `src/client/native-model-picker.js` | `createNativeModelPicker` → `{ModelSelect, modelPickerCss, modelPickerLocales}` | Seletor oficial vendored (`0.2.2-rc.5`, SHA fixo no header). |
| `scripts/vendor-native-model-picker.cjs` | pin de versão + `--check` | Gera o vendored a partir do DSH instalado; build normal não lê o ASAR. |

| Arquivo | Símbolo | Função |
|---|---|---|
| `src/client/subagent-model-dialog.js` | `subagentConfirmation`, `applySubagentModels` | Apply to all: confirma e salva a preferência, aplica o principal aos descendentes da raiz ou, em Global, a todos os subagentes sem exigir chat aberto. Inclui arquivados. |
| `src/components/subagent-selection/switch.js` | `createModelSwitch` | `spig-subagent.switch` (owner; prévia + token; self/children/tree/allChildren/all, nested, archived, from, to). |
| `src/components/subagent-selection/addressed.js` | `changeAddressedModel` | `model.select` ou `subagent-addressed-selection.json` v2 `{pending:[[id,createdAt,{selection,base,baseKnown,superseded}]]}` até resume; leitura v1, invalidação antes de nova escolha live. |

Provas: `test/subagent-addressed.test.mjs`, `test/subagent-addressed-dsh.test.mjs`, `test/subagent-model-dialog.test.mjs`.

## 6. Session Search — `src/components/session-search/`

`defaultEnabled:false`, `inject ['sessionQuery','workspaceRegistry','connection','loader']` (antes só `['sessionQuery','connection','loader']`). **Contrato A (arquivamento nativo):** busca exata read-only sobre `workspaceRegistry.archivedSessionIds` — arquivada = `search/not-found` na direta, excluída do lote global, antes de abrir qualquer corpo. Nunca consulta lixeira/Safe (`src/` não importa `readHiddenSessionIds` — fronteira congelada por teste).

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/session-search.js` | `sessionSearchComponent` | Descritor: id, `defaultEnabled:false`, inject + `installSessionSearch`. |
| `src/components/session-search/scan.js` | `SCAN_SESSION_DEFAULT/MAX_LIMIT` (20/100), `SCAN_GLOBAL_DEFAULT/MAX_LIMIT` (20/50), `SCAN_GLOBAL_MAX_IDS` (200), `SCAN_SNIPPET_CHARS` (240), `SCAN_YIELD_EVERY_BLOCKS`, `SearchError`, `normalizeTerm`, `parseSearchUnits`, `compileTermPattern`, `compileSearchQuery`, `requestFingerprint`, `encode/decodeCursor`, `excerpt`, `scanSessionRecords` | Scanner puro: AND literal, `"frase"` exata, snippet 240 chars, cursor opaco e deadline. |
| `src/components/session-search/runtime.js` | `SCAN_TIME_BUDGET_MS` (1500), `SCAN_GLOBAL_MAX_SESSIONS_PER_CALL` (25), `SEARCH_QUERY_VERSION` (2), `GLOBAL_CURSOR_VERSION` (3, índices no request original), `fingerprintSessionRequest`, `fingerprintGlobalRequest`, `recordsFromObservation`, `createSessionSearchHost`, `installSessionSearch` | Host read-only via `observeSession`/`filterSessions` (`projectionMode:'none'`); `workspaceRegistry` vem de `ctx.get` (sem override; sem ele a chamada falha em `search/unavailable`); `readArchived()` (cache por referência congelada) + `requireUnarchived()` revalidados antes/depois de cada observe; cursor global ancorado no `payload.ids` original (`startIndex`/`resume`); `finish()` poda hits arquivados no meio da página; folds em WeakMap por observação. Inclui subagentes `delegationDepth=1`. |
| `src/components/session-search/rpc.js` | `SCAN_SESSION_METHOD`, `SCAN_GLOBAL_METHOD`, `registerSessionSearchRpc` | `spig-search.scanSession {sessionId,term,limit≤100,cursor?}` e `.scanGlobal {ids≤200,term,limit≤50,cursor?}`; owner-only. Sem endpoint bulk novo; `registry` agora é lido de `ctx` (antes `dshHomePath`). |
| `src/client/session-search-client.js` | `createSearchHandoff`, `createSessionSearchClient` | Lazy: monta driver+find+global; abre sessão via `uiWorkspace` e entrega o termo ao find. |
| `src/client/search-driver.js` | `createSearchDriver` → `{scanSession, scanGlobal}`, `consumeSearchPages` | Transporte RPC com paginação (lotes de 200 ids no global); novo `canRequestPage`: revalida **cada lote** antes do RPC, aborta sem `search/partial`. |
| `src/client/search-find.js` | `createSearchFind` → `{open, dispose}` | Find in-session nos slots nativos (`header.utilities`, `shell.overlay`); navega por `loadThrough` + `CSS.highlights`. |
| `src/client/search-find-view.js` | `createSearchFindView` → `{Trigger, Panel}` | Só apresentação (contador, status, excerpt, atalhos). |
| `src/client/search-global.js` | `createSearchGlobal`, `dispose.controller` (`submit,setTerm,open,focus,refresh,getState`) | Busca global na sidebar: `archiveKnown`/`archiveReady` de `workspaces.list` (`phase:'ready'` + `state:'idle'`); `bodyEligible()` (pronto + não-`only` + não arquivada + visível); filtros `show` (títulos de arquivadas) / `only` (só títulos, sem RPC); `collectBodyIds()` + `pruneHits()` (desarquivar não ressuscita hit); `canRequestPage` por lote; abertura recusa arquivada (paridade nativa). |

## 7. Archive Manager — `src/components/archive-manager/`

`defaultEnabled:false`, `inject ['workspaceRegistry','sessionQuery','connection','loader']` (serviços internos opcionais via `ctx.get`: `sessionPersistence`, `sessionProjectionCache`, `sessions`, `agents`, `sessionController`, `workingDirectory`, `spillStore`). Lixeira com **deleção física real** (quando o host expõe `sessionPersistence.locate`) + **Safe** + Favoritos + Idle Cleanup + Quick Preview + Manutenção + Mover entre workspaces.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/archive-manager.js` | `archiveManagerComponent` | Descritor: id, `defaultEnabled:false`, inject + `installArchiveManager`. |
| `src/components/archive-manager/catalog.js` | `ALL_PROJECTS_ID` (`__all__`), `UNASSIGNED_PROJECT_ID`, `LIST_DEFAULT_LIMIT` (50), `LIST_MAX_LIMIT` (200), `VALID_SORTS`, `createArchiveCatalog` | Catálogo read-only de arquivadas e não arquivadas por projeto, com filtros de data, favoritas e ordenação, escondendo trash+Safe. |
| `src/components/archive-manager/search.js` | `ARCHIVE_SEARCH_DEFAULT/MAX_LIMIT` (20/50), `ARCHIVE_SEARCH_TIME_BUDGET_MS` (1500), `ARCHIVE_SEARCH_MAX_SESSIONS_PER_CALL` (25), `createArchiveSearch` | Full-text delimitado por escopo: arquivadas, todas as pastas (`__all__`), pasta+subpastas e Lixeira (reusa o scanner puro). |
| `src/components/archive-manager/preview.js` | `PREVIEW_MAX_MESSAGES` (8), `PREVIEW_MAX_TEXT_CHARS` (2000), `extractConversationMessages`, `findTextRange`, `buildPreview`, `createArchivePreview` | Preview rápido somente-leitura (`user`/`assistant`) sem desarquivar, centrado no termo buscado. |
| `src/components/archive-manager/idle.js` | `IDLE_MIN_DAYS`, `IDLE_MAX_DAYS`, `localDayBoundary`, `validDateRange`, `matchesDateRange`, `isIdleCandidate`, `filterIdleCandidates` | Limites de data no fuso local e elegibilidade de sessões ociosas protegendo favoritas, abertas, em execução e pendentes. |
| `src/components/archive-manager/favorites.js` | `FAVORITES_FORMAT`, `FAVORITES_MAX_IDS`, `defaultFavoritesPath`, `FavoritesStore` | Persistência atômica de favoritos (`archive-favorites.json`, teto de ids). |
| `src/components/archive-manager/settings.js` | `ARCHIVE_SETTINGS_FORMAT`, `DEFAULT_ARCHIVE_SETTINGS`, `defaultArchiveSettingsPath`, `ArchiveSettingsStore`, `SAFE_ID`, `ALL_FOLDERS_ID`, `MAX_FOLDER_DEPTH`, `ArchiveFolders` | Persistência atômica de preferências (`archive-settings.json`) e hierarquia de pastas/subpastas e descrições (`archive-folders.json`). |
| `src/components/archive-manager/explorer.js` | `resolveAuthorizedWorkspacePath`, `revealDirectoryInSystem`, `openAuthorizedWorkspaceFolder` | Abre pasta de workspace no Explorer com allowlist estrita por `workspaceId`. |
| `src/components/archive-manager/physical-delete.js` | `isJsonlPersistence`, `jsonlSessionDirectory`, `isSessionArtifactMissing`, `isSessionTranscriptUnavailable`, `estimatePathSize`, `listStoredHeaders`, `createPhysicalDeleter` | Deleção física segura (flush+detach, cache, cascata apenas `origin==='subagent'`, spill, guarda `lstat` contra symlinks, limpeza de registry/favoritos). |
| `src/components/archive-manager/orphans.js` | `isOrphanSubagent`, `createOrphanManager` | Diagnóstico e limpeza de subagentes órfãos cuja sessão pai sumiu do disco e da memória. |
| `src/components/archive-manager/cache-rebuild.js` | `CACHE_REBUILD_MAX_BATCH` (20), `cacheIdentity`, `createCacheRebuilder` | Diagnóstico e reconstrução read-only do `sessionProjectionCache` via `coldSnapshot`. |
| `src/components/archive-manager/session-lifecycle.js` | `migrationContext`, `migrationInProgressError`, `installSessionLifecycle`, `lifecycleFor`, `withReleasedSession` | Hooks reversíveis em `agents.create`/`resume` para soltar e reanexar sessões residentes ociosas durante migração. |
| `src/components/archive-manager/session-move.js` | `scanFirstZstdFrame`, `rewriteSessionArtifactCwd`, `moveSessionToWorkspace` | Migração segura entre workspaces (reescreve 1º frame zstd ou 1ª linha JSONL com backup e rollback completo). |
| `src/components/archive-manager/runtime.js` | `createArchiveManagerHost`, `installArchiveManager` | Compõe todos os módulos do Archive Manager com degradação graciosa e fila serial de operações em disco. |
| `src/components/archive-manager/rpc.js` | `ARCHIVE_METHODS` (29), `registerArchiveManagerRpc` | 29 RPCs `spig-archive.*` (**todos** owner-only): catálogo, busca, preview, archive/unarchive, idle, favoritos, settings, explorer, órfãos, cache, move, trash/purge físico e Safe. |
| `src/client/archive-manager-client.js` | `createArchiveManagerClient`, `ArchiveManagerPanel`, `createArchivedNavigator`, `setupSidebarTrash` | Abas Archived/Unarchived/Trash/Safe/Maintenance, toggle de entrada na Sidebar (`sidebar.panellist` + `main` largo), preview, filtros, favoritos, idle cleanup + undo, mover workspace e abrir arquivada mantendo arquivada. A lista e a busca de `sidebar.workspaces` excluem os IDs da Lixeira (`spig-archive.listTrash({ idsOnly: true })` → `sessionIds`), independentemente do atalho. Prova: `test/archive-manager-client-v2.test.mjs`. |

## 8. General Configs — `src/components/general-configs/`

`defaultEnabled:true`, `generalApiVersion: 2` (marcador consumido pelo `spig-dsh-supervisor`), `inject []`, `settingsSectionId:"spig-general"` (aba General).

Casa das pequenas features que não justificam um componente próprio. Cada uma tem arquivo, fork e interruptor próprios. Para criar outra: arquivo em `src/client/general-configs/`, entrada em `FEATURES`, parte em `scripts/build.mjs`, chave em `DEFAULT_GENERAL_CONFIGS` e linha nesta tabela.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/general-configs.js` | `generalConfigsComponent` (`generalApiVersion: 2`) | Descritor do menu geral; declara a geração 2 (supervisor) e registra o RPC. |
| `src/components/general-configs/store.js` | `DEFAULT_GENERAL_CONFIGS` (`sidebarBottom.settingsGear:true`, `conversationHeader.todoReminder:true`, `conversationHeader.todoReminderMessage:""` = texto padrão do client), `defaultGeneralConfigsPath`, `GeneralConfigsStore` | JSON `{version,settings}` com allowlist derivada de `DEFAULT_GENERAL_CONFIGS`; merge na fila + persist-then-publish; falha de leitura, envelope inválido ou versão futura bloqueia escrita até nova carga válida. |
| `src/components/general-configs/rpc.js` | `GENERAL_RPC_PREFIX` (`spig-general.`), `GENERAL_RPC_ENDPOINTS` (`get`,`update`), `dispatchGeneralRpc`, `registerGeneralRpc` | `POST /api/spig-general.get/update` (sem gate owner). |
| `src/components/general-configs/compaction-model.js` | `COMPACTION_SCOPES`, `COMPACTION_EFFORTS`, `CompactionModelStore`, `installCompactionRouting`, `summaryChunkBudget` | **Legado**: nenhum import produtivo em `src/`; só `test/compaction-model.test.mjs`, `scripts/check.mjs` e docs. |
| `src/client/general-configs-client.js` | `createGeneralConfigsClient` → `{name,inject,apply}` | Casca: preferências (`spig-general.get/update`, uma chamada por vez), aba General e um fork por feature ligada. Tudo vale como ligado até o host responder. Prova: `test/general-configs-client.test.mjs`. |
| `src/client/general-configs/settings-gear.js` | `createGeneralSettingsGear` | Engrenagem: registro único em `settings.launcher` com `priority:-100` (sombreia o AccountMenu nativo; desligar o devolve). |
| `src/client/general-configs/todo-reminder.js` | `createGeneralTodoReminder` | Botão em `conversation.session.header.utilities`, centralizado na coluna e ancorado por CSS ao rótulo da primeira aba, em qualquer layout (só o ícone quando o texto não cabe; em coluna muito estreita do PC, volta aos utilitários). Envia o texto salvo na aba General (`MessageEditor`; vazio = padrão) por `sessions.binding(id).session.prompt`: `steer` com o agente rodando, `queue` parado; some em subagente que não aceita mensagem. Depende de `data-conversation-tabs` do DSH: conferir a cada upgrade. |

## 9. Compaction Selector — `src/components/compaction-selector/`

`defaultEnabled:true`, `settingsSectionId:"spig-compaction-selector"`, `inject []`. Dono exclusivo da escolha do resumidor; sem escolha salva vale o modelo da conversa + teto do CLI.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/compaction-selector.js` | `compactionSelectorComponent` | Descritor: dono da preferência, `defaultEnabled:true`; monta store+board+routing+RPC e oferece `spigCompactionBudget.forSummary/forPrevention` enquanto montado. |
| `src/components/compaction-selector/store.js` | `COMPACTION_EFFORTS` (7: `default,off,low,medium,high,xhigh,max`), `isCompactionEffortId`, `COMPACTION_SCOPES` (`all`,`antigravity`), `defaultCompactionSelectorPath`, `legacyToolkitCompactionPath`, `legacySubscriptionsCompactionPath`, `validateSelection`, `migrateLegacySelection`, `migrateOnce`, `CompactionSelectorStore` | `{primary{provider,model,effort?}, fallback?, scope, useAntigravity?}` em `compaction-selector.json`; migra os 2 legados **uma vez** (tombstone `null` impede reimport). |
| `src/components/compaction-selector/recovery-plan.js` | `compatibleSummaryMessages`, `planRecoveryBlocks` | Transcrição inerte de ferramentas no CLI, mensagens sem procedência DSH e histórico de developer. Páginas com Unicode íntegro e fragmentos de registro identificados. |
| `src/components/compaction-selector/regional-plan.js` | `planSummaryRegions` | Agrupa regiões contíguas por tokens medidos, sem separar pares nativos. Equilibra a maior região sem comprar chamadas adicionais. |
| `src/components/compaction-selector/routing.js` | `RESOLVE_TIMEOUT_MS` (8 s), `STREAM_TIMEOUT_MS` (120 s), `MAX_ATTEMPT_BYTES` (4 MB), `installCompactionRouting`, `summaryChunkBudget`, `RECOVERY_MAX_CALLS`, `RECOVERY_PRESSURE_BYTES` | `llm/stream` só `purpose=compaction`. Antigravity autorizado: principal → reserva → Hydrogen médio se suportado → sessão. Pré-valida cada plano; 16 despachos e 300 s compartilhados por operação. Só entrega a síntese completa. |
| `src/components/compaction-selector/rpc.js` | `COMPACTION_RPC_PREFIX` (`spig-compaction.`), `COMPACTION_RPC_ENDPOINTS` (`get`,`set`,`notices`), `dispatchCompactionRpc`, `registerCompactionRpc` | `get {includeCatalog?}` → `{selection,providers,efforts}`; `set {value|null,...}` (só `{value:null}` limpa; revalida só a rota alterada); `notices {sessionId}`; **só `set` exige owner**. |
| `src/components/compaction-selector/notices.js` | `createNoticeBoard({limit=10,maxSessions=50})` | Board em memória por sessão. `recovery` registra contribuições e chamadas; `health` mostra na aba somente códigos e contagens validados, sem prompt, caminho ou erro bruto. O chat mostra só resultados confirmados. |
| `src/components/compaction-selector/outcome-event.js` | `safeCompactionOutcomeEvent` | Sanitiza o evento de journal (`outcome` + `reasonCode` allowlist). |
| `src/client/compaction-selector-client.js` | `createCompactionSelectorClient`, `createCompactionSelectorController`, `createNoticeSource`, `parseSelectionView`, `buildSetPayload`, `chatLineForSession`, `Section`, `ChatNoticeLine`, `CompactionChatNotice` | Aba Compaction (primary+fallback via `SettingsPicker`, escopo, `useAntigravity`) e linha no `turnTail` (`compaction-notice`) via notices aguardando `compaction/end`; a linha é ancorada por turno (`noticesForTurn`/`turnNumberOf` × `notice.turn` carimbado pelo host em `routing.js`), então só aparece no turno em que houve compactação. |
| `src/components/route-attempt.js` | `RESOLVE_TIMEOUT_MS` (8000), `declaresReasoningEffort`, `linkedController`, `awaitWithAbort` | Deadline de resolução + abort ligado, compartilhado por `compaction-selector/routing.js` e `subagent-selection/runtime.js`. |

## 10. Mobile — `src/components/mobile.js` + `src/components/mobile/` + `src/client/mobile*`

`defaultEnabled:true`, `settingsSectionId:null`, `inventoryRequired:true`. Legado `dsh-web-mobile`. Mobile em inglês, sem engrenagem. `POST /api/mobile-nav.session.delete` pelo Fetch autenticado de Connection; `/api/dsha/files/{prepare,resolve,content,release}` por webServer com origem e autorização do Host obrigatórias. Compressão a cargo do Host. Provas: `test/mobile-host.test.mjs`, `test/mobile-rearm.test.mjs`, `test/mobile-browser.e2e.test.mjs`, `test/mobile-isolation.test.mjs`, `test/mobile-collateral-guards.test.mjs`.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/mobile.js` | `mobileComponent` | Descritor: id `mobile`, title Mobile, `defaultEnabled:true`, `settingsSectionId:null`, legado `dsh-web-mobile`; monta `installMobileHost`. |
| `src/components/mobile/runtime.js` | `installMobileHost(ctx)` | Compõe lifecycle de deleção + rota `POST /api/mobile-nav.session.delete` (Fetch autenticado, corpo ≤1 MiB) + `installFileTransfers`; desregistra tudo no dispose do fork. |
| `src/components/mobile/delete-session.js` | `installSessionDeletionLifecycle(agents)`, `encodeSegment`, `projectKey(cwd)`, `deleteSession(deps, sessionId)` | Deleção só pelo `AgentHandle` público exato de `create`/`resume` (sem mapa privado); logs movidos para `.sessions-trash` com payload `*.trash` para o scanner não ressuscitar. |
| `src/components/mobile/file-transfer.js` | `MAX_FILE_BYTES` (5 GB), `CHUNK_BYTES` (256 KiB), `byteRange`, `FileTransfers`, `installFileTransfers(ctx)` | Fontes de download duráveis via `ctx.fs` composto (manifestos privados em `.dsha-file-transfers` sob a raiz do `sessionPersistence`); Range/ETag, teto de manifestos e release com 410 após liberar. |
| `src/components/mobile/host-file-picker.js` | `HOST_FILES_LIST_PATH`, `HOST_FILES_MAX_ENTRIES`, `crumbsFor`, `listHostDirectory`, `handleHostFilesList`, `installHostFilePickerRoute(ctx)` | Rota autenticada `GET /api/mobile-nav.host-files.list` (owner browser) para navegar diretórios do host fora do workspace via long-press no clipe do composer. |
| `src/client/mobile-client.js` | `createMobileClient(require)` (scoped-factory) | Entrypoint browser: junta os 4 estilos e instala toggle/arquivos da navegação mobile; auto-contido, sem engrenagem de footer. |
| `src/client/mobile/locales.js` | `MOBILE_NS`, `MOBILE_EN_LOCALE`, `FILE_SHARE_NS`, `FILE_SHARE_EN_LOCALE`, `ATTACHMENT_NS`, `ATTACHMENT_EN_LOCALE`, `NATIVE_FILE_COPY`, `makeEnglishTranslator` | Dicionários planos 100% inglês (mobile, file-share, attachments, ações nativas de arquivo), inlineados primeiro na factory. |
| `src/client/mobile/styles-base.js` | `MOBILE_STYLE_BASE` | Fatia base dos estilos (controles em qualquer largura); sem regras da engrenagem de footer e com safe-area via `--dsha-safe-area-inset-*`. |
| `src/client/mobile/styles-layout.js` | `MOBILE_STYLE_LAYOUT` | Fatia layout (comentários removidos só aqui para caber no teto por arquivo); todas as regras preservadas. |
| `src/client/mobile/styles-compat.js` | `MOBILE_STYLE_COMPAT` | Fatia compatibilidade (sobrescreve o layout na cascata, por isso vem depois dele). |
| `src/client/mobile/styles-misc.js` | `MOBILE_STYLE_MISC` | Fatia misc (composer hero, tablet, desktop). |
| `src/client/mobile/platform.js` | `MOBILE_QUERY`, `DESKTOP_QUERY`, `TOUCH_QUERY`, `TABLET_TOUCH_QUERY`, `installMobileEffect`, `detectIosWebKit`, `findFrame`, `getFrame`, `getDrawer`, `foreignModalOpen`, `onDrawerOpening`, `drawerOpening`, `softKeyboardUp`, `releaseTextFocus`, `openDrawerAfterKeyboard`, `VISIBLE_BAND_EVENT` | Plataforma: breakpoints/ponteiros, âncora do composer, detecção iOS WebKit, frame/drawer e banda visível; não conhece semântica de feature. |
| `src/client/mobile/core.js` | `createRafScheduler`, `createReconcilerCore`, `mutationDirtyKey`, helpers de zoom/pinch, attachment-mention, composer-clearance, `canShareFiles`, `deliverFile`, `readWholeFile` | Núcleo puro concatenado (12 módulos upstream + file-share-core): reconciler/RAF, zoom de imagem, menções de anexo, folga do composer, compat de sessões e entrega de arquivo. |
| `src/client/mobile/components.js` | `MobileNavToggle`, `openFilesPanel`, factories de share (`createFilePreviewShareButton`, `createFilesRowShare`, `createFileDeliveryActions`), `installNativeFileActions` | Componentes de UI: toggle de navegação, botão de arquivo do composer, painel de arquivos e controles de share/download nativo. |
| `src/client/mobile/effects-shell.js` | `createMobileReconciler`, efeitos de chrome/viewport/header/drawer | Efeitos de casca: phone-chrome, viewport-meta, header-metrics, reconciler-adapter, drawer (layer/close/session-log), panel-exit, selection-chrome e scroll-lock. |
| `src/client/mobile/effects-gestures.js` | `createGestureGuard`, sidebar-swipe, chip-touch, `image-lightbox-zoom` | Efeitos de gesto: guarda de gestos, swipe da sidebar, toque em chips de subagente/workspace/team e zoom de imagem. |
| `src/client/mobile/effects-composer.js` | `install*` de teclado/composer (enter-newline, guards, lift, clearance, paste, plus-toggle, file-picker, attachment-mention, model-menu) | Efeitos do composer: Enter vira quebra de linha, limpeza de teclado, folga do composer, guardas de paste/foco/menu e fullscreen de pergunta. |
| `src/client/mobile/effects-compat.js` | `install*` de compat (session-menu, file-share, file-viewer, aionui, preview-fullscreen, stats-line, plugin-card-tap, installed-list) | Efeitos de compatibilidade: menu de sessão via fiber, share de arquivo, viewer/preview fullscreen, stats, tap em card de plugin e lista de instalados. |

Ordem de inlineação da factory (`scripts/build.mjs`, `scoped-factory`): `locales` → `styles-base` → `styles-layout` → `styles-compat` → `styles-misc` → `platform` → `core` → `components` → `effects-shell` → `effects-gestures` → `effects-composer` → `effects-compat` → `mobile-client.js`. Sem sintaxe de módulo nos artefatos inlineados: declarações top-level no escopo compartilhado da IIFE.

### 10.1 Spig STT — `src/components/stt/` + `src/client/stt*`

Ditado ao vivo: o navegador captura e fala direto com o provedor; o host só guarda chaves e emite tickets. Decisões em `docs/STT-DESIGN.md`.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/stt.js` | `sttComponent` | Descritor: id `stt`, `defaultEnabled:true`, `settingsSectionId:spig-stt`; registra store e RPC. |
| `src/components/stt/providers.js` | `STT_PROVIDERS`, `isSttProvider`, `issueSttCredential`, `SttError` | Sete provedores por chave e o Nemotron local, nome da chave no cofre (`SPIG_STT_*_API_KEY`) e emissão de token temporário por conexão (chave direta em Muse/Gemini). |
| `src/components/stt/store.js` | `STT_LANGUAGES`, `SttSettingsStore` | Provedor, idioma e endereço do Nemotron em `stt.json` (persist-then-publish); arquivo ilegível fica somente leitura. |
| `src/components/stt/rpc.js` | `STT_RPC_PREFIX` (`spig-stt.`), `STT_RPC_ENDPOINTS` (`get`,`setKey`,`update`,`ticket`), `dispatchSttRpc`, `registerSttRpc` | Rotas só do dono, `no-store`; seleção restrita a provedores configurados; `transcribe` recebe WAV cru para o Nemotron. |
| `src/client/stt-client.js` | `createSttClient(require)` → `{name,inject,apply}` | Botão `conversation.input.left#spig-stt-mic` (order 11, após o clipe) e aba `stt`. |
| `src/client/stt/protocols.js` | `STT_PROTOCOLS`, `createSttTurns` | URL, handshake, áudio, fim e eventos de cada provedor; ordena turnos sobrepostos. |
| `src/components/stt/nemotron.js` | `normalizeNemotronAddress`, `transcribeWithNemotron`, `NEMOTRON_MAX_WAV_BYTES` | Repassa uma janela WAV ao servidor local (HTTP sem CORS) e devolve só o texto. |
| `src/client/stt/nemotron.js` | `createSttWindowSocket` | Janelas de 30 s com rascunhos e final refinado, na forma de um WebSocket. |
| `src/client/stt/session.js` | `createSttSession` | Fila, reconexão, renovação e encerramento de um ditado. |
| `src/client/stt/capture.js` | `createSttCapture`, `createSttResampler` | Microfone → AudioWorklet → PCM16 16 kHz em blocos de 100 ms. |
| `src/client/stt/draft.js` | `createSttDraft` | Substitui só o próprio texto provisório no composer e respeita edições do usuário. |
| `docs/STT-DESIGN.md` | decisões do componente | Caminho dos dados, autenticação sem headers, HTTPS e limites. |

Provas: `test/stt-host.test.mjs`, `test/stt-client.test.mjs`.

### 10.2 SPIG Ops — `src/components/operations/`

Eficiência e proteção opcional do PowerShell no Windows, desligadas por padrão. Nenhum provedor depende dele. É dono das métricas locais de uso e do Fast Mode do Antigravity; ponte, permissões, transporte e limites continuam em Subscriptions.

| Arquivo | Exports | Função |
|---|---|---|
| `src/components/operations.js` | `operationsComponent` | Descritor sem injeção obrigatória: publica o serviço e registra as rotas quando houver web. |
| `src/components/operations/service.js` | `EFFICIENCY_SERVICE`, `createEfficiencyService` | Contrato síncrono `spigOpsEfficiencyV1`, consultado com `ctx.get`: `record`, `fastEnabled`, `fastOffer`, `fastViews`. |
| `src/components/operations/series.js` | `EfficiencySeries`, `SeriesError` | Totais diários comuns a todos os processos do mesmo `DSH_HOME`: importação única do legado, gerações, pausa, limpeza e arquivo ilegível preservado. |
| `src/components/operations/samples.js` | `toDay`, `readDays`, `mergeDays`, `createCacheWatch` | Valida amostras e linhas, cobertura de cache e perda de cache por causa (só em memória). |
| `src/components/operations/lock.js` | `withFileLock`, `replaceFile` | Trava entre processos, com retomada quando o dono morreu, e troca atômica de arquivo. |
| `src/components/operations/fast-mode.js` | `FastMode` | Interruptor do Fast Mode em `operations-efficiency.json`; herda a escolha antiga até haver uma nova. |
| `src/components/operations/agy-fast.js` | `fastOffer`, `fastViews` | Política pura do Fast Mode: o que anunciar e quais posições manter. |
| `src/components/operations/powershell.js` | `PowerShell` | Windows: lê `shell.program`, verifica a versão pelo executor do DSH, registra `spig_pwsh_status` (só consulta) e protege apenas `pwsh` com `tools.guard` quando solicitado. Sem dependência do plugin externo. |
| `src/components/operations/output-filter.js` | `stripAnsiAndSpinners`, `computeWaterFillBudgets`, `filterShellOutput` | Normalização ANSI/spinner, water-filling, folding de fases verdes, alertas exit-0 e Head-Tail (28%/72%) em falhas de shell. |
| `src/components/operations/error-hydrate.js` | `hydrateErrorContext`, `parseErrorLocations`, `resolveInsideCwd` | Hidratação de contexto de código (±2 linhas, até 3 locais) em falhas de build/teste, confinada ao `cwd` e bloqueando arquivos sensíveis. |
| `src/components/operations/path-suggest.js` | `suggestPaths`, `clearPathSuggestCache` | Sugestão rápida (<40 ms) de caminhos existentes no workspace em erros `ENOENT`. |
| `src/components/operations/edit-hints.js` | `detectWhitespaceMismatchHint`, `findClosestRegionSnippet`, `buildEditFailureHint` | Diagnóstico de tabs/espaços, CRLF/LF e região mais próxima em falhas de `edit`/`apply_patch`. |
| `src/components/operations/post-execute.js` | `enrichPostExecute`, `registerPostExecuteEnrichment` | Waterfall `tools/post-execute` transparente (shell filter + error-hydrate, ENOENT suggest, edit hints e aviso multimodal `>150k` via `tokenMeter`). |
| `src/components/operations/outliners.js` | `detectLanguage`, `parseOutline`, `getFileOutline`, `formatOutline`, `clearOutlineCache` | Outliner léxico multi-linguagem com formatador `outline`/`skeleton` e cache LRU validado por `(mtimeMs, ctimeMs, size, ino, dev)`. |
| `src/components/operations/read-slices.js` | `executeReadSlices` | Tool nativa `read_slices` com `slices`, `lineRanges` (`path:start-end`) e `symbols` (`path::fn,Class.method`) sob orçamento water-filling. |
| `src/components/operations/batch-search.js` | `executeBatchSearch` | Tool nativa `batch_search` (até 8 queries: `text`, `regex`, `symbol` def-first, `related`, `fuzzy`, `glob` com `mtime`, `git` read-only hardened). |
| `src/components/operations/agent-tools.js` | `AgentTools`, `createReadonlyToolDefinitions`, `COMPACT_EFFICIENCY_RULES` | Registro nativo por perfil (`off`/`readonly`/`full`), `isConcurrencySafe`, `systemPrompt.section` estável e persistência em `operations-agent-tools.json`. |
| `src/components/operations/run-checks.js` | `createRunChecksTool`, `executeRunChecks` | Tool nativa `run_checks` (perfil `full`): executa até 8 verificações concorrentes via serviço `shell` + guarda PS7, `failFast`, filtro ANSI e `error-hydrate`. |
| `src/components/operations/session-snapshot.js` | `buildWorkspaceSnapshot` | Snapshot compacto e estático (opt-in) do workspace: árvore de topo + `git status`/`log` read-only hardened. |
| `src/components/operations/capabilities.js` | `createHostCapabilities`, `isAndroidHost`, `isSafeSnapshotCwd`, `probeAntigravityAvailable`, `hasUsableShell`, `probeCommand` | Detecção de capacidades do host (Windows, Android/Termux, `shell`, `git`, Antigravity, snapshot seguro) com observação dinâmica do serviço `shell`. |
| `src/components/operations/rpc.js` | `registerOperationsRpc` | `status`, `metrics` (`pause`, `resume`, `clear`, `forget-legacy`), `fast`, `tools` e `powershell` (`{}` verifica, `{enabled: boolean}` salva e verifica), só para o dono, com `capabilities`. |
| `src/client/operations-client.js` | `createOperationsClient` | Aba Spig Ops (PT/EN): Fast Mode, ferramentas nativas, cartão PowerShell no Windows e métricas dos provedores adaptados às capacidades do host. |

PowerShell: o controle vale para as janelas que usam o mesmo `DSH_HOME` com SPIG Ops ativo. O bloqueio impede o despacho do comando do agente em versões anteriores à 7 ou não verificadas. A consulta de versão é fixa, feita pelo executor, e não depende de liberar a ferramenta. A Microsoft Store exige a confirmação do usuário no PC do DSH. Reinicie o DSH após instalar: o executor guarda o caminho em memória. Não muda `pwshPath` nem desativa outra proteção. Para migrar, confirme a versão e a proteção ativa no SPIG Ops antes de desativar `dsh-win-pwsh7` em Plugins.

Provas: `test/ops-capabilities.test.mjs`, `test/ops-powershell.test.mjs`, `test/ops-powershell-dsh.test.mjs`, `test/ops-efficiency-port.test.mjs`, `test/ops-efficiency-series.test.mjs`, `test/ops-efficiency-client.test.mjs`, `test/ops-fast-mode.test.mjs`, `test/ops-agy-continuity.test.mjs`, `test/universal-removal.test.mjs`.

## 11. Core — `src/core/`

| Arquivo | Exports | Função |
|---|---|---|
| `src/core/session-query-library.js` | `loadSessionQueryLibrary` | Busca e Arquivo: resolução da biblioteca nativa via Loader ou escopo do plugin com configuração externa. Prova: `test/query-resolution.test.mjs`. |
| `src/core/agent-handle-capture.js` | `withSessionOperation`, `withSessionOperations` | Uma captura por serviço de agentes, geração, exclusão mútua e restauração dos descritores no último consumidor. |
| `src/core/agent-safe-protection.js` | `readSafeProtection`, `safeProtectionForDeps` | Proteção persistida do cofre mesmo sem o componente montado; recusa em caso de incerteza. |
| `src/core/session-scan.js` | scanner compartilhado | Leitura compatível de sessões para o catálogo e a busca. |
| `src/core/compaction-prompt.js` | `activeRequestStart`, `publicHistoryBytes` | Núcleo de preparação e medição do prompt de compactação. |
| `src/core/compaction-outcome-event.js` | `safeCompactionOutcomeEvent` | Normalização dos eventos de resultado, sem depender de um seletor instalado. |
| `src/core/compaction-journal.js` | `loadCompactionJournal` | Registro opcional de diagnóstico, sem dependência obrigatória do provedor. |
| `src/core/compaction-switch-wire.js` | `markSwitchSummaryMessages`, `isSwitchSummaryMessages` | Identidade da instrução de resumo por chamada. |
| `src/core/registry.js` | `createComponentRegistry(components)` → `{list,get,has,defaults}` | Registro puro; valida id único e deriva defaults de `defaultEnabled !== false`. |
| `src/core/state-store.js` | `ComponentStateStore`, `defaultStatePath` | `components.json` (`{version,components,providerOrder?:{enabled,ids,hidden?}}`), persist-then-publish com tmp+rename; bloqueia gravação após falha de leitura, corrupção ou versão futura. |
| `src/core/lifecycle.js` | `ToolkitComponentManager` (`mountEnabled`, `setEnabled`, `setProviderOrder`, `status`, `statusOf`, `subscribe`, `disposeAll`) | Monta cada componente em fork Cordis isolado, cacheia conflito, serializa mudanças, emite snapshot (`instanceId`, `revision`, `identity`, `components`) e classifica estado `disabled/conflict/failed/active/waiting/unavailable`. |
| `src/core/conflict-detector.js` | `enabledBundles(ctx, signal)`, `detectLegacyConflict(ctx, component, bundles)` | Detecta o runtime Cordis pelo nome e lê os módulos ativos via `listPlugins()` (fallback `listBundles()`) antes da montagem, nunca em `status()`. |
| `src/core/rpc.js` | `TOOLKIT_RPC_PREFIX`, `TOOLKIT_RPC_ENDPOINTS` (`status`,`setComponent`,`setProviderOrder`,`checkVersions`), `dispatchToolkitRpc`, `registerToolkitRpc` | `POST /api/spig-toolkit.status|setComponent|setProviderOrder|checkVersions` + `GET /api/spig-toolkit.events` (SSE), no envelope `client-request/rpcId`. |
| `src/core/versions.js` | `GITHUB_REPO`, `parseSemver`, `compareSemver`, `createVersionChecker` | Consulta releases/tags no GitHub (`spigknot/spig-dsh-toolkit`) pelo Host com cache TTL e semver para a seção Versions. Prova: `test/versions.test.mjs`. |
| `src/core/trash-registry.js` | `TRASH_FORMAT`, `PURGE_TOKEN_TTL_MS` (2 min), `TrashError`, `defaultTrashPath`, `defaultSafePath`, `withRegistryLock`, `readHiddenSessionIds`, `TrashStore`, `peekPurgeToken` | Lixeira e Cofre: `archive-trash.json`/`archive-safe.json` v2 (lê v1); lock de diretório compartilhado entre instâncias/processos + sync de disco; Cofre sem purge. `beginPurge`/`reserveSessions` persistem `purging` antes da exclusão. `completePurge` finaliza pai e descendentes; `abortPurge` só após recusa pré-efeito. |
| `src/core/agy-fast-view.js` | `renderFastView`, `symbolKey`, `FAST_ITEMS`, `FAST_CALL_ID` | Vocabulário comum do Fast Mode: monta o trecho a partir de posições validadas, nunca de texto recebido. Prova: `test/ops-fast-mode.test.mjs`. |
| `src/core/browser-owner.js` | `isBrowserOwner`, `admittedBrowserOwner` | DSH 0.3: autenticação por Peer de login no Device Hub, sem promover clientes de API a navegador. Prova: `test/search-host-rpc.test.mjs`. |
| `src/core/build-identity.js` | `computeBuildIdentity`, `compareBuildIdentity`, `getDefaultBuildIdentity` | SHA-256 (16 hex) de `package.json` + `lib/index.js` + patches + `src/**` + `components/**`, excluindo `lib/client.js` (evita hash circular). Normaliza CRLF e ignora diretórios transitórios do editor. O SHA-256 do tarball é calculado sobre os bytes originais. |

## 12. Scripts, locale, docs, testes, CI

| Arquivo | Função |
|---|---|
| `scripts/build.mjs` (`buildClientBundle`) | Gera `lib/client.js` de 11 entradas (`subscriptions`, `thinking-provider`, `native-model-picker`, `settings-picker`, `subagent-selection`, `session-search`+4 partes, `compaction-selector`, `general-configs`+2 partes, `archive-manager`, `mobile` scoped-factory com 12 partes em `mobile/`, `stt` scoped-factory com 5 partes em `stt/`); normaliza LF; `--check` compara byte a byte. |
| `scripts/check.mjs` | `node --check` em `lib/src/scripts/components` + `translate/responses.js` + `translate/chat-completions.js` + import dos módulos de rota + paridade `lib/client.js` × build + os dois gates do mapa, ambos importados estaticamente (checker apagado quebra a resolução ESM antes de qualquer trabalho, sem mecanismo extra de presença). |
| `scripts/check-map.mjs` (`listFiles`, `inScope`, `citedPaths`, `checkMapCoverage`) | Gate de **inventário**: compara o conjunto exato de fontes rastreadas no escopo com o conjunto de paths canônicos citados na 1ª coluna das tabelas; acusa órfão, ausente (path citado que não existe) e duplicata. `git ls-files -z --cached --others --exclude-standard`, falha fechado sem Git; sem inferência de basename. |
| `scripts/code-map.mjs` | Gate de **rotas e espelho**: `## Rotas por tarefa` (ids kebab-case únicos, ≥1 link por coluna de arquivo e de prova, destinos relativos vivos, sem âncoras/espaços) e bloco curado (`<!-- code-map:begin/end -->`, ≤900 chars, sem data/hash/bytes) espelhado verbatim em `AGENTS.md`. `--check` compara; `--sync` regrava só o bloco. |
| `test/check-map.test.mjs` | Fixtures do gate de inventário: colisão de basename na mesma área, arquivo removido ainda citado, duplicata de linha e escopo declarado. |
| `test/code-map.test.mjs` | Fixtures do gate de rotas/espelho: id duplicado, destino morto, âncora no destino e bloco divergente do `AGENTS.md`. |
| `scripts/safe-worktree-remove.mjs` (`findLinks`, `findEscapingLinks`, `removeTreeSafely`, `isRegisteredWorktree`) | Removedor guardado de worktrees: recusa caminho fora de `git worktree list` ou checkout principal (exit 2); sem `--force` bloqueia listando `path -> alvo`; com `--force` desfaz só o link (`unlink`/`rmdirSync` no reparse point, nunca o conteúdo) e então remove + `prune`. Exit 0 removido, 1 uso/IO, 2 recusa. |
| `docs/INTEGRIDADE-E-CONCORRENCIA.md` | Decisões de persistência, concorrência, recuperação e compatibilidade após a auditoria. |
| `scripts/run-tests.mjs` | Wrapper `node --test`: todos os `test/*.test.mjs`, arquivos focados, ou gate `DSH_STRICT_INTEGRATION=1` (rejeita skip/TODO). |
| `scripts/strict-integration.mjs` + `scripts/strict-integration-reporter.mjs` | Roda testes dentro do DSH instalado (Electron via ASAR) e reporta TAP por arquivo. |
| `scripts/benchmark-antigravity-fast.mjs` | `runBenchmark`: leituras, investigação, logs, releitura, tarefa integrada com sinal de delegação simulado, diagnóstico, plano de renomeação e continuidade com conferência de métricas (`--scenarios integrated,diagnose,rename,continuity`) ACP OFF/ON, offline por padrão, Hydrogen Low somente com `--live`. Prova: `test/benchmark-antigravity-fast.test.mjs`. |
| `docs/ANTIGRAVITY-FAST-MODE.md` | Fast Mode (Beta) exclusivo do Google. Provas: `test/antigravity-fast-mode.test.mjs`, `test/subscriptions-agy-fast-host.test.mjs`, `test/subscriptions-agy-fast-ui.test.mjs`. |
| `docs/ANTIGRAVITY-RECUPERABILIDADE.md` | Limites, proteção da resposta e critérios de recuperação. Provas: `test/agy-regional-dsh.test.mjs`, `test/compaction-regional-routing.test.mjs`, `test/compaction-recovery-plan-dsh.test.mjs`, `test/thinking-compaction-active-turn.test.mjs`. |
| `scripts/diagnose-antigravity.mjs` + `scripts/antigravity-live-parity.mjs` | Resumo read-only do journal + fingerprints; `--check-live` → `0` paridade, `1` drift, `2` unknown/inativo. |
| `scripts/session-handoff.mjs` | Gerador determinístico de handoff de sessão v4 (só stdlib, sem rede/API): trilha de modelos, turnos, tarefa recente orçada, checkpoints, pendências, erros e arquivos citados; `--session/--reports/--out/--tail-turns`. |
| `scripts/analyze-session.mjs` | `analyzeSessionJsonl`, `formatReport` — analisador offline read-only de logs `.jsonl` de sessão (tokens, cache hit ratio, releituras redundantes e bloat de shell sem imprimir prompts/credenciais). |
| `scripts/subagent-presets.mjs` (`adaptPreset`) | Regenera/valida `subagent-presets.patch.yml` a partir do `dsh-web-app` instalado (`--check`). |
| `scripts/verify-release.mjs` (`verifyReleaseTarball`) | Valida tgz: `package.json`, `lib/client.js` e identidade host×client. |
| `scripts/install-hooks.mjs` | `core.hooksPath=.githooks` (com `GIT_CONFIG_COUNT=0`). |
| `locale/en.json`, `locale/pt-BR.json` | Só `meta {title,description,detail}`; i18n de UI fica nos bundles. |
| `.githooks/pre-commit` | Roda `npm run check` + `npm test`; falha bloqueia o commit. |
| `.github/workflows/check.yml` | `check` + `test` em `ubuntu-latest`, Node 24, `DSH_STRICT_INTEGRATION=0` (não é o gate de release). |
| `docs/ARCHITECTURE.md`, `docs/SUBSCRIPTION-AGGREGATORS.md`, `docs/SUBSCRIPTIONS-RESPONSES-CONTRACT.md`, `docs/SUBAGENT-MODEL-DESIGN.md`, `docs/RODADAS-SELETORES-FALLBACK.md`, `docs/COMPACTION-SELECTOR-DESIGN.md`, `docs/SESSION-SEARCH.md`, `docs/archive-manager-design.md`, `docs/archive-manager-v2.md`, `docs/WORKTREES-E-TESTES-ISOLADOS.md`, `docs/ANTIGRAVITY-DIAGNOSTICO.md`, `docs/MAPA-GERAL-SPIG-DSH-TOOLKIT.md`, `docs/PROMPT-EXECUTOR-ACEITE-COMPACTION-SELECTOR.md`, `docs/PROMPT-COMPACTION-SELECTOR-ESPECIALISTA.md`, `docs/RELATORIO-COMPACTION-SELECTOR.txt`, `docs/mobile-collateral-audit-report.md` | Arquitetura/layout (`ARCHITECTURE.md`, fonte da verdade); agregadores e cotas (`SUBSCRIPTION-AGGREGATORS.md`); wire Responses/Chat/Messages com `replayState` e `call_id` ≤64 (`SUBSCRIPTIONS-RESPONSES-CONTRACT.md`); rota de subagentes (`SUBAGENT-MODEL-DESIGN.md`); decisão e evidências dos seletores (`RODADAS-SELETORES-FALLBACK.md`); design do resumidor (`COMPACTION-SELECTOR-DESIGN.md`); Contrato A (`SESSION-SEARCH.md`); independência do Archive (`archive-manager-design.md`); v2 em 3 fases (`archive-manager-v2.md`); detalhe de worktrees, incidente de data-loss e exit codes (`WORKTREES-E-TESTES-ISOLADOS.md`); detalhe de journal, correlação de budget e limites (`ANTIGRAVITY-DIAGNOSTICO.md`); **histórico** de integração, não roteador (`MAPA-GERAL-SPIG-DSH-TOOLKIT.md`); prompts de aceite (2), relatório selado (`.txt`) e relatório de auditoria/correções do componente Mobile (`mobile-collateral-audit-report.md`). |
| `test/aggregator-catalog.test.mjs`, `test/aggregators-runtime.test.mjs`, `test/anthropic-tool-id.test.mjs`, `test/antigravity-acp-attachment-names-dsh.test.mjs`, `test/antigravity-acp-bridge.test.mjs`, `test/antigravity-acp-client.test.mjs`, `test/antigravity-acp-dsh.test.mjs`, `test/antigravity-acp-transport.test.mjs`, `test/antigravity-budget-contract.test.mjs`, `test/antigravity-budget-diagnostic.test.mjs`, `test/antigravity-cli-adapter.test.mjs`, `test/antigravity-cli-catalog.test.mjs`, `test/antigravity-cli-local.test.mjs`, `test/antigravity-cli-overflow-dsh.test.mjs`, `test/antigravity-cli-recovery.test.mjs`, `test/antigravity-context-delivery.test.mjs`, `test/antigravity-live-parity.test.mjs`, `test/antigravity-render-buckets.test.mjs`, `test/antigravity-timeouts.test.mjs`, `test/antigravity-tool-bridge-dsh.test.mjs`, `test/antigravity-tool-bridge-route.test.mjs`, `test/antigravity-tool-bridge.test.mjs`, `test/archive-manager-audit-client.test.mjs`, `test/archive-manager-audit-host.test.mjs`, `test/archive-manager-catalog.test.mjs`, `test/archive-manager-client-v2.test.mjs`, `test/archive-manager-phase1.test.mjs`, `test/archive-manager-phase2.test.mjs`, `test/archive-manager-phase3.test.mjs`, `test/archive-manager-rpc.test.mjs`, `test/archive-manager-safe-client.test.mjs`, `test/archive-manager-safe.test.mjs`, `test/archive-manager-search.test.mjs`, `test/archive-manager-trash.test.mjs`, `test/bundle-parity-contract.test.mjs`, `test/codex-route-dsh.test.mjs`, `test/commandcode-login.test.mjs`, `test/commandcode-provider.test.mjs`, `test/compaction-chunks.test.mjs`, `test/compaction-model.test.mjs`, `test/compaction-selector-client.test.mjs`, `test/compaction-selector-host.test.mjs`, `test/compaction-selector-routing.test.mjs`, `test/general-configs-client.test.mjs`, `test/general-configs-persistence.test.mjs`, `test/host-commandcode-login.test.mjs`, `test/host-subscriptions-glue.test.mjs`, `test/lifecycle-journal.test.mjs`, `test/model-picker-browser.test.mjs`, `test/model-switch-compaction-dsh.test.mjs`, `test/muse-provider.test.mjs`, `test/opencode-provider.test.mjs`, `test/opengateway-account.test.mjs`, `test/opengateway-client.test.mjs`, `test/opengateway-client-browser.test.mjs`, `test/fixtures/opengateway-client-browser.js`, `test/opengateway-provider.test.mjs`, `test/subscriptions-active-quota.test.mjs`, `test/provider-settings-contract.test.mjs`, `test/release-identity.test.mjs`, `test/safe-worktree-remove.test.mjs`, `test/same-model-compaction-dsh.test.mjs`, `test/search-browser.e2e.test.mjs`, `test/search-client-stack.test.mjs`, `test/search-contract-a-client.test.mjs`, `test/search-contract-a-host.test.mjs`, `test/search-contract-a-native-dsh.test.mjs`, `test/search-driver.test.mjs`, `test/search-find-view.test.mjs`, `test/search-find.test.mjs`, `test/search-global-dom.test.mjs`, `test/search-global.test.mjs`, `test/search-handoff.test.mjs`, `test/search-host-dsh.test.mjs`, `test/search-host-rpc.test.mjs`, `test/search-host-runtime.test.mjs`, `test/search-host-scan.test.mjs`, `test/search-native-sidebar.test.mjs`, `test/search-ownership.test.mjs`, `test/session-handoff.test.mjs`, `test/session-search-component.test.mjs`, `test/session-search-isolation.test.mjs`, `test/strict-integration-gate.test.mjs`, `test/subagent-preset.test.mjs`, `test/subagent-selection-client-rebind.test.mjs`, `test/subagent-selection-client.test.mjs`, `test/subagent-selection-dsh.test.mjs`, `test/subagent-selection-fallback-store.test.mjs`, `test/subagent-selection.test.mjs`, `test/subagent-settings-integration.test.mjs`, `test/subscription-aggregators-browser.test.mjs`, `test/subscriptions-direct-frontend.test.mjs`, `test/subscriptions-direct-layout.test.mjs`, `test/subscriptions-responses-replay.test.mjs`, `test/subscriptions-status-contract.test.mjs`, `test/thinking-compaction-active-turn.test.mjs`, `test/thinking-migration-offer.test.mjs`, `test/thinking-provider-overlay.test.mjs`, `test/toolkit-client-lifecycle.test.mjs`, `test/toolkit-toggle-dsh.test.mjs`, `test/toolkit.test.mjs`, `test/translate-responses-call-id.test.mjs` | Um arquivo por comportamento travado (node --test via scripts/run-tests.mjs); agrupamento por área fica nas rotas do topo, não numa contagem. |

## 13. Cola rápida — RPCs e JSONs

| Área | RPCs | Persistência |
|---|---|---|
| Toolkit | `POST /api/spig-toolkit.status`, `.setComponent`, `.setProviderOrder`, `.checkVersions` (salvamento automático e inclusão de IDs novos), `GET .events` (SSE) | `plugins/spig-dsh-toolkit/components.json` |
| Subscriptions | 31 endpoints `/api/subscriptions-auth.*` no Host | `plugins/subscriptions/auth.json` (0600), `agy-metrics.json` (legado congelado, só lido na importação do SPIG Ops), `muse-usage/<hash>.json` (cotas do evento SSE `response.subscription_usage` por conta), `proxy.json`, `models.json`, `model-defaults.json`, `model-speeds.json`, `provider-settings.json`, `subscriptions-lifecycle.log` |
| Subagentes | `POST /api/spig-subagent.get/set/switch` (owner; `scope:global`, `role:fallback`) | `plugins/spig-dsh-toolkit/subagent-model-selection.json` (0600). Herança chega ao picker sem persistir (`inheritedRoute`). |
| Busca | `spig-search.scanSession`, `spig-search.scanGlobal` (owner; lote global ≤200 ids) | nada (cursores stateless, `GLOBAL_CURSOR_VERSION:3` no global); elegibilidade = `workspaceRegistry.archivedSessionIds` lido em tempo de chamada |
| Archive | 29 métodos `spig-archive.*` (owner) | `archive-trash.json`, `archive-safe.json`, `archive-favorites.json`, `archive-settings.json` (purge executa deleção física quando suportado) |
| General | `POST /api/spig-general.get/update` | `general-configs.json` |
| STT | `POST /api/spig-stt.get/setKey/update/ticket/transcribe` (owner) | `stt.json`; chaves no cofre `credentials` do DSH |
| SPIG Ops | `POST /api/spig-operations.status/metrics/fast/powershell` (owner) | `operations-efficiency-metrics.json`, `operations-efficiency.json`, `operations-powershell.json` |
| Compaction | `POST /api/spig-compaction.get/set/notices` (só `set` owner) | `compaction-selector.json` (legados migrados 1×) |
| Mobile | `POST /api/mobile-nav.session.delete` (Fetch autenticado, streaming até 1 MiB); `/api/dsha/files/{prepare,resolve,release}` (POST) e `/content` (GET/HEAD) | Manifestos em `.dsha-file-transfers/` sob a raiz do `sessionPersistence`; deleção move logs para `.sessions-trash` (`*.trash`) |

## 14. Regras operacionais

- Gates antes de todo commit: `npm run check && npm test`; nunca `--no-verify`/`--force`.
- Gate de release: `DSH_STRICT_INTEGRATION=1` com o DSH instalado (`DSH_INSTALL_DIR`, `DSH_NODE_EXECUTABLE`), sem skips.
- `npm run build` regenera só `lib/client.js`; o host carrega `src/` e `components/*/lib/` direto.
- Diagnóstico Antigravity: `node scripts/diagnose-antigravity.mjs [sessão] [--check-live]` (não vaza prompt/credencial).
- `components/subscriptions/lib/index.js` e `components/subscriptions/lib/client.js` são bundles versionados (regiões `//#region src/...`), com módulos irmãos extraídos: região sem irmão edita-se no bundle; região com irmão exige paridade (o `bundle-parity-contract` roda o código de dentro do bundle). `lib/client.js` da raiz é artefato do build, não fonte.
- Worktrees: nunca symlink/junction `node_modules` para fora do worktree; remover só com `node scripts/safe-worktree-remove.mjs <path> [--force]`. Ver `AGENTS.md` § Worktrees.
- `npm run check` roda as duas verificações: `scripts/check-map.mjs` acusa fontes sem linha, caminhos ausentes e duplicatas nas tabelas do inventário; `scripts/code-map.mjs --check` valida os IDs, os links das rotas e o espelho em `AGENTS.md`. O inventário considera arquivos rastreados e novos não ignorados em `src/`, `components/`, `scripts/`, `docs/`, `locale/`, `lib/*.js` e nos manifests raiz declarados. Não exige linhas para `*.map`, `*.d.ts` ou `components/thinking-provider/locale/**`.
- Cobertura é por **path canônico**: cada linha do inventário cita o arquivo por caminho relativo completo à raiz (`src/core/rpc.js`), e o gate compara o conjunto de fontes com o conjunto citado — basename solto não cobre nada. Seções declaram a base só como contexto de leitura, nunca como atalho de cobertura.
- `*.d.ts` acompanha o `.js` no mesmo commit; nunca commitar tipos sem o módulo. Sem diretório novo de primeiro nível em `src/` sem seção própria; locale novo segue o padrão `en/ja/ko/zh`.
- Bloco curado entre `<!-- code-map:begin -->` / `<!-- code-map:end -->`: é a única parte espelhada verbatim no `AGENTS.md`, sem data, hash ou contagem. Edite o mapa e rode `node scripts/code-map.mjs --sync` — nunca edite os dois lados à mão; o `check`/hook não reescreve nada, só compara.
