import type { ShellTarget } from "./command.ts";

export type HostOs = "windows" | "posix";

const WINDOWS_EXTENDED_UNC = /^\\\\\?\\UNC\\/i;
const WINDOWS_EXTENDED_DRIVE = /^\\\\\?\\([A-Za-z]:[\\/])/;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH = /^\\\\/;
const WINDOWS_USER_HOME = /^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i;

/** Strips Windows extended-length prefixes (`\\?\C:\...`, `\\?\UNC\...`) into canonical form. */
export function normalizeHostPath(path: string): string {
  const trimmed = path.trim();
  if (WINDOWS_EXTENDED_UNC.test(trimmed)) {
    return `\\\\${trimmed.replace(WINDOWS_EXTENDED_UNC, "")}`;
  }
  if (WINDOWS_EXTENDED_DRIVE.test(trimmed)) {
    return trimmed.slice(4);
  }
  return trimmed;
}

/**
 * Classifies a host filesystem path as Windows or POSIX, or null if indeterminate.
 * Ambiguous `//server/share` paths return null so callers disambiguate via host roots.
 */
export function classifyHostPath(path: string | null | undefined): HostOs | null {
  if (typeof path !== "string") return null;
  const normalized = normalizeHostPath(path);
  if (normalized === "") return null;
  if (WINDOWS_DRIVE_PATH.test(normalized) || WINDOWS_UNC_PATH.test(normalized)) return "windows";
  if (normalized.startsWith("//")) return null;
  if (normalized.startsWith("/")) return "posix";
  return null;
}

/** Extracts `C:\Users\<name>` (or `D:\Users\<name>`) from any known Windows path on that host. */
export function extractWindowsUserHome(paths: readonly (string | null | undefined)[]): string | null {
  for (const path of paths) {
    if (typeof path !== "string") continue;
    const normalized = normalizeHostPath(path);
    const match = WINDOWS_USER_HOME.exec(normalized);
    if (match?.[1]) return match[1].replace(/\//g, "\\");
  }
  return null;
}

/** Ordered list of standard PowerShell 7 (`pwsh.exe`) install locations on Windows. */
export function windowsPwshCandidates(knownPaths: readonly (string | null | undefined)[] = []): string[] {
  const userHome = extractWindowsUserHome(knownPaths);
  const homeDrive = userHome !== null ? userHome.slice(0, 2).toUpperCase() : null;
  const extraDriveProgramFiles =
    homeDrive !== null && homeDrive !== "C:"
      ? [`${homeDrive}\\Program Files\\PowerShell\\7\\pwsh.exe`]
      : [];
  const raw = [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    ...extraDriveProgramFiles,
    "C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe",
    "C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe",
    ...(userHome !== null
      ? [
          `${userHome}\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe`,
          `${userHome}\\scoop\\shims\\pwsh.exe`,
          `${userHome}\\.dotnet\\tools\\pwsh.exe`,
        ]
      : []),
    "C:\\ProgramData\\chocolatey\\bin\\pwsh.exe",
  ];
  return Array.from(new Set(raw));
}

export function pickWindowsShell(
  candidates: readonly string[],
  existence: Readonly<Record<string, boolean>> | null | undefined,
): string {
  if (existence !== null && existence !== undefined) {
    for (const candidate of candidates) {
      if (existence[candidate] === true) return candidate;
    }
  }
  return "powershell.exe";
}

type ThreadGetLike =
  | { environmentId: string | null }
  | { thread: { environmentId: string | null }; environment?: { hostId: string; path: string | null } | null };

/** Minimal slice of BB's App SDK needed to resolve a thread host's OS and Windows shell. */
export interface TargetResolutionSdk {
  threads: {
    get(args: { threadId: string }): Promise<ThreadGetLike>;
    storageLocation(args: { threadId: string }): Promise<{
      hostId: string;
      storageRootPath: string;
    }>;
  };
  environments: {
    get(args: { environmentId: string }): Promise<{
      hostId: string;
      path: string | null;
    }>;
  };
  hosts: {
    directory(args: { hostId: string }): Promise<{
      directory: string;
      roots: string[];
    }>;
    pathsExist(args: { hostId: string; paths: string[] }): Promise<{
      existence: Record<string, boolean>;
    }>;
  };
}

const hostTargetCache = new Map<string, ShellTarget>();
const inFlightHostProbes = new Map<string, Promise<ShellTarget>>();

export function clearShellTargetCache(): void {
  hostTargetCache.clear();
  inFlightHostProbes.clear();
}

async function resolveWindowsShellForHost(
  sdk: TargetResolutionSdk,
  hostId: string,
  knownPaths: readonly (string | null | undefined)[],
  cache: Map<string, ShellTarget>,
  inFlight: Map<string, Promise<ShellTarget>>,
): Promise<ShellTarget> {
  const cached = cache.get(hostId);
  if (cached !== undefined) return cached;

  const existing = inFlight.get(hostId);
  if (existing !== undefined) return existing;

  const promise = (async (): Promise<ShellTarget> => {
    const candidates = windowsPwshCandidates(knownPaths);
    try {
      const res = await sdk.hosts.pathsExist({ hostId, paths: candidates });
      const result: ShellTarget = { kind: "windows", shell: pickWindowsShell(candidates, res.existence) };
      cache.set(hostId, result);
      return result;
    } catch {
      // Transient transport failure: fall back for this launch without poisoning the host cache.
      return { kind: "windows", shell: "powershell.exe" };
    } finally {
      inFlight.delete(hostId);
    }
  })();

  inFlight.set(hostId, promise);
  return promise;
}

/**
 * Resolves whether `threadId` runs on Windows or POSIX, and on Windows picks `pwsh.exe`
 * when installed in any standard location, falling back to `powershell.exe`.
 * Deduplicates concurrent probes per `hostId` and never caches transport failures.
 */
export async function resolveShellTarget(
  sdk: TargetResolutionSdk,
  threadId: string,
  cache: Map<string, ShellTarget> = hostTargetCache,
  inFlight: Map<string, Promise<ShellTarget>> = inFlightHostProbes,
): Promise<ShellTarget> {
  let hostId: string | null = null;
  let os: HostOs | null = null;
  let knownPaths: (string | null | undefined)[] = [];

  const adoptHost = (nextHostId: string, nextPaths: (string | null | undefined)[]) => {
    if (hostId !== nextHostId) {
      hostId = nextHostId;
      knownPaths = [...nextPaths];
      os = null;
    } else {
      knownPaths.push(...nextPaths);
    }
    for (const p of nextPaths) {
      const classified = classifyHostPath(p);
      if (classified !== null) {
        os = classified;
        break;
      }
    }
  };

  // 1. Primary path: thread storageLocation returns both hostId and host-native storageRootPath
  // (including `C:\Users\<user>` on Windows) in one request.
  try {
    const storage = await sdk.threads.storageLocation({ threadId });
    const cached = cache.get(storage.hostId);
    if (cached !== undefined) return cached;
    adoptHost(storage.hostId, [storage.storageRootPath]);
  } catch {
    // Fall through to thread + environment lookup.
  }

  // 2. Fallback: read thread -> environment when storageLocation is unavailable or indeterminate.
  if (hostId === null || os === null) {
    try {
      const info = await sdk.threads.get({ threadId });
      if ("environment" in info && info.environment !== null && info.environment !== undefined) {
        const cached = cache.get(info.environment.hostId);
        if (cached !== undefined) return cached;
        adoptHost(info.environment.hostId, [info.environment.path]);
      } else {
        const environmentId = "thread" in info ? info.thread.environmentId : info.environmentId;
        if (environmentId !== null) {
          const env = await sdk.environments.get({ environmentId });
          const cached = cache.get(env.hostId);
          if (cached !== undefined) return cached;
          adoptHost(env.hostId, [env.path]);
        }
      }
    } catch {
      // Fall through to host directory roots if hostId is known.
    }
  }

  // 3. Fallback: inspect host directory when OS is still indeterminate (e.g. `//server/share`)
  // or when Windows was inferred from a path outside `C:\Users\<name>` (e.g. `storageLocation`
  // failed and `environment.path` is `C:\work\app`), so per-user `pwsh.exe` locations stay discoverable.
  if (hostId !== null && (os === null || (os === "windows" && extractWindowsUserHome(knownPaths) === null))) {
    try {
      const dir = await sdk.hosts.directory({ hostId });
      adoptHost(hostId, [dir.directory, ...dir.roots]);
    } catch {
      // Handled below.
    }
  }

  if (os === "posix") {
    const result: ShellTarget = { kind: "posix" };
    if (hostId !== null) cache.set(hostId, result);
    return result;
  }

  if (os === "windows") {
    if (hostId === null) {
      return { kind: "windows", shell: "powershell.exe" };
    }
    return resolveWindowsShellForHost(sdk, hostId, knownPaths, cache, inFlight);
  }

  throw new Error("Could not determine the operating system of this thread's host.");
}
