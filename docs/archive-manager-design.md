# Archive Manager — Design & Viability (DSH 0.2.2)

## 1. Objetivo e escopo
O componente opcional `archive-manager` (6º componente do `spig-dsh-toolkit`, **default OFF** inclusive em upgrades) permite:
1. Listar conversas **arquivadas** agrupadas por projeto (ou "Sem projeto" quando não vinculadas a nenhum workspace registrado).
2. Buscar no conteúdo das conversas arquivadas de um projeto usando a mesma gramática pura de `session-search/scan.js` (palavras soltas = AND no mesmo bloco pesquisável; entre aspas = frase exata), **sem depender** de `session-search` ou de qualquer outro componente estar ativo.
3. **Desarquivar** uma conversa (contrato oficial `workspaceRegistry.unarchiveSession`).
4. **Mover para a lixeira** (lixeira simulada durável por perfil), **Restaurar ao arquivo** e **Remover da lixeira para sempre** (mediante confirmação de uso único com token, título e projeto).

## 2. Matriz de capacidades (DSH 0.2.2-rc.5)

| Capacidade | Serviço / assinatura ou origem | Escopo | Limitações | Evidência |
|---|---|---|---|---|
| Estado arquivado | `workspaceRegistry.archivedSessionIds` (getter durável) | Perfil | Fonte de verdade no host; não depende de lista enviada pelo cliente. | Confirmado em `@deepseek-ai/dsh-workspace` (garantia de contrato interno do host). |
| Identidade estável de projeto | `workspaceRegistry.list()` (`Workspace.id`, `path`, `title`, `sessionIds`) | Perfil | Usa `Workspace.id` nativo (não basename/título). Sessões arquivadas fora de qualquer `Workspace.sessionIds` aparecem em "Sem projeto" (`__unassigned__`), sem heurística de merge. | Confirmado via `cordis_inspect_query(host, Service, workspaceRegistry)`. |
| Leitura de metadados e títulos | `sessionQuery.filterSessions([{ kind: 'id', values }])` e `sessionQuery.readTitleSnapshots(ids)` | Perfil | Leituras somente-leitura; `filterSessions` não abre corpos. | Confirmado via `cordis_inspect_query(host, Service, sessionQuery)`. |
| Busca no conteúdo | `sessionQuery.observeSession(id, { signal, projectionMode: 'none' })` + `buildSessionEventRecords` | Sessão | Interseção `projeto + arquivadas - lixeira` ocorre **antes** de abrir qualquer corpo; leases sempre liberados em `finally`. | Mesmo padrão validado de `session-search`. |
| Desarquivar | `workspaceRegistry.unarchiveSession(sessionId)` | Perfil | Contrato oficial durável; devolve à posição original na sidebar. | Confirmado via `cordis_inspect_query`. |
| Remoção física do corpus / índice nativo | **Indisponível** (`sessionPersistence` é append-only: `create/open/stat/list/flush`, sem `delete`) | — | DSH 0.2.2 não expõe `deleteSession` nem remoção do `session-search.db`. | Verificado no pacote instalado; confirmado por decisão do usuário usar lixeira simulada. |
| Lixeira simulada (ocultação sem peso) | `src/core/trash-registry.js` → `$DSH_HOME/plugins/spig-dsh-toolkit/archive-trash.json` | Perfil | Sessões na lixeira/purgadas são descartadas **antes** de abrir o corpo pela busca do `archive-manager`. A lixeira não apaga bytes do disco nem altera o índice SQLite nativo do DSH ou as menções `@`. | Implementado e coberto por testes unitários e de integração. |
| Autorização | `connection.admit(request)` (`peer === connection.browserPeer && principal.kind === 'owner'`) | Host RPC | Leituras e mutações exigem o proprietário autenticado do navegador. | Mesmo padrão de `session-search/rpc.js`. |

## 3. Armazenamento da lixeira (`archive-trash.json`)
- **Caminho lógico:** `dshHomePath('plugins', 'spig-dsh-toolkit', 'archive-trash.json')` (específico do perfil, fora das raízes de sessões do DSH).
- **Formato (`version: 1`):** `{ version: 1, entries: [{ entryId, sessionId, workspaceId, title, state: 'trash' | 'purged', trashedAt, purgedAt?, revision }] }`.
- **Durabilidade:** escritas serializadas em fila interna, gravação em arquivo temporário no mesmo diretório + `rename` atômico.
- **Resiliência:**
  - Arquivo ausente → lixeira vazia.
  - Entrada individual corrompida → ignorada sem ocultar as demais.
  - Arquivo corrompido ou `version > 1` (downgrade) → preservação em modo somente-leitura (recusa escrita com `archive/corrupt` ou `archive/format-newer`; IDs continuam ocultos na leitura).
  - OFF, desinstalação ou downgrade **nunca** apagam nem esvaziam o arquivo.
- **Purga segura (2 etapas):** `preparePurge({ entryId, revision })` emite token aleatório de uso único com TTL (2 min) sem tocar o disco; `confirmPurge({ token })` consome o token e marca `state: 'purged'` (permanente no componente, sem apagar bytes do disco — explicitado na UI).

## 4. Arquitetura e fronteiras
- **Host (`src/components/archive-manager/`):**
  - `catalog.js`: lista projetos, resolve interseção `projeto + arquivadas - lixeira`, pagina metadados em ordem estável (`createdAt` desc, desempate por `id`), lê títulos sob demanda.
  - `search.js`: reutiliza apenas funções puras de `src/components/session-search/scan.js` (`normalizeTerm`, `compileSearchQuery`, `scanSessionRecords`, `encodeCursor`, `decodeCursor`, `requestFingerprint`, `SearchError`) — sem importar runtime, RPC ou estado de `session-search`.
  - `runtime.js`: coordena `TrashStore`, catálogo, busca, `unarchiveSession` e ciclo de vida (`AbortController` no unload).
  - `rpc.js`: rotas owner-only `/api/spig-archive.<method>` (`capabilities`, `projects`, `listArchived`, `searchArchived`, `listTrash`, `trash`, `restore`, `preparePurge`, `confirmPurge`, `unarchive`).
- **Client (`src/client/archive-manager-client.js`):**
  - Registra seção `settings.section` (`id: 'spig-archive-manager'`, `order: 87`), locale `spig-toolkit.archive-manager` (EN + PT-BR), seletor de projeto, abas **Arquivadas** e **Lixeira**, busca no conteúdo, paginação, ações separadas (Desarquivar / Mover para a lixeira / Restaurar ao arquivo / Remover da lixeira para sempre), diálogo de confirmação com Escape e controle de concorrência (respostas atrasadas descartadas).
- **Independência de Session Search:** a busca de sessões usa exclusivamente o estado de arquivamento nativo do DSH; não consulta a lixeira nem serviços do `archive-manager`. Títulos/metadados nativos de arquivadas podem aparecer em `show` e `only`, sem leitura do corpo. Desarquivar no DSH restaura a elegibilidade mesmo se sobrar uma entrada privada antiga. A busca própria do Archive Manager não muda.

## 5. Experimento offline no perfil descartável
Antes de qualquer decisão futura sobre remoção física offline (com o DSH parado), um experimento isolado com sessões sintéticas no perfil descartável verificará:
1. Como o índice nativo (`session-search.db`) reage no boot quando o arquivo `.jsonl` de uma sessão sintética é movido para fora.
2. Se sessões filhas/irmãs permanecem íntegras.
3. Se devolver o arquivo `.jsonl` restaura a sessão integralmente.
