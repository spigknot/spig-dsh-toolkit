# Executor — aceite independente do Compaction Selector

**Missão:** testar a implementação integrada, não implementá-la. Entregue um parecer reproduzível: APROVADO, REPROVADO ou INCONCLUSIVO. A pergunta é se, depois de uma falha do resumidor, o DSH salva um checkpoint válido, mostra a rota realmente usada e continua a conversa certa.

## 1. Antes de começar

- Alvo: `E:/spig-dsh-toolkit/compaction-selector`, branch `feat/compaction-selector`, derivada de `03f51ca`. **Esse hash é a base, não o candidato.** Aguarde o integrador liberar uma revisão congelada e informar o SHA candidato. Se não houver candidato, registre BLOQUEADO PRÉ-EXECUÇÃO e não teste a `main` nem a árvore em edição. Não requer push. Para validar sem misturar mudanças locais, use worktree própria no E: a partir do SHA informado. Confira identidade antes e depois.
- Leia `AGENTS.md`, `docs/COMPACTION-SELECTOR-DESIGN.md`, `docs/ARCHITECTURE.md` e o pedido original `D:/Projetos/spig-dsh-toolkit/docs/PROMPT-COMPACTION-SELECTOR-ESPECIALISTA.md`. Compare resultados com o pedido, não só com expectativas dos testes.
- Use o DSH/Electron instalados como runtime **offline** e adapters/receptores locais. Não instalar o plugin, reiniciar o host, abrir sessões privadas, alterar perfil, chamar modelos remotos, modificar transportes ou ajustar a implementação para fazer passar. Compartilhar dependências existentes somente para leitura. Sem `--force`, `--no-verify`, commit/push ou edição na worktree do integrador.
- Crie `E:/spig-dsh-toolkit/aceite-<sha>-<tentativa>/` para logs e temporários. Aponte TEMP/TMP ali apenas no processo. Use home/perfil **de teste** para fixtures com escrita; preserve a referência real à instalação DSH/ASAR. Confira espaço inicial, por lote e final (mínimo: maior entre 100 GB e 10% da unidade; limite da tentativa: 10 GiB). Não procure tokens nem reproduza prompts, caminhos privados de sessão ou erros brutos de provider no parecer.

## 2. Gates obrigatórios (PowerShell)

Defina `$env:GIT_CONFIG_COUNT='0'`, `$env:DSH_AGY_DEBUG='0'`, `$env:DSH_STRICT_INTEGRATION='1'`. Confirme `DSH_INSTALL_DIR`, `DSH_NODE_EXECUTABLE` e versão do DSH/Electron; não confunda Node comum com o processo filho ASAR. Execute em separado, na worktree do SHA candidato:

```powershell
node scripts/build.mjs --check
npm run check
npm test
```

Redirecione cada saída para log próprio e capture `$LASTEXITCODE` **imediatamente**. Não regenere o bundle para esconder drift. Nenhum skip/TODO/suíte vazia. Diferencie contagem do runner externo e cenários internos do Electron; não some duas vezes. Nem um gate verde nem um teste que verifica apenas o texto do código substituem os ensaios abaixo. Reaproveite os testes existentes que já provem o comportamento. Para lacunas, use fixture suplementar somente na sua cópia e registre o delta; não mude as asserções originais.

## 3. Matriz mínima e evidência exigida

| ID | Exercício | Prova para o parecer |
|---|---|---|
| M1 | Migrar legado Toolkit e legado Subscriptions isoladamente; ambos presentes; limpar e reiniciar; configuração inválida | Precedência observada, um arquivo novo gravável, sem reimportação após reset; desmontar/remontar o seletor preserva a escolha. Sem General Configs, a política ainda funciona; sem seletor, sessão nativa continua. |
| R1 | Principal funciona; principal falha e fallback funciona; ambos falham e sessão funciona; fallback nulo; principal igual à sessão | Sequência real de chamadas e quantidade por rota, exatamente um checkpoint aceito, sem recursão. Resposta do turno seguinte contém marcador sintético do pedido e do fato preservado. |
| R2 | Injetar separadamente: erro de resolução, rota inexistente, effort não suportado, maxTokens inválido, exceção, timeout inclusive provider que ignora abort, fim `error`/`aborted`/`max-tokens`, saída parcial e resumo que não encolhe **com moldura** | Prazo finito por tentativa, alternativa alcançada, nenhum prefixo do candidato falho no checkpoint. Diferenciar abort local do provider (tentar próxima rota) de cancelamento do usuário (nenhuma chamada nova, nenhum aviso de sucesso). Falha também na sessão deve manter o erro nativo, não fabricar sucesso. |
| S1 | Troca confirmada de modelo × compactação manual/por pressão no mesmo modelo | Teto de troca aplicado só na troca, inclusive quando usada a sessão após erro; confirmar modelo final/número de chamadas. Reexecutar regressão dos 900 fatos; não aliviar o critério de redução do DSH. |
| A1 | Sessão Antigravity longa no DSH instalado com receptor local: resumidor externo aprovado; fallback aprovado; ambos indisponíveis; opt-out explícito. Repetir com janela pequena e resultado de ferramenta grande | Por cenário: transporte, rota efetiva, bytes UTF-8 do **texto que chegou ao envio**, limite, checkpoint e próxima chamada. Para ACP medir `params.prompt[0].text`; para CLI o texto decodificado, não os escapes JSON. Confirmar ACP 149999/150000 aceitos e 150001 recusado antes do envio; CLI 180000 no limite e 180001 recusado com guarda ativa. Nenhuma chamada acima do limite, pedido ativo intacto. Distinguir entrada impossível de reduzir de falha da política de fallback. |
| U1 | Exercitar avisos principal/fallback/sessão depois do checkpoint; rejeitar checkpoint; trocar sessão e mudar preferência após compactar; toggle off/on | Um aviso não bloqueante por resultado confirmado na sessão certa, com modelo usado **naquela operação**, nunca o recém-configurado. Sem aviso para rejeição, sem duplicação/vazamento. Testar ação real da fonte de eventos e renderização; se não houver teste visual autorizado no DSH, registrar como limite, sem instalar nada. |
| P1 | Journal, RPC e isolamento | Confirmar ausência de prompt, caminho, modelo e ID de sessão no evento permanente de resultado; reasonCode de enum. Enviar marcadores fictícios nos campos. Confirmar que gravação exige owner e payload inválido não limpa a configuração. Não anexar logs de usuário. |

## 4. Entrega

Gere **um só relatório `.txt`**, `E:/spig-dsh-toolkit/aceite-<sha>-<tentativa>/RELATORIO-ACEITE-COMPACTION-SELECTOR.txt`. Use A–H: **A** veredito/revisão; **B** ambiente, isolamento e espaço; **C** comandos, exit codes e contagens; **D** migração/ciclo de vida; **E** matriz de rotas, falhas e cancelamento; **F** tabela dos bytes + checkpoint + turno seguinte em agy; **G** UI, journal e privacidade; **H** falhas, limites e ação recomendada. Por ID: esperado → observado → teste/fixture → passou/falhou/não exercitado. Inclua caminho e SHA-256 do relatório na mensagem de entrega (não calcule o hash de um arquivo e depois o edite). Sem alegar que um caso não executado passou. Caso obrigatório falhou = REPROVADO; não exercitado ou ambiente insuficiente = INCONCLUSIVO, salvo se já houver falha confirmada. Não autoriza rollout.
