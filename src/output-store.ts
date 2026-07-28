import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const OUTPUT_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const MAX_STORED_OUTPUT_BYTES = 100 * 1024 * 1024;
export const MAX_TOTAL_OUTPUT_BYTES = 500 * 1024 * 1024;
export const MAX_RETRIEVAL_BYTES = 32 * 1024;
export const MAX_RETRIEVAL_LINES = 200;
export const MAX_SEARCH_MATCHES = 50;
const OUTPUT_ID_PATTERN = /^out_[A-Za-z0-9_-]{32}$/;
const PI_BASH_NAME_PATTERN = /^pi-bash-[0-9a-f]{16}\.log$/;

export interface StoredOutputRecord {
  schemaVersion: "devspace.output.v1";
  outputId: string;
  workspaceId: string;
  createdAt: string;
  expiresAt: string;
  status: "complete";
  bytes: number;
  lines: number;
  sha256: string;
  storedBytes: number;
  storedComplete: boolean;
  streamsMerged: true;
}

export interface OutputLineRange {
  record: StoredOutputRecord;
  text: string;
  startLine: number;
  endLine: number;
  returnedLines: number;
  returnedBytes: number;
  nextLine?: number;
  complete: boolean;
}

export interface OutputByteRange {
  record: StoredOutputRecord;
  text: string;
  startByte: number;
  endByte: number;
  returnedBytes: number;
  nextByte?: number;
  complete: boolean;
}

export interface OutputSearchMatch {
  line: number;
  text: string;
}

export interface OutputSearchResult {
  record: StoredOutputRecord;
  query: string;
  matches: OutputSearchMatch[];
  returnedBytes: number;
  limited: boolean;
}

interface OutputStoreOptions {
  root: string;
  now?: () => Date;
  retentionMs?: number;
  maxStoredBytes?: number;
  maxTotalBytes?: number;
}

function validateOutputId(outputId: string): void {
  if (!OUTPUT_ID_PATTERN.test(outputId)) {
    throw new Error("Invalid outputId.");
  }
}

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function utf8SequenceLength(leadByte: number | undefined): number {
  if (leadByte === undefined || leadByte <= 0x7f) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 1;
}

function privateRegularFile(path: string): Buffer {
  const descriptor = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile()) throw new Error("Stored output is not a regular file.");
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function writePrivateFile(path: string, value: string | Buffer): void {
  const descriptor = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    writeAll(descriptor, typeof value === "string" ? Buffer.from(value) : value);
  } finally {
    closeSync(descriptor);
  }
}

function writeAll(descriptor: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(
      descriptor,
      buffer,
      offset,
      buffer.length - offset,
    );
    if (written <= 0) throw new Error("Failed to persist stored output.");
    offset += written;
  }
}

export class OutputStore {
  readonly root: string;
  private readonly clock: () => Date;
  private readonly retentionMs: number;
  private readonly maxStoredBytes: number;
  private readonly maxTotalBytes: number;

  constructor(options: OutputStoreOptions) {
    this.root = resolve(options.root);
    this.clock = options.now ?? (() => new Date());
    this.retentionMs = options.retentionMs ?? OUTPUT_RETENTION_MS;
    this.maxStoredBytes = options.maxStoredBytes ?? MAX_STORED_OUTPUT_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_OUTPUT_BYTES;
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const rootMetadata = lstatSync(this.root);
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
      throw new Error("Output store root must be a real directory.");
    }
    chmodSync(this.root, 0o700);
    this.cleanupExpired();
  }

  importPiBashOutput(
    workspaceId: string,
    piOutputPath: string,
  ): StoredOutputRecord {
    this.cleanupExpired();
    const sourceDescriptor = this.openVerifiedPiOutput(piOutputPath);
    try {
      const sourceMetadata = fstatSync(sourceDescriptor);
      const outputId = `out_${randomBytes(24).toString("base64url")}`;
      const capacity = Math.max(
        0,
        Math.min(
          this.maxStoredBytes,
          this.maxTotalBytes - this.currentStoredBytes(),
        ),
      );
      const targetPath = this.logPath(outputId);
      const targetDescriptor = openSync(
        targetPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let bytes = 0;
      let storedBytes = 0;
      let newlines = 0;
      let lastByte: number | undefined;
      try {
        while (bytes < sourceMetadata.size) {
          const bytesRead = readSync(
            sourceDescriptor,
            buffer,
            0,
            Math.min(buffer.length, sourceMetadata.size - bytes),
            bytes,
          );
          if (bytesRead <= 0) {
            throw new Error("Pi output became shorter while it was being captured.");
          }
          const chunk = buffer.subarray(0, bytesRead);
          hash.update(chunk);
          for (const byte of chunk) {
            if (byte === 0x0a) newlines += 1;
          }
          lastByte = chunk.at(-1);
          const remaining = capacity - storedBytes;
          if (remaining > 0) {
            const storedChunk = chunk.subarray(0, Math.min(remaining, chunk.length));
            writeAll(targetDescriptor, storedChunk);
            storedBytes += storedChunk.length;
          }
          bytes += bytesRead;
        }
        const after = fstatSync(sourceDescriptor);
        if (
          after.dev !== sourceMetadata.dev ||
          after.ino !== sourceMetadata.ino ||
          after.size !== sourceMetadata.size
        ) {
          throw new Error("Pi output changed while it was being captured.");
        }
      } catch (error) {
        rmSync(targetPath, { force: true });
        throw error;
      } finally {
        closeSync(targetDescriptor);
      }

      const createdAt = this.clock();
      const record: StoredOutputRecord = {
        schemaVersion: "devspace.output.v1",
        outputId,
        workspaceId,
        createdAt: createdAt.toISOString(),
        expiresAt: new Date(createdAt.getTime() + this.retentionMs).toISOString(),
        status: "complete",
        bytes,
        lines: bytes === 0 ? 0 : newlines + (lastByte === 0x0a ? 0 : 1),
        sha256: hash.digest("hex"),
        storedBytes,
        storedComplete: storedBytes === bytes,
        streamsMerged: true,
      };
      this.writeRecord(record);
      return record;
    } finally {
      closeSync(sourceDescriptor);
    }
  }

  get(outputId: string, workspaceId: string): StoredOutputRecord {
    validateOutputId(outputId);
    const record = this.readRecord(outputId);
    if (record.outputId !== outputId) throw new Error("Stored output metadata mismatch.");
    if (record.workspaceId !== workspaceId) {
      throw new Error("Output does not belong to this workspace.");
    }
    if (new Date(record.expiresAt).getTime() <= this.clock().getTime()) {
      this.remove(outputId);
      throw new Error("Output has expired.");
    }
    this.assertStoredLog(record);
    return record;
  }

  readLines(
    outputId: string,
    workspaceId: string,
    startLine = 1,
    requestedLines = 100,
  ): OutputLineRange {
    if (!Number.isInteger(startLine) || startLine < 1) {
      throw new Error("startLine must be a positive integer.");
    }
    if (!Number.isInteger(requestedLines) || requestedLines < 1) {
      throw new Error("maxLines must be a positive integer.");
    }
    const record = this.get(outputId, workspaceId);
    const maxLines = Math.min(requestedLines, MAX_RETRIEVAL_LINES);
    const lines = this.storedText(record).split("\n");
    if (lines.at(-1) === "") lines.pop();
    const selected: string[] = [];
    let returnedBytes = 0;
    for (
      let index = startLine - 1;
      index < lines.length && selected.length < maxLines;
      index += 1
    ) {
      const line = lines[index] ?? "";
      const candidateBytes = Buffer.byteLength(line, "utf8") +
        (selected.length > 0 ? 1 : 0);
      if (returnedBytes + candidateBytes > MAX_RETRIEVAL_BYTES) break;
      selected.push(line);
      returnedBytes += candidateBytes;
    }
    const endLine = selected.length === 0
      ? Math.min(startLine - 1, lines.length)
      : startLine + selected.length - 1;
    const complete = endLine >= lines.length;
    return {
      record,
      text: selected.join("\n"),
      startLine,
      endLine,
      returnedLines: selected.length,
      returnedBytes,
      nextLine: complete ? undefined : endLine + 1,
      complete,
    };
  }

  readBytes(
    outputId: string,
    workspaceId: string,
    startByte = 0,
    requestedBytes = MAX_RETRIEVAL_BYTES,
  ): OutputByteRange {
    if (!Number.isInteger(startByte) || startByte < 0) {
      throw new Error("startByte must be a non-negative integer.");
    }
    if (!Number.isInteger(requestedBytes) || requestedBytes < 1) {
      throw new Error("maxBytes must be a positive integer.");
    }
    const record = this.get(outputId, workspaceId);
    const stored = privateRegularFile(this.logPath(record.outputId));
    let actualStart = Math.min(startByte, stored.length);
    while (
      actualStart < stored.length &&
      isUtf8Continuation(stored[actualStart])
    ) {
      actualStart += 1;
    }
    let endByte = Math.min(
      stored.length,
      actualStart + Math.min(requestedBytes, MAX_RETRIEVAL_BYTES),
    );
    while (endByte > actualStart && isUtf8Continuation(stored[endByte])) {
      endByte -= 1;
    }
    if (endByte === actualStart && actualStart < stored.length) {
      endByte = Math.min(
        stored.length,
        actualStart + utf8SequenceLength(stored[actualStart]),
      );
    }
    const returned = stored.subarray(actualStart, endByte);
    const complete = endByte >= stored.length;
    return {
      record,
      text: returned.toString("utf8"),
      startByte: actualStart,
      endByte,
      returnedBytes: returned.length,
      nextByte: complete ? undefined : endByte,
      complete,
    };
  }

  search(
    outputId: string,
    workspaceId: string,
    query: string,
    requestedMatches = 20,
  ): OutputSearchResult {
    if (query.length < 1 || query.length > 256) {
      throw new Error("query must contain between 1 and 256 characters.");
    }
    if (!Number.isInteger(requestedMatches) || requestedMatches < 1) {
      throw new Error("maxMatches must be a positive integer.");
    }
    const record = this.get(outputId, workspaceId);
    const maxMatches = Math.min(requestedMatches, MAX_SEARCH_MATCHES);
    const lines = this.storedText(record).split("\n");
    if (lines.at(-1) === "") lines.pop();
    const matches: OutputSearchMatch[] = [];
    let returnedBytes = 0;
    let limited = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!line.includes(query)) continue;
      const rendered = `${index + 1}:${line}`;
      const candidateBytes = Buffer.byteLength(rendered, "utf8") +
        (matches.length > 0 ? 1 : 0);
      if (
        matches.length >= maxMatches ||
        returnedBytes + candidateBytes > MAX_RETRIEVAL_BYTES
      ) {
        limited = true;
        break;
      }
      matches.push({ line: index + 1, text: line });
      returnedBytes += candidateBytes;
    }
    return { record, query, matches, returnedBytes, limited };
  }

  preview(record: StoredOutputRecord, maxBytes = 8 * 1024): string {
    const stored = privateRegularFile(this.logPath(record.outputId));
    if (stored.length <= maxBytes) return stored.toString("utf8");
    const marker = Buffer.from(
      "\n... DevSpace bounded preview; use read_output or search_output ...\n",
      "utf8",
    );
    const available = Math.max(0, maxBytes - marker.length);
    const headBytes = Math.ceil(available / 2);
    const tailBytes = available - headBytes;
    return Buffer.concat([
      stored.subarray(0, headBytes),
      marker,
      stored.subarray(stored.length - tailBytes),
    ]).toString("utf8");
  }

  cleanupExpired(): void {
    const now = this.clock().getTime();
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith(".json")) continue;
      const outputId = name.slice(0, -5);
      if (!OUTPUT_ID_PATTERN.test(outputId)) continue;
      try {
        const record = this.readRecord(outputId);
        if (new Date(record.expiresAt).getTime() <= now) this.remove(outputId);
      } catch {
        this.remove(outputId);
      }
    }
  }

  logPath(outputId: string): string {
    validateOutputId(outputId);
    return join(this.root, `${outputId}.log`);
  }

  metadataPath(outputId: string): string {
    validateOutputId(outputId);
    return join(this.root, `${outputId}.json`);
  }

  private openVerifiedPiOutput(path: string): number {
    const absolute = resolve(path);
    if (realpathSync(dirname(absolute)) !== realpathSync(tmpdir())) {
      throw new Error("Pi output is outside the process temporary directory.");
    }
    if (!PI_BASH_NAME_PATTERN.test(basename(absolute))) {
      throw new Error("Pi output has an unexpected filename.");
    }
    const before = lstatSync(absolute);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error("Pi output is not a regular file.");
    }
    if (before.nlink !== 1 || (before.mode & 0o077) !== 0) {
      throw new Error("Pi output permissions are not private.");
    }
    if (typeof process.getuid === "function" && before.uid !== process.getuid()) {
      throw new Error("Pi output is not owned by the DevSpace user.");
    }
    const descriptor = openSync(
      absolute,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const after = fstatSync(descriptor);
    if (
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino
    ) {
      closeSync(descriptor);
      throw new Error("Pi output changed during validation.");
    }
    return descriptor;
  }

  private storedText(record: StoredOutputRecord): string {
    return privateRegularFile(this.logPath(record.outputId)).toString("utf8");
  }

  private assertStoredLog(record: StoredOutputRecord): void {
    const metadata = lstatSync(this.logPath(record.outputId));
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error("Stored output is not a regular file.");
    }
    if (
      (metadata.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && metadata.uid !== process.getuid())
    ) {
      throw new Error("Stored output permissions are not private.");
    }
    if (metadata.size !== record.storedBytes) {
      throw new Error("Stored output size does not match its metadata.");
    }
  }

  private currentStoredBytes(): number {
    let total = 0;
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith(".log")) continue;
      const outputId = name.slice(0, -4);
      if (!OUTPUT_ID_PATTERN.test(outputId)) continue;
      try {
        const metadata = lstatSync(join(this.root, name));
        if (metadata.isFile() && !metadata.isSymbolicLink()) total += metadata.size;
      } catch {
        // Concurrent cleanup can remove an entry between listing and inspection.
      }
    }
    return total;
  }

  private writeRecord(record: StoredOutputRecord): void {
    const target = this.metadataPath(record.outputId);
    const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}`;
    writePrivateFile(temporary, `${JSON.stringify(record)}\n`);
    renameSync(temporary, target);
  }

  private readRecord(outputId: string): StoredOutputRecord {
    const path = this.metadataPath(outputId);
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error("Stored output metadata is not a regular file.");
    }
    if (
      (metadata.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && metadata.uid !== process.getuid())
    ) {
      throw new Error("Stored output metadata permissions are not private.");
    }
    return JSON.parse(privateRegularFile(path).toString("utf8")) as StoredOutputRecord;
  }

  private remove(outputId: string): void {
    validateOutputId(outputId);
    rmSync(this.metadataPath(outputId), { force: true });
    rmSync(this.logPath(outputId), { force: true });
  }
}
