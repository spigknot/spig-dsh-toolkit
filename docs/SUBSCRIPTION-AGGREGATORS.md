# Subscriptions: Direct e Providers

As categorias são navegação, não locais de armazenamento. **Direct** mantém as seis integrações anteriores e suas identidades. **Providers** reúne serviços que vendem acesso a modelos de várias empresas. Nenhuma categoria transfere contas entre serviços. O vínculo opcional do OpenGateway usa a chave de Models sem copiá-la.

## Acesso e faturamento

| Serviço | Como conectar | O que observar |
|---|---|---|
| CommandCode | Autorizar no navegador ou informar uma chave própria do serviço. | O acesso a modelos e as janelas de uso dependem da conta. Uma autorização no navegador entrega uma credencial para o Toolkit, não uma sessão do navegador para copiar. |
| OpenGateway | Em **Providers → OpenGateway**, escolha **Use key from Models** para vincular a configuração existente ou cadastre uma chave manual. Desvincular não apaga a chave de Models. | A rota `spig-opengateway` consulta [`/v1/credits`](https://opengateway.ai/docs/reference/endpoints/credits) sem custo e mostra saldo disponível em USD, créditos específicos e gastos por limite configurado. Sem limite, não há percentual. O catálogo respeita as permissões da chave. Inferências podem gerar cobrança. |
| OpenCode Go | Selecionar a assinatura e informar a chave emitida no console do OpenCode. | Go autentica a assinatura **por chave**. Não há um segundo login OAuth nem renovação automática de chave. |
| OpenCode Zen | Selecionar explicitamente o acesso por uso e informar uma chave do Console com permissão de leitura do catálogo. A verificação da chave não confirma saldo. | Zen pode gerar cobrança por uso. O catálogo e o roteamento precisam distinguir esse acesso do Go, mesmo quando ambos disponibilizam o mesmo modelo. As janelas de assinatura do Go não são cotas do Zen. |

O controle **Allow account rotation** é opt-in por serviço. Não é um controle de troca de provedor nem de autorização de cobrança. A consulta de cota usa a conta selecionada no Toolkit. Quando o serviço não informa uma janela, o cliente não deve representá-la como consumo zero ou saldo disponível. Uma chave revogada exige nova autorização ou substituição; ela não é um refresh token OAuth.

O indicador do composer prioriza a conta fixada no modelo, depois a última conta que respondeu na sessão para aquele modelo com rotação ativa. Sem essa informação, exibe a conta padrão. O painel expandido continua mostrando todas.

## Contratos de integração

- O host é dono das credenciais e faz as requisições aos serviços; a UI envia a credencial durante o cadastro e consome projeções de contas, catálogos e cotas, nunca o conteúdo do arquivo de autenticação.
- Os catálogos públicos não comprovam a validade de uma chave. No OpenCode, a modalidade faz parte do modelo (`go/<id>` ou `zen/<id>`); os protocolos de conversa reconhecidos são Chat Completions, Responses e Messages. Entradas que exigem outros protocolos (por exemplo embeddings, imagens ou SystemOne) não são apresentadas como modelos de chat. Os endpoints de inferência são fixos e não aceitam destinos arbitrários do catálogo.
- Os adapters usam os tradutores do próprio Toolkit e a infraestrutura de contas/pools. A UI reutiliza o card do serviço, os controles de conta e o indicador do composer. Não há dashboard, estimativas de custo, importação de cookies, ferramentas extras nem configuração de proxy por serviço.
- As referências estudadas foram `@mars-sea/dsh-commandcode-provider` e `dsh-opencode-go` (bundle instalado que contém a integração Go/usage). Não são dependências do Toolkit e suas configurações não são modificadas.

## Conferência após ativar a versão

1. Em **Settings → Spig Toolkit → Subscriptions**, confira as seis abas em **Direct** e as três em **Providers**. Alternar de categoria não deve exigir novo login nos serviços antigos.
2. Em cada agregador, conecte uma conta sua, confira o catálogo e atualize a cota. Compare o painel do composer com o card da mesma conta; uma consulta sem suporte é diferente de uma conta sem consumo.
3. Caso deseje verificar inferência real, selecione um modelo da **rota do Toolkit** e faça uma chamada curta. Para evitar cobrança avulsa, use Go em vez de Zen. Login no navegador e inferência ao vivo exigem uma conta autorizada; testes offline não verificam os direitos comerciais dessa conta.
