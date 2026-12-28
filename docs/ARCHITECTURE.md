# Arquitetura Modular — `spig-dsh-toolkit`

O `spig-dsh-toolkit` consolida múltiplos plugins do DeepSeek Harness (DSH) em um único bundle modular com ativação e desativação independente por componente.

## Visão geral

```
spig-dsh-toolkit/
├── cordis.patch.yml                # Registra somente o orquestrador
├── subagent-presets.patch.yml      # Overlay gerado dos presets (`standard`, `ptc`, `cordis`) para isolar `subagents` na delegação
├── package.json                    # Manifesto do bundle (Host + Client + export `./subagent-routing` + locales + ícone)
├── icon.svg                        # Ícone do plugin
├── locale/                         # Metadados localizados (en, pt-BR)
├── lib/
│   ├── index.js                    # Entrypoint Host (Cordis)
│   └── client.js                   # Bundle Client gerado por scripts/build.mjs
├── src/
│   ├── core/
│   │   ├── registry.js             # Registro declarativo de componentes
│   │   ├── state-store.js          # Persistência atômica de toggles ($DSH_HOME/plugins/spig-dsh-toolkit/components.json)
│   │   ├── conflict-detector.js    # Detecção de plugins legados ativos simultaneamente
│   │   ├── lifecycle.js            # Orquestrador de mount/unmount via Cordis forks
│   │   └── rpc.js                  # Rotas Fetch `/api/spig-toolkit.*`
│   ├── components/
│   │   ├── subscriptions.js        # Definição do componente Subscriptions
│   │   ├── thinking-provider.js    # Definição do componente Model Picker
│   │   ├── general-configs.js      # Definição do componente General Configs
│   │   ├── general-configs/        # Preferências das pequenas features e RPC /api/spig-general.* (get/update)
│   │   ├── compaction-selector.js  # Definição do componente Compaction Selector
│   │   ├── compaction-selector/    # Preferência do resumidor, fallback, roteamento, RPC e dimensionamento do recovery
│   │   ├── mobile.js               # Definição do componente Mobile (8º componente)
│   │   ├── mobile/                 # Runtime host: compressão de resposta, deleção de sessão, transferência de arquivos
│   │   └── subagent-selection/     # Seleção de modelo/esforço por sessão raiz (runtime.js, store.js, rpc.js, bridge.js)
│   └── client/
│       ├── toolkit-client.js       # UI de Settings + Plugins detail (plugins.bundle.config) + orquestrador
│       ├── settings-picker.js       # Renderer compartilhado dos campos principal/reserva: Slider do Thinking ou ModelSelect nativo
│       ├── subagent-selection-client.js # Preferência da sessão raiz; mutações nunca vão ao composer
│       ├── session-search-client.js # Ciclo de vida independente; search-global, search-driver, search-find
│       ├── general-configs-client.js # Aba General e forks das features em general-configs/ (engrenagem, lembrete)
│       ├── compaction-selector-client.js # Seletor de resumidor com fallback e aviso por sessão
│       ├── mobile-client.js        # UI mobile autocontida (scoped-factory de scripts/build.mjs)
│       └── mobile/                 # locales, styles-{base,layout,compat,misc}, platform, core, components, effects-{shell,gestures,composer,compat}
├── components/                     # Runtime encapsulado dos componentes integrados
│   ├── subscriptions/
│   └── thinking-provider/
│   Busca em sessões: registra apenas suas rotas de consulta enquanto ligado.
│   Usa observações nativas para ler o histórico sem substituir serviços do chat.
│
│ Nota sobre o split 2.0: a inicialização supervisionada do Windows (wrapper
│ 3080, Scheduled Task, runtime staged) e o botão de Restart da sidebar foram
│ movidos para o plugin `spig-dsh-supervisor`. Este repositório não contém mais
│ `components/general-configs/autostart/`, `startup.js`, rotas
│ `spig-general.startupStatus/setStartup/restart` nem o toggle `restartButton`.
│ O store ignora chaves extras legadas (ex. `restartButton`) sem erro; a
│ preferência é importada uma única vez pelo Supervisor.
├── docs/
│   ├── ARCHITECTURE.md
│   └── SUBAGENT-MODEL-DESIGN.md    # Registro de comportamento, composição Host e validação da rota de subagentes
├── scripts/
│   ├── build.mjs                   # Gera `lib/client.js` combinando toolkit + clients dos componentes
│   └── subagent-presets.mjs        # Gera/valida `subagent-presets.patch.yml` a partir do `@deepseek-ai/dsh-web-app` instalado
└── test/
    ├── toolkit.test.mjs            # Ciclo de vida, persistência, conflitos e bundle
    ├── subagent-preset.test.mjs    # Overlay de presets, isolamento Cordis de `subagents` e patch do perfil
    ├── subagent-selection.test.mjs # Store atômico, pinning spawn/fork, RPC owner-only, workflow e preflight
    ├── subagent-selection-client.test.mjs # Catálogo read-only, fila latest-wins e separação do Slider
    ├── subagent-selection-dsh.test.mjs    # Integração offline no DSH instalado (spawn, fork com seed, herança)
    ├── subagent-settings-integration.test.mjs # Remoção da aba legada e reuso único de `Slider`
    ├── anthropic-tool-id.test.mjs  # sanitizeAnthropicToolId (Codex → Claude)
    ├── antigravity-acp-client.test.mjs      # Handshake ACP, política de versão do CLI, fail-closed
    ├── antigravity-acp-transport.test.mjs   # Roteador ACP, fallback só pré-output, binding persistido
    ├── antigravity-acp-bridge.test.mjs      # Bridge header + resume com bridgeTag persistida
    ├── antigravity-acp-dsh.test.mjs         # Integração DSH runtime (pula sem DSH instalado)
    ├── antigravity-cli-adapter.test.mjs / antigravity-cli-catalog.test.mjs
    ├── antigravity-cli-local.test.mjs       # buildPrompt, classificação de falha, versão do CLI
    ├── antigravity-cli-recovery.test.mjs    # Overflow recovery, compactação, reserva de prompt
    ├── antigravity-cli-overflow-dsh.test.mjs # Integração recovery via DSH runtime
    ├── antigravity-context-delivery.test.mjs # Entrega incremental de contexto ao ACP
    ├── antigravity-tool-bridge*.test.mjs    # Ponte de tool calling DSH ↔ agy (incl. integração DSH)
    ├── compaction-model.test.mjs            # Roteamento do modelo de compactação
    └── provider-settings-contract.test.mjs  # Contrato do bundle: transport/bridge só Antigravity
```

## Como funciona o isolamento por componente

1. **Host (Cordis)**: Cada componente ativo é montado em seu próprio fork Cordis (`ctx.plugin(component.hostPlugin, componentConfig)`). Ao desativar um toggle, `fork.dispose()` desmonta imediatamente todos os `ctx.effect`, listeners (`ctx.on`), adapters LLM, tools e rotas RPC daquele componente.
2. **Client (Web UI)**: O bundle `lib/client.js` expõe **Plugins → Installed → Spig Toolkit** com um toggle para cada componente. Cada componente com UI própria é montado/desmontado dinamicamente via `ctx.plugin(...)` / `fork.dispose()` no Client, sem precisar reiniciar o DSH.
3. **Persistência**:
   - Estado dos toggles: `$DSH_HOME/plugins/spig-dsh-toolkit/components.json`.
   - Configurações do **Subscriptions**: mantidas integralmente em `$DSH_HOME/plugins/subscriptions/` (tokens OAuth, proxy, preferências de modelos e contas são preservados automaticamente). A escolha do resumidor não é uma preferência de Subscriptions: `compaction-selector.json` pertence ao componente de compactação. As antigas preferências `compaction-model.json` do Toolkit e de Subscriptions são fontes de migração, não arquivos de escrita.
   - Seleção de **Subagentes**: persistida por sessão raiz em `$DSH_HOME/plugins/spig-dsh-toolkit/subagent-model-selection.json` (ausência de principal significa **Herdar do chat**). O campo `sessions` v1 mantém seu formato; a tabela opcional `fallbacks` guarda a segunda escolha por raiz no mesmo arquivo.
   - Configurações do **Model Picker**: lidas do namespace `thinking-effort` no serviço `settings` do Host (níveis de raciocínio, compactação, OpenCode e migração). A antiga página de UI `Model capabilities and effort` (`settings.section` `thinking-effort`) e o hook legado `entries/subagent.js` foram removidos; o seletor de subagentes passou para **Settings → Seleção de subagentes**.
4. **Prevenção de conflitos**: Antes de montar um componente, `detectLegacyConflict` verifica se o plugin standalone equivalente (`spig-dsh-subscriptions` ou `spig-dsh-thinking-provider`) está ativo no perfil. Em caso de conflito, o componente do Toolkit não é montado de forma duplicada e exibe um aviso claro na tela de configurações.

### Lista única em Plugins → Installed

O registro contém dez IDs: `subscriptions`, `thinking-provider`, `session-search`, `general-configs`, `subagent-selection`, `archive-manager`, `compaction-selector`, `mobile`, `stt` e `operations` (SPIG Ops, desligado por padrão). O host principal conserva apenas persistência, estado e RPC de controle. Com todos desligados, a ponte de presets só encaminha ao DSH; nenhum seletor, índice de busca, engrenagem ou adaptador do Toolkit precisa ficar ativo.

O DSH também desenha as entradas do Loader na página Installed. Há apenas uma entrada do Toolkit, a do orquestrador; o provedor de busca não é mais uma entrada do pacote. Na página saudável, com a lista de controles disponível, uma regra local oculta apenas a linha redundante. Mudanças no formato do DSH, estados de falha ou diagnósticos deixam a seção nativa visível para recuperação. Nenhuma regra é aplicada a outro pacote.

## Como adicionar um novo componente no futuro

1. **Adicione o runtime do componente** em `components/<novo-id>/` (ou implemente diretamente em `src/components/<novo-id>/`).
2. **Crie o descritor** em `src/components/<novo-id>.js` exportando:
   ```js
   export const meuComponente = {
     id: "meu-componente",
     title: "Meu Componente",
     description: "Descrição exibida nas configurações do Spig Toolkit.",
     defaultEnabled: true,
     settingsSectionId: "meu-componente",
     legacyPluginNames: ["plugin-legado-opcional"],
     resolveConfig(toolkitConfig) {
       return toolkitConfig?.meuComponente ?? {};
     },
     hostPlugin: {
       name: "spig-dsh-toolkit:meu-componente",
       inject: [],
       apply(ctx, config) {
         // Registre recursos usando ctx.effect / ctx.on para cleanup automático
       },
     },
   };
   ```
3. **Registre no `src/components/index.js`**: importe e adicione `meuComponente` ao array `DEFAULT_COMPONENTS`.
4. **Se o componente tiver UI Client**: adicione sua entrada ao array `CLIENT_COMPONENTS` em `scripts/build.mjs` e execute `npm run build`.
5. **Valide**: execute `npm run check && npm test`.

## Seleção de modelo e raciocínio dos subagentes

Detalhes de design em [docs/SUBAGENT-MODEL-DESIGN.md](SUBAGENT-MODEL-DESIGN.md).

- **Host (`lib/index.js` → `src/components/subagent-selection/`)**: `installSubagentSelection` mantém o registro nativo de `subagents` intacto, expõe o serviço `spigSubagentSelection` com a fachada `bridge`, valida rota e `reasoningEffort` no salvamento (`listModels` + `resolveCallConfig`); na delegação testa a preparação real de cada candidato (`prepareCall`) sem abrir um stream, e, para o candidato admitido, injeta `agentOptions` em `startActivation()` (`spawn`/`fork`) e fixa a mesma seleção em `agent/created` serial para o `childId` reservado (evitando que headers herdados na seed de `fork` sobrescrevam a escolha).
- **RPC restrita ao owner (`rpc.js`)**: registra as rotas Fetch exatas `POST /api/spig-subagent.get` e `POST /api/spig-subagent.set`, re-admitindo a requisição para exigir `peer === connection.browserPeer` e `principal.kind === "owner"` (sem ferramenta model-facing e sem interceptar `/api`).
- **Overlay de presets (`subagent-presets.patch.yml` + `scripts/subagent-presets.mjs`)**: como o DSH aplica overrides apenas em declarações completas de preset, `scripts/subagent-presets.mjs` gera o patch dos presets `standard`, `ptc` e `cordis` a partir do `@deepseek-ai/dsh-web-app` instalado (nunca editar manualmente), isolando `subagents` apenas no subgrupo `spig-subagent-routing` com `spig-dsh-toolkit/subagent-routing` (`bridge.js`), `tool-subagent`, `tool-subagent-fork` e `workflow-ptc`. A ponte delega ao serviço nativo quando o seletor não está montado.
- **Client (`src/client/toolkit-client.js` + `src/client/subagent-selection-client.js`)**: o orquestrador instancia a factory do `thinking-provider` uma única vez, compartilha o componente `Slider` (`placement: "in-flow"`) e `mountSelectorLocale(ctx)` na aba **Settings → Seleção de subagentes**, evita registro duplicado de locale com `sharedLocale` quando o componente opcional `thinking-provider` monta o slider no composer, e lê o catálogo vivo do chat em modo somente-leitura (`directoryFor(sessionId)` / fallback `remote.session.modelCatalog()`).

## Spig STT — ditado ao vivo (9º componente)

O componente `stt` põe um microfone no composer e uma aba **Spig STT** nas configurações. O navegador captura o áudio e fala direto com o provedor; o host guarda as chaves no cofre do DSH e emite a credencial de cada conexão. Decisões e limites em [STT-DESIGN.md](STT-DESIGN.md).

## Mobile — UI mobile, compressão, deleção e transferência (8º componente)

O componente `mobile` (`src/components/mobile.js`, `defaultEnabled:true`, `settingsSectionId:null`, legado `dsh-web-mobile`) é o oitavo componente do `spig-dsh-toolkit`: não tem aba em Settings — só o toggle em Plugins → Installed — e desligá-lo desmonta, no mesmo fork Cordis, a compressão, a rota de deleção, a transferência de arquivos e a UI mobile.

- **Host (`src/components/mobile/runtime.js`)**: `installMobileHost` compõe três frentes isoladas:
  - **Compressão** (`compress.js`): gzip/brotli assíncrono apenas para JSON completo (4 KiB–1 MiB) entregue num único `end(data)`; SSE, HEAD, respostas já codificadas e oversized ficam nativas, sem acumular corpo e sem filtro de porta.
  - **Deleção de sessão** (`delete-session.js` + `POST /api/mobile-nav.session.delete`): deleção segura somente pelo `AgentHandle` público exato capturado em `agents.create/resume` (nunca um mapa privado); endpoint same-origin, sem gate de auth do host, com logs movidos para `.sessions-trash` (`*.trash`) para o scanner não ressuscitar a sessão.
  - **Transferência nativa** (`file-transfer.js`, endpoints `/api/dsha/files/{prepare,resolve,content,release}`): fontes de download duráveis lidas sempre pelo `ctx.fs` composto, com manifestos privados sob a raiz do `sessionPersistence`; `prepare`/`resolve`/`release` são POST e `content` é GET/HEAD com Range/ETag.
- **Client (`src/client/mobile-client.js` + `src/client/mobile/`)**: UI mobile autocontida (zero referência aos demais componentes, locales 100% em inglês), inlineada por `scripts/build.mjs` como `scoped-factory` na ordem `locales` → `styles-{base,layout,compat,misc}` → `platform` → `core` → `components` → `effects-{shell,gestures,composer,compat}`. Cobre drawer/gestos, composer adaptado a teclado touch e controles de share/download nativo.
- **Prova**: `test/mobile-host.test.mjs` (rotas HTTP do host) + `test/mobile-client-core.test.mjs`, `test/mobile-client-lifecycle.test.mjs` e `test/mobile-isolation.test.mjs` (client e isolamento).

## Fonte primária do componente Subscriptions + patches

O repositório legado `spig-dsh-subscriptions` foi **descontinuado**. Toda a
evolução da rota `subscriptions` (incluindo transporte ACP do Google
Antigravity, tool bridge, recovery de overflow e tradutor Anthropic) agora vive
**diretamente em `components/subscriptions/lib/` neste repo** — ele é a fonte
primária, não mais um espelho. Não ressincronize a partir do repo antigo; edite
aqui e porte os testes em `test/` junto (`npm test` protege as regressões).

A escolha do resumidor (`compaction-selector.json`, roteamento `llm/stream` e RPC `spig-compaction.get/set/notices`) pertence **exclusivamente ao Compaction Selector** (`src/components/compaction-selector/`), somente enquanto ligado. O dimensionamento do recovery (`spigCompactionBudget`) acompanha o seletor; a recuperação de overflow do Antigravity é instalada pelo registro do adapter (Subscriptions), independentemente do seletor. Desligar o seletor restaura o teto do CLI. Consulte [o design](COMPACTION-SELECTOR-DESIGN.md) para a distinção entre falha de tentativa, cancelamento do turno e aceite do checkpoint.

Divergências intencionais mantidas com comentário `TOOLKIT DIVERGENCE`:

- `components/thinking-provider/lib/client.js` → `componentSwitchesFrom()`:
  quando o inventário do Host não contém nenhuma das 7 entradas legadas
  (`spig-dsh-thinking-provider` e `spig-dsh-thinking-provider/*`), o estado de
  todos os switches (`levels`, `settings`, `opencode`, `compaction`,
  `subagent`, `migration`, `composer`) deriva da entrada `spig-dsh-toolkit`.
  Sem isso, o cliente marcaria tudo como `"off"` e pularia o registro da
  slidebar de reasoning (`conversation.input.model`) e do painel de
  configurações do componente Model Picker.
- Fail-fast em espera longa de cota (`components/subscriptions/lib/index.js` +
  `components/subscriptions/lib/providers/rate-limit.js`):
  `DEFAULT_RATE_LIMIT_MAX_WAIT_MS` reduzido de 6 h para 2 min. A política de
  retry (`subscriptionRetryPolicy`) só aceita esperas divulgadas dentro de
  `maxDelayMs`; com o default anterior, um reset de 4 h (pool esgotado)
  estacionava o turno em `Retrying model request (1/10) · 14474s`, que o botão
  parar não abortava de forma confiável. Com 2 min, resets longos falham o
  turno na hora com o horário de recuperação na mensagem, e o usuário troca de
  modelo/conta ou aguarda manualmente. Quem quiser o comportamento antigo
  define `rateLimit.maxWaitMs: 21600000` explícito no config do provider.
- Resposta cortada (`STREAM_CLOSED`) repetida: a mesma `subscriptionRetryPolicy`
  soma esse código aos padrões do DSH, que o oferece mas não o liga. Vale para
  todas as rotas HTTP do componente (não para o Antigravity). Até 10 tentativas
  seguidas por passo, com espera de 1 s a 2 min; a contagem zera a cada passo
  concluído. A resposta parcial é descartada e nenhuma ferramenta dela roda, mas
  a geração perdida pode consumir cota.

## Política de versão do `agy` CLI (transporte ACP)

- `components/subscriptions/lib/antigravity-acp-client.js`:
  `MIN_CLI_VERSION = [1, 5, 17]`, `VERIFIED_CLI_VERSIONS = ['1.5.17', '1.5.18']`,
  `isSupportedCliVersion()` aceita `>= 1.5.17 < 2.0.0` (sufixos `-beta`/`+build`
  tolerados). Versões `1.x` aceitas mas ainda não verificadas emitem um `onWarn`
  único pedindo verificação e atualização de `VERIFIED_CLI_VERSIONS`; `< 1.5.17`,
  `2.x` ou malformadas rejeitam o handshake com `ACP_TRANSPORT`
  (`unsupported-cli-version`) e caem no `stream-json` só antes do primeiro chunk.
- O journal rotativo registra decisões `agy-budget` com transporte, etapa,
  disposição, código e contagens UTF-8 permitidas. Não inclui mensagens de erro
  livres, trechos, IDs de sessão nem caminhos de arquivo. `unknown` significa
  que o campo não foi medido. O log opt-in é separado.
- `antigravity-cli-local.js`: `promptReserves` contabiliza `options.system`
  (~38–40 KB) no recovery para não subestimar o teto de 180 KB.
- `translate/anthropic.js` (+ espelho no bundle `index.js`):
  `sanitizeAnthropicToolId` determinístico (`tc_` + `sha256(id).base64url[0:32]`,
  IDs válidos `^[a-zA-Z0-9_-]+$` intactos) para histórico Codex
  (`call_...|fc_...`) não quebrar a API Anthropic com HTTP 400.

**Alterações em `components/*/lib/*.js` (Host-side) exigem reinício completo do
host DSH;** `node scripts/build.mjs` só reconstrói `lib/client.js`. O build é determinístico: rebuild sem mudanças de fonte produz byte-identical.
