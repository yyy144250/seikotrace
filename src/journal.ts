import { parseUniqueJSON } from "./json.js";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { contextRecord, parseContextRecord, type ContextRecord } from "./context-record.js";
import type { Report } from "./tracer.js";

const MAX_LINE = 4 * 1024 * 1024; // Including the terminating LF.
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;

// Neither OS errors (paths) nor decoder errors (input fragments) may escape.
async function io<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch { throw new Error("Journal I/O failed"); }
}

async function acquire(path: string, write: boolean) {
  const flags = write ? constants.O_RDWR | constants.O_APPEND | constants.O_CREAT : constants.O_RDONLY;
  let file: FileHandle;
  try {
    file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (error) {
    if (!write && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Cannot open journal");
  }
  try {
    const stat = await io(() => file.stat());
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
      throw new Error("Unsafe journal file or permissions");
    }
    return {file, size: stat.size};
  } catch (error) {
    await io(() => file.close());
    throw error;
  }
}

export function parseLocalJSON(bytes: Buffer): unknown {
  return parseUniqueJSON(new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(bytes));
}

/** Small private JSON inputs use the same file protections as journals. */
export async function readPrivateJSON(path:string): Promise<unknown> {
  const snapshot = await acquire(path,false);
  if (!snapshot) throw new Error("Missing JSON file");
  const {file,size} = snapshot;
  try {
    if (size>1024*1024) throw new Error("JSON file too large");
    const bytes = Buffer.alloc(size);
    for (let pos=0; pos<size;) {
      const {bytesRead} = await file.read(bytes,pos,size-pos,pos);
      if (!bytesRead) throw new Error("Truncated JSON file");
      pos += bytesRead;
    }
    return parseLocalJSON(bytes);
  } catch {
    throw new Error("Invalid JSON file");
  } finally {
    await io(()=>file.close());
  }
}

function decode(line: Buffer, number: number): ContextRecord {
  try {
    return parseContextRecord(parseLocalJSON(line));
  } catch {
    throw new Error(`Invalid journal record at line ${number}`);
  }
}

/** Opt-in local JSONL in a trusted private directory. Use one writer per file. */
export function createJournal(path: string, {maxBytes = 64 * 1024 * 1024}: {maxBytes?: number} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError("Invalid journal maxBytes");
  if (typeof path !== "string" || !path || path.includes("\0")) throw new TypeError("Invalid journal path");
  if (!constants.O_NOFOLLOW || !process.getuid) throw new Error("Journal requires POSIX file protections");
  const target = resolve(path);
  let tail = Promise.resolve();
  let pending = 0;
  let queuedBytes = 0;

  // Serialize snapshot acquisition with appends, but never hold up writes while
  // a consumer is paused at a yield. Failed tasks reject only their own callers.
  function enqueue<T>(operation: () => Promise<T>) {
    const task = tail.then(operation);
    tail = task.then(() => {}, () => {});
    return task;
  }

  async function write(line: Buffer) {
    const {file, size} = (await acquire(target, true))!;
    try {
      if (line.length > maxBytes - size) throw new Error("Journal is full");
      if (size) {
        const last = Buffer.alloc(1);
        await io(() => file.read(last, 0, 1, size - 1));
        if (last[0] !== 10) throw new Error("Incomplete journal tail");
      }
      await io(() => file.writeFile(line));
    } finally {
      await io(() => file.close());
    }
  }

  async function persist(snapshot: () => ContextRecord): Promise<void> {
    if (pending >= 64) throw new Error("Journal queue is full");
    let line: Buffer;
    try {
      line = Buffer.from(JSON.stringify(snapshot()) + "\n");
    } catch {
      throw new TypeError("Invalid journal report");
    }
    if (line.length > MAX_LINE) throw new Error("Journal record too large");
    if (line.length > maxBytes) throw new Error("Journal is full");
    if (line.length > MAX_QUEUED_BYTES - queuedBytes) throw new Error("Journal queue is full");
    pending++;
    queuedBytes += line.length;
    return enqueue(() => write(line)).finally(() => {
      pending--;
      queuedBytes -= line.length;
    });
  }

  async function* read(): AsyncGenerator<ContextRecord> {
    const snapshot = await enqueue(() => acquire(target, false));
    if (!snapshot) return;
    const {file, size} = snapshot;
    try {
      if (size > maxBytes) throw new Error("Journal exceeds maxBytes");
      const buffer = Buffer.allocUnsafe(Math.min(MAX_LINE, size));
      let used = 0, position = 0, number = 0;
      while (position < size) {
        const length = Math.min(64 * 1024, size - position, buffer.length - used);
        const {bytesRead} = await io(() => file.read(buffer, used, length, position));
        if (!bytesRead) throw new Error("Journal truncated during read");
        position += bytesRead;
        const end = used + bytesRead;
        let start = 0;
        for (let i = used; i < end; i++) {
          if (buffer[i] !== 10) continue;
          yield decode(buffer.subarray(start, i), ++number);
          start = i + 1;
        }
        // Carry only the incomplete line into the next bounded read.
        used = end - start;
        if (used === MAX_LINE) throw new Error("Journal record too large");
        if (start && used) buffer.copy(buffer, 0, start, end);
      }
      if (used) throw new Error("Incomplete journal tail");
    } finally {
      await io(() => file.close());
    }
  }

  const append = (report: Report) => persist(() => contextRecord(report));
  const appendRecord = (record: ContextRecord) => persist(() => parseContextRecord(record));
  return {append, appendRecord, read};
}
