import type { ITheme } from "@xterm/xterm";

export interface CodeThemeTokenRuleLike {
  readonly scope?: string | readonly string[];
  readonly settings: {
    readonly foreground?: string;
    readonly background?: string;
    readonly fontStyle?: string;
  };
}

export interface CodeThemeDataLike {
  readonly name: string;
  readonly type: "dark" | "light";
  readonly fg: string;
  readonly bg: string;
  readonly colors: Readonly<Record<string, string>>;
  readonly tokenColors?: readonly CodeThemeTokenRuleLike[];
}

export interface CodeThemeStateLike {
  readonly mode: "dark" | "light";
  readonly name: string;
  readonly theme: CodeThemeDataLike | null;
}

export interface CodeSurfaceColors {
  readonly background: string;
  readonly foreground: string;
  readonly lineNumberForeground?: string;
}

function isTransparentCssColor(value: string): boolean {
  const s = value.trim().toLowerCase();
  if (s === "" || s === "transparent") return true;
  if (/^#[0-9a-f]{4}$/.test(s) && s[4] === "0") return true;
  if (/^#[0-9a-f]{8}$/.test(s) && s.slice(7, 9) === "00") return true;
  if (/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0+)?\s*\)$/.test(s)) return true;
  return false;
}

function pickOpaqueColor(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed !== "" && !isTransparentCssColor(trimmed)) return trimmed;
  }
  return undefined;
}

function pickColor(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}

/**
 * Maps BB's resolved VS Code code theme document (`experimental_useCodeTheme()`)
 * into a full xterm.js `ITheme`, including the 16-color ANSI terminal palette.
 */
export function xtermThemeFromCodeTheme(
  codeTheme: CodeThemeDataLike,
  fallback?: { background?: string; foreground?: string },
): ITheme {
  const c = codeTheme.colors ?? {};
  const isLight = codeTheme.type === "light";
  const background =
    pickOpaqueColor(
      c["terminal.background"],
      c["editor.background"],
      codeTheme.bg,
      fallback?.background,
    ) ?? (isLight ? "#ffffff" : "#111111");
  const foreground =
    pickOpaqueColor(
      c["terminal.foreground"],
      c["editor.foreground"],
      codeTheme.fg,
      fallback?.foreground,
    ) ?? (isLight ? "#111111" : "#eeeeee");
  const cursor =
    pickOpaqueColor(c["terminalCursor.foreground"], c["editorCursor.foreground"], foreground) ??
    foreground;
  const cursorAccent = pickOpaqueColor(c["terminalCursor.background"], background);
  const selectionBackground =
    pickColor(
      c["terminal.selectionBackground"],
      c["editor.selectionBackground"],
      "rgba(128, 128, 128, 0.35)",
    ) ?? "rgba(128, 128, 128, 0.35)";

  const theme: ITheme = {
    background,
    foreground,
    cursor,
    ...(cursorAccent !== undefined ? { cursorAccent } : {}),
    selectionBackground,
  };

  type AnsiThemeKey =
    | "black"
    | "red"
    | "green"
    | "yellow"
    | "blue"
    | "magenta"
    | "cyan"
    | "white"
    | "brightBlack"
    | "brightRed"
    | "brightGreen"
    | "brightYellow"
    | "brightBlue"
    | "brightMagenta"
    | "brightCyan"
    | "brightWhite";

  const ansiMap: ReadonlyArray<readonly [AnsiThemeKey, string]> = [
    ["black", "terminal.ansiBlack"],
    ["red", "terminal.ansiRed"],
    ["green", "terminal.ansiGreen"],
    ["yellow", "terminal.ansiYellow"],
    ["blue", "terminal.ansiBlue"],
    ["magenta", "terminal.ansiMagenta"],
    ["cyan", "terminal.ansiCyan"],
    ["white", "terminal.ansiWhite"],
    ["brightBlack", "terminal.ansiBrightBlack"],
    ["brightRed", "terminal.ansiBrightRed"],
    ["brightGreen", "terminal.ansiBrightGreen"],
    ["brightYellow", "terminal.ansiBrightYellow"],
    ["brightBlue", "terminal.ansiBrightBlue"],
    ["brightMagenta", "terminal.ansiBrightMagenta"],
    ["brightCyan", "terminal.ansiBrightCyan"],
    ["brightWhite", "terminal.ansiBrightWhite"],
  ];

  for (const [xtermKey, vscodeKey] of ansiMap) {
    const color = pickOpaqueColor(c[vscodeKey]);
    if (color !== undefined) {
      theme[xtermKey] = color;
    }
  }

  return theme;
}

/**
 * Resolves surface colors for the highlighted code block from BB's live VS Code code theme.
 */
export function codeSurfaceColorsFromCodeTheme(codeTheme: CodeThemeStateLike): CodeSurfaceColors {
  const theme = codeTheme.theme;
  const isLight = (theme?.type ?? codeTheme.mode) === "light";
  const c = theme?.colors ?? {};
  const background =
    pickOpaqueColor(c["editor.background"], theme?.bg) ?? (isLight ? "#ffffff" : "#111111");
  const foreground =
    pickOpaqueColor(c["editor.foreground"], theme?.fg) ?? (isLight ? "#111111" : "#eeeeee");
  const lineNumberForeground = pickOpaqueColor(c["editorLineNumber.foreground"]);
  return {
    background,
    foreground,
    ...(lineNumberForeground !== undefined ? { lineNumberForeground } : {}),
  };
}
