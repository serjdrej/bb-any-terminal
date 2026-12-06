# AnyTerminal (`bb-any-terminal`)

Cross-platform fork of [`inline-terminal` v0.1.2](https://github.com/kartollikaa/bb-plugins/tree/inline-terminal/v0.1.2/plugins/inline-terminal) (MIT, Dmitrii Maksimov) adding native Windows PowerShell support (`pwsh.exe` with automatic `powershell.exe` fallback) and placing the **Run** control inside the code block header.

## Install

From GitHub:

```bash
bb plugin install https://github.com/serjdrej/bb-any-terminal
```

Or from a local checkout:

```bash
git clone https://github.com/serjdrej/bb-any-terminal.git
cd bb-any-terminal
npm install --include=dev
bb plugin build
bb plugin install /path/to/bb-any-terminal
```

> If `inline-terminal` is installed, disable it (`bb plugin disable inline-terminal`) so both plugins don't claim the same shell code-fence languages.

## How it works

- `app.tsx` registers `experimental_codeFenceRenderer` for `bash`, `sh`, `shell`, `zsh`, `powershell`, `pwsh`, `ps1`, `console`, `shell-session`, and `terminal`. Each block renders as one card with **Run** / **Run again** (enabled only once `status === "closed"`), **Panel** (while running), **Wrap lines**, and **Copy** in a single header, and opens an interactive xterm.js terminal inside the lower half of the same card.
- `lib/highlight.ts` renders syntax-highlighted shell, PowerShell, and transcript (`console`/`shell-session`) blocks synchronously via Shiki (`@shikijs/core` + `@shikijs/engine-javascript` + `shellscript`/`powershell` grammars) using BB's live VS Code `tokenColors` from `experimental_useCodeTheme()`, with a non-selectable line-number gutter (toggleable via `showLineNumbers`, default `true`).
- `lib/theme.ts` maps BB's live VS Code code theme from `experimental_useCodeTheme()` (including the 16-color ANSI palette and editor surface colors) directly into xterm.js and the highlighted code block.
- `lib/target.ts` detects the thread host's OS from BB SDK paths (`threads.storageLocation()` → thread/environment → `hosts.directory().roots`) with extended-length path normalization, per-host caching, and concurrent probe deduplication (without caching transient transport errors). On Windows, `sdk.hosts.pathsExist` resolves `pwsh.exe` across standard install locations (Program Files, preview, WindowsApps, scoop, chocolatey, `.dotnet\tools`) and falls back to `powershell.exe`.
- `lib/command.ts` builds:
  - **POSIX (macOS/Linux):** `/bin/sh -c` launcher with temporary rc shims for `zsh` (`ZDOTDIR`), `bash` (`--rcfile`), and `/bin/sh` (`ENV`), non-exported wrapper variables (so child processes never inherit the per-run nonce), `set -eu`-safe cleanup, function-scoped `eval` (handling `return N`), prior EXIT/INT trap restoration, OSC 777 markers, and history recording.
  - **Windows:** `[shellExe, "-NoLogo", "-NoExit", "-Command", ...]` passing the UTF-8 Base64 bootstrap in `<= 7,000`-char chunks (respecting BB's `<= 10,000`-char per-argv schema limit while using only quote/metacharacter-safe ASCII) via `Microsoft.PowerShell.Utility\Invoke-Expression`. The user's command travels as UTF-8 base64 inside the bootstrap, runs top-level AST statements sequentially dot-sourced through `| Out-Default` (preserving `cd`/vars/venvs/aliases, native `isTTY`, `using namespace`, named `begin`/`process`/`end`/`param` blocks, and flushing `Format-Table` before `exit`/`throw`), distinguishes native exit codes via runtime boxed `$global:LASTEXITCODE` identity vs cmdlet/nested errors vs `throw` vs `return`/`continue`/`break`, separates `exit N` from Ctrl-C (`130`) via a one-shot `Function:\prompt` hook that preserves custom prompts (Starship, Oh-My-Posh), preserves colliding variables, and records `PSReadLine` history best-effort.
  - **ConPTY stream sanitizer (`ConPtySanitizer`):** tracks alternate screen across chunk boundaries so TUI apps pass through untouched while collapsing multi-row ConPTY blank resize padding on the normal screen.
- `lib/session.ts` manages keyed exclusive launch locking, resilient `sessionStorage` + in-memory storage with session subscriptions, confirmed result delivery with retry/dedup (`sdk.threads.send` with `queue-if-active`, `visibility: "agent-only"`), replay/Panel input suppression, Panel size handoff/restore, and exponential-backoff output polling.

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
