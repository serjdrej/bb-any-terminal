import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeBase64 } from "./command.ts";
import {
  DeliveryCoordinator,
  LaunchGuard,
  MAX_ROWS,
  RunStore,
  attachTerminalSession,
  launchTerminalSession,
  makeFenceKey,
  type StorageLike,
  type TerminalLike,
  type TerminalOutputLike,
  type TerminalSessionSdk,
} from "./session.ts";

class FakeStorage implements StorageLike {
  readonly data = new Map<string, string>();
  failWrites = false;

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("QuotaExceededError");
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

/** Lightweight xterm-compatible terminal double supporting OSC 777, markers, DSR onData, and alt screen. */
class FakeTerminal implements TerminalLike {
  cols: number;
  rows: number;
  lines: string[] = [""];
  altMode = false;
  focused = false;
  rawWrites: string[] = [];

  private readonly oscHandlers = new Map<number, (data: string) => boolean>();
  private readonly dataListeners: Array<(data: string) => void> = [];
  private readonly writeParsedListeners: Array<() => void> = [];
  private readonly bufferChangeListeners: Array<() => void> = [];

  constructor(cols = 80, rows = MAX_ROWS) {
    this.cols = cols;
    this.rows = rows;
  }

  get buffer() {
    const self = this;
    return {
      get active() {
        return {
          get type(): "normal" | "alternate" {
            return self.altMode ? "alternate" : "normal";
          },
          baseY: 0,
          get cursorY() {
            return Math.max(0, self.lines.length - 1);
          },
          getLine(y: number) {
            const text = self.lines[y];
            if (text === undefined) return undefined;
            return {
              isWrapped: false,
              translateToString(trimRight?: boolean) {
                return trimRight ? text.replace(/\s+$/, "") : text;
              },
            };
          },
        };
      },
      onBufferChange(listener: () => void) {
        self.bufferChangeListeners.push(listener);
        return { dispose() {} };
      },
    };
  }

  get parser() {
    const self = this;
    return {
      registerOscHandler(ident: number, callback: (data: string) => boolean) {
        self.oscHandlers.set(ident, callback);
        return {
          dispose() {
            self.oscHandlers.delete(ident);
          },
        };
      },
    };
  }

  registerMarker(cursorYOffset = 0) {
    const line = Math.max(0, this.lines.length - 1 + cursorYOffset);
    let disposed = false;
    return {
      get line() {
        return line;
      },
      get isDisposed() {
        return disposed;
      },
      dispose() {
        disposed = true;
      },
    };
  }

  write(data: string | Uint8Array, callback?: () => void): void {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    this.rawWrites.push(text);
    // Process OSC 777, DSR (\x1b[6n), alternate screen, and plain lines in order.
    const tokenRe = /\x1b\]777;([^\x07]+)\x07|\x1b\[6n|\x1b\[\?1049([hl])/g;
    let cursor = 0;
    const appendPlain = (plain: string) => {
      const stripped = plain.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
      if (stripped === "") return;
      const parts = stripped.split("\n");
      this.lines[this.lines.length - 1] += parts[0]!;
      for (let i = 1; i < parts.length; i += 1) {
        this.lines.push(parts[i]!);
      }
    };
    for (const match of text.matchAll(tokenRe)) {
      const idx = match.index ?? 0;
      if (idx > cursor) appendPlain(text.slice(cursor, idx));
      if (match[1] !== undefined) {
        this.oscHandlers.get(777)?.(match[1]);
      } else if (match[0] === "\x1b[6n") {
        this.emitUserOrTerminalData("\x1b[1;1R");
      } else if (match[2] !== undefined) {
        this.altMode = match[2] === "h";
        for (const fn of this.bufferChangeListeners) fn();
      }
      cursor = idx + match[0].length;
    }
    if (cursor < text.length) appendPlain(text.slice(cursor));
    for (const fn of this.writeParsedListeners) fn();
    callback?.();
  }

  emitUserOrTerminalData(data: string): void {
    for (const fn of this.dataListeners) fn(data);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }

  focus(): void {
    this.focused = true;
  }

  onData(listener: (data: string) => void) {
    this.dataListeners.push(listener);
    return {
      dispose: () => {
        const idx = this.dataListeners.indexOf(listener);
        if (idx >= 0) this.dataListeners.splice(idx, 1);
      },
    };
  }

  onWriteParsed(listener: () => void) {
    this.writeParsedListeners.push(listener);
    return { dispose() {} };
  }
}

function makeChunk(text: string, seq: number) {
  return { dataBase64: encodeBase64(text), seq };
}

function makeMockSdk(overrides: {
  create?: TerminalSessionSdk["terminals"]["create"];
  close?: TerminalSessionSdk["terminals"]["close"];
  input?: TerminalSessionSdk["terminals"]["input"];
  resize?: TerminalSessionSdk["terminals"]["resize"];
  output?: TerminalSessionSdk["terminals"]["output"];
  send?: TerminalSessionSdk["threads"]["send"];
} = {}): TerminalSessionSdk {
  return {
    threads: {
      async get() {
        return { environmentId: "env_1" };
      },
      async storageLocation() {
        return { hostId: "host_win", storageRootPath: "C:\\Users\\demo\\.bb\\storage" };
      },
      send: overrides.send ?? (async () => ({ ok: true })),
    },
    environments: {
      async get() {
        return { hostId: "host_win", path: "C:\\work" };
      },
    },
    hosts: {
      async directory() {
        return { directory: "C:\\Users\\demo", roots: ["C:\\"] };
      },
      async pathsExist() {
        return { existence: { "C:\\Program Files\\PowerShell\\7\\pwsh.exe": true } };
      },
    },
    terminals: {
      create: overrides.create ?? (async () => ({ id: "term_1" })),
      close: overrides.close ?? (async () => ({})),
      input: overrides.input ?? (async () => ({})),
      resize: overrides.resize ?? (async () => ({})),
      output:
        overrides.output ??
        (async () => ({ chunks: [], exitCode: null, nextSeq: 1, status: "running", truncated: false })),
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("#1 LaunchGuard prevents double-click duplicate terminals and RunStore survives sessionStorage write errors", async () => {
  const storage = new FakeStorage();
  storage.failWrites = true;
  const store = new RunStore(storage);
  const guard = new LaunchGuard();
  let createCalls = 0;
  let closeCalls = 0;
  let releaseCreate!: () => void;
  const gate = new Promise<void>((r) => {
    releaseCreate = r;
  });

  const sdk = makeMockSdk({
    async close() {
      closeCalls += 1;
    },
    async create() {
      createCalls += 1;
      await gate;
      return { id: `term_${createCalls}` };
    },
  });

  const fenceKey = makeFenceKey({
    threadId: "thr_1",
    turnId: "turn_1",
    messageId: "msg_1",
    language: "pwsh",
    index: 0,
    command: "Write-Output hi",
  });

  const p1 = guard.runExclusive(() =>
    launchTerminalSession({
      sdk,
      store,
      pluginId: "any-terminal",
      threadId: "thr_1",
      fenceKey,
      command: "Write-Output hi",
      initialCols: 100,
      previousTerminalId: "term_old",
    }),
  );
  // Second rapid click while close + create are still in flight
  const p2 = guard.runExclusive(() =>
    launchTerminalSession({
      sdk,
      store,
      pluginId: "any-terminal",
      threadId: "thr_1",
      fenceKey,
      command: "Write-Output hi",
      initialCols: 100,
      previousTerminalId: "term_old",
    }),
  );

  const r2 = await p2;
  assert.equal(r2.executed, false);
  releaseCreate();
  const r1 = await p1;
  assert.equal(r1.executed, true);
  assert.equal(createCalls, 1);
  assert.equal(closeCalls, 1);

  // Even though sessionStorage.setItem threw QuotaExceededError, RunStore kept session + RunRecord in memory!
  assert.equal(store.getSession("any-terminal", fenceKey), "term_1");
  const rec = store.readRun("any-terminal", "thr_1", "term_1");
  assert.equal(rec?.command, "Write-Output hi");
});

test("#4 delayed exited (450ms after aborted) reports real exit code 4 instead of 130, and uint32 -1 normalizes", async () => {
  const store = new RunStore(new FakeStorage());
  const delivery = new DeliveryCoordinator();
  store.writeRun("any-terminal", "thr_1", "term_exit4", {
    threadId: "thr_1",
    command: "exit 4",
    nonce: "n4",
    language: "powershell",
    reported: false,
    initialCols: 80,
  });

  const sent: string[] = [];
  let pollCount = 0;
  const startedAt = Date.now();
  const sdk = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      pollCount += 1;
      if (pollCount === 1) {
        return {
          chunks: [
            makeChunk(
              "\x1b]777;bb-any-terminal;n4;start\x07BEFORE_EXIT\r\n\x1b]777;bb-any-terminal;n4;aborted\x07",
              1,
            ),
          ],
          exitCode: null,
          nextSeq: 2,
          status: "running",
          truncated: false,
        };
      }
      if (Date.now() - startedAt < 450) {
        return { chunks: [], exitCode: null, nextSeq: 2, status: "running", truncated: false };
      }
      return { chunks: [], exitCode: 4, nextSeq: 2, status: "exited", truncated: false };
    },
    async send(args) {
      sent.push(args.input[0]!.text);
    },
  });

  const term = new FakeTerminal();
  const states: string[] = [];
  const handle = attachTerminalSession({
    sdk,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_exit4",
    term,
    getAutoSend: () => true,
    onState: (s) => states.push(s),
    onError: () => {},
    pollFastMs: 25,
    pollIdleMaxMs: 40,
  });

  await sleep(600);
  handle.dispose();

  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Exit code: 4\n/);
  assert.match(sent[0]!, /BEFORE_EXIT/);
  assert.ok(states.includes("exited"));

  // Now verify uint32 exitCode 4294967295 normalizes to -1
  store.writeRun("any-terminal", "thr_1", "term_neg", {
    threadId: "thr_1",
    command: "exit -1",
    nonce: "nneg",
    language: "powershell",
    reported: false,
  });
  const sentNeg: string[] = [];
  const sdkNeg = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      return {
        chunks: [makeChunk("\x1b]777;bb-any-terminal;nneg;start\x07\x1b]777;bb-any-terminal;nneg;aborted\x07", 1)],
        exitCode: 4294967295,
        nextSeq: 2,
        status: "exited",
        truncated: false,
      };
    },
    async send(args) {
      sentNeg.push(args.input[0]!.text);
    },
  });
  const hNeg = attachTerminalSession({
    sdk: sdkNeg,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_neg",
    term: new FakeTerminal(),
    getAutoSend: () => true,
    onState: () => {},
    onError: () => {},
    pollFastMs: 10,
  });
  await sleep(80);
  hNeg.dispose();
  assert.equal(sentNeg.length, 1);
  assert.match(sentNeg[0]!, /Exit code: -1\n/);
});

test("#4 prompt signal after aborted immediately reports 130 (Ctrl-C) while shell stays running", async () => {
  const store = new RunStore(new FakeStorage());
  const delivery = new DeliveryCoordinator();
  store.writeRun("any-terminal", "thr_1", "term_ctrlc", {
    threadId: "thr_1",
    command: "Start-Sleep 30",
    nonce: "nc",
    language: "powershell",
    reported: false,
  });

  const sent: string[] = [];
  let poll = 0;
  const sdk = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      poll += 1;
      if (poll === 1) {
        return {
          chunks: [
            makeChunk(
              "\x1b]777;bb-any-terminal;nc;start\x07PARTIAL\r\n\x1b]777;bb-any-terminal;nc;aborted\x07\x1b]777;bb-any-terminal;nc;prompt\x07PS C:\\>",
              1,
            ),
          ],
          exitCode: null,
          nextSeq: 2,
          status: "running",
          truncated: false,
        };
      }
      return { chunks: [], exitCode: null, nextSeq: 2, status: "running", truncated: false };
    },
    async send(args) {
      sent.push(args.input[0]!.text);
    },
  });

  const handle = attachTerminalSession({
    sdk,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_ctrlc",
    term: new FakeTerminal(),
    getAutoSend: () => true,
    onState: () => {},
    onError: () => {},
    pollFastMs: 20,
  });

  await sleep(80);
  handle.dispose();

  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Exit code: 130\n/);
  assert.match(sent[0]!, /PARTIAL/);
  assert.doesNotMatch(sent[0]!, /PS C:\\>/);
});

test("#7 unconfirmed threads.send error and settings-loading unmount both retry cleanly on reattach without duplicates", async () => {
  const store = new RunStore(new FakeStorage());
  const delivery = new DeliveryCoordinator();

  // Scenario A: threads.send fails with a server error -> reported stays false -> reattach retries and succeeds
  store.writeRun("any-terminal", "thr_1", "term_retry", {
    threadId: "thr_1",
    command: "echo hi",
    nonce: "nr",
    language: "sh",
    reported: false,
  });

  let sendAttempts = 0;
  const sdk = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      return {
        chunks: [makeChunk("\x1b]777;bb-any-terminal;nr;start\x07hi\r\n\x1b]777;bb-any-terminal;nr;exit;0\x07", 1)],
        exitCode: null,
        nextSeq: 2,
        status: "running",
        truncated: false,
      };
    },
    async send() {
      sendAttempts += 1;
      if (sendAttempts === 1) {
        const err = Object.assign(new Error("Service Unavailable"), { status: 503 });
        throw err;
      }
      return { ok: true };
    },
  });

  const errors: Array<{ msg: string | null; retryable: boolean | undefined }> = [];
  const h1 = attachTerminalSession({
    sdk,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_retry",
    term: new FakeTerminal(),
    getAutoSend: () => true,
    onState: () => {},
    onError: (msg, retryable) => errors.push({ msg, retryable }),
    pollFastMs: 20,
  });
  await sleep(80);
  h1.dispose();

  assert.equal(sendAttempts, 1);
  assert.equal(store.readRun("any-terminal", "thr_1", "term_retry")?.reported, false);
  assert.ok(store.readRun("any-terminal", "thr_1", "term_retry")?.pending !== undefined);
  assert.ok(errors.some((e) => e.msg !== null && e.retryable === true));

  // Reattach: pending result is retried and now confirmed -> reported becomes true
  const h2 = attachTerminalSession({
    sdk,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_retry",
    term: new FakeTerminal(),
    getAutoSend: () => true,
    onState: () => {},
    onError: () => {},
    pollFastMs: 20,
  });
  await sleep(80);
  h2.dispose();

  assert.equal(sendAttempts, 2);
  assert.equal(store.readRun("any-terminal", "thr_1", "term_retry")?.reported, true);
  assert.equal(store.readRun("any-terminal", "thr_1", "term_retry")?.pending, undefined);

  // Scenario B: finishes while autoSend is undefined, unmounts, remounts with autoSend=true -> sends once
  store.writeRun("any-terminal", "thr_1", "term_settings", {
    threadId: "thr_1",
    command: "echo delayed",
    nonce: "ns",
    language: "sh",
    reported: false,
  });
  let settingsSendCalls = 0;
  const sdkSettings = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      return {
        chunks: [makeChunk("\x1b]777;bb-any-terminal;ns;start\x07delayed\r\n\x1b]777;bb-any-terminal;ns;exit;0\x07", 1)],
        exitCode: null,
        nextSeq: 2,
        status: "running",
        truncated: false,
      };
    },
    async send() {
      settingsSendCalls += 1;
      return { ok: true };
    },
  });

  const hs1 = attachTerminalSession({
    sdk: sdkSettings,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_settings",
    term: new FakeTerminal(),
    getAutoSend: () => undefined,
    onState: () => {},
    onError: () => {},
    pollFastMs: 20,
  });
  await sleep(60);
  hs1.dispose();
  assert.equal(settingsSendCalls, 0);
  assert.equal(store.readRun("any-terminal", "thr_1", "term_settings")?.reported, false);
  assert.ok(store.readRun("any-terminal", "thr_1", "term_settings")?.pending !== undefined);

  // Remount with autoSend=true — and fire a concurrent deliverPending to confirm deduplication!
  const hs2 = attachTerminalSession({
    sdk: sdkSettings,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_settings",
    term: new FakeTerminal(),
    getAutoSend: () => true,
    onState: () => {},
    onError: () => {},
    pollFastMs: 20,
  });
  void delivery.deliverPending(sdkSettings, store, "any-terminal", "thr_1", "term_settings");
  await sleep(60);
  hs2.dispose();
  assert.equal(settingsSendCalls, 1);
  assert.equal(store.readRun("any-terminal", "thr_1", "term_settings")?.reported, true);
});

test("#8 ignores forged exit marker arriving before start on non-truncated stream", async () => {
  const store = new RunStore(new FakeStorage());
  const delivery = new DeliveryCoordinator();
  store.writeRun("any-terminal", "thr_1", "term_spoof", {
    threadId: "thr_1",
    command: "echo real",
    nonce: "nspoof",
    language: "sh",
    reported: false,
  });

  const sent: string[] = [];
  let poll = 0;
  const sdk = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      poll += 1;
      if (poll === 1) {
        // Forged exit;99 BEFORE start marker
        return {
          chunks: [makeChunk("\x1b]777;bb-any-terminal;nspoof;exit;99\x07", 1)],
          exitCode: null,
          nextSeq: 2,
          status: "running",
          truncated: false,
        };
      }
      if (poll === 2) {
        return {
          chunks: [makeChunk("\x1b]777;bb-any-terminal;nspoof;start\x07REAL_OUT\r\n\x1b]777;bb-any-terminal;nspoof;exit;0\x07", 2)],
          exitCode: null,
          nextSeq: 3,
          status: "running",
          truncated: false,
        };
      }
      return { chunks: [], exitCode: null, nextSeq: 3, status: "running", truncated: false };
    },
    async send(args) {
      sent.push(args.input[0]!.text);
    },
  });

  const h = attachTerminalSession({
    sdk,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_spoof",
    term: new FakeTerminal(),
    getAutoSend: () => true,
    onState: () => {},
    onError: () => {},
    pollFastMs: 20,
  });
  await sleep(100);
  h.dispose();

  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Exit code: 0\n/);
  assert.match(sent[0]!, /REAL_OUT/);
});

test("#9 and #14 Panel handoff suppresses inline input/resize and focusInline restores cols AND MAX_ROWS even when cols unchanged", async () => {
  const store = new RunStore(new FakeStorage());
  store.writeRun("any-terminal", "thr_1", "term_panel", {
    threadId: "thr_1",
    command: "top",
    nonce: "np",
    language: "sh",
    reported: false,
    initialCols: 80,
  });

  const resizes: Array<{ cols: number; rows: number }> = [];
  const inputs: string[] = [];
  let failNextResize = true;
  let poll = 0;

  const sdk = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      poll += 1;
      if (poll === 1) {
        // Replay contains DSR (\x1b[6n) which triggers term.onData("\x1b[1;1R")!
        return {
          chunks: [makeChunk("\x1b[6nREPLAYED_LINE\r\n", 1)],
          exitCode: null,
          nextSeq: 2,
          status: "running",
          truncated: false,
        };
      }
      return { chunks: [], exitCode: null, nextSeq: 2, status: "running", truncated: false };
    },
    async resize(args) {
      resizes.push({ cols: args.cols, rows: args.rows });
      if (failNextResize) {
        failNextResize = false;
        throw new Error("temporary resize failure");
      }
    },
    async input(args) {
      inputs.push(Buffer.from(args.dataBase64, "base64").toString("utf8"));
    },
  });

  const term = new FakeTerminal(80, MAX_ROWS);
  const h = attachTerminalSession({
    sdk,
    store,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_panel",
    term,
    getAutoSend: () => false,
    onState: () => {},
    onError: () => {},
    pollFastMs: 20,
    resizeDebounceMs: 10,
  });

  try {
    await sleep(60);
    // #14: DSR fired during initial replay MUST NOT be sent to sdk.terminals.input!
    assert.deepEqual(inputs, []);

    // #9: Hidden container ResizeObserver callback (hostVisible=false) must be ignored
    h.syncSize(2, false);
    await sleep(30);
    assert.equal(term.cols, 80);
    assert.equal(resizes.length, 0);

    // Hand off to Panel -> inline input and resizes are suppressed
    h.markHandedOffToPanel();
    term.emitUserOrTerminalData("\x1b[1;1R");
    h.syncSize(100, true);
    await sleep(30);
    assert.deepEqual(inputs, []);
    assert.equal(resizes.length, 0);

    // Return to inline with SAME cols (80) after Panel resized PTY to 120x60:
    term.resize(80, MAX_ROWS);
    await h.focusInline(); // First resize attempt fails -> must NOT cache size
    assert.deepEqual(resizes, [{ cols: 80, rows: MAX_ROWS }]);

    // Next focusInline retries because previous resize failed!
    await h.focusInline();
    assert.deepEqual(resizes, [
      { cols: 80, rows: MAX_ROWS },
      { cols: 80, rows: MAX_ROWS },
    ]);

    // Now inline is active again and replay is complete -> live input forwards normally
    term.emitUserOrTerminalData("ls\r");
    await sleep(20);
    assert.deepEqual(inputs, ["ls\r"]);
  } finally {
    h.dispose();
  }
});

test("#13 transient output poll error retries with backoff and truncated replay surfaces explicit notice", async () => {
  const store = new RunStore(new FakeStorage());
  store.writeRun("any-terminal", "thr_1", "term_flaky", {
    threadId: "thr_1",
    command: "long-cmd",
    nonce: "nf",
    language: "sh",
    reported: false,
  });

  let attempts = 0;
  const sdk = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      attempts += 1;
      if (attempts === 1) throw new Error("ECONNRESET");
      if (attempts === 2) {
        return {
          chunks: [makeChunk("TAIL_ONLY_LINE\r\n", 10)],
          exitCode: null,
          nextSeq: 11,
          status: "running",
          truncated: true,
        };
      }
      if (attempts === 3) throw new Error("temporary 502");
      return {
        chunks: [makeChunk("AFTER_RECOVERY\r\n", 11)],
        exitCode: null,
        nextSeq: 12,
        status: "running",
        truncated: false,
      };
    },
  });

  const notices: Array<string | null> = [];
  const errors: Array<string | null> = [];
  const states: string[] = [];
  const term = new FakeTerminal();

  const h = attachTerminalSession({
    sdk,
    store,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_flaky",
    term,
    getAutoSend: () => false,
    onState: (s) => states.push(s),
    onError: (e) => errors.push(e),
    onNotice: (n) => notices.push(n),
    pollFastMs: 15,
    pollIdleMaxMs: 25,
    pollRetryBaseMs: 15,
    pollRetryMaxMs: 30,
    maxPollRetries: 5,
  });

  await sleep(160);
  h.dispose();

  assert.ok(attempts >= 4, `expected retries, got ${attempts}`);
  assert.equal(errors.length, 0);
  assert.ok(states.includes("running"));
  assert.ok(notices.some((n) => n !== null && /truncated/i.test(n)));
});

test("#15 makeFenceKey is stable, order-independent, and distinguishes turn/message/language/index/command", () => {
  const a1 = makeFenceKey({
    threadId: "thr_1",
    turnId: "turn_1",
    messageId: "msg_1",
    language: "bash",
    index: 0,
    command: "echo a",
  });
  const a2 = makeFenceKey({
    threadId: "thr_1",
    turnId: "turn_1",
    messageId: "msg_1",
    language: "bash",
    index: 0,
    command: "echo a",
  });
  const b = makeFenceKey({
    threadId: "thr_1",
    turnId: "turn_1",
    messageId: "msg_1",
    language: "bash",
    index: 1,
    command: "echo a",
  });
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
});

test("#6 attachTerminalSession normalizes ConPTY repaint immediately following ?1049l in the same chunk", async () => {
  const store = new RunStore(new FakeStorage());
  store.writeRun("any-terminal", "thr_1", "term_tui", {
    threadId: "thr_1",
    command: "vim",
    nonce: "ntui",
    language: "powershell",
    reported: true,
  });

  const tuiChunk = `\x1b[?1049hTOP\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\x1b[5;1HSTATUS\x1b[?1049l${"\r\n\x1b[K".repeat(12)}\x1b[2;8H`;
  let poll = 0;
  const sdk = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      poll += 1;
      if (poll === 1) {
        return { chunks: [makeChunk(tuiChunk, 1)], exitCode: null, nextSeq: 2, status: "running", truncated: false };
      }
      return { chunks: [], exitCode: null, nextSeq: 2, status: "running", truncated: false };
    },
  });

  const term = new FakeTerminal();
  const h = attachTerminalSession({
    sdk,
    store,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_tui",
    term,
    getAutoSend: () => false,
    onState: () => {},
    onError: () => {},
    pollFastMs: 20,
  });
  try {
    await sleep(60);
    const written = term.rawWrites.join("");
    assert.ok(written.includes("\x1b[?1049hTOP\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\x1b[5;1HSTATUS\x1b[?1049l"));
    assert.ok(written.includes("\x1b[?1049l\x1b[J\x1b[2;8H"));
  } finally {
    h.dispose();
  }
});

test("#7 RunStore session subscriptions notify remounted cards and keyed LaunchGuard blocks duplicate launches", async () => {
  const store = new RunStore(new FakeStorage());
  const guard = new LaunchGuard();
  let notified = 0;
  const unsub = store.subscribeSession("any-terminal", "fk_1", () => {
    notified += 1;
  });

  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const sdk = makeMockSdk({
    async create() {
      await gate;
      return { id: "term_sub_1" };
    },
  });

  const p1 = guard.runExclusive(
    () =>
      launchTerminalSession({
        sdk,
        store,
        pluginId: "any-terminal",
        threadId: "thr_1",
        fenceKey: "fk_1",
        command: "echo hi",
        initialCols: 80,
        previousTerminalId: null,
      }),
    "any-terminal:fk_1",
  );
  assert.equal(guard.isLocked("any-terminal:fk_1"), true);
  assert.equal(guard.isLocked("any-terminal:fk_2"), false);

  const dup = await guard.runExclusive(async () => "nope", "any-terminal:fk_1");
  assert.equal(dup.executed, false);

  release();
  await p1;
  unsub();

  assert.equal(notified, 1);
  assert.equal(store.getSession("any-terminal", "fk_1"), "term_sub_1");
  assert.equal(guard.isLocked("any-terminal:fk_1"), false);
});

test("#8 pending.output is clipped before sessionStorage write and streaming chunks do not spam sessionStorage", async () => {
  const storage = new FakeStorage();
  let setCalls = 0;
  const origSet = storage.setItem.bind(storage);
  storage.setItem = (k, v) => {
    setCalls += 1;
    origSet(k, v);
  };
  const store = new RunStore(storage);
  const delivery = new DeliveryCoordinator();

  store.writeRun("any-terminal", "thr_1", "term_big", {
    threadId: "thr_1",
    command: "yes",
    nonce: "nbig",
    language: "sh",
    reported: false,
  });
  setCalls = 0;

  let poll = 0;
  const sent: string[] = [];
  const sdk = makeMockSdk({
    async output(): Promise<TerminalOutputLike> {
      poll += 1;
      if (poll === 1) {
        return {
          chunks: [makeChunk("\x1b]777;bb-any-terminal;nbig;start\x07", 1)],
          exitCode: null,
          nextSeq: 2,
          status: "running",
          truncated: false,
        };
      }
      if (poll === 2) {
        return {
          chunks: [makeChunk("y".repeat(50_000), 2)],
          exitCode: null,
          nextSeq: 3,
          status: "running",
          truncated: false,
        };
      }
      if (poll === 3) {
        return {
          chunks: [makeChunk("\x1b]777;bb-any-terminal;nbig;exit;0\x07", 3)],
          exitCode: null,
          nextSeq: 4,
          status: "running",
          truncated: false,
        };
      }
      return { chunks: [], exitCode: null, nextSeq: 4, status: "running", truncated: false };
    },
    async send(args) {
      sent.push(args.input[0]!.text);
    },
  });

  // Finish while autoSend is undefined so pending stays in storage for inspection
  let autoSend: boolean | undefined = undefined;
  const h = attachTerminalSession({
    sdk,
    store,
    delivery,
    pluginId: "any-terminal",
    threadId: "thr_1",
    terminalId: "term_big",
    term: new FakeTerminal(),
    getAutoSend: () => autoSend,
    onState: () => {},
    onError: () => {},
    pollFastMs: 15,
  });
  try {
    await sleep(120);
    // Streaming polls (1 and 2) wrote ZERO times to sessionStorage; only finishRun (poll 3) wrote once!
    assert.equal(setCalls, 1);
    const saved = store.readRun("any-terminal", "thr_1", "term_big");
    assert.ok(saved?.pending !== undefined);
    assert.equal(saved.pending.output.length, 20_000);
    assert.equal(saved.pending.omittedChars, 30_000);

    // Deliver now -> message includes exact omitted count!
    autoSend = true;
    await h.reconcilePendingDelivery(false);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /first 30000 chars omitted/);
  } finally {
    h.dispose();
  }
});
