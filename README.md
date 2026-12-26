# spig-dsh-toolkit

Plugin modular para o DeepSeek Harness (DSH), com nove componentes independentes em **Plugins → Installed → Spig Toolkit**.

> **Candidato de laboratório 2.4.0-rc.2** para DSH **0.2.2-rc.5**. Não instalar no SIG-DSHA build357 com DSH rc.1. Os patches de presets são aplicados antes dos toggles. O contrato do Loader, a composição efetiva e os testes no Android são verificações distintas. Consulte [decisões de compatibilidade](docs/UNIVERSAL-LAB.md).

## Componentes incluídos

- **Subscriptions** (`subscriptions`): em **Settings → Spig Toolkit → Subscriptions**, **Direct** reúne Codex, Claude, Google, Muse, Grok e Copilot; **Providers** reúne CommandCode e OpenCode. Os dois grupos usam o mesmo gerenciador de contas e o mesmo indicador de cota do composer. Veja [acesso, faturamento e rotação dos agregadores](docs/SUBSCRIPTION-AGGREGATORS.md).
- **Thinking Provider** (`thinking-provider`): seletor de modelos e slider de raciocínio (*reasoning effort*) no composer do chat, níveis para modelos de terceiros, política de compactação e headers OpenCode (a antiga aba `Model capabilities and effort` e o roteamento legado de subagentes foram removidos).
- **Busca em sessões** (`session-search`): busca no conteúdo e lupa na conversa. Desligada por padrão, sem índice ou rota de busca montados enquanto inativa.
- **Seleção de Subagentes** (`subagent-selection`, painel próprio em Configurações): escolha principal e reserva, cada uma com seu nível de raciocínio, por sessão raiz. Antes de criar um `spawn`/`fork`, se o principal estiver indisponível, o Toolkit tenta a reserva e depois o modelo da sessão. Sem principal vale **Herdar do chat**. Depois de iniciada a chamada ao modelo, erros (por exemplo, HTTP 429) seguem a política de retry do DSH, sem trocar de modelo no meio do passo. Consulte [o contrato e seus limites](docs/SUBAGENT-MODEL-DESIGN.md).
- **Seletor de compactação** (`compaction-selector`): em **Configurações → Compactação**, escolha diretamente o modelo principal e, se desejar, a reserva para resumir o histórico. O modelo da sessão continua sendo a última alternativa. Os dois painéis usam o slider do Thinking Provider quando ligado e o seletor padrão do composer quando desligado, sem escrever na escolha do chat.
- **Archive Manager** (`archive-manager`): catálogo e operações sobre sessões arquivadas, lixeira e cofre. Desligado por padrão. A proteção do cofre continua valendo para a exclusão pelo Mobile mesmo com esse painel desativado.
- **Mobile** (`mobile`): interface adaptativa em inglês, exclusão com retenção física em `.sessions-trash` (recuperação manual no Host, não pelo Archive) e transferência de arquivos. Habilitado por preferência inicial. Aguarda inventário confiável e não deve operar junto com `dsh-web-mobile`. A integração nativa é opcional; abrir a página no celular não implica que o servidor rode no Android.
- **Spig STT** (`stt`): microfone no composer que transcreve ao vivo. O áudio sai do aparelho em uso direto para o provedor (Deepgram, AssemblyAI, ElevenLabs, xAI, Muse, Alibaba ou Gemini); o host só guarda as API keys. Um servidor Nemotron local também serve, com rascunhos e texto final refinado; nesse caso o áudio passa pelo host. Fora do localhost, exige abrir o DSH por HTTPS. Detalhes em [STT-DESIGN.md](docs/STT-DESIGN.md).
- **General Configs** (`general-configs`): pequenas utilidades independentes, cada uma com seu interruptor em **Configurações → Spig Toolkit → General**. **Engrenagem na barra lateral** (abre as Configurações no lugar do menu da conta) e **lembrete da to-do list** (botão no topo da conversa que envia uma mensagem, editável nessa aba, à sessão ou ao subagente aberto, sem interromper o agente). A compactação é configurada no componente **Seletor de compactação**.

> **Nota:** a inicialização supervisionada do Windows (porta 3080 sem login) e o botão de Restart da barra lateral foram movidos para o plugin `spig-dsh-supervisor`. Instale-o separadamente para essas funções.

## Instalação e substituição dos plugins individuais

1. No DSH, abra **Plugins** e desative (ou remova) os plugins individuais:
   - `spig-dsh-subscriptions`
   - `spig-dsh-thinking-provider`
2. Somente em laboratório qualificado, use o pacote verificado do `spig-dsh-toolkit` em **Plugins → Add plugin**. Nunca contorne incompatibilidades de versão. Se o Mobile integrado estiver ativo, não tente forçar a ativação de um segundo Mobile.
3. Abra **Plugins → Installed → Spig Toolkit** para ativar ou desativar cada componente individualmente.

> **Nota:** Todas as credenciais e preferências do Subscriptions (`$DSH_HOME/plugins/subscriptions/`) são preservadas automaticamente. Caso algum plugin legado ainda esteja ativo, o Toolkit detecta o conflito automaticamente e evita registro duplicado.

### Muse sem plugin auxiliar

1. Com **Subscriptions** ativado, abra **Settings → Spig Toolkit → Subscriptions → Direct → Muse**. Conecte a assinatura Meta pelo login da aba ou use **Use API key** para cadastrar uma chave Meta Model API.
2. No seletor do chat, escolha o modelo em **Muse (Spig Toolkit)** (rota `muse`). O Toolkit gerencia a credencial, descobre os modelos e envia as chamadas diretamente à API da Meta. O fluxo não requer `dsh-muse-code`, uma rota em **Settings → Models**, um proxy local nem outro componente do Toolkit.
3. Se uma conversa, preset, subagente ou compactação ainda usa a rota `meta` (por exemplo, **muse-code-oauth**), selecione novamente o modelo no provedor **Muse (Spig Toolkit)**. `meta` é uma rota distinta; o Toolkit não a intercepta nem importa as credenciais do plugin externo. Contas já salvas na aba Muse do Toolkit continuam valendo.

### Android / SIG Harness

No DSH `0.2.1-rc.5`, o Toolkit `2.0.1` podia derrubar o chat ao ativar ou desativar o bundle enquanto o servidor rodava. O bundle alterava a configuração do serviço global de busca que o controlador de sessões também usa. Se o erro mencionar `sessionController` indisponível e `file-upload: Agent resolver is already registered`, desative o **bundle inteiro** em **Plugins**, não só os componentes individuais, e reinicie o **servidor DSH** do Android. Recarregar a página não reinicia esse processo. Não limpe dados nem apague as sessões.

Na versão 2.2, **Busca em sessões** usa leituras do DSH, sem instalar um provedor global nem criar outro índice. Ative o componente em **Plugins → Installed → Spig Toolkit**. Digite para filtrar títulos e pressione **Enter** para incluir o texto das mensagens. Desligar o componente devolve a busca ao DSH; não apaga o histórico nem muda a opção **Filter Sessions**. A preferência antiga do Sidebar Bottom não controla a busca. Consulte a [arquitetura e os limites de compatibilidade](docs/SESSION-SEARCH.md).

## Desenvolvimento

```powershell
npm run hooks:install       # ativa o pre-commit hook (.githooks/pre-commit)
npm run build               # reconstrói lib/client.js (UI)
npm run check               # valida sintaxe e imports da rota Antigravity
npm test                    # roda toda a suíte de testes
npm run diagnose:antigravity -- <session-id>  # resumo read-only de incidentes
# Para validar subagent-presets.patch.yml contra o DSH instalado (Desktop/ASAR usa Electron em modo Node):
# ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/subagent-presets.mjs --check
```

> **Nota (Windows / DSH):** se o ambiente herdado definir `GIT_CONFIG_COUNT` sem chaves correspondentes, prefixe comandos `git` com `$env:GIT_CONFIG_COUNT='0'`.

Consulte [AGENTS.md](AGENTS.md) para procedimentos operacionais e [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) para detalhes da arquitetura.
