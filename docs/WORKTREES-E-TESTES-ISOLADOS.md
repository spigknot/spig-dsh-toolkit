# Worktrees e execução de testes isolados

> Regra dura está no `AGENTS.md`; este arquivo guarda o **porquê** e o procedimento. Se algo aqui contradisser o `AGENTS.md`, vale o `AGENTS.md`.

## Incidente 2026-12-06 — perda de dependências (não de fontes)

Um worktree descartável tinha um *junction* `node_modules` apontando para o `node_modules` do checkout principal. Ao remover o worktree com `git worktree remove --force`, o `--force` seguiu o junction e **esvaziou o `node_modules` do checkout principal**.

Consequência: o bundle do Subscriptions deixou de resolver `@deepseek-ai/schemastery` em tempo de carregamento, e **o plugin inteiro desapareceu silenciosamente do DSH** até um `pnpm install --frozen-lockfile` restaurar. Os arquivos de código estavam intactos; só as dependências se perderam.

Lição: o dano não veio de "remover um worktree", veio de **um link que apontava para fora dele**. Qualquer ferramenta que atravesse esse link — `rm -rf`, `git worktree remove --force`, um build que escreva em `TEMP` compartilhado — pode destruir o alvo.

## Procedimento

### Criar um worktree
Um worktree **deve ter dependências próprias**:

```powershell
git worktree add <caminho>
cd <caminho>
pnpm install --frozen-lockfile --prefer-offline   # rápido, vem do store local
```

Nunca aponte `node_modules`, `TEMP` ou saída de build para um caminho que saia do worktree.

### Remover um worktree
Use o removedor guardado, nunca `git worktree remove --force`:

```powershell
node scripts/safe-worktree-remove.mjs <worktree-path>          # recusa se algum link escapar
node scripts/safe-worktree-remove.mjs <worktree-path> --force  # desfaz só o link, nunca o alvo
```

- Recusa (exit 2) quando um symlink/junction dentro do worktree resolve para fora dele.
- Com `--force`, remove apenas o link (reparse point), nunca o conteúdo apontado.
- Exit codes: `0` removido, `1` uso/erro de IO, `2` recusa.
- Coberto por `test/safe-worktree-remove.test.mjs`.

## Editar o checkout ativo

O perfil linka `$DSH_HOME/profiles/web/node_modules/spig-dsh-toolkit` a este repositório, então edições ficam vivas na próxima inicialização do host. Prefira trabalho arriscado em um worktree; ao mesclar, use `git merge --ff-only` e reinicie o DSH.

O `cordis.patch.yml` do perfil **nunca** precisa mencionar o bundle: cada bundle se registra pelo próprio `dsh.bundle.patch`.
