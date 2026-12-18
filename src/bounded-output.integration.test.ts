import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "./config.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { createMcpServer } from "./server.js";
import { writeTestDevspaceConfig } from "./test-support/config.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { WorkspaceRegistry } from "./workspaces.js";

process.umask(0o077);

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: {
    properties?: Record<string, { default?: unknown; maximum?: number }>;
  };
  annotations?: Record<string, unknown>;
}

function resultText(result: ToolResult): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

async function assertInvalidToolInput(
  name: string,
  arguments_: Record<string, unknown>,
): Promise<void> {
  try {
    const result = (await client.callTool({
      name,
      arguments: arguments_,
    })) as ToolResult;
    assert.equal(result.isError, true);
  } catch (error) {
    assert.match(String(error), /invalid|max|less than or equal|too_big/i);
  }
}

const root = mkdtempSync(join(tmpdir(), "devspace-output-test-"));
const workspaceRoot = mkdtempSync(join(tmpdir(), "devspace-output-workspace-"));
const stateDir = join(root, "state");
const configDir = join(root, "config");
const env = writeTestDevspaceConfig(configDir, {
  server: { port: 1 },
  workspaces: { allowedRoots: [workspaceRoot], worktreeRoot: join(root, ".worktrees") },
  storage: { stateDir },
  ui: { enabled: false },
  logging: { toolCalls: false, shellCommands: false },
});
const config = loadConfig(env);
const workspaceStore = new SqliteWorkspaceStore(config.stateDir);
const workspaces = new WorkspaceRegistry(config, workspaceStore);
const server = createMcpServer(
  config,
  "claude",
  workspaces,
  createReviewCheckpointManager(),
  new ProcessSessionManager(),
  () => [],
  [],
);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({
  name: "bounded-output-integration-test",
  version: "1.0.0",
});
await client.connect(clientTransport);

try {
  const tools = await client.listTools();
  const names = tools.tools.map((tool) => tool.name);
  assert.ok(names.includes("read_output"));
  assert.ok(names.includes("search_output"));
  const readTool = tools.tools.find((tool) => tool.name === "read_output") as
    | ListedTool
    | undefined;
  const searchTool = tools.tools.find((tool) => tool.name === "search_output") as
    | ListedTool
    | undefined;
  assert.ok(readTool);
  assert.ok(searchTool);
  assert.match(readTool.description ?? "", /Do not automatically paginate/);
  assert.match(readTool.description ?? "", /not necessarily the complete output/);
  assert.match(searchTool.description ?? "", /Do not use searches or repeated read_output calls to reconstruct/);
  assert.equal(readTool.inputSchema.properties?.max_lines?.default, 100);
  assert.equal(readTool.inputSchema.properties?.max_bytes?.default, 8 * 1024);
  assert.equal(readTool.inputSchema.properties?.max_lines?.maximum, 200);
  assert.equal(readTool.inputSchema.properties?.max_bytes?.maximum, 32 * 1024);
  assert.equal(searchTool.inputSchema.properties?.max_matches?.default, 20);
  assert.equal(searchTool.inputSchema.properties?.max_bytes?.default, 8 * 1024);
  assert.equal(searchTool.inputSchema.properties?.max_matches?.maximum, 50);
  assert.equal(searchTool.inputSchema.properties?.max_bytes?.maximum, 32 * 1024);
  for (const tool of [readTool, searchTool]) {
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  }

  const opened = (await client.callTool({
    name: "open_workspace",
    arguments: { path: workspaceRoot },
  })) as ToolResult;
  const workspaceId = String(opened.structuredContent?.workspace_id ?? "");
  assert.match(workspaceId, /^ws_/);

  const small = (await client.callTool({
    name: "bash",
    arguments: { workspace_id: workspaceId, command: "printf 'SMALL_OUTPUT_OK\\n'" },
  })) as ToolResult;
  assert.equal(resultText(small), "SMALL_OUTPUT_OK\n");
  assert.equal(small.structuredContent?.output_id, undefined);

  const command = `awk 'BEGIN {
  print "BEGIN_LARGE_OUTPUT";
  for (i = 1; i <= 10000; i++) {
    printf "LINE_%05d_PAYLOAD_%08d\\n", i, i * 17;
  }
  print "END_LARGE_OUTPUT";
}'`;
  const bash = (await client.callTool({
    name: "bash",
    arguments: { workspace_id: workspaceId, command },
  })) as ToolResult;
  assert.equal(bash.isError, undefined);
  const inline = resultText(bash);
  assert.ok(Buffer.byteLength(inline, "utf8") < 5 * 1024);
  assert.match(inline, /BEGIN_LARGE_OUTPUT/);
  assert.match(inline, /END_LARGE_OUTPUT/);
  assert.equal(inline.match(/BEGIN_LARGE_OUTPUT/g)?.length, 1);
  assert.equal(inline.match(/END_LARGE_OUTPUT/g)?.length, 1);
  assert.doesNotMatch(inline, /LINE_05000_PAYLOAD/);
  assert.doesNotMatch(inline, /pi-bash-/);
  assert.equal(bash.structuredContent?.output_lines, 10_002);
  assert.equal(bash.structuredContent?.output_bytes, 280_036);
  assert.equal(
    bash.structuredContent?.output_sha256,
    "6449f5b3bf1ad1d392347191bac3b8bf4c17b5e1a117e10ae23825e023b40e67",
  );
  assert.equal(bash.structuredContent?.output_stored_completely, true);
  assert.equal(bash.structuredContent?.stdout_stderr_merged, true);
  assert.equal(bash.structuredContent?.retrieval_available, true);
  assert.ok(Number(bash.structuredContent?.preview_bytes) <= 4 * 1024);
  assert.ok(Number(bash.structuredContent?.preview_lines) < 10_002);
  assert.deepEqual(
    (bash.structuredContent?.preview_ranges as Array<{ kind: string }>).map(
      (range) => range.kind,
    ),
    ["head", "tail"],
  );
  const structuredResult = String(bash.structuredContent?.result ?? "");
  assert.match(structuredResult, /BEGIN_LARGE_OUTPUT/);
  assert.match(structuredResult, /END_LARGE_OUTPUT/);
  assert.match(structuredResult, /Output ID: out_/);
  assert.match(structuredResult, /Complete output stored: true/);
  assert.doesNotMatch(structuredResult, /LINE_05000_PAYLOAD/);
  assert.ok(Buffer.byteLength(structuredResult, "utf8") < 5 * 1024);
  assert.doesNotMatch(
    JSON.stringify(bash.structuredContent),
    /LINE_05000_PAYLOAD/,
  );

  const output_id = String(bash.structuredContent?.output_id ?? "");
  assert.match(output_id, /^out_/);

  const defaultRead = (await client.callTool({
    name: "read_output",
    arguments: { workspace_id: workspaceId, output_id },
  })) as ToolResult;
  assert.ok(Number(defaultRead.structuredContent?.returned_lines) <= 100);
  assert.ok(Number(defaultRead.structuredContent?.returned_bytes) <= 8 * 1024);
  assert.equal(defaultRead.structuredContent?.limited, true);
  assert.equal(defaultRead.structuredContent?.complete, false);

  const first = (await client.callTool({
    name: "read_output",
    arguments: { workspace_id: workspaceId, output_id, start_line: 1, max_lines: 2 },
  })) as ToolResult;
  assert.match(resultText(first), /^BEGIN_LARGE_OUTPUT\nLINE_00001_PAYLOAD_00000017$/);
  assert.ok(Number(first.structuredContent?.returned_bytes) <= 32 * 1024);

  const last = (await client.callTool({
    name: "read_output",
    arguments: { workspace_id: workspaceId, output_id, start_line: 10_002, max_lines: 1 },
  })) as ToolResult;
  assert.equal(resultText(last), "END_LARGE_OUTPUT");
  assert.equal(last.structuredContent?.reached_end, true);
  assert.equal(last.structuredContent?.limited, true);
  assert.equal(last.structuredContent?.complete, false);

  const lastBytes = (await client.callTool({
    name: "read_output",
    arguments: {
      workspace_id: workspaceId,
      output_id,
      start_byte: 280_036 - 17,
      max_bytes: 17,
    },
  })) as ToolResult;
  assert.equal(resultText(lastBytes), "END_LARGE_OUTPUT\n");
  assert.equal(lastBytes.structuredContent?.mode, "bytes");
  assert.equal(lastBytes.structuredContent?.reached_end, true);
  assert.equal(lastBytes.structuredContent?.limited, true);
  assert.equal(lastBytes.structuredContent?.complete, false);

  const hardRead = (await client.callTool({
    name: "read_output",
    arguments: {
      workspace_id: workspaceId,
      output_id,
      start_line: 1,
      max_lines: 200,
      max_bytes: 32 * 1024,
    },
  })) as ToolResult;
  assert.equal(hardRead.structuredContent?.returned_lines, 200);
  assert.ok(Number(hardRead.structuredContent?.returned_bytes) <= 32 * 1024);
  await assertInvalidToolInput("read_output", {
    workspace_id: workspaceId,
    output_id,
    max_lines: 201,
  });
  await assertInvalidToolInput("read_output", {
    workspace_id: workspaceId,
    output_id,
    max_bytes: 32 * 1024 + 1,
  });

  const defaultSearch = (await client.callTool({
    name: "search_output",
    arguments: { workspace_id: workspaceId, output_id, query: "LINE_" },
  })) as ToolResult;
  assert.equal(defaultSearch.structuredContent?.match_count, 20);
  assert.ok(Number(defaultSearch.structuredContent?.returned_bytes) <= 8 * 1024);
  assert.equal(defaultSearch.structuredContent?.limited, true);
  const hardSearch = (await client.callTool({
    name: "search_output",
    arguments: {
      workspace_id: workspaceId,
      output_id,
      query: "LINE_",
      max_matches: 50,
      max_bytes: 32 * 1024,
    },
  })) as ToolResult;
  assert.equal(hardSearch.structuredContent?.match_count, 50);
  assert.ok(Number(hardSearch.structuredContent?.returned_bytes) <= 32 * 1024);
  await assertInvalidToolInput("search_output", {
    workspace_id: workspaceId,
    output_id,
    query: "LINE_",
    max_matches: 51,
  });
  await assertInvalidToolInput("search_output", {
    workspace_id: workspaceId,
    output_id,
    query: "LINE_",
    max_bytes: 32 * 1024 + 1,
  });

  for (const marker of ["BEGIN_LARGE_OUTPUT", "END_LARGE_OUTPUT"]) {
    const search = (await client.callTool({
      name: "search_output",
      arguments: { workspace_id: workspaceId, output_id, query: marker },
    })) as ToolResult;
    assert.match(resultText(search), new RegExp(marker));
    assert.equal(search.structuredContent?.match_count, 1);
  }

  const failed = (await client.callTool({
    name: "bash",
    arguments: {
      workspace_id: workspaceId,
      command:
        "bash -c 'printf \"FAIL_BEGIN\\n\"; awk \"BEGIN { for (i=1;i<=4000;i++) printf \\\"FAIL_%05d_PAYLOAD\\\\n\\\", i }\"; printf \"FAIL_END\\n\"; exit 7'",
    },
  })) as ToolResult;
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent?.termination, "error");
  assert.equal(failed.structuredContent?.output_stored_completely, true);
  const failedOutputId = String(failed.structuredContent?.output_id ?? "");
  assert.match(failedOutputId, /^out_/);
  const failedFirst = (await client.callTool({
    name: "read_output",
    arguments: {
      workspace_id: workspaceId,
      output_id: failedOutputId,
      start_line: 1,
      max_lines: 1,
    },
  })) as ToolResult;
  assert.equal(resultText(failedFirst), "FAIL_BEGIN");
  const failedLast = (await client.callTool({
    name: "search_output",
    arguments: {
      workspace_id: workspaceId,
      output_id: failedOutputId,
      query: "FAIL_END",
    },
  })) as ToolResult;
  assert.match(resultText(failedLast), /FAIL_END/);

  const malformed = (await client.callTool({
    name: "read_output",
    arguments: {
      workspace_id: workspaceId,
      output_id: "../../etc/passwd",
      start_line: 1,
    },
  })) as ToolResult;
  assert.equal(malformed.isError, true);
  assert.match(resultText(malformed), /Invalid outputId/);
} finally {
  await client.close();
  await server.close();
  workspaceStore.close();
}

// Exercise the same MCP surface used by ChatGPT, including cumulative polling.
const codexStore = new SqliteWorkspaceStore(config.stateDir);
const codexWorkspaces = new WorkspaceRegistry(config, codexStore);
const manager = new ProcessSessionManager({ maxBufferCharacters: 128 });
const codexServer = createMcpServer(config, "codex", codexWorkspaces,
  createReviewCheckpointManager(), manager, () => [], []);
const [ct, st] = InMemoryTransport.createLinkedPair();
const codex = new Client({ name: "codex-output-test", version: "1" });
await codexServer.connect(st);
await codex.connect(ct);
try {
  const call = async (name: string, arguments_: Record<string, unknown>) =>
    await codex.callTool({ name, arguments: arguments_ }) as ToolResult;
  const listed = await codex.listTools();
  const execSchema = listed.tools.find(t => t.name === "exec_command")!;
  assert.match(JSON.stringify(execSchema.outputSchema), /output_sha256/);
  assert.match(JSON.stringify(listed.tools.find(t => t.name === "read_output")?.inputSchema), /base64/);
  assert.match(execSchema.description ?? "", /previous poll/);
  const opened = await call("open_workspace", { path: workspaceRoot });
  const workspace_id = String(opened.structuredContent?.workspace_id);
  const invalid = await call("read_output", { workspace_id, output_id: "invalid" });
  assert.equal(invalid.isError, true);
  assert.match(resultText(invalid), /Invalid outputId/);
  console.log("DIRECT_MCP_SCHEMA:", execSchema.description);
  console.log("DIRECT_MCP_ERROR:", resultText(invalid));
  const binary = await call("exec_command", { workspace_id, cmd: "printf '\\377\\376A\\n'" });
  const binaryRead = await call("read_output", { workspace_id, output_id: binary.structuredContent?.output_id, encoding: "base64", max_bytes: 8 });
  assert.equal(binaryRead.structuredContent?.encoding, "base64");
  assert.deepEqual(Buffer.from(resultText(binaryRead), "base64"), Buffer.from([255, 254, 65, 10]));
  const expected = Array.from({ length: 1000 }, (_, i) => `LINE_${i} payload\n`).join("");
  const command = "awk 'BEGIN {for(i=0;i<1000;i++) printf \"LINE_%d payload\\n\",i}'";
  for (const exit of [0, 7]) {
    const result = await call("exec_command", { workspace_id, cmd: command + "; exit " + exit, max_output_tokens: 100 });
    const meta = result.structuredContent!;
    assert.equal(meta.exit_code, exit);
    assert.equal(meta.output_truncated, true);
    assert.equal(meta.output_stored_completely, true);
    assert.equal(meta.output_bytes, Buffer.byteLength(expected));
    assert.equal(meta.output_lines, 1000);
    assert.equal(meta.output_sha256, createHash("sha256").update(expected).digest("hex"));
    assert.equal(meta.retrieval_available, true);
    assert.ok(meta.expires_at);
    const output_id = meta.output_id;
    const ranges = meta.preview_ranges as Array<{kind: string; start_byte: number; end_byte: number}>;
    assert.equal(expected[ranges[0]!.end_byte - 1], "\n");
    assert.equal(expected[ranges[1]!.start_byte - 1], "\n");
    const found = await call("search_output", { workspace_id, output_id, query: "LINE_500 payload" });
    assert.match(resultText(found), /LINE_500 payload/);
    const first = await call("read_output", { workspace_id, output_id, start_line: 1, max_lines: 1 });
    assert.match(resultText(first), /LINE_0 payload/);
    const other = await call("read_output", { workspace_id: "ws_invalid", output_id });
    assert.equal(other.isError, true);
  }
  const empty = await call("exec_command", { workspace_id, cmd: "true" });
  assert.equal(empty.structuredContent?.output_id, undefined);
  const tiny = await call("exec_command", { workspace_id, cmd: "printf 123456789", max_output_tokens: 1 });
  assert.ok(Number(tiny.structuredContent?.preview_bytes) <= 4);
  // A yield timeout returns a running session, not a command failure.
  const started = await call("exec_command", { workspace_id, cmd: "printf 'FIRST\\n'; sleep 1; printf 'SECOND\\n'; sleep 10", yield_time_ms: 200 });
  const initial = started.structuredContent!;
  assert.equal(initial.running, true);
  assert.equal(initial.output_lines, 1);
  const session_id = initial.session_id;
  const output_id = initial.output_id;
  const polled = await call("write_stdin", { workspace_id, session_id, yield_time_ms: 1500 });
  assert.equal(polled.structuredContent?.output_id, output_id);
  assert.equal(polled.structuredContent?.output_lines, 2);
  assert.match(resultText(polled), /SECOND/);
  assert.doesNotMatch(resultText(polled), /FIRST/);
  const stopped = await call("write_stdin", { workspace_id, session_id, chars: "\u0003", yield_time_ms: 2000 });
  assert.equal(stopped.structuredContent?.running, false);
  assert.equal(stopped.structuredContent?.output_id, output_id);
  assert.equal(stopped.structuredContent?.output_sha256, createHash("sha256").update("FIRST\nSECOND\n").digest("hex"));
  const both = await call("read_output", { workspace_id, output_id });
  assert.match(resultText(both), /FIRST[\s\S]*SECOND/);
} finally {
  manager.shutdown();
  await codex.close();
  await codexServer.close();
  codexStore.close();
}
