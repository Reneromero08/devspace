import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutputModeStore } from "./output-mode-store.js";

{
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-output-mode-default-"));
  const store = new OutputModeStore(stateDir, "auto");
  assert.deepEqual(store.get(), {
    mode: "auto",
    source: "configured",
    filePath: join(stateDir, "output-mode.json"),
  });
}

{
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-output-mode-persist-"));
  const first = new OutputModeStore(stateDir, "auto");
  const changed = first.set("full");
  assert.equal(changed.mode, "full");
  assert.equal(changed.source, "persistent");
  assert.equal(typeof changed.updatedAt, "string");

  const onDisk = JSON.parse(readFileSync(changed.filePath, "utf8")) as {
    mode: string;
    updatedAt: string;
  };
  assert.equal(onDisk.mode, "full");
  assert.equal(onDisk.updatedAt, changed.updatedAt);

  const replaced = first.set("preview");
  assert.equal(replaced.mode, "preview");
  assert.equal(
    readdirSync(stateDir).some((name) => name.endsWith(".tmp")),
    false,
  );

  const restarted = new OutputModeStore(stateDir, "metadata");
  assert.equal(restarted.get().mode, "preview");
  assert.equal(restarted.get().source, "persistent");
}

{
  const stateDir = mkdtempSync(join(tmpdir(), "devspace-output-mode-invalid-"));
  writeFileSync(join(stateDir, "output-mode.json"), '{"mode":"wild","updatedAt":"now"}\n');
  assert.throws(
    () => new OutputModeStore(stateDir, "auto"),
    /Invalid output mode: wild/,
  );
}
