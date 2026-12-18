import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { terminateProcessTree } from "./process-platform.js";

interface BashShellConfig {
  shell: string;
  args: string[];
  commandTransport?: "stdin";
}

type SpawnProcess = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;

export interface SafeBashOperationsOptions {
  resolveShell?: () => BashShellConfig;
  spawnProcess?: SpawnProcess;
  terminateProcess?: (child: ChildProcess, detached: boolean) => void;
  environment?: NodeJS.ProcessEnv;
}

function isLegacyWslBashPath(path: string): boolean {
  const normalized = path.replace(/\//g, "\\").toLowerCase();
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

function shellConfig(shell: string): BashShellConfig {
  return isLegacyWslBashPath(shell)
    ? { shell, args: ["-s"], commandTransport: "stdin" }
    : { shell, args: ["-c"] };
}

function findBashOnPath(platform: NodeJS.Platform): string | undefined {
  try {
    const result = spawnSync(
      platform === "win32" ? "where" : "which",
      [platform === "win32" ? "bash.exe" : "bash"],
      {
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
      },
    );
    if (result.status !== 0 || !result.stdout) return undefined;

    const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
    if (!firstMatch) return undefined;
    if (platform === "win32" && !existsSync(firstMatch)) return undefined;
    return firstMatch;
  } catch {
    return undefined;
  }
}

export function resolveBashShell(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): BashShellConfig {
  if (platform === "win32") {
    const candidates = [
      environment.ProgramFiles
        ? `${environment.ProgramFiles}\\Git\\bin\\bash.exe`
        : undefined,
      environment["ProgramFiles(x86)"]
        ? `${environment["ProgramFiles(x86)"]}\\Git\\bin\\bash.exe`
        : undefined,
    ].filter((candidate): candidate is string => candidate !== undefined);

    const gitBash = candidates.find((candidate) => existsSync(candidate));
    if (gitBash) return shellConfig(gitBash);

    const bashOnPath = findBashOnPath(platform);
    if (bashOnPath) return shellConfig(bashOnPath);

    throw new Error(
      "No bash shell found. Install Git for Windows or add bash.exe to PATH.",
    );
  }

  if (existsSync("/bin/bash")) return shellConfig("/bin/bash");
  const bashOnPath = findBashOnPath(platform);
  return bashOnPath ? shellConfig(bashOnPath) : shellConfig("sh");
}

function shellEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const pathKey =
    Object.keys(environment).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = environment[pathKey] ?? "";
  const agentDir =
    environment.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const binDir = join(agentDir, "bin");
  const entries = currentPath.split(delimiter).filter(Boolean);
  const updatedPath = entries.includes(binDir)
    ? currentPath
    : [binDir, currentPath].filter(Boolean).join(delimiter);

  return { ...environment, [pathKey]: updatedPath };
}

function streamError(
  streamName: "stdin" | "stdout" | "stderr",
  error: unknown,
): Error {
  const cause = error instanceof Error ? error : new Error(String(error));
  return new Error(`Bash ${streamName} stream failed: ${cause.message}`, {
    cause,
  });
}

export function createSafeBashOperations(
  options: SafeBashOperationsOptions = {},
): BashOperations {
  const resolveShell = options.resolveShell ?? (() => resolveBashShell());
  const spawnProcess =
    options.spawnProcess ??
    ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
  const terminateProcess =
    options.terminateProcess ??
    ((child, detached) => terminateProcessTree(child, "SIGKILL", detached));
  const baseEnvironment = options.environment ?? process.env;

  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      try {
        await access(cwd, constants.F_OK);
      } catch {
        throw new Error(
          `Working directory does not exist: ${cwd}\nCannot execute bash commands.`,
        );
      }

      if (signal?.aborted) throw new Error("aborted");

      const config = resolveShell();
      const commandFromStdin = config.commandTransport === "stdin";
      const detached = process.platform !== "win32";
      const child = spawnProcess(
        config.shell,
        commandFromStdin ? config.args : [...config.args, command],
        {
          cwd,
          detached,
          env: env ?? shellEnvironment(baseEnvironment),
          stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );

      return new Promise<{ exitCode: number | null }>((resolve, reject) => {
        let settled = false;
        let timeoutHandle: NodeJS.Timeout | undefined;
        let postExitHandle: NodeJS.Timeout | undefined;
        const ignoreError = () => undefined;

        const removeDataListeners = () => {
          child.stdout?.removeListener("data", onOutputData);
          child.stderr?.removeListener("data", onOutputData);
        };

        const removeErrorListeners = () => {
          child.removeListener("error", onChildError);
          child.stdin?.removeListener("error", onStdinError);
          child.stdout?.removeListener("error", onStdoutError);
          child.stderr?.removeListener("error", onStderrError);
          child.removeListener("error", ignoreError);
          child.stdin?.removeListener("error", ignoreError);
          child.stdout?.removeListener("error", ignoreError);
          child.stderr?.removeListener("error", ignoreError);
        };

        const removeControlListeners = () => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (postExitHandle) clearTimeout(postExitHandle);
          timeoutHandle = undefined;
          postExitHandle = undefined;
          signal?.removeEventListener("abort", onAbort);
          child.removeListener("exit", onExit);
        };

        const quarantineErrors = () => {
          removeErrorListeners();
          child.on("error", ignoreError);
          child.stdin?.on("error", ignoreError);
          child.stdout?.on("error", ignoreError);
          child.stderr?.on("error", ignoreError);
        };

        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          removeControlListeners();
          removeDataListeners();
          quarantineErrors();
          try {
            terminateProcess(child, detached);
          } catch {
            // The original stream error is the actionable failure.
          }
          reject(error);
        };

        function onChildError(error: Error) {
          fail(error);
        }

        function onStdinError(error: Error) {
          fail(streamError("stdin", error));
        }

        function onStdoutError(error: Error) {
          fail(streamError("stdout", error));
        }

        function onStderrError(error: Error) {
          fail(streamError("stderr", error));
        }

        function onAbort() {
          fail(new Error("aborted"));
        }

        function armPostExitTimer() {
          if (postExitHandle) clearTimeout(postExitHandle);
          postExitHandle = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
          }, 100);
        }

        function onOutputData(data: Buffer) {
          onData(data);
          if (postExitHandle) armPostExitTimer();
        }

        function onExit() {
          armPostExitTimer();
        }

        function onClose(exitCode: number | null) {
          removeControlListeners();
          removeDataListeners();
          removeErrorListeners();
          if (settled) return;
          settled = true;
          resolve({ exitCode });
        }

        child.on("error", onChildError);
        child.stdin?.on("error", onStdinError);
        child.stdout?.on("error", onStdoutError);
        child.stderr?.on("error", onStderrError);
        child.stdout?.on("data", onOutputData);
        child.stderr?.on("data", onOutputData);
        child.once("exit", onExit);
        child.once("close", onClose);

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        if (timeout !== undefined && timeout > 0) {
          timeoutHandle = setTimeout(
            () => fail(new Error(`timeout:${timeout}`)),
            timeout * 1_000,
          );
          timeoutHandle.unref();
        }

        if (commandFromStdin) child.stdin?.end(command);
      });
    },
  };
}
