import assert from "node:assert/strict";
import {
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
  name: "set_output_mode",
  arguments: { mode: "metadata" },
});
