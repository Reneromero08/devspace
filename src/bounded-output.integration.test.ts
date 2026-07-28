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

function resultText(result: ToolResult): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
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

  const opened = (await client.callTool({
    name: "open_workspace",
    arguments: { path: workspaceRoot },
  })) as ToolResult;
  const workspaceId = String(opened.structuredContent?.workspaceId ?? "");
  assert.match(workspaceId, /^ws_/);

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
  assert.ok(Buffer.byteLength(inline, "utf8") < 12 * 1024);
  assert.match(inline, /BEGIN_LARGE_OUTPUT/);
  assert.match(inline, /END_LARGE_OUTPUT/);
  assert.doesNotMatch(inline, /LINE_05000_PAYLOAD/);
  assert.doesNotMatch(inline, /pi-bash-/);
  assert.equal(bash.structuredContent?.originalLines, 10_002);
  assert.equal(bash.structuredContent?.originalBytes, 280_036);
  assert.equal(
    bash.structuredContent?.sha256,
    "6449f5b3bf1ad1d392347191bac3b8bf4c17b5e1a117e10ae23825e023b40e67",
  );
  assert.equal(bash.structuredContent?.completeOutputStored, true);
  assert.equal(bash.structuredContent?.streamsMerged, true);
  const receipt = String(bash.structuredContent?.result ?? "");
  assert.match(receipt, /^Returned tool output is provided in content/);
  assert.doesNotMatch(receipt, /BEGIN_LARGE_OUTPUT|END_LARGE_OUTPUT|LINE_00001/);

  const outputId = String(bash.structuredContent?.outputId ?? "");
  assert.match(outputId, /^out_/);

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
  assert.equal(last.structuredContent?.complete, true);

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
  assert.equal(lastBytes.structuredContent?.complete, true);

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
  assert.equal(failed.structuredContent?.completeOutputStored, true);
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
