import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_useCodeTheme,
  experimental_usePluginId,
  useBbNavigate,
  useSdk,
  useSettings,
  type ExperimentalCodeFenceRendererProps,
} from "@get-bb/plugin-sdk/app";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./app.css";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SHELL_LANGUAGES, commandFromFence } from "@/lib/command";
import { highlightShellCode, tokenFontStyleCss } from "@/lib/highlight";
import {
  MAX_ROWS,
  MIN_ROWS,
  attachTerminalSession,
  defaultDeliveryCoordinator,
  defaultLaunchGuard,
  defaultRunStore,
  errorText,
  launchTerminalSession,
  makeFenceKey,
  type AttachedSessionHandle,
  type RunState,
  type TerminalSessionSdk,
} from "@/lib/session";
import { xtermThemeFromCodeTheme, type CodeThemeStateLike } from "@/lib/theme";

type Sdk = ReturnType<typeof useSdk>;

const FONT_SIZE = 12;
const FONT_FAMILY = "ui-monospace, SFMono-Regular, Menlo, monospace";

function estimateCols(element: HTMLElement | null): number {
  if (element === null) return 100;
  const width = element.clientWidth - 28;
  if (!Number.isFinite(width) || width < 120) return 100;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (ctx === null) return 100;
  ctx.font = `${FONT_SIZE}px ${FONT_FAMILY}`;
  const charWidth = ctx.measureText("M".repeat(20)).width / 20;
  if (!Number.isFinite(charWidth) || charWidth <= 0) return 100;
  return Math.max(40, Math.min(240, Math.floor(width / charWidth)));
}

/** Fallback theme used only during the brief moment before `experimental_useCodeTheme().theme` resolves. */
function fallbackThemeForMode(mode: "dark" | "light"): ITheme {
  return mode === "light"
    ? {
        background: "#ffffff",
        foreground: "#111111",
        cursor: "#111111",
        selectionBackground: "rgba(128, 128, 128, 0.35)",
      }
    : {
        background: "#111111",
        foreground: "#eeeeee",
        cursor: "#eeeeee",
        selectionBackground: "rgba(128, 128, 128, 0.35)",
      };
}

function resolveTerminalTheme(codeTheme: CodeThemeStateLike): ITheme {
  if (codeTheme.theme !== null) {
    return xtermThemeFromCodeTheme(codeTheme.theme);
  }
  return fallbackThemeForMode(codeTheme.mode);
}

function isElementVisible(element: HTMLElement): boolean {
  return element.clientWidth > 0 && element.clientHeight > 0 && element.getClientRects().length > 0;
}

function useInlineTerminal(
  sdk: Sdk,
  pluginId: string,
  threadId: string,
  fenceKey: string | null,
  autoSend: boolean | undefined,
  codeTheme: CodeThemeStateLike,
  cardRef: RefObject<HTMLDivElement | null>,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const handleRef = useRef<AttachedSessionHandle | null>(null);
  const mountedRef = useRef(true);

  const lockKey = fenceKey !== null ? `${pluginId}:${fenceKey}` : `${pluginId}:${threadId}:anon`;
  const [boundKey, setBoundKey] = useState(fenceKey);
  const [terminalId, setTerminalId] = useState<string | null>(() => defaultRunStore.getSession(pluginId, fenceKey));
  const [state, setState] = useState<RunState>(
    terminalId !== null ? "starting" : defaultLaunchGuard.isLocked(lockKey) ? "starting" : "idle",
  );
  const [busy, setBusy] = useState(() => defaultLaunchGuard.isLocked(lockKey));
  const [error, setError] = useState<string | null>(null);
  const [canRetrySend, setCanRetrySend] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const terminalIdRef = useRef(terminalId);
  terminalIdRef.current = terminalId;
  const fenceKeyRef = useRef(fenceKey);
  fenceKeyRef.current = fenceKey;
  const autoSendRef = useRef(autoSend);
  autoSendRef.current = autoSend;
  const codeThemeRef = useRef(codeTheme);
  codeThemeRef.current = codeTheme;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (boundKey !== fenceKey) {
    const stored = defaultRunStore.getSession(pluginId, fenceKey);
    const launching = defaultLaunchGuard.isLocked(lockKey);
    setBoundKey(fenceKey);
    setTerminalId(stored);
    setState(stored !== null || launching ? "starting" : "idle");
    setBusy(launching);
    setError(null);
    setCanRetrySend(false);
    setNotice(null);
  }

  // Subscribe to RunStore updates for this fenceKey so a remounted card attaches immediately
  // when an in-flight launch from a previous mount finishes.
  useEffect(() => {
    if (fenceKey === null) return;
    const syncStoredSession = () => {
      const latest = defaultRunStore.getSession(pluginId, fenceKey);
      if (latest !== terminalIdRef.current) {
        terminalIdRef.current = latest;
        setTerminalId(latest);
        setState(latest === null ? (defaultLaunchGuard.isLocked(lockKey) ? "starting" : "idle") : "starting");
        setBusy(defaultLaunchGuard.isLocked(lockKey));
      }
    };
    syncStoredSession();
    return defaultRunStore.subscribeSession(pluginId, fenceKey, syncStoredSession);
  }, [pluginId, fenceKey, lockKey]);

  useEffect(() => {
    if (autoSend !== undefined) {
      void handleRef.current?.reconcilePendingDelivery(false);
    }
  }, [autoSend]);

  // Apply BB's active code theme (including ANSI palette) live whenever mode or palette changes.
  useEffect(() => {
    if (termRef.current !== null) {
      termRef.current.options.theme = resolveTerminalTheme(codeTheme);
    }
  }, [codeTheme]);

  useEffect(() => {
    const host = hostRef.current;
    if (terminalId === null || host === null) return;
    const initialRun = defaultRunStore.readRun(pluginId, threadId, terminalId);
    const isWindows = initialRun?.language === "powershell";

    const term = new Terminal({
      rows: isWindows ? MAX_ROWS : MIN_ROWS,
      fontSize: FONT_SIZE,
      fontFamily: FONT_FAMILY,
      cursorBlink: true,
      scrollback: 5000,
      theme: resolveTerminalTheme(codeThemeRef.current),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    if (initialRun?.reported === false) term.focus();

    const handle = attachTerminalSession({
      sdk: sdk as unknown as TerminalSessionSdk,
      store: defaultRunStore,
      delivery: defaultDeliveryCoordinator,
      pluginId,
      threadId,
      terminalId,
      term,
      getAutoSend: () => autoSendRef.current,
      onState: (next) => {
        if (mountedRef.current) setState(next);
      },
      onError: (msg, retryable = false) => {
        if (mountedRef.current) {
          setError(msg);
          setCanRetrySend(retryable);
        }
      },
      onNotice: (msg) => {
        if (mountedRef.current) setNotice(msg);
      },
    });
    handleRef.current = handle;

    const pushSize = () => {
      const visible = isElementVisible(host);
      if (!visible) return;
      const size = fit.proposeDimensions();
      handle.syncSize(size?.cols, visible);
    };
    const observer = new ResizeObserver(pushSize);
    observer.observe(host);
    pushSize();

    return () => {
      observer.disconnect();
      handle.dispose();
      if (handleRef.current === handle) handleRef.current = null;
      if (termRef.current === term) termRef.current = null;
      term.dispose();
    };
  }, [sdk, pluginId, threadId, terminalId]);

  const startOrRestart = useCallback(
    async (command: string) => {
      const launchFenceKey = fenceKey;
      const launchLockKey = lockKey;
      const result = await defaultLaunchGuard.runExclusive(async () => {
        setBusy(true);
        setError(null);
        setCanRetrySend(false);
        setNotice(null);
        setState("starting");
        const previousTerminalId = terminalIdRef.current;
        if (previousTerminalId !== null) {
          setTerminalId(null);
          terminalIdRef.current = null;
        }
        try {
          const launched = await launchTerminalSession({
            sdk: sdk as unknown as TerminalSessionSdk,
            store: defaultRunStore,
            pluginId,
            threadId,
            fenceKey: launchFenceKey,
            command,
            initialCols: estimateCols(cardRef.current),
            previousTerminalId,
          });
          if (mountedRef.current && fenceKeyRef.current === launchFenceKey) {
            setTerminalId(launched.terminalId);
            terminalIdRef.current = launched.terminalId;
          }
        } catch (cause) {
          if (mountedRef.current && fenceKeyRef.current === launchFenceKey) {
            setState("error");
            setError(errorText(cause));
            setCanRetrySend(false);
          }
        } finally {
          if (mountedRef.current && fenceKeyRef.current === launchFenceKey) {
            setBusy(false);
          }
        }
      }, launchLockKey);
      return result.executed;
    },
    [sdk, pluginId, threadId, fenceKey, lockKey, cardRef],
  );

  const markHandedOffToPanel = useCallback((expectedTerminalId: string) => {
    if (terminalIdRef.current === expectedTerminalId) {
      handleRef.current?.markHandedOffToPanel();
    }
  }, []);

  const focusInline = useCallback(() => {
    void handleRef.current?.focusInline();
  }, []);

  const retrySend = useCallback(() => {
    void handleRef.current?.reconcilePendingDelivery(true);
  }, []);

  return {
    hostRef,
    terminalId,
    state,
    busy,
    error,
    canRetrySend,
    notice,
    startOrRestart,
    markHandedOffToPanel,
    focusInline,
    retrySend,
  };
}

const headerButtonClass = "h-6 gap-1 px-2 text-xs";

function HighlightedCode({
  code,
  language,
  status,
  codeTheme,
  showLineNumbers,
  wrap,
}: {
  code: string;
  language: string;
  status: ExperimentalCodeFenceRendererProps["status"];
  codeTheme: CodeThemeStateLike;
  showLineNumbers: boolean;
  wrap: boolean;
}) {
  const deferredCode = useDeferredValue(code);
  const displaySource = status === "streaming" && code.length > 2000 ? deferredCode : code;
  const highlighted = useMemo(
    () => highlightShellCode(displaySource, language, codeTheme),
    [displaySource, language, codeTheme],
  );
  const gutterChars = Math.max(2, String(highlighted.lines.length).length);
  const surfaceStyle = useMemo(
    () =>
      ({
        backgroundColor: highlighted.background,
        color: highlighted.foreground,
        "--at-gutter-width": `${gutterChars}ch`,
        ...(highlighted.lineNumberForeground !== undefined
          ? { "--at-line-number-color": highlighted.lineNumberForeground }
          : {}),
      }) as CSSProperties,
    [highlighted.background, highlighted.foreground, highlighted.lineNumberForeground, gutterChars],
  );

  return (
    <div
      className="any-terminal-code-scroll"
      data-wrap={wrap ? "true" : "false"}
      data-line-numbers={showLineNumbers ? "true" : "false"}
      style={surfaceStyle}
    >
      <pre className="any-terminal-pre">
        <code className="any-terminal-code-body">
          {highlighted.lines.map((tokens, lineIndex) => (
            <span
              key={lineIndex}
              className="any-terminal-line"
              data-line={showLineNumbers ? lineIndex + 1 : undefined}
            >
              <span className="any-terminal-line-code">
                {tokens.length === 0
                  ? "\n"
                  : tokens.map((token, tokenIndex) => {
                      const fontCss = tokenFontStyleCss(token.fontStyle);
                      const style: CSSProperties | undefined =
                        token.color !== undefined || fontCss !== undefined || token.muted === true
                          ? {
                              ...(token.color !== undefined ? { color: token.color } : {}),
                              ...fontCss,
                              ...(token.muted === true ? { opacity: 0.55 } : {}),
                            }
                          : undefined;
                      return style !== undefined ? (
                        <span key={tokenIndex} style={style}>
                          {token.content}
                        </span>
                      ) : (
                        token.content
                      );
                    })}
              </span>
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
}

function ShellFence({ code, language, status, index, message }: ExperimentalCodeFenceRendererProps) {
  const sdk = useSdk();
  const pluginId = experimental_usePluginId();
  const navigate = useBbNavigate();
  const settings = useSettings();
  const codeTheme = experimental_useCodeTheme();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const autoSend = settings.values === undefined ? undefined : settings.values.autoSendResult !== false;
  const showLineNumbers = settings.values?.showLineNumbers !== false;
  const [wrap, setWrap] = useState(false);
  const command = commandFromFence(code, language);
  const ready = status === "closed" && command !== "";
  const fenceKey = ready
    ? makeFenceKey({
        threadId: message.threadId,
        turnId: message.turnId,
        messageId: message.id,
        language,
        index,
        command,
      })
    : null;
  const term = useInlineTerminal(sdk, pluginId, message.threadId, fenceKey, autoSend, codeTheme, cardRef);
  const terminalTheme = resolveTerminalTheme(codeTheme);
  const live = term.state === "running" || term.state === "starting";
  const hasSession = term.terminalId !== null;
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  const handleCopy = useCallback(() => {
    void experimental_copyToClipboard({ text: code }).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    });
  }, [code]);

  const handleOpenPanel = useCallback(() => {
    const id = term.terminalId;
    if (id === null) return;
    void navigate
      .experimental_openTerminal({ terminalId: id })
      .then((opened) => {
        if (opened) term.markHandedOffToPanel(id);
      })
      .catch(() => {});
  }, [navigate, term]);

  return (
    <div
      ref={cardRef}
      className="my-2 overflow-hidden rounded-md border border-border bg-card text-card-foreground"
      data-any-terminal-fence={fenceKey ?? ""}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-2.5 py-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[11px] text-muted-foreground">{language}</span>
          {live && hasSession ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              <span className="size-1.5 rounded-full bg-emerald-500" />
              Running
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {live && hasSession ? (
            <Button
              size="sm"
              variant="ghost"
              className={headerButtonClass}
              aria-label="Open in terminal panel"
              onClick={handleOpenPanel}
            >
              <Icon name="Terminal" className="size-3.5" />
              Panel
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              className={headerButtonClass}
              disabled={!ready || fenceKey === null || term.busy || term.state === "starting"}
              aria-label={
                ready
                  ? `Run in this thread shell: ${command}`
                  : status === "unclosed"
                    ? "Cannot run an incomplete (unclosed) code block"
                    : "Waiting for the block to finish"
              }
              onClick={() => void term.startOrRestart(command)}
            >
              <Icon name={hasSession ? "RotateCcw" : "Play"} className="size-3.5" />
              {term.busy ? "Starting…" : hasSession ? "Run again" : "Run"}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="h-6 w-6 px-0 text-muted-foreground"
            aria-label={wrap ? "Disable line wrap" : "Wrap lines"}
            aria-pressed={wrap}
            onClick={() => setWrap((prev) => !prev)}
          >
            <Icon name="TextWrap" className="size-3.5" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className={headerButtonClass}
            aria-label="Copy code"
            onClick={handleCopy}
          >
            <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      </div>

      <HighlightedCode
        code={code}
        language={language}
        status={status}
        codeTheme={codeTheme}
        showLineNumbers={showLineNumbers}
        wrap={wrap}
      />

      {term.notice !== null ? (
        <div className="border-t border-border/60 bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
          {term.notice}
        </div>
      ) : null}

      {term.error !== null ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-t border-border/60 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <span className="min-w-0">{term.error}</span>
          {term.canRetrySend ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 shrink-0 px-2 text-xs text-destructive hover:bg-destructive/15"
              onClick={term.retrySend}
            >
              Retry send
            </Button>
          ) : null}
        </div>
      ) : null}

      {hasSession ? (
        <div
          className="relative border-t border-border p-1.5"
          style={{ backgroundColor: terminalTheme.background }}
          onClick={term.focusInline}
        >
          <div ref={term.hostRef} className="w-full" />
        </div>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_codeFenceRenderer({
    id: "shell",
    languages: SHELL_LANGUAGES,
    component: ShellFence,
  });
});
