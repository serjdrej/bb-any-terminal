import assert from "node:assert/strict";
import { test } from "node:test";
import { codeSurfaceColorsFromCodeTheme, xtermThemeFromCodeTheme } from "./theme.ts";

test("xtermThemeFromCodeTheme maps VS Code terminal colors and 16-color ANSI palette", () => {
  const theme = xtermThemeFromCodeTheme({
    name: "dracula",
    type: "dark",
    fg: "#f8f8f2",
    bg: "#282a36",
    colors: {
      "terminal.background": "#21222c",
      "terminal.foreground": "#f8f8f2",
      "terminalCursor.foreground": "#50fa7b",
      "terminal.selectionBackground": "#44475a80",
      "terminal.ansiRed": "#ff5555",
      "terminal.ansiBrightGreen": "#69ff94",
    },
  });

  assert.equal(theme.background, "#21222c");
  assert.equal(theme.foreground, "#f8f8f2");
  assert.equal(theme.cursor, "#50fa7b");
  assert.equal(theme.selectionBackground, "#44475a80");
  assert.equal(theme.red, "#ff5555");
  assert.equal(theme.brightGreen, "#69ff94");
});

test("xtermThemeFromCodeTheme ignores transparent terminal.background and falls back cleanly in light mode", () => {
  const theme = xtermThemeFromCodeTheme({
    name: "github-light",
    type: "light",
    fg: "#24292e",
    bg: "#ffffff",
    colors: {
      "terminal.background": "#00000000",
      "editor.background": "#fafbfc",
      "terminal.ansiBlue": "#0366d6",
    },
  });

  assert.equal(theme.background, "#fafbfc");
  assert.equal(theme.foreground, "#24292e");
  assert.equal(theme.cursor, "#24292e");
  assert.equal(theme.blue, "#0366d6");
});

test("codeSurfaceColorsFromCodeTheme resolves editor background, foreground, line numbers, and fallbacks", () => {
  const dark = codeSurfaceColorsFromCodeTheme({
    mode: "dark",
    name: "pierre-dark",
    theme: {
      name: "pierre-dark",
      type: "dark",
      fg: "#fafafa",
      bg: "#0a0a0a",
      colors: {
        "editor.background": "#00000000",
        "editorLineNumber.foreground": "#666666",
      },
    },
  });
  assert.deepEqual(dark, {
    background: "#0a0a0a",
    foreground: "#fafafa",
    lineNumberForeground: "#666666",
  });

  const pendingLight = codeSurfaceColorsFromCodeTheme({
    mode: "light",
    name: "pierre-light",
    theme: null,
  });
  assert.deepEqual(pendingLight, {
    background: "#ffffff",
    foreground: "#111111",
  });
});
