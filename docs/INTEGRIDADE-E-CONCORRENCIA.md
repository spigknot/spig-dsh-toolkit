# Integridade e concorrência — correções da auditoria b75c583

## Decisões

1. **Dados locais.** Só `ENOENT` autoriza iniciar um arquivo vazio. Estado ilegível, corrompido ou de versão futura não pode virar a base de uma gravação. A recuperação exige uma leitura válida (nova instância). A exclusão física exige autorização antes do efeito irreversível, exclusão mútua com restauração e verificação do Cofre inclusive em descendentes e órfãos. Uma exclusão interrompida não deve parecer uma restauração bem-sucedida.
2. **Contas e streams.** Vincular a renovação à sessão que a iniciou e verificar a versão na própria operação de escrita/remoção. Não transformar falhas em finalização normal, nem perder chamadas entregues aos poucos ou somente na conclusão. Manter equivalência entre o host e os módulos independentes.
3. **Host e navegador.** Consultar o inventário assíncrono uma vez por operação de montagem, sem I/O em `status()`, e conferir o registro vivo antes de ativar cada componente. Ordenar os estados por instância do gerenciador e revisão; só recorrer à ordem local das chamadas quando não houver revisão. Uma resposta antiga não reabre uma instância abandonada.
4. **Modelos.** A seleção do passo atual precede o último cabeçalho. Preferir a configuração do Toolkit sem eliminar a compatibilidade legada. Descartar validações e preferências obsoletas. Planejar histórico de ferramentas somente como dados, sem executar chamadas nem truncar anexos silenciosamente.
5. **Listagens.** Preservar o escopo confirmado e os parâmetros ao paginar; invalidar cursores depois de mutações. Busca interrompida não equivale a busca completa.

## Critérios de aceitação

Usar barreiras controladas e dados sintéticos nos testes de concorrência. Incluir Cordis real na montagem e verificar o cliente sem depender da ordem de resposta HTTP. Validar o bundle reconstruído, o inventário e a suíte estrita. Não mudar o perfil, credenciais, conversas reais ou reiniciar o host durante a implementação.
