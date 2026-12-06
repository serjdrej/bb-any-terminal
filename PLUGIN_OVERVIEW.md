Execute commands suggested in assistant replies without leaving the thread, across Windows, macOS, and Linux hosts.

## What you get

- **Inline block controls & highlighting:** renders `pwsh`, `powershell`, `ps1`, `bash`, `sh`, `shell`, `zsh`, `console`, `shell-session`, and `terminal` fences with TextMate syntax highlighting matching BB's live code theme, non-selectable line numbers (toggleable via `showLineNumbers`), and **Run** / **Run again**, **Panel** (while running), **Wrap lines**, and **Copy** in one header.
- **Automatic host shell selection:** launches `pwsh.exe` (PowerShell 7) on Windows with automatic fallback to `powershell.exe` (Windows PowerShell 5.1), or interactive `zsh`, `bash`, or `/bin/sh` on macOS and Linux — with `$PROFILE` or shell rc files loaded.
- **Persistent interactive terminal:** opens an xterm.js session inside the code block in the thread's workspace, matching BB's active code theme and ANSI palette. Answer prompts, send `Ctrl-C`, switch to the side terminal panel via **Panel**, and run follow-ups with `cd`, virtualenvs, aliases, and variables kept intact.
- **Hidden agent handoff:** sends the command, exit code, and output back to the agent as `agent-only` context once the block finishes (toggleable via `autoSendResult`).

## How it works

- Detects each thread host's OS through the BB App SDK and checks standard Windows `pwsh.exe` install paths with `hosts.pathsExist`.
- Runs explicit shell blocks verbatim (preserving here-docs and here-strings), strips `$ ` / `% ` / `PS> ` prompts only in `console` and `shell-session` transcripts, and keeps **Run** disabled on incomplete (`unclosed`) fences.

## Requirements

- Works on Windows (`pwsh.exe` or `powershell.exe`) and macOS/Linux (`zsh`, `bash`, or `/bin/sh`); no external services or accounts needed.
- Command blocks are limited to ~15 KB on Windows and 10 KB on POSIX.
- If `inline-terminal` is installed, disable it or pick `any-terminal` in **Settings -> Appearance -> Markdown**.
- Cross-platform fork of [inline-terminal](https://github.com/kartollikaa/bb-plugins) (MIT).
