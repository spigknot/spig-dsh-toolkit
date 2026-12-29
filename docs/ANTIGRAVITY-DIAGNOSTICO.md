# Diagnóstico de incidentes Antigravity

> Regra dura está no `AGENTS.md`; este arquivo guarda o **como** e os limites. Se algo aqui contradisser o `AGENTS.md`, vale o `AGENTS.md`.

## Resumo read-only

```powershell
node scripts/diagnose-antigravity.mjs [session-id-ou-substring]
```

Seguro: não imprime prompts nem credenciais. Use `--check-live` para comparar donos de adapter/recovery no journal de ciclo de vida.

Exit codes do `--check-live`: `0` paridade plausível, `1` drift, `2` desconhecido/inativo. O fingerprint **sozinho não é prova de comportamento**: confirme que o PID mudou e rode o teste funcional de aceite.

## Journal sempre ligado

`$DSH_HOME/plugins/subscriptions/subscriptions-lifecycle.log` (rotaciona para `.1` em 256 KB). Registra montagem, dono de adapter/recovery e eventos `agy-budget`, apenas com metadados de allowlist.

Nuances que já causaram leitura errada:

- `full`, `essential` e `delivered` são medidas **diferentes**.
- `unknown` **não é zero**.
- `requestCorrelation` identifica uma **operação lógica**, não uma sessão. Siga `stage`, `reasonCode` e `retryAttempt` entre rotas. Entradas antigas podem não ter o campo ou usar a semântica anterior, escopada por sessão: nunca inferira correspondência de sessão a partir dessa chave.
- Os resumos de lifecycle e de budget são **globais**, mesmo quando o diagnóstico recebe uma consulta de sessão.

## Limites de tamanho

- Teto ACP: **150.000** bytes UTF-8 de texto (um bypass explícito do guard é registrado no journal).
- Teto stream-json: **180.000**.
- Nenhum dos dois é a janela de tokens do modelo.
- `RATE_LIMIT`/429 no resumidor é distinto dos dois.
- O preflight do fallback CLI mede o payload do CLI, **não** o que o ACP enviou.

## 429 com cota disponível

### Cota da conta esgotada e troca de conta

`Individual quota reached. … Resets in …` é a cota da conta em uso, não recusa de conteúdo.

- **O `agy` lê o login só ao iniciar.** O processo ACP fica vivo entre mensagens (10 min ocioso) e continua na conta antiga depois de uma troca. O painel e `agy -p /usage` abrem um processo novo, por isso já mostram a conta nova.
- **Incidente de 29/12/2026:** o aviso chegava como texto de resposta e era aceito como turno concluído, o que mantinha o processo vivo e renovava o prazo ocioso a cada tentativa. Cinco tentativas entre 13:57 e 14:00 saíram do mesmo processo; reiniciar o DSH resolveu.
- **Hoje:** o aviso é um erro e encerra o processo. Se ele já vinha de um turno anterior e a conta atual tem cota (ou a consulta falha), o pedido é reenviado uma vez num processo novo. Sem cota na conta atual, o erro aparece, e a próxima mensagem já usa o login do momento.
- **Para conferir:** compare `applyAuthResult` nos `acp-server-*.log` da sessão; não copie o e-mail para relatórios.

### Recusa de conteúdo

`RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)` **não prova** falta de cota. Confira `agy -p /usage` antes de concluir.

- **Conteúdo pode disparar a recusa.** Em 24/12/2026 (agy 1.6.4), a linha de `providers/codex.js` com a frase de identidade padrão do Codex, lida para o contexto, bastou para o Google recusar a chamada. Teste em pares no Hydrogen Low, uma execução por caso: com a frase, 429 em todas as tentativas; sem ela, resposta normal, tanto com 52 KB quanto com uma única linha. A regra do Google não é pública; outras frases podem ter o mesmo efeito.
- **Neste repositório** a frase fica dividida em duas strings em `providers/codex.js` e `lib/index.js`; o valor enviado ao Codex é o mesmo. Não junte. Prova: `test/bundle-parity-contract.test.mjs`. Contorna um filtro sem regra pública, então pode deixar de funcionar.
- **Recuperação automática na mesma sessão:** o texto continua no histórico do DSH, então toda remontagem seria recusada de novo. Depois de uma recusa com cota disponível, o transporte ACP deixa de enviar os resultados de ferramentas daquela sessão até aquele ponto e reenvia o pedido na mesma resposta, com um aviso no começo do texto. Pedidos, respostas e argumentos das chamadas continuam, e o modelo pode rodar as ferramentas de novo. O histórico visível no DSH não muda.
  - A marca (só o ID do último resultado retirado) fica em `agy-acp-sessions.json`, vale após reiniciar e cai quando a compactação remove aquele trecho.
  - Com a cota esgotada, nada é retirado. Se a consulta de cota falhar, a recuperação segue.
  - **Não resolve** texto bloqueado em mensagem do usuário, resposta do modelo ou argumento de ferramenta (por exemplo, um `edit` com a frase): nesse caso, a mensagem pede uma sessão nova.
  - **Recusas seguidas:** se o reenvio também for recusado, não há mais o que retirar e o erro aparece. Uma recusa posterior, com a sessão já funcionando de novo, retoma outra vez.
  - **Ciclos:** no máximo 3 retomadas automáticas por sessão em 30 minutos (só em memória). No limite, o erro aparece e uma mensagem manual ainda recupera a sessão.
  - A primeira recusa leva cerca de 2 min 30 s, porque o agy tenta 8 vezes antes de desistir.
  - Conferido ao vivo em 25/12/2026 com Hydrogen Low: recusa, resposta na mensagem seguinte e resposta após recriar o transporte.
- **Onde ver:** tentativas em `agy-acp/<sessão>/gemini/antigravity-cli/spig-acp/log/acp-server-*.log` (`attempt N failed`). O primeiro prompt que falha indica o conteúdo suspeito.
- **Transporte:** o agy 1.6 encerra o turno normalmente e manda o erro como única linha de resposta. O cliente ACP converte esse aviso em falha `ANTIGRAVITY_CLI`, que não é repetida pelo DSH (o agy já tentou 8 vezes), não entra nas métricas e descarta a sessão interna. Provas: `test/antigravity-acp-client.test.mjs`, `test/antigravity-acp-bridge.test.mjs`.

## Diário de chamadas opt-in (local, temporário)

Só para triagem. Para habilitar sem reiniciar o DSH: crie o arquivo vazio `$DSH_HOME/plugins/subscriptions/agy-debug.flag` (ou defina `DSH_AGY_DEBUG=1`). A saída vai para `$DSH_HOME/plugins/subscriptions/agy-debug.log`.

**Regra dura:** apague o `agy-debug.flag` imediatamente após a triagem e **nunca** cole o conteúdo do log em commits, PRs ou relatórios.

## Aceite de release

`npm run check && npm test` é o gate genérico. Para o gate de integração offline, use `DSH_STRICT_INTEGRATION=1` com o DSH instalado e seu executável Electron (ASAR); ele tem de passar **sem skips**. CI sem DSH não substitui esse gate.
