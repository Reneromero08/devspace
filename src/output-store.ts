import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const DEFAULT_OUTPUT_RETENTION_HOURS = 24;
export const DEFAULT_MAX_STORED_OUTPUT_BYTES = 100 * 1024 * 1024;

export type StoredOutputStatus = "running" | "complete" | "aborted";

export interface StoredOutputRecord {
  schemaVersion: "devspace.output.v1";
  outputId: string;
  workspaceId: string;
  source: string;
  createdAt: string;
  expiresAt: string;
  status: StoredOutputStatus;
  characters: number;
  bytes: number;
  lines: number;
  sha256?: string;
  storedBytes: number;
  storedComplete: boolean;
}

export interface OutputChunk {
  record: StoredOutputRecord;
  text: string;
  offset: number;
  returnedCharacters: number;
  nextOffset: number;
  complete: boolean;
}

interface OutputStoreOptions {
  root: string;
  retentionHours?: number;
  maxStoredOutputBytes?: number;
  now?: () => Date;
}

function characterLength(value: string): number {
  return Array.from(value).length;
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let bytes = 0;
  const selected: string[] = [];
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    selected.push(character);
    bytes += characterBytes;
  }
  return selected.join("");
}

function validateOutputId(outputId: string): void {
  if (!/^out_[0-9a-f-]{36}$/.test(outputId)) {
    throw new Error("Invalid outputId.");
  }
}

function utf8CharacterByteLength(leadByte: number): number {
  if (leadByte <= 0x7f) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  throw new Error("Stored output contains invalid UTF-8.");
}

function validateUtf8Character(buffer: Buffer, offset: number, length: number): void {
  for (let index = 1; index < length; index += 1) {
    if ((buffer[offset + index] & 0xc0) !== 0x80) {
      throw new Error("Stored output contains invalid UTF-8.");
    }
  }
}

export class OutputStore {
  readonly root: string;
  readonly retentionHours: number;
  readonly maxStoredOutputBytes: number;
  private readonly clock: () => Date;
  private readonly characterByteOffsets = new Map<
    string,
    Map<number, number>
  >();

  constructor(options: OutputStoreOptions) {
    this.root = options.root;
    this.retentionHours = options.retentionHours ?? DEFAULT_OUTPUT_RETENTION_HOURS;
    this.maxStoredOutputBytes =
      options.maxStoredOutputBytes ?? DEFAULT_MAX_STORED_OUTPUT_BYTES;
    this.clock = options.now ?? (() => new Date());
    mkdirSync(this.root, { recursive: true });
    this.cleanupExpired();
  }

  createWriter(workspaceId: string, source: string): OutputWriter {
    this.cleanupExpired();
    return new OutputWriter(this, workspaceId, source);
  }

  storeText(workspaceId: string, source: string, text: string): StoredOutputRecord {
    const writer = this.createWriter(workspaceId, source);
    writer.append(text);
    return writer.finalize("complete");
  }

  async storeFile(
    workspaceId: string,
    source: string,
    filePath: string,
  ): Promise<StoredOutputRecord> {
    if (!existsSync(filePath)) throw new Error(`Output file does not exist: ${filePath}`);
    const writer = this.createWriter(workspaceId, source);
    const stream = createReadStream(filePath, { encoding: "utf8" });
    try {
      for await (const chunk of stream) writer.append(String(chunk));
      return writer.finalize("complete");
    } catch (error) {
      writer.finalize("aborted");
      throw error;
    }
  }

  get(outputId: string, workspaceId: string): StoredOutputRecord {
    validateOutputId(outputId);
    const record = this.readRecord(outputId);
    if (record.workspaceId !== workspaceId) {
      throw new Error(`Output ${outputId} does not belong to workspace ${workspaceId}.`);
    }
    if (new Date(record.expiresAt).getTime() <= this.now().getTime()) {
      this.remove(outputId);
      throw new Error(`Output ${outputId} has expired.`);
    }
    return record;
  }

  readChunk(
    outputId: string,
    workspaceId: string,
    offset: number,
    limit: number,
  ): OutputChunk {
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error("Output offset must be a non-negative integer.");
    }
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("Output limit must be a positive integer.");
    }
    const record = this.get(outputId, workspaceId);
    const chunk = this.readStoredCharacterChunk(record, offset, limit);
    return {
      record,
      text: chunk.text,
      offset,
      returnedCharacters: chunk.returnedCharacters,
      nextOffset: chunk.nextOffset,
      complete:
        record.status !== "running" &&
        chunk.endByteOffset >= record.storedBytes,
    };
  }

  readAll(outputId: string, workspaceId: string): string | undefined {
    const record = this.get(outputId, workspaceId);
    if (!record.storedComplete || record.status === "running") return undefined;
    return readFileSync(this.logPath(outputId), "utf8");
  }

  cleanupExpired(): void {
    const now = this.now().getTime();
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith(".json")) continue;
      const path = join(this.root, name);
      try {
        const record = JSON.parse(readFileSync(path, "utf8")) as StoredOutputRecord;
        if (new Date(record.expiresAt).getTime() <= now) this.remove(record.outputId);
      } catch {
        rmSync(path, { force: true });
        const outputId = name.slice(0, -".json".length);
        if (/^out_[0-9a-f-]{36}$/.test(outputId)) {
          rmSync(this.logPath(outputId), { force: true });
        }
      }
    }
  }

  metadataPath(outputId: string): string {
    return join(this.root, `${outputId}.json`);
  }

  logPath(outputId: string): string {
    return join(this.root, `${outputId}.log`);
  }

  writeRecord(record: StoredOutputRecord): void {
    const target = this.metadataPath(record.outputId);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", "utf8");
    renameSync(temporary, target);
  }

  expiration(createdAt: Date): Date {
    return new Date(createdAt.getTime() + this.retentionHours * 60 * 60 * 1000);
  }

  now(): Date {
    return this.clock();
  }

  private readStoredCharacterChunk(
    record: StoredOutputRecord,
    requestedOffset: number,
    limit: number,
  ): {
    text: string;
    returnedCharacters: number;
    nextOffset: number;
    endByteOffset: number;
  } {
    const offsets = this.characterByteOffsets.get(record.outputId) ?? new Map([
      [0, 0],
    ]);
    this.characterByteOffsets.set(record.outputId, offsets);

    let startingCharacterOffset = 0;
    let startingByteOffset = 0;
    const exactByteOffset = offsets.get(requestedOffset);
    if (exactByteOffset !== undefined) {
      startingCharacterOffset = requestedOffset;
      startingByteOffset = exactByteOffset;
    } else {
      for (const [characterOffset, byteOffset] of offsets) {
        if (
          characterOffset <= requestedOffset &&
          characterOffset > startingCharacterOffset
        ) {
          startingCharacterOffset = characterOffset;
          startingByteOffset = byteOffset;
        }
      }
    }

    const fileDescriptor = openSync(this.logPath(record.outputId), "r");
    const buffer = Buffer.allocUnsafe(64 * 1024 + 4);
    let bufferOffset = 0;
    let bufferLength = 0;
    let readPosition = startingByteOffset;
    let consumedByteOffset = startingByteOffset;
    let characterOffset = startingCharacterOffset;
    const outputCharacters: string[] = [];

    const ensureBytes = (minimum: number): boolean => {
      if (bufferLength - bufferOffset >= minimum) return true;
      const remaining = bufferLength - bufferOffset;
      if (remaining > 0) {
        buffer.copy(buffer, 0, bufferOffset, bufferLength);
      }
      bufferOffset = 0;
      bufferLength = remaining;

      while (
        bufferLength < minimum &&
        readPosition < record.storedBytes
      ) {
        const availableCapacity = buffer.length - bufferLength;
        const requestedBytes = Math.min(
          64 * 1024,
          availableCapacity,
          record.storedBytes - readPosition,
        );
        const bytesRead = readSync(
          fileDescriptor,
          buffer,
          bufferLength,
          requestedBytes,
          readPosition,
        );
        if (bytesRead <= 0) {
          throw new Error(
            "Stored output log is shorter than its metadata record.",
          );
        }
        bufferLength += bytesRead;
        readPosition += bytesRead;
      }
      return bufferLength - bufferOffset >= minimum;
    };

    const consumeCharacter = (): string | undefined => {
      if (!ensureBytes(1)) return undefined;
      const byteLength = utf8CharacterByteLength(buffer[bufferOffset]);
      if (!ensureBytes(byteLength)) {
        throw new Error("Stored output ends with incomplete UTF-8.");
      }
      validateUtf8Character(buffer, bufferOffset, byteLength);
      const character = buffer.toString(
        "utf8",
        bufferOffset,
        bufferOffset + byteLength,
      );
      bufferOffset += byteLength;
      consumedByteOffset += byteLength;
      characterOffset += 1;
      return character;
    };

    try {
      while (characterOffset < requestedOffset) {
        if (consumeCharacter() === undefined) break;
      }
      if (characterOffset === requestedOffset) {
        offsets.set(characterOffset, consumedByteOffset);
      }

      while (
        characterOffset >= requestedOffset &&
        outputCharacters.length < limit
      ) {
        const character = consumeCharacter();
        if (character === undefined) break;
        outputCharacters.push(character);
      }
      offsets.set(characterOffset, consumedByteOffset);
    } finally {
      closeSync(fileDescriptor);
    }

    return {
      text: outputCharacters.join(""),
      returnedCharacters: outputCharacters.length,
      nextOffset:
        characterOffset < requestedOffset
          ? requestedOffset
          : characterOffset,
      endByteOffset: consumedByteOffset,
    };
  }

  private readRecord(outputId: string): StoredOutputRecord {
    const path = this.metadataPath(outputId);
    if (!existsSync(path)) throw new Error(`Unknown outputId: ${outputId}`);
    return JSON.parse(readFileSync(path, "utf8")) as StoredOutputRecord;
  }

  private remove(outputId: string): void {
    validateOutputId(outputId);
    this.characterByteOffsets.delete(outputId);
    rmSync(this.metadataPath(outputId), { force: true });
    rmSync(this.logPath(outputId), { force: true });
  }
}

export class OutputWriter {
  readonly outputId = `out_${randomUUID()}`;
  private readonly createdAt: Date;
  private readonly fileDescriptor: number;
  private readonly hash = createHash("sha256");
  private characters = 0;
  private bytes = 0;
  private newlines = 0;
  private endsWithNewline = false;
  private storedBytes = 0;
  private storedComplete = true;
  private finalRecord?: StoredOutputRecord;

  constructor(
    private readonly store: OutputStore,
    readonly workspaceId: string,
    readonly source: string,
  ) {
    this.createdAt = store.now();
    this.fileDescriptor = openSync(store.logPath(this.outputId), "wx");
    this.store.writeRecord(this.record("running"));
  }

  append(text: string): void {
    if (this.finalRecord) throw new Error("Cannot append to finalized output.");
    if (!text) return;
    const buffer = Buffer.from(text, "utf8");
    this.hash.update(buffer);
    this.characters += characterLength(text);
    this.bytes += buffer.length;
    this.newlines += (text.match(/\n/g) ?? []).length;
    this.endsWithNewline = text.endsWith("\n");

    const remaining = this.store.maxStoredOutputBytes - this.storedBytes;
    if (remaining <= 0) {
      this.storedComplete = false;
      return;
    }
    const stored = utf8Prefix(text, remaining);
    if (stored !== text) this.storedComplete = false;
    if (stored) {
      const storedBuffer = Buffer.from(stored, "utf8");
      writeSync(this.fileDescriptor, storedBuffer);
      this.storedBytes += storedBuffer.length;
    }
  }

  finalize(status: Exclude<StoredOutputStatus, "running">): StoredOutputRecord {
    if (this.finalRecord) return this.finalRecord;
    closeSync(this.fileDescriptor);
    this.finalRecord = this.record(status);
    this.store.writeRecord(this.finalRecord);
    return this.finalRecord;
  }

  snapshot(): StoredOutputRecord {
    if (this.finalRecord) return this.finalRecord;
    const record = this.record("running");
    this.store.writeRecord(record);
    return record;
  }

  private record(status: StoredOutputStatus): StoredOutputRecord {
    const lines = this.characters === 0
      ? 0
      : this.newlines + (this.endsWithNewline ? 0 : 1);
    return {
      schemaVersion: "devspace.output.v1",
      outputId: this.outputId,
      workspaceId: this.workspaceId,
      source: this.source,
      createdAt: this.createdAt.toISOString(),
      expiresAt: this.store.expiration(this.createdAt).toISOString(),
      status,
      characters: this.characters,
      bytes: this.bytes,
      lines,
      sha256: status === "running" ? undefined : this.hash.copy().digest("hex"),
      storedBytes: this.storedBytes,
      storedComplete: this.storedComplete,
    };
  }
}
