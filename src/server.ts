import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import type { Request, Response } from "express";
import * as z from "zod/v4";
import { applyPatch } from "./apply-patch.js";
import { loadConfig, type ServerConfig, type WidgetMode } from "./config.js";
import {
  logEvent,
  requestIp,
  requestPath,
  commandPreview,
  sessionIdPrefix,
} from "./logger.js";
import {
  editFileTool,
  findFilesTool,
  grepFilesTool,
  listDirectoryTool,
  readFileTool,
  runShellTool,
  writeFileTool,
} from "./pi-tools.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import {
  McpSessionRegistry,
  type McpSessionCloseResult,
} from "./mcp-sessions.js";
import { ProcessSessionManager, type ProcessSnapshot } from "./process-sessions.js";
import { OutputStore, type StoredOutputRecord } from "./output-store.js";
import { OutputModeStore } from "./output-mode-store.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { formatPathForPrompt } from "./skills.js";
import {
  outputMetadata,
  presentOutput,
  type OutputMode,
  type OutputPresentation,
} from "./tool-output.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { formatAgentsPath, WorkspaceRegistry } from "./workspaces.js";
import { summarizeLocalAgentProfile } from "./local-agent-profiles.js";
import {
  formatLocalAgentProviderAvailabilitySummary,
  getLocalAgentProviderAvailabilitySnapshot,
  type LocalAgentProviderAvailability,
} from "./local-agent-availability.js";

type Transport = StreamableHTTPServerTransport;
// MCP clients can reconnect without closing the previous transport. Bound stale
// session retention so abandoned MCP servers do not accumulate for the life of the process.
const MCP_SESSION_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const MCP_SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1_000;
const WORKSPACE_APP_URI = "ui://devspace/workspace-app.html";
const WORKSPACE_APP_MANIFEST_ENTRY = "workspace-app.html";
const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const EDIT_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const SHELL_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

interface RunningServer {
  app: ReturnType<typeof createMcpExpressApp>;
  config: ServerConfig;
  localAgentProviders: LocalAgentProviderAvailability[];
  close(): Promise<void>;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface WorkspaceAppManifestEntry {
  file: string;
  css?: string[];
  isEntry?: boolean;
}

type WorkspaceAppManifest = Record<string, WorkspaceAppManifestEntry>;

interface DiffStats {
  additions: number;
  removals: number;
}

type ToolWidgetKind =
  | "workspace"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "directory"
  | "shell"
  | "output"
  | "settings"
  | "show_changes";

interface ToolDefinitionMeta extends Record<string, unknown> {
  ui: {
    resourceUri?: string;
    visibility: Array<"model" | "app">;
  };
}

interface ToolWidgetDescriptorMeta {
  _meta: ToolDefinitionMeta;
}

function appOnlyToolMeta(): ToolWidgetDescriptorMeta {
  return {
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  };
}

function shouldAttachWidget(mode: WidgetMode, kind: ToolWidgetKind): boolean {
  switch (mode) {
    case "off":
      return false;
    case "changes":
      return (
        kind === "workspace" ||
        kind === "settings" ||
        kind === "show_changes"
      );
    case "full":
      return true;
  }
}

function toolWidgetDescriptorMeta(
  config: ServerConfig,
  kind: ToolWidgetKind,
  appCallable = false,
): ToolWidgetDescriptorMeta {
  return {
    _meta: {
      ui: {
        ...(shouldAttachWidget(config.widgets, kind)
          ? { resourceUri: WORKSPACE_APP_URI }
          : {}),
        visibility: appCallable ? ["model", "app"] : ["model"],
      },
    },
  };
}

function toolResultMeta(
  config: ServerConfig,
  kind: ToolWidgetKind,
  tool: string,
  card: Record<string, unknown>,
): Record<string, unknown> {
  return shouldAttachWidget(config.widgets, kind)
    ? { tool, card }
    : { tool };
}

const toolNames = {
  openWorkspace: "open_workspace",
  getOutputMode: "get_output_mode",
  setOutputMode: "set_output_mode",
  setOutputModeUi: "set_output_mode_ui",
  read: "read",
  readOutput: "read_output",
  write: "write",
  edit: "edit",
  grep: "grep",
  glob: "glob",
  ls: "ls",
  shell: "bash",
} as const;

const OUTPUT_MODE_CONTROL_PATH = "devspace://settings/output-mode";
const STORED_OUTPUT_PATH_PREFIX = "devspace://outputs/";
const outputModeValueSchema = z.enum([
  "auto",
  "full",
  "preview",
  "metadata",
]);

function isOutputModeControlPath(path: string): boolean {
  return path.trim().toLowerCase() === OUTPUT_MODE_CONTROL_PATH;
}

function storedOutputIdFromVirtualPath(path: string): string | undefined {
  const normalized = path.trim();
  if (!normalized.toLowerCase().startsWith(STORED_OUTPUT_PATH_PREFIX)) {
    return undefined;
  }
  let outputId: string;
  try {
    outputId = decodeURIComponent(
      normalized.slice(STORED_OUTPUT_PATH_PREFIX.length),
    );
  } catch {
    throw new Error("Invalid encoded DevSpace output path.");
  }
  if (!/^out_[0-9a-f-]{36}$/.test(outputId)) {
    throw new Error("Invalid DevSpace output path.");
  }
  return outputId;
}

interface ShellCommandCompatibilityControls {
  command: string;
  outputMode?: OutputMode;
  maxInlineCharacters?: number;
}

function extractShellCommandCompatibilityControls(
  command: string,
): ShellCommandCompatibilityControls {
  let remaining = command.trimStart();
  let outputMode: OutputMode | undefined;
  let maxInlineCharacters: number | undefined;

  while (true) {
    const assignment = remaining.match(
      /^(DEVSPACE_OUTPUT_MODE|DEVSPACE_MAX_INLINE_CHARACTERS)=([^\s]+)(?:\s+|$)/,
    );
    if (!assignment) break;
    const [, key, rawValue] = assignment;
    remaining = remaining.slice(assignment[0].length);
    if (key === "DEVSPACE_OUTPUT_MODE") {
      const parsedMode = outputModeValueSchema.safeParse(rawValue.toLowerCase());
      if (!parsedMode.success) {
        throw new Error(
          "DEVSPACE_OUTPUT_MODE must be auto, full, preview, or metadata.",
        );
      }
      outputMode = parsedMode.data;
      continue;
    }
    const parsedLimit = Number(rawValue);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
      throw new Error(
        "DEVSPACE_MAX_INLINE_CHARACTERS must be a positive integer.",
      );
    }
    maxInlineCharacters = parsedLimit;
  }

  return {
    command: remaining,
    outputMode,
    maxInlineCharacters,
  };
}

interface ToolLogFields {
  tool: string;
  workspaceId?: string;
  path?: string;
  workingDirectory?: string;
  command?: string;
  commandLength?: number;
  success: boolean;
  durationMs: number;
  error?: string;
}

function serverInstructions(config: ServerConfig): string {
  const showChangesInstruction =
    config.widgets === "changes"
      ? " If the turn successfully modifies files by creating, editing, overwriting, deleting, moving, or applying patches, call show_changes exactly once for that workspace after the final related file change and before your final response so the user can inspect the aggregate diff for that turn. Do not call it after every individual file change; do not skip it because individual file-change tools already returned diffs."
      : "";
  const outputModeInstruction =
    ` Treat output mode as a persistent DevSpace user setting. Prefer ${toolNames.setOutputMode} and ${toolNames.getOutputMode} when those actions are available. In hosts that expose only the original five DevSpace tools, set the mode by calling ${toolNames.write} with path ${OUTPUT_MODE_CONTROL_PATH} and content auto, full, preview, or metadata; read the active mode by calling ${toolNames.read} with that same virtual path. Natural language mappings: complete, full, untruncated, or all output means full; preview, concise, bounded, or do not flood the chat means preview; quiet, status only, hashes only, or metadata only means metadata; normal or default behavior means auto. Later read and command calls inherit the active setting. For a one-command override in a five-tool host, prefix the bash command with DEVSPACE_OUTPUT_MODE=<mode> and optionally DEVSPACE_MAX_INLINE_CHARACTERS=<positive integer>; DevSpace strips those control assignments before execution. If a result includes an outputId, prefer ${toolNames.readOutput}; in five-tool hosts call ${toolNames.read} with path ${STORED_OUTPUT_PATH_PREFIX}<outputId>, using offset as a 1-based character offset and limit as a character count. Do not automatically reconstruct a large result when the bounded view is sufficient.`;

  if (config.toolMode === "codex") {
    return `Use DevSpace as a local coding workspace. Call ${toolNames.openWorkspace} once per project folder or worktree and reuse its workspaceId. Use ${toolNames.read} for direct file reads, apply_patch for all file modifications, exec_command for inspection, tests, builds, and other commands, write_stdin to poll or interact with running processes, and ${toolNames.readOutput} to retrieve stored command output in bounded chunks. Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope.${outputModeInstruction}${showChangesInstruction}`;
  }

  const inspection = config.toolMode !== "full"
    ? `In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use ${toolNames.shell} with command-line tools such as grep, rg, find, ls, and tree for search and directory inspection. `
    : `Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. `;

  const skills = config.skillsEnabled
    ? `When ${toolNames.openWorkspace} returns available skills and a task matches a skill, use ${toolNames.read} to read that skill's path before proceeding. Skill paths may be outside the workspace, but ${toolNames.read} only permits advertised SKILL.md files and files under already-loaded skill directories. `
    : "";

  const agentsMd = `Follow instructions returned by ${toolNames.openWorkspace}. Before working under a path listed in availableAgentsFiles, use ${toolNames.read} to inspect that instruction file and follow it. `;

  return `Use DevSpace as a local coding workspace. Call ${toolNames.openWorkspace} once per project folder or worktree to obtain a workspaceId. Reuse that same workspaceId for all later file, search, edit, write, show-changes, and shell tools in that folder; do not call ${toolNames.openWorkspace} again unless switching folders/worktrees, changing checkout/worktree mode, the workspaceId is rejected as unknown, or the user explicitly asks to reopen. ${agentsMd}${skills}${inspection}Prefer ${toolNames.edit} for targeted modifications, ${toolNames.write} only for new files or complete rewrites, and ${toolNames.shell} for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Use ${toolNames.readOutput} to retrieve stored shell output in bounded chunks. Do not create or modify files with ${toolNames.shell}; avoid shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or any command whose purpose is to write project files.${outputModeInstruction}${showChangesInstruction}`;
}

function formatVisibleAgent(agent: {
  name: string;
  provider: string;
  model?: string;
  thinking?: string;
  providerAvailable?: boolean;
  providerUnavailableReason?: string;
}): string {
  const model = agent.model ? `, model ${agent.model}` : "";
  const thinking = agent.thinking ? `, thinking ${agent.thinking}` : "";
  const availability = agent.providerAvailable === false
    ? `, unavailable: ${agent.providerUnavailableReason ?? "provider unavailable"}`
    : "";
  return `${agent.name} (${agent.provider}${model}${thinking}${availability})`;
}

function formatUnavailableAgentProvider(provider: LocalAgentProviderAvailability): string {
  return `${provider.name} (${provider.reason ?? "unavailable"})`;
}

function resultOutputSchema(extra: z.ZodRawShape = {}): z.ZodRawShape {
  return {
    result: z
      .string()
      .describe(
        "Model-readable result text for follow-up reasoning and plain MCP hosts.",
      ),
    ...extra,
  };
}

function outputModeOutputSchema(): z.ZodRawShape {
  return resultOutputSchema({
    mode: outputModeValueSchema,
    source: z.enum(["configured", "persistent"]),
    updatedAt: z.string().optional(),
    inlineOutputCharacters: z.number().int().positive(),
    hardInlineOutputCharacters: z.number().int().positive(),
  });
}

function boundedTextOutputSchema(extra: z.ZodRawShape = {}): z.ZodRawShape {
  return resultOutputSchema({
    outputReceipt: z.string(),
    outputCharacters: z.number().int().nonnegative(),
    outputLines: z.number().int().nonnegative(),
    inlineOutputCharacters: z.number().int().nonnegative(),
    inlineOutputTruncated: z.boolean(),
    omittedOutputCharacters: z.number().int().nonnegative(),
    outputModeRequested: outputModeValueSchema,
    outputModeApplied: z.enum(["full", "preview", "metadata"]),
    fullInlineRefused: z.boolean(),
    outputId: z.string().optional(),
    outputStoredCompletely: z.boolean().optional(),
    outputSha256: z.string().optional(),
    outputBytes: z.number().int().nonnegative().optional(),
    outputExpiresAt: z.string().optional(),
    ...extra,
  });
}

function readToolOutputSchema(): z.ZodRawShape {
  return boundedTextOutputSchema({
    mode: outputModeValueSchema.optional(),
    source: z.enum(["configured", "persistent"]).optional(),
    updatedAt: z.string().optional(),
    offset: z.number().int().nonnegative().optional(),
    returnedCharacters: z.number().int().nonnegative().optional(),
    nextOffset: z.number().int().positive().optional(),
    complete: z.boolean().optional(),
    outputStatus: z.enum(["running", "complete", "aborted"]).optional(),
  });
}

const workspaceSkillOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
});

const workspaceAgentsFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
});

const workspaceLocalAgentOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  providerAvailable: z.boolean().optional(),
  providerUnavailableReason: z.string().optional(),
});

const workspaceLocalAgentProviderOutputSchema = z.object({
  name: z.string(),
  available: z.boolean(),
  reason: z.string().optional(),
});

const workspaceAvailableAgentsFileOutputSchema = z.object({
  path: z.string(),
});

const reviewFileOutputSchema = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  type: z.enum(["change", "rename-pure", "rename-changed", "new", "deleted"]),
  additions: z.number(),
  removals: z.number(),
});

const reviewSummaryOutputSchema = z.object({
  files: z.number(),
  additions: z.number(),
  removals: z.number(),
});

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function requestLogFields(req: Request, config: ServerConfig): Record<string, unknown> {
  return {
    ip: requestIp(req, config.logging.trustProxy),
    host: req.header("host"),
    userAgent: req.header("user-agent"),
    origin: req.header("origin"),
    referer: req.header("referer"),
    contentLength: req.header("content-length"),
  };
}

function logToolCall(config: ServerConfig, fields: ToolLogFields): void {
  if (!config.logging.toolCalls) return;

  const { command, ...safeFields } = fields;
  logEvent(config.logging, fields.success ? "info" : "warn", "tool_call", {
    ...safeFields,
    commandPreview: config.logging.shellCommands && command ? commandPreview(command) : undefined,
  });
}

function contentText(content: ToolContent[]): string {
  return content
    .filter(
      (item): item is { type: "text"; text: string } => item.type === "text",
    )
    .map((item) => item.text)
    .join("\n");
}

function toolErrorPreview(content: ToolContent[]): string | undefined {
  const text = contentText(content).replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function logFailedToolResponse(
  config: ServerConfig,
  fields: Omit<ToolLogFields, "success" | "durationMs" | "error">,
  content: ToolContent[],
  startedAt: number,
): void {
  logToolCall(config, {
    ...fields,
    success: false,
    durationMs: Math.round(performance.now() - startedAt),
    error: toolErrorPreview(content),
  });
}

function textBlock(text: string): ToolContent {
  return { type: "text", text };
}

interface OutputControls {
  outputMode?: OutputMode;
  maxInlineCharacters?: number;
}

const outputControlSchema = {
  outputMode: outputModeValueSchema
    .optional()
    .describe(
      "Inline output behavior. auto returns complete output below the configured threshold and a preview above it; full requests complete inline output up to the hard ceiling; preview always uses a bounded preview; metadata omits inline output and returns an output reference when available.",
    ),
  maxInlineCharacters: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Optional per-call inline character ceiling. Cannot exceed the server hard ceiling.",
    ),
} satisfies z.ZodRawShape;

function effectiveInlineLimit(
  config: ServerConfig,
  requested: number | undefined,
): number {
  const limit = requested ?? config.inlineOutputCharacters;
  if (limit > config.hardInlineOutputCharacters) {
    throw new Error(
      `maxInlineCharacters ${limit} exceeds the server hard ceiling ${config.hardInlineOutputCharacters}.`,
    );
  }
  return limit;
}

function validateOutputControls(
  config: ServerConfig,
  controls: OutputControls,
): void {
  effectiveInlineLimit(config, controls.maxInlineCharacters);
}

function presentToolText(
  value: string,
  config: ServerConfig,
  controls: OutputControls = {},
  options: {
    status?: string;
    outputRecord?: StoredOutputRecord;
    fullAvailable?: boolean;
  } = {},
): OutputPresentation {
  const mode = controls.outputMode ?? config.outputMode;
  const inlineLimit = effectiveInlineLimit(
    config,
    controls.maxInlineCharacters,
  );
  const fullInlineLimit =
    mode === "full" && controls.maxInlineCharacters !== undefined
      ? inlineLimit
      : config.hardInlineOutputCharacters;
  return presentOutput(value, {
    mode,
    inlineLimit,
    hardInlineLimit: fullInlineLimit,
    status: options.status,
    outputId: options.outputRecord?.outputId,
    storedComplete: options.outputRecord?.storedComplete,
    fullAvailable: options.fullAvailable,
  });
}

function presentToolContent(
  content: ToolContent[],
  config: ServerConfig,
  controls: OutputControls = {},
  options: {
    status?: string;
    outputRecord?: StoredOutputRecord;
    fullAvailable?: boolean;
  } = {},
): { content: ToolContent[]; presentation: OutputPresentation } {
  const presentation = presentToolText(
    contentText(content),
    config,
    controls,
    options,
  );
  const nonTextContent = content.filter((item) => item.type !== "text");
  return {
    content: [textBlock(presentation.text), ...nonTextContent],
    presentation,
  };
}

function widgetPreviewContent(
  content: ToolContent[],
  config: ServerConfig,
  presentation: OutputPresentation,
  status?: string,
): ToolContent[] {
  if (presentation.appliedMode === "metadata") {
    return [textBlock(presentation.outputReceipt)];
  }
  return presentToolContent(
    content,
    config,
    {
      outputMode: "preview",
      maxInlineCharacters: config.inlineOutputCharacters,
    },
    { status },
  ).content;
}

function outputSummary(presentation: OutputPresentation): Record<string, unknown> {
  return {
    lines: presentation.preview.originalLines,
    characters: presentation.preview.originalCharacters,
    inlineCharacters: presentation.preview.inlineCharacters,
    inlineTruncated: presentation.preview.truncated,
    omittedCharacters: presentation.preview.omittedCharacters,
    outputModeRequested: presentation.requestedMode,
    outputModeApplied: presentation.appliedMode,
    fullInlineRefused: presentation.fullInlineRefused,
  };
}

function structuredOutput(
  presentation: OutputPresentation,
  record?: StoredOutputRecord,
) {
  return {
    result: presentation.text,
    outputReceipt: presentation.outputReceipt,
    ...outputMetadata(presentation.preview),
    outputModeRequested: presentation.requestedMode,
    outputModeApplied: presentation.appliedMode,
    fullInlineRefused: presentation.fullInlineRefused,
    outputId: record?.outputId,
    outputStoredCompletely: record?.storedComplete,
    outputSha256: record?.sha256,
    outputBytes: record?.bytes,
    outputExpiresAt: record?.expiresAt,
  };
}

function textSummary(content: ToolContent[]): {
  lines: number;
  characters: number;
} {
  const text = contentText(content);
  return {
    lines: text.length === 0 ? 0 : text.split("\n").length,
    characters: text.length,
  };
}

function contentLineCount(content: string): number {
  if (content.length === 0) return 0;
  return content.endsWith("\n")
    ? content.slice(0, -1).split("\n").length
    : content.split("\n").length;
}

function countDiffStats(diff: string | undefined): DiffStats {
  if (!diff) return { additions: 0, removals: 0 };

  let additions = 0;
  let removals = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    if (line.startsWith("-") && !line.startsWith("---")) removals++;
  }

  return { additions, removals };
}

function newFilePatch(path: string, content: string): string {
  const lines =
    content.length === 0
      ? []
      : content.endsWith("\n")
        ? content.slice(0, -1).split("\n")
        : content.split("\n");
  const hunkLength = lines.length;
  const hunkRange = hunkLength === 0 ? "+0,0" : `+1,${hunkLength}`;
  const body = lines.map((line) => `+${line}`).join("\n");

  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "index 0000000..0000000",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 ${hunkRange} @@`,
    body,
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

function assetBaseUrl(config: ServerConfig): string {
  return `${config.publicBaseUrl.replace(/\/+$/, "")}/mcp-app-assets`;
}

function uiManifestUrl(): URL {
  return new URL("../dist/ui/.vite/manifest.json", import.meta.url);
}

function readWorkspaceAppManifest(): WorkspaceAppManifest {
  return JSON.parse(readFileSync(uiManifestUrl(), "utf8")) as WorkspaceAppManifest;
}

function getWorkspaceAppManifestEntry(): WorkspaceAppManifestEntry {
  const manifest = readWorkspaceAppManifest();
  const entry = manifest[WORKSPACE_APP_MANIFEST_ENTRY];

  if (!entry?.file) {
    throw new Error(`Missing ${WORKSPACE_APP_MANIFEST_ENTRY} in UI manifest.`);
  }

  return entry;
}

function assetUrl(baseUrl: string, assetPath: string): string {
  return `${baseUrl}/${assetPath.replace(/^\/+/, "")}`;
}

function workspaceAppHtml(config: ServerConfig): string {
  const baseUrl = assetBaseUrl(config);
  const entry = getWorkspaceAppManifestEntry();
  const stylesheets = (entry.css ?? [])
    .map(
      (stylesheet) =>
        `    <link rel="stylesheet" crossorigin href="${assetUrl(baseUrl, stylesheet)}" />`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DevSpace Workspace</title>
    <script type="module" crossorigin src="${assetUrl(baseUrl, entry.file)}"></script>
${stylesheets}
  </head>
  <body>
    <main id="app" class="shell">
      <section class="empty">Waiting for a tool result.</section>
    </main>
  </body>
</html>`;
}

function appCsp(config: ServerConfig): {
  resourceDomains: string[];
  connectDomains: string[];
} {
  const publicBaseUrl = config.publicBaseUrl.replace(/\/+$/, "");
  return {
    resourceDomains: [publicBaseUrl],
    connectDomains: [publicBaseUrl],
  };
}

function uiBuildDirectory(): string {
  return fileURLToPath(new URL("../dist/ui", import.meta.url));
}

function setAssetHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

async function assertWorkspaceAppAssets(): Promise<void> {
  const entry = getWorkspaceAppManifestEntry();
  const candidates = [entry.file, ...(entry.css ?? [])].map(
    (assetPath) => new URL(`../dist/ui/${assetPath}`, import.meta.url),
  );

  for (const candidate of candidates) {
    await access(candidate);
  }
}

function shellStatus(response: Awaited<ReturnType<typeof runShellTool>>): string {
  if (response.details?.timedOut) return "Command timed out.";
  if (response.details?.cancelled) return "Command aborted.";
  if (response.details?.exitCode !== undefined) {
    return `Command exited with code ${response.details.exitCode}.`;
  }
  return response.isError ? "Command failed." : "Command completed successfully.";
}

function stripPiShellDecorations(value: string): string {
  return value
    .replace(/\n\n\[Showing[^\]]*Full output:[^\]]+\]\s*$/s, "")
    .replace(/\n\nCommand exited with code\s+-?\d+\s*$/s, "")
    .replace(/\n\nCommand timed out[^\n]*\s*$/s, "")
    .replace(/\n\nCommand aborted\s*$/s, "")
    .replace(/^\(no output\)$/, "");
}

function shouldStoreShellOutput(
  value: string,
  config: ServerConfig,
  controls: OutputControls,
  hasFullOutputPath: boolean,
): boolean {
  const mode = controls.outputMode ?? config.outputMode;
  return (
    hasFullOutputPath ||
    mode === "preview" ||
    mode === "metadata" ||
    Array.from(value).length > effectiveInlineLimit(config, controls.maxInlineCharacters)
  );
}

async function captureShellOutput(
  outputStore: OutputStore,
  workspaceId: string,
  response: Awaited<ReturnType<typeof runShellTool>>,
  config: ServerConfig,
  controls: OutputControls,
): Promise<{ value: string; record?: StoredOutputRecord }> {
  const previewText = stripPiShellDecorations(contentText(response.content));
  const fullOutputPath = response.details?.fullOutputPath;
  if (!shouldStoreShellOutput(previewText, config, controls, Boolean(fullOutputPath))) {
    return { value: previewText };
  }

  let record: StoredOutputRecord;
  if (fullOutputPath) {
    try {
      record = await outputStore.storeFile(workspaceId, "bash", fullOutputPath);
    } finally {
      rmSync(fullOutputPath, { force: true });
    }
  } else {
    record = outputStore.storeText(workspaceId, "bash", previewText);
  }
  return {
    value: outputStore.readAll(record.outputId, workspaceId) ?? previewText,
    record,
  };
}

function processStatus(snapshot: ProcessSnapshot): string {
  return snapshot.running
    ? `Process running with session ID ${snapshot.sessionId}.`
    : snapshot.signal
      ? `Process exited after signal ${snapshot.signal}.`
      : `Process exited with code ${snapshot.exitCode ?? "unknown"}.`;
}

function processOutputSchema(): z.ZodRawShape {
  return boundedTextOutputSchema({
    outputId: z.string(),
    sessionId: z.number().optional(),
    running: z.boolean(),
    exitCode: z.number().int().optional(),
    signal: z.string().optional(),
    wallTimeMs: z.number().nonnegative(),
    outputTruncated: z.boolean(),
  });
}

function processToolResponse(
  config: ServerConfig,
  outputStore: OutputStore,
  tool: "exec_command" | "write_stdin",
  workspaceId: string,
  snapshot: ProcessSnapshot,
  summary: Record<string, unknown>,
  controls: OutputControls,
) {
  const record = outputStore.get(snapshot.outputId, workspaceId);
  const completeOutput = snapshot.running
    ? undefined
    : outputStore.readAll(snapshot.outputId, workspaceId);
  const value = completeOutput ?? snapshot.output;
  const presentation = presentToolText(value, config, controls, {
    status: processStatus(snapshot),
    outputRecord: record,
    fullAvailable: completeOutput !== undefined,
  });
  const content = [textBlock(presentation.text)];
  const cardContent = widgetPreviewContent(
    [textBlock(value)],
    config,
    presentation,
    processStatus(snapshot),
  );
  return {
    content,
    _meta: toolResultMeta(config, "shell", tool, {
      workspaceId,
      summary: { ...summary, ...outputSummary(presentation) },
      payload: { content: cardContent },
    }),
    structuredContent: {
      ...structuredOutput(presentation, record),
      outputId: snapshot.outputId,
      sessionId: snapshot.sessionId,
      running: snapshot.running,
      exitCode: snapshot.exitCode,
      signal: snapshot.signal,
      wallTimeMs: snapshot.wallTimeMs,
      outputTruncated: snapshot.outputTruncated,
    },
  };
}

function registerCodexProcessTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
  outputStore: OutputStore,
): void {
  registerAppTool(
    server,
    "exec_command",
    {
      title: "Execute command",
      description:
        "Run a command inside an open workspace. Returns its result when it exits during the yield window, otherwise returns a sessionId for write_stdin. Use this for file inspection, tests, builds, package scripts, and long-running processes. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        cmd: z.string().min(1).describe("Shell command to execute."),
        tty: z
          .boolean()
          .optional()
          .describe("Allocate a pseudo-terminal for interactive commands. Defaults to false."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Initial PTY width. Defaults to 80."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Initial PTY height. Defaults to 24."),
        workingDirectory: z
          .string()
          .optional()
          .describe("Working directory relative to the workspace root. Defaults to the workspace root."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait before returning a running session. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate executor output token budget. Defaults to 10000."),
        ...outputControlSchema,
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({
      workspaceId,
      cmd,
      tty,
      columns,
      rows,
      workingDirectory,
      yieldTimeMs,
      maxOutputTokens,
      outputMode,
      maxInlineCharacters,
    }) => {
      const startedAt = performance.now();
      const controls = { outputMode, maxInlineCharacters };
      validateOutputControls(config, controls);
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(workspace, workingDirectory);
      const snapshot = await processSessions.start({
        workspaceId,
        command: cmd,
        cwd,
        workspaceRoot: workspace.root,
        tty,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "exec_command",
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: cmd,
        commandLength: cmd.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse(
        config,
        outputStore,
        "exec_command",
        workspaceId,
        snapshot,
        {
          command: cmd,
          workingDirectory: workingDirectory ?? ".",
          running: snapshot.running,
          exitCode: snapshot.exitCode,
          wallTimeMs: snapshot.wallTimeMs,
        },
        controls,
      );
    },
  );

  registerAppTool(
    server,
    "write_stdin",
    {
      title: "Write to process",
      description:
        "Poll or write characters to a process returned by exec_command. Omit chars or pass an empty string to poll. Pass \\u0003 to send Ctrl-C.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier used to start the process."),
        sessionId: z.number().describe("Process session identifier returned by exec_command."),
        chars: z.string().optional().describe("Characters to write. Omit or pass an empty string to poll."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this width."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this height."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait for process output or completion. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate executor output token budget. Defaults to 10000."),
        ...outputControlSchema,
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({
      workspaceId,
      sessionId,
      chars,
      columns,
      rows,
      yieldTimeMs,
      maxOutputTokens,
      outputMode,
      maxInlineCharacters,
    }) => {
      const startedAt = performance.now();
      const controls = { outputMode, maxInlineCharacters };
      validateOutputControls(config, controls);
      workspaces.getWorkspace(workspaceId);
      const snapshot = await processSessions.write({
        workspaceId,
        sessionId,
        chars,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "write_stdin",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse(
        config,
        outputStore,
        "write_stdin",
        workspaceId,
        snapshot,
        {
          sessionId,
          charactersWritten: chars?.length ?? 0,
          running: snapshot.running,
          exitCode: snapshot.exitCode,
          wallTimeMs: snapshot.wallTimeMs,
        },
        controls,
      );
    },
  );
}

function createMcpServer(
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  outputStore: OutputStore,
  outputModeStore: OutputModeStore,
  localAgentProviders: LocalAgentProviderAvailability[],
): McpServer {
  const server = new McpServer(
    {
      name: "devspace",
      title: "DevSpace",
      version: "1.1.0-fork.3",
      description:
        "Secure local coding workspace for MCP clients. Provides workspace-scoped file, search, edit, write, and shell tools.",
    },
    {
      instructions: serverInstructions(config),
    },
  );

  registerAppResource(
    server,
    "DevSpace Diff Card",
    WORKSPACE_APP_URI,
    {
      description: "Interactive card for viewing DevSpace file diffs.",
      _meta: {
        ui: {
          csp: appCsp(config),
        },
      },
    },
    async () => {
      await assertWorkspaceAppAssets();
      return {
        contents: [
          {
            uri: WORKSPACE_APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: workspaceAppHtml(config),
            _meta: {
              ui: {
                csp: appCsp(config),
              },
            },
          },
        ],
      };
    },
  );

  registerAppTool(
    server,
    toolNames.getOutputMode,
    {
      title: "Get output mode",
      description:
        "Report the persistent DevSpace output mode inherited by later read and command tools. Use this when the user asks which output mode is active.",
      inputSchema: {},
      outputSchema: outputModeOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "settings"),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const snapshot = outputModeStore.get();
      config.outputMode = snapshot.mode;
      const result = [
        `DevSpace output mode: ${snapshot.mode}`,
        `Persistence: ${snapshot.source}`,
        `Inline preview threshold: ${config.inlineOutputCharacters} characters`,
        `Hard full-output ceiling: ${config.hardInlineOutputCharacters} characters`,
      ].join("\n");
      return {
        content: [textBlock(result)],
        _meta: toolResultMeta(config, "settings", toolNames.getOutputMode, {
          summary: {
            mode: snapshot.mode,
            source: snapshot.source,
          },
          payload: { content: [textBlock(result)] },
        }),
        structuredContent: {
          result,
          mode: snapshot.mode,
          source: snapshot.source,
          updatedAt: snapshot.updatedAt,
          inlineOutputCharacters: config.inlineOutputCharacters,
          hardInlineOutputCharacters: config.hardInlineOutputCharacters,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.setOutputMode,
    {
      title: "Set output mode",
      description:
        "Set DevSpace's persistent default output mode for later read and command tools. Use auto for normal adaptive behavior, full for complete inline output up to the hard ceiling, preview for bounded head/tail output with full preservation, or metadata for status and output references without command text.",
      inputSchema: {
        mode: z
          .enum(["auto", "full", "preview", "metadata"])
          .describe("Persistent output mode to use for later DevSpace tool calls."),
      },
      outputSchema: outputModeOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "settings"),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ mode }) => {
      const previousMode = config.outputMode;
      const snapshot = outputModeStore.set(mode);
      config.outputMode = snapshot.mode;
      const result =
        previousMode === snapshot.mode
          ? `DevSpace output mode remains ${snapshot.mode}. Later read and command tools inherit this setting.`
          : `DevSpace output mode changed from ${previousMode} to ${snapshot.mode}. Later read and command tools inherit this setting.`;
      return {
        content: [textBlock(result)],
        _meta: toolResultMeta(config, "settings", toolNames.setOutputMode, {
          summary: {
            mode: snapshot.mode,
            previousMode,
            source: snapshot.source,
          },
          payload: { content: [textBlock(result)] },
        }),
        structuredContent: {
          result,
          mode: snapshot.mode,
          source: snapshot.source,
          updatedAt: snapshot.updatedAt,
          inlineOutputCharacters: config.inlineOutputCharacters,
          hardInlineOutputCharacters: config.hardInlineOutputCharacters,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.setOutputModeUi,
    {
      title: "Set output mode from card",
      description:
        "App-only control used by the embedded DevSpace settings card. Changes the persistent output mode without mounting another UI resource.",
      inputSchema: {
        mode: outputModeValueSchema.describe(
          "Persistent output mode selected in the DevSpace card.",
        ),
      },
      outputSchema: outputModeOutputSchema(),
      ...appOnlyToolMeta(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ mode }) => {
      const previousMode = config.outputMode;
      const snapshot = outputModeStore.set(mode);
      config.outputMode = snapshot.mode;
      const result =
        previousMode === snapshot.mode
          ? `DevSpace output mode remains ${snapshot.mode}.`
          : `DevSpace output mode changed from ${previousMode} to ${snapshot.mode}.`;
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          mode: snapshot.mode,
          source: snapshot.source,
          updatedAt: snapshot.updatedAt,
          inlineOutputCharacters: config.inlineOutputCharacters,
          hardInlineOutputCharacters: config.hardInlineOutputCharacters,
        },
      };
    },
  );

  registerAppTool(
    server,
    "open_workspace",
    {
      title: "Open workspace",
      description:
        "Open a local project directory as a coding workspace. Call this once per project folder or worktree before reading, editing, searching, writing, showing changes, or running commands. Reuse the returned workspaceId for later calls in the same folder; do not call open_workspace again unless switching folders/worktrees, changing checkout/worktree mode, the workspaceId is rejected as unknown, or the user explicitly asks to reopen. By default this opens the actual checkout; set mode=\"worktree\" when the user asks for an isolated or parallel coding session. Returns a workspaceId, loaded root project instructions, and nested instruction file paths the model should read before working in those directories.",
      inputSchema: {
        path: z
          .string()
          .describe(
            "Absolute path, or a leading-tilde home path such as ~/project, to a local project directory inside an allowed root.",
          ),
        mode: z
          .enum(["checkout", "worktree"])
          .optional()
          .describe(
            "Defaults to checkout. Use checkout to work in the actual directory. Use worktree to create an isolated managed Git worktree for parallel work.",
          ),
        baseRef: z
          .string()
          .optional()
          .describe("Git ref to base a worktree on. Only used with mode=\"worktree\". Defaults to HEAD."),
      },
      outputSchema: {
        workspaceId: z.string(),
        root: z.string(),
        mode: z.enum(["checkout", "worktree"]),
        sourceRoot: z.string().optional(),
        worktree: z
          .object({
            path: z.string(),
            baseRef: z.string(),
            baseSha: z.string(),
            dirtySource: z.boolean(),
            detached: z.boolean(),
            managed: z.boolean(),
          })
          .optional(),
        agentsFiles: z.array(workspaceAgentsFileOutputSchema),
        availableAgentsFiles: z.array(workspaceAvailableAgentsFileOutputSchema),
        skills: z.array(workspaceSkillOutputSchema),
        agentProviders: z.array(workspaceLocalAgentProviderOutputSchema),
        agents: z.array(workspaceLocalAgentOutputSchema),
        skillDiagnostics: z.array(z.unknown()),
        instruction: z.string(),
        outputMode: z.enum(["auto", "full", "preview", "metadata"]),
      },
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: true },
    },
    async ({ path, mode, baseRef }) => {
      const startedAt = performance.now();
      const { workspace, agentsFiles, availableAgentsFiles } = await workspaces.openWorkspace({ path, mode, baseRef });
      if (config.widgets === "changes") {
        void reviewCheckpoints.initializeWorkspace({
          workspaceId: workspace.id,
          root: workspace.root,
        });
      }
      const visibleSkills = workspace.skills
        .filter((skill) => !skill.disableModelInvocation)
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: formatPathForPrompt(skill.filePath),
        }));
      const visibleAgentProviders = config.subagents ? localAgentProviders : [];
      const visibleAgents = workspace.agentProfiles.map((profile) => {
        const summary = summarizeLocalAgentProfile(profile);
        const availability = visibleAgentProviders.find((provider) => provider.name === summary.provider);
        return {
          ...summary,
          providerAvailable: availability?.available,
          providerUnavailableReason: availability?.reason,
        };
      });
      const loadedAgentsFiles = agentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
        content: file.content,
      }));
      const availableAgentsFileOutputs = availableAgentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
      }));
      const fiveToolOutputCompatibility =
        `For hosts that expose only open_workspace, read, write, edit, and bash: set the persistent output mode by calling write with this workspaceId, path ${OUTPUT_MODE_CONTROL_PATH}, and content auto, full, preview, or metadata. Read the current mode by calling read with the same virtual path. For one command only, prefix bash.command with DEVSPACE_OUTPUT_MODE=<mode> and optionally DEVSPACE_MAX_INLINE_CHARACTERS=<positive integer>; DevSpace removes those assignments before execution. Continue saved command output by calling read with path ${STORED_OUTPUT_PATH_PREFIX}<outputId>; offset is a 1-based character offset and limit is a character count.`;
      const instruction = config.skillsEnabled
        ? `Use this workspaceId in all subsequent tool calls for this project. Do not call open_workspace again for this same folder unless this workspaceId stops working, the user asks to reopen, or you switch to a different folder/worktree. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file. When a task matches an available skill in skills, read its path before proceeding. ${fiveToolOutputCompatibility}`
        : `Use this workspaceId in all subsequent tool calls for this project. Do not call open_workspace again for this same folder unless this workspaceId stops working, the user asks to reopen, or you switch to a different folder/worktree. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file. ${fiveToolOutputCompatibility}`;
      const resultContent: ToolContent[] = [
        {
          type: "text" as const,
          text: [
            `Opened workspace ${workspace.id}`,
            `Root: ${workspace.root}`,
            `Mode: ${workspace.mode}`,
            `Current output mode: ${config.outputMode}`,
            "Output controls: say 'set DevSpace to full', 'set DevSpace to auto', 'use preview mode', or 'run quietly in metadata mode'. This host can execute those requests through the existing read/write tools using DevSpace virtual control paths. Say 'continue the saved output' to retrieve more preserved output.",
            loadedAgentsFiles.length > 0
              ? `Loaded project instructions: ${loadedAgentsFiles.map((file) => file.path).join(", ")}`
              : undefined,
            availableAgentsFileOutputs.length > 0
              ? `Available nested instructions: ${availableAgentsFileOutputs.map((file) => file.path).join(", ")}`
              : undefined,
            visibleSkills.length > 0
              ? `Available skills: ${visibleSkills.map((skill) => skill.name).join(", ")}`
              : undefined,
            visibleAgentProviders.some((provider) => provider.available)
              ? `Available subagent providers: ${visibleAgentProviders.filter((provider) => provider.available).map((provider) => provider.name).join(", ")}`
              : undefined,
            visibleAgentProviders.some((provider) => !provider.available)
              ? `Unavailable subagent providers: ${visibleAgentProviders.filter((provider) => !provider.available).map(formatUnavailableAgentProvider).join(", ")}`
              : undefined,
            visibleAgents.length > 0
              ? `Available subagent profiles: ${visibleAgents.map(formatVisibleAgent).join(", ")}`
              : undefined,
            instruction,
          ].filter(Boolean).join("\n"),
        },
      ];
      logToolCall(config, {
        tool: "open_workspace",
        workspaceId: workspace.id,
        path: workspace.root,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: resultContent,
        _meta: {
          tool: "open_workspace",
          card: {
            workspaceId: workspace.id,
            root: workspace.root,
            path: workspace.root,
            summary: {
              mode: workspace.mode,
              outputMode: config.outputMode,
              agentsFiles: loadedAgentsFiles.length,
              availableAgentsFiles: availableAgentsFileOutputs.length,
              skills: visibleSkills.length,
              agentProviders: visibleAgentProviders.length,
              agents: visibleAgents.length,
              skillDiagnostics: workspace.skillDiagnostics.length,
            },
          },
        },
        structuredContent: {
          workspaceId: workspace.id,
          root: workspace.root,
          mode: workspace.mode,
          sourceRoot: workspace.sourceRoot,
          worktree: workspace.worktree,
          agentsFiles: loadedAgentsFiles,
          availableAgentsFiles: availableAgentsFileOutputs,
          skills: visibleSkills,
          agentProviders: visibleAgentProviders,
          agents: visibleAgents,
          skillDiagnostics: workspace.skillDiagnostics,
          instruction,
          outputMode: config.outputMode,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.readOutput,
    {
      title: "Read stored output",
      description:
        "Read a bounded character range from command output locally preserved by bash, exec_command, or write_stdin. complete means the finalized locally available stream has been exhausted; outputStoredCompletely reports whether that stream contains the entire original output. The outputId is workspace-bound and expires according to server retention settings.",
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier that produced the output."),
        outputId: z.string().describe("Output identifier returned by a command tool."),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Zero-based character offset. Defaults to 0."),
        limit: z
          .number()
          .int()
          .positive()
          .max(config.hardInlineOutputCharacters)
          .optional()
          .describe(
            `Maximum characters to return. Defaults to ${config.inlineOutputCharacters}; maximum ${config.hardInlineOutputCharacters}.`,
          ),
      },
      outputSchema: resultOutputSchema({
        outputId: z.string(),
        offset: z.number().int().nonnegative(),
        returnedCharacters: z.number().int().nonnegative(),
        nextOffset: z.number().int().nonnegative(),
        complete: z.boolean(),
        outputCharacters: z.number().int().nonnegative(),
        outputBytes: z.number().int().nonnegative(),
        outputLines: z.number().int().nonnegative(),
        outputStoredCompletely: z.boolean(),
        outputStatus: z.enum(["running", "complete", "aborted"]),
        outputSha256: z.string().optional(),
        outputExpiresAt: z.string(),
      }),
      ...toolWidgetDescriptorMeta(config, "output", true),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workspaceId, outputId, offset = 0, limit }) => {
      workspaces.getWorkspace(workspaceId);
      const chunk = outputStore.readChunk(
        outputId,
        workspaceId,
        offset,
        limit ?? config.inlineOutputCharacters,
      );
      const result = chunk.text || "(no output in requested range)";
      return {
        content: [textBlock(result)],
        _meta: toolResultMeta(config, "output", toolNames.readOutput, {
          workspaceId,
          summary: {
            outputId,
            offset: chunk.offset,
            returnedCharacters: chunk.returnedCharacters,
            nextOffset: chunk.nextOffset,
            complete: chunk.complete,
          },
          payload: { content: [textBlock(result)] },
        }),
        structuredContent: {
          result,
          outputId,
          offset: chunk.offset,
          returnedCharacters: chunk.returnedCharacters,
          nextOffset: chunk.nextOffset,
          complete: chunk.complete,
          outputCharacters: chunk.record.characters,
          outputBytes: chunk.record.bytes,
          outputLines: chunk.record.lines,
          outputStoredCompletely: chunk.record.storedComplete,
          outputStatus: chunk.record.status,
          outputSha256: chunk.record.sha256,
          outputExpiresAt: chunk.record.expiresAt,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.read,
    {
      title: "Read file",
      description:
        [
          "Read a file inside an open workspace. Use this for file inspection instead of shell commands like cat or sed. Call open_workspace first and pass workspaceId.",
          "Use this tool to inspect relevant AGENTS.md or CLAUDE.md files listed by open_workspace before working in nested directories.",
          config.skillsEnabled
            ? "If available skills were returned and a task matches one, read that skill's path before proceeding. Skill paths may be outside the workspace; only advertised SKILL.md files and files under already-loaded skill directories are readable."
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe(
            config.skillsEnabled
              ? "File path to read, relative to the workspace root. May also be an advertised skill path from open_workspace skills."
              : "File path to read, relative to the workspace root.",
          ),
        offset: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-indexed line number to start reading from."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of lines to read."),
        ...outputControlSchema,
      },
      outputSchema: readToolOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, outputMode, maxInlineCharacters, ...input }) => {
      const startedAt = performance.now();
      const controls = { outputMode, maxInlineCharacters };
      validateOutputControls(config, controls);
      const workspace = workspaces.getWorkspace(workspaceId);

      if (isOutputModeControlPath(input.path)) {
        const snapshot = outputModeStore.get();
        config.outputMode = snapshot.mode;
        const result = [
          `Current DevSpace output mode: ${snapshot.mode}`,
          `Source: ${snapshot.source}`,
          `Inline output characters: ${config.inlineOutputCharacters}`,
          `Hard inline output characters: ${config.hardInlineOutputCharacters}`,
        ].join("\n");
        const presentation = presentToolText(result, config, { outputMode: "full" });
        logToolCall(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return {
          content: [textBlock(presentation.text)],
          _meta: toolResultMeta(config, "settings", toolNames.getOutputMode, {
            workspaceId,
            path: input.path,
            summary: {
              mode: snapshot.mode,
              source: snapshot.source,
              updatedAt: snapshot.updatedAt,
            },
            payload: { content: [textBlock(result)] },
          }),
          structuredContent: {
            ...structuredOutput(presentation),
            mode: snapshot.mode,
            source: snapshot.source,
            updatedAt: snapshot.updatedAt,
          },
        };
      }

      const virtualOutputId = storedOutputIdFromVirtualPath(input.path);
      if (virtualOutputId) {
        const characterOffset = (input.offset ?? 1) - 1;
        const characterLimit = input.limit ?? config.inlineOutputCharacters;
        if (characterLimit > config.hardInlineOutputCharacters) {
          throw new Error(
            `Virtual output read limit ${characterLimit} exceeds the hard ceiling ${config.hardInlineOutputCharacters}.`,
          );
        }
        const chunk = outputStore.readChunk(
          virtualOutputId,
          workspaceId,
          characterOffset,
          characterLimit,
        );
        const result = chunk.text || "(no output in requested range)";
        const presentation = presentToolText(result, config, {
          outputMode: "full",
          maxInlineCharacters: Math.max(1, characterLimit),
        });
        logToolCall(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return {
          content: [textBlock(presentation.text)],
          _meta: toolResultMeta(config, "output", toolNames.readOutput, {
            workspaceId,
            path: input.path,
            summary: {
              outputId: virtualOutputId,
              offset: chunk.offset + 1,
              nextOffset: chunk.nextOffset + 1,
              complete: chunk.complete,
              returnedCharacters: chunk.returnedCharacters,
            },
            payload: { content: [textBlock(result)] },
          }),
          structuredContent: {
            ...structuredOutput(presentation, chunk.record),
            outputId: virtualOutputId,
            offset: chunk.offset + 1,
            returnedCharacters: chunk.returnedCharacters,
            nextOffset: chunk.nextOffset + 1,
            complete: chunk.complete,
            outputStatus: chunk.record.status,
          },
        };
      }

      const readPath = workspaces.resolveReadPath(workspace, input.path);
      const response = await readFileTool(
        { ...input, path: readPath.absolutePath },
        {
          cwd: workspace.root,
          root: workspace.root,
          readRoots: readPath.readRoots,
        },
      );

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        const presented = presentToolContent(
          response.content,
          config,
          controls,
        );
        return {
          ...response,
          content: presented.content,
          structuredContent: structuredOutput(presented.presentation),
        };
      }
      workspaces.markReadPathLoaded(workspace, readPath);

      const presented = presentToolContent(
        response.content,
        config,
        controls,
      );
      const summary = {
        ...outputSummary(presented.presentation),
        offset: input.offset ?? 1,
        limited: input.limit !== undefined,
      };
      logToolCall(config, {
        tool: toolNames.read,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        content: presented.content,
        _meta: toolResultMeta(config, "read", toolNames.read, {
          workspaceId,
          path: input.path,
          summary,
          payload: {
            content: widgetPreviewContent(
              response.content,
              config,
              presented.presentation,
            ),
          },
        }),
        structuredContent: structuredOutput(presented.presentation),
      };
    },
  );

  if (config.toolMode !== "codex") {
  registerAppTool(
    server,
    toolNames.write,
    {
      title: "Write file",
      description:
        `Create or completely overwrite a file inside an open workspace. Prefer ${toolNames.edit} for targeted changes to existing files. Call open_workspace first and pass workspaceId.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe("File path to write, relative to the workspace root."),
        content: z.string().describe("Complete new file content."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);

      if (isOutputModeControlPath(input.path)) {
        const parsedMode = outputModeValueSchema.safeParse(
          input.content.trim().toLowerCase(),
        );
        if (!parsedMode.success) {
          const message =
            "Output mode must be exactly one of: auto, full, preview, metadata.";
          logToolCall(config, {
            tool: toolNames.write,
            workspaceId,
            path: input.path,
            success: false,
            durationMs: Math.round(performance.now() - startedAt),
            error: message,
          });
          return {
            isError: true,
            content: [textBlock(message)],
          };
        }
        const previousMode = config.outputMode;
        const snapshot = outputModeStore.set(parsedMode.data);
        config.outputMode = snapshot.mode;
        const result =
          previousMode === snapshot.mode
            ? `DevSpace output mode remains ${snapshot.mode}.`
            : `DevSpace output mode changed from ${previousMode} to ${snapshot.mode}.`;
        logToolCall(config, {
          tool: toolNames.write,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return {
          content: [textBlock(result)],
          _meta: toolResultMeta(config, "settings", toolNames.setOutputMode, {
            workspaceId,
            path: input.path,
            summary: {
              mode: snapshot.mode,
              previousMode,
              source: snapshot.source,
              updatedAt: snapshot.updatedAt,
            },
            payload: { content: [textBlock(result)] },
          }),
          structuredContent: { result },
        };
      }

      workspaces.resolvePath(workspace, input.path);
      const response = await writeFileTool(input, {
        cwd: workspace.root,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.write,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const patch = newFilePatch(input.path, input.content);
      const stats = countDiffStats(patch);
      const summary = {
        ...stats,
        lines: contentLineCount(input.content),
        characters: input.content.length,
      };
      logToolCall(config, {
        tool: toolNames.write,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.write,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content: response.content,
              patch,
            },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.edit,
    {
      title: "Edit file",
      description:
        `Edit one file inside an open workspace by replacing exact text blocks. Prefer this over ${toolNames.write} for targeted changes. Each oldText must match a unique, non-overlapping region of the original file; merge nearby changes into one edit and keep oldText as small as possible while still unique. Call open_workspace first and pass workspaceId.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe("File path to edit, relative to the workspace root."),
        edits: z
          .array(
            z.object({
              oldText: z
                .string()
                .describe(
                  "Exact text to replace. Must match uniquely in the original file.",
                ),
              newText: z.string().describe("Replacement text."),
            }),
          )
          .min(1),
      },
      outputSchema: resultOutputSchema({
        status: z.literal("applied"),
      }),
      ...toolWidgetDescriptorMeta(config, "edit"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      workspaces.resolvePath(workspace, input.path);
      const response = await editFileTool(input, {
        cwd: workspace.root,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.edit,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const stats = countDiffStats(
        response.details?.patch ?? response.details?.diff,
      );
      const summary = {
        ...stats,
        editCount: input.edits.length,
      };
      const editResultText = `Edited ${input.path} (+${stats.additions} -${stats.removals}).`;
      const editContent = [textBlock(editResultText)];
      logToolCall(config, {
        tool: toolNames.edit,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: editContent,
        _meta: {
          tool: toolNames.edit,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              diff: response.details?.diff,
              patch: response.details?.patch,
            },
          },
        },
        structuredContent: {
          status: "applied",
          result: contentText(editContent),
        },
      };
    },
  );
  }

  if (config.toolMode === "codex") {
    registerAppTool(
      server,
      "apply_patch",
      {
        title: "Apply patch",
        description:
          "Apply one Codex-style patch inside an open workspace. Supports adding, overwriting, updating, deleting, and moving files. Use this for all file modifications. Paths must be relative to the workspace. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          patch: z
            .string()
            .describe("Patch text enclosed by *** Begin Patch and *** End Patch markers."),
        },
        outputSchema: resultOutputSchema({
          additions: z.number(),
          removals: z.number(),
          files: z.array(
            z.object({
              path: z.string(),
              previousPath: z.string().optional(),
              operation: z.enum(["add", "update", "delete", "move"]),
            }),
          ),
        }),
        ...toolWidgetDescriptorMeta(config, "edit"),
        annotations: EDIT_TOOL_ANNOTATIONS,
      },
      async ({ workspaceId, patch }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const applied = await applyPatch(workspace.root, patch);
        const paths = applied.files.map((file) => file.path).join(", ");
        const result = `Applied patch to ${applied.files.length} file(s): ${paths}`;
        const content = [textBlock(result)];
        const displayPath = applied.files.length === 1
          ? applied.files[0]?.path
          : `${applied.files.length} files`;

        logToolCall(config, {
          tool: "apply_patch",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content,
          _meta: {
            tool: "apply_patch",
            card: {
              workspaceId,
              path: displayPath,
              summary: {
                files: applied.files.length,
                additions: applied.additions,
                removals: applied.removals,
              },
              files: applied.files,
              payload: { patch: applied.patch },
            },
          },
          structuredContent: {
            result,
            additions: applied.additions,
            removals: applied.removals,
            files: applied.files,
          },
        };
      },
    );
  }

  if (config.widgets === "changes") {
    registerAppTool(
      server,
      "show_changes",
      {
        title: "Show changes",
        description:
          "Show aggregate file changes for an open workspace. If the current turn successfully modified files, call this exactly once after the final related file change and before your final response so the user can inspect the combined diff for the turn. Do not call it after every individual file change, and do not skip it because prior file-change tools already displayed per-tool diffs.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "show_changes"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const review = await reviewCheckpoints.reviewChanges({
          workspaceId,
          root: workspace.root,
          since: "last_shown",
          markReviewed: true,
        });

        const content = [textBlock(review.result)];
        logToolCall(config, {
          tool: "show_changes",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content,
          _meta: {
            tool: "show_changes",
            card: {
              workspaceId,
              summary: review.summary,
              files: review.files,
              payload: {
                patch: review.patch,
              },
            },
          },
          structuredContent: {
            result: contentText(content),
          },
        };
      },
    );
  }

  if (config.toolMode === "full") {
    registerAppTool(
      server,
      toolNames.grep,
      {
        title: "Grep",
        description:
          "Search file contents inside an open workspace. Use this before broad reads when looking for symbols, text, or usage sites. Respects project ignore rules. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          pattern: z.string().describe("Search pattern."),
          path: z
            .string()
            .optional()
            .describe(
              "Optional path or glob scope relative to the workspace root.",
            ),
          include: z.string().optional().describe("Optional include glob."),
          ...outputControlSchema,
        },
        outputSchema: boundedTextOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, outputMode, maxInlineCharacters, ...input }) => {
        const startedAt = performance.now();
        validateOutputControls(config, { outputMode, maxInlineCharacters });
        const workspace = workspaces.getWorkspace(workspaceId);
        if (input.path) workspaces.resolvePath(workspace, input.path);
        const response = await grepFilesTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.grep,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          const presented = presentToolContent(
            response.content,
            config,
            { outputMode, maxInlineCharacters },
          );
          return {
            ...response,
            content: presented.content,
            structuredContent: structuredOutput(presented.presentation),
          };
        }

        const presented = presentToolContent(
          response.content,
          config,
          { outputMode, maxInlineCharacters },
        );
        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...outputSummary(presented.presentation),
        };
        logToolCall(config, {
          tool: toolNames.grep,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          content: presented.content,
          _meta: toolResultMeta(config, "search", toolNames.grep, {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content: widgetPreviewContent(
                response.content,
                config,
                presented.presentation,
              ),
            },
          }),
          structuredContent: structuredOutput(presented.presentation),
        };
      },
    );

    registerAppTool(
      server,
      toolNames.glob,
      {
        title: "Glob",
        description:
          "Find files by glob pattern inside an open workspace. Use this to discover filenames or narrow file sets before reading. Respects project ignore rules. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          pattern: z.string().describe("File glob pattern."),
          path: z
            .string()
            .optional()
            .describe("Optional path scope relative to the workspace root."),
          ...outputControlSchema,
        },
        outputSchema: boundedTextOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, outputMode, maxInlineCharacters, ...input }) => {
        const startedAt = performance.now();
        validateOutputControls(config, { outputMode, maxInlineCharacters });
        const workspace = workspaces.getWorkspace(workspaceId);
        if (input.path) workspaces.resolvePath(workspace, input.path);
        const response = await findFilesTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.glob,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          const presented = presentToolContent(
            response.content,
            config,
            { outputMode, maxInlineCharacters },
          );
          return {
            ...response,
            content: presented.content,
            structuredContent: structuredOutput(presented.presentation),
          };
        }

        const presented = presentToolContent(
          response.content,
          config,
          { outputMode, maxInlineCharacters },
        );
        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...outputSummary(presented.presentation),
        };
        logToolCall(config, {
          tool: toolNames.glob,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          content: presented.content,
          _meta: toolResultMeta(config, "search", toolNames.glob, {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content: widgetPreviewContent(
                response.content,
                config,
                presented.presentation,
              ),
            },
          }),
          structuredContent: structuredOutput(presented.presentation),
        };
      },
    );

    registerAppTool(
      server,
      toolNames.ls,
      {
        title: "Ls",
        description:
          "List a directory inside an open workspace. Use this for directory inspection before reading files. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          path: z
            .string()
            .describe(
              "Directory path to list, relative to the workspace root.",
            ),
          ...outputControlSchema,
        },
        outputSchema: boundedTextOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "directory"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, outputMode, maxInlineCharacters, ...input }) => {
        const startedAt = performance.now();
        validateOutputControls(config, { outputMode, maxInlineCharacters });
        const workspace = workspaces.getWorkspace(workspaceId);
        workspaces.resolvePath(workspace, input.path);
        const response = await listDirectoryTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.ls,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          const presented = presentToolContent(
            response.content,
            config,
            { outputMode, maxInlineCharacters },
          );
          return {
            ...response,
            content: presented.content,
            structuredContent: structuredOutput(presented.presentation),
          };
        }

        const presented = presentToolContent(
          response.content,
          config,
          { outputMode, maxInlineCharacters },
        );
        const summary = outputSummary(presented.presentation);
        logToolCall(config, {
          tool: toolNames.ls,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          content: presented.content,
          _meta: toolResultMeta(config, "directory", toolNames.ls, {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content: widgetPreviewContent(
                response.content,
                config,
                presented.presentation,
              ),
            },
          }),
          structuredContent: structuredOutput(presented.presentation),
        };
      },
    );
  }

  if (config.toolMode !== "codex") {
  registerAppTool(
    server,
    toolNames.shell,
    {
      title: "Bash",
      description: config.toolMode !== "full"
        ? `Run a shell command inside an open workspace. Use only for tests, builds, git inspection, package scripts, search, file discovery, and directory inspection. In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use command-line tools such as grep, rg, find, ls, and tree for those read-only inspection actions. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read} for direct file reads. Call open_workspace first and pass workspaceId. This is powerful local execution and should only be exposed behind strong authentication.`
        : `Run a shell command inside an open workspace. Use only for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. Call open_workspace first and pass workspaceId. This is powerful local execution and should only be exposed behind strong authentication.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        command: z
          .string()
          .describe(
            `Shell command to run. Must not create or modify project files; use ${toolNames.edit} or ${toolNames.write} for file changes.`,
          ),
        workingDirectory: z
          .string()
          .optional()
          .describe(
            "Optional working directory relative to the workspace root. Defaults to the workspace root.",
          ),
        timeout: z
          .number()
          .positive()
          .max(300)
          .optional()
          .describe("Timeout in seconds. Defaults to 30, max 300."),
        ...outputControlSchema,
      },
      outputSchema: boundedTextOutputSchema({
        commandStatus: z.string(),
        exitCode: z.number().int().optional(),
        timedOut: z.boolean(),
        cancelled: z.boolean(),
      }),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({
      workspaceId,
      workingDirectory,
      outputMode,
      maxInlineCharacters,
      ...input
    }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const compatibility = extractShellCommandCompatibilityControls(input.command);
      if (compatibility.command.trim().length === 0) {
        throw new Error("A shell command is required after DevSpace output controls.");
      }
      const controls = {
        outputMode: outputMode ?? compatibility.outputMode,
        maxInlineCharacters:
          maxInlineCharacters ?? compatibility.maxInlineCharacters,
      };
      validateOutputControls(config, controls);
      const cwd = workspaces.resolveWorkingDirectory(
        workspace,
        workingDirectory,
      );
      const shellInput = { ...input, command: compatibility.command };
      const response = await runShellTool(shellInput, {
        cwd,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.shell,
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command: shellInput.command,
          commandLength: shellInput.command.length,
        }, response.content, startedAt);
      }

      const captured = await captureShellOutput(
        outputStore,
        workspaceId,
        response,
        config,
        controls,
      );
      const presentation = presentToolText(captured.value, config, controls, {
        status: response.isError ? shellStatus(response) : undefined,
        outputRecord: captured.record,
        fullAvailable: captured.record?.storedComplete ?? true,
      });
      const content = [textBlock(presentation.text)];
      const summary = {
        command: shellInput.command,
        workingDirectory: workingDirectory ?? ".",
        compatibilityOverride:
          compatibility.outputMode !== undefined ||
          compatibility.maxInlineCharacters !== undefined,
        ...outputSummary(presentation),
      };
      if (!response.isError) {
        logToolCall(config, {
          tool: toolNames.shell,
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command: shellInput.command,
          commandLength: shellInput.command.length,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
      }

      return {
        ...response,
        content,
        _meta: toolResultMeta(config, "shell", toolNames.shell, {
          workspaceId,
          path: workingDirectory,
          summary,
          payload: {
            content: widgetPreviewContent(
              [textBlock(captured.value)],
              config,
              presentation,
              response.isError ? shellStatus(response) : undefined,
            ),
          },
        }),
        structuredContent: {
          ...structuredOutput(presentation, captured.record),
          commandStatus: shellStatus(response),
          exitCode: response.details?.exitCode,
          timedOut: response.details?.timedOut ?? false,
          cancelled: response.details?.cancelled ?? false,
        },
      };
    },
  );
  }

  if (config.toolMode === "codex") {
    registerCodexProcessTools(
      server,
      config,
      workspaces,
      processSessions,
      outputStore,
    );
  }

  return server;
}

export function createMcpServerForTesting(config: ServerConfig): {
  server: McpServer;
  close(): void;
} {
  const outputModeStore = new OutputModeStore(config.stateDir, config.outputMode);
  config.outputMode = outputModeStore.get().mode;
  const workspaceStore = createWorkspaceStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const reviewCheckpoints = createReviewCheckpointManager();
  const outputStore = new OutputStore({
    root: join(config.stateDir, "outputs"),
    retentionHours: config.outputRetentionHours,
    maxStoredOutputBytes: config.maxStoredOutputBytes,
  });
  const processSessions = new ProcessSessionManager({ outputStore });
  const server = createMcpServer(
    config,
    workspaces,
    reviewCheckpoints,
    processSessions,
    outputStore,
    outputModeStore,
    [],
  );
  return {
    server,
    close: () => {
      processSessions.shutdown();
      workspaceStore.close?.();
    },
  };
}

export function createServer(config = loadConfig()): RunningServer {
  const outputModeStore = new OutputModeStore(config.stateDir, config.outputMode);
  config.outputMode = outputModeStore.get().mode;
  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));
  const app = createMcpExpressApp({
    host: config.host,
    ...(allowedHosts ? { allowedHosts } : {}),
  });
  const transports = new McpSessionRegistry<Transport>();
  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);
  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "devspace"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });
  const workspaceStore = createWorkspaceStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const reviewCheckpoints = createReviewCheckpointManager();
  const outputStore = new OutputStore({
    root: join(config.stateDir, "outputs"),
    retentionHours: config.outputRetentionHours,
    maxStoredOutputBytes: config.maxStoredOutputBytes,
  });
  const processSessions = new ProcessSessionManager({ outputStore });
  const localAgentProviders = config.subagents
    ? getLocalAgentProviderAvailabilitySnapshot()
    : [];

  const logSessionCloseResults = (
    reason: "idle_timeout" | "server_shutdown",
    results: McpSessionCloseResult[],
  ) => {
    for (const result of results) {
      if (result.error) {
        logEvent(config.logging, "warn", "mcp_session_close_failed", {
          reason,
          sessionIdPrefix: sessionIdPrefix(result.sessionId),
          error:
            result.error instanceof Error
              ? result.error.message
              : String(result.error),
        });
        continue;
      }

      logEvent(config.logging, "info", "mcp_session_closed", {
        reason,
        sessionIdPrefix: sessionIdPrefix(result.sessionId),
      });
    }
  };

  const sessionCleanupTimer = setInterval(() => {
    void transports
      .closeIdle(MCP_SESSION_IDLE_TIMEOUT_MS)
      .then((results) => logSessionCloseResults("idle_timeout", results));
  }, MCP_SESSION_CLEANUP_INTERVAL_MS);
  sessionCleanupTimer.unref();

  if (config.logging.trustProxy) {
    app.set("trust proxy", true);
  }

  app.use((req, res, next) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    res.locals.requestId = requestId;

    res.on("finish", () => {
      const path = requestPath(req);
      if (!config.logging.requests) return;
      if (!config.logging.assets && path.startsWith("/mcp-app-assets")) return;

      logEvent(config.logging, "info", "http_request", {
        requestId,
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        ...requestLogFields(req, config),
      });
    });

    next();
  });

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl: new URL(config.publicBaseUrl),
      baseUrl: new URL(config.publicBaseUrl),
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: "DevSpace",
    }),
  );

  app.options("/mcp-app-assets/{*asset}", (_req, res) => {
    setAssetHeaders(res);
    res.sendStatus(204);
  });

  app.use(
    "/mcp-app-assets",
    express.static(uiBuildDirectory(), {
      immutable: true,
      maxAge: "1y",
      fallthrough: false,
      setHeaders: setAssetHeaders,
    }),
  );

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, name: "devspace" });
  });

  app.all("/mcp", async (req, res) => {
    const requestId = res.locals.requestId as string | undefined;
    const sessionId = req.header("mcp-session-id");
    const initializeRequest = req.method === "POST" && isInitializeRequest(req.body);

    await new Promise<void>((resolve, reject) => {
      bearerAuth(req, res, (error?: unknown) => {
        if (error) reject(error);
        else resolve();
      });
    });
    if (res.headersSent) return;

    if (!req.auth?.resource || !checkResourceAllowed({ requestedResource: req.auth.resource, configuredResource: resourceServerUrl })) {
      logEvent(config.logging, "warn", "auth_denied", {
        requestId,
        method: req.method,
        path: requestPath(req),
        reason: "invalid_oauth_resource",
        ...requestLogFields(req, config),
      });
      sendJsonRpcError(res, 401, -32001, "Unauthorized");
      return;
    }

    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      sessionIdPresent: Boolean(sessionId),
      sessionIdPrefix: sessionIdPrefix(sessionId),
      isInitialize: initializeRequest,
    });

    try {
      let transport: Transport | undefined;

      if (sessionId) {
        transport = transports.get(sessionId);
        if (!transport) {
          sendJsonRpcError(res, 404, -32000, "Unknown MCP session");
          return;
        }
      } else if (initializeRequest) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            if (transport) transports.register(newSessionId, transport);
            logEvent(config.logging, "info", "mcp_session_created", {
              requestId,
              sessionIdPrefix: sessionIdPrefix(newSessionId),
              ...requestLogFields(req, config),
            });
          },
        });

        transport.onclose = () => {
          const closedSessionId = transport?.sessionId;
          if (closedSessionId && transports.remove(closedSessionId)) {
            logEvent(config.logging, "info", "mcp_session_closed", {
              reason: "transport_close",
              sessionIdPrefix: sessionIdPrefix(closedSessionId),
            });
          }
        };

        const server = createMcpServer(
          config,
          workspaces,
          reviewCheckpoints,
          processSessions,
          outputStore,
          outputModeStore,
          localAgentProviders,
        );
        await server.connect(transport);
      } else {
        sendJsonRpcError(res, 400, -32000, "No valid MCP session");
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  let closePromise: Promise<void> | undefined;
  return {
    app,
    config,
    localAgentProviders,
    close: () => {
      closePromise ??= (async () => {
        clearInterval(sessionCleanupTimer);
        const results = await transports.closeAll();
        logSessionCloseResults("server_shutdown", results);
        processSessions.shutdown();
        oauthProvider.close();
        workspaceStore.close?.();
      })();
      return closePromise;
    },
  };
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);
  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  const { app, config, close, localAgentProviders } = createServer();
  const httpServer = app.listen(config.port, config.host, () => {
    console.log(
      `devspace listening on http://${config.host}:${config.port}/mcp`,
    );
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log("auth: oauth owner-token flow required");
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`request logging: ${config.logging.requests ? "enabled" : "disabled"}`);
    console.log(`asset logging: ${config.logging.assets ? "enabled" : "disabled"}`);
    console.log(`trust proxy: ${config.logging.trustProxy ? "enabled" : "disabled"}`);
    if (config.subagents) {
      console.log(`subagent providers: ${formatLocalAgentProviderAvailabilitySummary(localAgentProviders)}`);
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };
  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("devspace shutdown failed", error);
      process.exit(1);
    });
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}
