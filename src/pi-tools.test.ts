import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { runShellTool } from "./pi-tools.js";

const node = process.platform === "win32"
  ? `"${process.execPath}"`
  : JSON.stringify(process.execPath);
const context = { cwd: process.cwd(), root: process.cwd() };

const small = await runShellTool(
  {
    command: `${node} -e "process.stdout.write('small-output')"`,
    timeout: 30,
  },
  context,
);
assert.equal(small.isError, undefined);
assert.equal(small.content[0]?.type, "text");
assert.match(small.content[0]?.type === "text" ? small.content[0].text : "", /small-output/);
assert.equal(small.details?.fullOutputPath, undefined);

const largeSuccess = await runShellTool(
  {
    command: `${node} -e "process.stdout.write('SUCCESS_BEGIN\\n' + 'x'.repeat(60000) + '\\nSUCCESS_END\\n')"`,
    timeout: 30,
  },
  context,
);
assert.equal(largeSuccess.isError, undefined);
assert.ok(largeSuccess.details?.fullOutputPath);
const successPath = largeSuccess.details?.fullOutputPath ?? "";
assert.equal(existsSync(successPath), true);
const successFull = readFileSync(successPath, "utf8");
assert.match(successFull, /^SUCCESS_BEGIN\n/);
assert.match(successFull, /\nSUCCESS_END\n$/);
assert.ok(successFull.length > 60_000);
rmSync(successPath, { force: true });

const largeFailure = await runShellTool(
  {
    command: `${node} -e "process.stderr.write('FAIL_BEGIN\\n' + 'y'.repeat(60000) + '\\nFAIL_END\\n'); process.exit(7)"`,
    timeout: 30,
  },
  context,
);
assert.equal(largeFailure.isError, true);
assert.equal(largeFailure.details?.exitCode, 7);
assert.ok(largeFailure.details?.fullOutputPath);
const failurePath = largeFailure.details?.fullOutputPath ?? "";
assert.equal(existsSync(failurePath), true);
const failureFull = readFileSync(failurePath, "utf8");
assert.match(failureFull, /^FAIL_BEGIN\n/);
assert.match(failureFull, /\nFAIL_END\n$/);
assert.ok(failureFull.length > 60_000);
rmSync(failurePath, { force: true });
