# Relatório de Auditoria e Correções — Componente Mobile (`spig-dsh-toolkit`)

Relatório consolidado da auditoria técnica do componente **Mobile** em `E:\spig-dsh-toolkit\universal-a` (`src/client/mobile/` e `src/components/mobile/`), cobrindo bugs colaterais sobre a UI nativa do DeepSeek Harness (DSH 0.2.2+) e outros plugins/componentes, além de correções defensivas e de contrato no host.

---

## 1. Resumo das Verificações

- **Build e paridade do bundle:** `node scripts/build.mjs` + `npm run check` (`node scripts/check.mjs` incluindo inventário `MAPA-TOOLKIT.md` e `code-map`) → OK.
- **Suíte Mobile + regressões comportamentais:** todos os arquivos `test/mobile-*.test.mjs` aprovados (`mobile-collateral-guards`, `mobile-client-core`, `mobile-client-lifecycle`, `mobile-host`, `mobile-host-dsh`, `mobile-isolation`, `mobile-rearm`, `mobile-delete-atomic`, `mobile-delete-proxy`, `mobile-transfer-limits`).
- **E2E em Chrome headless:** `test/mobile-browser.e2e.test.mjs` (`desktop`/`phone`/`tablet`) → aprovado.

---

## 2. Bugs Corrigidos — CSS e Isolamento Visual

| Bug | O que foi feito para corrigir | Arquivo editado |
|---|---|---|
| Ocultação total de slots públicos (`conversation.header.leading`, `settings.action`), da busca em `[data-shortcut-modal="shortcuts"] [class*="_searchRow"]` e do botão `viewsMore` no cabeçalho/tablet | Removidas regras de `display: none` em slots inteiros e em `searchRow`/`viewsMore`, preservando apenas o botão nativo específico onde necessário | `src/client/mobile/styles-layout.js`, `src/client/mobile/styles-misc.js` |
| Seletores sem escopo (`[class*="_trailing"] > [class*="_primary"]`, `header:has(> *)`, `[class*="irow"]`) afetando componentes de terceiros e cabeçalhos arbitrários | Escopados ao container do composer (`[data-composer-card]`), ao cabeçalho principal (`:has([class*="_headerLeading"])`) e à raiz do market/settings (`[data-dsh-market-root]`) | `src/client/mobile/styles-layout.js`, `src/client/mobile/styles-compat.js` |
| Coexistência da barra de estatísticas (`[data-mobile-nav="stats"]`) quebrada com `SubscriptionUsageBadge` e `stats-tps-reserve` (dependência de `:last-child` e exposição de `<style>`/`<script>`/`<template>`) | Removida dependência de `:last-child`, excluídos `[data-mobile-nav="stats-tps-reserve"]`, `<style>`, `<script>` e `<template>` das regras de flex/shrink | `src/client/mobile/styles-compat.js` |
| Regra de largura de modais em tablet atingindo a própria sidebar drawer do DSH (`role="dialog" aria-modal="true"`) e `z-index` de diálogos de exclusão/aviso abaixo do portal ou sobrepondo `[data-dsha-file-sheet]` | Excluído `:not([class*="_sidebarCol"] *)` nas regras de `aria-modal`, excluído `[data-dsha-file-sheet]` da elevação genérica de portais, adicionado `[data-mobile-nav="delete-warning"]` e elevado `z-index: 1400 !important` sob `@media (pointer: coarse)` | `src/client/mobile/styles-base.js`, `src/client/mobile/styles-misc.js` |
| Controles interativos (`[role="switch"]`, `select`, `textarea`, `label`) dentro de `li[data-plugin-package]` bloqueados pelo overlay `cardOpen::after` | Elevados esses controles acima do overlay na regra de `li[data-plugin-package]` | `src/client/mobile/styles-layout.js` |
| Regras de linha do navegador de arquivos (`li > button:first-child`) desatualizadas para o layout DSH 0.2.2+ (`li > div > button`) | Atualizado seletor para cobrir `li[data-files-entry="file"]:has(> [data-mobile-nav="file-share-row"]) > div:first-child` e `> button:first-child` | `src/client/mobile/styles-compat.js` |
| Modal do seletor de arquivos do host (`host-file-picker-overlay` e `host-file-picker-card`) exibindo transparência excessiva sobre a tela de fundo | Removida toda a transparência com fundos sólidos 100% opacos para tema claro e escuro (`--dsw-static-neutral-bluish-*` com fallbacks sólidos), `opacity: 1 !important` e `backdrop-filter: none !important` em ambos os elementos | `src/client/mobile/styles-base.js` |

---

## 3. Bugs Corrigidos — Composer, Gestos, Shell e Compatibilidade Client

| Bug | O que foi feito para corrigir | Arquivo editado |
|---|---|---|
| `installFocusGestureGuard` bloqueava foco via `<label for>`, navegação por `Tab`, aceitava `pointerdown` sintético em `body`/`documentElement` e dava `blur()` prematuro ao clicar em botões/controles interativos; ordem LIFO de `installFocusLayer` conflitando com guards específicos | Adicionados `isLabelForControl`, janela de navegação por `Tab`, filtragem de `event.isTrusted === false` quando o alvo é `document.body` ou `document.documentElement` (mantendo compatibilidade com eventos sintéticos direcionados a controles), lista de isenção `BLUR_EXEMPT_INTERACTIVE_SELECTOR` para `blurUnfocusedTap`, e reordenado o registro de `installFocusGestureGuard` antes dos guards de modal de atalhos e menu de modelos | `src/client/mobile/effects-composer.js`, `src/client/mobile-client.js` |
| `installComposerKeyboardGuard` sobrescrevia `editor.focus` via `Object.defineProperty`/`delete` direto e `installComposerEnterNewline` retinha referências fortes de editores desconectados | Migrado para `installFocusLayer` e usado registro com `WeakRef` + poda de nós desconectados; conectado `stopGate` nos disposers de todos os efeitos | `src/client/mobile/effects-composer.js` |
| `installModelMenuKeyboardGuard` combinava seletores amplos de menu/searchbox e reagía a eventos não confiáveis | Estreitados seletores ao menu de modelos (`_7KE1Ra_menu` / `aria-controls$="-models"`) e ignorado `pointerdown` não confiável | `src/client/mobile/effects-composer.js` |
| Swipe da sidebar sobrescrevia/apagava estilos inline nativos do drawer (inclusive em `commitWithAnimation` e ao restaurar `content-visibility` de elemento não capturado), disparava sobre inputs/sliders/menus/diálogos/horizontal-scroll e podia alternar a sidebar durante teardown | Adicionado ledger de estilos inline originais do drawer (`savedDrawerStyles`) aplicado também em `commitWithAnimation` e `applyFollow`, `restoreDrawerProp` tornado no-op para propriedades não capturadas, exclusões `SWIPE_EXCLUDED_TARGET_SELECTOR` e `targetOwnsHorizontalGesture`, escopo local em `markStrokeConsumedLocal`, escopo de subagent/team chips e preservação de estilos/atributos no lightbox | `src/client/mobile/effects-gestures.js` |
| Drawer nativo (`aria-modal="true"`) tratado como modal estrangeiro em `installOverlayInteractions`, quebrando Escape/tap-to-close; `installDocumentScrollLock` corrompendo descritores nativos de `scrollTo`/`scrollBy`; `installDebugBadge` em loop infinito de `MutationObserver`; `createPanelBackExitTask` vazando `extraArmed`/histórico; `installPhoneChrome` duplicando `<meta name="theme-color">` | Substituídas checagens por `foreignModalOpen()`, preservados/restaurados descritores originais em `installDocumentScrollLock`, corrigido `installDebugBadge`, sanitizado `freezePanel`, isolado `createPanelBackExitTask` sem `history.back()` no dispose, ajustado tratamento de Escape/popups e evitada duplicação de `theme-color` | `src/client/mobile/effects-shell.js` |
| `openDrawerAfterKeyboard` deixava timers e listeners de `resize` ativos após desmontagem do plugin (podendo reabrir a sidebar em até 450 ms); `installMobileEffect` não propagava `stopGate` no disposer manual | Adicionado `cancelPendingDrawerOpen()` ligado ao teardown do reconciler em `mobile-client.js` e corrigido retorno do disposer em `installMobileEffect` | `src/client/mobile/platform.js`, `src/client/mobile-client.js` |
| `createStatsLineTask`, `installInstalledListRows`, `installSessionMenuDelete`, `installAionuiCompat` e `installPluginCardTap` com heurísticas amplas/frágeis e risco de vazar estado ou interceptar elementos de plugins | Ancorada detecção em `[data-composer-stats]` e `[data-dsh-market-root]`, endurecida busca de menu de sessão sem depender de label localizado/ordem genérica, encurtado spoof de `navigator` em `installAionuiCompat`, respeitado `defaultPrevented` em `installPluginCardTap` e ligados `stopGate`s | `src/client/mobile/effects-compat.js` |
| **A.1 (Auditoria Core/Host):** `FileDeliveryActions` exigia `p.absolutePath`, mas no DSH 0.2.2+ os slots `deliverables.file.actions` e `deliverables.review.file.actions` passam `{ actionUrl, available, pending, onAction }`, tornando os botões mortos e sem nome/detecção de imagem no sheet | Adicionado `parseDeliveryActionUrl` (parseando `sessionId`, `seq`, `index`) e atualizados `FileDeliveryActions`, `NativeFileActions`, `NativeFileButtons`, `openNativeFileMenu` e `prepareNativeFile` para aceitar `{ actionUrl, label }`, respeitar `pending` como estado `busy`, inferir nome/extensão (e opção "Save to gallery") a partir do DOM de `[data-presented-file]` / `[data-changes-review]` via `inferDeliveryLabel`, mantendo propositalmente independente de `available` (que no DSH indica apenas `workspaceDesktop().available` para `open-in-app` no desktop do Host, não a disponibilidade do download HTTP mobile) | `src/client/mobile/components.js` |
| **A.2 (Auditoria Core/Host):** `LegacyFilesRowShare` e `NativeFilesRows` buscavam `anchor.closest('[data-files-state="tree"]')`, que sempre retornava `null` porque o slot `sidebar.right.tab.files.actions` fica no header, fora da árvore; e o CSS inline esperava `li > button:first-child` em vez de `li > div:first-child` | Atualizada resolução da raiz para subir até `[data-files-page]` (ou ancestral com `[data-files-state="tree"]`) e consultar a árvore descendente; atualizado o CSS injetado de `NativeFilesRows` para `li > div:first-child` e `> button:first-child` | `src/client/mobile/components.js` |
| **P1, P2, P3, P8 (Defensivos Client):** fechamento global do native file sheet e `window.DSHAFileTransfer` sem ownership por instância (incluindo leitura prematura de `ownerRef.current` no 1º render, `null === null` no unmount e restauração de face já descartada em `apply` sobreposto A → B); toast de fallback sem cancelamento/ref-count de timer no teardown; stylesheet concorrente removida em apply sobreposto; sheet sem scroll lock e com falha de Tab quando foco está fora do painel | Adicionado ownership por instância em `showNativeFileSheet` / `closeNativeFileSheetFor(owner)` com leitura tardia de `ownerRef.current` no `onClick` e guarda `owner !== null`; pilha viva `nativeFileTransferStack` + `nativeFileTransferInitial` em `installNativeFileActions` (nunca restaura face morta e só limpa toast quando a pilha zera); limpeza de toast em `mobile-client.js` apenas quando `activeStyleTags.size === 0`; implementado `activeStyleTags` em `mobile-client.js`; adicionados travamento de scroll de fundo e trap completo de `Tab` no sheet | `src/client/mobile/components.js`, `src/client/mobile-client.js` |

---

## 4. Bugs Corrigidos — Core e Host (`src/components/mobile/`) 

| Bug | O que foi feito para corrigir | Arquivo editado |
|---|---|---|
| **A.3 (Auditoria Core/Host):** `deleteSession` não fazia cascata para sessões filhas (`origin === 'subagent'` ou `delegationDepth > 0`), deixando diretórios, agentes vivos, referências de workspace e verificações do cofre (Safe) órfãos, além de travar apenas o `sessionId` raiz; falhas parciais na cascata, retry após falha parcial e teardown sequencial sem pré-validação podiam reportar `delete-failed`, burlar o fence de recuperação no retry ou encerrar subagentes antes de recusar a raiz | Implementado `deletionClosure` (pós-ordem de descendentes `origin === 'subagent' || delegationDepth > 0`, sem incluir forks), serialização pelo lock composto `withSessionOperations(initialClosure, ...)`, verificação de `interruptedSource` e de diretório canônico vivo para descendentes ausentes de `persistence.list()`, pré-validação de `inspectLiveTeardown` em toda a closure antes de cancelar/dispor qualquer agente, verificação de Safe, tag `-c<12hex>` + `cascadeRoot` em `manifest.json` para manter o fence em `retainedPlan` no retry após falha parcial e retorno obrigatório de `500 recovery-required` se qualquer target anterior já tiver sido movido para `.sessions-trash` | `src/components/mobile/delete-session.js` |
| **A.4 (Auditoria Core/Host):** Exclusão de sessão não removia artefatos de spill (`dsh-spill-local`) em disco (e o fallback inicial usava `encodeSegment` em vez do layout real do DSH 0.2.2+) | Adicionado `cleanSpill` usando `spillStore.root`, tentando `spillStore.sessionDir` / `@deepseek-ai/dsh-spill-local` e caindo no layout canônico real do DSH 0.2.2+ `session-<sha256(sessionId).slice(0,12)>`, com guarda defensiva `inside(resolve(spillRoot), resolve(dir))` antes de `rm`; passado `spillStore` a partir do `runtime.js` | `src/components/mobile/delete-session.js`, `src/components/mobile/runtime.js` |
| **A.5 & P5 (Auditoria Core/Host):** Exclusão de sessões não-vivas não emitia `api-session/removed` (outros clientes ficavam com lista obsoleta) nem limpava `sessionProjectionCache` / caches em memória do `workspaceRegistry` | Passados `sessionProjectionCache` e `emitRemoved: (id) => ctx.emit?.('api-session/removed', id)` no `runtime.js`; limpeza do cache de projeção, dos mapas em memória do `workspaceRegistry` (`headers`, `sessionPaths`, `invalidSessionPaths`, `missingSessionPaths`) e emissão de `api-session/removed` para cada id da closure após commit bem-sucedido | `src/components/mobile/delete-session.js`, `src/components/mobile/runtime.js` |
| **A.6 (Auditoria Core/Host):** Rotas `/api/dsha/files/*` eram registradas direto em `webServer` e ignoravam o waterfall `connection/request` do DSH (ex.: bloqueio durante instalação); e `/api/dsha/files/prepare` não suportava `actionUrl` | Encaminhado `transfers.handle` por `this.ctx.waterfall('connection/request', req, res, () => this.dispatch(kind, req, res))` quando disponível, e adicionado `resolveActionUrl` para resolver `api/present.open` (via `sessionQuery.readEvent`) e `api/changes.open` (via `await workspaceChanges.summary` com `try/catch` mapeando falhas para `404 source-not-found`) em `prepare` | `src/components/mobile/file-transfer.js` |
| **P4 (Defensivo Host):** `/api/mobile-nav.session.delete` aceitava qualquer peer `owner` (incluindo credenciais de API sem sessão de navegador) | Adicionada verificação `admittedBrowserOwner(ctx.get('connection'), request)` exigindo `admission.peer === connection.browserPeer && principal.kind === 'owner'` quando `connection.admit` e `browserPeer` estão presentes | `src/components/mobile/runtime.js` |
| **P11 (Defensivo Host):** `markDetached` em `moveToTrash` chamava `rename` importado diretamente em vez do seam injetado `renameFn` (`deps.trashRename`) | Corrigido `markDetached` para usar `renameFn` | `src/components/mobile/delete-session.js` |

---

## 5. Testes de Regressão e Arquivos Editados

### Arquivos de código-fonte editados
- `src/client/mobile-client.js`
- `src/client/mobile/platform.js`
- `src/client/mobile/components.js`
- `src/client/mobile/effects-composer.js`
- `src/client/mobile/effects-gestures.js`
- `src/client/mobile/effects-shell.js`
- `src/client/mobile/effects-compat.js`
- `src/client/mobile/styles-base.js`
- `src/client/mobile/styles-layout.js`
- `src/client/mobile/styles-compat.js`
- `src/client/mobile/styles-misc.js`
- `src/components/mobile/delete-session.js`
- `src/components/mobile/file-transfer.js`
- `src/components/mobile/runtime.js`
- `lib/client.js` *(regerado via `node scripts/build.mjs`)*

### Testes adicionados
- `test/mobile-collateral-guards.test.mjs` — cobre focus gesture guard, ordem de registro de guards, scroll lock, `cancelPendingDrawerOpen`, contratos de isolamento CSS, layout DSH 0.2.2+ da aba Files, cascata de exclusão de subagentes (sucesso, falha parcial → `recovery-required`, pré-validação sem cancelar subagentes, `interruptedSource` em descendentes, guarda `inside()` em `cleanSpill`, `sessionProjectionCache`, `api-session/removed`, `trashRename`), `connection/request` waterfall + `api/present.open` e `api/changes.open` (assíncrono e 404) em `/api/dsha/files/prepare`, restrição de `browserPeer` em `/api/mobile-nav.session.delete`, testes comportamentais de P1/P2/P3/P8 (`ownerRef`, `closeNativeFileSheetFor(null)`, `DSHAFileTransfer`, toast timer, ref-counting de `<style>`, scroll lock e trap de `Tab`), A.1 (`pending`, `available: false` em host headless, inferência DOM de nome/imagem para galeria) e restauração de estilos inline do drawer em `effects-gestures.js`.

### Itens defensivos mantidos sem alteração (por design / escopo)
- **P6 (Web Share transient activation em leituras de até 200 MiB):** limitação inerente do navegador; o fallback para download com aviso já é o comportamento intencional.
- **P7 (`pointer: coarse` como ponteiro primário / Safari < 14):** tradeoff deliberado de detecção de dispositivo.
- **P9 (`inventoryRequired: true`):** proteção intencional contra conflito com o plugin legado `dsh-web-mobile`.
- **P10 (manifesto legado corrompido em `.sessions-trash`):** fail-closed intencional para segurança de recuperação.
- **P12 (botões mobile montados e ocultos via CSS no desktop):** mitigado pelo ref-counting do `<style>` (P3).
