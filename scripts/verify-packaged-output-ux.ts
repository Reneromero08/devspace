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
  if (index === -1 || !process.argv[index + 1]) {
    throw new Error(`${name} is required.`);
  }
  return resolve(String(process.argv[index + 1]));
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

const workspaceRoot = mkdtempSync(join(tmpdir(), "devspace-package-workspace-"));
const stateDir = mkdtempSync(join(tmpdir(), "devspace-package-state-"));
const configDir = mkdtempSync(join(tmpdir(), "devspace-package-config-"));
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
    oneCommandOverrideVerified: true,
    fiveToolReconstructionVerified: true,
    reconstructedSha256: sha256(reconstructed),
  }, null, 2));
} finally {
  await client.close();
  await runtime.server.close();
  runtime.close();
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
}
