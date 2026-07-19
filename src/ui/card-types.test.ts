import assert from "node:assert/strict";
import {
  applyOutputModeToCard,
  isEditTool,
  isExpandableCard,
  isOutputModeTool,
  isPatchTool,
  isShellTool,
  isStoredOutputTool,
  isToolName,
  outputModeAppToolRequest,
  summaryOutputMode,
} from "./card-types.js";

for (const tool of [
  "apply_patch",
  "exec_command",
  "write_stdin",
  "get_output_mode",
  "set_output_mode",
  "read_output",
]) {
  assert.equal(isToolName(tool), true, `${tool} should be a recognized card tool`);
}

assert.equal(isPatchTool("apply_patch"), true);
assert.equal(isEditTool("apply_patch"), false);
assert.equal(isShellTool("exec_command"), true);
assert.equal(isShellTool("write_stdin"), true);
assert.equal(isEditTool("exec_command"), false);
assert.equal(isShellTool("apply_patch"), false);
assert.equal(isOutputModeTool("get_output_mode"), true);
assert.equal(isOutputModeTool("set_output_mode"), true);
assert.equal(isStoredOutputTool("read_output"), true);

assert.equal(
  isExpandableCard({ tool: "apply_patch", payload: { patch: "diff --git a/a b/a" } }),
  true,
);
assert.equal(isExpandableCard({ tool: "apply_patch" }), false);
assert.equal(isExpandableCard({ tool: "open_workspace" }), true);
assert.equal(
  summaryOutputMode({ mode: "checkout", outputMode: "full" }),
  "full",
);
assert.equal(summaryOutputMode({ mode: "preview" }), "preview");
assert.equal(summaryOutputMode({ mode: "checkout" }), undefined);
assert.deepEqual(outputModeAppToolRequest("metadata"), {
  name: "set_output_mode_ui",
  arguments: { mode: "metadata" },
});

const updatedWorkspaceCard = applyOutputModeToCard(
  {
    tool: "open_workspace",
    summary: { mode: "checkout", outputMode: "auto" },
  },
  "full",
);
assert.deepEqual(updatedWorkspaceCard.summary, {
  mode: "checkout",
  outputMode: "full",
});

const updatedSettingsCard = applyOutputModeToCard(
  {
    tool: "get_output_mode",
    summary: { mode: "auto" },
    payload: { content: [{ type: "text", text: "old" }] },
  },
  "preview",
  {
    source: "persistent",
    inlineOutputCharacters: 12000,
    hardInlineOutputCharacters: 500000,
  },
);
assert.equal(updatedSettingsCard.summary?.mode, "preview");
assert.match(
  updatedSettingsCard.payload?.content?.[0]?.text ?? "",
  /Current DevSpace output mode: preview/,
);
assert.match(
  updatedSettingsCard.payload?.content?.[0]?.text ?? "",
  /Hard inline output characters: 500000/,
);
