import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard,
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

/** Resolves a non-transparent CSS color (oklch, var-based, etc.) to rgb() via canvas. */
function parseRgba(cssValue: string): [number, number, number, number] | null {
  const trimmed = cssValue.trim();
  if (trimmed === "" || trimmed === "transparent") return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx === null) return null;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = trimmed;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  if (a === 0) return null;
  return [r, g, b, a];
}

/**
 * Composites non-transparent ancestor backgrounds bottom-up so transparent xterm hosts
 * never collapse to pure black (`rgb(0, 0, 0)`) in light mode.
 */
function resolveEffectiveBackground(element: HTMLElement, fallback: string): string {
  const layers: string[] = [];
  let node: HTMLElement | null = element;
  while (node !== null) {
    const bg = getComputedStyle(node).backgroundColor;
    const rgba = parseRgba(bg);
    if (rgba !== null) {
      layers.push(bg);
      if (rgba[3] === 255) break;
    }
    node = node.parentElement;
  }
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx === null) return fallback;
  ctx.fillStyle = fallback;
  ctx.fillRect(0, 0, 1, 1);
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    ctx.fillStyle = layers[i]!;
    ctx.fillRect(0, 0, 1, 1);
  }
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

function themeFrom(element: HTMLElement): ITheme {
  const style = getComputedStyle(element);
  const fgRgba = parseRgba(style.color);
  const foreground = fgRgba !== null ? `rgb(${fgRgba[0]}, ${fgRgba[1]}, ${fgRgba[2]})` : "#eee";
  const fgLuminance =
    fgRgba !== null ? 0.2126 * fgRgba[0] + 0.7152 * fgRgba[1] + 0.0722 * fgRgba[2] : 238;
  const bgFallback = fgLuminance < 128 ? "#ffffff" : "#111111";
  const background = resolveEffectiveBackground(element, bgFallback);
  return {
    background,
    foreground,
    cursor: foreground,
    selectionBackground: "rgba(128, 128, 128, 0.35)",
  };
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
  cardRef: RefObject<HTMLDivElement | null>,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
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
      theme: themeFrom(host),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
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

    // Live theme sync when the user switches BB Light/Dark mode while the terminal is open.
    const syncTheme = () => {
      term.options.theme = themeFrom(host);
    };
    const themeObserver = new MutationObserver(syncTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-mode"],
    });
    const media =
      typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    media?.addEventListener?.("change", syncTheme);

    return () => {
      themeObserver.disconnect();
      media?.removeEventListener?.("change", syncTheme);
      observer.disconnect();
      handle.dispose();
      if (handleRef.current === handle) handleRef.current = null;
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

function ShellFence({ code, language, status, index, message, Original }: ExperimentalCodeFenceRendererProps) {
  const sdk = useSdk();
  const pluginId = experimental_usePluginId();
  const navigate = useBbNavigate();
  const settings = useSettings();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const autoSend = settings.values === undefined ? undefined : settings.values.autoSendResult !== false;
  const command = commandFromFence(code, language);
  const ready = status !== "streaming" && command !== "";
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
  const term = useInlineTerminal(sdk, pluginId, message.threadId, fenceKey, autoSend, cardRef);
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
              aria-label={ready ? `Run in this thread shell: ${command}` : "Waiting for the block to finish"}
              onClick={() => void term.startOrRestart(command)}
            >
              <Icon name={hasSession ? "RotateCcw" : "Play"} className="size-3.5" />
              {term.busy ? "Starting…" : hasSession ? "Run again" : "Run"}
            </Button>
          )}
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

      <div className="any-terminal-code">
        <Original />
      </div>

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
          className="relative border-t border-border bg-card p-1.5 text-card-foreground"
          onClick={term.focusInline}
        >
          <div ref={term.hostRef} className="w-full bg-card text-card-foreground" />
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
