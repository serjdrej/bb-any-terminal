# AnyTerminal (`bb-plugin-any-terminal`)

Cross-platform fork of [`inline-terminal` v0.1.2](https://github.com/kartollikaa/bb-plugins/tree/inline-terminal/v0.1.2/plugins/inline-terminal) (MIT, Dmitrii Maksimov) adding native Windows PowerShell support (`pwsh.exe` with automatic `powershell.exe` fallback) and placing the **Run** control inside the code block header.

## How it works

- `app.tsx` registers `experimental_codeFenceRenderer` for `bash`, `sh`, `shell`, `zsh`, `powershell`, `pwsh`, `ps1`, `console`, `shell-session`, and `terminal`. Each block renders as one card with **Run** / **Run again**, **Panel** (while running), and **Copy** right inside the block header, and opens an interactive xterm.js terminal inside the lower half of the same card.
- `lib/target.ts` detects the thread host's OS from BB SDK paths (`environment.path` → `threads.storageLocation().storageRootPath` → `hosts.directory().roots`) with per-host caching. On Windows, a single `sdk.hosts.pathsExist` probe resolves `pwsh.exe` across standard install locations (Program Files, preview, WindowsApps, scoop, chocolatey, `.dotnet\tools`) and falls back to `powershell.exe`.
- `lib/command.ts` builds:
  - **POSIX (macOS/Linux):** identical `/bin/sh -c` launcher with temporary rc shims for `zsh` (`ZDOTDIR`), `bash` (`--rcfile`), and `/bin/sh` (`ENV`), OSC 777 markers, EXIT/INT traps, and history recording.
  - **Windows:** `[shellExe, "-NoLogo", "-NoExit", "-EncodedCommand", utf16leBase64(bootstrap)]`. The user's command travels as UTF-8 base64 inside the bootstrap, runs dot-sourced via `. ([scriptblock]::Create(...)) | Out-Default` (preserving `cd`/vars/venvs/aliases, native `isTTY`, and flushing PowerShell's formatter), handles `$LASTEXITCODE` vs `$?` vs `throw` vs `exit N` vs Ctrl-C (`130`), and records history via `PSReadLine::AddToHistory`.
- Captured output between the `start` and `exit`/`aborted` OSC 777 markers is sent back to the thread via `sdk.threads.send` (`queue-if-active`, `visibility: "agent-only"`) with `[any-terminal]` prefix.

## Develop

```bash
npm install --include=dev
npm test
npm run typecheck
bb plugin build
```

## License

MIT — see [LICENSE](LICENSE). Based on `bb-plugin-inline-terminal` v0.1.2 by Dmitrii Maksimov.
