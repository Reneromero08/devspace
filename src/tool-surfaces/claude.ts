import * as z from "zod/v4";
import { captureBashOutput } from "../bounded-output.js";
import {
  editFileTool,
  runShellTool,
  writeFileTool,
} from "../pi-tools.js";
import {
  EDIT_TOOL_ANNOTATIONS,
  SHELL_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  toolNames,
  workspaceIdDescription,
  type ToolInstructionContext,
  type ToolRegistrationContext,
} from "./types.js";
import {
  contentText,
  countDiffStats,
  logFailedToolResponse,
  logToolCall,
  resultOutputSchema,
  textBlock,
} from "./shared.js";

const CLAUDE_INSTRUCTIONS = `Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope.`;

export function claudeInstructions({
  agents,
  skills,
}: ToolInstructionContext): string {
  return `${agents}${skills}${CLAUDE_INSTRUCTIONS}`;
}

export function registerClaudeTools(context: ToolRegistrationContext): void {
  registerClaudeMutationTools(context);
  registerShellTool(context);
}

const CLAUDE_SHELL_DESCRIPTION = "Run a shell command in a workspace with the user's local permissions.";

function registerClaudeMutationTools(context: ToolRegistrationContext): void {
  const { server, config, workspaces } = context;

  server.registerTool(
    toolNames.write,
    {
      title: "Write file",
      description: "Create or completely overwrite a file in a workspace.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z
          .string()
          .describe("File path to write, relative to the workspace root."),
        content: z.string().describe("Complete new file content."),
      },
      outputSchema: resultOutputSchema(),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, ...input }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workspace = await workspaces.getWorkspace(workspaceId);
      const path = await workspaces.resolvePath(workspace, input.path);
      const response = await writeFileTool({ ...input, path }, { cwd: workspace.root });

      if (response.isError) {
        logFailedToolResponse(
          config,
          {
            tool: toolNames.write,
            workspaceId,
            path: input.path,
          },
          response.content,
          startedAt,
        );

        return response;
      }

      logToolCall(config, {
        tool: toolNames.write,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  server.registerTool(
    toolNames.edit,
    {
      title: "Edit file",
      description:
        "Edit one file in a workspace by replacing exact text blocks. Each old_text must match a unique, non-overlapping region of the original file.",
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        path: z
          .string()
          .describe("File path to edit, relative to the workspace root."),
        edits: z
          .array(
            z.object({
              old_text: z
                .string()
                .describe(
                  "Exact text to replace. Must match uniquely in the original file.",
                ),
              new_text: z.string().describe("Replacement text."),
            }),
          )
          .min(1),
      },
      outputSchema: resultOutputSchema({
        status: z.literal("applied"),
      }),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, edits, ...input }) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workspace = await workspaces.getWorkspace(workspaceId);
      const path = await workspaces.resolvePath(workspace, input.path);

      const response = await editFileTool({
        ...input,
        path,
        edits: edits.map(({ old_text, new_text }) => ({
          oldText: old_text,
          newText: new_text,
        })),
      }, { cwd: workspace.root });

      if (response.isError) {
        logFailedToolResponse(
          config,
          {
            tool: toolNames.edit,
            workspaceId,
            path: input.path,
          },
          response.content,
          startedAt,
        );

        return response;
      }

      const stats = countDiffStats(
        response.details?.patch ?? response.details?.diff,
      );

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
        structuredContent: {
          status: "applied",
          result: contentText(editContent),
        },
      };
    },
  );
}

function registerShellTool(context: ToolRegistrationContext): void {
  const { server, config, workspaces, outputStore } = context;

  server.registerTool(
    toolNames.shell,
    {
      title: "Bash",
      description: CLAUDE_SHELL_DESCRIPTION,
      inputSchema: {
        workspace_id: z.string().describe(workspaceIdDescription),
        command: z
          .string()
          .describe("Shell command to execute."),
        working_directory: z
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
      },
      outputSchema: resultOutputSchema({
        output_id: z.string().optional(),
        output_stored_completely: z.boolean().optional(),
        output_bytes: z.number().int().nonnegative().optional(),
        output_lines: z.number().int().nonnegative().optional(),
        output_sha256: z.string().optional(),
        termination: z.enum(["success", "error", "cancelled"]).optional(),
        preview_bytes: z.number().int().nonnegative().optional(),
        preview_lines: z.number().int().nonnegative().optional(),
        preview_ranges: z.array(z.object({
          kind: z.enum(["full", "head", "tail"]),
          start_byte: z.number().int().nonnegative(),
          end_byte: z.number().int().nonnegative(),
        })).optional(),
        stdout_stderr_merged: z.boolean().optional(),
        expires_at: z.string().optional(),
        retrieval_available: z.boolean().optional(),
      }),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspace_id, working_directory, ...input }, extra) => {
      const startedAt = performance.now();
      const workspaceId = workspace_id;
      const workingDirectory = working_directory;
      const workspace = await workspaces.getWorkspace(workspaceId);

      const cwd = await workspaces.resolveWorkingDirectory(
        workspace,
        workingDirectory,
      );

      const rawResponse = await runShellTool(input, {
        cwd,
        signal: extra.signal,
      });
      const captured = captureBashOutput(outputStore, workspaceId, rawResponse);
      const response = captured.response;
      const { termination: _termination, ...publicResponse } = response;

      if (response.isError) {
        logFailedToolResponse(
          config,
          {
            tool: toolNames.shell,
            workspaceId,
            workingDirectory: workingDirectory ?? ".",
            command: input.command,
            commandLength: input.command.length,
          },
          response.content,
          startedAt,
        );

        if (!captured.metadata) return publicResponse;
      }

      if (!response.isError) {
        logToolCall(config, {
          tool: toolNames.shell,
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command: input.command,
          commandLength: input.command.length,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
      }

      return {
        ...publicResponse,
        structuredContent: {
          result: contentText(response.content),
          ...(captured.metadata
            ? {
                output_id: captured.metadata.outputId,
                output_stored_completely: captured.metadata.outputStoredCompletely,
                output_bytes: captured.metadata.outputBytes,
                output_lines: captured.metadata.outputLines,
                output_sha256: captured.metadata.outputSha256,
                termination: captured.metadata.termination,
                preview_bytes: captured.metadata.previewBytes,
                preview_lines: captured.metadata.previewLines,
                preview_ranges: captured.metadata.previewRanges.map((range) => ({
                  kind: range.kind,
                  start_byte: range.startByte,
                  end_byte: range.endByte,
                })),
                stdout_stderr_merged: captured.metadata.stdoutStderrMerged,
                expires_at: captured.metadata.expiresAt,
                retrieval_available: captured.metadata.retrievalAvailable,
              }
            : {}),
        },
      };
    },
  );
}
