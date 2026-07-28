import type { BashToolDetails } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_OUTPUT_PREVIEW_BYTES,
  OutputStore,
  type OutputPreview,
  type OutputPreviewRange,
  type StoredOutputRecord,
} from "./output-store.js";
import type { ToolResponse } from "./pi-tools.js";

export interface BoundedOutputMetadata {
  outputId?: string;
  outputStoredCompletely: boolean;
  outputBytes: number;
  outputLines: number;
  outputSha256?: string;
  termination: "success" | "error" | "cancelled";
  previewBytes: number;
  previewLines: number;
  previewRanges: OutputPreviewRange[];
  stdoutStderrMerged: true;
  expiresAt?: string;
  retrievalAvailable: boolean;
}

export interface CapturedBashOutput {
  response: ToolResponse;
  metadata?: BoundedOutputMetadata;
  record?: StoredOutputRecord;
}

function textContent(response: ToolResponse): string {
  return response.content
    .filter((item): item is { type: "text"; text: string } => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

function countLines(value: string): number {
  if (value.length === 0) return 0;
  const newlines = value.match(/\n/g)?.length ?? 0;
  return newlines + (value.endsWith("\n") ? 0 : 1);
}

function boundedTail(value: string, maxBytes = DEFAULT_OUTPUT_PREVIEW_BYTES): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buffer.subarray(start).toString("utf8");
}

function withoutPiPathFooter(value: string, fullOutputPath: string): string {
  const footerStart = value.lastIndexOf("\n\n[");
  if (footerStart === -1) return value;
  const footer = value.slice(footerStart);
  return footer.includes(fullOutputPath) ? value.slice(0, footerStart) : value;
}

function metadataFor(
  record: StoredOutputRecord,
  preview: OutputPreview,
  response: ToolResponse,
): BoundedOutputMetadata {
  return {
    outputId: record.outputId,
    outputStoredCompletely: record.storedComplete,
    outputBytes: record.bytes,
    outputLines: record.lines,
    outputSha256: record.sha256,
    termination: response.termination ??
      (response.isError === true ? "error" : "success"),
    previewBytes: preview.bytes,
    previewLines: preview.lines,
    previewRanges: preview.ranges,
    stdoutStderrMerged: record.streamsMerged,
    expiresAt: record.expiresAt,
    retrievalAvailable: record.storedBytes > 0,
  };
}

function receipt(metadata: BoundedOutputMetadata): string {
  return [
    metadata.outputId ? `Output ID: ${metadata.outputId}` : undefined,
    `Complete output stored: ${metadata.outputStoredCompletely}`,
    `Command termination: ${metadata.termination}`,
    `Output bytes: ${metadata.outputBytes}`,
    `Output lines: ${metadata.outputLines}`,
    metadata.outputSha256 ? `SHA-256: ${metadata.outputSha256}` : undefined,
    `Preview: ${metadata.previewBytes} bytes, ${metadata.previewLines} lines`,
    `Stdout/stderr merged: ${metadata.stdoutStderrMerged}`,
    metadata.expiresAt ? `Expires: ${metadata.expiresAt}` : undefined,
    metadata.outputStoredCompletely
      ? "Complete output is stored outside the conversation. Use targeted read_output or search_output calls; do not reconstruct the entire output unless explicitly required."
      : "Complete output was not stored. Treat this preview as incomplete; bounded retrieval may be unavailable.",
  ].filter((line): line is string => line !== undefined).join("\n");
}

export function captureBashOutput(
  store: OutputStore,
  workspaceId: string,
  response: ToolResponse<BashToolDetails>,
): CapturedBashOutput {
  const details = response.details;
  if (!details?.truncation?.truncated || !details.fullOutputPath) {
    return { response };
  }

  try {
    const record = store.importPiBashOutput(workspaceId, details.fullOutputPath);
    const preview = store.preview(record);
    const metadata = metadataFor(record, preview, response);
    return {
      record,
      metadata,
      response: {
        content: [{
          type: "text",
          text: `${preview.text}\n\n${receipt(metadata)}`,
        }],
        isError: response.isError,
      },
    };
  } catch {
    const sanitized = withoutPiPathFooter(
      textContent(response),
      details.fullOutputPath,
    );
    const preview = boundedTail(sanitized);
    const metadata: BoundedOutputMetadata = {
      outputStoredCompletely: false,
      outputBytes: details.truncation.totalBytes,
      outputLines: details.truncation.totalLines,
      termination: response.termination ??
        (response.isError === true ? "error" : "success"),
      previewBytes: Buffer.byteLength(preview, "utf8"),
      previewLines: countLines(preview),
      previewRanges: [],
      stdoutStderrMerged: true,
      retrievalAvailable: false,
    };
    return {
      metadata,
      response: {
        content: [{
          type: "text",
          text: [
            preview,
            "Complete output unavailable: Pi reported truncation, but DevSpace could not safely import its temporary output.",
            receipt(metadata),
          ].join("\n\n"),
        }],
        isError: response.isError,
      },
    };
  }
}
