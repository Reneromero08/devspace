export const DEFAULT_INLINE_OUTPUT_CHARACTERS = 12_000;
export const DEFAULT_HARD_INLINE_OUTPUT_CHARACTERS = 500_000;

export type OutputMode = "auto" | "full" | "preview" | "metadata";

export interface OutputPreview {
  text: string;
  originalCharacters: number;
  originalLines: number;
  inlineCharacters: number;
  omittedCharacters: number;
  truncated: boolean;
}

export interface OutputPresentation {
  text: string;
  preview: OutputPreview;
  requestedMode: OutputMode;
  appliedMode: "full" | "preview" | "metadata";
  fullInlineRefused: boolean;
  outputReceipt: string;
}

interface PresentOutputOptions {
  mode?: OutputMode;
  inlineLimit?: number;
  hardInlineLimit?: number;
  status?: string;
  outputId?: string;
  storedComplete?: boolean;
  fullAvailable?: boolean;
}

const TRUNCATION_MARKER =
  "\n... DevSpace inline preview truncated; ask ChatGPT to continue the saved output or narrow the request ...\n";

function codePoints(value: string): string[] {
  return Array.from(value);
}

function characterLength(value: string): number {
  return codePoints(value).length;
}

function lineCount(value: string): number {
  if (value.length === 0) return 0;
  return value.endsWith("\n")
    ? value.slice(0, -1).split("\n").length
    : value.split("\n").length;
}

function takeHead(value: string, count: number): string {
  if (count <= 0) return "";
  return codePoints(value).slice(0, count).join("");
}

function takeTail(value: string, count: number): string {
  if (count <= 0) return "";
  const characters = codePoints(value);
  return characters.slice(Math.max(0, characters.length - count)).join("");
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

export function createOutputPreview(
  value: string,
  maxCharacters = DEFAULT_INLINE_OUTPUT_CHARACTERS,
): OutputPreview {
  positiveInteger(maxCharacters, "Inline output limit");

  const originalCharacters = characterLength(value);
  const originalLines = lineCount(value);

  if (originalCharacters <= maxCharacters) {
    return {
      text: value,
      originalCharacters,
      originalLines,
      inlineCharacters: originalCharacters,
      omittedCharacters: 0,
      truncated: false,
    };
  }

  const markerCharacters = characterLength(TRUNCATION_MARKER);
  if (maxCharacters <= markerCharacters) {
    const text = takeHead(value, maxCharacters);
    return {
      text,
      originalCharacters,
      originalLines,
      inlineCharacters: characterLength(text),
      omittedCharacters: originalCharacters - characterLength(text),
      truncated: true,
    };
  }

  const available = maxCharacters - markerCharacters;
  const headCharacters = Math.ceil(available * 0.65);
  const tailCharacters = available - headCharacters;
  const text =
    takeHead(value, headCharacters) +
    TRUNCATION_MARKER +
    takeTail(value, tailCharacters);
  const inlineCharacters = characterLength(text);

  return {
    text,
    originalCharacters,
    originalLines,
    inlineCharacters,
    omittedCharacters: originalCharacters - headCharacters - tailCharacters,
    truncated: true,
  };
}

export function presentOutput(
  value: string,
  options: PresentOutputOptions = {},
): OutputPresentation {
  const requestedMode = options.mode ?? "auto";
  const inlineLimit = positiveInteger(
    options.inlineLimit ?? DEFAULT_INLINE_OUTPUT_CHARACTERS,
    "Inline output limit",
  );
  const hardInlineLimit = positiveInteger(
    options.hardInlineLimit ?? DEFAULT_HARD_INLINE_OUTPUT_CHARACTERS,
    "Hard inline output limit",
  );
  if (inlineLimit > hardInlineLimit) {
    throw new Error("Inline output limit cannot exceed the hard inline output limit.");
  }

  const originalCharacters = characterLength(value);
  let appliedMode: OutputPresentation["appliedMode"];
  let fullInlineRefused = false;
  let fullInlineRefusalReason: "unavailable" | "ceiling" | undefined;
  let preview: OutputPreview;

  if (requestedMode === "metadata") {
    preview = {
      text: "",
      originalCharacters,
      originalLines: lineCount(value),
      inlineCharacters: 0,
      omittedCharacters: originalCharacters,
      truncated: originalCharacters > 0,
    };
    appliedMode = "metadata";
  } else if (requestedMode === "full") {
    if (options.fullAvailable === false) {
      preview = createOutputPreview(value, inlineLimit);
      appliedMode = "preview";
      fullInlineRefused = true;
      fullInlineRefusalReason = "unavailable";
    } else if (originalCharacters <= hardInlineLimit) {
      preview = createOutputPreview(value, Math.max(1, originalCharacters));
      appliedMode = "full";
    } else {
      preview = createOutputPreview(value, inlineLimit);
      appliedMode = "preview";
      fullInlineRefused = true;
      fullInlineRefusalReason = "ceiling";
    }
  } else if (requestedMode === "preview") {
    preview = createOutputPreview(value, inlineLimit);
    appliedMode = preview.truncated ? "preview" : "full";
  } else {
    preview = createOutputPreview(value, inlineLimit);
    appliedMode = preview.truncated ? "preview" : "full";
  }

  const outputReceipt = outputReceiptText(preview, options.status, {
    outputId: options.outputId,
    storedComplete: options.storedComplete,
    fullInlineRefused,
    fullInlineRefusalReason,
    metadataOnly: appliedMode === "metadata",
  });
  const text = appliedMode === "metadata"
    ? outputReceipt
    : [preview.text, options.status].filter(Boolean).join("\n");

  return {
    text,
    preview,
    requestedMode,
    appliedMode,
    fullInlineRefused,
    outputReceipt,
  };
}

export function outputReceiptText(
  preview: OutputPreview,
  status?: string,
  options: {
    outputId?: string;
    storedComplete?: boolean;
    fullInlineRefused?: boolean;
    fullInlineRefusalReason?: "unavailable" | "ceiling";
    metadataOnly?: boolean;
  } = {},
): string {
  const parts: string[] = [];
  if (status) parts.push(status);
  if (options.metadataOnly) {
    parts.push(
      `Output body omitted in metadata mode (${preview.originalCharacters} characters, ${preview.originalLines} lines).`,
    );
  } else if (!preview.truncated) {
    parts.push(
      `Complete output is included inline (${preview.originalCharacters} characters, ${preview.originalLines} lines).`,
    );
  } else {
    parts.push(
      `Inline output contains a bounded head/tail preview (${preview.inlineCharacters} of ${preview.originalCharacters} characters, ${preview.originalLines} original lines; ${preview.omittedCharacters} characters omitted).`,
    );
  }
  if (options.fullInlineRefusalReason === "unavailable") {
    parts.push(
      "Complete output is not yet available inline because the preserved output is incomplete or still running.",
    );
  } else if (options.fullInlineRefusalReason === "ceiling") {
    parts.push("Full inline output exceeded the applicable inline ceiling.");
  }
  if (options.outputId) {
    parts.push(
      options.storedComplete === false
        ? `Output reference ${options.outputId} is incomplete because the storage ceiling was reached.`
        : `Full output reference: ${options.outputId}. Ask ChatGPT to 'continue the saved output', 'show the next chunk', or 'show the complete saved output in chunks'.`,
    );
  }
  return parts.join(" ");
}

export function outputMetadata(preview: OutputPreview): {
  outputCharacters: number;
  outputLines: number;
  inlineOutputCharacters: number;
  inlineOutputTruncated: boolean;
  omittedOutputCharacters: number;
} {
  return {
    outputCharacters: preview.originalCharacters,
    outputLines: preview.originalLines,
    inlineOutputCharacters: preview.inlineCharacters,
    inlineOutputTruncated: preview.truncated,
    omittedOutputCharacters: preview.omittedCharacters,
  };
}
