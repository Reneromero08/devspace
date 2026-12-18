import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "./config.js";
import { createMcpServerForTesting } from "./server.js";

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

const workspaceRoot = mkdtempSync(join(tmpdir(), "devspace-output-workspace-"));
const stateDir = mkdtempSync(join(tmpdir(), "devspace-output-state-"));
const configDir = mkdtempSync(join(tmpdir(), "devspace-output-config-"));
const config = loadConfig({
  DEVSPACE_CONFIG_DIR: configDir,
  DEVSPACE_ALLOWED_ROOTS: workspaceRoot,
  DEVSPACE_STATE_DIR: stateDir,
  DEVSPACE_OAUTH_OWNER_TOKEN: "synthetic-test-owner-token",
  DEVSPACE_TOOL_MODE: "minimal",
  DEVSPACE_WIDGETS: "off",
  DEVSPACE_LOG_TOOL_CALLS: "0",
});
const runtime = createMcpServerForTesting(config);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await runtime.server.connect(serverTransport);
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
  assert.equal(readTool.inputSchema.properties?.maxLines?.default, 100);
  assert.equal(readTool.inputSchema.properties?.maxBytes?.default, 8 * 1024);
  assert.equal(readTool.inputSchema.properties?.maxLines?.maximum, 200);
  assert.equal(readTool.inputSchema.properties?.maxBytes?.maximum, 32 * 1024);
  assert.equal(searchTool.inputSchema.properties?.maxMatches?.default, 20);
  assert.equal(searchTool.inputSchema.properties?.maxBytes?.default, 8 * 1024);
  assert.equal(searchTool.inputSchema.properties?.maxMatches?.maximum, 50);
  assert.equal(searchTool.inputSchema.properties?.maxBytes?.maximum, 32 * 1024);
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
  const workspaceId = String(opened.structuredContent?.workspaceId ?? "");
  assert.match(workspaceId, /^ws_/);

  const small = (await client.callTool({
    name: "bash",
    arguments: { workspaceId, command: "printf 'SMALL_OUTPUT_OK\\n'" },
  })) as ToolResult;
  assert.equal(resultText(small), "SMALL_OUTPUT_OK\n");
  assert.equal(small.structuredContent?.outputId, undefined);

  const command = `awk 'BEGIN {
  print "BEGIN_LARGE_OUTPUT";
  for (i = 1; i <= 10000; i++) {
    printf "LINE_%05d_PAYLOAD_%08d\\n", i, i * 17;
  }
  print "END_LARGE_OUTPUT";
}'`;
  const bash = (await client.callTool({
    name: "bash",
    arguments: { workspaceId, command },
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
  assert.equal(bash.structuredContent?.outputLines, 10_002);
  assert.equal(bash.structuredContent?.outputBytes, 280_036);
  assert.equal(
    bash.structuredContent?.outputSha256,
    "6449f5b3bf1ad1d392347191bac3b8bf4c17b5e1a117e10ae23825e023b40e67",
  );
  assert.equal(bash.structuredContent?.outputStoredCompletely, true);
  assert.equal(bash.structuredContent?.stdoutStderrMerged, true);
  assert.equal(bash.structuredContent?.retrievalAvailable, true);
  assert.ok(Number(bash.structuredContent?.previewBytes) <= 4 * 1024);
  assert.ok(Number(bash.structuredContent?.previewLines) < 10_002);
  assert.deepEqual(
    (bash.structuredContent?.previewRanges as Array<{ kind: string }>).map(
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

  const outputId = String(bash.structuredContent?.outputId ?? "");
  assert.match(outputId, /^out_/);

  const defaultRead = (await client.callTool({
    name: "read_output",
    arguments: { workspaceId, outputId },
  })) as ToolResult;
  assert.ok(Number(defaultRead.structuredContent?.returnedLines) <= 100);
  assert.ok(Number(defaultRead.structuredContent?.returnedBytes) <= 8 * 1024);
  assert.equal(defaultRead.structuredContent?.limited, true);
  assert.equal(defaultRead.structuredContent?.complete, false);

  const first = (await client.callTool({
    name: "read_output",
    arguments: { workspaceId, outputId, startLine: 1, maxLines: 2 },
  })) as ToolResult;
  assert.match(resultText(first), /^BEGIN_LARGE_OUTPUT\nLINE_00001_PAYLOAD_00000017$/);
  assert.ok(Number(first.structuredContent?.returnedBytes) <= 32 * 1024);

  const last = (await client.callTool({
    name: "read_output",
    arguments: { workspaceId, outputId, startLine: 10_002, maxLines: 1 },
  })) as ToolResult;
  assert.equal(resultText(last), "END_LARGE_OUTPUT");
  assert.equal(last.structuredContent?.reachedEnd, true);
  assert.equal(last.structuredContent?.limited, true);
  assert.equal(last.structuredContent?.complete, false);

  const lastBytes = (await client.callTool({
    name: "read_output",
    arguments: {
      workspaceId,
      outputId,
      startByte: 280_036 - 17,
      maxBytes: 17,
    },
  })) as ToolResult;
  assert.equal(resultText(lastBytes), "END_LARGE_OUTPUT\n");
  assert.equal(lastBytes.structuredContent?.mode, "bytes");
  assert.equal(lastBytes.structuredContent?.reachedEnd, true);
  assert.equal(lastBytes.structuredContent?.limited, true);
  assert.equal(lastBytes.structuredContent?.complete, false);

  const hardRead = (await client.callTool({
    name: "read_output",
    arguments: {
      workspaceId,
      outputId,
      startLine: 1,
      maxLines: 200,
      maxBytes: 32 * 1024,
    },
  })) as ToolResult;
  assert.equal(hardRead.structuredContent?.returnedLines, 200);
  assert.ok(Number(hardRead.structuredContent?.returnedBytes) <= 32 * 1024);
  await assertInvalidToolInput("read_output", {
    workspaceId,
    outputId,
    maxLines: 201,
  });
  await assertInvalidToolInput("read_output", {
    workspaceId,
    outputId,
    maxBytes: 32 * 1024 + 1,
  });

  const defaultSearch = (await client.callTool({
    name: "search_output",
    arguments: { workspaceId, outputId, query: "LINE_" },
  })) as ToolResult;
  assert.equal(defaultSearch.structuredContent?.matchCount, 20);
  assert.ok(Number(defaultSearch.structuredContent?.returnedBytes) <= 8 * 1024);
  assert.equal(defaultSearch.structuredContent?.limited, true);
  const hardSearch = (await client.callTool({
    name: "search_output",
    arguments: {
      workspaceId,
      outputId,
      query: "LINE_",
      maxMatches: 50,
      maxBytes: 32 * 1024,
    },
  })) as ToolResult;
  assert.equal(hardSearch.structuredContent?.matchCount, 50);
  assert.ok(Number(hardSearch.structuredContent?.returnedBytes) <= 32 * 1024);
  await assertInvalidToolInput("search_output", {
    workspaceId,
    outputId,
    query: "LINE_",
    maxMatches: 51,
  });
  await assertInvalidToolInput("search_output", {
    workspaceId,
    outputId,
    query: "LINE_",
    maxBytes: 32 * 1024 + 1,
  });

  for (const marker of ["BEGIN_LARGE_OUTPUT", "END_LARGE_OUTPUT"]) {
    const search = (await client.callTool({
      name: "search_output",
      arguments: { workspaceId, outputId, query: marker },
    })) as ToolResult;
    assert.match(resultText(search), new RegExp(marker));
    assert.equal(search.structuredContent?.matchCount, 1);
  }

  const failed = (await client.callTool({
    name: "bash",
    arguments: {
      workspaceId,
      command:
        "bash -c 'printf \"FAIL_BEGIN\\n\"; awk \"BEGIN { for (i=1;i<=4000;i++) printf \\\"FAIL_%05d_PAYLOAD\\\\n\\\", i }\"; printf \"FAIL_END\\n\"; exit 7'",
    },
  })) as ToolResult;
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent?.termination, "error");
  assert.equal(failed.structuredContent?.outputStoredCompletely, true);
  const failedOutputId = String(failed.structuredContent?.outputId ?? "");
  assert.match(failedOutputId, /^out_/);
  const failedFirst = (await client.callTool({
    name: "read_output",
    arguments: {
      workspaceId,
      outputId: failedOutputId,
      startLine: 1,
      maxLines: 1,
    },
  })) as ToolResult;
  assert.equal(resultText(failedFirst), "FAIL_BEGIN");
  const failedLast = (await client.callTool({
    name: "search_output",
    arguments: {
      workspaceId,
      outputId: failedOutputId,
      query: "FAIL_END",
    },
  })) as ToolResult;
  assert.match(resultText(failedLast), /FAIL_END/);

  const malformed = (await client.callTool({
    name: "read_output",
    arguments: {
      workspaceId,
      outputId: "../../etc/passwd",
      startLine: 1,
    },
  })) as ToolResult;
  assert.equal(malformed.isError, true);
  assert.match(resultText(malformed), /Invalid outputId/);
} finally {
  await client.close();
  await runtime.server.close();
  runtime.close();
}
