# Session Search — reconstrução para o DSH 0.2.2-rc.5

## Decisões e limites de propriedade

O cliente antigo de busca dividia arquivo e fábrica com Configurações Gerais. Sua lupa percorria elementos já renderizados e a integração da barra lateral reconhecia campos por classes ou palavras no placeholder; uma consulta de conteúdo sem filtro de IDs era filtrada depois. Nada disso prova a completude de um histórico paginado. O código antigo está no backup da 2.1.0; não é um fallback. O fallback é o próprio DSH.

A versão nova deixa Configurações Gerais só com suas funções anteriores (engrenagem e compactação). Busca tem fábrica própria, carregada apenas quando o componente está habilitado e o host confirma que está ativo. O host não deve instalar, substituir nem reconfigurar `sessionQuery` na raiz: ele também é dependência do `SessionController`.

## Contratos verificados no runtime de desktop

- `sessions.list`: catálogo de metadados, independente da janela de eventos já aberta. `sessions.search(query, signal)`: pesquisa **conteúdo** e devolve resultados limitados. Em `@deepseek-ai/dsh-client-ui-workspace/src/client/rows/WorkspaceBrowser.tsx`, o componente nativo agenda essa busca após 250 ms de pausa. A afirmação de que o DSH só busca títulos não vale para este código. Disponibilidade do índice no perfil é outra questão.
- `sessions.binding(id)`: referência emprestada à sessão já retida pelo cliente, com `eventSource` observável e `session.loadThrough(seq)`. Montar uma interface de busca não deve reter sessões fechadas para poder enumerá-las.
- `sidebar.workspaces` pertence ao navegador inteiro de workspaces: lista, cabeçalho, pesquisa, diálogos e ações. Substituí-lo por uma lista parcial perderia funções nativas. Uma adaptação de entrada só é válida enquanto sua estrutura e a fonte do filtro forem reconhecidas.
- A ordem e os offsets de ocorrências pertencem aos eventos de mensagem, não aos nós do DOM. O DOM entra só na etapa de **apresentação**, após a escolha de uma ocorrência. Se um alvo não puder ser identificado, não se deve rolar nem destacar a mensagem errada.
- `connection.rpc.call` aceita `AbortSignal`. A entrega de cada página precisa verificar cancelamento mesmo quando a implementação de transporte não interrompe imediatamente. Não persistir pesquisa, resultados ou segunda preferência de arquivamento.

## Arquivamento nativo (Contrato A)

O Host exige `workspaceRegistry` e consulta `archivedSessionIds` antes de abrir qualquer corpo, inclusive em busca direta por ID e ao retomar um cursor. Uma arquivada devolve `search/not-found` na busca direta e é excluída do lote global. Sem estado válido, a busca aguarda o serviço ou retorna `search/unavailable`; não presume lista vazia. Se o arquivamento ocorrer após a abertura, a observação é liberada e o resultado obsoleto é descartado ao revalidar o estado.

O Client lê a projeção `workspaces.list`. Digitar filtra apenas títulos. Na vista padrão, somente sessões elegíveis aparecem; em `show`, arquivadas podem aparecer por título/metadados nativos, mas o Enter só envia IDs não arquivados; em `only`, aparecem apenas títulos/metadados de arquivadas, sem RPC de corpo. Hits, snippets e cursores obsoletos não autorizam nova leitura. O Search não consulta a lixeira nem serviços do Archive Manager: desarquivar no DSH restaura a elegibilidade, mesmo que exista um registro privado antigo.

## Escopo do texto e desempenho

A consulta compara texto humano e respostas do assistente, preservando mensagens anteriores à compactação. Não inclui raciocínio, mensagens de sistema, chamadas de ferramenta nem blocos de imagem. Os offsets são em unidades UTF-16 e endereçam o bloco original. O histórico é lido no host, sem abrir todas as conversas na interface. Ler um histórico frio pode custar mais do que uma busca indexada: a escolha evita depender de um índice incompleto ou exigir reindexação no Android.

Os clientes paginam até o fim, inclusive após uma página vazia que contenha continuação. A busca global envia no máximo 200 IDs por lote; há orçamento por página e sinal de cancelamento. A origem, por si só, não impede o Host de pesquisar uma conversa elegível (`main`, `subagent` ou outra): corpora reais guardam conversas de trabalho em sessões com `delegationDepth=1`, e excluí-las esvaziava a busca embora os títulos continuassem visíveis (regressão corrigida na 2.2.1). Histórico ilegível gera um aviso de resultado parcial e não apaga os acertos de outras conversas. A busca de ocorrências retoma o texto pelo último **offset** em vez de contar de novo todas as ocorrências anteriores. Classificações de uma observação imutável podem ser reutilizadas pelo host com chave fraca; não há cache persistente novo nem sessão retida pelo Toolkit para esse fim.

A navegação global usa `uiWorkspace.openSession(id)`, verifica a retenção `mainView` e aguarda `openState === 'open'` da sessão correta. O cliente nunca lê propriedades diretas do `ctx` (como `ctx.document`): no Cordis real o contexto é um proxy estrito e qualquer leitura não declarada lança `cannot get property ... without inject`, matando o fork inteiro em silêncio — o documento do navegador vem de `globalThis`, e serviços vêm de `ctx.get` com `inject` declarado (regressão coberta pelo teste `search-client-stack`, que impersona o proxy estrito). O DSH não abre diretamente uma conversa arquivada; a busca não a desarquiva automaticamente. A lupa no cabeçalho da conversa abre a pesquisa manualmente. No painel, Enter avança depois de pesquisar, Shift+Enter volta e Escape fecha. Se a renderização de Markdown impedir um destaque exato, o texto-fonte da ocorrência é mais confiável que marcar outra palavra por aproximação.

O backup e a distribuição de teste ficam fora da árvore que alimenta o host do usuário. O componente continua desligado por padrão.
