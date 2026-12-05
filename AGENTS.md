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
