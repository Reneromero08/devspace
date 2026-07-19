import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { OutputStore } from "./output-store.js";

const root = mkdtempSync(join(tmpdir(), "devspace-output-store-test-"));
const now = new Date("2026-07-19T00:00:00.000Z");
const store = new OutputStore({
  root,
  retentionHours: 1,
  maxStoredOutputBytes: 1024,
  now: () => now,
});

const text = "BEGIN\n" + "🙂".repeat(100) + "\nEND\n";
const record = store.storeText("ws_test", "bash", text);
assert.equal(record.status, "complete");
assert.equal(record.storedComplete, true);
assert.equal(record.characters, Array.from(text).length);
assert.equal(record.bytes, Buffer.byteLength(text));
assert.equal(record.lines, 3);
assert.equal(record.sha256, createHash("sha256").update(text).digest("hex"));
assert.equal(readFileSync(store.logPath(record.outputId), "utf8"), text);

const first = store.readChunk(record.outputId, "ws_test", 0, 20);
assert.equal(first.offset, 0);
assert.equal(first.returnedCharacters, 20);
assert.equal(first.complete, false);
const second = store.readChunk(record.outputId, "ws_test", first.nextOffset, 500);
assert.equal(first.text + second.text, text);
assert.equal(second.complete, true);
assert.equal(store.readAll(record.outputId, "ws_test"), text);
assert.throws(
  () => store.get(record.outputId, "ws_other"),
  /does not belong to workspace/,
);
assert.throws(() => store.get("../escape", "ws_test"), /Invalid outputId/);

const largeStore = new OutputStore({
  root: mkdtempSync(join(tmpdir(), "devspace-output-cap-test-")),
  retentionHours: 1,
  maxStoredOutputBytes: 10,
  now: () => now,
});
const capped = largeStore.storeText("ws_test", "bash", "🙂🙂🙂🙂");
assert.equal(capped.bytes, 16);
assert.equal(capped.storedBytes, 8);
assert.equal(capped.storedComplete, false);
assert.equal(largeStore.readAll(capped.outputId, "ws_test"), undefined);
const cappedChunk = largeStore.readChunk(capped.outputId, "ws_test", 0, 20);
assert.equal(cappedChunk.text, "🙂🙂");
assert.equal(cappedChunk.returnedCharacters, 2);
assert.equal(cappedChunk.nextOffset, 2);
assert.equal(cappedChunk.complete, true);
const cappedEnd = largeStore.readChunk(
  capped.outputId,
  "ws_test",
  cappedChunk.nextOffset,
  20,
);
assert.equal(cappedEnd.text, "");
assert.equal(cappedEnd.complete, true);

const filePath = join(root, "source.log");
writeFileSync(filePath, "FILE_BEGIN\n" + "x".repeat(100) + "\nFILE_END", "utf8");
const fileRecord = await store.storeFile("ws_test", "bash", filePath);
assert.equal(fileRecord.storedComplete, true);
assert.equal(store.readAll(fileRecord.outputId, "ws_test"), readFileSync(filePath, "utf8"));

const writer = store.createWriter("ws_process", "exec_command");
writer.append("one\n");
writer.append("two");
const running = writer.snapshot();
assert.equal(running.status, "running");
const runningChunk = store.readChunk(
  running.outputId,
  "ws_process",
  0,
  100,
);
assert.equal(runningChunk.text, "one\ntwo");
assert.equal(runningChunk.complete, false);
const finalized = writer.finalize("complete");
assert.equal(finalized.status, "complete");
assert.equal(finalized.lines, 2);
assert.equal(store.readAll(finalized.outputId, "ws_process"), "one\ntwo");

const corrupt = store.storeText("ws_corrupt", "bash", "metadata-is-longer");
writeFileSync(store.logPath(corrupt.outputId), "short", "utf8");
assert.throws(
  () => store.readChunk(corrupt.outputId, "ws_corrupt", 0, 100),
  /shorter than its metadata record/,
);

let mutableNow = new Date("2026-07-19T00:00:00.000Z");
const expiringStore = new OutputStore({
  root: mkdtempSync(join(tmpdir(), "devspace-output-expiry-test-")),
  retentionHours: 1,
  now: () => mutableNow,
});
const expiring = expiringStore.storeText("ws_test", "bash", "expires");
assert.equal(expiringStore.get(expiring.outputId, "ws_test").status, "complete");
mutableNow = new Date("2026-07-19T01:00:01.000Z");
assert.throws(
  () => expiringStore.get(expiring.outputId, "ws_test"),
  /has expired/,
);
