# AGENTS.md — spig-dsh-toolkit

Operational notes for coding agents working in `D:\Projetos\spig-dsh-toolkit`.

## Source of truth
- This repository is the **only** source for the Subscriptions, Thinking Provider, and General Configs components (`spig-dsh-subscriptions` is retired).
- Host runtime loads `lib/index.js` → `src/components/subscriptions.js` → `components/subscriptions/lib/index.js` and the external `antigravity-*.js`, `compaction-model.js`, and `lifecycle-journal.js` modules.
- `npm run build` (`node scripts/build.mjs`) rebuilds only the browser bundle `lib/client.js` (required after editing `src/client/*` or `components/*/lib/client.js`; verified by `npm run check`). Host-side changes in `src/` and `components/*/lib/` do not pass through `build.mjs`. See `docs/ARCHITECTURE.md` for component layout.

## Mapa do código (consultar antes de explorar)
- `MAPA-TOOLKIT.md` = mapa arquivo→função dos 7 componentes (~310 linhas, ~10k tokens).
  Leia só a seção do componente que vai tocar, em vez de varrer `src/` e `components/`.
- Seções: §3 Subscriptions · §4 Thinking · §5 Subagentes · §6 Session Search ·
  §7 Archive · §8 General Configs · §9 Compaction · §10 Core · §11 Scripts/docs/testes.
- Confirme no código quando a decisão depender do detalhe; ao mudar estrutura
  (arquivo, RPC ou JSON novo/removido), atualize o mapa no mesmo commit.

## Host reload & verifying running code
- The DSH host may remount plugins in-process, **or** keep previously loaded ESM modules cached until a full host restart.
- Work in a separate worktree while an Antigravity turn may be running: editing the active checkout can remount Subscriptions and cancel an in-flight ACP prompt.
- After an authorized rollout and full host restart, run `node scripts/diagnose-antigravity.mjs --check-live`. It checks both adapter and recovery owners in the rotating lifecycle journal: `0` plausible parity, `1` drift, `2` unknown/inactive. Also check the PID changed and run the functional acceptance test; the fingerprint alone is not proof of behavior.

## Commands & gates
- **Git on this Windows host:** the inherited shell environment may set `GIT_CONFIG_COUNT` without matching keys; prefix git commands with `$env:GIT_CONFIG_COUNT='0'` (PowerShell) or `GIT_CONFIG_COUNT=0`.
- **Validation:** run `npm run check && npm test` before every commit (focused run: `npm test -- test/<file>.test.mjs`). Never use `--no-verify` or `--force`.
- **Install local pre-commit hook:** `npm run hooks:install` (points `core.hooksPath` to `.githooks`).
- **Keep commits focused:** do not mix Antigravity runtime fixes with unrelated General Configs / UI changes.

## Worktrees & isolated test runs — never link `node_modules` into a worktree
- **Incident 2026-12-06 (data loss):** a throwaway worktree had a `node_modules` *junction* pointing at the main checkout's `node_modules`. `git worktree remove --force` followed that junction and **emptied the main checkout's `node_modules`**. The Subscriptions bundle then failed to resolve `@deepseek-ai/schemastery` at load time, so **the whole plugin silently disappeared from DSH** until `pnpm install --frozen-lockfile` restored it. Source files were intact; only dependencies were lost.
- **Rule:** a worktree must own its dependencies. Install them inside it (`pnpm install --frozen-lockfile --prefer-offline`, fast from the local store) — never symlink or junction `node_modules` to another checkout, and never point `TEMP`/build output at a junction that leaves the worktree.
- **Removing a worktree:** use the guarded remover instead of `git worktree remove --force`:
  ```powershell
  node scripts/safe-worktree-remove.mjs <worktree-path>          # refuses if a link escapes the worktree
  node scripts/safe-worktree-remove.mjs <worktree-path> --force  # unlinks escaping links, never their targets
  ```
  It refuses (exit 2) whenever a symlink/junction inside the worktree resolves outside it, and its helpers are covered by `test/safe-worktree-remove.test.mjs`.
- **Editing the active checkout:** the profile links `$DSH_HOME/profiles/web/node_modules/spig-dsh-toolkit` to this repository, so edits are live for the next host start. Prefer doing risky work in a worktree, but merge with `git merge --ff-only` and restart DSH; the profile's `cordis.patch.yml` never needs to mention the bundle (each bundle registers itself through its own `dsh.bundle.patch`).

## Diagnosing Antigravity incidents
- Run the read-only summary script (safe: prints no prompts or credentials):
  ```powershell
  node scripts/diagnose-antigravity.mjs [session-id-or-substring]
  ```
- **Always-on lifecycle log:** `$DSH_HOME/plugins/subscriptions/subscriptions-lifecycle.log` (rotates to `.1` at 256 KB). Captures mounting, adapter/recovery ownership and `agy-budget` events with allowlisted metadata only. `full`, `essential` and `delivered` are different measurements; `unknown` is not zero.
- **Budget correlation:** new `requestCorrelation` values identify one logical operation, not a session. Follow its `stage`, `reasonCode` and `retryAttempt` across routes. Older journal entries may lack the field or use the former session-scoped semantics; never infer a session match from this key. The lifecycle and budget summaries are global even when the diagnostic is given a session query.
- **Limits:** ACP cap is 150,000 UTF-8 text bytes, stream-json cap is 180,000 (an explicit guard bypass is journaled); neither is the model's token window. `RATE_LIMIT`/429 on the summarizer is distinct from both. CLI fallback preflight measures the CLI payload, not what ACP sent.
- **Release acceptance:** `npm run check && npm test` is the generic gate. Use `DSH_STRICT_INTEGRATION=1` with the installed DSH and its Electron executable (ASAR) for the offline integration gate; it must pass without skips. CI without DSH does not substitute for this gate.
- **Opt-in call journal (local-only, temporary):**
  - Enable without restarting DSH: create empty file `$DSH_HOME/plugins/subscriptions/agy-debug.flag` (or set `DSH_AGY_DEBUG=1`); writes to `$DSH_HOME/plugins/subscriptions/agy-debug.log`.
  - Delete `agy-debug.flag` immediately after triage and never paste its contents into commits, PRs, or reports.

## Antigravity safety & testing conventions
- Prefer offline tests and fakes in `test/`. When a live Antigravity CLI probe is unavoidable, use `gemini-4-hydrogen` (low) to conserve quota.
- ACP security invariants: isolated overlay (`--cli_dir_name=spig-acp --include-default-customizations=false --sandbox`), mandatory `default` mode (fail-closed), and never log raw prompts or credentials in always-on logs or diagnostic outputs.
