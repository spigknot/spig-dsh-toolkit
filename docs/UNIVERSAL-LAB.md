# Toolkit universal — decisões de laboratório, revisão 1.1

Base: Toolkit 0133b1c e SIG-DSHA cf2a6a9c, em árvores independentes. Esta revisão aplica o plano mestre 1.0 ao candidato de laboratório. Não autoriza distribuição nem afirma compatibilidade Android.

| Regra | Decisão, justificativa e prova | Recuo seguro |
|---|---|---|
| M1 | Mobile continua preferido por padrão. Só ativar com inventário confiável sem legado. T3 cobre espera, conflito e reavaliação. | Desativar Mobile pelo gerenciador, sem apagar preferências. |
| M2 | Preservar a checagem de origem e exigir o resultado público de `connection.requestRejection` nas quatro rotas HTTP nativas. Sem serviço, sem rota; sem método, resultado inválido ou exceção: indisponível. Uma origem concordante não prova autenticação. T1: método ausente, recusas, autorização e cancelamento. | Retirar as rotas nativas, nunca aceitar anonimamente. |
| M3 | Capturar o handle público uma vez por serviço com ciclo compartilhado. T2 exige ordens inversas, proteção de geração e liberação exata. | Desligar operações físicas se não houver garantia do ciclo. |
| M4 | Preservar URL, método, envelope, limite de 1 MiB e ausência de chamada direta a `requestRejection` em delete. Substituir o registro cru no `webServer` pela rota Fetch autenticada de `connection`, como as rotas administrativas. Exigir streaming e não registrar alternativa crua na ausência dela. T1: negar antes da persistência, testar corpo grande e retirada. | Suprimir a rota se a composição não autenticar antes do despacho. |
| M5 | Deixar compressão com o Host, sem filtro de porta nem interceptação global. No ensaio T9 de loopback do rc.5, o servidor principal teve codificação e bytes idênticos nos 15 cenários com e sem o interceptor; ele alterava respostas de outro servidor. Provar que Mobile ativo não altera protótipos nem comprime tráfego alheio. | Sem patch de protótipo; tratar eventual lacuna de desempenho em mudança separada. |
| M6 | Sem engrenagem extra e sem observador de locale. Preservar utilitários do cabeçalho sem conhecer os irmãos. T4 com ciclos de largura e ponteiro. | Desligar somente o componente de UI. |

## Autorização das rotas no Host rc.5

- No canal compartilhado `/api`, o despachante `HostConnectionService.createSharedFetchHandler` de `@deepseek-ai/dsh-client-connection` só encaminha rotas Fetch exatas para um principal `owner`. A autenticação do cliente vem antes dessa etapa. Não transportar essas rotas para um servidor direto sem proteção equivalente.
- Toolkit, General Configs, Subscriptions e exclusão Mobile dependem dessa regra do Host. Ela não exige que o objeto do proprietário seja `connection.browserPeer`. Isso não comprova que outro proprietário esteja acessível por uma conexão externa.
- Archive, Busca, Subagentes e a alteração de Compactação exigem também a identidade do navegador proprietário. Preservar essas verificações adicionais. Não extrapolar a regra para as transferências nativas de arquivos, que seguem M2.
- Regressão: `test/toolkit-toggle-dsh.test.mjs` usa o despachante instalado e as rotas montadas, sem listener. Testa recusa antes do manipulador e uma requisição inofensiva do navegador. Não simula emissão de credenciais nem substitui o aceite nos aplicativos.

## Contratos de dados e composição

- **Exclusão:** em vez de escolher outra lixeira silenciosamente ao detectar um irmão, a confirmação informa a lixeira física, o encerramento da sessão ativa e a recuperação manual. Archive mantém sua própria lixeira lógica. O manifesto de recuperação é gravado antes do primeiro rename. Se o movimento falhar, a recomposição não substitui logs de outra geração. Falha de recomposição ou de vínculo exige recuperação explícita; não repetir automaticamente. T2/T5: `mobile-delete-atomic`, `agent-safe-protection` e `mobile-rearm`. Recuo: desabilitar a ação, manter os arquivos e conferir manifesto, nomes e vínculos no Host.
- **Exportação sem senha:** a bancada identificou risco de inclusão de credenciais e seus temporários. O candidato não altera o aplicativo. Sem correção validada em todas as rotas de exportação e preservação das cópias de recuperação, não integrar (T8). Nunca usar uma exportação sem senha como transferência de login.
- **Montagem:** o pin exato e o overlay verificado são anteriores aos toggles. A ponte dos presets pertence ao núcleo, delega ao nativo sem seleção e não depende de um componente removível. Importações do catálogo são ordenadas porque o carregamento frio concorrente do mesmo módulo via ESM e CommonJS falhou em bancada. T6/T7: `universal-contract`, `universal-removal`, `universal-provider-presets`. Recuo: voltar à composição anterior completa, não forçar os patches em outra versão.

Outras fronteiras: sem migração implícita entre lixeiras, sem silenciar proteção persistida do cofre. Na dúvida, recusar mutações. Testar o exportável sem senha sem credenciais de plugins, sem alterar a recuperação interna. Sem provisionamento automático nesta revisão: nada deve ser instalado, reativado ou substituído sem ação deliberada. O pacote tem como alvo de laboratório a composição exata 0.2.2-rc.5; não instalar em rc.1. Em caso de dúvida sobre composição, manter o perfil anterior antes de carregar os patches.
