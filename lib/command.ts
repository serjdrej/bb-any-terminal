export const SHELL_LANGUAGES = [
  "bash",
  "sh",
  "shell",
  "zsh",
  "powershell",
  "pwsh",
  "ps1",
  "console",
  "shell-session",
  "terminal",
] as const;

export type ShellLanguage = (typeof SHELL_LANGUAGES)[number];

export type ShellTarget =
  | { kind: "posix" }
  | { kind: "windows"; shell: string };

const POWERSHELL_LANGUAGES = new Set<string>(["powershell", "pwsh", "ps1"]);
const PROMPT = /^\s*[$%]\s+/;
const PS_PROMPT = /^\s*PS(?:\s+[^>\r\n]*)?>\s+/;

/**
 * Turns a fence body into the text to run. Transcript-style blocks
 * (`$ cmd` or `PS C:\...> cmd` followed by output) keep only the prompted lines.
 * Explicit PowerShell blocks skip `$ ` stripping so here-strings stay intact.
 */
export function commandFromFence(code: string, language?: string): string {
  const lines = code.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  const lang = language?.toLowerCase();
  if (lang === undefined || !POWERSHELL_LANGUAGES.has(lang)) {
    const prompted = lines.filter((line) => PROMPT.test(line));
    if (prompted.length > 0) {
      return prompted.map((line) => line.replace(PROMPT, "")).join("\n").trim();
    }
    const psPrompted = lines.filter((line) => PS_PROMPT.test(line));
    if (psPrompted.length > 0) {
      return psPrompted.map((line) => line.replace(PS_PROMPT, "")).join("\n").trim();
    }
  }
  return lines.join("\n").trim();
}

export function terminalTitle(command: string): string {
  const firstLine = command.split("\n")[0] ?? "";
  return firstLine.length > 40 ? `${firstLine.slice(0, 39)}…` : firstLine || "Shell";
}

/** FNV-1a; distinguishes fences that share a message id and per-language index. */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export const EXIT_OSC = 777;
const OSC_PREFIX = "bb-any-terminal;";
const NONCE_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_WINDOWS_CMDLINE = 32_000;

export type WrapperSignal =
  | { kind: "start" }
  | { kind: "exit"; code: number }
  | { kind: "aborted" };

/** Decodes this run's OSC 777 markers; output that merely prints a marker lacks the nonce. */
export function parseWrapperOsc(data: string, nonce: string): WrapperSignal | null {
  const prefix = `${OSC_PREFIX}${nonce};`;
  if (!data.startsWith(prefix)) return null;
  const rest = data.slice(prefix.length);
  if (rest === "start") return { kind: "start" };
  if (rest === "aborted") return { kind: "aborted" };
  const match = /^exit;(-?\d+)$/.exec(rest);
  if (match === null) return null;
  const code = Number(match[1]);
  return Number.isSafeInteger(code) ? { kind: "exit", code } : null;
}

export function newNonce(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/** Sourced inside the interactive POSIX shell, so `cd`, venvs, aliases and history stay in the session. */
const RUN_SH = String.raw`__it_osc() { printf '\033]777;bb-any-terminal;%s;%s\007' "$INLINE_TERMINAL_NONCE" "$1"; }
__it_finish() {
  __it_osc "exit;$1"
  trap - INT EXIT
  rm -rf "$INLINE_TERMINAL_DIR"
  if [ -n "$ZSH_VERSION" ]; then print -s -- "$INLINE_TERMINAL_CMD"; elif [ -n "$BASH_VERSION" ]; then history -s -- "$INLINE_TERMINAL_CMD"; fi
  [ "$ENV" = "$INLINE_TERMINAL_DIR/run.sh" ] && unset ENV
  unset INLINE_TERMINAL_CMD INLINE_TERMINAL_NONCE INLINE_TERMINAL_DIR INLINE_TERMINAL_USER_ZDOTDIR
}
printf '\033[2m$ %s\033[0m\n' "$INLINE_TERMINAL_CMD"
__it_osc start
trap '__it_finish "$?"' EXIT
trap '__it_finish 130; unset -f __it_osc __it_finish; return 130' INT
eval "$INLINE_TERMINAL_CMD"
__it_finish "$?"
unset -f __it_osc __it_finish`;

/** zsh reads every startup file from ZDOTDIR; each shim loads the user's own file of that name. */
const zshShim = (file: string) => String.raw`ZDOTDIR="$INLINE_TERMINAL_USER_ZDOTDIR"
[ -f "$ZDOTDIR/${file}" ] && . "$ZDOTDIR/${file}"
if [ -n "$ZDOTDIR" ]; then INLINE_TERMINAL_USER_ZDOTDIR="$ZDOTDIR"; else INLINE_TERMINAL_USER_ZDOTDIR="$HOME"; fi
ZDOTDIR="$INLINE_TERMINAL_DIR"`;

const ZSHRC = String.raw`ZDOTDIR="$INLINE_TERMINAL_USER_ZDOTDIR"
[ -f "$ZDOTDIR/.zshrc" ] && . "$ZDOTDIR/.zshrc"
[ "$ZDOTDIR" = "$HOME" ] && unset ZDOTDIR
. "$INLINE_TERMINAL_DIR/run.sh"`;

const BASHRC = String.raw`[ -f /etc/profile ] && . /etc/profile
if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
elif [ -f "$HOME/.bash_login" ]; then . "$HOME/.bash_login"
elif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"
elif [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"
fi
. "$INLINE_TERMINAL_DIR/run.sh"`;

const LAUNCH = String.raw`t="$TMPDIR"; [ -n "$t" ] || t=/tmp
d=$(mktemp -d "$t/inline-terminal.XXXXXX") || exit 1
export INLINE_TERMINAL_CMD="$1" INLINE_TERMINAL_NONCE="$2" INLINE_TERMINAL_DIR="$d"
cat > "$d/run.sh" <<'IT_EOF'
${RUN_SH}
IT_EOF
case "$SHELL" in
*/zsh)
  cat > "$d/.zshenv" <<'IT_EOF'
${zshShim(".zshenv")}
IT_EOF
  cat > "$d/.zprofile" <<'IT_EOF'
${zshShim(".zprofile")}
IT_EOF
  cat > "$d/.zshrc" <<'IT_EOF'
${ZSHRC}
IT_EOF
  if [ -n "$ZDOTDIR" ]; then INLINE_TERMINAL_USER_ZDOTDIR="$ZDOTDIR"; else INLINE_TERMINAL_USER_ZDOTDIR="$HOME"; fi
  export INLINE_TERMINAL_USER_ZDOTDIR ZDOTDIR="$d"
  exec "$SHELL" -il ;;
*/bash)
  cat > "$d/bashrc" <<'IT_EOF'
${BASHRC}
IT_EOF
  exec "$SHELL" --rcfile "$d/bashrc" -i ;;
*)
  export ENV="$d/run.sh"
  exec /bin/sh -i ;;
esac`;

/**
 * Builds the PowerShell bootstrap executed via `-NoLogo -NoExit -EncodedCommand`.
 * - Compatible with PowerShell 7+ (`pwsh.exe`) and Windows PowerShell 5.1 (`powershell.exe`).
 * - Command travels as UTF-8 base64, avoiding ASCII and Unicode quote breakouts.
 * - Dot-sourcing `. $__it_sb | Out-Default` keeps `cd`/vars/venvs/aliases, preserves native `isTTY`,
 *   and flushes PowerShell's formatter before `finally`.
 * - Short ConPTY sleeps let the screen buffer flush before out-of-band OSC 777 markers.
 * - Abrupt unwinds (Ctrl-C or `exit N`) emit `aborted` so the UI distinguishes live Ctrl-C (130)
 *   from process exit (`out.exitCode`).
 */
export function buildWindowsBootstrap(command: string, nonce: string): string {
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error("Invalid nonce");
  }
  const commandB64 = encodeBase64(command);
  return [
    "$__it_esc = [char]27",
    "$__it_bel = [char]7",
    `$__it_cmd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${commandB64}'))`,
    "$__it_code = $null",
    "$__it_ok = $null",
    "$global:LASTEXITCODE = $null",
    "Write-Host ($__it_esc + '[2m$ ' + $__it_cmd + $__it_esc + '[0m')",
    "[System.Threading.Thread]::Sleep(60)",
    `Write-Host -NoNewline ($__it_esc + ']${EXIT_OSC};${OSC_PREFIX}${nonce};start' + $__it_bel)`,
    "try {",
    "  $__it_sb = [scriptblock]::Create($__it_cmd + \"`n`$__it_ok = `$?\")",
    "  . $__it_sb | Out-Default",
    "  if ($__it_ok -eq $false) {",
    "    $__it_code = if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } else { 1 }",
    "  } elseif ($__it_ok -eq $true) {",
    "    $__it_code = 0",
    "  } else {",
    "    $__it_code = if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } else { 0 }",
    "  }",
    "} catch {",
    "  $_ | Out-Default",
    "  $__it_code = if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } else { 1 }",
    "} finally {",
    "  [System.Threading.Thread]::Sleep(60)",
    "  if ($null -ne $__it_code) {",
    `    Write-Host -NoNewline ($__it_esc + ']${EXIT_OSC};${OSC_PREFIX}${nonce};exit;' + $__it_code + $__it_bel)`,
    "  } else {",
    `    Write-Host -NoNewline ($__it_esc + ']${EXIT_OSC};${OSC_PREFIX}${nonce};aborted' + $__it_bel)`,
    "  }",
    "  try {",
    "    if (-not (Get-Module PSReadLine)) { Import-Module PSReadLine -ErrorAction SilentlyContinue }",
    "    $__it_rl = 'Microsoft.PowerShell.PSConsoleReadLine' -as [type]",
    "    if ($null -ne $__it_rl) { $__it_rl::AddToHistory($__it_cmd) }",
    "  } catch {}",
    "  Remove-Variable -Name __it_* -ErrorAction SilentlyContinue",
    "}",
  ].join("\n");
}

/**
 * Returns the platform-appropriate argv to launch an interactive shell and run `command`.
 * POSIX passes command and nonce as argv; Windows encodes the bootstrap into `-EncodedCommand`.
 */
export function wrapperArgv(
  command: string,
  nonce: string,
  target: ShellTarget = { kind: "posix" },
): string[] {
  if (target.kind === "windows") {
    const bootstrap = buildWindowsBootstrap(command, nonce);
    const encoded = encodeUtf16LeBase64(bootstrap);
    if (target.shell.length + encoded.length + 64 > MAX_WINDOWS_CMDLINE) {
      throw new Error(
        "Command is too long for Windows PowerShell -EncodedCommand (limit ~8 KB). Save it to a script file and run it instead.",
      );
    }
    return [target.shell, "-NoLogo", "-NoExit", "-EncodedCommand", encoded];
  }
  return ["/bin/sh", "-c", LAUNCH, "inline-terminal", command, nonce];
}

const MAX_OUTPUT_CHARS = 20_000;

/** A fence longer than any backtick run inside, so quoted output can never close it early. */
function fenced(body: string, info = ""): string {
  const longestRun = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}${info}\n${body}\n${fence}`;
}

/** The agent-only context posted to the thread; nothing of it is shown in the chat. */
export function resultMessage(
  command: string,
  exitCode: number,
  output: string,
  fenceLanguage = "sh",
): string {
  const trimmed = output.replace(/\s+$/, "");
  const clipped =
    trimmed.length > MAX_OUTPUT_CHARS
      ? `[… first ${trimmed.length - MAX_OUTPUT_CHARS} chars omitted]\n${trimmed.slice(-MAX_OUTPUT_CHARS)}`
      : trimmed;
  return [
    "[any-terminal] The user ran your shell code block in AnyTerminal (this thread's workspace). Reply to the result.",
    "Command:",
    fenced(command, fenceLanguage),
    `Exit code: ${exitCode}`,
    "Output:",
    fenced(clipped === "" ? "(no output)" : clipped),
  ].join("\n");
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function encodeBase64(text: string): string {
  return encodeBytesBase64(new TextEncoder().encode(text));
}

export function encodeUtf16LeBase64(text: string): string {
  const bytes = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const codeUnit = text.charCodeAt(i);
    bytes[i * 2] = codeUnit & 0xff;
    bytes[i * 2 + 1] = codeUnit >>> 8;
  }
  return encodeBytesBase64(bytes);
}

export function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Windows ConPTY repaints the full console height on resize by writing runs of
 * `\r\n\x1b[K` blank padding lines before moving the cursor back up (`\x1b[row;colH`).
 * When a terminal is resized taller (e.g. 60 rows in the side panel) while also shown in
 * a compact inline viewport (14 rows), those padding lines overflow into scrollback as
 * empty black screens. Replacing trailing padding runs with `\x1b[J` (Erase to End of
 * Display) preserves screen clearing with zero spurious blank scrollback lines.
 */
export function sanitizeConPtyRepaint(text: string): string {
  return text.replace(/(?:\r\n\x1b\[K){2,}(?=\x1b\[(?:\d+;\d+)?H)/g, "\x1b[J");
}
