Execute commands suggested in assistant replies without leaving the thread, whether the thread runs on Windows, macOS, or Linux.

## What you get

- **Inline controls in code block headers:** adds **Run** / **Run again**, **Panel** (while running), and **Copy** directly inside the header of fenced blocks tagged `pwsh`, `powershell`, `ps1`, `bash`, `sh`, `shell`, `zsh`, `console`, `shell-session`, and `terminal`.
- **Automatic host shell detection:** launches `pwsh.exe` (PowerShell 7) on Windows with automatic fallback to `powershell.exe` (Windows PowerShell 5.1) when `pwsh` is not installed, or the user's interactive `zsh`, `bash`, or `/bin/sh` on macOS and Linux — with `$PROFILE` or shell rc files loaded.
- **Persistent interactive terminal:** opens an interactive xterm.js session directly inside the code block in the thread's workspace, styled with BB's active code theme. Answer prompts, interrupt with `Ctrl-C`, switch to the side terminal panel via **Panel**, and run follow-ups with `cd`, virtualenvs, aliases, and variables preserved.
- **Automatic agent handoff:** sends the command, exit code, and output back to the agent as hidden (`agent-only`) context once the block finishes, toggleable via the `autoSendResult` plugin setting.

## How it works

- Detects each thread host's OS through the BB App SDK (`threads.storageLocation`, thread/environment paths, and `hosts.directory`) and checks standard Windows `pwsh.exe` install paths with `hosts.pathsExist`.
- Runs explicit shell blocks verbatim (preserving here-docs and here-strings) and strips `$ ` / `% ` / `PS> ` prompts only in `console` and `shell-session` transcripts.
- Blocks incomplete (`unclosed`) fences from running if a reply was interrupted mid-block.

## Requirements

- Runs on Windows (`pwsh.exe` or `powershell.exe`) and macOS/Linux (`zsh`, `bash`, or `/bin/sh`) without external services or accounts.
- Individual command blocks are limited to ~15 KB on Windows and 10 KB on POSIX; save larger scripts to a file and run them.
- If `inline-terminal` is also installed, disable it or select `any-terminal` per language in **Settings -> Appearance -> Markdown**.
- Cross-platform fork of [inline-terminal](https://github.com/kartollikaa/bb-plugins) (MIT).
