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
export const DEFAULT_OUTPUT_PREVIEW_BYTES = 3 * 1024;
export const DEFAULT_OUTPUT_PREVIEW_LINES = 80;
export const DEFAULT_RETRIEVAL_BYTES = 8 * 1024;
export const DEFAULT_RETRIEVAL_LINES = 100;
export const DEFAULT_SEARCH_MATCHES = 20;
export const DEFAULT_SEARCH_BYTES = 8 * 1024;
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
  nextByte?: number;
  lineExceedsBudget?: boolean;
  reachedEnd: boolean;
  limited: boolean;
  complete: boolean;
}

export interface OutputByteRange {
  record: StoredOutputRecord;
  text: string;
  startByte: number;
  endByte: number;
  returnedBytes: number;
  nextByte?: number;
  reachedEnd: boolean;
  limited: boolean;
  complete: boolean;
}

export interface OutputSearchMatch {
  line: number;
  text: string;
  matchByte?: number;
  shortened?: boolean;
}

export interface OutputSearchResult {
  record: StoredOutputRecord;
  query: string;
  matches: OutputSearchMatch[];
  returnedBytes: number;
  limited: boolean;
}

export interface OutputPreviewRange {
  kind: "full" | "head" | "tail";
  startByte: number;
  endByte: number;
}

export interface OutputPreview {
  text: string;
  bytes: number;
  lines: number;
  ranges: OutputPreviewRange[];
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

function lineCount(value: string): number {
  if (value.length === 0) return 0;
  const newlines = value.match(/\n/g)?.length ?? 0;
  return newlines + (value.endsWith("\n") ? 0 : 1);
}

function headEndForLines(buffer: Buffer, maximumLines: number): number {
  let lines = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0x0a) continue;
    lines += 1;
    if (lines >= maximumLines) return index + 1;
  }
  return buffer.length;
}

function tailStartForLines(buffer: Buffer, maximumLines: number): number {
  let lines = 0;
  let index = buffer.length - 1;
  if (buffer[index] === 0x0a) index -= 1;
  for (; index >= 0; index -= 1) {
    if (buffer[index] !== 0x0a) continue;
    lines += 1;
    if (lines >= maximumLines) return index + 1;
  }
  return 0;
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
  private readonly activeCaptures = new Set<string>();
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

  /** Capture merged process output incrementally, before any preview truncation. */
  createProcessCapture(workspaceId: string) {
    this.cleanupExpired();
    const outputId = `out_${randomBytes(24).toString("base64url")}`;
    const path = this.logPath(outputId);
    let allocated = false;
    const hash = createHash("sha256");
    const createdAt = this.clock().toISOString();
    let bytes = 0;
    let storedBytes = 0;
    let newlines = 0;
    let lastByte: number | undefined;
    const snapshot = (): StoredOutputRecord => {
      const record: StoredOutputRecord = {
        schemaVersion: "devspace.output.v1", outputId, workspaceId, createdAt,
        expiresAt: new Date(this.clock().getTime() + this.retentionMs).toISOString(),
        status: "complete", bytes,
        lines: bytes === 0 ? 0 : newlines + (lastByte === 0x0a ? 0 : 1),
        sha256: hash.copy().digest("hex"), storedBytes,
        storedComplete: storedBytes === bytes, streamsMerged: true,
      };
      this.writeRecord(record);
      return record;
    };

    return {
      finish: () => { this.activeCaptures.delete(outputId); },
      append: (output: string) => {
        if (!output) return;
        if (!allocated) {
          writePrivateFile(path, "");
          allocated = true;
          this.activeCaptures.add(outputId);
        }
        const chunk = Buffer.from(output, "utf8");
        const capacity = storedBytes === bytes ? Math.max(0, Math.min(
          this.maxStoredBytes - storedBytes,
          this.maxTotalBytes - this.currentStoredBytes(),
        )) : 0;
        if (capacity > 0) {
          const descriptor = openSync(path, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
          try {
            const retained = chunk.subarray(0, capacity);
            writeAll(descriptor, retained);
            storedBytes += retained.length;
          } finally {
            closeSync(descriptor);
          }
        }
        hash.update(chunk);
        bytes += chunk.length;
        for (const byte of chunk) if (byte === 0x0a) newlines++;
        lastByte = chunk.at(-1);
        snapshot();
      },
      snapshot: () => allocated ? snapshot() : undefined,
    };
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
    if (!this.activeCaptures.has(outputId) && new Date(record.expiresAt).getTime() <= this.clock().getTime()) {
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
    requestedLines = DEFAULT_RETRIEVAL_LINES,
    requestedBytes = DEFAULT_RETRIEVAL_BYTES,
  ): OutputLineRange {
    if (!Number.isInteger(startLine) || startLine < 1) {
      throw new Error("startLine must be a positive integer.");
    }
    if (!Number.isInteger(requestedLines) || requestedLines < 1) {
      throw new Error("maxLines must be a positive integer.");
    }
    if (requestedLines > MAX_RETRIEVAL_LINES) {
      throw new Error(`maxLines cannot exceed ${MAX_RETRIEVAL_LINES}.`);
    }
    if (!Number.isInteger(requestedBytes) || requestedBytes < 1) {
      throw new Error("maxBytes must be a positive integer.");
    }
    if (requestedBytes > MAX_RETRIEVAL_BYTES) {
      throw new Error(`maxBytes cannot exceed ${MAX_RETRIEVAL_BYTES}.`);
    }
    const record = this.get(outputId, workspaceId);
    const lines = this.storedText(record).split("\n");
    if (lines.at(-1) === "") lines.pop();
    startLine = Math.min(startLine, lines.length + 1);
    const selected: string[] = [];
    let returnedBytes = 0;
    for (
      let index = startLine - 1;
      index < lines.length && selected.length < requestedLines;
      index += 1
    ) {
      const line = lines[index] ?? "";
      const candidateBytes = Buffer.byteLength(line, "utf8") +
        (selected.length > 0 ? 1 : 0);
      if (returnedBytes + candidateBytes > requestedBytes) break;
      selected.push(line);
      returnedBytes += candidateBytes;
    }
    const blocked = selected.length === 0 && startLine <= lines.length;
    const nextByte = blocked ? Buffer.byteLength(lines.slice(0, startLine - 1).join("\n"), "utf8") + (startLine > 1 ? 1 : 0) : undefined;
    const endLine = selected.length === 0
      ? Math.min(startLine - 1, lines.length)
      : startLine + selected.length - 1;
    const reachedEnd = endLine >= lines.length;
    const complete =
      record.storedComplete &&
      startLine === 1 &&
      reachedEnd;
    return {
      record,
      text: selected.join("\n"),
      startLine,
      endLine,
      returnedLines: selected.length,
      returnedBytes,
      nextLine: reachedEnd || blocked ? undefined : endLine + 1,
      nextByte,
      lineExceedsBudget: blocked,
      reachedEnd,
      limited: !complete,
      complete,
    };
  }

  readBytes(
    outputId: string,
    workspaceId: string,
    startByte = 0,
    requestedBytes = DEFAULT_RETRIEVAL_BYTES,
  ): OutputByteRange {
    if (!Number.isInteger(startByte) || startByte < 0) {
      throw new Error("startByte must be a non-negative integer.");
    }
    if (!Number.isInteger(requestedBytes) || requestedBytes < 1) {
      throw new Error("maxBytes must be a positive integer.");
    }
    if (requestedBytes > MAX_RETRIEVAL_BYTES) {
      throw new Error(`maxBytes cannot exceed ${MAX_RETRIEVAL_BYTES}.`);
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
      actualStart + requestedBytes,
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
    const reachedEnd = endByte >= stored.length;
    const complete =
      record.storedComplete &&
      actualStart === 0 &&
      reachedEnd;
    return {
      record,
      text: returned.toString("utf8"),
      startByte: actualStart,
      endByte,
      returnedBytes: returned.length,
      nextByte: reachedEnd ? undefined : endByte,
      reachedEnd,
      limited: !complete,
      complete,
    };
  }

  search(
    outputId: string,
    workspaceId: string,
    query: string,
    requestedMatches = DEFAULT_SEARCH_MATCHES,
    requestedBytes = DEFAULT_SEARCH_BYTES,
  ): OutputSearchResult {
    if (query.length < 1 || query.length > 256) {
      throw new Error("query must contain between 1 and 256 characters.");
    }
    if (!Number.isInteger(requestedMatches) || requestedMatches < 1) {
      throw new Error("maxMatches must be a positive integer.");
    }
    if (requestedMatches > MAX_SEARCH_MATCHES) {
      throw new Error(`maxMatches cannot exceed ${MAX_SEARCH_MATCHES}.`);
    }
    if (!Number.isInteger(requestedBytes) || requestedBytes < 1) {
      throw new Error("maxBytes must be a positive integer.");
    }
    if (requestedBytes > MAX_RETRIEVAL_BYTES) {
      throw new Error(`maxBytes cannot exceed ${MAX_RETRIEVAL_BYTES}.`);
    }
    const record = this.get(outputId, workspaceId);
    const lines = this.storedText(record).split("\n");
    if (lines.at(-1) === "") lines.pop();
    const matches: OutputSearchMatch[] = [];
    let returnedBytes = 0;
    let limited = !record.storedComplete;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!line.includes(query)) continue;
      const prefix = `${index + 1}:`;
      const remaining = requestedBytes - returnedBytes - (matches.length > 0 ? 1 : 0) - Buffer.byteLength(prefix);
      const matchIndex = line.indexOf(query);
      const matchByte = Buffer.byteLength(line.slice(0, matchIndex));
      let excerpt = line;
      const shortened = Buffer.byteLength(line) > remaining;
      if (shortened) {
        limited = true;
        const bytes = Buffer.from(line);
        let end = Math.min(bytes.length, matchByte + Math.max(0, remaining));
        while (end > matchByte && isUtf8Continuation(bytes[end])) end--;
        excerpt = bytes.subarray(matchByte, end).toString("utf8");
        if (!excerpt) break;
      }
      const rendered = prefix + excerpt;
      const candidateBytes = Buffer.byteLength(rendered, "utf8") +
        (matches.length > 0 ? 1 : 0);
      if (
        matches.length >= requestedMatches ||
        returnedBytes + candidateBytes > requestedBytes
      ) {
        limited = true;
        break;
      }
      matches.push({ line: index + 1, text: excerpt, ...(shortened ? { matchByte, shortened } : {}) });
      returnedBytes += candidateBytes;
    }
    return { record, query, matches, returnedBytes, limited };
  }

  preview(
    record: StoredOutputRecord,
    maxBytes = DEFAULT_OUTPUT_PREVIEW_BYTES,
    startByte = 0,
  ): OutputPreview {
    if (
      !Number.isInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > DEFAULT_OUTPUT_PREVIEW_BYTES
    ) {
      throw new Error(
        `Preview bytes must be between 1 and ${DEFAULT_OUTPUT_PREVIEW_BYTES}.`,
      );
    }
    const stored = privateRegularFile(this.logPath(record.outputId)).subarray(startByte);
    if (
      stored.length <= maxBytes &&
      lineCount(stored.toString("utf8")) <= DEFAULT_OUTPUT_PREVIEW_LINES
    ) {
      const text = stored.toString("utf8");
      return {
        text,
        bytes: stored.length,
        lines: lineCount(text),
        ranges: [{
          kind: record.storedComplete ? "full" : "head",
          startByte,
          endByte: startByte + stored.length,
        }],
      };
    }
    const marker = Buffer.from(
      "\n... DevSpace bounded preview; use read_output or search_output ...\n",
      "utf8",
    );
    if (maxBytes < marker.length) return { text: "", bytes: 0, lines: 0, ranges: [] };
    const available = Math.max(0, maxBytes - marker.length);
    const headBudget = Math.ceil(available / 2);
    const tailBudget = available - headBudget;
    const linesPerSide = Math.floor(DEFAULT_OUTPUT_PREVIEW_LINES / 2);
    let headEnd = Math.min(
      headBudget,
      headEndForLines(stored, linesPerSide),
    );
    if (headEnd < stored.length && headEnd > 0 && stored[headEnd - 1] !== 0x0a) {
      const boundary = stored.lastIndexOf(0x0a, headEnd - 1);
      if (boundary >= 0) headEnd = boundary + 1;
    }
    while (headEnd > 0 && isUtf8Continuation(stored[headEnd])) headEnd -= 1;
    let tailStart = Math.max(
      stored.length - tailBudget,
      tailStartForLines(stored, linesPerSide),
    );
    if (tailStart > 0 && stored[tailStart - 1] !== 0x0a) {
      const boundary = stored.indexOf(0x0a, tailStart);
      if (boundary >= 0 && boundary + 1 < stored.length) tailStart = boundary + 1;
    }
    while (
      tailStart < stored.length &&
      isUtf8Continuation(stored[tailStart])
    ) {
      tailStart += 1;
    }
    const rendered = Buffer.concat([
      stored.subarray(0, headEnd),
      marker,
      stored.subarray(tailStart),
    ]);
    const text = rendered.toString("utf8");
    return {
      text,
      bytes: rendered.length,
      lines: lineCount(text),
      ranges: [
        { kind: "head", startByte, endByte: startByte + headEnd },
        { kind: "tail", startByte: startByte + tailStart, endByte: startByte + stored.length },
      ],
    };
  }

  cleanupExpired(): void {
    const now = this.clock().getTime();
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith(".json")) continue;
      const outputId = name.slice(0, -5);
      if (!OUTPUT_ID_PATTERN.test(outputId) || this.activeCaptures.has(outputId)) continue;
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
