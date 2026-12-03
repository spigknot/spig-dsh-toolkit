# Rota de subagentes no Spig Toolkit

## Comportamento

Com **Seleção de subagentes** ligado em **Plugins → Installed → Spig Toolkit**, no painel próprio em **Configurações**, a sessão aberta tem uma escolha própria para as próximas delegações. O seletor reutiliza o mesmo `Slider` e diretório vivo do chat, inclusive Subscriptions e os IDs de reasoning de cada adapter. **Herdar do chat** é o estado inicial e removível; escolher, alterar ou resetar não muda o modelo do chat nem de filhos já criados. Não há fallback silencioso para outra rota. Não se migram preferências antigas implícitas para todos os chats.

## Host e composição

- O DSH 0.2.2-rc.5 aceita `agentOptions` em `subagents.startActivation()` para `spawn` e `fork`; `agentOptions` da ferramenta oficial é estático. A política oficial é uma lista de permissões amostrada na criação da sessão, não um padrão editável para a sessão aberta.
- Preservar o registro nativo de ferramentas, guardas, escopos, payloads, backend e limites. Adaptar a chamada das ferramentas oficiais com uma face de `subagents` **isolada apenas na composição que a consome**. Ela consulta o padrão humano e valida a rota/effort pelo `llm` antes de chamar a ativação nativa. Não modificar métodos ou objetos globais, nem reescrever argumentos de ferramentas. Não mudar delegações externas por acidente.
- `fork` inclui headers e seleções antigas na seed; elas podem prevalecer sobre `agentOptions`. Para uma escolha explícita, reservar/correlacionar o ID do filho, passar a rota nas opções da ativação e fixar a mesma seleção no `agent/created` serial, exclusivamente para o startup desse filho. Não atuar em retomadas, filhos sem uma reserva deste componente ou agentes principais.
- Configuração Host separada, persistente por sessão raiz; leitura/gravação por RPC autenticada de owner, sem ferramenta model-facing que possa conceder outra rota. Checar modelo anunciado ao salvar e novamente ao delegar; usar o adapter para validar o effort. Uma falha de preflight não cria um filho.
- Preservar a política e o painel oficiais no perfil. Com o componente desligado, o encaminhamento volta ao DSH sem desmontar os presets nem substituir os limites de profundidade e paralelismo. Remover a aba `Model capabilities and effort` e o hook legado de roteamento, mantendo seletor/slider do chat, níveis e demais funções Host do Thinking Provider.

## Validação

Cobrir rota/effort efetivo em `spawn` e `fork` com histórico, isolamento entre sessões e delegações concorrentes, fallback explícito para herança, rota removida, guardas e limpeza na falha/cancelamento. No cliente, testar o reaproveitamento do catálogo e a separação da seleção do chat, além da ordem de gravações do slider. Verificar a composição do perfil e testar no DSH instalado sem alterar o executável ou o ASAR.
