# Performance — Design e Plano de Otimização do DSH via `spig-dsh-toolkit`

> Documento de design orientado por evidência empírica (Fase 0) para o novo componente isolado **`performance`** (`Settings → Spig Toolkit → Performance`) e para as correções cirúrgicas subsequentes nos componentes donos (`mobile`, `compaction-selector`, `subscriptions`).
> Alvo de contrato: `spig-dsh-toolkit` sobre `DSH 0.3.0-rc.5` (Host Node + Web GUI Desktop e Mobile).

---

## 1. Problema e Objetivos

Três sintomas principais motivaram esta frente:

1. **Abertura e alternância lentas de sessões longas** (Desktop e Mobile).
2. **Travamento severo ao abrir e fechar o teclado virtual no celular** (ciclos de resize do `visualViewport`).
3. **Overhead contínuo em segundo plano** (CPU, latência de `fetch`, memória RSS e tráfego ocioso).

Princípios arquiteturais obrigatórios:

- **Isolamento estrito de componentes (hard rule):** o componente `performance` não importa nem depende de nenhum outro componente (`mobile`, `subscriptions`, `compaction-selector`, etc.); sua remoção física mantém todos os irmãos íntegros e testáveis (`test/universal-removal.test.mjs`).
- **Opt-in explícito e reversível:** o componente nasce **desligado por padrão** (`defaultEnabled: false`). Mesmo quando ativado em `Plugins → Spig DSH Toolkit`, nenhuma otimização de browser ou de perfil Host é aplicada silenciosamente até ação explícita do usuário.
- **Orientado por benchmarks reais:** só entram fixes com ganho mensurável ou mecanismo comprovado; hipóteses refutadas por controle negativo ficam fora.
- **Segurança e privacidade:** todas as rotas RPC exigem `admittedBrowserOwner` + `same-origin`; nenhuma resposta expõe caminhos absolutos do Host, IDs de sessão, prompts ou credenciais.

---

## 2. Evidência Empírica da Fase 0 (Baseline Isolado)

Medições executadas em ambiente 100% isolado (`E:/spig-dsh-toolkit/bench-phase0/`), com fixtures sintéticas v4 válidas (sem tocar `~/.dsh` nem o checkout ativo):

### 2.1 Teclado Mobile (`Bench 0.3` — 390×844, CPU 4×, `sess-300`, por ciclo abrir+fechar)

| Variante | Ciclo total (mediana) | `UpdateLayoutTree` | `Paint` | Long Tasks (>50 ms) | rAF p95 / max | Forced Reflows / MOs |
|---|---:|---:|---:|---:|---:|---:|
| **Baseline atual** | **20.705 ms** | **12.030 ms** | 583 ms | **19.272 ms** | **1.700 / 2.017 ms** | 28 / 56 |
| Só `cv-fix` (`content-visibility: auto` nos `.flowItem`) | 10.592 ms (**−48,8%**) | 5.110 ms (**−57,5%**) | 225 ms (−61,5%) | 9.020 ms (−53,2%) | 667 / 1.017 ms | 28 / 56 |
| Só `split-media` (extrair 5 `@media` de `mobile.css`) | 12.833 ms (**−38,0%**) | 10.104 ms (−16,0%) | 579 ms | 11.283 ms (−41,5%) | 1.550 / 1.667 ms | 28 / 56 |
| **`cv-fix` + `split-media`** | **6.876 ms (−66,8%)** | **4.521 ms (−62,4%)** | **217 ms (−62,9%)** | **5.199 ms (−73,0%)** | **617 / 683 ms** | 28 / 56 |

*(Confirmado também com foco real por toque no compositor Lexical: `21.194 → 10.808 ms` com `cv-fix`.)*

### 2.2 Abertura e Troca de Sessões Longas (`Bench 0.2` — A/B `cv-fix`)

- **Armadilha de DOM descoberta empiricamente:** no DSH `0.3.0-rc.5`, `[data-chat-flow]` envolve os itens num `<div data-slot="conversation.chat.flow" style="display:contents">`. O seletor antigo de `mobile` atingia apenas o container `.column` (1 elemento sempre visível) e deixava 100% dos `.flowItem` com `content-visibility: visible`, além de não cobrir Desktop. Um seletor `[data-chat-flow] > [data-chat-flow-key]` teria 0 matches na coluna principal. O seletor validado é:
  `[data-chat-flow]:not([data-step-process-content]) > [data-slot="conversation.chat.flow"] > [data-chat-flow-key]:not([hidden]):not(:focus-within)` (com `contain-intrinsic-size: auto 36px` específico para `turn-tail` e `auto 120px` para mensagens).

| Cenário | Baseline | Com `cv-fix` | Ganho medido |
|---|---:|---:|---:|
| Abertura `sess-300` Desktop 4× | 7.210 ms (`Layout 1.487 ms`) | 6.197 ms (`Layout 504 ms`) | **−14,0%** (`Layout −66,1%`) |
| Abertura `sess-500` Desktop 4× | 7.273 ms (`Layout 1.462 ms`) | 5.819 ms (`Layout 491 ms`) | **−20,0%** (`Layout −66,5%`) |
| Abertura `sess-300` Mobile 4× | 9.098 ms (`Layout 2.470 ms`) | 7.027 ms (`Layout 568 ms`) | **−22,8%** (`Layout −77,0%`) |
| Abertura `sess-500` Mobile 4× | 8.867 ms (`Layout 2.464 ms`) | 6.878 ms (`Layout 686 ms`) | **−22,4%** (`Layout −72,1%`) |
| Troca `A → B / B → A` Desktop 4× | 4.282 / 4.746 ms | 3.583 / 2.855 ms | **−16,3% / −39,8%** |
| Troca `A → B / B → A` Mobile 4× | 6.188 / 4.229 ms | 4.331 / 3.173 ms | **−30,0% / −25,0%** |

### 2.3 Host — Cache LRU e `experimental-inspector` (`Bench 0.1`)

- **`preparedSessionCacheSize`** (`session-query-sqlite`, ciclando 12–20 sessões):
  - `5` (padrão): 0% hit em 12–20 sessões (`~29,9 ms` por leitura).
  - `16`: hits em 12 sessões (`1,66 ms`, `+36 MiB` heap), thrashing em 20.
  - **`32`**: hits em 20 sessões (**`1,55 ms` vs `29,9 ms`**, custo de apenas `+59,6 MiB` heap).
- **`@deepseek-ai/dsh-experimental-inspector`** (ativo no perfil `web` com `captureFetch: true` e `profileStalls: true`):
  - Latência média de `fetch`: **`5,32 ms → 12,49 ms` (+134,8%)**, p95 `14,76 → 22,68 ms` (isolado em `captureFetch`).
  - CPU do Host: **`5,63% → 11,15%` (~2× CPU)** pelo profiler V8 contínuo a 200 Hz (`profileStalls`).
  - Memória RSS: **`+58,6 MiB`** do worker + **`+75,7 MiB`** retidos pelas capturas.
  - Ambos os campos (`captureFetch` e `profileStalls`) são **`.volatile()`** no DSH e aplicam **ao vivo** via `configEditor.edit` (`loader/volatile-update`), sem reiniciar o Host!

### 2.4 Matriz de Plugins (`Bench 0.4` / `0.5`) e Controles Negativos

- Confirmados para fases seguintes nos componentes donos: `mobile.css` (195 KB / 328 `:has(`) injetado no Desktop; `compaction-selector` disparando 17 RPCs `spig-compaction.notices` simultâneas na abertura; `subscriptions` fazendo `POST subscriptions-auth.speed` a cada 3 s em idle; `dsh-better-sidebar` rodando poll de layout a cada 500 ms (reportado no Diagnóstico).
- **Descartados/rebaixados por controle negativo:**
  - Checkpoint/truncagem do WAL de `session-search.db`: não melhora latência FTS5 (`p50 32,5 → 30,4 ms`, `p95 908,7 → 922,3 ms` = ruído). Fica apenas como informativo de espaço em disco no Diagnóstico.
  - `touchmove { passive: false }` isolado: ganho de apenas `−0,91 ms` em carga leve; permanece higiene secundária em `mobile`, não prioridade.
  - Cap visual de `TerminalBlock`: `ToolRow.module.css` já limita `--dsl-terminal-output-max-height: 224px` nativamente; CSS só contribui com `contain: layout style` opcional.

---

## 3. Decisão de UX: Modelo Híbrido na Aba `Performance`

Pergunta de design: *um botão geral ou um interruptor para cada fix?*

**Decisão: Modelo Híbrido (3 níveis complementares)**, seguindo a linguagem visual de `General` e `SPIG Ops`:

1. **Nível 0 — Componente (`Plugins → Spig DSH Toolkit → Performance`)**:
   - Desligado por padrão (`defaultEnabled: false`). Desligar desmonta imediatamente os estilos/efeitos do browser e remove a aba, preservando as escolhas salvas e sem reescrever silenciosamente o `cordis.patch.yml`.
2. **Nível 1 — Controle Geral no topo da aba (`Settings → Spig Toolkit → Performance`)**:
   - Contador ao vivo (`X de Y otimizações ativas`).
   - Botão **"Ativar recomendados"** (1 clique liga todos os fixes comprovados da Fase 0: `chatContentVisibility`, `sidebarContentVisibility`, `inspector.captureFetch = false`, `inspector.profileStalls = false`, `sessionQuery.preparedSessionCacheSize = 32`).
   - Botão **"Restaurar padrões"** (1 clique desliga todos os fixes de UI e devolve todas as chaves de Host ao valor herdado, removendo overrides vazios de `cordis.patch.yml`).
   - **Interruptor mestre da seção Interface (Browser)** (`ui.masterEnabled`): pausa/retoma instantaneamente todos os estilos do browser para comparação visual A/B em 1 clique **sem perder as marcações individuais**.
3. **Nível 2 — Interruptores/seletores individuais por fix**, permitindo ativação ou depuração cirúrgica:
   - Ex.: religar `profileStalls` por 1 minuto para gravar um trace do Inspector sem desligar `content-visibility` nem diminuir o cache de sessões.
   - Ex.: desligar apenas `sidebarContentVisibility` se alguma extensão externa de sidebar conflitar, mantendo `chatContentVisibility` ativo.
   - Ex.: reduzir `recentViewLimit` para `3` no celular/baixa RAM mantendo `10` no desktop.

---

## 4. Arquitetura do Componente `performance` (Fase 1)

### 4.1 Mapa de Arquivos

| Arquivo | Papel |
|---|---|
| `src/components/performance.js` | Descriptor `performanceComponent` (`id: 'performance'`, `defaultEnabled: false`, `settingsSectionId: 'spig-performance'`, `inject: []`). |
| `src/components/performance/store.js` | `PerformanceStore` — persistência atômica (`tmp + rename`) em `$DSH_HOME/plugins/spig-dsh-toolkit/performance-settings.json`, allowlist estrita, fila serializada e fail-closed (`readOnly`) em corrupção ou versão futura (`version > 1`). |
| `src/components/performance/host-tuning.js` | Leitura e edição segura dos alvos nativos do Host via `ctx.get('configEditor')` (`experimental-inspector`, `session-query-sqlite`, `ui-workspace`). Preserva chaves irmãs (`path`, `openAt`, `!!js`), agrupa edições por entrada, remove overrides ao voltar ao valor herdado e sanitiza falhas (`not-installed`, `plugin-disabled`, `overridden`, `config-editor-unavailable`). |
| `src/components/performance/diagnostics.js` | Coleta sob demanda (zero timers/polling em idle): status do Host, pegada de disco (`sessions/`, `session-search.db` + WAL, `session_projcache` — apenas contagens e bytes, zero paths/IDs), plugins opcionais pesados ativos e avisos estruturados. |
| `src/components/performance/rpc.js` | Rotas `POST /api/spig-performance.{status,updateUi,updateHost,applyPreset,diagnostics}` — owner-only (`admittedBrowserOwner`), `same-origin`, `application/json`, limite de corpo 16 KiB, `cache-control: no-store`. |
| `src/client/performance-client.js` | Factory `createPerformanceClient(require)`: registra a aba `Performance` (sub-abas `Otimizações` e `Diagnóstico`), gerencia injeção/remoção limpa de tags `<style data-spig-perf="...">` (zero `MutationObserver`, zero `setInterval`), i18n `en` + `pt-BR`. |

### 4.2 Catálogo de Fixes (Fase 1)

| Fix | Escopo | Padrão | Preset Recomendado | Aplicação | Mecanismo |
|---|---|---|---|---|---|
| `ui.masterEnabled` | Browser | `true` | `true` | Imediata | Chave mestre para pausar/retomar os estilos de UI marcados sem perder escolhas. |
| `ui.chatContentVisibility` | Browser | `false` | `true` | Imediata | Reseta `[data-chat-flow]` para `visible` e aplica `content-visibility: auto` em `[data-chat-flow]:not([data-step-process-content]) > [data-slot="conversation.chat.flow"] > [data-chat-flow-key]:not([hidden]):not(:focus-within)` (`auto 120px`, `auto 36px` para `turn-tail`). |
| `ui.sidebarContentVisibility` | Browser | `false` | `true` | Imediata | Aplica `content-visibility: auto; contain-intrinsic-size: auto 32px` em `[role="tree"] [role="treeitem"][data-row-key^="session:"]:not([aria-selected="true"]):not(:focus-within)`. |
| `ui.containToolBlocks` | Browser | `false` | `false` | Imediata | Aplica `contain: layout style` em `[data-chat-flow] [class*="_bodyWrap"]` (opt-in conservador). |
| `host.inspectorCaptureFetch` | Host (`experimental-inspector`) | `true` (DSH) | `false` (desligado) | **Ao vivo** (`.volatile()`) | `configEditor.edit` em `captureFetch`. Elimina clone/base64 de cada `fetch`. |
| `host.inspectorProfileStalls` | Host (`experimental-inspector`) | `true` (DSH) | `false` (desligado) | **Ao vivo** (`.volatile()`) | `configEditor.edit` em `profileStalls`. Para a amostragem V8 contínua a 200 Hz fora de depuração. |
| `host.preparedSessionCacheSize` | Host (`session-query-sqlite`) | `5` (DSH) | `32` (`5 / 16 / 32 / 64`) | Reconciliação Loader | `configEditor.edit` preservando `path`, `openAt` e demais chaves. |
| `host.recentViewLimit` | Host (`ui-workspace`) | `10` (DSH) | mantido (`3 / 5 / 10`) | **Ao vivo** (`.volatile()`) | `configEditor.edit` em `recentViewLimit` (opt-in para reduzir RAM em mobile/máquinas leves). |

### 4.3 Contratos de Segurança e Reversibilidade

- **Nenhuma perda de chaves herdadas em `cordis.patch.yml`**: `dsh-config-editor` substitui o objeto `config` inteiro no override; por isso `host-tuning.js` **sempre** parte de `current` recebido do callback `(current, base) => next` de `configEditor.edit`, preservando `path`, `openAt`, `!!js` e qualquer customização pré-existente do usuário.
- **Limpeza automática de overrides**: ao restaurar uma chave para o valor herdado (`base` ou default do schema quando ausente em `base`), a chave volta ao estado herdado; quando `isDeepStrictEqual(next, base)`, o próprio `configEditor` remove o override do `cordis.patch.yml`.
- **Zero resíduo no DOM**: desativar qualquer fix de UI remove imediatamente sua tag `<style data-spig-perf="...">`; desativar o componente `performance` remove todas as tags no teardown do fork Cordis.
- **Concorrência**: escritas no JSON do store e chamadas ao `configEditor` são serializadas em filas internas.

---

## 5. Roadmap das Fases Seguintes (Componentes Donos, Commits Isolados)

Para manter a regra de isolamento e commits focados, as correções de bugs raiz nos componentes existentes serão implementadas em etapas separadas (sem acoplamento com `performance`):

### Fase 2 — `mobile` (eliminando o restante do travamento de teclado)
1. Corrigir o seletor quebrado de `content-visibility` em `src/client/mobile/styles-layout.js:1369-1372` (parar de marcar `.column`).
2. Extrair os 5 blocos `@media (max-height / orientation)` de `styles-layout.js` para uma tag `<style>` dedicada de ~2 KB (ganho isolado medido de **−38% no teclado**, **−67% combinado com `cv-fix`**).
3. Aplicar media-gate para não injetar os 195 KB / 328 `:has(` no Desktop (`matchMedia` / viewport gate).
4. Unificar o coordenador Read→Write de `visualViewport` (`syncStableViewportHeight` + `installComposerClearance` + tarefas de resize) em um único rAF batcheado e remover a auto-reentrância do `MutationObserver` em `style` (zerando os **28 Forced Reflows** e **56 MOs** por ciclo).
5. Higiene de listeners: `touchmove` passivo fora de swipe ativo e filtro `[data-chat-flow]` nos observers de compatibilidade.

### Fase 3 — `compaction-selector` e `subscriptions` (overhead de rede/RPC)
1. **`compaction-selector`**: deduplicar `spig-compaction.notices` por `sessionId` em cache/in-flight compartilhado (**17 RPCs simultâneas → 1 RPC** na abertura da sessão).
2. **`subscriptions`**: condicionar/reduzir o poll permanente de 3 s de `subscriptions-auth.speed` e do badge de uso quando a aba está oculta ou ociosa.

### Fase 4 — Validação Antes/Depois
Reexecutar a suíte da Fase 0 (`Bench 0.1`, `Bench 0.2`, `Bench 0.3`, `Bench 0.4/0.5`) em ambiente isolado com o pacote compilado do worktree e anexar a tabela comparativa Antes × Depois antes de qualquer merge na `main`.
