# Search browser E2E — fixture harness (`test/search-browser.e2e.test.mjs`)

## O que este teste é (e o que não é)

- **É E2E offline real em três camadas reais**: (1) host Cordis real +
  `dsh-session` real + `sessionQuery` nativo real (provider sqlite, `:memory:`,
  `openAt: never`: sem índice FTS, leitura via `observeSession`/`filterSessions`)
  + host real (`createSessionSearchHost` + `registerSessionSearchRpc`, rotas
  `/api/spig-search.scanSession|scanGlobal` com admissão owner executadas de
  verdade via loopback); (2) Chromium headless real (perfil sintético
  temporário) + DOM real, executando VERBATIM `search-find-view.js`,
  `search-find.js`, `search-global.js`, `search-driver.js` e
  `session-search-client.js`; (3) páginas reais paginadas (cursores opacos,
  validados a cada chamada) alimentando o driver real na página.
- **Não é a GUI instalada**: aside/conversa/campo nativo são fixture; a UI do
  DSH instalado não é aberta, nenhum perfil vivo ou pessoal é tocado, nenhum
  servidor é subido (somente `file://`), nenhuma sessão real é lida.
- **Stubs documentados** (seams oficiais dos módulos): transporte loopback
  (replay de páginas reais, com reset de paginação por scan e páginas vazias
  para termos desconhecidos), `sessions`/`workspaces`/`retainInfo` (`retainedBy`
  + `referenceCount`) /`binding` (`session` + `eventSource`)/
  `uiConversation` (`binding().target('chat')`) /`uiWorkspace`, perfil Chrome
  temporário. React 19 + ReactDOM reais via pin `%TEMP%/spig-react-pin`
  (mesmo do `search-native-sidebar.test.mjs`). Sem mocks da lógica de busca:
  driver, global, find, handoff e view são produção.

## Contrato Enter-only (oposto da busca nativa)

Digitar filtra SÓ títulos locais; ZERO `scanGlobal` digitando; só o Enter
autoriza a varredura. Conteúdo visível só com o termo submetido exibido.
A superfície monta fora do header (primeiro filho de
`[data-sidebar-list-area]`); o input nativo nunca é escondido/movido;
foco só no flip `aria-expanded` false→true. Escape na superfície limpa via
botão clear oficial. Sem polling (só MutationObserver).

## Cenários cobertos

1. Slots reais: trigger em `conversation.session.header.utilities`, painel em
   `shell.overlay` (assert dos ids exatos de registro).
2. Digitar não escaneia (assert síncrono, sem await no meio); Enter escaneia;
   hits reais viram linhas (título + workspace + snippet).
3. Flip de ativação move o foco; collapse limpa.
4. Termo vazio: `Nenhuma sessão correspondente.` explícito.
5. Clique no hit: retain síncrono → handoff real → find real → `loadThrough`
   do lote fora da página → destaque `CSS.highlights` + contador n/total.
6. View sobre o estado real: contador, draft controlado, Enter navega, close
   volta ao idle.
7. Entrada manual via trigger (sessão B, idle, sem showFind).
8. Abort mid-scan não pinta; dispose limpa highlights e preserva nós; Escape
   limpa e mantém a superfície; arquivado recusa com mensagem nativa.
9. Handoff: no-retain (AbortError), sem binding, face em erro, sinal
   pré-abortado; showFind só roda no sucesso.
10. Desmontagem total: wrapper removido, nativo e lista nativa restaurados
    byte-por-byte; serviços nativos intactos.

## Revisão UX (para a UI instalada — checklist, não afirmação)

- Descoberta: ponto de entrada = campo nativo existente; placeholder explícito
  "…(Enter força a busca)" + `aria-label`; risco: usuário que nunca dá Enter
  não descobre conteúdo — considerar dica vazia.
- Fluxo: digitar (títulos) → Enter (conteúdo) → lista → clique → sessão abre +
  painel find com contador/prev/next/close. Abertura limpa a query.
- Estados: idle/searching/done/empty/error sempre com texto; painel find com
  `n/total`; erro de scan/rescan não quebra o app.
- Consistência: strings via `t(pt,en)`; arquivado cinza + recusa nativa;
  `loadThrough` antes de posicionar (nunca landing em sessão errada).
- Limites conhecidos: React real, mas `sessions`/`workspaces`/`uiWorkspace`/
  `uiConversation` são stubs de snapshot (as leituras passam pelo contrato
  real: `list.getSnapshot`, `retainInfo().getSnapshot().{retainedBy,
  referenceCount}`, `binding().{session,eventSource}`,
  `uiConversation.binding().target('chat')`); sem screenshot/teste visual;
  o transporte na página é replay de páginas reais (a paginação profunda com
  cursor é coberta no lado Node contra as rotas reais).

## Achado reportado upstream

`officialClearButton` em `search-global.js` foi corrigido upstream para ler
`tagName`; o E2E agora fixa `clearClicked === true` no Escape da superfície.

## Perfis e segurança do teste

- Chrome com `--user-data-dir` temporário (perfil sintético); nunca o perfil
  pessoal. `localStorage` da página temporária só guarda o filtro arquivado.
- Host sem perfil: `:memory:`, `mkdtemp`, dispose de todos os forks; provider
  nativo com identidade estável antes/depois.
- Sem rede, sem servidor, sem commit; nada escrito em D: ou em perfil/DSH_HOME.
