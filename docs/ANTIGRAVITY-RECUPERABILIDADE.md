# Recuperabilidade de conversas Antigravity

O ACP entrega uma vista ativa e arquiva contexto. O resumidor recebe do DSH uma região da superfície inteira: nem a janela nominal do chat nem a aceitação pelo ACP provam que essa região cabe no CLI auxiliar. A autorização `useAntigravity` permite encaminhar histórico a outros resumidores; não promete resumo, disponibilidade de cota ou troca de modelo.

## Desenho

1. Proteger o pedido e a cauda **antes** da seleção de pressão. Em sessões com autorização, considerar o custo do histórico recuperável, além da pressão de tokens. Outra seleção automática da mesma região não deve gastar repetidamente sem progresso. Manter o mecanismo normal do DSH para sessões fora do escopo e para a admissão da troca.
2. No limite `llm/stream` de compactação, não chamar `compactRegion` recursivamente. Uma transação do DSH já é dona da região, inclusive em `/compact` e no gate de troca. Planejar sub-regiões contíguas no buffer da operação; preservar cabeçalho, instrução de compactação, ordem e pares. Preferir um resumo simples. Para janelas declaradas, dividir equilibrando tokens medidos pelo DSH e reservar espaço para conclusão e moldura. Não usar bytes/4 como prova de capacidade. Para o CLI validar a renderização UTF-8 de cada envelope antes de qualquer envio desse plano.
3. Isolar as transcrições históricas: não executar chamadas, não inventar proveniência, não truncar conteúdo ou repassar raciocínio privado. Reaproveitar exclusivamente resultados de páginas idênticas e previamente validadas. Atribuir as contribuições por rota, não ao último modelo apenas.
4. Limitar a operação somando chamadas falhas e bem-sucedidas. Não reenviar automaticamente em caso de cancelamento ou prazo global esgotado. No erro, não emitir o prefixo. Exigir `stop`, texto substantivo, redução mensurável e confirmação do DSH. Só `compaction/summary` ou o fim confirmado alimentam os avisos de sucesso. Diagnósticos efêmeros usam apenas motivos fechados, contagens e estimativas, nunca o conteúdo ou caminhos.
5. Tratar a cópia local da resposta como recuperação do texto, não como prova de gravação dos arquivos citados. Não seguir nem abrir caminhos sugeridos pelo modelo.

## Limites e operação

- **Prevenção:** a política de Thinking considera o histórico anterior à cauda protegida quando tanto o último pedido registrado quanto a próxima rota são Antigravity e o seletor está autorizado. Aos 1.407.232 bytes de texto e argumentos, pode pedir compactação mesmo abaixo do limiar em tokens. A cifra é um alerta, não uma garantia de encaixe. Não compacta só um checkpoint ou prefixo de até 128 tokens nessa modalidade. Suprime novas tentativas automáticas idênticas após falha ou falta de progresso. Uma intervenção manual continua possível.
- **Planejamento:** a ordem é principal, reserva configurada, Hydrogen médio (quando declarado) e modelo da conversa. Uma região externa usa no máximo 60% da janela declarada, incluindo instruções e reserva de saída. Sem janela declarada, a compatibilidade externa se restringe a uma tentativa pequena (até 8.192 bytes serializados), nunca a várias regiões. Ferramentas nativas só permanecem em pares com proveniência válida. Para o CLI auxiliar, a transcrição é texto e cada pedido renderizado deve caber em 180.000 bytes menos 4.096 de margem. O limite ACP de 150.000 bytes é outro contrato.
- **Execução:** até 16 despachos do roteador em 300 s por operação de recuperação, somando acertos e erros de todas as rotas. Não é um teto cumulativo de toda a conversa, nem de tentativas internas do provedor. O DSH controla a transação. Se uma região falhar, a reserva externa recomeça o plano inteiro; somente páginas do mesmo plano congelado do CLI podem ser aproveitadas. Nenhum prefixo vira checkpoint por conta própria.
- **Diagnóstico:** a aba de compactação distingue pressão, falta de corte seguro, prazo, falta de progresso e planos rejeitados. Mostra apenas códigos e contagens. A linha de sucesso no chat exige confirmação do DSH. Em caso de falhas repetidas, guarde uma síntese de retomada e continue em outra sessão; não edite o log original.

## Texto da resposta não é um arquivo entregue

No diretório de contexto ACP da sessão, `agy-answer-t<N>.md` guarda o texto público de um passo sem ferramentas, ou apenas o segmento efetivamente emitido após a última chamada. Não inclui o preâmbulo de chamadas nem reintroduz texto que a ponte descartou. Em colisões, usa outro nome, sem sobrescrever a cópia anterior. Neutraliza delimitadores históricos da ponte na cópia. A gravação é de melhor esforço, sem bloquear a resposta em caso de erro.

Um aviso sem conteúdo pode indicar que o texto declarou uma gravação sem chamada compatível **no mesmo passo**. É uma heurística: pode haver uma gravação anterior, e uma chamada de escrita ou shell observada também não comprova êxito. A cópia não recria arquivos nem recupera retroativamente respostas de sessões antigas.

## Validação offline

O [teste de integração](../test/agy-regional-dsh.test.mjs) usa DSH instalado, sessão e medidor reais, sem serviços pagos. Com histórico sintético acima de 3 MB, verifica a troca Neon → Astra, o pedido seguinte com um fato conhecido, `/compact`, pressão preventiva, cancelamento, falha intermediária, recusa sem autorização e o limite de chamadas. Na distribuição sintética de pares de ferramentas, a janela de 128 mil não permite concluir dentro do limite: zero despachos antes da recusa. Uma reserva de 200 mil permite concluir. O tamanho em bytes sozinho não determina o número de regiões.

Em PowerShell, com `DSH_STRICT_INTEGRATION=1`, execute `npm test -- test/agy-regional-dsh.test.mjs test/compaction-recovery-plan-dsh.test.mjs`. Para repetir o ensaio privado, defina `AGY_REPLAY_LOG` somente no processo do teste de integração e aponte para uma sessão compatível de incidente. Não inclua dados do histórico no repositório. O teste cria uma sessão em memória, sem persistir a superfície alterada.

No DSH 0.2.2-rc.5, os sete cenários sintéticos e os três replays privados com janelas simuladas de 128.000, 200.000 e 1.048.576 tokens passaram. O hash do log original permaneceu idêntico. Os replays verificam admissão da troca, redução e preservação da cauda; não avaliam fidelidade linguística, cota ou disponibilidade real dos provedores e não alteram o chat original.
