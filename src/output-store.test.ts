import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_RETRIEVAL_BYTES,
  MAX_RETRIEVAL_LINES,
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
const range = store.readLines(many.outputId, "ws_a", 1, 1_000);
assert.ok(range.returnedLines <= MAX_RETRIEVAL_LINES);
assert.ok(range.returnedBytes <= MAX_RETRIEVAL_BYTES);
assert.equal(range.complete, false);
const bytes = store.readBytes(many.outputId, "ws_a", 0, 1_000_000);
assert.ok(bytes.returnedBytes <= MAX_RETRIEVAL_BYTES);
assert.equal(bytes.startByte, 0);
assert.equal(bytes.nextByte, MAX_RETRIEVAL_BYTES);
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
