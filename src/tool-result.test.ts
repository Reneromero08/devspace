import assert from "node:assert/strict";
import { toolResultReceipt } from "./tool-result.js";

assert.equal(
  toolResultReceipt("first\nsecond"),
  "Returned tool output is provided in content (12 characters, 2 lines).",
);
assert.equal(
  toolResultReceipt(""),
  "Returned tool output is provided in content (0 characters, 0 lines).",
);
