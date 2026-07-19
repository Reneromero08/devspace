import assert from "node:assert/strict";
import {
  DEFAULT_HARD_INLINE_OUTPUT_CHARACTERS,
  DEFAULT_INLINE_OUTPUT_CHARACTERS,
  createOutputPreview,
  outputMetadata,
  outputReceiptText,
  presentOutput,
} from "./tool-output.js";

assert.equal(DEFAULT_INLINE_OUTPUT_CHARACTERS, 12_000);
assert.equal(DEFAULT_HARD_INLINE_OUTPUT_CHARACTERS, 500_000);

const complete = createOutputPreview("alpha\nbeta\n", 100);
assert.deepEqual(complete, {
  text: "alpha\nbeta\n",
  originalCharacters: 11,
  originalLines: 2,
  inlineCharacters: 11,
  omittedCharacters: 0,
  truncated: false,
});
assert.match(outputReceiptText(complete), /Complete output is included inline/);

const large = "HEAD-" + "x".repeat(20_000) + "-TAIL";
const preview = createOutputPreview(large, 1_000);
assert.equal(preview.truncated, true);
assert.equal(preview.originalCharacters, 20_010);
assert.equal(preview.inlineCharacters, 1_000);
assert.equal(Array.from(preview.text).length, 1_000);
assert.ok(preview.text.startsWith("HEAD-"));
assert.ok(preview.text.endsWith("-TAIL"));
assert.match(preview.text, /continue the saved output/);
assert.match(outputReceiptText(preview, "Process exited with code 0."), /bounded head\/tail preview/);
assert.match(outputReceiptText(preview, "Process exited with code 0."), /Process exited with code 0/);
assert.deepEqual(outputMetadata(preview), {
  outputCharacters: 20_010,
  outputLines: 1,
  inlineOutputCharacters: 1_000,
  inlineOutputTruncated: true,
  omittedOutputCharacters: preview.omittedCharacters,
});

const auto = presentOutput(large, {
  mode: "auto",
  inlineLimit: 1_000,
  hardInlineLimit: 5_000,
  outputId: "out_00000000-0000-0000-0000-000000000000",
  storedComplete: true,
});
assert.equal(auto.appliedMode, "preview");
assert.equal(auto.fullInlineRefused, false);
assert.match(auto.outputReceipt, /Full output reference/);
assert.match(auto.outputReceipt, /continue the saved output/);

const full = presentOutput("complete", {
  mode: "full",
  inlineLimit: 4,
  hardInlineLimit: 100,
});
assert.equal(full.text, "complete");
assert.equal(full.appliedMode, "full");

const refused = presentOutput(large, {
  mode: "full",
  inlineLimit: 1_000,
  hardInlineLimit: 5_000,
  outputId: "out_00000000-0000-0000-0000-000000000000",
  storedComplete: true,
});
assert.equal(refused.appliedMode, "preview");
assert.equal(refused.fullInlineRefused, true);
assert.match(refused.outputReceipt, /applicable inline ceiling/);

const unavailableFull = presentOutput("retained-preview-only", {
  mode: "full",
  inlineLimit: 100,
  hardInlineLimit: 1_000,
  fullAvailable: false,
  outputId: "out_00000000-0000-0000-0000-000000000000",
  storedComplete: false,
});
assert.equal(unavailableFull.appliedMode, "preview");
assert.equal(unavailableFull.fullInlineRefused, true);
assert.match(unavailableFull.outputReceipt, /incomplete or still running/);
assert.match(unavailableFull.outputReceipt, /incomplete/);

const metadata = presentOutput(large, {
  mode: "metadata",
  inlineLimit: 1_000,
  hardInlineLimit: 5_000,
  outputId: "out_00000000-0000-0000-0000-000000000000",
  storedComplete: true,
});
assert.equal(metadata.appliedMode, "metadata");
assert.equal(metadata.text, metadata.outputReceipt);
assert.doesNotMatch(metadata.text, /HEAD-/);
assert.match(metadata.outputReceipt, /Output body omitted in metadata mode/);
assert.deepEqual(outputMetadata(metadata.preview), {
  outputCharacters: 20_010,
  outputLines: 1,
  inlineOutputCharacters: 0,
  inlineOutputTruncated: true,
  omittedOutputCharacters: 20_010,
});

const unicode = createOutputPreview("🙂".repeat(50), 20);
assert.equal(unicode.originalCharacters, 50);
assert.equal(unicode.inlineCharacters, 20);
assert.equal(Array.from(unicode.text).length, 20);
assert.equal(unicode.truncated, true);

const rawOutput = "z".repeat(50_000);
const bounded = presentOutput(rawOutput, {
  mode: "auto",
  inlineLimit: 12_000,
  hardInlineLimit: 500_000,
  outputId: "out_00000000-0000-0000-0000-000000000000",
  storedComplete: true,
});
const oldPayloadSize = JSON.stringify({
  content: [{ type: "text", text: rawOutput }],
  structuredContent: { result: rawOutput },
  _meta: { card: { payload: { content: [{ type: "text", text: rawOutput }] } } },
}).length;
const newPayloadSize = JSON.stringify({
  content: [{ type: "text", text: bounded.text }],
  structuredContent: {
    result: bounded.text,
    outputReceipt: bounded.outputReceipt,
    ...outputMetadata(bounded.preview),
  },
  _meta: { tool: "bash" },
}).length;
assert.ok(oldPayloadSize > 150_000);
assert.ok(newPayloadSize < 30_000);
assert.ok(newPayloadSize < oldPayloadSize / 4);

assert.throws(
  () => createOutputPreview("output", 0),
  /Inline output limit must be a positive integer/,
);
assert.throws(
  () => presentOutput("output", { inlineLimit: 100, hardInlineLimit: 50 }),
  /cannot exceed/,
);
