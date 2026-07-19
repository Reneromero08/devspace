import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "./config.js";
import { createMcpServerForTesting } from "./server.js";

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
}

function resultText(result: ToolResult): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

function testConfig(
  root: string,
  stateDir: string,
  toolMode: "minimal" | "codex",
  widgets: "off" | "full" = "off",
) {
  return loadConfig({
    DEVSPACE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "devspace-mcp-config-test-")),
    DEVSPACE_ALLOWED_ROOTS: root,
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    DEVSPACE_STATE_DIR: stateDir,
    DEVSPACE_TOOL_MODE: toolMode,
    DEVSPACE_WIDGETS: widgets,
    DEVSPACE_OUTPUT_MODE: "auto",
    DEVSPACE_INLINE_OUTPUT_CHARACTERS: "1000",
    DEVSPACE_HARD_INLINE_OUTPUT_CHARACTERS: "100000",
    DEVSPACE_OUTPUT_RETENTION_HOURS: "1",
    DEVSPACE_MAX_STORED_OUTPUT_BYTES: "1000000",
  });
}

async function connectedClient(
  root: string,
  stateDir: string,
  toolMode: "minimal" | "codex",
  widgets: "off" | "full" = "off",
) {
  const runtime = createMcpServerForTesting(
    testConfig(root, stateDir, toolMode, widgets),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await runtime.server.connect(serverTransport);
  const client = new Client({ name: "devspace-output-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    runtime,
    client,
    close: async () => {
      await client.close();
      await runtime.server.close();
      runtime.close();
    },
  };
}

async function openWorkspace(client: Client, root: string): Promise<string> {
  const opened = (await client.callTool({
    name: "open_workspace",
    arguments: { path: root },
  })) as ToolResult;
  const workspaceId = opened.structuredContent?.workspaceId;
  assert.equal(typeof workspaceId, "string");
  return workspaceId as string;
}

async function readCompleteOutput(
  client: Client,
  workspaceId: string,
  outputId: string,
): Promise<string> {
  let offset = 0;
  let reconstructed = "";
  for (let request = 0; request < 100; request += 1) {
    const result = (await client.callTool({
      name: "read_output",
      arguments: { workspaceId, outputId, offset, limit: 7_000 },
    })) as ToolResult;
    reconstructed += resultText(result);
    const structured = result.structuredContent ?? {};
    offset = Number(structured.nextOffset);
    if (structured.complete === true) return reconstructed;
  }
  throw new Error("Stored output did not complete within 100 chunks.");
}

const workspaceRoot = mkdtempSync(join(tmpdir(), "devspace-mcp-workspace-test-"));
writeFileSync(join(workspaceRoot, "README.md"), "integration fixture\n", "utf8");
const node = process.platform === "win32"
  ? `"${process.execPath}"`
  : JSON.stringify(process.execPath);
const expected = "MCP_BEGIN\n" + "x".repeat(50_000) + "\nMCP_END\n";
const command = `${node} -e "process.stdout.write('MCP_BEGIN\\n' + 'x'.repeat(50000) + '\\nMCP_END\\n')"`;

{
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-mcp-minimal-state-"));
  const { runtime, client, close } = await connectedClient(workspaceRoot, stateDir, "minimal");
  try {
    const tools = await client.listTools();
    const names = new Set(tools.tools.map((tool) => tool.name));
    assert.equal(names.has("bash"), true);
    assert.equal(names.has("read_output"), true);
    const bashSchema = tools.tools.find((tool) => tool.name === "bash")?.inputSchema as {
      properties?: Record<string, unknown>;
    };
    assert.ok(bashSchema.properties?.outputMode);
    assert.ok(bashSchema.properties?.maxInlineCharacters);

    const workspaceId = await openWorkspace(client, workspaceRoot);
    const preview = (await client.callTool({
      name: "bash",
      arguments: {
        workspaceId,
        command,
        outputMode: "preview",
        maxInlineCharacters: 1_000,
      },
    })) as ToolResult;
    const previewStructured = preview.structuredContent ?? {};
    assert.equal(previewStructured.outputModeApplied, "preview");
    assert.equal(previewStructured.inlineOutputTruncated, true);
    assert.equal(previewStructured.outputStoredCompletely, true);
    assert.match(resultText(preview), /^MCP_BEGIN\n/);
    assert.match(resultText(preview), /\nMCP_END\n$/);
    const outputId = String(previewStructured.outputId);
    assert.match(outputId, /^out_/);
    assert.equal(
      await readCompleteOutput(client, workspaceId, outputId),
      expected,
    );

    const metadata = (await client.callTool({
      name: "bash",
      arguments: {
        workspaceId,
        command,
        outputMode: "metadata",
      },
    })) as ToolResult;
    assert.equal(metadata.structuredContent?.outputModeApplied, "metadata");
    assert.doesNotMatch(resultText(metadata), /MCP_BEGIN/);
    assert.match(String(metadata.structuredContent?.outputId), /^out_/);

    const failingExpected =
      "MCP_FAIL_BEGIN\n" + "y".repeat(50_000) + "\nMCP_FAIL_END\n";
    const failingCommand = `${node} -e "process.stderr.write('MCP_FAIL_BEGIN\\n' + 'y'.repeat(50000) + '\\nMCP_FAIL_END\\n'); process.exit(7)"`;
    const failed = (await client.callTool({
      name: "bash",
      arguments: {
        workspaceId,
        command: failingCommand,
        outputMode: "preview",
        maxInlineCharacters: 1_000,
      },
    })) as ToolResult;
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent?.exitCode, 7);
    assert.equal(failed.structuredContent?.outputStoredCompletely, true);
    assert.equal(
      await readCompleteOutput(
        client,
        workspaceId,
        String(failed.structuredContent?.outputId),
      ),
      failingExpected,
    );
  } finally {
    await close();
  }
}

{
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-mcp-minimal-full-state-"));
  const { client, close } = await connectedClient(workspaceRoot, stateDir, "minimal");
  try {
    const workspaceId = await openWorkspace(client, workspaceRoot);
    const full = (await client.callTool({
      name: "bash",
      arguments: {
        workspaceId,
        command,
        outputMode: "full",
        maxInlineCharacters: 1_000,
      },
    })) as ToolResult;
    assert.equal(full.structuredContent?.outputModeApplied, "full");
    assert.equal(resultText(full), expected);

    const oversizedCommand = `${node} -e "process.stdout.write('HARD_BEGIN\\n' + 'z'.repeat(120000) + '\\nHARD_END\\n')"`;
    const refused = (await client.callTool({
      name: "bash",
      arguments: {
        workspaceId,
        command: oversizedCommand,
        outputMode: "full",
        maxInlineCharacters: 1_000,
      },
    })) as ToolResult;
    assert.equal(refused.structuredContent?.outputModeApplied, "preview");
    assert.equal(refused.structuredContent?.fullInlineRefused, true);
    assert.equal(refused.structuredContent?.outputStoredCompletely, true);
    assert.match(String(refused.structuredContent?.outputId), /^out_/);
  } finally {
    await close();
  }
}

{
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-mcp-widget-state-"));
  const { client, close } = await connectedClient(
    workspaceRoot,
    stateDir,
    "minimal",
    "full",
  );
  try {
    const workspaceId = await openWorkspace(client, workspaceRoot);
    const full = (await client.callTool({
      name: "bash",
      arguments: {
        workspaceId,
        command,
        outputMode: "full",
        maxInlineCharacters: 1_000,
      },
    })) as ToolResult;
    assert.equal(resultText(full), expected);
    const card = (full._meta?.card ?? {}) as {
      payload?: { content?: Array<{ type?: string; text?: string }> };
    };
    const widgetText =
      card.payload?.content
        ?.filter((item) => item.type === "text")
        .map((item) => item.text ?? "")
        .join("\n") ?? "";
    assert.ok(Array.from(widgetText).length <= 1_000);
    assert.match(widgetText, /^MCP_BEGIN\n/);
    assert.match(widgetText, /\nMCP_END\n$/);
  } finally {
    await close();
  }
}

{
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-mcp-codex-state-"));
  const { client, close } = await connectedClient(workspaceRoot, stateDir, "codex");
  try {
    const workspaceId = await openWorkspace(client, workspaceRoot);
    const preview = (await client.callTool({
      name: "exec_command",
      arguments: {
        workspaceId,
        cmd: command,
        outputMode: "preview",
        maxInlineCharacters: 1_000,
        yieldTimeMs: 30_000,
      },
    })) as ToolResult;
    const structured = preview.structuredContent ?? {};
    assert.equal(structured.outputModeApplied, "preview");
    assert.equal(structured.running, false);
    assert.equal(structured.exitCode, 0);
    assert.equal(structured.outputStoredCompletely, true);
    assert.equal(
      await readCompleteOutput(client, workspaceId, String(structured.outputId)),
      expected,
    );

    const interactiveCommand = `${node} -e "process.stdout.write('STREAM_BEGIN\\n'); process.stdin.once('data', () => { process.stdout.write('STREAM_PAYLOAD_BEGIN\\n' + 'q'.repeat(50000) + '\\nSTREAM_PAYLOAD_END\\n'); process.exit(0); })"`;
    const started = (await client.callTool({
      name: "exec_command",
      arguments: {
        workspaceId,
        cmd: interactiveCommand,
        outputMode: "preview",
        maxInlineCharacters: 1_000,
        yieldTimeMs: 20,
      },
    })) as ToolResult;
    assert.equal(started.structuredContent?.running, true);
    const sessionId = Number(started.structuredContent?.sessionId);
    const streamingOutputId = String(started.structuredContent?.outputId);
    assert.match(streamingOutputId, /^out_/);

    const finished = (await client.callTool({
      name: "write_stdin",
      arguments: {
        workspaceId,
        sessionId,
        chars: "go\\n",
        outputMode: "preview",
        maxInlineCharacters: 1_000,
        yieldTimeMs: 30_000,
      },
    })) as ToolResult;
    assert.equal(finished.structuredContent?.running, false);
    assert.equal(finished.structuredContent?.exitCode, 0);
    assert.equal(finished.structuredContent?.outputId, streamingOutputId);
    assert.equal(
      await readCompleteOutput(client, workspaceId, streamingOutputId),
      "STREAM_BEGIN\n" +
        "STREAM_PAYLOAD_BEGIN\n" +
        "q".repeat(50_000) +
        "\nSTREAM_PAYLOAD_END\n",
    );
  } finally {
    await close();
  }
}
