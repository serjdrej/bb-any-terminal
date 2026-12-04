import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_usePluginId,
  useBbNavigate,
  useSdk,
  useSettings,
  type ExperimentalCodeFenceRendererProps,
} from "@get-bb/plugin-sdk/app";
import { Terminal, type IMarker, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import "./app.css";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  EXIT_OSC,
  SHELL_LANGUAGES,
  commandFromFence,
  decodeBase64,
  encodeBase64,
  hashText,
  newNonce,
  parseWrapperOsc,
  resultMessage,
  sanitizeConPtyRepaint,
  terminalTitle,
  wrapperArgv,
} from "@/lib/command";
import { resolveShellTarget } from "@/lib/target";

type Sdk = ReturnType<typeof useSdk>;
type RunState = "idle" | "starting" | "running" | "exited" | "error";
interface RunRecord {
  command: string;
  nonce: string;
  language: string;
  reported: boolean;
  initialCols?: number;
}
interface QueuedResult {
  terminalId: string;
  command: string;
  exitCode: number;
  output: string;
  language: string;
}

const MIN_ROWS = 3;
/** The pty always gets this height, so full-screen programs lay out for the capped window. */
const MAX_ROWS = 14;
const FONT_SIZE = 12;
const FONT_FAMILY = "ui-monospace, SFMono-Regular, Menlo, monospace";
const POLL_FAST_MS = 60;
const POLL_IDLE_MAX_MS = 250;
/**
 * Window after PowerShell's `aborted` marker to distinguish `exit N` (process exits almost immediately
 * with real `out.exitCode`) from Ctrl-C (shell stays `running` at prompt -> report 130).
 */
const ABORT_SETTLE_MS = 350;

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

/** Storage lives per browser tab and is scoped by pluginId to avoid collisions with other plugins. */
const sessionKey = (pluginId: string, fenceKey: string) => `${pluginId}:session:${fenceKey}`;
const runKey = (pluginId: string, terminalId: string) => `${pluginId}:run:${terminalId}`;

function readRun(pluginId: string, terminalId: string): RunRecord | null {
  const raw = sessionStorage.getItem(runKey(pluginId, terminalId));
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<RunRecord>;
    if (typeof value.command !== "string" || typeof value.nonce !== "string") return null;
    return {
      command: value.command,
      nonce: value.nonce,
      language: typeof value.language === "string" ? value.language : "sh",
      reported: value.reported === true,
      ...(typeof value.initialCols === "number" && Number.isFinite(value.initialCols)
        ? { initialCols: value.initialCols }
        : {}),
    };
  } catch {
    return null;
  }
}

function updateRun(pluginId: string, terminalId: string, patch: Partial<RunRecord>): void {
  const current = readRun(pluginId, terminalId);
  if (current !== null) {
    sessionStorage.setItem(runKey(pluginId, terminalId), JSON.stringify({ ...current, ...patch }));
  }
}

/** Fences the host gives the same id and index (seen within one agent turn) each get their own slot. */
const claimedFenceKeys = new Set<string>();
function useClaimedFenceKey(baseKey: string | null): string | null {
  const [claimed, setClaimed] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (baseKey === null) {
      setClaimed(null);
      return;
    }
    let slot = 0;
    while (claimedFenceKeys.has(`${baseKey}#${slot}`)) slot += 1;
    const key = `${baseKey}#${slot}`;
    claimedFenceKeys.add(key);
    setClaimed(key);
    return () => {
      claimedFenceKeys.delete(key);
    };
  }, [baseKey]);
  return claimed;
}

/** Resolves any CSS color (oklch, var-based) to rgb() by painting it. */
function resolveColor(cssValue: string, fallback: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx === null || cssValue.trim() === "") return fallback;
  ctx.fillStyle = fallback;
  ctx.fillStyle = cssValue;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

function themeFrom(element: HTMLElement): ITheme {
  const style = getComputedStyle(element);
  const foreground = resolveColor(style.color, "#eee");
  return {
    background: resolveColor(style.backgroundColor, "#111"),
    foreground,
    cursor: foreground,
    selectionBackground: "rgba(128, 128, 128, 0.35)",
  };
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Rendered text from `fromLine` to the cursor, with wrapped rows rejoined. */
function bufferText(term: Terminal, fromLine: number): string {
  const buffer = term.buffer.active;
  const start = Math.max(0, fromLine);
  const lastLine = buffer.baseY + buffer.cursorY;
  let text = "";
  for (let y = start; y <= lastLine; y += 1) {
    const line = buffer.getLine(y);
    if (line === undefined) continue;
    const separator = y === start || line.isWrapped ? "" : "\n";
    text += separator + line.translateToString(true);
  }
  return text;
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
  const termRef = useRef<Terminal | null>(null);
  const handedOffToPanelRef = useRef(false);
  const lastSentColsRef = useRef<number | null>(null);
  const storedSession = (key: string | null) =>
    key === null ? null : sessionStorage.getItem(sessionKey(pluginId, key));
  const [boundKey, setBoundKey] = useState(fenceKey);
  const [terminalId, setTerminalId] = useState<string | null>(() => storedSession(fenceKey));
  const [state, setState] = useState<RunState>(terminalId === null ? "idle" : "starting");
  const [error, setError] = useState<string | null>(null);

  if (boundKey !== fenceKey) {
    const stored = storedSession(fenceKey);
    setBoundKey(fenceKey);
    setTerminalId(stored);
    setState(stored === null ? "idle" : "starting");
    setError(null);
  }

  const remember = useCallback(
    (id: string | null) => {
      if (fenceKey !== null) {
        if (id === null) sessionStorage.removeItem(sessionKey(pluginId, fenceKey));
        else sessionStorage.setItem(sessionKey(pluginId, fenceKey), id);
      }
      setTerminalId(id);
    },
    [pluginId, fenceKey],
  );

  const deliver = useCallback(
    async ({ command, exitCode, output, language }: QueuedResult) => {
      setError(null);
      try {
        await sdk.threads.send({
          threadId,
          mode: "queue-if-active",
          input: [
            {
              type: "text",
              text: resultMessage(command, exitCode, output, language),
              mentions: [],
              visibility: "agent-only",
            },
          ],
        });
      } catch (cause) {
        setError(`Could not send the result: ${errorText(cause)}`);
      }
    },
    [sdk, threadId],
  );

  const autoSendRef = useRef(autoSend);
  autoSendRef.current = autoSend;
  const deliverRef = useRef(deliver);
  deliverRef.current = deliver;
  const awaitingSettingsRef = useRef<QueuedResult | null>(null);

  useEffect(() => {
    const queued = awaitingSettingsRef.current;
    if (queued === null || autoSend === undefined) return;
    awaitingSettingsRef.current = null;
    if (autoSend) void deliver(queued);
  }, [autoSend, deliver]);

  useEffect(() => {
    const host = hostRef.current;
    if (terminalId === null || host === null) return;
    const initialRun = readRun(pluginId, terminalId);
    const isWindows = initialRun?.language === "powershell";
    handedOffToPanelRef.current = false;
    lastSentColsRef.current = initialRun?.initialCols ?? null;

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
    termRef.current = term;
    if (initialRun?.reported === false) term.focus();

    let disposed = false;
    let exited = false;
    let outputStart: IMarker | undefined;
    let pendingAbortOutput: string | null = null;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    let wakePoll: (() => void) | null = null;

    const reportOnce = (exitCode: number, output: string) => {
      if (disposed) return;
      clearTimeout(abortTimer);
      abortTimer = undefined;
      const run = readRun(pluginId, terminalId);
      if (run === null || run.reported) return;
      updateRun(pluginId, terminalId, { reported: true });
      const finished: QueuedResult = {
        terminalId,
        command: run.command,
        exitCode,
        output,
        language: run.language,
      };
      if (autoSendRef.current === true) void deliverRef.current(finished);
      else if (autoSendRef.current === undefined) awaitingSettingsRef.current = finished;
    };

    const oscSub = term.parser.registerOscHandler(EXIT_OSC, (data) => {
      const run = readRun(pluginId, terminalId);
      const signal = run === null ? null : parseWrapperOsc(data, run.nonce);
      if (run === null || signal === null) return false;
      if (signal.kind === "start") {
        outputStart?.dispose();
        outputStart = term.registerMarker(0);
        return true;
      }
      const fromLine = outputStart !== undefined && !outputStart.isDisposed ? outputStart.line : 0;
      const captured = bufferText(term, fromLine);
      if (signal.kind === "aborted") {
        if (run.reported) return true;
        pendingAbortOutput = captured;
        clearTimeout(abortTimer);
        wakePoll?.();
        abortTimer = setTimeout(() => {
          abortTimer = undefined;
          if (!disposed && !exited) reportOnce(130, pendingAbortOutput ?? captured);
        }, ABORT_SETTLE_MS);
        return true;
      }
      reportOnce(signal.code, captured);
      return true;
    });

    const abort = new AbortController();
    const inputSub = term.onData((data) => {
      void sdk.terminals
        .input({ terminalId, dataBase64: encodeBase64(data) })
        .catch(() => {})
        .then(() => wakePoll?.());
    });

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const pushSize = () => {
      const size = fit.proposeDimensions();
      if (size === undefined || !Number.isFinite(size.cols) || size.cols < 2) return;
      if (size.cols !== term.cols) term.resize(size.cols, term.rows);
      if (handedOffToPanelRef.current) return;
      const prev = lastSentColsRef.current;
      if (prev !== null && Math.abs(size.cols - prev) <= 2) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (disposed || handedOffToPanelRef.current) return;
        lastSentColsRef.current = term.cols;
        void sdk.terminals.resize({ terminalId, cols: term.cols, rows: MAX_ROWS }).catch(() => {});
      }, 120);
    };
    const observer = new ResizeObserver(pushSize);
    observer.observe(host);
    pushSize();

    const fitRowsToContent = () => {
      if (isWindows) return;
      const buffer = term.buffer.active;
      const usedRows = buffer.baseY + buffer.cursorY + 1;
      const rows = buffer.type === "alternate" ? MAX_ROWS : Math.min(MAX_ROWS, Math.max(MIN_ROWS, usedRows));
      if (rows !== term.rows) term.resize(term.cols, rows);
    };
    const writeSub = term.onWriteParsed(fitRowsToContent);
    const bufferSub = term.buffer.onBufferChange(fitRowsToContent);
    const decoder = isWindows ? new TextDecoder("utf-8") : null;

    void (async () => {
      let sinceSeq: number | undefined;
      let delay = POLL_FAST_MS;
      while (!disposed) {
        let woken = false;
        try {
          const out = await sdk.terminals.output({
            terminalId,
            ...(sinceSeq === undefined ? { tailBytes: 256 * 1024 } : { sinceSeq }),
            signal: abort.signal,
          });
          if (disposed) return;
          if (decoder !== null) {
            let batch = "";
            for (const chunk of out.chunks) {
              batch += decoder.decode(decodeBase64(chunk.dataBase64), { stream: true });
            }
            if (batch !== "") term.write(sanitizeConPtyRepaint(batch));
          } else {
            for (const chunk of out.chunks) term.write(decodeBase64(chunk.dataBase64));
          }
          sinceSeq = out.nextSeq;
          if (out.status === "exited" || out.status === "disconnected") {
            exited = true;
            clearTimeout(abortTimer);
            abortTimer = undefined;
            if (decoder !== null) {
              const tail = decoder.decode();
              if (tail !== "") term.write(sanitizeConPtyRepaint(tail));
            }
            term.write("", () => {
              if (disposed) return;
              if (out.status === "exited") {
                const run = readRun(pluginId, terminalId);
                if (run !== null && !run.reported) {
                  const fromLine = outputStart !== undefined && !outputStart.isDisposed ? outputStart.line : 0;
                  const output = pendingAbortOutput ?? bufferText(term, fromLine);
                  reportOnce(out.exitCode ?? 130, output);
                }
              }
              setState("exited");
            });
            return;
          }
          setState("running");
          delay = out.chunks.length > 0 ? POLL_FAST_MS : Math.min(delay * 2, POLL_IDLE_MAX_MS);
        } catch (cause) {
          if (disposed) return;
          setState("error");
          setError(errorText(cause));
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          wakePoll = () => {
            woken = true;
            clearTimeout(timer);
            resolve();
          };
        });
        wakePoll = null;
        if (woken) delay = POLL_FAST_MS;
      }
    })();

    return () => {
      disposed = true;
      abort.abort();
      clearTimeout(resizeTimer);
      clearTimeout(abortTimer);
      observer.disconnect();
      oscSub.dispose();
      inputSub.dispose();
      writeSub.dispose();
      bufferSub.dispose();
      outputStart?.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [sdk, pluginId, terminalId]);

  const run = useCallback(
    async (command: string) => {
      setError(null);
      setState("starting");
      const nonce = newNonce();
      try {
        const target = await resolveShellTarget(sdk, threadId);
        const argv = wrapperArgv(command, nonce, target);
        const initialCols = estimateCols(cardRef.current);
        const session = await sdk.terminals.create({
          scope: { kind: "thread", threadId },
          start: { mode: "argv", argv },
          cols: initialCols,
          rows: MAX_ROWS,
          title: terminalTitle(command),
        });
        const record: RunRecord = {
          command,
          nonce,
          language: target.kind === "windows" ? "powershell" : "sh",
          reported: false,
          initialCols,
        };
        sessionStorage.setItem(runKey(pluginId, session.id), JSON.stringify(record));
        remember(session.id);
      } catch (cause) {
        setState("error");
        setError(errorText(cause));
      }
    },
    [sdk, pluginId, threadId, remember, cardRef],
  );

  const markHandedOffToPanel = useCallback(() => {
    handedOffToPanelRef.current = true;
  }, []);

  const focusInline = useCallback(() => {
    handedOffToPanelRef.current = false;
    const term = termRef.current;
    if (term === null) return;
    term.focus();
    if (terminalId !== null && lastSentColsRef.current !== term.cols) {
      lastSentColsRef.current = term.cols;
      void sdk.terminals.resize({ terminalId, cols: term.cols, rows: MAX_ROWS }).catch(() => {});
    }
  }, [sdk, terminalId]);

  const close = useCallback(async () => {
    if (terminalId !== null) {
      sessionStorage.removeItem(runKey(pluginId, terminalId));
      await sdk.terminals.close({ terminalId, mode: "force" }).catch(() => {});
    }
    awaitingSettingsRef.current = null;
    remember(null);
    setState("idle");
    setError(null);
  }, [sdk, pluginId, terminalId, remember]);

  return { hostRef, termRef, terminalId, state, error, run, close, markHandedOffToPanel, focusInline };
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
  const baseKey = ready ? `${message.threadId}#${message.id}#${language}#${index}#${hashText(command)}` : null;
  const fenceKey = useClaimedFenceKey(baseKey);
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
              onClick={() => {
                if (term.terminalId !== null) {
                  term.markHandedOffToPanel();
                  void navigate.experimental_openTerminal({ terminalId: term.terminalId });
                }
              }}
            >
              <Icon name="Terminal" className="size-3.5" />
              Panel
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              className={headerButtonClass}
              disabled={!ready || fenceKey === null}
              aria-label={ready ? `Run in this thread shell: ${command}` : "Waiting for the block to finish"}
              onClick={() => void (hasSession ? term.close() : Promise.resolve()).then(() => term.run(command))}
            >
              <Icon name={hasSession ? "RotateCcw" : "Play"} className="size-3.5" />
              {hasSession ? "Run again" : "Run"}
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

      {term.error !== null ? (
        <div role="alert" className="border-t border-border/60 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {term.error}
        </div>
      ) : null}

      {hasSession ? (
        <div
          className="relative border-t border-border bg-card p-1.5 text-card-foreground"
          onClick={() => term.focusInline()}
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
