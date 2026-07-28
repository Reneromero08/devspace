import type { BashToolDetails } from "@earendil-works/pi-coding-agent";
import { OutputStore, type StoredOutputRecord } from "./output-store.js";
import type { ToolResponse } from "./pi-tools.js";

export interface BoundedOutputMetadata {
  outputId: string;
  status: "complete";
  termination: "success" | "error";
  originalBytes: number;
  originalLines: number;
  sha256: string;
  previewBytes: number;
  previewDescription: string;
  expiresAt: string;
  streamsMerged: true;
  completeOutputStored: boolean;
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

function boundedTail(value: string, maxCharacters = 8 * 1024): string {
  const characters = Array.from(value);
  if (characters.length <= maxCharacters) return value;
  return characters.slice(-maxCharacters).join("");
}

function withoutPiPathFooter(value: string, fullOutputPath: string): string {
  const footerStart = value.lastIndexOf("\n\n[");
  if (footerStart === -1) return value;
  const footer = value.slice(footerStart);
  return footer.includes(fullOutputPath) ? value.slice(0, footerStart) : value;
}

function metadataFor(
  record: StoredOutputRecord,
  preview: string,
  isError: boolean,
): BoundedOutputMetadata {
  return {
    outputId: record.outputId,
    status: record.status,
    termination: isError ? "error" : "success",
    originalBytes: record.bytes,
    originalLines: record.lines,
    sha256: record.sha256,
    previewBytes: Buffer.byteLength(preview, "utf8"),
    previewDescription: "bounded head/tail preview",
    expiresAt: record.expiresAt,
    streamsMerged: record.streamsMerged,
    completeOutputStored: record.storedComplete,
  };
}

function receipt(metadata: BoundedOutputMetadata): string {
  return [
    `Output ID: ${metadata.outputId}`,
    `Complete output stored: ${metadata.completeOutputStored}`,
    `Command termination: ${metadata.termination}`,
    `Original bytes: ${metadata.originalBytes}`,
    `Original lines: ${metadata.originalLines}`,
    `SHA-256: ${metadata.sha256}`,
    `Preview: ${metadata.previewDescription} (${metadata.previewBytes} bytes)`,
    `Stdout/stderr merged: ${metadata.streamsMerged}`,
    `Expires: ${metadata.expiresAt}`,
    "Use read_output for bounded line ranges or search_output for bounded exact-string searches.",
  ].join("\n");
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
    const metadata = metadataFor(record, preview, response.isError === true);
    return {
      record,
      metadata,
      response: {
        content: [{ type: "text", text: `${preview}\n\n${receipt(metadata)}` }],
        isError: response.isError,
      },
    };
  } catch {
    const sanitized = withoutPiPathFooter(
      textContent(response),
      details.fullOutputPath,
    );
    return {
      response: {
        content: [{
          type: "text",
          text: [
            boundedTail(sanitized),
            "Complete output unavailable: Pi reported truncation, but DevSpace could not safely import its temporary output.",
          ].join("\n\n"),
        }],
        isError: response.isError,
      },
    };
  }
}
