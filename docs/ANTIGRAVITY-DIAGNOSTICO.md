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

## Diário de chamadas opt-in (local, temporário)

Só para triagem. Para habilitar sem reiniciar o DSH: crie o arquivo vazio `$DSH_HOME/plugins/subscriptions/agy-debug.flag` (ou defina `DSH_AGY_DEBUG=1`). A saída vai para `$DSH_HOME/plugins/subscriptions/agy-debug.log`.

**Regra dura:** apague o `agy-debug.flag` imediatamente após a triagem e **nunca** cole o conteúdo do log em commits, PRs ou relatórios.

## Aceite de release

`npm run check && npm test` é o gate genérico. Para o gate de integração offline, use `DSH_STRICT_INTEGRATION=1` com o DSH instalado e seu executável Electron (ASAR); ele tem de passar **sem skips**. CI sem DSH não substitui esse gate.
