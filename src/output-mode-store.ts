import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { OutputMode } from "./tool-output.js";

const OUTPUT_MODES = new Set<OutputMode>([
  "auto",
  "full",
  "preview",
  "metadata",
]);

interface StoredOutputMode {
  mode: OutputMode;
  updatedAt: string;
}

export interface OutputModeSnapshot {
  mode: OutputMode;
  source: "configured" | "persistent";
  updatedAt?: string;
  filePath: string;
}

export class OutputModeStore {
  readonly filePath: string;
  private snapshotValue: OutputModeSnapshot;

  constructor(stateDir: string, configuredMode: OutputMode) {
    this.filePath = join(stateDir, "output-mode.json");
    const stored = this.readStored();
    this.snapshotValue = stored
      ? {
          mode: stored.mode,
          source: "persistent",
          updatedAt: stored.updatedAt,
          filePath: this.filePath,
        }
      : {
          mode: configuredMode,
          source: "configured",
          filePath: this.filePath,
        };
  }

  get(): OutputModeSnapshot {
    return { ...this.snapshotValue };
  }

  set(mode: OutputMode): OutputModeSnapshot {
    assertOutputMode(mode);
    const updatedAt = new Date().toISOString();
    const record: StoredOutputMode = { mode, updatedAt };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(temporary, this.filePath);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    this.snapshotValue = {
      mode,
      source: "persistent",
      updatedAt,
      filePath: this.filePath,
    };
    return this.get();
  }

  private readStored(): StoredOutputMode | undefined {
    if (!existsSync(this.filePath)) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to read ${this.filePath}: ${reason}`);
    }
    if (!value || typeof value !== "object") {
      throw new Error(`Invalid output mode state in ${this.filePath}.`);
    }
    const candidate = value as Partial<StoredOutputMode>;
    assertOutputMode(candidate.mode);
    if (typeof candidate.updatedAt !== "string" || candidate.updatedAt.length === 0) {
      throw new Error(`Invalid output mode timestamp in ${this.filePath}.`);
    }
    return {
      mode: candidate.mode,
      updatedAt: candidate.updatedAt,
    };
  }
}

function assertOutputMode(value: unknown): asserts value is OutputMode {
  if (typeof value !== "string" || !OUTPUT_MODES.has(value as OutputMode)) {
    throw new Error(`Invalid output mode: ${String(value)}.`);
  }
}
