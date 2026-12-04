import {
  ConPtySanitizer,
  EXIT_OSC,
  clipOutput,
  decodeBase64,
  encodeBase64,
  hashText,
  newNonce,
  normalizeWindowsExitCode,
  parseWrapperOsc,
  resultMessage,
  terminalTitle,
  wrapperArgv,
} from "./command.ts";
import { resolveShellTarget, type TargetResolutionSdk } from "./target.ts";

export type RunState = "idle" | "starting" | "running" | "exited" | "error";

export interface PendingResult {
  exitCode: number;
  output: string;
  omittedChars?: number;
}

export interface RunRecord {
  threadId: string;
  command: string;
  nonce: string;
  language: string;
  reported: boolean;
  initialCols?: number;
  pending?: PendingResult;
  deliveryUncertain?: boolean;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface TerminalChunk {
  dataBase64: string;
  seq: number;
}

export interface TerminalOutputLike {
  chunks: readonly TerminalChunk[];
  exitCode: number | null;
  nextSeq: number;
  status: "starting" | "running" | "exited" | "disconnected";
  truncated: boolean;
}

export interface TerminalSessionSdk extends TargetResolutionSdk {
  terminals: {
    create(args: {
      scope: { kind: "thread"; threadId: string };
      start: { mode: "argv"; argv: string[] };
      cols: number;
      rows: number;
      title: string;
    }): Promise<{ id: string }>;
    close(args: { terminalId: string; mode: "force" }): Promise<unknown>;
    input(args: { terminalId: string; dataBase64: string }): Promise<unknown>;
    resize(args: { terminalId: string; cols: number; rows: number }): Promise<unknown>;
    output(args: {
      terminalId: string;
      tailBytes?: number;
      sinceSeq?: number;
      signal?: AbortSignal;
    }): Promise<TerminalOutputLike>;
  };
  threads: TargetResolutionSdk["threads"] & {
    send(args: {
      threadId: string;
      mode: "queue-if-active";
      input: Array<{
        type: "text";
        text: string;
        mentions: [];
        visibility: "agent-only";
      }>;
    }): Promise<unknown>;
  };
}

export interface DisposableLike {
  dispose(): void;
}

export interface MarkerLike extends DisposableLike {
  readonly line: number;
  readonly isDisposed: boolean;
}

export interface BufferLineLike {
  readonly isWrapped: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface TerminalLike {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: {
    readonly active: {
      readonly type: "normal" | "alternate";
      readonly baseY: number;
      readonly cursorY: number;
      getLine(y: number): BufferLineLike | undefined;
    };
    onBufferChange(listener: () => void): DisposableLike;
  };
  readonly parser: {
    registerOscHandler(ident: number, callback: (data: string) => boolean): DisposableLike;
  };
  registerMarker(cursorYOffset?: number): MarkerLike | undefined;
  write(data: string | Uint8Array, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  focus(): void;
  onData(listener: (data: string) => void): DisposableLike;
  onWriteParsed(listener: () => void): DisposableLike;
}

export const MIN_ROWS = 3;
/** The pty always gets this height, so full-screen programs lay out for the capped window. */
export const MAX_ROWS = 14;
export const POLL_FAST_MS = 60;
export const POLL_IDLE_MAX_MS = 250;
export const POLL_RETRY_BASE_MS = 250;
export const POLL_RETRY_MAX_MS = 4000;
export const MAX_POLL_RETRIES = 5;

const TRUNCATED_PREFIX = "[output truncated before attach]";

export function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Stable fence key derived solely from feed data, never from mount order. */
export function makeFenceKey(params: {
  threadId: string;
  turnId?: string | null;
  messageId: string;
  language: string;
  index: number;
  command: string;
}): string {
  return `${params.threadId}#${params.turnId ?? ""}#${params.messageId}#${params.language}#${params.index}#${hashText(params.command)}`;
}

const sessionStorageKey = (pluginId: string, fenceKey: string) => `${pluginId}:session:${fenceKey}`;
const runStorageKey = (pluginId: string, threadId: string, terminalId: string) =>
  `${pluginId}:run:${threadId}:${terminalId}`;

function defaultBackingStorage(): StorageLike | null {
  try {
    return typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * Per-tab store backed by `sessionStorage` with an in-memory fallback map and session
 * subscriptions so storage errors or quick unmount/remounts never orphan a created terminal.
 */
export class RunStore {
  private readonly memory = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly backing: StorageLike | null;

  constructor(backing: StorageLike | null = defaultBackingStorage()) {
    this.backing = backing;
  }

  private getItem(key: string): string | null {
    if (this.memory.has(key)) return this.memory.get(key) ?? null;
    try {
      const value = this.backing?.getItem(key) ?? null;
      if (value !== null) this.memory.set(key, value);
      return value;
    } catch {
      return null;
    }
  }

  private setItem(key: string, value: string): void {
    this.memory.set(key, value);
    try {
      this.backing?.setItem(key, value);
    } catch {
      // Keep in-memory copy so the live tab retains session & pending delivery state.
    }
  }

  private removeItem(key: string): void {
    this.memory.delete(key);
    try {
      this.backing?.removeItem(key);
    } catch {
      // Ignore storage errors on cleanup.
    }
  }

  private notifySession(key: string): void {
    const subs = this.listeners.get(key);
    if (subs === undefined) return;
    for (const listener of Array.from(subs)) listener();
  }

  subscribeSession(pluginId: string, fenceKey: string | null, listener: () => void): () => void {
    if (fenceKey === null) return () => {};
    const key = sessionStorageKey(pluginId, fenceKey);
    let subs = this.listeners.get(key);
    if (subs === undefined) {
      subs = new Set();
      this.listeners.set(key, subs);
    }
    subs.add(listener);
    return () => {
      subs.delete(listener);
      if (subs.size === 0) this.listeners.delete(key);
    };
  }

  getSession(pluginId: string, fenceKey: string | null): string | null {
    return fenceKey === null ? null : this.getItem(sessionStorageKey(pluginId, fenceKey));
  }

  setSession(pluginId: string, fenceKey: string | null, terminalId: string | null): void {
    if (fenceKey === null) return;
    const key = sessionStorageKey(pluginId, fenceKey);
    if (terminalId === null) this.removeItem(key);
    else this.setItem(key, terminalId);
    this.notifySession(key);
  }

  readRun(pluginId: string, threadId: string, terminalId: string): RunRecord | null {
    const raw = this.getItem(runStorageKey(pluginId, threadId, terminalId));
    if (raw === null) return null;
    try {
      const value = JSON.parse(raw) as Partial<RunRecord>;
      if (typeof value.command !== "string" || typeof value.nonce !== "string") return null;
      const pending =
        value.pending !== undefined &&
        value.pending !== null &&
        typeof value.pending.exitCode === "number" &&
        typeof value.pending.output === "string"
          ? {
              exitCode: value.pending.exitCode,
              output: value.pending.output,
              ...(typeof value.pending.omittedChars === "number" && value.pending.omittedChars > 0
                ? { omittedChars: value.pending.omittedChars }
                : {}),
            }
          : undefined;
      return {
        threadId: typeof value.threadId === "string" ? value.threadId : threadId,
        command: value.command,
        nonce: value.nonce,
        language: typeof value.language === "string" ? value.language : "sh",
        reported: value.reported === true,
        ...(typeof value.initialCols === "number" && Number.isFinite(value.initialCols)
          ? { initialCols: value.initialCols }
          : {}),
        ...(pending !== undefined ? { pending } : {}),
        ...(value.deliveryUncertain === true ? { deliveryUncertain: true } : {}),
      };
    } catch {
      return null;
    }
  }

  writeRun(pluginId: string, threadId: string, terminalId: string, record: RunRecord): void {
    this.setItem(runStorageKey(pluginId, threadId, terminalId), JSON.stringify(record));
  }

  updateRun(
    pluginId: string,
    threadId: string,
    terminalId: string,
    patch: Partial<RunRecord>,
  ): RunRecord | null {
    const current = this.readRun(pluginId, threadId, terminalId);
    if (current === null) return null;
    const next: RunRecord = { ...current, ...patch };
    if ("pending" in patch && patch.pending === undefined) delete next.pending;
    if ("deliveryUncertain" in patch && patch.deliveryUncertain === false) delete next.deliveryUncertain;
    this.writeRun(pluginId, threadId, terminalId, next);
    return next;
  }

  deleteRun(pluginId: string, threadId: string, terminalId: string): void {
    this.removeItem(runStorageKey(pluginId, threadId, terminalId));
  }
}

export const defaultRunStore = new RunStore();

export type DeliveryOutcome =
  | { status: "sent" }
  | { status: "skipped" }
  | { status: "error"; message: string; uncertain: boolean };

/**
 * Returns true when an error indicates an ambiguous transport outcome (timeout/abort/dropped fetch)
 * where the server may already have accepted the submission; definite SDK/HTTP rejections return false.
 */
export function isUncertainDeliveryError(cause: unknown): boolean {
  if (typeof cause === "object" && cause !== null) {
    const rec = cause as { name?: unknown; status?: unknown; statusCode?: unknown };
    if (typeof rec.status === "number" || typeof rec.statusCode === "number") return false;
    if (rec.name === "AbortError" || rec.name === "TimeoutError") return true;
  }
  const msg = errorText(cause);
  return /\b(timeout|timed out|aborted|abort|econnreset|socket hang up|failed to fetch|networkerror|load failed)\b/i.test(
    msg,
  );
}

/**
 * Coordinates delivery of finished run results to `sdk.threads.send`:
 * - Marks `reported: true` ONLY after `sdk.threads.send` resolves.
 * - Deduplicates concurrent attempts by `(pluginId, threadId, terminalId)`.
 * - Retains bounded `pending` on failure so reattach or explicit retry can complete delivery.
 */
export class DeliveryCoordinator {
  private readonly inFlight = new Map<string, Promise<DeliveryOutcome>>();

  deliverPending(
    sdk: Pick<TerminalSessionSdk, "threads">,
    store: RunStore,
    pluginId: string,
    threadId: string,
    terminalId: string,
    options: { manualRetry?: boolean } = {},
  ): Promise<DeliveryOutcome> {
    const key = `${pluginId}:${threadId}:${terminalId}`;
    const existing = this.inFlight.get(key);
    if (existing !== undefined) return existing;

    const run = store.readRun(pluginId, threadId, terminalId);
    if (run === null || run.reported || run.pending === undefined) {
      return Promise.resolve({ status: "skipped" });
    }
    if (run.deliveryUncertain === true && options.manualRetry !== true) {
      return Promise.resolve({
        status: "error",
        message: "Previous send timed out or lost connection; click Retry send if the agent did not receive the result.",
        uncertain: true,
      });
    }

    const pending = run.pending;
    const promise = (async (): Promise<DeliveryOutcome> => {
      try {
        await sdk.threads.send({
          threadId: run.threadId,
          mode: "queue-if-active",
          input: [
            {
              type: "text",
              text: resultMessage(
                run.command,
                pending.exitCode,
                pending.output,
                run.language,
                terminalId,
                pending.omittedChars ?? 0,
              ),
              mentions: [],
              visibility: "agent-only",
            },
          ],
        });
        store.updateRun(pluginId, threadId, terminalId, {
          reported: true,
          pending: undefined,
          deliveryUncertain: false,
        });
        return { status: "sent" };
      } catch (cause) {
        const uncertain = isUncertainDeliveryError(cause);
        store.updateRun(pluginId, threadId, terminalId, {
          reported: false,
          deliveryUncertain: uncertain,
        });
        return {
          status: "error",
          message: `Could not send the result: ${errorText(cause)}`,
          uncertain,
        };
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }
}

export const defaultDeliveryCoordinator = new DeliveryCoordinator();

/**
 * Synchronous launch guard wrapping `close` -> `resolveShellTarget` -> `terminals.create`
 * so double-clicks (or quick unmount/remounts for the same fenceKey) cannot spawn duplicates.
 */
export class LaunchGuard {
  private readonly lockedKeys = new Set<string>();

  isLocked(key = "__default__"): boolean {
    return this.lockedKeys.has(key);
  }

  async runExclusive<T>(
    fn: () => Promise<T>,
    key = "__default__",
  ): Promise<{ executed: true; value: T } | { executed: false }> {
    if (this.lockedKeys.has(key)) return { executed: false };
    this.lockedKeys.add(key);
    try {
      const value = await fn();
      return { executed: true, value };
    } finally {
      this.lockedKeys.delete(key);
    }
  }
}

export const defaultLaunchGuard = new LaunchGuard();

export interface LaunchTerminalParams {
  sdk: TerminalSessionSdk;
  store: RunStore;
  pluginId: string;
  threadId: string;
  fenceKey: string | null;
  command: string;
  initialCols: number;
  previousTerminalId: string | null;
  nonceFactory?: () => string;
}

export async function launchTerminalSession(params: LaunchTerminalParams): Promise<{
  terminalId: string;
  record: RunRecord;
}> {
  const { sdk, store, pluginId, threadId, fenceKey, command, initialCols, previousTerminalId } = params;
  if (previousTerminalId !== null) {
    store.deleteRun(pluginId, threadId, previousTerminalId);
    store.setSession(pluginId, fenceKey, null);
    await sdk.terminals.close({ terminalId: previousTerminalId, mode: "force" }).catch(() => {});
  }
  const nonce = (params.nonceFactory ?? newNonce)();
  const target = await resolveShellTarget(sdk, threadId);
  const argv = wrapperArgv(command, nonce, target);
  const session = await sdk.terminals.create({
    scope: { kind: "thread", threadId },
    start: { mode: "argv", argv },
    cols: initialCols,
    rows: MAX_ROWS,
    title: terminalTitle(command),
  });
  const record: RunRecord = {
    threadId,
    command,
    nonce,
    language: target.kind === "windows" ? "powershell" : "sh",
    reported: false,
    initialCols,
  };
  store.writeRun(pluginId, threadId, session.id, record);
  store.setSession(pluginId, fenceKey, session.id);
  return { terminalId: session.id, record };
}

/** Rendered text from `fromLine` to the cursor, with wrapped rows rejoined. */
export function bufferText(term: TerminalLike, fromLine: number): string {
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

function withTruncatedNote(output: string): string {
  const trimmed = output.trim();
  return trimmed === "" ? TRUNCATED_PREFIX : `${TRUNCATED_PREFIX}\n${output}`;
}

export function isPermanentTerminalError(cause: unknown): boolean {
  if (typeof cause === "object" && cause !== null) {
    const rec = cause as { status?: unknown; statusCode?: unknown; code?: unknown };
    if (rec.status === 404 || rec.status === 410 || rec.statusCode === 404 || rec.statusCode === 410) {
      return true;
    }
    if (rec.code === "terminal_not_found" || rec.code === "not_found") return true;
  }
  return /\b(404|not found|no such terminal|unknown terminal|terminal_not_found)\b/i.test(errorText(cause));
}

export interface AttachSessionOptions {
  sdk: TerminalSessionSdk;
  store?: RunStore;
  delivery?: DeliveryCoordinator;
  pluginId: string;
  threadId: string;
  terminalId: string;
  term: TerminalLike;
  getAutoSend: () => boolean | undefined;
  onState: (state: RunState) => void;
  onError: (error: string | null, canRetrySend?: boolean) => void;
  onNotice?: (notice: string | null) => void;
  pollFastMs?: number;
  pollIdleMaxMs?: number;
  pollRetryBaseMs?: number;
  pollRetryMaxMs?: number;
  maxPollRetries?: number;
  resizeDebounceMs?: number;
}

export interface AttachedSessionHandle {
  markHandedOffToPanel(): void;
  focusInline(): Promise<void>;
  syncSize(proposedCols: number | undefined, hostVisible: boolean): void;
  reconcilePendingDelivery(manualRetry?: boolean): Promise<void>;
  dispose(): void;
}

/**
 * Attaches an xterm-like view to a running/exited BB terminal session.
 * Handles replay suppression, OSC lifecycle verification, ConPTY normalization,
 * retryable polling with truncation awareness, Panel handoff/restore, and confirmed delivery.
 */
export function attachTerminalSession(options: AttachSessionOptions): AttachedSessionHandle {
  const {
    sdk,
    pluginId,
    threadId,
    terminalId,
    term,
    getAutoSend,
    onState,
    onError,
    onNotice,
    pollFastMs = POLL_FAST_MS,
    pollIdleMaxMs = POLL_IDLE_MAX_MS,
    pollRetryBaseMs = POLL_RETRY_BASE_MS,
    pollRetryMaxMs = POLL_RETRY_MAX_MS,
    maxPollRetries = MAX_POLL_RETRIES,
    resizeDebounceMs = 120,
  } = options;
  const store = options.store ?? defaultRunStore;
  const delivery = options.delivery ?? defaultDeliveryCoordinator;

  const initialRun = store.readRun(pluginId, threadId, terminalId);
  const isWindows = initialRun?.language === "powershell";
  let handedOffToPanel = false;
  let lastSentSize: { cols: number; rows: number } | null =
    initialRun?.initialCols !== undefined ? { cols: initialRun.initialCols, rows: MAX_ROWS } : null;

  let disposed = false;
  let replaying = true;
  let started = false;
  let sawTruncatedReplay = false;
  let outputStart: MarkerLike | undefined;
  let pendingAbortOutput: string | null = null;
  let wakePoll: (() => void) | null = null;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;

  const reconcilePendingDelivery = async (manualRetry = false): Promise<void> => {
    if (disposed) return;
    const autoSend = getAutoSend();
    if (autoSend === undefined && !manualRetry) return;
    const run = store.readRun(pluginId, threadId, terminalId);
    if (run === null || run.reported || run.pending === undefined) return;
    if (autoSend === false && !manualRetry) {
      store.updateRun(pluginId, threadId, terminalId, {
        reported: true,
        pending: undefined,
        deliveryUncertain: false,
      });
      onError(null, false);
      return;
    }
    const outcome = await delivery.deliverPending(sdk, store, pluginId, threadId, terminalId, { manualRetry });
    if (disposed) return;
    if (outcome.status === "sent" || outcome.status === "skipped") {
      onError(null, false);
    } else {
      onError(outcome.message, true);
    }
  };

  const finishRun = (exitCode: number, output: string) => {
    if (disposed) return;
    const run = store.readRun(pluginId, threadId, terminalId);
    if (run === null || run.reported || run.pending !== undefined) return;
    const autoSend = getAutoSend();
    if (autoSend === false) {
      store.updateRun(pluginId, threadId, terminalId, {
        reported: true,
        pending: undefined,
        deliveryUncertain: false,
      });
      return;
    }
    const clipped = clipOutput(output);
    store.updateRun(pluginId, threadId, terminalId, {
      pending: {
        exitCode,
        output: clipped.text,
        ...(clipped.omittedChars > 0 ? { omittedChars: clipped.omittedChars } : {}),
      },
      deliveryUncertain: false,
    });
    if (autoSend === true) {
      void reconcilePendingDelivery(false);
    }
  };

  const oscSub = term.parser.registerOscHandler(EXIT_OSC, (data) => {
    const run = store.readRun(pluginId, threadId, terminalId);
    const signal = run === null ? null : parseWrapperOsc(data, run.nonce);
    if (run === null || signal === null) return false;
    if (signal.kind === "start") {
      started = true;
      outputStart?.dispose();
      outputStart = term.registerMarker(0);
      return true;
    }
    // Reject forged/early completion markers before `start` unless initial replay was truncated.
    if (!started && !sawTruncatedReplay) return true;
    if (run.reported || run.pending !== undefined) return true;

    const fromLine = outputStart !== undefined && !outputStart.isDisposed ? outputStart.line : 0;
    const rawCaptured = bufferText(term, fromLine);
    const captured = !started && sawTruncatedReplay ? withTruncatedNote(rawCaptured) : rawCaptured;

    if (signal.kind === "aborted") {
      pendingAbortOutput = captured;
      wakePoll?.();
      return true;
    }
    if (signal.kind === "prompt") {
      finishRun(130, pendingAbortOutput ?? captured);
      return true;
    }
    finishRun(signal.code, captured);
    return true;
  });

  const abort = new AbortController();
  const inputSub = term.onData((data) => {
    if (disposed || replaying || handedOffToPanel) return;
    void sdk.terminals
      .input({ terminalId, dataBase64: encodeBase64(data) })
      .catch(() => {})
      .then(() => wakePoll?.());
  });

  const sendResize = async (cols: number, rows: number): Promise<void> => {
    if (disposed || handedOffToPanel) return;
    try {
      await sdk.terminals.resize({ terminalId, cols, rows });
      if (!disposed && !handedOffToPanel) {
        lastSentSize = { cols, rows };
      }
    } catch {
      // Do not update lastSentSize on failed resize so the next interaction retries.
    }
  };

  const syncSize = (proposedCols: number | undefined, hostVisible: boolean) => {
    if (disposed || !hostVisible) return;
    if (proposedCols === undefined || !Number.isFinite(proposedCols) || proposedCols < 2) return;
    if (proposedCols !== term.cols) term.resize(proposedCols, term.rows);
    if (handedOffToPanel) return;
    const prev = lastSentSize;
    if (prev !== null && prev.rows === MAX_ROWS && Math.abs(proposedCols - prev.cols) <= 2) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      if (disposed || handedOffToPanel) return;
      void sendResize(term.cols, MAX_ROWS);
    }, resizeDebounceMs);
  };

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
  const sanitizer = isWindows ? new ConPtySanitizer() : null;

  // Attempt delivery immediately if a prior mount left an unconfirmed pending result.
  void reconcilePendingDelivery(false);

  void (async () => {
    let sinceSeq: number | undefined;
    let delay = pollFastMs;
    let consecutiveErrors = 0;

    while (!disposed) {
      let woken = false;
      try {
        const isInitialPoll = sinceSeq === undefined;
        const out = await sdk.terminals.output({
          terminalId,
          ...(isInitialPoll ? { tailBytes: 256 * 1024 } : { sinceSeq }),
          signal: abort.signal,
        });
        if (disposed) return;
        consecutiveErrors = 0;

        if (isInitialPoll && out.truncated) {
          sawTruncatedReplay = true;
        }

        if (decoder !== null && sanitizer !== null) {
          let batch = "";
          for (const chunk of out.chunks) {
            batch += decoder.decode(decodeBase64(chunk.dataBase64), { stream: true });
          }
          if (batch !== "") {
            const cleaned = sanitizer.push(batch);
            if (cleaned !== "") term.write(cleaned);
          } else if (sanitizer.hasPending()) {
            const flushed = sanitizer.flush();
            if (flushed !== "") term.write(flushed);
          }
        } else {
          for (const chunk of out.chunks) term.write(decodeBase64(chunk.dataBase64));
        }

        sinceSeq = out.nextSeq;

        if (out.status === "exited" || out.status === "disconnected") {
          if (decoder !== null && sanitizer !== null) {
            const tail = decoder.decode();
            const part = tail !== "" ? sanitizer.push(tail) : "";
            const rem = sanitizer.flush();
            if (part + rem !== "") term.write(part + rem);
          }
          term.write("", () => {
            if (disposed) return;
            replaying = false;
            if (out.status === "exited") {
              const run = store.readRun(pluginId, threadId, terminalId);
              if (run !== null && !run.reported && run.pending === undefined) {
                const rawCode = out.exitCode ?? 130;
                const code = isWindows ? normalizeWindowsExitCode(rawCode) : rawCode;
                const fromLine = outputStart !== undefined && !outputStart.isDisposed ? outputStart.line : 0;
                const rawOut = pendingAbortOutput ?? bufferText(term, fromLine);
                const output = !started && sawTruncatedReplay ? withTruncatedNote(rawOut) : rawOut;
                finishRun(code, output);
              }
            }
            onState("exited");
          });
          return;
        }

        if (isInitialPoll) {
          term.write("", () => {
            if (disposed) return;
            replaying = false;
            if (sawTruncatedReplay && !started) {
              const run = store.readRun(pluginId, threadId, terminalId);
              if (run !== null && !run.reported && run.pending === undefined) {
                onNotice?.(
                  "Earlier terminal output was truncated before attach; the command result marker may have scrolled out of the buffer.",
                );
              }
            }
          });
        }

        onState("running");
        delay = out.chunks.length > 0 ? pollFastMs : Math.min(delay * 2, pollIdleMaxMs);
      } catch (cause) {
        if (disposed || abort.signal.aborted) return;
        consecutiveErrors += 1;
        if (isPermanentTerminalError(cause) || consecutiveErrors >= maxPollRetries) {
          onState("error");
          onError(errorText(cause), false);
          return;
        }
        delay = Math.min(pollRetryBaseMs * 2 ** (consecutiveErrors - 1), pollRetryMaxMs);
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
      if (woken) delay = pollFastMs;
    }
  })();

  return {
    markHandedOffToPanel() {
      handedOffToPanel = true;
      lastSentSize = null;
      clearTimeout(resizeTimer);
      resizeTimer = undefined;
    },
    async focusInline() {
      if (disposed) return;
      const wasHandedOff = handedOffToPanel;
      handedOffToPanel = false;
      term.focus();
      const last = lastSentSize;
      const needsResize =
        wasHandedOff || last === null || last.cols !== term.cols || last.rows !== MAX_ROWS;
      if (needsResize) {
        await sendResize(term.cols, MAX_ROWS);
      }
    },
    syncSize,
    reconcilePendingDelivery,
    dispose() {
      disposed = true;
      abort.abort();
      wakePoll?.();
      clearTimeout(resizeTimer);
      resizeTimer = undefined;
      oscSub.dispose();
      inputSub.dispose();
      writeSub.dispose();
      bufferSub.dispose();
      outputStart?.dispose();
    },
  };
}
