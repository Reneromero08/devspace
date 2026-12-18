import { basename } from "node:path";
import { spawnSync } from "node:child_process";

export interface ShellCommand {
  executable: string;
  args: string[];
}

export interface KillableProcess {
  pid?: number;
  kill(signal?: NodeJS.Signals): boolean;
}

interface ProcessTreeRuntime {
  platform: NodeJS.Platform;
  killGroup(pid: number, signal: NodeJS.Signals): void;
  killWindowsTree(pid: number, force: boolean): boolean;
}

const defaultProcessTreeRuntime: ProcessTreeRuntime = {
  platform: process.platform,
  killGroup: (pid, signal) => process.kill(-pid, signal),
  killWindowsTree: (pid, force) => {
    const result = spawnSync("taskkill.exe", ["/pid", String(pid), "/T", ...(force ? ["/F"] : [])], {
      stdio: "ignore",
      windowsHide: true,
    });

    return !result.error && result.status === 0;
  },
};

const LOGIN_SHELLS = new Set(["bash", "ksh", "zsh"]);
const POSIX_SHELLS = new Set(["ash", "dash", "sh"]);

export function resolveShellCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): ShellCommand {
  if (platform === "win32") {
    return {
      executable: environment.ComSpec ?? environment.COMSPEC ?? "cmd.exe",
      args: ["/d", "/s", "/c", command],
    };
  }

  const configuredShell = environment.SHELL;
  const shellName = configuredShell ? basename(configuredShell) : "";

  if (configuredShell && LOGIN_SHELLS.has(shellName)) {
    return { executable: configuredShell, args: ["-lc", command] };
  }

  if (configuredShell && POSIX_SHELLS.has(shellName)) {
    return { executable: configuredShell, args: ["-c", command] };
  }

  return { executable: "/bin/sh", args: ["-c", command] };
}

export function terminateProcessTree(
  child: KillableProcess,
  signal: NodeJS.Signals,
  detached: boolean,
  runtime: ProcessTreeRuntime = defaultProcessTreeRuntime,
): boolean {
  if (runtime.platform === "win32" && child.pid) {
    if (signal === "SIGINT") {
      throw new Error("Windows pipe sessions do not support graceful Ctrl-C; use a terminal on a supported platform.");
    }
    if (runtime.killWindowsTree(child.pid, signal === "SIGKILL")) return true;
    if (signal !== "SIGKILL") return false; // Do not silently escalate to forced termination.
    throw new Error("Windows process tree termination failed; forced fallback could not be confirmed.");
  } else if (detached && child.pid) {
    try {
      runtime.killGroup(child.pid, signal);

      return true;
    } catch (error) {
      // SAFETY: The surrounding checks or construction already match this type.
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
  }

  return child.kill(signal);
}


export function assertPtySupported(tty: boolean | undefined, platform = process.platform): void {
  if (tty && platform === "win32") throw new Error("PTY execution is not supported on Windows; use tty=false.");
}
