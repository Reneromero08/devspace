import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureBashOutput } from "./bounded-output.js";
import {
  DEFAULT_OUTPUT_PREVIEW_BYTES,
  DEFAULT_OUTPUT_PREVIEW_LINES,
  DEFAULT_RETRIEVAL_BYTES,
  DEFAULT_RETRIEVAL_LINES,
  DEFAULT_SEARCH_BYTES,
  DEFAULT_SEARCH_MATCHES,
  MAX_RETRIEVAL_BYTES,
  MAX_RETRIEVAL_LINES,
  MAX_SEARCH_MATCHES,
  OutputStore,
} from "./output-store.js";

function piFixture(contents: string): string {
  const path = join(
    tmpdir(),
    `pi-bash-${randomBytes(8).toString("hex")}.log`,
  );
  writeFileSync(path, contents, { mode: 0o600 });
  return path;
}

const root = mkdtempSync(join(tmpdir(), "devspace-output-store-"));
const now = new Date("2026-07-27T00:00:00.000Z");
const store = new OutputStore({ root, now: () => now });
assert.equal(lstatSync(root).mode & 0o777, 0o700);

const source = piFixture("BEGIN\nmiddle\nEND\n");
const record = store.importPiBashOutput("ws_a", source);
assert.match(record.outputId, /^out_[A-Za-z0-9_-]{32}$/);
assert.equal(record.workspaceId, "ws_a");
assert.equal(record.bytes, 17);
assert.equal(record.lines, 3);
assert.equal(record.storedComplete, true);
assert.equal(record.streamsMerged, true);
assert.equal(lstatSync(store.logPath(record.outputId)).mode & 0o777, 0o600);
assert.equal(lstatSync(store.metadataPath(record.outputId)).mode & 0o777, 0o600);
assert.equal(readFileSync(store.logPath(record.outputId), "utf8"), "BEGIN\nmiddle\nEND\n");

assert.deepEqual(
  store.readLines(record.outputId, "ws_a", 1, 1).text,
  "BEGIN",
);
assert.deepEqual(
  store.readLines(record.outputId, "ws_a", 3, 1).text,
  "END",
);
const whole = store.readLines(record.outputId, "ws_a");
assert.equal(whole.complete, true);
assert.equal(whole.reachedEnd, true);
assert.equal(whole.limited, false);
const finalOnly = store.readLines(record.outputId, "ws_a", 3, 1);
assert.equal(finalOnly.complete, false);
assert.equal(finalOnly.reachedEnd, true);
assert.equal(finalOnly.limited, true);
const found = store.search(record.outputId, "ws_a", "middle");
assert.deepEqual(found.matches, [{ line: 2, text: "middle" }]);
assert.throws(
  () => store.get(record.outputId, "ws_b"),
  /does not belong/,
);
assert.throws(() => store.get("../etc/passwd", "ws_a"), /Invalid outputId/);
assert.throws(
  () => store.importPiBashOutput("ws_a", "/etc/passwd"),
  /outside the process temporary directory/,
);

const target = piFixture("target");
const symlink = join(
  tmpdir(),
  `pi-bash-${randomBytes(8).toString("hex")}.log`,
);
symlinkSync(target, symlink);
assert.throws(
  () => store.importPiBashOutput("ws_a", symlink),
  /regular file/,
);

const hardLinkedSource = piFixture("hard linked");
const hardLink = join(
  tmpdir(),
  `pi-bash-${randomBytes(8).toString("hex")}.log`,
);
linkSync(hardLinkedSource, hardLink);
assert.throws(
  () => store.importPiBashOutput("ws_a", hardLinkedSource),
  /permissions are not private/,
);

const permissive = piFixture("visible");
chmodSync(permissive, 0o644);
assert.throws(
  () => store.importPiBashOutput("ws_a", permissive),
  /permissions are not private/,
);

const replaced = store.importPiBashOutput("ws_a", piFixture("private"));
rmSync(store.logPath(replaced.outputId));
symlinkSync("/etc/passwd", store.logPath(replaced.outputId));
assert.throws(
  () => store.get(replaced.outputId, "ws_a"),
  /regular file/,
);

const manyLines = piFixture(
  Array.from({ length: 5_000 }, (_, index) => `LINE_${index + 1}`).join("\n"),
);
const many = store.importPiBashOutput("ws_a", manyLines);
const preview = store.preview(many);
assert.ok(preview.bytes <= DEFAULT_OUTPUT_PREVIEW_BYTES);
assert.deepEqual(preview.ranges.map((range) => range.kind), ["head", "tail"]);
assert.ok(preview.text.includes("DevSpace bounded preview"));

const lineDense = store.importPiBashOutput(
  "ws_a",
  piFixture("\n".repeat(5_000)),
);
const lineDensePreview = store.preview(lineDense);
assert.ok(lineDensePreview.bytes <= DEFAULT_OUTPUT_PREVIEW_BYTES);
assert.ok(lineDensePreview.lines <= DEFAULT_OUTPUT_PREVIEW_LINES + 2);
assert.ok(lineDensePreview.bytes < lineDense.bytes);
assert.deepEqual(
  lineDensePreview.ranges.map((range) => range.kind),
  ["head", "tail"],
);

const range = store.readLines(many.outputId, "ws_a");
assert.equal(range.returnedLines, DEFAULT_RETRIEVAL_LINES);
assert.ok(range.returnedBytes <= DEFAULT_RETRIEVAL_BYTES);
assert.equal(range.complete, false);
assert.equal(range.limited, true);
const hardRange = store.readLines(
  many.outputId,
  "ws_a",
  1,
  MAX_RETRIEVAL_LINES,
  MAX_RETRIEVAL_BYTES,
);
assert.equal(hardRange.returnedLines, MAX_RETRIEVAL_LINES);
assert.ok(hardRange.returnedBytes <= MAX_RETRIEVAL_BYTES);
assert.throws(
  () => store.readLines(many.outputId, "ws_a", 1, MAX_RETRIEVAL_LINES + 1),
  /cannot exceed/,
);
assert.throws(
  () => store.readLines(
    many.outputId,
    "ws_a",
    1,
    MAX_RETRIEVAL_LINES,
    MAX_RETRIEVAL_BYTES + 1,
  ),
  /cannot exceed/,
);

const bytes = store.readBytes(many.outputId, "ws_a");
assert.ok(bytes.returnedBytes <= DEFAULT_RETRIEVAL_BYTES);
assert.equal(bytes.startByte, 0);
assert.equal(bytes.nextByte, DEFAULT_RETRIEVAL_BYTES);
const hardBytes = store.readBytes(
  many.outputId,
  "ws_a",
  0,
  MAX_RETRIEVAL_BYTES,
);
assert.equal(hardBytes.returnedBytes, MAX_RETRIEVAL_BYTES);
assert.throws(
  () => store.readBytes(
    many.outputId,
    "ws_a",
    0,
    MAX_RETRIEVAL_BYTES + 1,
  ),
  /cannot exceed/,
);

const defaultSearch = store.search(many.outputId, "ws_a", "LINE_");
assert.equal(defaultSearch.matches.length, DEFAULT_SEARCH_MATCHES);
assert.ok(defaultSearch.returnedBytes <= DEFAULT_SEARCH_BYTES);
assert.equal(defaultSearch.limited, true);
const hardSearch = store.search(
  many.outputId,
  "ws_a",
  "LINE_",
  MAX_SEARCH_MATCHES,
  MAX_RETRIEVAL_BYTES,
);
assert.equal(hardSearch.matches.length, MAX_SEARCH_MATCHES);
assert.ok(hardSearch.returnedBytes <= MAX_RETRIEVAL_BYTES);
assert.throws(
  () => store.search(
    many.outputId,
    "ws_a",
    "LINE_",
    MAX_SEARCH_MATCHES + 1,
  ),
  /cannot exceed/,
);
assert.throws(
  () => store.search(
    many.outputId,
    "ws_a",
    "LINE_",
    MAX_SEARCH_MATCHES,
    MAX_RETRIEVAL_BYTES + 1,
  ),
  /cannot exceed/,
);
const unicode = store.importPiBashOutput(
  "ws_a",
  piFixture("🙂🙂END"),
);
const aligned = store.readBytes(unicode.outputId, "ws_a", 1, 4);
assert.equal(aligned.startByte, 4);
assert.equal(aligned.text, "🙂");
assert.equal(aligned.nextByte, 8);

const quotaStore = new OutputStore({
  root: mkdtempSync(join(tmpdir(), "devspace-output-quota-")),
  maxStoredBytes: 5,
  maxTotalBytes: 5,
});
const capped = quotaStore.importPiBashOutput("ws_a", piFixture("123456789"));
assert.equal(capped.bytes, 9);
assert.equal(capped.storedBytes, 5);
assert.equal(capped.storedComplete, false);

const unavailablePath = join(
  tmpdir(),
  `pi-bash-${randomBytes(8).toString("hex")}.log`,
);
const unavailable = captureBashOutput(store, "ws_a", {
  content: [{
    type: "text",
    text: `TAIL_ONLY\n\n[Full output: ${unavailablePath}]`,
  }],
  details: {
    fullOutputPath: unavailablePath,
    truncation: {
      truncated: true,
      truncatedBy: "bytes",
      content: "TAIL_ONLY",
      totalBytes: 99_999,
      totalLines: 5_000,
      outputBytes: 9,
      outputLines: 1,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxBytes: 51_200,
      maxLines: 2_000,
    },
  },
});
assert.equal(unavailable.metadata?.outputStoredCompletely, false);
assert.equal(unavailable.metadata?.outputBytes, 99_999);
assert.equal(unavailable.metadata?.outputLines, 5_000);
assert.equal(unavailable.metadata?.retrievalAvailable, false);
assert.deepEqual(unavailable.metadata?.previewRanges, []);
assert.doesNotMatch(
  unavailable.response.content[0]?.type === "text"
    ? unavailable.response.content[0].text
    : "",
  /pi-bash-/,
);

let mutableNow = new Date("2026-07-27T00:00:00.000Z");
const expiringStore = new OutputStore({
  root: mkdtempSync(join(tmpdir(), "devspace-output-expiring-")),
  now: () => mutableNow,
  retentionMs: 1_000,
});
const expiring = expiringStore.importPiBashOutput("ws_a", piFixture("expires"));
mutableNow = new Date("2026-07-27T00:00:02.000Z");
assert.throws(() => expiringStore.get(expiring.outputId, "ws_a"), /expired/);
assert.equal(existsSync(expiringStore.logPath(expiring.outputId)), false);
assert.equal(existsSync(expiringStore.metadataPath(expiring.outputId)), false);
assert.equal(
  lstatSync(expiringStore.root).isDirectory(),
  true,
);


const lazy = store.createProcessCapture("ws_a");
assert.equal(lazy.snapshot(), undefined);
lazy.append("A".repeat(12000) + " NEEDLE " + "B".repeat(12000) + "\n");
const long = lazy.snapshot()!;
const hit = store.search(long.outputId, "ws_a", "NEEDLE");
assert.equal(hit.matches.length, 1);
assert.match(hit.matches[0]!.text, /^NEEDLE/);
assert.equal(hit.matches[0]!.shortened, true);
const blocked = store.readLines(long.outputId, "ws_a", 1, 1, 100);
assert.equal(blocked.lineExceedsBudget, true);
assert.equal(blocked.nextLine, undefined);
assert.equal(blocked.nextByte, 0);
assert.equal(store.readLines(long.outputId, "ws_a", 999).startLine, 2);
assert.equal(store.readBytes(long.outputId, "ws_a", 999999).startByte, long.bytes);
assert.ok(store.preview(long, 4).bytes <= 4);
lazy.finish();


const recoveryRoot = mkdtempSync(join(tmpdir(), "devspace-recovery-"));
const recoveryClock = new Date(Date.now() + 48 * 60 * 60 * 1000);
const orphanId = "out_" + "a".repeat(32);
const activeId = "out_" + "b".repeat(32);
const orphan = join(recoveryRoot, orphanId + ".log");
const active = join(recoveryRoot, activeId + ".log");
const temporary = join(recoveryRoot, orphanId + ".json.2147483647.abcdef123456");
for (const path of [orphan, active, temporary]) {
  writeFileSync(path, "fixture", { mode: 0o600 });
  utimesSync(path, new Date(0), new Date(0));
}
writeFileSync(join(recoveryRoot, activeId + ".owner." + process.pid), "");
const recovered = new OutputStore({ root: recoveryRoot, now: () => recoveryClock });
assert.equal(existsSync(orphan), false);
assert.equal(existsSync(temporary), false);
assert.equal(existsSync(active), true);
const capture = recovered.createProcessCapture("ws_a");
capture.append("still active");
const captured = capture.snapshot()!;
new OutputStore({ root: recoveryRoot, now: () => recoveryClock });
assert.equal(recovered.get(captured.outputId, "ws_a").storedComplete, true);
capture.finish();


// Two handles in one process share a single quota; another process cannot acquire it.
const sharedRoot = mkdtempSync(join(tmpdir(), "devspace-shared-quota-"));
const first = new OutputStore({ root: sharedRoot, maxTotalBytes: 10 });
const second = new OutputStore({ root: sharedRoot, maxTotalBytes: 10 });
const a = first.createProcessCapture("ws_a");
const b = second.createProcessCapture("ws_b");
a.append("12345678");
b.append("abcdef");
assert.equal(a.snapshot()!.storedBytes, 8);
assert.equal(b.snapshot()!.storedBytes, 2);
assert.throws(() => new OutputStore({ root: sharedRoot, maxTotalBytes: 11 }), /different quota/);
const probe = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
  'import { OutputStore } from "./src/output-store.ts"; new OutputStore({root: process.argv[1]});',
  sharedRoot], { encoding: "utf8" });
assert.notEqual(probe.status, 0);
assert.match(probe.stderr, /already owned or cannot be locked/);
a.finish();
b.finish();
const restartRoot = mkdtempSync(join(tmpdir(), "devspace-restart-quota-"));
const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
  'import { OutputStore } from "./src/output-store.ts"; const s = new OutputStore({root: process.argv[1], maxTotalBytes: 10}); const c = s.createProcessCapture("ws_a"); c.append("12345678"); process.exit(0);',
  restartRoot], { encoding: "utf8" });
assert.equal(child.status, 0, child.stderr);
const restarted = new OutputStore({ root: restartRoot, maxTotalBytes: 10 });
const after = restarted.createProcessCapture("ws_a");
after.append("abcdef");
assert.equal(after.snapshot()!.storedBytes, 2);
after.finish();


const boundaryCapture = store.createProcessCapture("ws_a");
boundaryCapture.append("x".repeat(65534) + "NEEDLE tail\n");
boundaryCapture.append("NEE\nDLE\nNEEDLE second\n");
boundaryCapture.append("z".repeat(65536) + "NEEDLE final");
const boundaryRecord = boundaryCapture.snapshot()!;
const boundaryHits = store.search(boundaryRecord.outputId, "ws_a", "NEEDLE");
assert.deepEqual(boundaryHits.matches.map(m => m.line), [1, 4, 5]);
assert.equal(boundaryHits.matches[0]!.matchByte, 65534);
assert.match(boundaryHits.matches[0]!.text, /^NEEDLE/);
assert.match(boundaryHits.matches[2]!.text, /^NEEDLE final/);
assert.equal(store.search(boundaryRecord.outputId, "ws_a", "missing").matches.length, 0);
assert.equal(store.search(boundaryRecord.outputId, "ws_a", "NEEDLE", 1).limited, true);
boundaryCapture.finish();


const binaryCapture = store.createProcessCapture("ws_a");
const binary = Buffer.from([255, 254, 0, 128, 65, 10, 255]);
binaryCapture.append(binary);
const binaryRecord = binaryCapture.snapshot()!;
const binaryFirst = store.readBytes(binaryRecord.outputId, "ws_a", 0, 4, "base64");
assert.equal(binaryFirst.returnedBytes, 3);
assert.equal(binaryFirst.text.length, 4);
assert.equal(binaryFirst.nextByte, 3);
const binaryRest = store.readBytes(binaryRecord.outputId, "ws_a", 3, 8, "base64");
assert.deepEqual(Buffer.concat([Buffer.from(binaryFirst.text, "base64"), Buffer.from(binaryRest.text, "base64")]), binary);
assert.equal(binaryRest.reachedEnd, true);
binaryCapture.finish();
