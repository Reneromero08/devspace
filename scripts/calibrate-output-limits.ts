import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { createMcpServerForTesting } from "../src/server.js";
import type { OutputMode } from "../src/tool-output.js";

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
}

interface CalibrationRow {
  schemaVersion: "devspace.output-calibration.local.v1";
  recordedAt: string;
  sizeCharacters: number;
  modeRequested: OutputMode;
  modeApplied: string;
  widgets: "off" | "full";
  repetition: number;
  latencyMs: number;
  serializedResponseCharacters: number;
  contentCharacters: number;
  structuredResultCharacters: number;
  metaCharacters: number;
  inlineOutputCharacters: number;
  inlineOutputTruncated: boolean;
  omittedOutputCharacters: number;
  outputStoredCompletely: boolean | null;
  outputIdPresent: boolean;
  reconstructionVerified: boolean | null;
  fiveToolReconstructionVerified: boolean | null;
  originalSha256: string;
  reconstructedSha256: string | null;
  fiveToolReconstructedSha256: string | null;
  heapUsedBefore: number;
  heapUsedAfter: number;
  heapDelta: number;
}

const DEFAULT_SIZES = [
  1_024,
  4_096,
  8_192,
  12_000,
  20_000,
  32_000,
  50_000,
  100_000,
  250_000,
  500_000,
  1_000_000,
];
const MODES: OutputMode[] = ["auto", "full", "preview", "metadata"];
const WIDGET_MODES: Array<"off" | "full"> = ["off", "full"];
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

function flagValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value.`);
  }
  return value;
}

function parseIntegerFlag(name: string, fallback: number): number {
  const rawValue = flagValue(name);
  if (rawValue === undefined) return fallback;
  const value = Number(rawValue);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function parseStringFlag(name: string, fallback: string): string {
  return flagValue(name) ?? fallback;
}

function parseSizesFlag(fallback: number[]): number[] {
  const rawValue = flagValue("--sizes");
  if (rawValue === undefined) return fallback;
  const entries = rawValue.split(",").map((value) => value.trim());
  const values = entries.map((value) => Number(value));
  if (
    entries.length === 0 ||
    entries.some((value) => value.length === 0) ||
    values.some(
      (value) => !Number.isFinite(value) || !Number.isInteger(value) || value < 1,
    )
  ) {
    throw new Error("--sizes must be a comma-separated list of positive integers.");
  }
  return Array.from(new Set(values));
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function resultText(result: ToolResult): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

function exactPayload(sizeCharacters: number): string {
  const head = `CALIBRATION_BEGIN_${sizeCharacters}\n`;
  const tail = `\nCALIBRATION_END_${sizeCharacters}\n`;
  const bodyLength = Math.max(0, sizeCharacters - head.length - tail.length);
  return head + "x".repeat(bodyLength) + tail;
}

function commandForPayload(payloadCharacters: number): string {
  const head = `CALIBRATION_BEGIN_${payloadCharacters}\\n`;
  const tail = `\\nCALIBRATION_END_${payloadCharacters}\\n`;
  const bodyLength = Math.max(
    0,
    payloadCharacters -
      `CALIBRATION_BEGIN_${payloadCharacters}\n`.length -
      `\nCALIBRATION_END_${payloadCharacters}\n`.length,
  );
  const node = process.platform === "win32"
    ? `"${process.execPath}"`
    : JSON.stringify(process.execPath);
  return `${node} -e "process.stdout.write('${head}' + 'x'.repeat(${bodyLength}) + '${tail}')"`;
}

async function connectedClient(
  workspaceRoot: string,
  stateDir: string,
  widgets: "off" | "full",
) {
  const configDir = makeTemporaryDirectory(
    "devspace-output-calibration-config-",
  );
  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: configDir,
    DEVSPACE_ALLOWED_ROOTS: workspaceRoot,
    DEVSPACE_OAUTH_OWNER_TOKEN: "calibration-owner-token-long-enough",
    DEVSPACE_STATE_DIR: stateDir,
    DEVSPACE_TOOL_MODE: "minimal",
    DEVSPACE_WIDGETS: widgets,
    DEVSPACE_OUTPUT_MODE: "auto",
    DEVSPACE_INLINE_OUTPUT_CHARACTERS: "12000",
    DEVSPACE_HARD_INLINE_OUTPUT_CHARACTERS: "500000",
    DEVSPACE_OUTPUT_RETENTION_HOURS: "1",
    DEVSPACE_MAX_STORED_OUTPUT_BYTES: "2000000",
    DEVSPACE_LOG_LEVEL: "silent",
  });
  const runtime = createMcpServerForTesting(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await runtime.server.connect(serverTransport);
  const client = new Client({ name: "devspace-output-calibration", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await runtime.server.close();
      runtime.close();
    },
  };
}

async function openWorkspace(client: Client, root: string): Promise<string> {
  const result = (await client.callTool({
    name: "open_workspace",
    arguments: { path: root },
  })) as ToolResult;
  const workspaceId = result.structuredContent?.workspaceId;
  if (typeof workspaceId !== "string") throw new Error("open_workspace did not return a workspaceId.");
  return workspaceId;
}

async function reconstruct(
  client: Client,
  workspaceId: string,
  outputId: string,
): Promise<string> {
  let offset = 0;
  let value = "";
  for (let index = 0; index < 1_000; index += 1) {
    const result = (await client.callTool({
      name: "read_output",
      arguments: { workspaceId, outputId, offset, limit: 64_000 },
    })) as ToolResult;
    value += resultText(result);
    const structured = result.structuredContent ?? {};
    if (structured.complete === true) return value;
    const nextOffset = Number(structured.nextOffset);
    if (!Number.isInteger(nextOffset) || nextOffset <= offset) {
      throw new Error(`read_output did not advance for ${outputId}.`);
    }
    offset = nextOffset;
  }
  throw new Error(`read_output exceeded the chunk safety limit for ${outputId}.`);
}

async function reconstructWithFiveTools(
  client: Client,
  workspaceId: string,
  outputId: string,
): Promise<string> {
  let offset = 1;
  let value = "";
  for (let index = 0; index < 1_000; index += 1) {
    const result = (await client.callTool({
      name: "read",
      arguments: {
        workspaceId,
        path: `devspace://outputs/${outputId}`,
        offset,
        limit: 64_000,
      },
    })) as ToolResult;
    value += resultText(result);
    const structured = result.structuredContent ?? {};
    if (structured.complete === true) return value;
    const nextOffset = Number(structured.nextOffset);
    if (!Number.isInteger(nextOffset) || nextOffset <= offset) {
      throw new Error(`five-tool read did not advance for ${outputId}.`);
    }
    offset = nextOffset;
  }
  throw new Error(`five-tool read exceeded the chunk safety limit for ${outputId}.`);
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

const repetitions = parseIntegerFlag("--repetitions", 3);
const sizes = parseSizesFlag(DEFAULT_SIZES);
const outputDir = resolve(
  parseStringFlag(
    "--output-dir",
    join(tmpdir(), `devspace-output-calibration-${Date.now()}`),
  ),
);
mkdirSync(outputDir, { recursive: true });
const workspaceRoot = makeTemporaryDirectory(
  "devspace-output-calibration-workspace-",
);
writeFileSync(join(workspaceRoot, "README.md"), "output calibration fixture\n", "utf8");
const rows: CalibrationRow[] = [];

for (const widgets of WIDGET_MODES) {
  const stateDir = makeTemporaryDirectory(
    `devspace-output-calibration-state-${widgets}-`,
  );
  const { client, close } = await connectedClient(workspaceRoot, stateDir, widgets);
  try {
    const workspaceId = await openWorkspace(client, workspaceRoot);
    for (const sizeCharacters of sizes) {
      const expected = exactPayload(sizeCharacters);
      const expectedSha = sha256(expected);
      const command = commandForPayload(sizeCharacters);
      for (const modeRequested of MODES) {
        for (let repetition = 1; repetition <= repetitions; repetition += 1) {
          const heapUsedBefore = process.memoryUsage().heapUsed;
          const startedAt = performance.now();
          const result = (await client.callTool({
            name: "bash",
            arguments: {
              workspaceId,
              command,
              outputMode: modeRequested,
            },
          })) as ToolResult;
          const latencyMs = performance.now() - startedAt;
          const heapUsedAfter = process.memoryUsage().heapUsed;
          const structured = result.structuredContent ?? {};
          const outputId = typeof structured.outputId === "string" ? structured.outputId : undefined;
          let reconstructedSha256: string | null = null;
          let reconstructionVerified: boolean | null = null;
          let fiveToolReconstructedSha256: string | null = null;
          let fiveToolReconstructionVerified: boolean | null = null;
          if (outputId) {
            const reconstructed = await reconstruct(client, workspaceId, outputId);
            reconstructedSha256 = sha256(reconstructed);
            reconstructionVerified = reconstructedSha256 === expectedSha;
            const fiveToolReconstructed = await reconstructWithFiveTools(
              client,
              workspaceId,
              outputId,
            );
            fiveToolReconstructedSha256 = sha256(fiveToolReconstructed);
            fiveToolReconstructionVerified =
              fiveToolReconstructedSha256 === expectedSha;
          }
          rows.push({
            schemaVersion: "devspace.output-calibration.local.v1",
            recordedAt: new Date().toISOString(),
            sizeCharacters,
            modeRequested,
            modeApplied: String(structured.outputModeApplied ?? "unknown"),
            widgets,
            repetition,
            latencyMs,
            serializedResponseCharacters: JSON.stringify(result).length,
            contentCharacters: resultText(result).length,
            structuredResultCharacters: String(structured.result ?? "").length,
            metaCharacters: JSON.stringify(result._meta ?? {}).length,
            inlineOutputCharacters: Number(structured.inlineOutputCharacters ?? 0),
            inlineOutputTruncated: structured.inlineOutputTruncated === true,
            omittedOutputCharacters: Number(structured.omittedOutputCharacters ?? 0),
            outputStoredCompletely:
              typeof structured.outputStoredCompletely === "boolean"
                ? structured.outputStoredCompletely
                : null,
            outputIdPresent: Boolean(outputId),
            reconstructionVerified,
            fiveToolReconstructionVerified,
            originalSha256: expectedSha,
            reconstructedSha256,
            fiveToolReconstructedSha256,
            heapUsedBefore,
            heapUsedAfter,
            heapDelta: heapUsedAfter - heapUsedBefore,
          });
        }
      }
    }
  } finally {
    await close();
  }
}

const jsonlPath = join(outputDir, "local-mcp-calibration.jsonl");
writeFileSync(jsonlPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");

const summaries = MODES.flatMap((mode) =>
  WIDGET_MODES.map((widgets) => {
    const subset = rows.filter((row) => row.modeRequested === mode && row.widgets === widgets);
    return {
      mode,
      widgets,
      calls: subset.length,
      latencyMsP50: percentile(subset.map((row) => row.latencyMs), 0.5),
      latencyMsP95: percentile(subset.map((row) => row.latencyMs), 0.95),
      serializedResponseCharactersP50: percentile(
        subset.map((row) => row.serializedResponseCharacters),
        0.5,
      ),
      serializedResponseCharactersMax: Math.max(
        0,
        ...subset.map((row) => row.serializedResponseCharacters),
      ),
      reconstructionFailures: subset.filter((row) => row.reconstructionVerified === false).length,
      fiveToolReconstructionFailures: subset.filter(
        (row) => row.fiveToolReconstructionVerified === false,
      ).length,
      incompleteStores: subset.filter((row) => row.outputStoredCompletely === false).length,
    };
  }),
);

const summary = {
  schemaVersion: "devspace.output-calibration.summary.v1",
  generatedAt: new Date().toISOString(),
  outputDir,
  repetitions,
  sizesCharacters: sizes,
  modes: MODES,
  widgetModes: WIDGET_MODES,
  rows: rows.length,
  allReconstructionsVerified: rows.every(
    (row) =>
      row.reconstructionVerified !== false &&
      row.fiveToolReconstructionVerified !== false,
  ),
  note:
    "This dataset measures the local MCP implementation. It does not establish ChatGPT web-app delivery or browser-rendering limits; those require a separate end-to-end soak dataset after explicit installation authorization.",
  summaries,
};
const summaryPath = join(outputDir, "local-mcp-summary.json");
writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + "\n", "utf8");

const soakCases = sizes.flatMap((sizeCharacters) =>
  MODES.map((mode) => ({
    schemaVersion: "devspace.output-calibration.chatgpt-case.v1",
    sizeCharacters,
    mode,
    repetitions: sizeCharacters <= 50_000 ? 25 : 10,
    observations: {
      callsCompleted: null,
      messageDeliveryFailures: null,
      browserSlowdownObserved: null,
      medianToolLatencyMs: null,
      p95ToolLatencyMs: null,
      notes: null,
    },
  })),
);
const soakPath = join(outputDir, "chatgpt-soak-cases.jsonl");
writeFileSync(soakPath, soakCases.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");

console.log(JSON.stringify({ jsonlPath, summaryPath, soakPath, summary }, null, 2));
cleanupTemporaryDirectories();
