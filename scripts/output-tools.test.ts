import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { countTokens } from "gpt-tokenizer";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const root = dirname(scriptsDir);
const tsxCli = join(root, "node_modules", "tsx", "dist", "cli.mjs");

function runScript(
  scriptName: string,
  args: string[],
  maxBuffer = 20 * 1024 * 1024,
) {
  return spawnSync(
    process.execPath,
    [tsxCli, join(scriptsDir, scriptName), ...args],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer,
    },
  );
}

function calibrationTemporaryDirectories(): Set<string> {
  return new Set(
    readdirSync(tmpdir()).filter((name) =>
      name.startsWith("devspace-output-calibration-config-") ||
      name.startsWith("devspace-output-calibration-state-") ||
      name.startsWith("devspace-output-calibration-workspace-")
    ),
  );
}

const exact = runScript("devspace-token-load.ts", [
  "--tokens",
  "200",
  "--id",
  "script-test",
  "--shape",
  "lines",
  "--line-width-tokens",
  "20",
]);
assert.equal(exact.status, 0, exact.stderr);
assert.equal(countTokens(exact.stdout), 200);
assert.match(exact.stdout, /DEVSPACE_TOKEN_LOAD_BEGIN id=script-test/);
assert.match(exact.stdout, /DEVSPACE_TOKEN_LOAD_END id=script-test/);

for (const args of [["--tokens"], ["--id", "--shape", "lines"]]) {
  const missing = runScript("devspace-token-load.ts", args);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /requires a value/);
}

const invalidSizes = runScript("calibrate-output-limits.ts", [
  "--sizes",
  "1024,bad",
]);
assert.notEqual(invalidSizes.status, 0);
assert.match(
  invalidSizes.stderr,
  /--sizes must be a comma-separated list of positive integers/,
);

const missingOutputDir = runScript("calibrate-output-limits.ts", [
  "--output-dir",
]);
assert.notEqual(missingOutputDir.status, 0);
assert.match(missingOutputDir.stderr, /--output-dir requires a value/);

const outputDir = mkdtempSync(join(tmpdir(), "devspace-calibration-test-output-"));
const beforeTemporaryDirectories = calibrationTemporaryDirectories();
try {
  const calibrated = runScript("calibrate-output-limits.ts", [
    "--repetitions",
    "1",
    "--sizes",
    "1024",
    "--output-dir",
    outputDir,
  ]);
  assert.equal(calibrated.status, 0, calibrated.stderr);
  const summary = JSON.parse(
    readFileSync(join(outputDir, "local-mcp-summary.json"), "utf8"),
  ) as {
    rows?: number;
    allReconstructionsVerified?: boolean;
    summaries?: Array<{
      reconstructionFailures?: number;
      fiveToolReconstructionFailures?: number;
      incompleteStores?: number;
    }>;
  };
  assert.equal(summary.rows, 8);
  assert.equal(summary.allReconstructionsVerified, true);
  assert.equal(
    summary.summaries?.every(
      (item) =>
        item.reconstructionFailures === 0 &&
        item.fiveToolReconstructionFailures === 0 &&
        item.incompleteStores === 0,
    ),
    true,
  );

  const afterTemporaryDirectories = calibrationTemporaryDirectories();
  assert.deepEqual(afterTemporaryDirectories, beforeTemporaryDirectories);
} finally {
  rmSync(outputDir, { recursive: true, force: true });
}
