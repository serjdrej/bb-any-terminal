Run shell code blocks directly inside chat on Windows (PowerShell 7 / Windows PowerShell) and macOS/Linux (`zsh`, `bash`, `sh`), and automatically hand the exit code and output back to the agent.

## What you get

- A **Run** button inside the header of every `pwsh`, `powershell`, `ps1`, `bash`, `sh`, `shell`, `zsh`, `console`, `shell-session`, and `terminal` block in agent replies.
- Automatic OS and shell detection for the thread's machine:
  - **Windows:** `pwsh.exe` (PowerShell 7) when installed, otherwise `powershell.exe` (Windows PowerShell 5.1), with your `$PROFILE` loaded.
  - **macOS / Linux:** your interactive `zsh`, `bash`, or `/bin/sh` with your rc files loaded.
- A live interactive terminal inside the same code block: answer prompts, press Ctrl-C (reports 130 and keeps the shell open), run follow-ups (`cd`, virtualenvs, aliases, and variables persist).
- Automatic hidden (`agent-only`) result handoff to the agent once the block finishes, toggleable in plugin settings.
