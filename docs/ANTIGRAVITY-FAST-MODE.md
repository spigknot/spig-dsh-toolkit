# Antigravity · Fast Mode (Beta)

## Objetivo e limites

Reduzir idas ao modelo e bytes de exploração de código sem trocar modelo, prioridade, permissões ou transporte. Vale só para a rota Antigravity, opt-in, ligado na aba **SPIG Ops** e salvo em `operations-efficiency.json`. Até haver uma escolha nova, vale a que estava em `providers.antigravity.agyFastMode`, que Subscriptions preserva sem alterar. Requer a ponte DSH e o SPIG Ops; sem qualquer um dos dois, fica inativo. A configuração é da rota, não da conta. Não há instalação externa, servidor MCP, execução de scripts, leitura automática de diretórios, atualização em segundo plano ou edição de regras no workspace.

## Divisão entre os componentes

- **SPIG Ops decide** (`src/components/operations/agy-fast.js`): o que anunciar para o catálogo e quais posições manter de cada resultado. Função pura e síncrona, sem acesso a contas, cabeçalhos, instruções do sistema ou histórico inteiro: recebe só o pedido da pessoa, as chamadas e os resultados do passo e do passo anterior.
- **Subscriptions executa** (`antigravity-fast-mode.js`): valida a oferta contra o catálogo, traduz os quatro atalhos em chamadas comuns, monta o trecho a partir das posições (`src/core/agy-fast-view.js`) e confere os limites. Posição inválida, erro ou ausência significam resultado inteiro.
- **SPIG Ops sai no meio de uma cadeia:** a oferta anunciada fica guardada por sessão com o catálogo exato. A cadeia termina com o mesmo cabeçalho e resultados inteiros; a próxima mensagem começa sem Fast Mode, com no máximo uma reconstrução da sessão ACP. Depois de reiniciar o DSH sem o SPIG Ops, os IDs `agy_fast_*` antigos servem só de correlação.
- **Sem ferramenta aproveitável** (nem `read`, `grep` ou `pwsh`), nada é anunciado. A aba informa o que a última mensagem permitiu.
- **Resultado já podado pelo DSH** não é cortado de novo. A identificação é pelo texto do marcador, única evidência que o DSH deixa na mensagem.

## Desenho

- No começo do pedido, fixar o modo até o fim da sequência de ferramentas. Resumos e chamadas auxiliares ficam de fora. Usar o mesmo cabeçalho estável e curto nos dois transportes. Uma mudança pode exigir recriar **uma vez** a sessão interna ACP no próximo pedido: o histórico DSH permanece. Em ACP incremental, não reenviar catálogo.
- As operações compostas são **atalhos do protocolo**, não ferramentas globais. Só oferecê-las se o catálogo DSH fornecer os parâmetros necessários. Converter um bloco válido em chamadas individuais de `grep` / `read` com IDs próprios, sujeitas aos mesmos controles, cartões e histórico de sempre. Recusar o bloco inteiro se um item for inválido. Não delegar shell ou escrita. O outline é uma busca heurística por declarações, não um parser de linguagem.
- Reduzir somente a cópia enviada ao modelo de resultados volumosos dos atalhos ou de leituras paralelas elegíveis (V2). Conservar erros, sinalizar omissões e permitir pedir detalhes com uma leitura individual ou direcionada. Manter originais e fingerprints intactos; medir o texto efetivamente enviado nos limites de CLI/ACP. Registrar somente contagens de bytes, nunca dados dos arquivos.
- Sem duplicar o mecanismo de comandos do DSH: para verificações, instruir a filtrar logs extensos preservando falhas, não alterar silenciosamente saídas arbitrárias. Não criar snapshots automáticos: provocariam acesso implícito e variação no prefixo.

## Métricas locais, comparação e continuidade

As métricas pertencem ao **SPIG Ops** (aba própria nas configurações do Toolkit, componente desligado por padrão). Subscriptions só informa os números de cada chamada; sem o SPIG Ops, nada é guardado e o acesso não muda. Não é necessário ativar o Fast Mode para observar a linha de base. Há filtros por hoje, 7 ou 30 dias UTC e por transporte (todos, ACP, CLI). Cada coluna mostra o modo **efetivamente usado na ponte**, não a preferência salva agora. Compare médias por prompt, volume de amostras e cobertura de tokens: as tarefas, os modelos e o tamanho das conversas podem ser diferentes. Isto não é um ensaio controlado nem um medidor oficial de quota.

- **Coleta local:** numa instalação nova começa pausada. Numa atualização, a primeira ativação do SPIG Ops copia uma vez o histórico e a escolha de pausa de `agy-metrics.json`; arquivo antigo ilegível significa pausa. Pausar interrompe o registro de novas conclusões, inclusive OFF; retomar não importa o passado. Limpar pede confirmação, apaga todos os períodos e transportes do painel e mantém a pausa. O painel consulta ao abrir ou atualizar, sem polling. As rotas `spig-operations.status`, `metrics` e `fast` aceitam apenas o navegador autenticado do proprietário. Não alteram credenciais, sessões, preferências de modelo ou o journal de diagnóstico.
- **Escopo:** um prompt concluído pelo transporte, não uma mensagem humana, tarefa ou sessão. Correções bem-sucedidas contam separadamente. Falhas, cancelamentos e operações auxiliares como título ou compactação ficam de fora. A duração média mede do envio ao resultado da chamada, não inicialização do ACP, espera do usuário ou execução das ferramentas. O contador de delegação soma prompts de subagentes. Tokens ausentes não viram amostras de zero; a média de entrada usa apenas chamadas com entrada e saída informadas. Cache não informado fica como desconhecido (—), com cobertura própria, nunca zero.
- **Bytes:** texto UTF-8 do prompt enviado, não pacotes de rede. Bytes removidos são a diferença bruta dos resultados antes de montar o prompt (antes de cabeçalho, paginação ou arquivo). Otimizações contam resultados encurtados, não ferramentas executadas. Releituras substituídas são um subconjunto: respostas idênticas referenciadas pelo recibo ACP. O mesmo resultado é encurtado de novo a cada reenvio de histórico: `savedBytes` soma por envio e `newSavedBytes` conta cada resultado só na primeira vez em que é enviado (amostras antigas não têm essa medida e aparecem como —). Nenhum desses campos representa tokens faturados ou economia líquida garantida.
- **Dados:** `plugins/spig-dsh-toolkit/operations-efficiency-metrics.json` no diretório DSH, comum a todos os perfis: geração, `paused`, `clearedAt`, a série copiada (`legacyDays`) e a nova (`days`), com 30 dias UTC. Somente datas, provedor, flags, transporte e contagens. Gravação sob trava entre processos (`.lock`), com troca atômica e modo 0600 onde suportado. Pausar, retomar ou limpar abre uma nova geração, e amostras atrasadas de outra janela são descartadas. Arquivo danificado inicia pausado e só é substituído por Limpar; arquivo de versão mais nova nunca é alterado. A trava não impede uma versão antiga do Toolkit, que grava apenas no arquivo antigo.
- **Cópia antiga:** `plugins/subscriptions/agy-metrics.json` fica congelada. O painel oferece apagá-la; enquanto existir, voltar para uma versão anterior a esta mostra esses dados de novo.

### Cache perdido em Codex, Claude e Muse

Para esses três provedores, o painel soma os tokens da conversa que já tinham sido enviados e precisaram ser processados de novo, com o número de vezes e uma única causa: `pause` (mais de 5 minutos entre o início de duas chamadas, seja pausa ou ferramenta demorada), `model`, `effort` ou `other`, nessa ordem de prioridade.

- **Critério:** a chamada anterior da mesma sessão tinha pelo menos 20 mil tokens, o prompt não encolheu (encolher indica compactação) e menos da metade do prompt anterior veio do cache. Sem contagem de cache informada pelo provedor, não há comparação.
- **Limites:** a comparação vive só em memória (até 256 sessões), então a primeira chamada depois de reiniciar o DSH não é avaliada. Os tokens já fazem parte da entrada nova ou da escrita em cache; não some duas vezes. Não é medida de cota.
- **Privacidade:** o arquivo recebe apenas oito contadores por dia; sessão, modelo e esforço nunca são gravados. Subscriptions os envia ao SPIG Ops apenas como códigos com sal aleatório por processo, que servem para comparar e não para identificar.
- **Por que isto e não condensar logs ou releituras:** em 30 dias de uso real (213 sessões), condensar logs e omitir releituras cortaria no máximo 0,03% dos resultados de ferramentas nesses provedores. As perdas de cache somaram mais de 60 milhões de tokens só no Claude.

### Conferência do histórico local com Hydrogen Low

`node scripts/benchmark-antigravity-fast.mjs --scenarios continuity --live --max-requests 16 --timeout-ms 120000` (sem `--live`, só simulação). Um par OFF/ON: três pedidos de leitura em lotes com nove arquivos sintéticos totalizando 191.502 bytes por modo e um quarto pedido de lembrança cruzada sem reler arquivos. Cada modo completou sete prompts com apenas um envio do cabeçalho, sem correções, releituras nem arquivos de paginação. Ambos acertaram os quatro pedidos. A soma dos contadores relidos do disco coincidiu com a medição independente de prompts, bytes e tokens nos dois modos. O transporte ACP e o modelo foram reais; ferramentas e sinal de delegação foram simulados. O teste não valida a seleção nativa de Hydrogen por um subagente do DSH, nem uma sessão de produção.

| Métrica | OFF | ON |
|---|---:|---:|
| Tokens novos | 95.884 | 34.214 |
| Tokens lidos do cache | 305.224 | 120.747 |
| Tokens de saída | 1.085 | 1.097 |
| Prompts (bytes) | 194.317 | 33.598 |
| Resultados encurtados | 0 | 9 |
| Bytes removidos dos resultados | 0 | 161.595 |
| Tempo total do cenário (ms) | 21.947 | 16.959 |

A diferença líquida de texto foi 160.719 bytes, menor que o corte bruto por causa do cabeçalho. O peso experimental de quota caiu de 131.831 para 51.774 equivalentes. Amostra única, não extrapolar. Há também um ensaio offline mais prolongado de 17 prompts e 32 leituras com conferência dos agregados após reabrir o arquivo.

## V3.3: grupos mistos e tarefas de programação

Agora duas ou mais leituras comuns sem faixa podem ser selecionadas mesmo junto com uma `grep` comum, uma leitura com faixa ou uma verificação `pwsh` reconhecida. Grupo de até seis chamadas normais da ponte rápida, com IDs únicos. Somente leituras sem faixa contam na divisão do orçamento. Comando desconhecido ou composto, ferramenta de escrita, outro tipo de chamada ou ID inválido desabilita a seleção automática dessas leituras. Cada ferramenta mantém suas regras próprias. Isso muda só a cópia para o modelo, sem executar, reordenar ou dispensar chamadas.

Se o pedido pergunta pelo retorno da função exportada sem informar o nome, uma heurística em português e inglês pode priorizar o corpo de uma única função JS simples que retorna um literal. Não executa código nem resolve símbolos. Em casos ambíguos como múltiplas funções exportadas, comentários de bloco, literais com crase ou retornos calculados, não inferir recorte. Omissões ficam sinalizadas, e a leitura individual continua disponível.

### Amostra Hydrogen Low

Mesmo pedido `integrated` da V3.2 em dois pares alternados. Adicionalmente, um par por cenário em `node scripts/benchmark-antigravity-fast.mjs --live --scenarios diagnose,rename --max-requests 12`: diagnóstico de um erro de limite e plano de renomeação em três módulos JS sintéticos. A resposta precisa identificar o arquivo, a linha e o operador ou listar precisamente as linhas afetadas, excluindo comentários, strings e variável local de mesmo nome. O avaliador confere o plano; não aplica alterações nem executa código produzido pelo modelo.

| Cenário | Pares | Prompts ACP (bytes OFF → ON) | Quota estimada OFF → ON | Tempo total em ms OFF → ON |
|---|---:|---:|---:|---:|
| Integrado | 2 | 169.938 → 35.998 | 100.348 → 49.616 | 15.983 → 15.774 |
| Diagnóstico | 1 | 41.239 → 15.628 | 34.140 → 24.361 | 7.815 → 7.329 |
| Plano de renomeação | 1 | 41.298 → 15.687 | 35.295 → 25.778 | 9.174 → 9.493 |

Oito acertos, dois turnos por execução. Estimativa combinada: −41,25% em quota (entrada nova + 0,1 × cache + 5 × saída), −73,34% em bytes dos prompts, −1,14% no tempo. O cenário integrado tem peso duplo. Os ganhos nesse caso combinam a seleção em grupo misto e a heurística de função; não isolam o efeito de cada uma. São tarefas controladas com ferramentas simuladas e modelo real; sem evidência de aceleração consistente nem cobrança oficial.

## V3.2: delegação e contexto progressivo

- O host identifica um subagente pelo `session.header.origin` do agente associado à sessão, não por texto no prompt. Na ponte rápida, apenas delegações confirmadas recebem orientação estável para reaproveitar evidências, agrupar verificações independentes e retornar achados concisos com arquivo/linha e pendências. Sem cortar respostas, substituir o formato pedido, mudar esforço, escolher modelos ou depender de outro componente.
- Contexto progressivo restrito ao último grupo de `grep` bem-sucedidas da ponte rápida. Se uma busca literal de identificador tem ocorrência e caminho explícito, apenas a próxima leitura paralela comum do mesmo caminho pode aproveitar aquele identificador como foco adicional. Um novo pedido, resumo, interrupção, erro, outra ação ou caminho diferente impede reutilização. A seleção exige uma ocorrência no resultado novo. Não varre diretórios, não injeta arquivos no cabeçalho, não mantém mapa global de símbolos nem tenta reconstituir material removido pela compactação.
- Teste longo offline: cliente ACP simulado, 16 passos com duas leituras por passo, mais de 600.000 bytes de resultados acumulados, 17 prompts, uma sessão e um cabeçalho. Cada continuação recebeu menos de 10.000 bytes e preservou o retorno da função verificada. Isso testa continuidade incremental, não a retenção de 150 mil tokens no servidor.
- Benchmark: `node scripts/benchmark-antigravity-fast.mjs --scenarios integrated,integrated --live --max-requests 16`. O sinal de delegação e as ferramentas são simulados; o modelo e o transporte ACP são reais. Pergunta pelos três retornos das funções e pelo identificador de aviso de um relatório sintético. O par offline executa uma sequência fixa de verificação, busca, leitura e resposta; no live a decisão é do modelo.

Dois pares em ordem alternada (OFF/ON, ON/OFF), quatro acertos. Totais OFF → ON: entrada nova 92.351 → 78.994 tokens, prompts 169.938 → 132.476 bytes, quota estimada 100.252 → 86.967 equivalentes, duração 16.631 → 15.583 ms. O Hydrogen fez três leituras e um pedido de relatório no mesmo passo, sem `grep`, nos quatro casos. Não houve redução de turnos (dois por tarefa). Os bytes evitados vieram do log, não do contexto progressivo. Não extrapolar para desempenho da delegação nativa ou sessões longas reais.

## V3.1: logs e leituras repetidas

**Logs.** Na ponte rápida (ACP e CLI), reconhecer comandos simples de `pwsh` já executados pelo DSH. Não há outro executor. Em textos de sucesso acima de 8 KiB e até 1 milhão de unidades UTF-16, reduzir sequências de oito ou mais linhas de progresso reconhecidas, guardando as pontas e informando quantas foram omitidas. Formatos específicos: Gradle/Kotlin (`UP-TO-DATE`, `FROM-CACHE`, `NO-SOURCE`), npm/Node (testes aprovados), TypeScript (`tsc` incremental), pytest e dotnet (testes aprovados), CMake/Ninja (compilação de objetos). Não é um parser geral. Logs de comandos compostos, resultados marcados como erro, mensagens mistas ou formatos desconhecidos não recebem esse tratamento. Linhas não classificadas, inclusive diagnósticos e códigos de saída, ficam intactas. Para consultar todos os nomes, peça o log completo. O histórico do DSH permanece original.

**Repetição.** Exclusiva de ACP incremental, para duas chamadas consecutivas de `read` individual sem faixa no mesmo pedido. Só aplica a resultados simples entre 2 e 64 KiB. A leitura é sempre executada; com mesmo caminho e mesmo conteúdo confirmado por SHA-256, a segunda entrega pode referenciar o ID da primeira. O recibo fica apenas na memória do cliente ativo, vale para a continuação imediata, não sobrevive a troca do cliente e não forma cadeias. Sem recibo após correção, arquivamento ou falha. CLI, retomada de processo e leituras com `offset`/`limit` não fazem essa substituição. A referência representa igualdade do resultado recebido, não do arquivo inteiro em disco. O provedor não permite atestar o que o modelo ainda lembra internamente.

**Medição.** `node scripts/benchmark-antigravity-fast.mjs --scenarios buildlog,repeat` é offline por padrão. Com `--live --max-requests 13` usa Hydrogen Low real. A ferramenta de log é uma simulação fixa de `gradle test`: nunca executa o comando. O segundo cenário pede deliberadamente duas leituras consecutivas. Em um par por cenário, as quatro respostas foram corretas, com 5 chamadas por modo. Na busca por um aviso entre 420 linhas, prompts ACP de 21.511 → 1.838 bytes; na releitura, 44.450 → 23.856 bytes, com duas leituras nos dois modos. Quota estimada combinada de 60.867 → 50.096 equivalentes (−17,70%). Cenários específicos; não somar aos percentuais de outras versões.

## Contrato dos atalhos

O modelo recebe estes nomes na ponte, não no catálogo global do DSH. Se o nome já existir como ferramenta, a ferramenta real prevalece. Limite de seis itens de atalhos por resposta, somados todos os blocos. O teto não altera as chamadas normais.

| Atalho | Exemplo de `arguments` | Execução efetiva |
|---|---|---|
| `batch_search` | `{"queries":[{"pattern":"validate","path":"src"},{"pattern":"validate","path":"test"}]}` | Uma `grep` por consulta, com `include` opcional se disponível. |
| `quick_outline` | `{"paths":["a.ts","b.py"]}` | Uma `grep` por caminho, com expressão fixa de declarações. Pode omitir ou incluir linhas por engano. |
| `read_slices` | `{"slices":[{"file_path":"a.ts","offset":20,"limit":40}]}` | Uma `read` por faixa, base 1, até 200 linhas por item. |
| `search_context` | `{"pattern":"resolveToken","paths":["a.ts","b.ts"],"context":4}` | Uma `read` autorizada das primeiras 200 linhas por arquivo nomeado. Identificador ASCII exato, sem regex, 1–12 linhas vizinhas (padrão 4). |

### V3.0: investigação e orçamento por grupo

`search_context` não varre o workspace. Usa a janela retornada pela própria ferramenta, sem acessar o disco diretamente. Em resultados acima de 8.192 bytes mantém primeira e última linhas e janelas de todas as ocorrências identificadas. Não havendo acerto, se ultrapassar limites de análise ou se o recorte não economizar bytes, conserva o resultado da janela. Para código além da linha 200, use `grep` e depois uma faixa. A chave abreviada do símbolo no ID serve para reencontrá-lo no histórico sem passar parâmetros extras à ferramenta. Não é proteção de segredo nem autorização de acesso.

Em grupos de 2–6 operações, a seleção por linhas com ocorrências tem alvo de até 16 KiB divididos pelo número de chamadas, limitado a 3.072 + 512 bytes por ocorrência (base de 3.072 bytes, acréscimo de 512 por acerto). A divisão é independente da ordem dos resultados. Leituras priorizam duas linhas anteriores e cinco posteriores aos acertos. É um alvo, não teto rígido: não se aplica a resultados curtos, janelas explícitas de `search_context`, leituras preservadas ou quando não cabem as evidências. O restante das regras da V2 continua valendo.

Teste opcional: `node scripts/benchmark-antigravity-fast.mjs --scenarios investigation` usa três funções com retornos em linhas distintas. Offline, o par simulado usa `grep` e `read` contra `search_context` para verificar o protocolo; a diferença de turnos é programada e não demonstra ganho real. Com `--live`, o modelo escolhe livremente; a busca simulada aceita apenas padrões literais. Não confundir `batch` (máximo de chamadas por resposta) com `shortcutContextReads` (leituras do atalho).

#### Medição V3.0 com Hydrogen Low

Um par por cenário (`--live --scenarios short,large,middle,investigation --max-requests 22`), sem pedir ao modelo que escolha atalhos. Mesmo modelo e dados por par. Todas as 8 respostas corretas. Métrica de quota estimada descrita abaixo; tráfego medido no texto dos prompts, não na rede.

| Cenário | Bytes OFF → ON | Quota estimada OFF → ON | Tempo em ms OFF → ON | Turnos OFF → ON |
|---|---:|---:|---:|---:|
| Curto | 5.967 → 6.610 | 20.033 → 20.122 | 8.442 → 8.142 | 2 → 2 |
| Grande, linha 4 | 65.441 → 12.223 | 42.432 → 22.115 | 7.465 → 7.401 | 2 → 2 |
| Grande, linha 87 | 65.429 → 12.207 | 42.680 → 22.088 | 10.417 → 7.299 | 2 → 2 |
| Investigação | 11.136 → 7.910 | 27.903 → 26.586 | 11.780 → 10.119 | 3 → 3 |

A economia de 31,67% na quota estimada do conjunto veio sobretudo de leituras comuns em paralelo. Em investigação o modelo escolheu três `grep` e três `read` nos dois modos, sem adotar `search_context`; não se observou redução de turnos. A redução de 13,50% no tempo total é descritiva, com uma só repetição e incluindo inicialização. A simulação offline não é uma previsão de adoção pelo modelo.

### V2: seleção de trechos

O alvo por resultado simples é **8.192 bytes UTF-8**. Não é um limite global: resultados intactos podem ultrapassá-lo. O modelo decide se usa atalhos. Mesmo se não usar, um grupo de 2 a 6 `read` comuns da ponte rápida, sem outras ferramentas, é elegível por arquivo quando a chamada só contém `file_path` e a saída contém identificador do pedido (ex.: `widgetToken` ou `RELEASE_CODE`). Uma chamada comum isolada, faixas comuns com `offset` ou `limit`, `grep` comum, erros e conteúdo misto não recebem esse corte. Para `read_slices`, ficam intactas faixas com início após a primeira linha ou limite de até 60 linhas. Alguns pedidos explícitos de leitura integral são detectados por palavras-chave; para garantir leitura sem este recorte, use um `read` isolado ou com faixa.

A seleção reserva linhas iniciais e finais, prioriza identificadores literais do pedido e padrões simples de pesquisa, depois declarações reconhecidas e linhas próximas das bordas. Marca cada lacuna. Se os acertos identificados excederem o espaço, pode manter o texto inteiro. Não é busca semântica nem interpretação de regex: há limites de análise (4.096 linhas, 512 mil unidades UTF-16) e os atalhos podem voltar ao recorte de início/fim. Não conclua que algo inexiste só porque não aparece no trecho. Para detalhes exatos, peça uma faixa. Não há mudança em cartões, aprovações, execução ou histórico original.

`fastSavedBytes` no evento de orçamento mede a diferença bruta da projeção dos resultados **antes** de arquivar ou paginar, sem descontar o cabeçalho ou estimar tokens. Zero indica modo ativo sem corte; ausência não é zero. Não somar como economia de quota: há reenvio de histórico no CLI e amostragem dos eventos ACP normais. A escolha da configuração é reavaliada no pedido seguinte; a correção e o fallback aproveitam a escolha anterior. O salvamento não recarrega os demais adapters.

## Benchmark V2 de leitura

`node scripts/benchmark-antigravity-fast.mjs` simula o ACP sem rede (tokens simulados iguais a zero). `node scripts/benchmark-antigravity-fast.mjs --live --max-requests 16` usa quota real do Hydrogen Low. Configure TEMP e TMP para uma pasta descartável existente. `--scenarios short,large,middle` controla a lista (aceita repetições); `--timeout-ms 90000` por caso. O limite de solicitações ao ACP é global, incluindo correções; não conta chamadas internas feitas pelo Google. Sem fallback. O script usa diretórios temporários independentes, ferramentas nativas negadas e leitura simulada restrita a três arquivos em memória. Não exercita a interface, o armazenamento do perfil ou o custo de I/O real.

Amostra com Hydrogen Low via ACP, um par por cenário, ordem alternada. Pedidos naturais, três leituras e duas chamadas por sessão, seis acertos, sem atalhos explícitos, releituras ou correções. Bytes medidos no texto dos prompts ACP, não no tráfego de rede. Quota aproximada = entrada nova + 0,1 × cache + 5 × saída (não é fórmula oficial).

| Cenário | Bytes OFF → ON | Quota estimada OFF → ON | Tempo em ms OFF → ON |
|---|---:|---:|---:|
| Curto | 5.967 → 6.404 | 19.711 → 19.884 | 7.071 → 7.882 |
| Grande, linha 4 | 65.441 → 25.976 | 42.544 → 27.243 | 7.279 → 7.170 |
| Grande, linha 87 | 65.429 → 26.114 | 42.368 → 27.771 | 7.438 → 8.344 |

Neste conjunto a economia veio da projeção automática de `read` paralelas, não de menor número de turnos ou adoção dos atalhos. A latência total aumentou 7,4%; não inferir aceleração com esta amostra. Não cobre contextos longos, subagentes nativos nem uso multimodal.

## Medição sintética histórica (V1) e aceite

Dois pedidos ao modelo (exploração e continuação), com duas `grep` independentes na primeira resposta, sem rede, sem mensagens adicionais. Mesmo texto em cada resultado; modo normal com duas chamadas diretas, modo rápido com `batch_search`. Total de bytes nos dois prompts, incluindo o cabeçalho da ponte (catálogo de `read` e `grep`), IDs e formatação. O ACP recebe só o delta na segunda solicitação. A medida não inclui respostas do modelo e não mede latência, tokens, acertos nem quota.

| Bytes por resultado | ACP desligado → ligado | CLI desligado → ligado |
|---:|---:|---:|
| 500 | 2.622 → 3.373 | 3.904 → 5.406 |
| 12.000 | 25.622 → 18.757 | 26.904 → 20.790 |
| 24.000 | 49.622 → 18.757 | 50.904 → 20.790 |

O prefixo aumentou 737 bytes nessa configuração: consultas pequenas podem ficar mais caras. A redução nas demais linhas vem de omitir o meio de resultados extensos, não de executar menos buscas. Se o trecho necessário estiver no meio, uma consulta extra pode anular o ganho.

Aceite offline: `npm test -- test/antigravity-fast-mode.test.mjs test/antigravity-acp-bridge.test.mjs test/antigravity-acp-dsh.test.mjs test/antigravity-acp-transport.test.mjs test/antigravity-tool-bridge-route.test.mjs test/subscriptions-agy-fast-host.test.mjs test/subscriptions-agy-fast-ui.test.mjs test/ops-fast-mode.test.mjs test/ops-efficiency-client.test.mjs`. A integração usa o executor DSH instalado e um par ACP simulado.

Após reiniciar o DSH e confirmar a paridade (`node scripts/diagnose-antigravity.mjs --check-live`), valide na tela: ligar o SPIG Ops, conferir que o Fast Mode herdou a escolha anterior, trocar o valor, fechar e reabrir a configuração. Com a ponte desligada em Subscriptions → Antigravity, ele não tem efeito e o valor salvo continua. Para uma comparação real, usar o mesmo workspace, modelo e esforço e tarefas equivalentes em sessões novas. Registrar tempo, consultas, volume, erros e qualidade. Não há garantia de economia de quota.
