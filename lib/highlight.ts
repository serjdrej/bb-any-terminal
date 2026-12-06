import { createHighlighterCoreSync, type HighlighterCore, type ThemedToken, type ThemeRegistrationRaw } from "@shikijs/core";
import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";
import powershell from "@shikijs/langs/powershell";
import shellscript from "@shikijs/langs/shellscript";
import { hashText } from "./command.ts";
import { codeSurfaceColorsFromCodeTheme, type CodeThemeDataLike, type CodeThemeStateLike } from "./theme.ts";

export interface HighlightToken {
  readonly content: string;
  readonly color?: string;
  readonly fontStyle?: number;
  readonly muted?: boolean;
}

export interface HighlightResult {
  readonly lines: readonly (readonly HighlightToken[])[];
  readonly background: string;
  readonly foreground: string;
  readonly lineNumberForeground?: string;
}

export type HighlightMode = "shellscript" | "powershell" | "transcript";

export const MAX_HIGHLIGHT_CHARS = 50_000;
const MAX_CACHED_THEMES = 16;

const POSIX_PROMPT_LINE = /^(\s*[$%]\s+)(.*)$/;
const PS_PROMPT_LINE = /^(\s*PS(?:\s+[^>\r\n]*)?>\s+)(.*)$/;

/** Normalizes line endings and trims at most one trailing newline so display has no stray blank row. */
export function normalizeDisplayCode(code: string): string {
  const normalized = code.replace(/\r\n?/g, "\n");
  return normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
}

export function resolveHighlightMode(language: string): HighlightMode {
  switch (language.toLowerCase()) {
    case "powershell":
    case "pwsh":
    case "ps1":
      return "powershell";
    case "console":
    case "shell-session":
      return "transcript";
    default:
      return "shellscript";
  }
}

/** Deterministic key representing a resolved BB code theme (including custom tokenColors edits). */
export function codeThemeSignature(theme: CodeThemeDataLike | null): string | null {
  if (theme === null) return null;
  const c = theme.colors ?? {};
  const tokenHash = hashText(JSON.stringify(theme.tokenColors ?? []));
  return `bb-${hashText(
    `${theme.name}|${theme.type}|${theme.fg}|${theme.bg}|${c["editor.background"] ?? ""}|${c["editor.foreground"] ?? ""}|${tokenHash}`,
  )}`;
}

function toShikiTheme(theme: CodeThemeDataLike, themeId: string): ThemeRegistrationRaw {
  const tokenColors = (theme.tokenColors ?? []).map((rule) => ({
    ...(rule.scope !== undefined
      ? { scope: typeof rule.scope === "string" ? rule.scope : [...rule.scope] }
      : {}),
    settings: { ...rule.settings },
  }));
  return {
    name: themeId,
    type: theme.type,
    fg: theme.fg,
    bg: theme.bg,
    colors: { ...(theme.colors ?? {}) },
    settings: tokenColors,
    tokenColors,
  };
}

let sharedHighlighter: HighlighterCore | null = null;
const loadedThemes = new Set<string>();

function createSharedHighlighter(): HighlighterCore {
  return createHighlighterCoreSync({
    langs: [shellscript, powershell],
    themes: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
}

function ensureThemeLoaded(theme: CodeThemeDataLike): { highlighter: HighlighterCore; themeId: string } {
  const themeId = codeThemeSignature(theme)!;
  if (sharedHighlighter === null) {
    sharedHighlighter = createSharedHighlighter();
  }
  if (!loadedThemes.has(themeId)) {
    if (loadedThemes.size >= MAX_CACHED_THEMES) {
      sharedHighlighter.dispose();
      loadedThemes.clear();
      sharedHighlighter = createSharedHighlighter();
    }
    sharedHighlighter.loadThemeSync(toShikiTheme(theme, themeId));
    loadedThemes.add(themeId);
  }
  return { highlighter: sharedHighlighter, themeId };
}

function mapShikiTokens(tokens: readonly ThemedToken[]): HighlightToken[] {
  return tokens.map((token) => ({
    content: token.content,
    ...(token.color !== undefined ? { color: token.color } : {}),
    ...(token.fontStyle !== undefined && token.fontStyle > 0 ? { fontStyle: token.fontStyle } : {}),
  }));
}

function plainLinesFromText(displayCode: string): HighlightToken[][] {
  return displayCode.split("\n").map((line) => (line === "" ? [] : [{ content: line }]));
}

function highlightTranscript(
  displayCode: string,
  highlighter: HighlighterCore,
  themeId: string,
): HighlightToken[][] {
  const rawLines = displayCode.split("\n");
  const hasPrompts = rawLines.some((line) => POSIX_PROMPT_LINE.test(line) || PS_PROMPT_LINE.test(line));
  if (!hasPrompts) {
    return highlighter.codeToTokens(displayCode, { lang: "shellscript", theme: themeId }).tokens.map(mapShikiTokens);
  }
  return rawLines.map((line) => {
    const psMatch = PS_PROMPT_LINE.exec(line);
    if (psMatch !== null) {
      const prompt = psMatch[1]!;
      const body = psMatch[2]!;
      const bodyTokens =
        body === ""
          ? []
          : mapShikiTokens(highlighter.codeToTokens(body, { lang: "powershell", theme: themeId }).tokens[0] ?? []);
      return [{ content: prompt, muted: true }, ...bodyTokens];
    }
    const posixMatch = POSIX_PROMPT_LINE.exec(line);
    if (posixMatch !== null) {
      const prompt = posixMatch[1]!;
      const body = posixMatch[2]!;
      const bodyTokens =
        body === ""
          ? []
          : mapShikiTokens(highlighter.codeToTokens(body, { lang: "shellscript", theme: themeId }).tokens[0] ?? []);
      return [{ content: prompt, muted: true }, ...bodyTokens];
    }
    return line === "" ? [] : [{ content: line, muted: true }];
  });
}

/**
 * Highlights a shell or PowerShell code block synchronously using Shiki's JS engine
 * and BB's live VS Code code theme (`experimental_useCodeTheme()`).
 * Falls back cleanly to plain lines before the theme resolves, above `MAX_HIGHLIGHT_CHARS`,
 * or if tokenization fails.
 */
export function highlightShellCode(
  code: string,
  language: string,
  codeTheme: CodeThemeStateLike,
): HighlightResult {
  const surface = codeSurfaceColorsFromCodeTheme(codeTheme);
  const displayCode = normalizeDisplayCode(code);
  const theme = codeTheme.theme;

  if (theme === null || displayCode.length > MAX_HIGHLIGHT_CHARS) {
    return {
      lines: plainLinesFromText(displayCode),
      ...surface,
    };
  }

  try {
    const { highlighter, themeId } = ensureThemeLoaded(theme);
    const mode = resolveHighlightMode(language);
    const lines =
      mode === "transcript"
        ? highlightTranscript(displayCode, highlighter, themeId)
        : highlighter.codeToTokens(displayCode, { lang: mode, theme: themeId }).tokens.map(mapShikiTokens);
    return {
      lines,
      ...surface,
    };
  } catch {
    return {
      lines: plainLinesFromText(displayCode),
      ...surface,
    };
  }
}

/** Converts TextMate `FontStyle` bitmask (`> 0`) into inline CSS style properties. */
export function tokenFontStyleCss(fontStyle: number | undefined): {
  fontStyle?: "italic";
  fontWeight?: number;
  textDecoration?: string;
} | undefined {
  if (fontStyle === undefined || fontStyle <= 0) return undefined;
  const italic = (fontStyle & 1) !== 0;
  const bold = (fontStyle & 2) !== 0;
  const underline = (fontStyle & 4) !== 0;
  const strikethrough = (fontStyle & 8) !== 0;
  const decorations: string[] = [];
  if (underline) decorations.push("underline");
  if (strikethrough) decorations.push("line-through");
  return {
    ...(italic ? { fontStyle: "italic" as const } : {}),
    ...(bold ? { fontWeight: 600 } : {}),
    ...(decorations.length > 0 ? { textDecoration: decorations.join(" ") } : {}),
  };
}
