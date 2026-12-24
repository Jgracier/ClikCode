/** A conversation's vectors as search reads them: its vectors.jsonl (vectors.ts) made into a compact file beside it,
 * `sessions/<conversation>/vectors.bin`.
 *
 * vectors.jsonl is what is kept: one JSON line per chunk, its vector int8 in base64, written by every ClikCode build.
 * A search compares the query with every chunk of every conversation, and read from there that was a JSON parse,
 * a base64 decode and a normalisation of every record on every search: on 2026-12-23, 245,688 records in 221 MB of
 * files, 1.8 s of each search (JSON 0.75 s, decoding 1.15 s), more than the files' 64 MB in-process cache could
 * hold. Here each record is read from the JSON once, and a search reads the vectors as bytes.
 *
 * FORMAT. A header line (JSON: what the file was made from, and its parts' sizes), then the fingerprint table (each
 * fingerprint the vectors file names, `\n` after each), a byte per fingerprint (1: its message is done, every chunk
 * in the file), then a record per chunk: fingerprint number, offset, length (u32 LE), 1 / the vector's norm (f32 LE),
 * and the vector (`dims` int8). A cosine with a unit query is the dot product times that.
 *
 * UPDATES. The file is written whole and renamed into place (a reader has the one it opened), under a lock, when
 * vectors.jsonl is not as it was made from. Appended to since (the same file, at least as long, the bytes before
 * where it was read the same), only its new lines are read; otherwise all of it. vectors.jsonl is only ever
 * appended to, or started over by its header (another embedder). */

import { open, readdir, readFile, stat, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFile, ensurePrivateDirectory } from '../session/store/files.js';
import { readLines } from '../session/store/lines.js';
import { withFileLock } from '../session/store/locks.js';
import { safeRecordFileName, sessionsDirectory } from '../session/store/paths.js';
import { quiet } from '../runtime/lifecycle-log.js';

const VERSION = 1;
/** Bytes before where vectors.jsonl was read up to, kept to tell an append from a file started over. */
const TAIL_BYTES = 64;
/** A record's bytes before its vector. */
const RECORD_HEAD = 16;
/** message-index.ts fingerprintOf: role, length, hash. Anything else is not a record's (and would break the table). */
const FINGERPRINT = /^[a-z]+:\d+:[0-9a-z]+$/;

/** Which chunking (vectors.ts chunkMessage) a `done` line of vectors.jsonl was written under: one written under another
 * says nothing about the chunks there are now. Raised whenever chunkMessage changes what it makes. */
export const CHUNKING = 1;

/** vectors.jsonl's first line. */
export interface VectorHeader { embedder: string; dims: number }
/** A line of vectors.jsonl that marks messages done: every chunk of each is in the file. */
export interface DoneLine { done: readonly string[]; chunking: number }

export function vectorFilePath(conversationId: string): string {
  return join(sessionsDirectory(), safeRecordFileName(conversationId), 'vectors.jsonl');
}

function vectorIndexPath(conversationId: string): string {
  return join(sessionsDirectory(), safeRecordFileName(conversationId), 'vectors.bin');
}

interface Source { ino: number; size: number; mtimeMs: number }

interface IndexHeader {
  v: number;
  embedder?: string;
  dims: number;
  /** vectors.jsonl as it was when read, how far it was read (its last whole line), and the bytes before that. */
  source: Source;
  consumed: number;
  tail: string;
  fingerprints: number;
  tableBytes: number;
  count: number;
}

/** A conversation's vectors: every chunk record, and which messages are done. */
export class VectorIndex {
  private numbers?: Map<string, number>;
  private offsets?: Map<number, Set<number>>;

  constructor(
    /** The embedder vectors.jsonl is for; undefined when it has no header (it is started over). */
    readonly embedder: string | undefined,
    readonly dims: number,
    readonly fingerprints: readonly string[],
    private readonly doneFlags: Uint8Array,
    readonly count: number,
    private readonly records: Buffer,
    /** How far into vectors.jsonl this was read: a later one that read further has more. */
    readonly consumed: number,
  ) {}

  get recordBytes(): number { return RECORD_HEAD + this.dims; }

  /** Whether every chunk of the message with `fingerprint` is in the file. */
  done(fingerprint: string): boolean {
    const number = this.numberOf(fingerprint);
    return number !== undefined && this.doneFlags[number] === 1;
  }

  /** Whether the chunk of `fingerprint`'s message at `offset` is in the file. */
  has(fingerprint: string, offset: number): boolean {
    const number = this.numberOf(fingerprint);
    if (number === undefined) return false;
    if (!this.offsets) {
      this.offsets = new Map();
      for (let record = 0; record < this.count; record += 1) {
        const at = record * this.recordBytes;
        const owner = this.records.readUInt32LE(at);
        let set = this.offsets.get(owner);
        if (!set) this.offsets.set(owner, set = new Set());
        set.add(this.records.readUInt32LE(at + 4));
      }
    }
    return this.offsets.get(number)?.has(offset) ?? false;
  }

  /** Each fingerprint's best chunk against the unit vector `query`: its offset, length and cosine. */
  best(query: Float32Array): Map<string, { offset: number; length: number; score: number }> {
    const out = new Map<string, { offset: number; length: number; score: number }>();
    if (query.length !== this.dims) return out;
    const size = this.recordBytes;
    const scores = new Float64Array(this.fingerprints.length).fill(Number.NEGATIVE_INFINITY);
    const bestAt = new Int32Array(this.fingerprints.length).fill(-1);
    const values = new Int8Array(this.records.buffer, this.records.byteOffset, this.records.length);
    const dims = this.dims;
    for (let record = 0; record < this.count; record += 1) {
      const at = record * size;
      const vector = at + RECORD_HEAD;
      let sum = 0;
      for (let index = 0; index < dims; index += 1) sum += values[vector + index]! * query[index]!;
      const score = sum * this.records.readFloatLE(at + 12);
      const owner = this.records.readUInt32LE(at);
      if (score > scores[owner]!) { scores[owner] = score; bestAt[owner] = record; }
    }
    for (let number = 0; number < this.fingerprints.length; number += 1) {
      const record = bestAt[number]!;
      if (record < 0) continue;
      const at = record * size;
      out.set(this.fingerprints[number]!, { offset: this.records.readUInt32LE(at + 4), length: this.records.readUInt32LE(at + 8), score: scores[number]! });
    }
    return out;
  }

  private numberOf(fingerprint: string): number | undefined {
    this.numbers ??= new Map(this.fingerprints.map((value, number) => [value, number]));
    return this.numbers.get(fingerprint);
  }
}

/** The file's header, and where its parts start; undefined when it is not one this reads, or not whole. */
function parse(data: Buffer): { header: IndexHeader; table: number; flags: number; records: number } | undefined {
  const newline = data.indexOf(10);
  if (newline < 0) return undefined;
  let header: IndexHeader;
  try { header = JSON.parse(data.toString('utf8', 0, newline)) as IndexHeader; } catch { return undefined; } // fallback-ok: a file that is not this version's is made again
  if (header.v !== VERSION || !Number.isSafeInteger(header.dims) || !Number.isSafeInteger(header.count) || !Number.isSafeInteger(header.tableBytes) || !header.source) return undefined;
  const table = newline + 1;
  const flags = table + header.tableBytes;
  const records = flags + header.fingerprints;
  // A file cut short (a crash before its data reached the disk) is not read.
  if (data.length !== records + header.count * (RECORD_HEAD + header.dims)) return undefined;
  return { header, table, flags, records };
}

function indexOf(data: Buffer): VectorIndex | undefined {
  const parts = parse(data);
  if (!parts) return undefined;
  const { header, table, flags, records } = parts;
  const fingerprints = header.fingerprints ? data.toString('latin1', table, flags - 1).split('\n') : [];
  if (fingerprints.length !== header.fingerprints) return undefined;
  return new VectorIndex(header.embedder, header.dims, fingerprints, data.subarray(flags, records), header.count, data.subarray(records), header.consumed);
}

/** What vectors.jsonl's lines make, gathered: the fingerprints numbered in the order they come. */
class Gathered {
  embedder: string | undefined;
  dims = 0;
  /** Set once the first line is not a header: nothing in the file is read (it is started over). */
  headerless = false;
  readonly fingerprints: string[] = [];
  readonly numbers = new Map<string, number>();
  done: number[] = [];
  readonly records: Buffer[] = [];
  count = 0;

  constructor(base?: { index: VectorIndex; flags: Uint8Array; records: Buffer }) {
    if (!base) return;
    this.embedder = base.index.embedder;
    this.dims = base.index.dims;
    base.index.fingerprints.forEach((fingerprint, number) => { this.fingerprints.push(fingerprint); this.numbers.set(fingerprint, number); });
    this.done = Array.from(base.flags);
    this.records.push(base.records);
    this.count = base.index.count;
  }

  private number(fingerprint: string): number {
    let number = this.numbers.get(fingerprint);
    if (number === undefined) {
      number = this.fingerprints.push(fingerprint) - 1;
      this.numbers.set(fingerprint, number);
      this.done.push(0);
    }
    return number;
  }

  line(text: string | undefined): void {
    if (this.headerless || text === undefined || !text.trim()) return;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return; } // fallback-ok: a line cut short by a write is not a record
    if (this.embedder === undefined) {
      const header = parsed as Partial<VectorHeader>;
      if (typeof header.embedder === 'string' && Number.isSafeInteger(header.dims) && header.dims! > 0) {
        this.embedder = header.embedder;
        this.dims = header.dims!;
      } else this.headerless = true;
      return;
    }
    const done = parsed as Partial<DoneLine>;
    if (Array.isArray(done.done)) {
      if (done.chunking === CHUNKING) for (const fingerprint of done.done) if (typeof fingerprint === 'string' && FINGERPRINT.test(fingerprint)) this.done[this.number(fingerprint)] = 1;
      return;
    }
    const record = parsed as { fingerprint?: unknown; offset?: unknown; length?: unknown; vector?: unknown };
    if (typeof record.fingerprint !== 'string' || !FINGERPRINT.test(record.fingerprint) || typeof record.vector !== 'string') return;
    if (!Number.isSafeInteger(record.offset) || !Number.isSafeInteger(record.length) || (record.offset as number) < 0 || (record.length as number) < 0) return;
    const vector = Buffer.from(record.vector, 'base64');
    if (vector.length !== this.dims) return;
    let norm = 0;
    for (let index = 0; index < vector.length; index += 1) {
      const value = vector[index]! << 24 >> 24;
      norm += value * value;
    }
    const head = Buffer.allocUnsafe(RECORD_HEAD);
    head.writeUInt32LE(this.number(record.fingerprint), 0);
    head.writeUInt32LE(record.offset as number, 4);
    head.writeUInt32LE(record.length as number, 8);
    head.writeFloatLE(norm ? 1 / Math.sqrt(norm) : 0, 12);
    this.records.push(head, vector);
    this.count += 1;
  }

  file(source: Source, consumed: number, tail: Buffer): Buffer {
    const table = Buffer.from(this.fingerprints.map((fingerprint) => `${fingerprint}\n`).join(''), 'latin1');
    const header: IndexHeader = {
      v: VERSION, ...(this.embedder !== undefined ? { embedder: this.embedder } : {}), dims: this.dims, source, consumed, tail: tail.toString('base64'),
      fingerprints: this.fingerprints.length, tableBytes: table.length, count: this.count,
    };
    return Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'), table, Uint8Array.from(this.done), ...this.records]);
  }
}

async function readAt(handle: FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.max(0, length));
  let done = 0;
  while (done < buffer.length) {
    const { bytesRead } = await handle.read(buffer, done, buffer.length - done, position + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return buffer.subarray(0, done);
}

const sameSource = (left: Source, right: Source): boolean => left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;

/** `read`'s answer, or undefined when the file is not there. */
function absentAsUndefined<T>(read: Promise<T>): Promise<T | undefined> {
  return read.catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

const sourceOf = (info: { ino: number; size: number; mtimeMs: number }): Source => ({ ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });

/** Makes vectors.bin from vectors.jsonl as it is now: from `old` and what was appended since, when it was appended to. */
async function update(file: string, path: string, old: Buffer | undefined, bytes: { read: number }): Promise<Buffer | undefined> {
  const handle = await absentAsUndefined(open(file, 'r'));
  if (!handle) return undefined;
  try {
    const source = sourceOf(await handle.stat());
    const parts = old ? parse(old) : undefined;
    const base = parts ? indexOf(old!) : undefined;
    let gathered = new Gathered();
    let from = 0;
    if (parts && base && base.embedder !== undefined && parts.header.source.ino === source.ino && parts.header.consumed <= source.size) {
      const consumed = parts.header.consumed;
      const tail = await readAt(handle, Math.min(TAIL_BYTES, consumed), consumed - Math.min(TAIL_BYTES, consumed));
      if (tail.toString('base64') === parts.header.tail) {
        gathered = new Gathered({ index: base, flags: old!.subarray(parts.flags, parts.records), records: old!.subarray(parts.records) });
        from = consumed;
      }
    }
    const consumed = await readLines(handle, from, source.size, (line) => gathered.line(line));
    bytes.read += consumed - from;
    const tail = await readAt(handle, Math.min(TAIL_BYTES, consumed), consumed - Math.min(TAIL_BYTES, consumed));
    const data = gathered.file(source, consumed, tail);
    // Temporaries are only written under this lock: any left is a crashed update's.
    const directory = dirname(path);
    for (const name of await readdir(directory)) {
      if (name.startsWith(`${basename(path)}.`) && name.endsWith('.tmp')) await unlink(join(directory, name)).catch(quiet('search/vector-index'));
    }
    await atomicWriteFile(path, data, { durable: false });
    return data;
  } finally { await handle.close(); }
}

/** vectors.bin as vectors.jsonl is now, under its lock: as another process left it, or made again (update). */
async function made(file: string, path: string, bytes: { read: number }): Promise<Buffer | undefined> {
  await ensurePrivateDirectory(dirname(path));
  return withFileLock(`${path}.lock`, async () => {
    const now = await absentAsUndefined(readFile(path));
    const header = now ? parse(now)?.header : undefined;
    const current = await absentAsUndefined(stat(file));
    if (now && header && current && sameSource(header.source, sourceOf(current))) return now;
    // Gone meanwhile (the conversation deleted): update says so.
    return update(file, path, now, bytes);
  });
}

/** The conversation's vectors as they are in vectors.jsonl now; undefined when it has none. vectors.bin is made again
 * first when vectors.jsonl has changed since. Throws when either cannot be read: an empty answer would start
 * vectors.jsonl over (vectors.ts indexConversation) and embed every message again. `bytes.read`: what was read. */
export async function readVectorIndex(conversationId: string, bytes: { read: number } = { read: 0 }): Promise<VectorIndex | undefined> {
  const file = vectorFilePath(conversationId);
  const path = vectorIndexPath(conversationId);
  const info = await absentAsUndefined(stat(file));
  if (!info) {
    // One made from a vectors.jsonl since removed goes too: a new one could have the old one's inode and be taken for it.
    await absentAsUndefined(unlink(path));
    return undefined;
  }
  const found = await absentAsUndefined(readFile(path));
  const header = found ? parse(found)?.header : undefined;
  const data = found && header && sameSource(header.source, sourceOf(info)) ? found : await made(file, path, bytes);
  if (!data) return undefined;
  bytes.read += data.length;
  const index = indexOf(data);
  if (!index) throw new Error(`${path} could not be read after it was written.`);
  return index;
}
