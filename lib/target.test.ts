import assert from "node:assert/strict";
import { test } from "node:test";
import type { ShellTarget } from "./command.ts";
import {
  classifyHostPath,
  extractWindowsUserHome,
  pickWindowsShell,
  resolveShellTarget,
  windowsPwshCandidates,
  type TargetResolutionSdk,
} from "./target.ts";

test("classifyHostPath distinguishes Windows and POSIX paths", () => {
  assert.equal(classifyHostPath("C:\\work\\app"), "windows");
  assert.equal(classifyHostPath("D:/projects/app"), "windows");
  assert.equal(classifyHostPath("\\\\fileserver\\share\\repo"), "windows");
  assert.equal(classifyHostPath("/Users/bob/projects/bb"), "posix");
  assert.equal(classifyHostPath("/tmp"), "posix");
  assert.equal(classifyHostPath(""), null);
  assert.equal(classifyHostPath(null), null);
  assert.equal(classifyHostPath("relative/path"), null);
});

test("extractWindowsUserHome finds user profile directory from known paths", () => {
  assert.equal(
    extractWindowsUserHome(["C:\\work\\app", "C:\\Users\\alice\\.bb\\thread-storage\\thr_1"]),
    "C:\\Users\\alice",
  );
  assert.equal(extractWindowsUserHome(["D:/Users/Alice/work"]), "D:\\Users\\Alice");
  assert.equal(extractWindowsUserHome(["C:\\work\\app", "/Users/bob"]), null);
});

test("windowsPwshCandidates includes global and per-user install paths without duplicates", () => {
  const withoutUser = windowsPwshCandidates(["C:\\work\\app"]);
  assert.equal(withoutUser[0], "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  assert.ok(withoutUser.includes("C:\\ProgramData\\chocolatey\\bin\\pwsh.exe"));
  assert.ok(!withoutUser.some((p) => p.includes("scoop")));

  const withUser = windowsPwshCandidates(["C:\\Users\\alice\\.bb\\thread-storage\\thr_1"]);
  assert.ok(withUser.includes("C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe"));
  assert.ok(withUser.includes("C:\\Users\\alice\\scoop\\shims\\pwsh.exe"));
  assert.ok(withUser.includes("C:\\Users\\alice\\.dotnet\\tools\\pwsh.exe"));
  assert.equal(new Set(withUser).size, withUser.length);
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

test("resolveShellTarget detects Windows host, probes pwsh.exe once, and caches result", async () => {
  let pathsExistCalls = 0;
  const probedPaths: string[] = [];
  const sdk: TargetResolutionSdk = {
    threads: {
      async get() {
        return { environmentId: "env_win" };
      },
      async storageLocation() {
        return { hostId: "host_win", storageRootPath: "C:\\Users\\alice\\.bb\\thread-storage\\thr_1" };
      },
    },
    environments: {
      async get() {
        return { hostId: "host_win", path: "C:\\work\\app" };
      },
    },
    hosts: {
      async directory() {
        return { directory: "C:\\Users\\alice", roots: ["C:\\"] };
      },
      async pathsExist({ paths }) {
        pathsExistCalls += 1;
        probedPaths.push(...paths);
        return {
          existence: {
            "C:\\Program Files\\PowerShell\\7\\pwsh.exe": true,
          },
        };
      },
    },
  };
  const cache = new Map<string, ShellTarget>();
  const first = await resolveShellTarget(sdk, "thr_win", cache);
  assert.deepEqual(first, { kind: "windows", shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" });
  assert.equal(pathsExistCalls, 1);
  assert.ok(probedPaths.includes("C:\\Users\\alice\\scoop\\shims\\pwsh.exe"));

  const second = await resolveShellTarget(sdk, "thr_win", cache);
  assert.deepEqual(second, first);
  assert.equal(pathsExistCalls, 1);
});

test("resolveShellTarget falls back to powershell.exe when no pwsh.exe exists on Windows", async () => {
  const sdk: TargetResolutionSdk = {
    threads: {
      async get() {
        return { environmentId: null };
      },
      async storageLocation() {
        return { hostId: "host_win_old", storageRootPath: "C:\\Users\\demo\\.bb\\thread-storage\\t2" };
      },
    },
    environments: {
      async get() {
        throw new Error("no env");
      },
    },
    hosts: {
      async directory() {
        return { directory: "C:\\Users\\demo", roots: ["C:\\"] };
      },
      async pathsExist() {
        return { existence: {} };
      },
    },
  };
  const cache = new Map<string, ShellTarget>();
  assert.deepEqual(await resolveShellTarget(sdk, "thr_old", cache), {
    kind: "windows",
    shell: "powershell.exe",
  });
});

test("resolveShellTarget falls back through environment and host directory roots when storageLocation fails", async () => {
  const sdk: TargetResolutionSdk = {
    threads: {
      async get() {
        return { environmentId: "env_win_dir" };
      },
      async storageLocation() {
        throw new Error("storage unavailable");
      },
    },
    environments: {
      async get() {
        return { hostId: "host_win_dir", path: null };
      },
    },
    hosts: {
      async directory() {
        return { directory: "", roots: ["C:\\"] };
      },
      async pathsExist() {
        throw new Error("pathsExist unavailable");
      },
    },
  };
  const cache = new Map<string, ShellTarget>();
  assert.deepEqual(await resolveShellTarget(sdk, "thr_dir", cache), {
    kind: "windows",
    shell: "powershell.exe",
  });
});
