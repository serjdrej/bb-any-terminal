import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_HIGHLIGHT_CHARS,
  codeThemeSignature,
  highlightShellCode,
  normalizeDisplayCode,
  resolveHighlightMode,
  tokenFontStyleCss,
} from "./highlight.ts";
import type { CodeThemeStateLike } from "./theme.ts";

const SAMPLE_DARK_THEME: CodeThemeStateLike = {
  mode: "dark",
  name: "pierre-dark",
  theme: {
    name: "pierre-dark",
    type: "dark",
    fg: "#e5e5e5",
    bg: "#0b0b0b",
    colors: {
      "editor.background": "#0b0b0b",
      "editor.foreground": "#e5e5e5",
      "editorLineNumber.foreground": "#666666",
    },
    tokenColors: [
      { scope: "comment", settings: { foreground: "#6a737d", fontStyle: "italic" } },
      { scope: ["entity.name.command", "entity.name.function", "support.function"], settings: { foreground: "#c586c0" } },
      { scope: ["keyword", "storage"], settings: { foreground: "#569cd6" } },
      { scope: ["string", "string.unquoted"], settings: { foreground: "#4ec9b0" } },
      { scope: ["constant.other.option", "variable.parameter"], settings: { foreground: "#dcdcaa" } },
      { scope: "variable", settings: { foreground: "#9cdcfe" } },
      { scope: "punctuation", settings: { foreground: "#808080" } },
    ],
  },
};

test("normalizeDisplayCode converts CRLF and strips only a single trailing newline", () => {
  assert.equal(normalizeDisplayCode("echo a\r\necho b\r\n"), "echo a\necho b");
  assert.equal(normalizeDisplayCode("echo a\n\n"), "echo a\n");
  assert.equal(normalizeDisplayCode(""), "");
});

test("resolveHighlightMode maps all shell, PowerShell, and transcript fence tags", () => {
  for (const lang of ["bash", "sh", "shell", "zsh", "terminal"]) {
    assert.equal(resolveHighlightMode(lang), "shellscript");
  }
  for (const lang of ["powershell", "pwsh", "ps1"]) {
    assert.equal(resolveHighlightMode(lang), "powershell");
  }
  for (const lang of ["console", "shell-session"]) {
    assert.equal(resolveHighlightMode(lang), "transcript");
  }
});

test("highlightShellCode tokenizes POSIX shell commands with live VS Code tokenColors", () => {
  const code = [
    "# 1. Update",
    "opkg upgrade",
    "[ -e /opt/bin/sh ] || /opt/bin/busybox ln -s /opt/bin/busybox /opt/bin/sh",
    "ps | grep -E 'dropbear|mihomo|awg'",
    "",
  ].join("\n");

  const result = highlightShellCode(code, "sh", SAMPLE_DARK_THEME);
  assert.equal(result.background, "#0b0b0b");
  assert.equal(result.foreground, "#e5e5e5");
  assert.equal(result.lineNumberForeground, "#666666");
  assert.equal(result.lines.length, 4);

  // Comment line has comment color and italic fontStyle
  const commentToken = result.lines[0]!.find((t) => t.content.includes("Update"));
  assert.equal(commentToken?.color?.toLowerCase(), "#6a737d");
  assert.equal(tokenFontStyleCss(commentToken?.fontStyle)?.fontStyle, "italic");

  // Command, option, pipe, and quoted string on line 4 get distinct TextMate colors
  const line4 = result.lines[3]!;
  assert.equal(line4.find((t) => t.content === "ps")?.color?.toLowerCase(), "#c586c0");
  assert.equal(line4.find((t) => t.content === "|")?.color?.toLowerCase(), "#569cd6");
  assert.equal(line4.find((t) => t.content === "grep")?.color?.toLowerCase(), "#c586c0");
  assert.equal(line4.find((t) => t.content === "-E")?.color?.toLowerCase(), "#dcdcaa");
  assert.equal(line4.find((t) => t.content === "dropbear|mihomo|awg")?.color?.toLowerCase(), "#4ec9b0");
});

test("highlightShellCode tokenizes PowerShell commands, strings, variables, and pipelines", () => {
  const code = 'Get-Item -LiteralPath \'package.json\' | Select-Object Name\nWrite-Output "v=$PSVersionTable"\n';
  const result = highlightShellCode(code, "pwsh", SAMPLE_DARK_THEME);
  assert.equal(result.lines.length, 2);
  assert.equal(result.lines[0]!.find((t) => t.content === "Get-Item")?.color?.toLowerCase(), "#c586c0");
  assert.equal(result.lines[0]!.find((t) => t.content === "package.json")?.color?.toLowerCase(), "#4ec9b0");
  assert.equal(result.lines[0]!.find((t) => t.content === "|")?.color?.toLowerCase(), "#569cd6");
  assert.equal(result.lines[1]!.find((t) => t.content === "Write-Output")?.color?.toLowerCase(), "#c586c0");
});

test("highlightShellCode highlights console and shell-session prompts for POSIX and PowerShell", () => {
  const transcript = "$ ls -la /tmp\ntotal 0\nPS C:\\work> Get-Date\nSunday\n";
  const result = highlightShellCode(transcript, "console", SAMPLE_DARK_THEME);
  assert.equal(result.lines.length, 4);
  assert.deepEqual(result.lines[0]![0], { content: "$ ", muted: true });
  assert.equal(result.lines[0]!.find((t) => t.content === "ls")?.color?.toLowerCase(), "#c586c0");
  assert.deepEqual(result.lines[1], [{ content: "total 0", muted: true }]);
  assert.deepEqual(result.lines[2]![0], { content: "PS C:\\work> ", muted: true });
  assert.equal(result.lines[2]!.find((t) => t.content === "Get-Date")?.color?.toLowerCase(), "#c586c0");
  assert.deepEqual(result.lines[3], [{ content: "Sunday", muted: true }]);

  // Unprompted console block highlights directly as shellscript
  const plainConsole = highlightShellCode("echo hi\n", "console", SAMPLE_DARK_THEME);
  assert.equal(plainConsole.lines[0]!.find((t) => t.content === "echo")?.color?.toLowerCase(), "#c586c0");
});

test("highlightShellCode falls back cleanly when theme is null or code exceeds size cap", () => {
  const unresolved = highlightShellCode("echo hi\n\necho bye\n", "bash", {
    mode: "light",
    name: "pierre-light",
    theme: null,
  });
  assert.equal(unresolved.background, "#ffffff");
  assert.equal(unresolved.foreground, "#111111");
  assert.deepEqual(unresolved.lines, [[{ content: "echo hi" }], [], [{ content: "echo bye" }]]);

  const huge = highlightShellCode("a".repeat(MAX_HIGHLIGHT_CHARS + 10), "bash", SAMPLE_DARK_THEME);
  assert.equal(huge.lines.length, 1);
  assert.equal(huge.lines[0]![0]!.color, undefined);
});

test("codeThemeSignature changes when tokenColors change and tokenFontStyleCss ignores NotSet (-1)", () => {
  const sigA = codeThemeSignature(SAMPLE_DARK_THEME.theme);
  const sigB = codeThemeSignature({
    ...SAMPLE_DARK_THEME.theme!,
    tokenColors: [{ scope: "comment", settings: { foreground: "#ff0000" } }],
  });
  assert.notEqual(sigA, sigB);
  assert.equal(codeThemeSignature(null), null);
  assert.equal(tokenFontStyleCss(-1), undefined);
  assert.equal(tokenFontStyleCss(0), undefined);
  assert.deepEqual(tokenFontStyleCss(3), { fontStyle: "italic", fontWeight: 600 });
  assert.deepEqual(tokenFontStyleCss(12), { textDecoration: "underline line-through" });
});
