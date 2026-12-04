import type { ShellTarget } from "./command.ts";

export type HostOs = "windows" | "posix";

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH = /^\\\\/;
const WINDOWS_USER_HOME = /^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i;

/** Classifies a host filesystem path as Windows or POSIX, or null if indeterminate. */
export function classifyHostPath(path: string | null | undefined): HostOs | null {
  if (typeof path !== "string") return null;
  const trimmed = path.trim();
  if (trimmed === "") return null;
  if (WINDOWS_DRIVE_PATH.test(trimmed) || WINDOWS_UNC_PATH.test(trimmed)) return "windows";
  if (trimmed.startsWith("/")) return "posix";
  return null;
}

/** Extracts `C:\Users\<name>` from any known Windows path on that host, if present. */
export function extractWindowsUserHome(paths: readonly (string | null | undefined)[]): string | null {
  for (const path of paths) {
    if (typeof path !== "string") continue;
    const match = WINDOWS_USER_HOME.exec(path.trim());
    if (match?.[1]) return match[1].replace(/\//g, "\\");
  }
  return null;
}

/** Ordered list of standard PowerShell 7 (`pwsh.exe`) install locations on Windows. */
export function windowsPwshCandidates(knownPaths: readonly (string | null | undefined)[] = []): string[] {
  const userHome = extractWindowsUserHome(knownPaths);
  const raw = [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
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

export function clearShellTargetCache(): void {
  hostTargetCache.clear();
}

/**
 * Resolves whether `threadId` runs on Windows or POSIX, and on Windows picks `pwsh.exe`
 * when installed in any standard location, falling back to `powershell.exe`.
 * Cached per hostId for the lifetime of the page.
 */
export async function resolveShellTarget(
  sdk: TargetResolutionSdk,
  threadId: string,
  cache: Map<string, ShellTarget> = hostTargetCache,
): Promise<ShellTarget> {
  const knownPaths: (string | null | undefined)[] = [];
  let hostId: string | null = null;
  let os: HostOs | null = null;

  // 1. Primary path: thread storageLocation returns both hostId and host-native storageRootPath
  // (including `C:\Users\<user>` on Windows) in one request.
  try {
    const storage = await sdk.threads.storageLocation({ threadId });
    hostId = storage.hostId;
    const cached = cache.get(hostId);
    if (cached !== undefined) return cached;
    knownPaths.push(storage.storageRootPath);
    os = classifyHostPath(storage.storageRootPath);
  } catch {
    // Fall through to thread + environment lookup.
  }

  // 2. Fallback: read thread -> environment when storageLocation is unavailable or indeterminate.
  if (hostId === null || os === null) {
    try {
      const info = await sdk.threads.get({ threadId });
      if ("environment" in info && info.environment !== null && info.environment !== undefined) {
        if (hostId === null) hostId = info.environment.hostId;
        knownPaths.push(info.environment.path);
        if (os === null) os = classifyHostPath(info.environment.path);
      } else {
        const environmentId = "thread" in info ? info.thread.environmentId : info.environmentId;
        if (environmentId !== null) {
          const env = await sdk.environments.get({ environmentId });
          if (hostId === null) hostId = env.hostId;
          knownPaths.push(env.path);
          if (os === null) os = classifyHostPath(env.path);
        }
      }
      if (hostId !== null) {
        const cached = cache.get(hostId);
        if (cached !== undefined) return cached;
      }
    } catch {
      // Fall through to host directory roots if hostId is known.
    }
  }

  // 3. Fallback: inspect host filesystem roots when paths are still indeterminate.
  if (os === null && hostId !== null) {
    try {
      const dir = await sdk.hosts.directory({ hostId });
      knownPaths.push(dir.directory, ...dir.roots);
      os =
        classifyHostPath(dir.directory) ??
        dir.roots.map((root) => classifyHostPath(root)).find((kind): kind is HostOs => kind !== null) ??
        null;
    } catch {
      // Default to POSIX below.
    }
  }

  if (os !== "windows") {
    const result: ShellTarget = { kind: "posix" };
    if (hostId !== null && os === "posix") cache.set(hostId, result);
    return result;
  }

  const candidates = windowsPwshCandidates(knownPaths);
  let shell = "powershell.exe";
  if (hostId !== null) {
    try {
      const res = await sdk.hosts.pathsExist({ hostId, paths: candidates });
      shell = pickWindowsShell(candidates, res.existence);
    } catch {
      shell = "powershell.exe";
    }
  }

  const result: ShellTarget = { kind: "windows", shell };
  if (hostId !== null) cache.set(hostId, result);
  return result;
}
