import assert from "node:assert/strict";
import { test } from "node:test";
import type { ShellTarget } from "./command.ts";
import {
  classifyHostPath,
  extractWindowsUserHome,
  normalizeHostPath,
  pickWindowsShell,
  resolveShellTarget,
  windowsPwshCandidates,
  type TargetResolutionSdk,
} from "./target.ts";

test("normalizeHostPath strips Windows extended-length drive and UNC prefixes", () => {
  assert.equal(normalizeHostPath("\\\\?\\D:\\Users\\Alice\\.bb"), "D:\\Users\\Alice\\.bb");
  assert.equal(normalizeHostPath("\\\\?\\UNC\\fileserver\\share\\repo"), "\\\\fileserver\\share\\repo");
  assert.equal(normalizeHostPath("/Users/alice/repo"), "/Users/alice/repo");
});

test("classifyHostPath distinguishes Windows, POSIX, extended-length, and ambiguous paths", () => {
  assert.equal(classifyHostPath("C:\\work\\app"), "windows");
  assert.equal(classifyHostPath("D:/projects/app"), "windows");
  assert.equal(classifyHostPath("\\\\fileserver\\share\\repo"), "windows");
  assert.equal(classifyHostPath("\\\\?\\D:\\Users\\Alice\\.bb"), "windows");
  assert.equal(classifyHostPath("\\\\?\\UNC\\fileserver\\share\\repo"), "windows");
  assert.equal(classifyHostPath("/Users/bob/projects/bb"), "posix");
  assert.equal(classifyHostPath("/tmp"), "posix");
  // Ambiguous double-slash network path must return null so callers check host roots.
  assert.equal(classifyHostPath("//server/share"), null);
  assert.equal(classifyHostPath(""), null);
  assert.equal(classifyHostPath(null), null);
  assert.equal(classifyHostPath("relative/path"), null);
});

test("extractWindowsUserHome finds user profile directory including extended-length paths", () => {
  assert.equal(
    extractWindowsUserHome(["C:\\work\\app", "C:\\Users\\alice\\.bb\\thread-storage\\thr_1"]),
    "C:\\Users\\alice",
  );
  assert.equal(extractWindowsUserHome(["D:/Users/Alice/work"]), "D:\\Users\\Alice");
  assert.equal(extractWindowsUserHome(["\\\\?\\D:\\Users\\Alice\\.bb"]), "D:\\Users\\Alice");
  assert.equal(extractWindowsUserHome(["C:\\work\\app", "/Users/bob"]), null);
});

test("windowsPwshCandidates includes global, non-C drive, and per-user install paths without duplicates", () => {
  const withoutUser = windowsPwshCandidates(["C:\\work\\app"]);
  assert.equal(withoutUser[0], "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  assert.ok(withoutUser.includes("C:\\ProgramData\\chocolatey\\bin\\pwsh.exe"));
  assert.ok(!withoutUser.some((p) => p.includes("scoop")));

  const withExtendedD = windowsPwshCandidates(["\\\\?\\D:\\Users\\Alice\\.bb"]);
  assert.ok(withExtendedD.includes("D:\\Program Files\\PowerShell\\7\\pwsh.exe"));
  assert.ok(withExtendedD.includes("D:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe"));
  assert.ok(withExtendedD.includes("D:\\Users\\Alice\\scoop\\shims\\pwsh.exe"));
  assert.ok(withExtendedD.includes("D:\\Users\\Alice\\.dotnet\\tools\\pwsh.exe"));
  assert.equal(new Set(withExtendedD).size, withExtendedD.length);
});

test("pickWindowsShell chooses first existing candidate or falls back to powershell.exe", () => {
  const candidates = [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Users\\alice\\scoop\\shims\\pwsh.exe",
  ];
  assert.equal(
    pickWindowsShell(candidates, {
      "C:\\Program Files\\PowerShell\\7\\pwsh.exe": false,
      "C:\\Users\\alice\\scoop\\shims\\pwsh.exe": true,
    }),
    "C:\\Users\\alice\\scoop\\shims\\pwsh.exe",
  );
  assert.equal(pickWindowsShell(candidates, {}), "powershell.exe");
  assert.equal(pickWindowsShell(candidates, null), "powershell.exe");
});

test("resolveShellTarget detects POSIX host in one call and caches by hostId", async () => {
  let pathsExistCalls = 0;
  let threadGetCalls = 0;
  const sdk: TargetResolutionSdk = {
    threads: {
      async get() {
        threadGetCalls += 1;
        return { environmentId: "env_mac" };
      },
      async storageLocation() {
        return { hostId: "host_mac", storageRootPath: "/Users/bob/.bb/thread-storage/t1" };
      },
    },
    environments: {
      async get() {
        return { hostId: "host_mac", path: "/Users/bob/projects/bb" };
      },
    },
    hosts: {
      async directory() {
        return { directory: "/Users/bob", roots: ["/"] };
      },
      async pathsExist() {
        pathsExistCalls += 1;
        return { existence: {} };
      },
    },
  };
  const cache = new Map<string, ShellTarget>();
  assert.deepEqual(await resolveShellTarget(sdk, "thr_1", cache), { kind: "posix" });
  assert.equal(pathsExistCalls, 0);
  assert.equal(threadGetCalls, 0);
  assert.deepEqual(await resolveShellTarget(sdk, "thr_1", cache), { kind: "posix" });
});

test("resolveShellTarget detects Windows host via extended-length path and probes Scoop pwsh", async () => {
  let pathsExistCalls = 0;
  const probedPaths: string[] = [];
  const sdk: TargetResolutionSdk = {
    threads: {
      async get() {
        return { environmentId: "env_win" };
      },
      async storageLocation() {
        return { hostId: "host_ext", storageRootPath: "\\\\?\\D:\\Users\\Alice\\.bb\\thread-storage\\thr_1" };
      },
    },
    environments: {
      async get() {
        return { hostId: "host_ext", path: "D:\\work\\bb" };
      },
    },
    hosts: {
      async directory() {
        return { directory: "D:\\Users\\Alice", roots: ["C:\\", "D:\\"] };
      },
      async pathsExist({ paths }) {
        pathsExistCalls += 1;
        probedPaths.push(...paths);
        return {
          existence: {
            "D:\\Users\\Alice\\scoop\\shims\\pwsh.exe": true,
          },
        };
      },
    },
  };
  const cache = new Map<string, ShellTarget>();
  const inFlight = new Map<string, Promise<ShellTarget>>();
  const first = await resolveShellTarget(sdk, "thr_win", cache, inFlight);
  assert.deepEqual(first, { kind: "windows", shell: "D:\\Users\\Alice\\scoop\\shims\\pwsh.exe" });
  assert.equal(pathsExistCalls, 1);
  assert.ok(probedPaths.includes("D:\\Users\\Alice\\scoop\\shims\\pwsh.exe"));

  const second = await resolveShellTarget(sdk, "thr_win", cache, inFlight);
  assert.deepEqual(second, first);
  assert.equal(pathsExistCalls, 1);
});

test("resolveShellTarget deduplicates concurrent probes per hostId and never caches transport failures", async () => {
  let pathsExistCalls = 0;
  let shouldFail = true;
  let releaseSecond!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });

  const sdk: TargetResolutionSdk = {
    threads: {
      async get() {
        return { environmentId: null };
      },
      async storageLocation() {
        return { hostId: "host_flaky", storageRootPath: "C:\\Users\\demo\\.bb\\thread-storage\\t" };
      },
    },
    environments: {
      async get() {
        throw new Error("unused");
      },
    },
    hosts: {
      async directory() {
        return { directory: "C:\\Users\\demo", roots: ["C:\\"] };
      },
      async pathsExist() {
        pathsExistCalls += 1;
        if (shouldFail) {
          throw new Error("temporary transport error");
        }
        await gate;
        return {
          existence: {
            "C:\\Program Files\\PowerShell\\7\\pwsh.exe": true,
          },
        };
      },
    },
  };

  const cache = new Map<string, ShellTarget>();
  const inFlight = new Map<string, Promise<ShellTarget>>();

  // 1. Transient failure falls back to powershell.exe WITHOUT poisoning the cache.
  const first = await resolveShellTarget(sdk, "thr_1", cache, inFlight);
  assert.deepEqual(first, { kind: "windows", shell: "powershell.exe" });
  assert.equal(cache.has("host_flaky"), false);
  assert.equal(pathsExistCalls, 1);

  // 2. Two concurrent calls after recovery deduplicate into a single pathsExist probe and cache pwsh.exe.
  shouldFail = false;
  const p1 = resolveShellTarget(sdk, "thr_1", cache, inFlight);
  const p2 = resolveShellTarget(sdk, "thr_1", cache, inFlight);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pathsExistCalls, 2);
  releaseSecond();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { kind: "windows", shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" });
  assert.deepEqual(r2, r1);
  assert.equal(cache.get("host_flaky")?.kind, "windows");
});

test("resolveShellTarget disambiguates //server/share via host directory roots", async () => {
  const sdk: TargetResolutionSdk = {
    threads: {
      async get() {
        return { environmentId: "env_unc" };
      },
      async storageLocation() {
        return { hostId: "host_unc", storageRootPath: "//server/share/storage" };
      },
    },
    environments: {
      async get() {
        return { hostId: "host_unc", path: "//server/share/repo" };
      },
    },
    hosts: {
      async directory() {
        return { directory: "C:\\Users\\Alice", roots: ["C:\\"] };
      },
      async pathsExist() {
        return {
          existence: {
            "C:\\Program Files\\PowerShell\\7\\pwsh.exe": true,
          },
        };
      },
    },
  };
  const cache = new Map<string, ShellTarget>();
  const inFlight = new Map<string, Promise<ShellTarget>>();
  assert.deepEqual(await resolveShellTarget(sdk, "thr_unc", cache, inFlight), {
    kind: "windows",
    shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  });
});

test("resolveShellTarget pairs hostId and path when environment host differs and throws when OS is indeterminate", async () => {
  const sdkSwitched: TargetResolutionSdk = {
    threads: {
      async get() {
        return { environmentId: "env_new" };
      },
      async storageLocation() {
        return { hostId: "host_old", storageRootPath: "//ambiguous/share" };
      },
    },
    environments: {
      async get() {
        return { hostId: "host_new", path: "/Users/alice/work" };
      },
    },
    hosts: {
      async directory() {
        return { directory: "", roots: [] };
      },
      async pathsExist() {
        return { existence: {} };
      },
    },
  };
  const cache = new Map<string, ShellTarget>();
  const inFlight = new Map<string, Promise<ShellTarget>>();
  assert.deepEqual(await resolveShellTarget(sdkSwitched, "thr_switch", cache, inFlight), { kind: "posix" });
  assert.equal(cache.has("host_old"), false);
  assert.deepEqual(cache.get("host_new"), { kind: "posix" });

  const sdkUnknown: TargetResolutionSdk = {
    threads: {
      async get() {
        throw new Error("down");
      },
      async storageLocation() {
        throw new Error("down");
      },
    },
    environments: {
      async get() {
        throw new Error("down");
      },
    },
    hosts: {
      async directory() {
        throw new Error("down");
      },
      async pathsExist() {
        throw new Error("down");
      },
    },
  };
  await assert.rejects(
    () => resolveShellTarget(sdkUnknown, "thr_unknown", new Map(), new Map()),
    /Could not determine the operating system/,
  );
});

test("#5 resolveShellTarget queries hosts.directory when storageLocation fails and env path is outside Users", async () => {
  let directoryCalls = 0;
  const probedPaths: string[] = [];
  const sdk: TargetResolutionSdk = {
    threads: {
      async get() {
        return { environmentId: "env_win_root" };
      },
      async storageLocation() {
        throw new Error("transient storageLocation outage");
      },
    },
    environments: {
      async get() {
        return { hostId: "host_scoop", path: "C:\\work\\app" };
      },
    },
    hosts: {
      async directory() {
        directoryCalls += 1;
        return { directory: "C:\\Users\\Alice", roots: ["C:\\"] };
      },
      async pathsExist({ paths }) {
        probedPaths.push(...paths);
        return {
          existence: {
            "C:\\Users\\Alice\\scoop\\shims\\pwsh.exe": true,
          },
        };
      },
    },
  };
  const cache = new Map<string, ShellTarget>();
  const inFlight = new Map<string, Promise<ShellTarget>>();
  const target = await resolveShellTarget(sdk, "thr_scoop", cache, inFlight);
  assert.equal(directoryCalls, 1);
  assert.ok(probedPaths.includes("C:\\Users\\Alice\\scoop\\shims\\pwsh.exe"));
  assert.deepEqual(target, { kind: "windows", shell: "C:\\Users\\Alice\\scoop\\shims\\pwsh.exe" });
});
