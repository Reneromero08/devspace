import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value.`);
  }
  return resolve(value);
}

function resultText(result: ToolResult): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function reconstructWithFiveTools(
  client: Client,
  workspaceId: string,
  outputId: string,
): Promise<string> {
  let offset = 1;
  let reconstructed = "";
  for (let request = 0; request < 100; request += 1) {
    const result = (await client.callTool({
      name: "read",
      arguments: {
        workspaceId,
        path: `devspace://outputs/${outputId}`,
        offset,
        limit: 7_000,
      },
    })) as ToolResult;
    reconstructed += resultText(result);
    const structured = result.structuredContent ?? {};
    if (structured.complete === true) return reconstructed;
    const nextOffset = Number(structured.nextOffset);
    if (!Number.isInteger(nextOffset) || nextOffset <= offset) {
      throw new Error(`Virtual output read did not advance for ${outputId}.`);
    }
    offset = nextOffset;
  }
  throw new Error(`Virtual output read exceeded the safety limit for ${outputId}.`);
}

const packageRoot = argument("--package-root");
const temporaryDirectories = new Set<string>();

function makeTemporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

function cleanupTemporaryDirectories(): void {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
}

process.once("exit", cleanupTemporaryDirectories);
const packageJson = JSON.parse(
  readFileSync(join(packageRoot, "package.json"), "utf8"),
) as { version?: string };
const serverModule = await import(
  pathToFileURL(join(packageRoot, "dist", "server.js")).href
);
const configModule = await import(
  pathToFileURL(join(packageRoot, "dist", "config.js")).href
);
const createMcpServerForTesting = serverModule.createMcpServerForTesting as (
  config: unknown,
) => { server: Parameters<Client["connect"]>[0] extends never ? never : any; close(): void };
const loadConfig = configModule.loadConfig as (
  env: NodeJS.ProcessEnv,
) => any;

const workspaceRoot = makeTemporaryDirectory("devspace-package-workspace-");
const stateDir = makeTemporaryDirectory("devspace-package-state-");
const configDir = makeTemporaryDirectory("devspace-package-config-");
writeFileSync(join(workspaceRoot, "README.md"), "package verification fixture\n", "utf8");

const config = loadConfig({
  DEVSPACE_CONFIG_DIR: configDir,
  DEVSPACE_ALLOWED_ROOTS: workspaceRoot,
  DEVSPACE_OAUTH_OWNER_TOKEN: "package-verification-owner-token-long-enough",
  DEVSPACE_STATE_DIR: stateDir,
  DEVSPACE_TOOL_MODE: "minimal",
  DEVSPACE_WIDGETS: "full",
  DEVSPACE_OUTPUT_MODE: "auto",
  DEVSPACE_INLINE_OUTPUT_CHARACTERS: "1000",
  DEVSPACE_HARD_INLINE_OUTPUT_CHARACTERS: "100000",
  DEVSPACE_OUTPUT_RETENTION_HOURS: "1",
  DEVSPACE_MAX_STORED_OUTPUT_BYTES: "1000000",
});

const runtime = createMcpServerForTesting(config);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await runtime.server.connect(serverTransport);
const client = new Client({ name: "devspace-package-verifier", version: "1.0.0" });
await client.connect(clientTransport);

try {
  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    "get_output_mode",
    "set_output_mode",
    "open_workspace",
    "read_output",
    "read",
    "write",
    "edit",
    "bash",
  ]);
  const bashSchema = listed.tools.find((tool) => tool.name === "bash")?.inputSchema as {
    properties?: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(bashSchema.properties ?? {}), [
    "workspaceId",
    "command",
    "workingDirectory",
    "timeout",
    "outputMode",
    "maxInlineCharacters",
  ]);
  const setModeTool = listed.tools.find(
    (tool) => tool.name === "set_output_mode",
  ) as {
    _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
  } | undefined;
  const writeTool = listed.tools.find(
    (tool) => tool.name === "write",
  ) as { _meta?: { ui?: { visibility?: string[] } } } | undefined;
  assert.deepEqual(setModeTool?._meta?.ui?.visibility, ["model"]);
  assert.equal(
    setModeTool?._meta?.ui?.resourceUri,
    "ui://devspace/workspace-app.html",
  );
  assert.equal(names.includes("set_output_mode_ui"), false);
  assert.deepEqual(writeTool?._meta?.ui?.visibility, ["model"]);

  const resources = await client.listResources();
  for (const resourceUri of [
    "ui://devspace/workspace-app.html",
    "ui://devspace/workspace-app-1.1.0-fork.4.html",
  ]) {
    const workspaceApp = resources.resources.find(
      (resource) => resource.uri === resourceUri,
    );
    assert.equal(workspaceApp?.mimeType, "text/html;profile=mcp-app");
    const workspaceTemplate = await client.readResource({ uri: resourceUri });
    assert.equal(workspaceTemplate.contents.length, 1);
    const workspaceTemplateContent = workspaceTemplate.contents[0];
    assert.ok(workspaceTemplateContent && "text" in workspaceTemplateContent);
    assert.equal(workspaceTemplateContent.uri, resourceUri);
    assert.equal(
      workspaceTemplateContent.mimeType,
      "text/html;profile=mcp-app",
    );
    assert.match(workspaceTemplateContent.text, /<!doctype html>/i);
  }

  const opened = (await client.callTool({
    name: "open_workspace",
    arguments: { path: workspaceRoot },
  })) as ToolResult;
  const workspaceId = String(opened.structuredContent?.workspaceId ?? "");
  assert.match(workspaceId, /^ws_/);
  assert.match(resultText(opened), /devspace:\/\/settings\/output-mode/);

  const changed = (await client.callTool({
    name: "write",
    arguments: {
      workspaceId,
      path: "devspace://settings/output-mode",
      content: "full",
    },
  })) as ToolResult;
  assert.match(resultText(changed), /changed from auto to full/);

  const current = (await client.callTool({
    name: "read",
    arguments: {
      workspaceId,
      path: "devspace://settings/output-mode",
    },
  })) as ToolResult;
  assert.match(resultText(current), /Current DevSpace output mode: full/);

  const node = process.platform === "win32"
    ? `"${process.execPath}"`
    : JSON.stringify(process.execPath);
  const expected = "PACKAGE_BEGIN\n" + "x".repeat(20_000) + "\nPACKAGE_END\n";
  const command = `${node} -e "process.stdout.write('PACKAGE_BEGIN\\n' + 'x'.repeat(20000) + '\\nPACKAGE_END\\n')"`;
  const inherited = (await client.callTool({
    name: "bash",
    arguments: { workspaceId, command },
  })) as ToolResult;
  assert.equal(inherited.structuredContent?.outputModeApplied, "full");
  assert.equal(resultText(inherited), expected);

  const cappedFull = (await client.callTool({
    name: "bash",
    arguments: {
      workspaceId,
      command,
      outputMode: "full",
      maxInlineCharacters: 1_000,
    },
  })) as ToolResult;
  assert.equal(cappedFull.structuredContent?.outputModeApplied, "preview");
  assert.equal(cappedFull.structuredContent?.fullInlineRefused, true);
  assert.equal(cappedFull.structuredContent?.inlineOutputCharacters, 1_000);

  const preview = (await client.callTool({
    name: "bash",
    arguments: {
      workspaceId,
      command: `DEVSPACE_OUTPUT_MODE=preview DEVSPACE_MAX_INLINE_CHARACTERS=1000 ${command}`,
    },
  })) as ToolResult;
  assert.equal(preview.structuredContent?.outputModeApplied, "preview");
  const outputId = String(preview.structuredContent?.outputId ?? "");
  assert.match(outputId, /^out_/);
  const reconstructed = await reconstructWithFiveTools(
    client,
    workspaceId,
    outputId,
  );
  assert.equal(sha256(reconstructed), sha256(expected));

  const metadata = (await client.callTool({
    name: "bash",
    arguments: {
      workspaceId,
      command,
      outputMode: "metadata",
    },
  })) as ToolResult;
  assert.match(resultText(metadata), /Output body omitted in metadata mode/);
  assert.equal(metadata.structuredContent?.inlineOutputCharacters, 0);
  assert.equal(metadata.structuredContent?.inlineOutputTruncated, true);

  const malformedOutputPath = (await client.callTool({
    name: "read",
    arguments: {
      workspaceId,
      path: "devspace://outputs/%",
    },
  })) as ToolResult;
  assert.equal(malformedOutputPath.isError, true);
  assert.match(resultText(malformedOutputPath), /Invalid encoded DevSpace output path/);

  const restored = (await client.callTool({
    name: "write",
    arguments: {
      workspaceId,
      path: "devspace://settings/output-mode",
      content: "auto",
    },
  })) as ToolResult;
  assert.match(resultText(restored), /changed from full to auto/);

  console.log(JSON.stringify({
    packageRoot,
    version: packageJson.version,
    tools: names,
    bashInputs: Object.keys(bashSchema.properties ?? {}),
    fiveToolModeSwitchVerified: true,
    inheritedFullVerified: true,
    modelSettingsVisibilityVerified: true,
    interactiveModeActionsRemoved: true,
    stableAndCompatibilityResourcesVerified: true,
    modelOnlyWriteVerified: true,
    oneCommandOverrideVerified: true,
    explicitFullCapVerified: true,
    metadataAccountingVerified: true,
    malformedVirtualPathVerified: true,
    fiveToolReconstructionVerified: true,
    reconstructedSha256: sha256(reconstructed),
  }, null, 2));
} finally {
  await client.close();
  await runtime.server.close();
  runtime.close();
  cleanupTemporaryDirectories();
}
