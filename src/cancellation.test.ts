import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.js";
import { runShellTool } from "./pi-tools.js";
import { createSafeBashOperations } from "./safe-bash-operations.js";
import { createMcpServerForTesting } from "./server.js";

process.umask(0o077);

interface ProcessInfo {
  pid: number;
  ppid: number;
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function processes(): ProcessInfo[] {
  const found: ProcessInfo[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).split(" ");
      found.push({ pid: Number(name), ppid: Number(fields[1]) });
    } catch {
      // A process may exit while /proc is scanned.
    }
  }
  return found;
}

function descendants(rootPid: number): number[] {
  const snapshot = processes();
  const result: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const process of snapshot) {
      if (process.ppid !== parent || result.includes(process.pid)) continue;
      result.push(process.pid);
      queue.push(process.pid);
    }
  }
  return result;
}

function newDescendants(baseline: Set<number>): number[] {
  return descendants(process.pid).filter((pid) => !baseline.has(pid));
}

function newDirectChildren(baseline: Set<number>): number[] {
  return processes()
    .filter((info) =>
      info.ppid === process.pid && !baseline.has(info.pid)
    )
    .map((info) => info.pid);
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (predicate()) return;
    await delay(20);
  } while (Date.now() < deadline);
  assert.ok(predicate(), "condition was not satisfied before the deadline");
}

function resultText(result: {
  content: Array<{ type: string; text?: string }>;
}): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

const workspace = mkdtempSync(join(tmpdir(), "devspace-cancel-workspace-"));

// A signal already aborted before execution must not reach spawn.
{
  let spawnAttempted = false;
  const operations = createSafeBashOperations({
    spawnProcess: () => {
      spawnAttempted = true;
      throw new Error("unexpected spawn");
    },
  });
  const controller = new AbortController();
  controller.abort("before-spawn");
  const response = await runShellTool(
    { command: "synthetic", timeout: 5 },
    { cwd: workspace, root: workspace, signal: controller.signal },
    operations,
  );
  assert.equal(spawnAttempted, false);
  assert.equal(response.isError, true);
  assert.equal(response.termination, "cancelled");
  assert.match(resultText(response), /Command aborted/);
}

// Cancellation during output preserves partial output, kills the invocation's
// process group, is idempotent, and remains distinct from timeout/nonzero exit.
{
  const baseline = new Set(descendants(process.pid));
  const controller = new AbortController();
  const pending = runShellTool(
    {
      command: "printf 'PARTIAL_OK\\n'; bash -c 'sleep 30 & wait'",
      timeout: 20,
    },
    { cwd: workspace, root: workspace, signal: controller.signal },
  );
  await waitFor(() => newDescendants(baseline).length >= 2);
  controller.abort("during-execution");
  controller.abort("repeated-cancellation");
  const response = await pending;
  assert.equal(response.isError, true);
  assert.equal(response.termination, "cancelled");
  assert.match(resultText(response), /PARTIAL_OK/);
  assert.match(resultText(response), /Command aborted/);
  await waitFor(() => newDescendants(baseline).length === 0);
}

// Cancellation after normal completion is harmless.
{
  const controller = new AbortController();
  const response = await runShellTool(
    { command: "printf 'COMPLETE_OK\\n'", timeout: 5 },
    { cwd: workspace, root: workspace, signal: controller.signal },
  );
  controller.abort("after-completion");
  assert.equal(response.isError, undefined);
  assert.equal(response.termination, undefined);
  assert.equal(resultText(response), "COMPLETE_OK\n");
}

// Timeout and nonzero exit remain ordinary errors, not cancellations.
{
  const timedOut = await runShellTool(
    { command: "sleep 30", timeout: 0.1 },
    { cwd: workspace, root: workspace },
  );
  assert.equal(timedOut.isError, true);
  assert.equal(timedOut.termination, undefined);
  assert.match(resultText(timedOut), /timed out/i);

  const failed = await runShellTool(
    { command: "exit 23", timeout: 5 },
    { cwd: workspace, root: workspace },
  );
  assert.equal(failed.isError, true);
  assert.equal(failed.termination, undefined);
  assert.match(resultText(failed), /code 23/);
}

// Exercise the official MCP cancellation path. One JSON-RPC request launches
// exactly one shell, cancellation cleans its descendants promptly, and the
// same initialized session is immediately reusable.
const stateDir = mkdtempSync(join(tmpdir(), "devspace-cancel-state-"));
const configDir = mkdtempSync(join(tmpdir(), "devspace-cancel-config-"));
const config = loadConfig({
  DEVSPACE_CONFIG_DIR: configDir,
  DEVSPACE_ALLOWED_ROOTS: workspace,
  DEVSPACE_STATE_DIR: stateDir,
  DEVSPACE_OAUTH_OWNER_TOKEN: "synthetic-test-owner-token",
  DEVSPACE_TOOL_MODE: "minimal",
  DEVSPACE_WIDGETS: "off",
  DEVSPACE_LOG_TOOL_CALLS: "0",
  DEVSPACE_LOG_SHELL_COMMANDS: "0",
});
const runtime = createMcpServerForTesting(config);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await runtime.server.connect(serverTransport);
const client = new Client({
  name: "cancellation-integration-test",
  version: "1.0.0",
});
await client.connect(clientTransport);

try {
  const opened = await client.callTool({
    name: "open_workspace",
    arguments: { path: workspace },
  }) as ToolResult;
  const workspaceId = String(opened.structuredContent?.workspaceId);

  {
    const baseline = new Set(descendants(process.pid));
    const controller = new AbortController();
    const call = client.callTool(
      {
        name: "bash",
        arguments: {
          workspaceId,
          command: "bash -c 'sleep 30 & wait'",
          timeout: 20,
        },
      },
      undefined,
      { signal: controller.signal, timeout: 30_000 },
    );
    await waitFor(() => newDescendants(baseline).length >= 2);
    assert.equal(newDirectChildren(baseline).length, 1);
    controller.abort("mcp-explicit-cancellation");
    await assert.rejects(call);
    await waitFor(() => newDescendants(baseline).length === 0);

    const reused = await client.callTool({
      name: "bash",
      arguments: { workspaceId, command: "printf 'REUSE_OK\\n'" },
    }) as ToolResult;
    assert.equal(resultText(reused), "REUSE_OK\n");
  }

  // Identical arguments are not a deduplication key: distinct MCP requests
  // must remain independently executable.
  {
    const baseline = new Set(descendants(process.pid));
    const first = new AbortController();
    const second = new AbortController();
    const arguments_ = {
      workspaceId,
      command: "bash -c 'sleep 30 & wait'",
      timeout: 20,
    };
    const firstCall = client.callTool(
      { name: "bash", arguments: arguments_ },
      undefined,
      { signal: first.signal, timeout: 30_000 },
    );
    const secondCall = client.callTool(
      { name: "bash", arguments: arguments_ },
      undefined,
      { signal: second.signal, timeout: 30_000 },
    );
    await waitFor(() => newDirectChildren(baseline).length === 2);
    first.abort("first-distinct-request");
    second.abort("second-distinct-request");
    await Promise.all([
      assert.rejects(firstCall),
      assert.rejects(secondCall),
    ]);
    await waitFor(() => newDescendants(baseline).length === 0);
  }
} finally {
  await client.close();
  runtime.close();
}

// Keep the injected interface compile-checked as Pi evolves.
const _operationsTypeCheck: BashOperations = createSafeBashOperations();
void _operationsTypeCheck;
