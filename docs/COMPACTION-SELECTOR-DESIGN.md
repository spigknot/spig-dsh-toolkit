# Separação da escolha do resumidor

## Problema e fronteiras

A preferência do resumidor e o registro de recuperação do `agy` compartilhavam o ciclo de vida do General Configs. O primeiro é uma escolha do usuário aplicável a qualquer conversa; o segundo é um tratamento específico para overflow. Alterar a escolha não deve remontar o adapter nem trocar o modelo da conversa.

| Responsabilidade | Dono previsto |
|---|---|
| Configuração, importação única dos formatos anteriores, validação e duas rotas | Componente `compaction-selector` |
| Montar/desmontar a política e apresentar a escolha ao usuário | Toolkit (toggle host/client) |
| Executar o resumidor e aceitar ou rejeitar o checkpoint | Runtime de compactação do DSH; o plugin só intermedeia o pedido de resumo |
| Recuperação de overflow CLI | Registro do adapter (Subscriptions), dimensionado pelo seletor via `spigCompactionBudget`; consulta a preferência efetiva sem gravá-la |
| Admissão final do texto UTF-8 e preservação do pedido ativo | Transportes de Subscriptions, sem mudança de teto |

## Acesso à preferência

Em **Configurações → Compactação**, os seletores principal e reserva ficam visíveis diretamente. A camada de apresentação é compartilhada com Seleção de subagentes (componente Model Picker ou composer nativo); o RPC, o arquivo de persistência, o escopo e a cadeia de recuperação do resumidor continuam independentes.

## Decisões de projeto e critérios de prova

- Principal e fallback são preferências de **compactação**, não modelos de chat ou de subagente. Só há ativação de rota externa quando existe principal. A última alternativa é a chamada nativa original.
- Uma tentativa externa deve terminar antes de entregar seu texto; caso contrário, um erro depois de emitir metade da resposta contaminaria o resumo da alternativa seguinte. Falha local do provider não equivale ao cancelamento do turno pelo usuário. Cancelamento do próprio turno interrompe toda a cadeia.
- O resumo ainda precisa reduzir o trecho original. Evitar teto de troca em compactação manual e por pressão: nesses casos o limite agressivo destrói detalhes úteis. Não anunciar sucesso apenas porque um RPC terminou.
- Uma janela em tokens do resumidor não revoga o teto do transporte em bytes. Antes de habilitar uma rota externa no `agy`, verificar também o retorno possível à sessão nativa: caso o externo falhe, o último recurso deve receber um pedido admissível. A checagem final no transporte permanece soberana.
- As preferências passam para `plugins/spig-dsh-toolkit/compaction-selector.json`. A migração tenta primeiro o arquivo do Toolkit e depois o legado de Subscriptions. Uma seleção limpa fica registrada como `null`: no próximo mount, não ressuscita o principal antigo. O leitor da recuperação não grava e não remigra.
- Aviso local, não bloqueante, ligado à sessão; não registrar prompt, caminho, ID de sessão ou texto de exceção no journal. Falha de telemetria não deve provocar nova chamada ao modelo.
- Esforço não declarado pelo provedor não pula o candidato: tenta-se o mesmo resumidor com o esforço padrão e só depois o fallback. O aviso cita o esforço efetivamente usado.
- A linha do aviso cita a rota que resumiu, seu esforço e um marcador `(->fallback)` por tentativa anterior que não entregou (ex.: `Compactação feita pelo commandcode/ling-3.1-flash (low)(->fallback->fallback)`). Com zero falhas, a sessão mantém o rótulo `(modelo da sessão)` — exceto quando a sessão já roda o modelo selecionado (pulo por igualdade), caso em que a linha cita a rota sem rótulo.
- Testes de integração offline devem diferenciar: resumo gerado, checkpoint aceito, requisição subsequente admitida; um não prova os outros. Validação local não é certificação de serviço remoto.
- Com `Include Antigravity conversations` ligado e principal configurado, a recuperação da conversa Antigravity passa a ser automática depois das rotas configuradas: Hydrogen (esforço médio quando disponível), depois modelo da conversa com o esforço do turno. A política não seleciona o modelo do chat nem pede uma segunda configuração. Antes de chamar a rota de recuperação, dimensionar o trecho inteiro; usar uma chamada quando couber, nunca aceitar cobertura parcial e não repetir blocos aprovados no segundo modelo. Se não houver plano seguro, reportar falha em vez de truncar o histórico. O orçamento é por operação de recuperação, não por provedor. Cancelamento encerra a cadeia.
- Fora dessa política de recuperação automática, o resumo em blocos é estritamente opt-in (`chunking: true` na seleção): cada bloco é uma chamada faturada, limitada por `MAX_CHUNKS`, e o candidato é pulado (sem gasto parcial) quando os blocos não cabem nos tetos. Blocos carregam só texto sanitizado — nenhuma fronteira parte estrutura tool-call/result — e o guarda de encolhimento total é preservado. Padrão desligado: comportamento de tentativa única bit a bit.
