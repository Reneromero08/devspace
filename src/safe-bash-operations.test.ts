import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createSafeBashOperations } from "./safe-bash-operations.js";

class FakeBashProcess extends EventEmitter {
  readonly pid = 4242;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  kill(): boolean {
    return true;
  }
}

function asChildProcess(child: FakeBashProcess): ChildProcess {
  return child as unknown as ChildProcess;
}

async function assertStreamFailure(
  stream: "stdout" | "stderr",
): Promise<void> {
  const child = new FakeBashProcess();
  let terminated = false;
  const operations = createSafeBashOperations({
    resolveShell: () => ({ shell: "bash", args: ["-c"] }),
    spawnProcess: () => {
      queueMicrotask(() => {
        const error = Object.assign(new Error("read ENOTCONN"), {
          code: "ENOTCONN",
        });
        child[stream].emit("error", error);
      });
      return asChildProcess(child);
    },
    terminateProcess: () => {
      terminated = true;
      child[stream].emit("error", new Error("late stream teardown error"));
      queueMicrotask(() => child.emit("close", null, null));
    },
  });

  await assert.rejects(
    operations.exec("echo test", process.cwd(), {
      onData: () => undefined,
    }),
    new RegExp(`Bash ${stream} stream failed: read ENOTCONN`),
  );
  assert.equal(terminated, true);
}

await assertStreamFailure("stdout");
await assertStreamFailure("stderr");

{
  const child = new FakeBashProcess();
  const chunks: string[] = [];
  const operations = createSafeBashOperations({
    resolveShell: () => ({ shell: "bash", args: ["-c"] }),
    spawnProcess: () => {
      queueMicrotask(() => {
        child.stdout.write("still working");
        child.emit("close", 0, null);
      });
      return asChildProcess(child);
    },
  });

  const result = await operations.exec("echo test", process.cwd(), {
    onData: (data) => chunks.push(data.toString("utf8")),
  });
  assert.deepEqual(result, { exitCode: 0 });
  assert.equal(chunks.join(""), "still working");
}

{
  const child = new FakeBashProcess();
  const operations = createSafeBashOperations({
    resolveShell: () => ({ shell: "bash", args: ["-c"] }),
    spawnProcess: () => {
      child.stdout.once("close", () => child.emit("close", 0, null));
      queueMicrotask(() => child.emit("exit", 0, null));
      return asChildProcess(child);
    },
  });

  const result = await Promise.race([
    operations.exec("start background process", process.cwd(), {
      onData: () => undefined,
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("exit grace did not release inherited stdio")), 1_000),
    ),
  ]);
  assert.deepEqual(result, { exitCode: 0 });
}
