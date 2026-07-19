import type { App } from "@modelcontextprotocol/ext-apps";

export type ToolName =
  | "open_workspace"
  | "get_output_mode"
  | "set_output_mode"
  | "read_output"
  | "show_changes"
  | "apply_patch"
  | "exec_command"
  | "write_stdin"
  | "read"
  | "write"
  | "edit"
  | "grep"
  | "glob"
  | "ls"
  | "bash";

export type HostContext = NonNullable<ReturnType<App["getHostContext"]>>;

export type PatchOperation = "add" | "update" | "delete" | "move";
export type OutputModeName = "auto" | "full" | "preview" | "metadata";

export interface ToolResultCard {
  tool: ToolName;
  workspaceId?: string;
  path?: string;
  root?: string;
  status?: string;
  summary?: Record<string, unknown>;
  files?: Array<{
    path?: string;
    previousPath?: string;
    operation?: PatchOperation;
    type?: string;
    additions?: number;
    removals?: number;
  }>;
  payload?: ToolPayload;
  agentsFiles?: Array<{
    path?: string;
    content?: string;
  }>;
  availableAgentsFiles?: Array<{
    path?: string;
  }>;
  skills?: Array<{
    name?: string;
    description?: string;
    path?: string;
  }>;
  skillDiagnostics?: unknown[];
  instruction?: string;
}

export interface ToolContent {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolPayload {
  content?: ToolContent[];
  diff?: string;
  patch?: string;
}

export function isToolName(value: unknown): value is ToolName {
  return (
    value === "open_workspace" ||
    value === "get_output_mode" ||
    value === "set_output_mode" ||
    value === "read_output" ||
    value === "show_changes" ||
    value === "apply_patch" ||
    value === "exec_command" ||
    value === "write_stdin" ||
    value === "read" ||
    value === "write" ||
    value === "edit" ||
    value === "grep" ||
    value === "glob" ||
    value === "ls" ||
    value === "bash"
  );
}

export function isReadTool(tool: ToolName): boolean {
  return tool === "read";
}

export function isOutputModeTool(tool: ToolName): boolean {
  return tool === "get_output_mode" || tool === "set_output_mode";
}

export function isStoredOutputTool(tool: ToolName): boolean {
  return tool === "read_output";
}

export function isWriteTool(tool: ToolName): boolean {
  return tool === "write";
}

export function isEditTool(tool: ToolName): boolean {
  return tool === "edit";
}

export function isPatchTool(tool: ToolName): boolean {
  return tool === "apply_patch";
}

export function isSearchTool(tool: ToolName): boolean {
  return tool === "grep" || tool === "glob";
}

export function isShellTool(tool: ToolName): boolean {
  return tool === "bash" || tool === "exec_command" || tool === "write_stdin";
}

export function isReviewTool(tool: ToolName): boolean {
  return tool === "show_changes";
}

export function isToolResultCard(value: unknown): value is Omit<ToolResultCard, "tool"> {
  return Boolean(value && typeof value === "object");
}

export function payloadText(payload: ToolPayload | undefined): string {
  return (
    payload?.content
      ?.map((item) => {
        if (item.type === "text") return item.text ?? "";
        return `[${item.mimeType ?? "image"} image payload]`;
      })
      .filter(Boolean)
      .join("\n\n") ?? ""
  );
}

export function outputModeAppToolRequest(mode: OutputModeName): {
  name: "set_output_mode_ui";
  arguments: { mode: OutputModeName };
} {
  return {
    name: "set_output_mode_ui",
    arguments: { mode },
  };
}

export function applyOutputModeToCard(
  card: ToolResultCard,
  mode: OutputModeName,
  details: {
    source?: string;
    inlineOutputCharacters?: number;
    hardInlineOutputCharacters?: number;
  } = {},
): ToolResultCard {
  const summary = { ...card.summary };
  if (card.tool === "open_workspace") {
    summary.outputMode = mode;
  } else {
    summary.mode = mode;
  }
  const nextCard: ToolResultCard = { ...card, summary };
  if (isOutputModeTool(card.tool)) {
    const status = [
      `Current DevSpace output mode: ${mode}`,
      `Source: ${details.source ?? "persistent"}`,
      details.inlineOutputCharacters !== undefined
        ? `Inline output characters: ${details.inlineOutputCharacters}`
        : undefined,
      details.hardInlineOutputCharacters !== undefined
        ? `Hard inline output characters: ${details.hardInlineOutputCharacters}`
        : undefined,
    ].filter(Boolean).join("\n");
    nextCard.payload = {
      ...nextCard.payload,
      content: [{ type: "text", text: status }],
    };
  }
  return nextCard;
}

export function summaryOutputMode(
  summary: Record<string, unknown> | undefined,
): OutputModeName | undefined {
  for (const candidate of [summary?.outputMode, summary?.mode]) {
    if (
      candidate === "auto" ||
      candidate === "full" ||
      candidate === "preview" ||
      candidate === "metadata"
    ) {
      return candidate;
    }
  }
  return undefined;
}

export function summaryNumber(
  summary: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = summary?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function isExpandableCard(card: ToolResultCard): boolean {
  if (card.tool === "open_workspace") {
    return true;
  }

  if (isReviewTool(card.tool)) return Boolean(card.files?.length || card.payload?.patch);
  if (isPatchTool(card.tool)) return Boolean(card.payload?.patch);

  return Boolean(card.payload);
}
