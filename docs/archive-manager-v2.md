# Archive Manager v2 — Design Doc

Evolução modular do componente `archive-manager` no `spig-dsh-toolkit` em 3 fases.

## Invariantes Arquiteturais

1. **Modularidade total**: o componente `archive-manager` funciona de forma 100% autônoma. Desabilitar ou desinstalar qualquer outro componente do `spig-dsh-toolkit` (`session-search`, `subscriptions`, `general-configs`, `thinking-provider`, `subagent-selection`, `compaction-selector`) não pode quebrar nenhuma funcionalidade do Archive Manager.
2. **Degradação graciosa**: serviços internos opcionais do DSH (`sessionPersistence`, `sessionProjectionCache`, `sessions`, `agents`, `sessionController`, `workingDirectory`, `spillStore`) são resolvidos via `ctx.get(...)` sem entrar no `inject` obrigatório. `spig-archive.capabilities` reporta exatamente o que o host atual suporta.
3. **Segurança**: todos os RPCs `spig-archive.*` permanecem `owner`-only; caminhos para abertura no Explorer são validados por allowlist contra `workspaceRegistry.list()`; deleção física valida propriedade de diretório e recusa symlinks (`lstat`); o **Safe** nunca possui rota de exclusão.
4. **Persistência isolada** (sob `$DSH_HOME/plugins/spig-dsh-toolkit/`):
   - `archive-trash.json` (existente)
   - `archive-safe.json` (existente)
   - `archive-favorites.json` (Fase 1)
   - `archive-settings.json` (Fase 1)

## Fase 1 — Grupo A (baixo acoplamento)

| # | Recurso | Módulos Host | RPCs (`spig-archive.*`) | UI |
|---|---|---|---|---|
| 1 | Quick preview sem desarquivar | `preview.js` | `preview` | Botão Preview + clique em snippet, highlight do termo |
| 2 | Aba Não arquivadas + Idle cleanup | `catalog.js`, `idle.js` | `listUnarchived`, `archive`, `idleCandidates` | Aba Unarchived, seleção/lote, preview de ociosas + Undo |
| 3 | Entrada opcional na Sidebar + painel `main` | `settings.js` | `getSettings`, `updateSettings` | Toggle no topo do painel; monta `sidebar.panellist` + `main` |
| 4 | Filtros e utilidades UX | `catalog.js`, `explorer.js` | `openWorkspaceFolder` | Intervalo de datas, ordenação, copiar ID, abrir pasta |
| 5 | Favoritos | `favorites.js` | `listFavorites`, `setFavorite` | Estrela ★/☆ nas linhas, filtro "Somente favoritas", proteção no Idle |

## Fase 2 — Grupo B.1 (manutenção e disco)

| # | Recurso | Módulos Host | RPCs (`spig-archive.*`) | Comportamento |
|---|---|---|---|---|
| 6 | Deleção física real | `physical-delete.js` | `confirmPurge` (atualizado) | Substitui o purge lógico na Lixeira: `flush`+`detach`, limpa cache/spill, cascata apenas `origin==='subagent'`, `lstat`+`rm`, limpa registry/favoritos/trash |
| 7 | Subagentes órfãos | `orphans.js` | `diagnoseOrphans`, `cleanOrphans` | Detecta `origin==='subagent'` sem parent em memória nem disco, calcula bytes e limpa sob demanda |
| 8 | Rebuild de cache de lista | `cache-rebuild.js` | `diagnoseCaches`, `rebuildCaches` | Detecta sessões sem snapshot válido e reconstrói via `coldSnapshot` read-only |

## Fase 3 — Grupo B.2 (navegação e migração)

| # | Recurso | Módulos Host / Client | RPCs (`spig-archive.*`) | Comportamento |
|---|---|---|---|---|
| 9 | Mover sessão entre workspaces | `session-move.js`, `session-lifecycle.js` | `moveSession` | Bloqueia running/`subagent`/`side`; reescreve 1º frame zstd ou 1ª linha JSONL com backup+rollback; libera/reata agente residente ocioso |
| 10 | Abrir arquivada mantendo arquivada | `archive-manager-client.js` | — (client-side) | Wrapper reversível em `navigation.clearArchivedCurrent` separando "Abrir" de "Desarquivar e abrir" |
