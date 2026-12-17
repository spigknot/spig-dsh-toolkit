# Native sidebar fixture (`search-native-sidebar.test.mjs`)

Integration test that types into the REAL installed sidebar search and proves
the plugin never drives the native wire.

## Toolkit stack modes (`search-client-stack.test.mjs`)

The separate stack test uses this page with `client-stack.js`. By default it loads the six source scripts. Set `SPIG_SEARCH_BUNDLE=1` for a separate run using only the public Toolkit entry in `lib/client.js` instead. The loader keeps the WorkspaceBrowser and Toolkit registrations separate. Both modes check that Enter during IME composition is left untouched and that the following normal Enter triggers exactly one content scan. RPC replies and shell services are synthetic.

This does not replace `search-browser.e2e.test.mjs`: its direct production modules provide access to internal navigation and failure probes that the public entry does not expose.

## What is REAL (production code, unmodified, loaded verbatim)

| Piece | Source | How it is loaded |
|---|---|---|
| `WorkspaceBrowser` component (controlled search input, 250 ms debounce effect, Escape-clear, abort-on-unmount, local + remote merge) | `@deepseek-ai/dsh-client-ui-workspace@0.2.2-rc.5`, `lib/client.js` (compiled bundle, read straight out of the installed `app.asar`, SHA-256 pinned in the test) | `window.__ModuleLoader__.load` capture + `require` shim in the fixture page |
| Search wire contract (`searchSessions(query, signal)`, `{items, hasMore}`, `searchResultLimit`) | Same bundle (`browserInjected`, also real) | Returned by the real `inject()` factory captured from the real `slots.register` call |
| English locale labels incl. placeholder `Search session names` | Same bundle (`ctx.locale.register` capture, `workspace` namespace) | Real `t()` built from the captured dictionary |
| React 19.2.7 + ReactDOM 19.2.7 + scheduler 0.27.0 | npm cache (offline `npm install --offline` into `$TEMP\spig-react-pin`, never in the repo) | Classic CJS scripts with a minimal `require`/`process` shim |
| Real headless Chrome, real DOM, real timers (virtual-time budget) | Local install | `chrome --headless=new --dump-dom` |
| The plugin's `src/client/search-global.js` (plugin-ON phase) | This repo, verbatim file | Classic script include |
| `deriveSearchResults` merge semantics the scenario relies on (local title matches lead; content-only rows keep backend order) | Same installed bundle (compiled `tree.ts` inside `lib/client.js`) | Exercised through the real rendered component, not copied |

## What is harness-owned (documented seams, NOT the component under test)

| Piece | Why it is a stub |
|---|---|
| `require`/`process`/`__ModuleLoader__` shims | Browser has no CJS loader; maps `react`, `react/jsx-runtime`, `scheduler` to the real packages |
| `@deepseek-ai/dsh-client-ui-primitives` (icons, Tooltip, Menu, Modal, …) | Visual shell around the search region; structural entries pass children through, icons render nothing |
| `@deepseek-ai/dsh-client-store` (`createSnapshotStore`, `defineStore`) | Minimal functional store (getSnapshot/subscribe/set + bound mutating actions); the viewing-store init shape and action bodies come from the real bundle |
| `@deepseek-ai/cordis` (`Service` base class) | Type-level host base; `UiWorkspaceService` itself is the real bundled class |
| `ctx` (`sessions`, `workspaces`, `remote`, `slots`, `locale`, `on`, `effect`, `shortcuts`, `contextMenus`, `remoteAccess`) | The shell side of the slot contract; `sessions.search` is the instrumented spy, snapshots are fixed fixtures |
| Shell hooks (`useSessions`, `useWorkspaces`, `useSessionStatus`, `usePanelInfo`, `useStore`, …) | Thin selectors over the fixed snapshots / the real viewing store instance |
| `renderSlot` / `renderFactorySlot` / context-menu hooks | Row/menu occupants are out of scope; they render nothing |
| Scenario driver (typing, Escape, waits, result JSON) | Drives the real inputs; asserts only observable behavior |

## Reproducible setup (no pre-existing cache required)

The React pin lives OUTSIDE the repo and is configurable:

- Default: `%TEMP%\spig-react-pin` (override with `SPIG_REACT_PIN_DIR`).
- Chrome: `SPIG_CHROME_BIN`, default
  `C:\Program Files\Google\Chrome\Application\chrome.exe`.

Populate the pin once (needs the registry; afterwards runs offline):

```powershell
$pin = $env:SPIG_REACT_PIN_DIR ?? (Join-Path $env:TEMP 'spig-react-pin')
New-Item -ItemType Directory -Force $pin | Out-Null
Push-Location $pin
npm init -y
npm install --no-save --no-audit --no-fund react@19.2.7 react-dom@19.2.7 scheduler@0.27.0
Pop-Location
```

Gating:

- No DSH runtime (`DSH_INSTALL_DIR`/`DSH_NODE_EXECUTABLE` absent, e.g. a
  distro CI): the test SKIPS, following `scripts/strict-integration.mjs`.
- DSH present but Chrome or the React pin missing: hard error in strict
  mode (`DSH_STRICT_INTEGRATION=1`), skip otherwise.
- Chrome always runs with an exclusive `--user-data-dir` under a fresh
  mkdtemp (never the user's profile) plus `--headless=new`,
  `--allow-file-access-from-files` (fixture-only file reads) and a virtual
  time budget; no network, no server, no live profile.

## Contract with the other search suites

- `search-global.*` covers the plugin's own panel (typing debounce, submit, rows).
- `accept/*` covers global → in-session handoff.
- This suite covers ONLY: (1) with the plugin mounted, typing fires
  zero native `searchSessions` calls even after the debounce elapses;
  (2) with the plugin disposed, the native input + native 250 ms debounce
  effect work again (one call, sanitized query, Escape aborts with no refire).
