# Subscriptions: contrato de wire e replay (Responses, Chat Completions, Messages)

Documento de engenharia. Para acesso, cobrança e telas, leia [SUBSCRIPTION-AGGREGATORS.md](SUBSCRIPTION-AGGREGATORS.md); este aqui trata do que vai no corpo da requisição e do que volta no stream.

Vale para as três rotas do Toolkit que falam Responses de ponta a ponta — `spig-opencode`, `muse` e `spig-commandcode` — e para as rotas Chat Completions e Messages que compartilham os mesmos tradutores.

## 1. Os dois sintomas que originaram este contrato

| Sintoma | O que se via | Causa |
|---|---|---|
| Corte silencioso | A frase termina "certinha", sem erro na tela, e o turno acaba sem o próximo passo | O turno anterior devolveu um item `message` com `phase: "commentary"` (nota curta de andamento) e um item `reasoning` com `encrypted_content`; ambos eram descartados. No histórico reenviado, a nota virava mensagem final sem `phase`, e o modelo aprendia — in-context — que parar ali era normal. Sem o raciocínio criptografado, ele também perdia o fio entre tool calls. |
| HTTP 400 explícito | `This turn failed...` / `input[N].call_id The length of the value must be <= 64` | O histórico continha `call_id` acima de 64 caracteres ou com caractere fora de `[A-Za-z0-9_-]`, vindo de outra rota. |

Os emissores reais dos ids longos, medidos nas sessões preservadas: `dsh-opencode-go` (73 chars, formato composto `call_<hex>|fc_<hex>`) e `houterhub/deepseek-v4.1-flash-1017-uncensored` (85 chars, `call_rh1_...`). As rotas do Toolkit (`spig-opencode`, `muse`) emitem 37 chars; o defeito aparecia ao **replayar** histórico alheio, não ao gerar.

## 2. Contrato de replay (`replayState`)

O `ResponsesStreamTranslator` anexa `replayState` ao chunk `finish` **somente** quando capturou metadado durável (reasoning criptografado ou `phase`). Sem metadado, `finish` sai sem o campo, como antes.

```
finish: {
  reason: { kind: 'stop' | 'tool-calls' },
  replayState: {
    response: { kind: 'responses', version: 1, responseId?: string },
    blocks: [ ... ]   // mesmo comprimento e mesma ordem de message.content
  }
}
```

Invariantes:

- **Alinhamento por índice.** `blocks.length` é igual a `message.content.length`. O tradutor só aceita o envelope de volta se essa igualdade valer; caso contrário ignora o `replayState` inteiro (fail-closed, nunca desalinha).
- **Entrada de reasoning:** `{ type: 'reasoning', item: { id?, status, summary, encrypted_content } }`. Só é registrada se `encrypted_content` for string não vazia; `summary: []` é válido e comum (Muse).
- **Entrada de texto:** `{ type: 'text', id?, phase?: 'commentary' | 'final_answer' }`.
- **Backfill:** se `output_item.done` omitir o blob, `response.completed` completa o mesmo bloco — não duplica.
- **Item com `:` no id** (ex.: `rs_6b130230...:rs_01a24240...`) é mapeado por um índice de item, não por prefixo de chave. Comparar por prefixo fecharia o bloco errado.

### Replay na volta

`toResponsesInput(messages, system, reasoningFor, replay)` recebe `replay` como identidade de rota (`{ provider, model }`) ou `true`.

| Situação | `encrypted_content` | `phase` | `item.id` |
|---|---|---|---|
| Mesma rota (provider **e** model iguais) | reenviado | reenviado | reenviado |
| Rota diferente | **descartado** (blob é opaco ao emissor) | **preservado** | descartado |
| Envelope legado `pi-ai` v2 (sessões iniciadas em `dsh-opencode-go`) | nunca reenviado | preservado, lido de `textSignature` | não |

Descartar o blob e preservar o `phase` na troca de rota é deliberado: o conteúdo cifrado não é interpretável por outro emissor, mas `commentary` vs `final_answer` é semântica do modelo e é o que segura o comportamento de parada.

## 3. Regras de `call_id` por wire

Toda id de ferramenta precisa caber em **1..64 caracteres** de `[A-Za-z0-9_-]` no Responses. Ids já válidos passam intactos (preserva cache e digest); qualquer outro é substituído de forma **determinística** — o mesmo histórico sempre gera os mesmos ids, e a chamada continua casando com o seu resultado.

| Wire | Função | Forma do substituto |
|---|---|---|
| Responses | `normalizeResponsesCallIds` | `call_` + sha256 hex (59) = 64 |
| Chat Completions | `normalizeChatCallIds` (aplicado em `toChatMessages`) | `call_` + sha256 hex (59) = 64 |
| Messages (Anthropic) | `sanitizeAnthropicToolId` | `tc_` + sha256 base64url (32) = 35 |
| `prompt_cache_key` | `clampPromptCacheKey` | `pck_` + sha256 base64url (até 56) |

O limite de 64 vale para o `prompt_cache_key` do Responses, além de `call_id`. Ele era enviado cru a partir do `sessionId`, então uma sessão com id longo quebrava a requisição do mesmo jeito.

`OpenCode` mantém ainda `normalizeOpenCodeCallIds` como camada local: é idempotente sobre o resultado do tradutor e existe para que a garantia não dependa de qual camada montou o corpo.

## 4. Flags obrigatórias na rota Responses

| Flag | Valor | Por quê |
|---|---|---|
| `include` | `['reasoning.encrypted_content']` | sem isso o modelo não devolve o raciocínio e não há o que replayar |
| `reasoning` | `{ effort, summary: 'auto' }` | `summary` omitido remove o canal de resumo; `effort` só quando o catálogo declara |
| `tools[].strict` | `false` | gates Responses normalizam esquema com parâmetro opcional para strict e recusam; as referências usam `false` |
| `prompt_cache_key` | clampado a 64 | ver §3 |
| `store` | `false` | não deixar estado no provedor |
| `tool_choice` / `parallel_tool_calls` | `'auto'` / `true` (quando há tools) | comportamento padrão das referências |

Chat Completions: `reasoning_content` só é reenviado de forma **opt-in** (`toChatMessages(messages, system, { reasoningField: 'reasoning_content' })`), porque é o nome de campo de DeepSeek/GLM/Kimi e não de OpenAI. OpenCode liga isso a partir de `api['chat-completions'].compatibility.reasoning_field` no catálogo; CommandCode liga por modelo/effort declarado. Rotas que não declaram o campo continuam sem replay — enviar campo desconhecido seria 400 em vez de melhora.

## 5. Reconciliação de pares

`reconcileResponsesInputToolCalls` roda depois da normalização de ids, nas rotas Responses:

- `function_call` sem `function_call_output` recebe um output imediatamente após ele, com o texto de `RESPONSES_UNKNOWN_TOOL_OUTCOME` (diz explicitamente que o resultado é desconhecido e manda verificar efeitos colaterais antes de repetir).
- `function_call_output` sem `function_call` correspondente é removido.

Isso cobre `NO_ADAPTER`, abort e recarga de plugin no meio do turno. Sem ele, o par órfão vira 400 e o turno morre.

## 6. Vazio de verdade vs. só raciocínio

`finish` de erro `EMPTY_RESPONSE` é emitido quando o `response.completed` não produziu nada visível. Bloco de reasoning sem texto passou a **não** contar como conteúdo: um stream que devolve só raciocínio cifrado não é resposta, é falha. Texto vazio explícito continua sendo saída válida.

## 7. O que trava este contrato

Mudança nesses arquivos exige rodar o gate e atualizar este documento no mesmo commit.

- `test/translate-responses-call-id.test.mjs` — `call_id` ≤ 64 e par chamada/resultado.
- `test/subscriptions-responses-replay.test.mjs` — captura e replay de `encrypted_content` + `phase`, troca de rota, legado `pi-ai` v2, reconciliação, `prompt_cache_key`, e a paridade dos três providers.
- `test/bundle-parity-contract.test.mjs` — o código embutido em `components/subscriptions/lib/index.js` precisa se comportar igual aos arquivos standalone `translate/*`. O host executa o bundle; testar só o standalone não prova a rota montada.

## 8. Armadilhas

- **Não** mandar `encrypted_content` para outra rota "por via das dúvidas": o blob é opaco fora do emissor e o 400 é o melhor caso.
- **Não** descartar `phase` na troca de rota: é justamente o que evita a nota de andamento virar resposta final.
- **Não** normalizar id por `length` sozinho: id curto com `|` ou espaço também é recusado. Precisa do charset.
- **Não** confiar no standalone sem o bundle: os dois precisam concordar, e é o bundle que roda em produção.
- **Não** usar `replayState` para reconstruir o histórico: ele é metadado por mensagem, com o mesmo comprimento de `content`. Divergiu, o tradutor ignora.
