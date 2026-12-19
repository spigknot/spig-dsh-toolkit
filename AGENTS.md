# AGENTS.md — spig-dsh-toolkit

Operational notes for coding agents working in `D:\Projetos\spig-dsh-toolkit`.

## Mapa do código

<!-- code-map:begin -->
Rotas por tarefa: [Rotas por tarefa](MAPA-TOOLKIT.md#rotas-por-tarefa).
1. Leia só o começo do mapa (primeiras 35 a 45 linhas): ali está a tabela de rotas.
2. Localize o `id` da rota e abra só o primeiro arquivo indicado, por faixa curta (o trecho com o símbolo).
3. Confirme o símbolo no código e a prova/teste citada na mesma linha.
4. Sem rota: busque o termo no mapa com `grep -n` (saída delimitada) e leia só a seção da área; nunca o arquivo inteiro nem varredura de `src/` e `components/`.
5. Estrutura mudou (arquivo, RPC, JSON)? Atualize o mapa, rode `node scripts/code-map.mjs --sync` e depois `npm run check`.
<!-- code-map:end -->

- Este repositório é a **única** fonte dos componentes do Toolkit
  (`spig-dsh-subscriptions` está retirado). O host carrega `src/` +
  `components/*/lib/` direto, sem build; só o browser passa por `npm run build`
  (`node scripts/build.mjs`) para gerar `lib/client.js`.
- O mapa é o detalhe (áreas, histórico, gates, contagens): `MAPA-TOOLKIT.md`.
  `docs/MAPA-GERAL-SPIG-DSH-TOOLKIT.md` é histórico, não roteador.
- **Isolamento de componentes (hard):** cada módulo em `components/*` é independente — remover qualquer um não pode quebrar os demais. Restrinja mudanças de código ao componente em escopo (e seus testes) e nunca crie dependências entre componentes; se uma correção exigir tocar em mais de um componente ou em código compartilhado (`src/`), pare e pergunte ao usuário antes.

## Host reload & verifying running code
- The DSH host may remount plugins in-process, **or** keep loaded ESM modules cached until a full host restart.
- Prefer a worktree while an Antigravity turn may be running: editing the active checkout can remount Subscriptions and cancel an in-flight ACP prompt. See [WORKTREES-E-TESTES-ISOLADOS.md](docs/WORKTREES-E-TESTES-ISOLADOS.md).
- After an authorized rollout plus full restart, run `node scripts/diagnose-antigravity.mjs --check-live`: check the PID changed and run the functional acceptance test — the fingerprint alone is not proof.

## Commands & gates
- **Git on this Windows host:** prefix git commands with `$env:GIT_CONFIG_COUNT='0'` (PowerShell) or `GIT_CONFIG_COUNT=0`; inherited env may set it without matching keys.
- **Validation:** `npm run check && npm test` before every commit (focused: `npm test -- test/<file>.test.mjs`). Never `--no-verify` or `--force`.
- **Pre-commit hook:** `npm run hooks:install` (sets `core.hooksPath` to `.githooks`).
- **Keep commits focused:** no Antigravity runtime fixes mixed with unrelated General Configs / UI changes.

## Worktrees & isolated test runs — never link `node_modules` into a worktree
- **Rule (hard):** a worktree owns its dependencies. Never symlink/junction `node_modules` (or point `TEMP`/build output) at another checkout; remove worktrees only with `node scripts/safe-worktree-remove.mjs <path> [--force]`, never `git worktree remove --force`.
- Why (2026-12-06 data-loss incident), install/remove procedure and exit codes: [WORKTREES-E-TESTES-ISOLADOS.md](docs/WORKTREES-E-TESTES-ISOLADOS.md).

## Diagnosing Antigravity incidents
- **Rule (hard):** use `node scripts/diagnose-antigravity.mjs [sessão] [--check-live]` (read-only, prints no prompts/credentials); never paste `agy-debug.log` into commits, PRs or reports, and delete `agy-debug.flag` right after triage.
- Log location, `full`/`essential`/`delivered` semantics, budget correlation and size limits: [ANTIGRAVITY-DIAGNOSTICO.md](docs/ANTIGRAVITY-DIAGNOSTICO.md).

## Antigravity safety & testing conventions
- Prefer offline tests and fakes in `test/`. When a live Antigravity CLI probe is unavoidable, use `gemini-4-hydrogen` (low) to conserve quota.
- ACP security invariants: isolated overlay (`--cli_dir_name=spig-acp --include-default-customizations=false --sandbox`), mandatory `default` mode (fail-closed), and never log raw prompts or credentials in always-on logs or diagnostic outputs.
