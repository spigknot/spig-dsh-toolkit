# Prompt — Separar seletor de compactação em componente próprio + fallback

## Contexto obrigatório (ler antes de mexer)

1. Leia `D:\Projetos\spig-dsh-toolkit\docs\MAPA-GERAL-SPIG-DSH-TOOLKIT.md` (mapa atualizado, inclui `fix/subagent-native-picker 03f51ca`).
2. Leia `D:\Projetos\spig-dsh-toolkit\docs\ARCHITECTURE.md` § General Configs + `AGENTS.md` (fonte da verdade, gates, reload).
3. Arquivos-base atuais:
   - `src/components/general-configs/compaction-model.js` (`CompactionModelStore`, `installCompactionRouting()`, `summaryChunkBudget()`)
   - `src/components/general-configs.js` (`createCompactionBridge()`, instala routing + `installAgyOverflowRecovery`)
   - `src/components/general-configs/rpc.js` (`compactionGet/Set`), `store.js`
   - `src/client/general-configs-client.js` (UI atual do seletor)
   - `components/subscriptions/lib/compaction-switch-wire.js`, `antigravity-cli-recovery.js`, `antigravity-budget*.js`
4. Não recomece auditorias antigas. Não altere transporte ACP/CLI, tetos 150k/180k, nem o DSH instalado.

## Objetivo

Extrair a escolha do modelo de compactação de dentro do General Configs para um **componente Toolkit dedicado**, com **primário + fallback + sessão**, aviso discreto em tela e comportamento seguro universal (inclusive `antigravity/agy`).

## Escopo

### 1. Novo componente separado

- Remova o seletor de `general-configs` e crie um componente próprio (ex.: `compaction-selector`), com `src/components/compaction-selector.js`, `store.js`, `rpc.js`, client próprio e registro em `src/components/index.js` + `src/core`.
- Migre `compaction-model.json` de `plugins/spig-dsh-toolkit/compaction-model.json` com import único legado (atual + `plugins/subscriptions/compaction-model.json`). Um único dono escreve; resto só lê.
- General Configs continua instalando `installAgyOverflowRecovery` mas lendo o store novo (sem duplicar store).

### 2. Primário + fallback + sessão

- UI com dois campos: **a) Principal** (obrigatório para ativar) e **b) Fallback** (opcional, pode ser `null` = desliga fallback).
- `installCompactionRouting()` deve tentar nesta ordem:
  1. Principal → 2. Fallback (se configurado) → 3. modelo da sessão (comportamento nativo DSH).
- Fallback cobre **todos** os modos de falha do principal: provider não resolve (`resolveModelInfo` falha), rota inválida, effort não declarado, erro/abort/timeout no `stream`, `maxTokens` inválido, exceção no listener. Nenhuma falha do principal pode quebrar a compactação ou impedir o passo seguinte.
- Se principal == modelo da sessão, pule re-roteamento (evita loop).
- Mantenha a regra atual de troca de modelo (`compaction-switch-wire` + teto isolado) funcionando para os 3 casos.

### 3. Aviso discreto em tela

- Após cada compactação, exibir linha curta e objetiva, sem prompt bruto, sem IDs de sessão:
  - `Compactado com X` / `Principal indisponível — usado fallback Y` / `Compactado com modelo da sessão`.
- Texto via `onWarn`/locale existente, 1 linha, sem toast bloqueante. Registrar no journal apenas `outcome/reasonCode` sanitizado.

### 4. Universalidade + risco `agy`

- Análise profunda obrigatória: o selecionado deve valer para **qualquer provider da sessão, incluindo `antigravity (agy)`**, respeitando `summaryChunkBudget()` e sem estourar 150k ACP / 180k CLI.
- Se concluir que resumidor externo em sessão `agy` é arriscado (ex.: janela pequena, CLI sem `maxTokens`, recovery dimensionado errado), implemente opt-out explícito: `Usar em sessões Antigravity: [on/off, default on se seguro]`. Justifique a escolha no relatório com evidência (teste + medição de bytes), não opinião.
- Cuidado redobrado quando a **sessão atual é `agy`**: não quebrar `deliverAcpContext`, `activeRequestStart`, nem gerar `ANTIGRAVITY_PROMPT_TOO_LARGE`.

### 5. Segurança / não-regressão

- Sem `--no-verify/--force`. Trabalhe em worktree isolada (não edite checkout com turno ACP ativo).
- Antes de cada commit: `npm run check && npm test`. Gate estrito com DSH instalado deve passar sem skips (`DSH_STRICT_INTEGRATION=1`).
- Prefira testes offline/fakes. Se precisar de sonda viva, use `gemini-4-hydrogen (low)` apenas.

## Entregáveis

1. Código + testes (`compaction-selector.*`, migração, fallback que não encolhe, aviso discreto, opt-out `agy` se necessário).
2. `docs/ARCHITECTURE.md` e mapa atualizados (novo componente, novo path do store, novas rotas RPC).
3. Relatório A–H em 1 `.txt` (achado → evidência → commit → teste → limite), se for rodada de especialista.

**Critério de aceite:** desligar General Configs não remove a compactação; falhar principal + fallback sempre cai no modelo da sessão sem erro fatal; sessão `agy` longa compacta e continua; aviso aparece nos 3 casos.
