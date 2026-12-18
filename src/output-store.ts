import { openSqlite, type SqliteDatabase } from "./db/sqlite.js";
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
const ORPHAN_RECONCILE_INTERVAL_MS = 60_000;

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
  renderedBytes?: number;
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
  matchTruncated?: boolean;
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

// SQLite holds an OS-backed writer lock until process exit, including crashes.
 // Keep one shared accounting state per canonical directory within this process.
interface OutputDirectoryOwner {
  canonical: string;
  lock: SqliteDatabase;
  bytes: number;
  maxTotalBytes: number;
  references: number;
  activeCaptures: Map<string, () => StoredOutputRecord>;
  lastOrphanReconcileAt: number;
  closed: boolean;
}
const directoryOwners = new Map<string, OutputDirectoryOwner>();

export class OutputStore {
  readonly root: string;
  private readonly owner: OutputDirectoryOwner;
  private get accountedBytes(): number { return this.owner.bytes; }
  private set accountedBytes(value: number) { this.owner.bytes = value; }
  private readonly clock: () => Date;
  private readonly retentionMs: number;
  private readonly maxStoredBytes: number;
  private readonly maxTotalBytes: number;
  private closed = false;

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
    const canonical = realpathSync(this.root);
    const existing = directoryOwners.get(canonical);
    if (existing) {
      if (existing.maxTotalBytes !== this.maxTotalBytes) {
        throw new Error("Output directory already has a different quota.");
      }
      existing.references += 1;
      this.owner = existing;
      return;
    }
    const lockPath = join(canonical, ".output-ownership.sqlite");
    const lock = openSqlite(lockPath);
    try {
      chmodSync(lockPath, 0o600);
      lock.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
    } catch (error) {
      lock.close();
      throw new Error("Output directory is already owned or cannot be locked.", { cause: error });
    }
    this.owner = {
      canonical,
      lock,
      bytes: 0,
      maxTotalBytes: this.maxTotalBytes,
      references: 1,
      activeCaptures: new Map(),
      lastOrphanReconcileAt: this.clock().getTime(),
      closed: false,
    };
    try {
      this.reconcileAbandonedFiles();
      this.owner.lastOrphanReconcileAt = this.clock().getTime();
      this.cleanupExpired();
      this.accountedBytes = this.currentStoredBytes();
      directoryOwners.set(canonical, this.owner);
    } catch (error) {
      lock.close();
      throw error;
    }
  }

  /** Release this store's reference to the shared directory owner. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.owner.references = Math.max(0, this.owner.references - 1);
    this.releaseOwnerIfIdle(this.owner);
  }

  private releaseOwnerIfIdle(owner: OutputDirectoryOwner): void {
    if (owner.references > 0 || owner.activeCaptures.size > 0 || owner.closed) return;
    owner.closed = true;
    directoryOwners.delete(owner.canonical);
    try { owner.lock.close(); } catch { /* already closed */ }
  }

  /** Capture merged process output incrementally, before any preview truncation. */
  createProcessCapture(workspaceId: string) {
    this.cleanupExpired();
    const outputId = `out_${randomBytes(24).toString("base64url")}`;
    const path = this.logPath(outputId);
    const ownerPath = join(this.root, `${outputId}.owner.${process.pid}`);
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

    const owner = this.owner;
    return {
      finish: () => { try { if (allocated) snapshot(); } finally { owner.activeCaptures.delete(outputId); rmSync(ownerPath, { force: true }); this.releaseOwnerIfIdle(owner); } },
      append: (output: string | Buffer) => {
        if (!output) return;
        if (!allocated) {
          writePrivateFile(ownerPath, "");
          writePrivateFile(path, "");
          allocated = true;
          this.owner.activeCaptures.set(outputId, snapshot);
        }
        const chunk = typeof output === "string" ? Buffer.from(output, "utf8") : output;
        const capacity = storedBytes === bytes ? Math.max(0, Math.min(
          this.maxStoredBytes - storedBytes,
          this.maxTotalBytes - this.accountedBytes,
        )) : 0;
        if (capacity > 0) {
          const descriptor = openSync(path, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
          try {
            const retained = chunk.subarray(0, capacity);
            writeAll(descriptor, retained);
            storedBytes += retained.length;
            this.accountedBytes += retained.length;
          } catch (error) {
            this.accountedBytes = this.currentStoredBytes();
            throw error;
          } finally {
            closeSync(descriptor);
          }
        }
        hash.update(chunk);
        bytes += chunk.length;
        for (const byte of chunk) if (byte === 0x0a) newlines++;
        lastByte = chunk.at(-1);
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
          this.maxTotalBytes - this.accountedBytes,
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
            this.accountedBytes += storedChunk.length;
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
        this.accountedBytes -= storedBytes;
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
    const record = this.owner.activeCaptures.get(outputId)?.() ?? this.readRecord(outputId);
    if (record.outputId !== outputId) throw new Error("Stored output metadata mismatch.");
    if (record.workspaceId !== workspaceId) {
      throw new Error("Output does not belong to this workspace.");
    }
    if (!this.owner.activeCaptures.has(outputId) && new Date(record.expiresAt).getTime() <= this.clock().getTime()) {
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
    const selected: string[] = [];
    let returnedBytes = 0;
    let totalLines = 0;
    let nextByte: number | undefined;
    let more = false;
    for (const line of this.lineRanges(record)) {
      totalLines++;
      if (totalLines < startLine) continue;
      const remaining = requestedBytes - returnedBytes - (selected.length ? 1 : 0);
      if (selected.length >= requestedLines || line.end - line.start > remaining) {
        more = true;
        if (!selected.length) nextByte = line.start;
        break;
      }
      const value = this.readSlice(record, line.start, line.end - line.start).toString("utf8");
      const size = Buffer.byteLength(value) + (selected.length ? 1 : 0);
      if (size > requestedBytes - returnedBytes) {
        more = true;
        if (!selected.length) nextByte = line.start;
        break;
      }
      selected.push(value);
      returnedBytes += size;
    }
    if (!more) startLine = Math.min(startLine, totalLines + 1);
    const blocked = nextByte !== undefined;
    const endLine = startLine + selected.length - 1;
    const reachedEnd = !more;
    const complete = record.storedComplete && startLine === 1 && reachedEnd;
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
    encoding: "utf8" | "base64" = "utf8",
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
    const base = Math.min(startByte, record.storedBytes);
    if (encoding === "base64") {
      // Bound encoded response bytes, not just the underlying raw slice.
      const rawBudget = Math.floor(requestedBytes / 4) * 3;
      if (rawBudget < 1) throw new Error("Base64 retrieval requires maxBytes >= 4.");
      const raw = this.readSlice(record, base, Math.min(rawBudget, record.storedBytes - base));
      const endByte = base + raw.length;
      const reachedEnd = endByte === record.storedBytes;
      const complete = record.storedComplete && base === 0 && reachedEnd;
      const text = raw.toString("base64");
      return { record, text, startByte: base, endByte,
        returnedBytes: raw.length, renderedBytes: Buffer.byteLength(text), nextByte: reachedEnd ? undefined : endByte,
        reachedEnd, limited: !complete, complete };
    }
    const descriptor = openSync(this.logPath(record.outputId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let stored: Buffer;
    try {
      const buffer = Buffer.alloc(Math.min(requestedBytes + 8, record.storedBytes - base));
      stored = buffer.subarray(0, readSync(descriptor, buffer, 0, buffer.length, base));
    } finally { closeSync(descriptor); }
    let actualStart = 0;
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
    let returned = stored.subarray(actualStart, endByte);
    while (returned.length > 0 && Buffer.byteLength(returned.toString("utf8")) > requestedBytes) {
      returned = returned.subarray(0, returned.length - 1);
    }
    const text = returned.toString("utf8");
    const finalEnd = actualStart + returned.length;
    const reachedEnd = base + finalEnd >= record.storedBytes;
    const complete =
      record.storedComplete &&
      base + actualStart === 0 &&
      reachedEnd;
    return {
      record,
      text,
      startByte: base + actualStart,
      endByte: base + finalEnd,
      returnedBytes: returned.length,
      renderedBytes: Buffer.byteLength(text),
      nextByte: reachedEnd ? undefined : base + finalEnd,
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
    const matches: OutputSearchMatch[] = [];
    let returnedBytes = 0;
    let limited = !record.storedComplete;
    const needle = Buffer.from(query);
    let number = 0;
    const fd = openSync(this.logPath(record.outputId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      for (const line of this.matchingLineRanges(fd, record.storedBytes, needle)) {
        number = line.number;
        const match = line.match;
        if (match < 0) continue;
        const prefix = `${number}:`;
        const remaining = requestedBytes - returnedBytes - (matches.length ? 1 : 0) - Buffer.byteLength(prefix);
        if (matches.length >= requestedMatches || remaining < 1) { limited = true; break; }
        const shortened = line.end - line.start > remaining;
        const start = shortened ? match : line.start;
        const bytes = this.readDescriptorSlice(fd, start, Math.min(remaining, line.end - start));
        let excerpt = bytes.toString("utf8");
        while (Buffer.byteLength(excerpt) > remaining) excerpt = Array.from(excerpt).slice(0, -1).join("");
        if (!excerpt) { limited = true; break; }
        const matchTruncated = Buffer.from(excerpt).indexOf(needle) < 0;
        matches.push({
          line: number,
          text: excerpt,
          ...(shortened ? { matchByte: match - line.start, shortened } : {}),
          ...(matchTruncated ? { matchTruncated: true } : {}),
        });
        returnedBytes += Buffer.byteLength(prefix + excerpt) + (matches.length > 1 ? 1 : 0);
        if (shortened || matchTruncated) limited = true;
      }
    } finally { closeSync(fd); }
    return { record, query, matches, returnedBytes, limited };
  }

  async searchAsync(
    outputId: string,
    workspaceId: string,
    query: string,
    requestedMatches = DEFAULT_SEARCH_MATCHES,
    requestedBytes = DEFAULT_SEARCH_BYTES,
  ): Promise<OutputSearchResult> {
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
    const matches: OutputSearchMatch[] = [];
    let returnedBytes = 0;
    let limited = !record.storedComplete;
    const needle = Buffer.from(query);
    let number = 0;
    const fd = openSync(this.logPath(record.outputId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      for await (const line of this.matchingLineRangesAsync(fd, record.storedBytes, needle)) {
        number = line.number;
        const match = line.match;
        if (match < 0) continue;
        const prefix = `${number}:`;
        const remaining = requestedBytes - returnedBytes - (matches.length ? 1 : 0) - Buffer.byteLength(prefix);
        if (matches.length >= requestedMatches || remaining < 1) { limited = true; break; }
        const shortened = line.end - line.start > remaining;
        const start = shortened ? match : line.start;
        const bytes = this.readDescriptorSlice(fd, start, Math.min(remaining, line.end - start));
        let excerpt = bytes.toString("utf8");
        while (Buffer.byteLength(excerpt) > remaining) excerpt = Array.from(excerpt).slice(0, -1).join("");
        if (!excerpt) { limited = true; break; }
        const matchTruncated = Buffer.from(excerpt).indexOf(needle) < 0;
        matches.push({
          line: number,
          text: excerpt,
          ...(shortened ? { matchByte: match - line.start, shortened } : {}),
          ...(matchTruncated ? { matchTruncated: true } : {}),
        });
        returnedBytes += Buffer.byteLength(prefix + excerpt) + (matches.length > 1 ? 1 : 0);
        if (shortened || matchTruncated) limited = true;
      }
    } finally { closeSync(fd); }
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
    const length = Math.max(0, record.storedBytes - startByte);
    const stored = this.readSlice(record, startByte, Math.min(length, maxBytes));
    if (length <= maxBytes && Buffer.byteLength(stored.toString("utf8")) <= maxBytes &&
        lineCount(stored.toString("utf8")) <= DEFAULT_OUTPUT_PREVIEW_LINES) {
      const text = stored.toString("utf8");
      return { text, bytes: Buffer.byteLength(text), lines: lineCount(text),
        ranges: [{ kind: record.storedComplete ? "full" : "head", startByte, endByte: startByte + length }] };
    }
    const marker = Buffer.from(
      "\n... DevSpace bounded preview; use read_output or search_output ...\n",
      "utf8",
    );
    if (maxBytes < marker.length) {
      let end = Math.min(stored.length, maxBytes);
      while (end > 0) {
        const candidate = stored.subarray(0, end);
        const text = candidate.toString("utf8");
        if (Buffer.byteLength(text) <= maxBytes) {
          return {
            text,
            bytes: Buffer.byteLength(text),
            lines: lineCount(text),
            ranges: end > 0
              ? [{ kind: "head", startByte, endByte: startByte + end }]
              : [],
          };
        }
        end -= 1;
      }
      return { text: "", bytes: 0, lines: 0, ranges: [] };
    }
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
    const tail = this.readSlice(record, startByte + Math.max(0, length - tailBudget), Math.min(length, tailBudget));
    let tailStart = tailStartForLines(tail, linesPerSide);
    if (tailStart === 0 && length > tail.length) {
      const boundary = tail.indexOf(0x0a);
      if (boundary >= 0 && boundary + 1 < tail.length) tailStart = boundary + 1;
    }
    while (tailStart < tail.length && isUtf8Continuation(tail[tailStart])) tailStart++;
    const rendered = Buffer.concat([
      stored.subarray(0, headEnd),
      marker,
      tail.subarray(tailStart),
    ]);
    const text = rendered.toString("utf8");
    return {
      text,
      bytes: rendered.length,
      lines: lineCount(text),
      ranges: [
        { kind: "head", startByte, endByte: startByte + headEnd },
        { kind: "tail", startByte: startByte + length - tail.length + tailStart, endByte: startByte + length },
      ],
    };
  }

  /** Reclaim only expired, recognizable output artifacts, never live captures. */
  private reconcileAbandonedFiles(): void {
    const names = readdirSync(this.root);
    const present = new Set(names);
    const live = new Set<string>();
    const expired = (name: string): boolean => {
      const stat = lstatSync(join(this.root, name));
      return stat.isFile() && !stat.isSymbolicLink() &&
        stat.mtimeMs + this.retentionMs <= this.clock().getTime();
    };
    const ownerAlive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    };
    for (const name of names) {
      const owner = /^(out_[A-Za-z0-9_-]{32})\.owner\.(\d+)$/.exec(name);
      if (owner && ownerAlive(Number(owner[2]))) live.add(owner[1]!);
    }
    for (const name of names) {
      const log = /^(out_[A-Za-z0-9_-]{32})\.log$/.exec(name);
      const temp = /^(out_[A-Za-z0-9_-]{32})\.json\.(\d+)\.[0-9a-f]{12}$/.exec(name);
      const owner = /^(out_[A-Za-z0-9_-]{32})\.owner\.(\d+)$/.exec(name);
      try {
        if (log && !live.has(log[1]!) && !present.has(`${log[1]}.json`) && expired(name)) {
          rmSync(join(this.root, name), { force: true });
        } else if ((temp || owner) && !ownerAlive(Number((temp ?? owner)![2])) && expired(name)) {
          rmSync(join(this.root, name), { force: true });
        }
      } catch {
        // A concurrent writer may have renamed the artifact; retry next startup.
      }
    }
  }

  cleanupExpired(): void {
    const now = this.clock().getTime();
    if (now - this.owner.lastOrphanReconcileAt >= ORPHAN_RECONCILE_INTERVAL_MS || now < this.owner.lastOrphanReconcileAt) {
      this.reconcileAbandonedFiles();
      this.owner.lastOrphanReconcileAt = now;
    }
    const names = readdirSync(this.root);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const outputId = name.slice(0, -5);
      if (!OUTPUT_ID_PATTERN.test(outputId) || this.owner.activeCaptures.has(outputId) || names.some(name => {
        if (!name.startsWith(`${outputId}.owner.`)) return false;
        const pid = Number(name.slice(outputId.length + 7));
        if (!Number.isSafeInteger(pid) || pid <= 0) return false;
        try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
      })) continue;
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

  private readDescriptorSlice(fd: number, offset: number, length: number): Buffer {
    const buffer = Buffer.alloc(length);
    let count = 0;
    while (count < length) {
      const n = readSync(fd, buffer, count, length - count, offset + count);
      if (!n) break;
      count += n;
    }
    return buffer.subarray(0, count);
  }

  private readSlice(record: StoredOutputRecord, offset: number, length: number): Buffer {
    const fd = openSync(this.logPath(record.outputId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try { return this.readDescriptorSlice(fd, offset, length); }
    finally { closeSync(fd); }
  }

  /** Scan each chunk once; carry only the suffix needed for a boundary match. */
  private *matchingLineRanges(fd: number, length: number, needle: Buffer):
    Generator<{ start: number; end: number; number: number; match: number }> {
    let start = 0;
    let number = 1;
    let match = -1;
    let overlap = Buffer.alloc(0);
    for (let offset = 0; offset < length;) {
      const chunk = this.readDescriptorSlice(fd, offset, Math.min(65536, length - offset));
      if (!chunk.length) break;
      let cursor = 0;
      while (cursor < chunk.length) {
        const newline = chunk.indexOf(10, cursor);
        const end = newline < 0 ? chunk.length : newline;
        const part = chunk.subarray(cursor, end);
        if (match < 0) {
          const candidate = overlap.length ? Buffer.concat([overlap, part]) : part;
          const found = candidate.indexOf(needle);
          if (found >= 0) match = offset + cursor - overlap.length + found;
          overlap = Buffer.from(candidate.subarray(Math.max(0, candidate.length - (needle.length - 1))));
        }
        if (newline < 0) break;
        if (match >= 0) yield { start, end: offset + end, number, match };
        start = offset + end + 1;
        number++;
        match = -1;
        overlap = Buffer.alloc(0);
        cursor = end + 1;
      }
      offset += chunk.length;
    }
    if (start < length && match >= 0) yield { start, end: length, number, match };
  }

  private async *matchingLineRangesAsync(fd: number, length: number, needle: Buffer):
    AsyncGenerator<{ start: number; end: number; number: number; match: number }> {
    let start = 0;
    let number = 1;
    let match = -1;
    let overlap = Buffer.alloc(0);
    let chunks = 0;
    for (let offset = 0; offset < length;) {
      const chunk = this.readDescriptorSlice(fd, offset, Math.min(65536, length - offset));
      if (!chunk.length) break;
      let cursor = 0;
      while (cursor < chunk.length) {
        const newline = chunk.indexOf(10, cursor);
        const end = newline < 0 ? chunk.length : newline;
        const part = chunk.subarray(cursor, end);
        if (match < 0) {
          const candidate = overlap.length ? Buffer.concat([overlap, part]) : part;
          const found = candidate.indexOf(needle);
          if (found >= 0) match = offset + cursor - overlap.length + found;
          overlap = Buffer.from(candidate.subarray(Math.max(0, candidate.length - (needle.length - 1))));
        }
        if (newline < 0) break;
        if (match >= 0) yield { start, end: offset + end, number, match };
        start = offset + end + 1;
        number++;
        match = -1;
        overlap = Buffer.alloc(0);
        cursor = end + 1;
      }
      offset += chunk.length;
      chunks++;
      if (chunks % 4 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (start < length && match >= 0) yield { start, end: length, number, match };
  }

  private *lineRanges(record: StoredOutputRecord): Generator<{ start: number; end: number }> {
    let start = 0;
    for (let offset = 0; offset < record.storedBytes; offset += 65536) {
      const chunk = this.readSlice(record, offset, Math.min(65536, record.storedBytes - offset));
      for (let index = chunk.indexOf(10); index >= 0; index = chunk.indexOf(10, index + 1)) {
        yield { start, end: offset + index };
        start = offset + index + 1;
      }
    }
    if (start < record.storedBytes) yield { start, end: record.storedBytes };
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
    try { this.accountedBytes = Math.max(0, this.accountedBytes - lstatSync(this.logPath(outputId)).size); } catch {}
    rmSync(this.logPath(outputId), { force: true });
  }
}
