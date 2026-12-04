# AnyTerminal (`bb-plugin-any-terminal`)

Cross-platform fork of [`inline-terminal` v0.1.2](https://github.com/kartollikaa/bb-plugins/tree/inline-terminal/v0.1.2/plugins/inline-terminal) (MIT, Dmitrii Maksimov) adding native Windows PowerShell support (`pwsh.exe` with automatic `powershell.exe` fallback) and placing the **Run** control inside the code block header.

## How it works

- `app.tsx` registers `experimental_codeFenceRenderer` for `bash`, `sh`, `shell`, `zsh`, `powershell`, `pwsh`, `ps1`, `console`, `shell-session`, and `terminal`. Each block renders as one card with **Run** / **Run again**, **Panel** (while running), and **Copy** right inside the block header, and opens an interactive xterm.js terminal inside the lower half of the same card.
- `lib/target.ts` detects the thread host's OS from BB SDK paths (`threads.storageLocation()` → thread/environment → `hosts.directory().roots`) with extended-length path normalization, per-host caching, and concurrent probe deduplication (without caching transient transport errors). On Windows, `sdk.hosts.pathsExist` resolves `pwsh.exe` across standard install locations (Program Files, preview, WindowsApps, scoop, chocolatey, `.dotnet\tools`) and falls back to `powershell.exe`.
- `lib/command.ts` builds:
  - **POSIX (macOS/Linux):** `/bin/sh -c` launcher with temporary rc shims for `zsh` (`ZDOTDIR`), `bash` (`--rcfile`), and `/bin/sh` (`ENV`), non-exported wrapper variables (so child processes never inherit the per-run nonce), function-scoped `eval` (handling `return N`), prior EXIT/INT trap restoration, OSC 777 markers, and history recording.
  - **Windows:** `[shellExe, "-NoLogo", "-NoExit", "-EncodedCommand", utf16leBase64(bootstrap)]`. The user's command travels as UTF-8 base64 inside the bootstrap, runs top-level AST statements sequentially dot-sourced through `| Out-Default` (preserving `cd`/vars/venvs/aliases, native `isTTY`, and flushing `Format-Table` before `exit`/`throw`), distinguishes native exit codes vs cmdlet/nested errors vs `throw` vs `return`, separates `exit N` from Ctrl-C (`130`) via a one-shot `global:prompt` hook, preserves colliding variables, and records `PSReadLine` history best-effort.
  - **ConPTY stream sanitizer (`ConPtySanitizer`):** tracks alternate screen across chunk boundaries so TUI apps pass through untouched while collapsing multi-row ConPTY blank resize padding on the normal screen.
- `lib/session.ts` manages exclusive launch locking, resilient `sessionStorage` + in-memory storage, confirmed result delivery with retry/dedup (`sdk.threads.send` with `queue-if-active`, `visibility: "agent-only"`), replay/Panel input suppression, Panel size handoff/restore, and exponential-backoff output polling.

## Develop

```bash
npm install --include=dev
npm test
npm run typecheck
bb plugin types --check
bb plugin build
```

## License

MIT — see [LICENSE](LICENSE). Based on `bb-plugin-inline-terminal` v0.1.2 by Dmitrii Maksimov.
