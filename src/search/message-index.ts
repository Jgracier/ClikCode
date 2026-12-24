/** Each chat's messages as the conversation tools read them, kept on disk beside the chat: its message index.
 *
 * A message, to search, is text -- what it says, then a line per tool call it made (its label and the output it
 * kept), so "the command that printed X" is findable too -- and a fingerprint of that text, which identifies it
 * across a conversation's branches (they share history) and keys its vectors (vectors.ts). The log
 * (session/store/chat-log.ts) holds each message whole: every call's arguments, output, diff. Made from the logs on
 * every call, that was the whole of a search's time: on 2026-12-23, 1.28 GB of logs in 88 conversations parsed, made
 * into 497M characters of text and fingerprinted, 9-16 s for every search (13 s of 36 s profiled was the fingerprint
 * alone), though almost none of it had changed since the search before. Here a message is made into text once, when
 * the index first reads it, and kept.
 *
 * WHERE. `sessions/<chat>/search-index`, beside the chat's other derived files (vectors.jsonl, harness.jsonl), and
 * removed with them when the chat is deleted (session/store/forget.ts). Private like the log: it is the chat's text.
 *
 * FORMAT. A header line -- `{"v":1,"log":true}`, or for a chat with no log `{"v":1,"json":"<transcriptIdentity>"}` --
 * then blocks: a JSON line, then the bytes it counts (`bytes`). A block line holds a row per message,
 * `[role, length, contentLength, hash, contentBytes, textBytes, extraBytes]`, and the bytes are each message's text
 * (UTF-8, its content first) and its extra (JSON: who answered and its tool labels, which hindsight shows), then the
 * running turn's journal when the block's records set it (`pending`: its bytes; null, ended). A log's block says what
 * it holds of the log: the records in [`from`, `place.consumed`), read when the log was `place` (its generation, file,
 * size and time). The last block of each update is `final`, with what that whole read found besides messages (records
 * it could not read, the last `legacy` record, the journal); what follows the last final block -- an update a crash
 * cut short, or one still being written -- is not the index, and the next update cuts it off.
 *
 * UPDATES, under the index's lock, only ever bring it up to the log: the log is read from where the last final block
 * left off (chat-log.ts streamChatLog) and what it added is appended. A log rewritten whole (an undo, a clear: a new
 * generation) or changed in place, an index that is damaged or of another version, and one of MAX_BLOCKS blocks (its
 * blocks copied into one) is written again into a new file renamed over the old one: a reader holds the file it
 * opened, never half of two. A chat with no log is one block, written again whenever its files change. While the log
 * is as the last final block saw it, opening the index takes no lock and reads no log.
 *
 * MEMORY. Opening a chat reads its block lines only (sizes and fingerprints); text is read when asked for, many
 * messages at a time in large reads. An update holds one part of the log at a time (lines.ts). */

import { randomBytes } from 'node:crypto';
import { open, readdir, stat, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { MessageOrigin } from '../session/model.js';
import { markLogged, streamChatLog, type LegacyBase, type LogPlace, type PendingTurn, type TranscriptMessage } from '../session/store/chat-log.js';
import { ensurePrivateDirectory, replaceWith } from '../session/store/files.js';
import { withFileLock } from '../session/store/locks.js';
import { safeRecordFileName, sessionLogPath, sessionsDirectory } from '../session/store/paths.js';
import { legacyGain, readUnloggedTranscript, transcriptIdentity } from '../session/store/transcripts.js';
import { readTurnActivities } from '../turn/turn-activities.js';
import { quiet } from '../runtime/lifecycle-log.js';

const VERSION = 1;
/** Past this many blocks an update writes the index again as one: opening reads each block's line. */
const MAX_BLOCKS = 64;
/** At most this much is read at once for messages' text, unless one message is larger; ranges closer than GAP_BYTES are read as one. */
const READ_BYTES = 8 * 1024 * 1024;
const GAP_BYTES = 256 * 1024;
/** An update writes what it has made into a block once it holds this much: a log read whole is not held whole. Less
 * goes in the update's final block, so an update that adds a little is one block. */
const FLUSH_BYTES = 8 * 1024 * 1024;

export interface MessageDoc {
  role: 'user' | 'assistant';
  /** Content, then one block per tool call. Matched case-insensitively
   * (corpus.ts indexOfWord, the query's `i` pattern), so no lower-cased copy is kept. */
  text: string;
  /** Where the tool calls start in `text` (its length when there are none). */
  contentLength: number;
  /** Identifies this message's text across a conversation's branches, which
   * share history: one mention found in a fork and its parent is one. */
  fingerprint: string;
}

/** What hindsight shows of a message besides what it said: who answered, and the tool calls' labels. */
export interface MessageExtra {
  origin?: Pick<MessageOrigin, 'harness' | 'provider' | 'model'>;
  tools?: string[];
}

/** One message of a chat, without its text: where it is in the index file. */
export interface IndexedMessage {
  role: 'user' | 'assistant';
  /** Characters of its text, and of its content (the text's start). */
  length: number;
  contentLength: number;
  fingerprint: string;
  /** The text's hash: the fingerprint's last part. */
  hash: string;
  /** Its bytes in the index file: the text (content first), then the extra. -1: not in the file (`held`). */
  at: number;
  contentBytes: number;
  textBytes: number;
  extraBytes: number;
}

/** One tool call as a line of text: its label, failed or not, and the
 * output it kept. */
function activityText(event: { kind: string; label: string; id?: string; agent?: boolean; output?: readonly string[] }): string {
  const status = event.kind === 'tool-error' ? ' (failed)' : event.kind === 'tool-start' ? ' (not finished)' : '';
  // A subagent's call carries the handle hindsight(agent=...) opens its own record with.
  const handle = event.agent && event.id ? ` [agent ${event.id}]` : '';
  const output = (event.output ?? []).map((line) => `    ${line}`);
  return [`  ⏺ ${event.label}${handle}${status}`, ...output].join('\n');
}

/** FNV-1a over the text, in base 36: identity, not security. Vectors are keyed by it: never changed. */
function textHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

const fingerprintOf = (role: string, length: number, hash: string): string => `${role}:${length}:${hash}`;

/** A message as searchable text (and its text's hash), with what hindsight shows of it. */
function messageDoc(message: TranscriptMessage): { doc: MessageDoc; hash: string; extra: MessageExtra } {
  const content = message.content ?? '';
  const calls = message.role === 'assistant' ? readTurnActivities(message.activities, content.length) : [];
  const text = calls.length ? `${content}\n${calls.map((activity) => activityText(activity.event)).join('\n')}` : content;
  const tools = calls.map((activity) => activity.event.label).filter(Boolean);
  const origin = message.origin;
  const hash = textHash(text);
  return {
    doc: { role: message.role, text, contentLength: content.length, fingerprint: fingerprintOf(message.role, text.length, hash) },
    hash,
    extra: {
      ...(origin ? { origin: { ...(origin.harness ? { harness: origin.harness } : {}), provider: origin.provider, model: origin.model } } : {}),
      ...(tools.length ? { tools } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

type Row = [role: string, length: number, contentLength: number, hash: string, contentBytes: number, textBytes: number, extraBytes: number];

interface BlockLine {
  /** A log's block: where its records start, and where they end with the log as it was read. */
  from?: number;
  place?: LogPlace;
  final?: boolean;
  skipped?: number;
  legacy?: LegacyBase;
  /** The journal's bytes after the messages', or null: the block's records ended it. Absent: they did not set it. */
  pending?: number | null;
  m: Row[];
  bytes: number;
}

type Header = { v: number; log?: true; json?: string };

/** What the index holds, up to its last final block. */
interface IndexState {
  header: Header;
  messages: IndexedMessage[];
  skipped: number;
  legacy: LegacyBase | undefined;
  /** Where the journal last set is, or null: ended, or none set. */
  pending: { at: number; bytes: number } | null;
  place: LogPlace | undefined;
  blocks: number;
  /** Where the last final block ends. */
  end: number;
}

export function messageIndexPath(id: string): string {
  return join(sessionsDirectory(), safeRecordFileName(id), 'search-index');
}

/** What the index and the conversation tools read and write, for a call's log line (engine.ts). */
export interface IndexStats {
  /** Index bytes read for messages' text and details, and log bytes read to bring indexes up to date. */
  textBytes: number;
  logBytes: number;
  /** Indexes appended to, and written whole. */
  appended: number;
  written: number;
}

export const newIndexStats = (): IndexStats => ({ textBytes: 0, logBytes: 0, appended: 0, written: 0 });

async function readAt(handle: FileHandle, buffer: Buffer, length: number, position: number): Promise<number> {
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return done;
}

/** The line starting at `at`, and where the next starts; undefined when the file ends before its newline. */
async function lineAt(handle: FileHandle, at: number, size: number): Promise<{ line: string; next: number } | undefined> {
  const parts: Buffer[] = [];
  for (let position = at; position < size;) {
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size - position));
    const read = await readAt(handle, buffer, buffer.length, position);
    if (!read) return undefined;
    const newline = buffer.subarray(0, read).indexOf(10);
    if (newline >= 0) {
      parts.push(buffer.subarray(0, newline));
      return { line: Buffer.concat(parts).toString('utf8'), next: position + newline + 1 };
    }
    parts.push(buffer.subarray(0, read));
    position += read;
  }
  return undefined;
}

const parseJson = (line: string): unknown => { try { return JSON.parse(line) as unknown; } catch { return undefined; } }; // fallback-ok: a line that is not JSON ends what the index holds there

const isRow = (row: unknown): row is Row => Array.isArray(row) && row.length === 7 && typeof row[0] === 'string' && typeof row[3] === 'string'
  && [1, 2, 4, 5, 6].every((index) => Number.isSafeInteger(row[index]) && (row[index] as number) >= 0);

/** The index as far as its last final block, or undefined when it holds nothing that can be used: another version,
 * or blocks that do not follow on from each other. */
async function readState(handle: FileHandle): Promise<IndexState | undefined> {
  const size = (await handle.stat()).size;
  const head = await lineAt(handle, 0, size);
  const header = head ? parseJson(head.line) as Header | undefined : undefined;
  if (!head || !header || header.v !== VERSION || (header.log !== true && typeof header.json !== 'string')) return undefined;
  const messages: IndexedMessage[] = [];
  let committed: IndexState | undefined;
  let skipped = 0;
  let legacy: LegacyBase | undefined;
  let pending: IndexState['pending'] = null;
  let place: LogPlace | undefined;
  let blocks = 0;
  for (let at = head.next; at < size;) {
    const read = await lineAt(handle, at, size);
    const block = read ? parseJson(read.line) as BlockLine | undefined : undefined;
    // A block cut short (a crash mid-write, or one being written now) or not one at all: the index ends before it.
    if (!read || !block || !Array.isArray(block.m) || !Number.isSafeInteger(block.bytes) || read.next + block.bytes > size) break;
    if (header.log) {
      const next = block.place;
      if (!next || typeof next.gen !== 'string' || block.from !== (place?.consumed ?? 0) || (place && (next.gen !== place.gen || next.ino !== place.ino))) return undefined;
      place = next;
    }
    let offset = read.next;
    for (const row of block.m) {
      if (!isRow(row)) return undefined;
      const [role, length, contentLength, hash, contentBytes, textBytes, extraBytes] = row;
      messages.push({ role: role as MessageDoc['role'], length, contentLength, fingerprint: fingerprintOf(role, length, hash), hash, at: offset, contentBytes, textBytes, extraBytes });
      offset += textBytes + extraBytes;
    }
    if (block.pending !== undefined) pending = typeof block.pending === 'number' && block.pending > 0 ? { at: offset, bytes: block.pending } : null;
    skipped += block.skipped ?? 0;
    if (block.legacy) legacy = block.legacy;
    blocks += 1;
    at = read.next + block.bytes;
    if (block.final) committed = { header, messages: messages.slice(), skipped, legacy, pending, place, blocks, end: at };
  }
  return committed;
}

/** The index file opened, and what it holds; undefined when there is none. */
async function openIndex(path: string): Promise<{ handle: FileHandle; state: IndexState | undefined } | undefined> {
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    return { handle, state: await readState(handle) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

type Source = { log: { ino: number; size: number; mtimeMs: number } } | { json: string };

/** Where the chat's messages are now: its log, or (no log) its `<id>.json` files; undefined when it has neither. */
async function sourceOf(id: string): Promise<Source | undefined> {
  const log = await stat(sessionLogPath(id)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (log) return { log: { ino: log.ino, size: log.size, mtimeMs: log.mtimeMs } };
  const json = await transcriptIdentity(id);
  return json === undefined ? undefined : { json };
}

/** Whether the index holds the chat as it is now, so it is read without a lock or the log. */
function current(state: IndexState | undefined, source: Source): boolean {
  if (!state) return false;
  if ('json' in source) return state.header.json === source.json;
  const place = state.place;
  return state.header.log === true && !!place && place.ino === source.log.ino && place.size === source.log.size && place.mtimeMs === source.log.mtimeMs;
}

/** Messages made into blocks, a part of the log at a time. */
class Blocks {
  private rows: Row[] = [];
  private parts: Buffer[] = [];
  private bytes = 0;

  add(message: TranscriptMessage): void {
    const { doc, hash, extra } = messageDoc(message);
    const text = Buffer.from(doc.text, 'utf8');
    const extraText = extra.origin || extra.tools ? JSON.stringify(extra) : '';
    const extraBuffer = Buffer.from(extraText, 'utf8');
    const contentBytes = Buffer.byteLength(doc.text.slice(0, doc.contentLength), 'utf8');
    this.rows.push([doc.role, doc.text.length, doc.contentLength, hash, contentBytes, text.length, extraBuffer.length]);
    this.parts.push(text, extraBuffer);
    this.bytes += text.length + extraBuffer.length;
  }

  /** The text and extra bytes made since the last block. */
  get size(): number { return this.bytes; }

  /** What was added since the last block, as one, with `line`'s other fields. */
  take(line: Omit<BlockLine, 'm' | 'bytes'>, pendingTurn?: PendingTurn): Buffer {
    const journal = pendingTurn ? Buffer.from(JSON.stringify(pendingTurn), 'utf8') : undefined;
    const block: BlockLine = { ...line, ...(journal ? { pending: journal.length } : {}), m: this.rows, bytes: this.bytes + (journal?.length ?? 0) };
    const out = Buffer.concat([Buffer.from(`${JSON.stringify(block)}\n`, 'utf8'), ...this.parts, ...(journal ? [journal] : [])]);
    this.rows = [];
    this.parts = [];
    this.bytes = 0;
    return out;
  }
}

/** Where blocks are written: the index itself (appended after its last final block), or a new file renamed over it. */
class Out {
  private constructor(private readonly handle: FileHandle, private at: number, private readonly temporary?: string) {}

  static async append(path: string, end: number): Promise<Out> {
    const handle = await open(path, 'r+');
    // What follows the last final block is an update that did not finish: written over.
    await handle.truncate(end);
    return new Out(handle, end);
  }

  static async fresh(path: string): Promise<Out> {
    // Temporaries are only ever written under the lock this runs under: any left is a crashed update's.
    const directory = dirname(path);
    for (const name of await readdir(directory)) {
      if (name.startsWith(`${basename(path)}.`) && name.endsWith('.tmp')) await unlink(join(directory, name)).catch(quiet('search/message-index'));
    }
    const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    return new Out(await open(temporary, 'wx', 0o600), 0, temporary);
  }

  async write(data: Buffer): Promise<void> {
    let done = 0;
    while (done < data.length) {
      const { bytesWritten } = await this.handle.write(data, done, data.length - done, this.at + done);
      done += bytesWritten;
    }
    this.at += data.length;
  }

  /** Copies [from, to) of `source`. */
  async copy(source: FileHandle, from: number, to: number): Promise<void> {
    const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, Math.max(1, to - from)));
    for (let position = from; position < to;) {
      const read = await readAt(source, buffer, Math.min(buffer.length, to - position), position);
      if (!read) throw new Error('the search index ended while it was being copied');
      await this.write(buffer.subarray(0, read));
      position += read;
    }
  }

  /** Closes it, and puts a new file in place of the index. */
  async finish(path: string): Promise<void> {
    await this.handle.close();
    if (this.temporary) await replaceWith(this.temporary, path);
  }

  async abandon(): Promise<void> {
    await this.handle.close().catch(quiet('search/message-index'));
    if (this.temporary) await unlink(this.temporary).catch(quiet('search/message-index'));
  }
}

const headerLine = (header: Header): Buffer => Buffer.from(`${JSON.stringify(header)}\n`, 'utf8');

/** The blocks of `state` as one, at the start of `out`: what the index held, copied. */
async function copyAsOne(out: Out, source: FileHandle, state: IndexState): Promise<void> {
  const rows: Row[] = state.messages.map((message) => [message.role, message.length, message.contentLength, message.hash, message.contentBytes, message.textBytes, message.extraBytes]);
  const bytes = state.messages.reduce((sum, message) => sum + message.textBytes + message.extraBytes, 0) + (state.pending?.bytes ?? 0);
  const block: BlockLine = {
    from: 0, ...(state.place ? { place: state.place } : {}), final: true, ...(state.skipped ? { skipped: state.skipped } : {}),
    ...(state.legacy ? { legacy: state.legacy } : {}), pending: state.pending?.bytes ?? null, m: rows, bytes,
  };
  await out.write(Buffer.from(`${JSON.stringify(block)}\n`, 'utf8'));
  // Each message's bytes, run by run: a block's messages are contiguous.
  let runFrom = -1;
  let runTo = -1;
  for (const message of state.messages) {
    if (message.at !== runTo) {
      if (runFrom >= 0) await out.copy(source, runFrom, runTo);
      runFrom = message.at;
    }
    runTo = message.at + message.textBytes + message.extraBytes;
  }
  if (runFrom >= 0) await out.copy(source, runFrom, runTo);
  if (state.pending) await out.copy(source, state.pending.at, state.pending.at + state.pending.bytes);
}

/** Brings the index up to the log: appends what was added since its last final block, or writes it again. */
async function updateFromLog(id: string, path: string, old: { handle: FileHandle; state: IndexState | undefined } | undefined, stats: IndexStats): Promise<boolean> {
  const state = old?.state?.header.log ? old.state : undefined;
  const blocks = new Blocks();
  let out: Out | undefined;
  let from = 0;
  let wrote = false;
  try {
    const read = await streamChatLog(id, (message) => blocks.add(message), {
      ...(state?.place ? { from: state.place } : {}),
      start: async (whole) => {
        if (!whole && state && state.blocks < MAX_BLOCKS) {
          out = await Out.append(path, state.end);
          from = state.place!.consumed;
          return;
        }
        out = await Out.fresh(path);
        await out.write(headerLine({ v: VERSION, log: true }));
        if (!whole && state) {
          await copyAsOne(out, old!.handle, state);
          from = state.place!.consumed;
        }
      },
      flush: async (place) => {
        if (blocks.size < FLUSH_BYTES) return;
        await out!.write(blocks.take({ from, place }));
        from = place.consumed;
      },
    });
    if (!read) return false;
    stats.logBytes += read.place.consumed - (read.whole ? 0 : state?.place?.consumed ?? 0);
    await out!.write(blocks.take({
      from, place: read.place, final: true, ...(read.skipped ? { skipped: read.skipped } : {}), ...(read.legacy ? { legacy: read.legacy } : {}),
      ...(read.pending && !read.pending.turn ? { pending: null } : {}),
    }, read.pending?.turn));
    await out!.finish(path);
    wrote = true;
    if (read.whole || !state || state.blocks >= MAX_BLOCKS) stats.written += 1;
    else stats.appended += 1;
    await markLogged(id);
    return true;
  } finally {
    if (!wrote) await out?.abandon();
  }
}

/** Writes the index of a chat with no log: one block. */
async function writeFromJson(id: string, path: string, identity: string, stats: IndexStats): Promise<boolean> {
  const transcript = await readUnloggedTranscript(id);
  if (!transcript) return false;
  const blocks = new Blocks();
  for (const message of transcript.messages ?? []) blocks.add(message);
  const out = await Out.fresh(path);
  let wrote = false;
  try {
    await out.write(headerLine({ v: VERSION, json: identity }));
    await out.write(blocks.take({ final: true, ...(transcript.pendingTurn ? {} : { pending: null }) }, transcript.pendingTurn));
    await out.finish(path);
    wrote = true;
    stats.written += 1;
    return true;
  } finally {
    if (!wrote) await out.abandon();
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** One chat's index, open: its messages without their text, and their text when asked for. Close it. */
export class ChatIndex {
  /** The messages (see IndexedMessage), then any `<id>.json` gained that the log has not taken in (`held`). */
  readonly messages: readonly IndexedMessage[];
  /** Records of the log that could not be read (damaged, or a line too long to hold): in no message here. */
  readonly skipped: number;

  constructor(
    readonly id: string,
    private readonly handle: FileHandle,
    private readonly state: IndexState,
    private readonly held: ReadonlyArray<{ doc: MessageDoc; hash: string; extra: MessageExtra }>,
    private readonly heldPending: { turn: PendingTurn | undefined } | undefined,
    private readonly stats: IndexStats,
  ) {
    this.messages = held.length ? [...state.messages, ...held.map(({ doc, hash }) => heldMessage(doc, hash))] : state.messages;
    this.skipped = state.skipped;
  }

  /** The running turn's journal as the chat's files last recorded it (transcripts.ts streamedTurn adds its streamed step). */
  async pendingTurn(): Promise<PendingTurn | undefined> {
    if (this.heldPending) return this.heldPending.turn;
    const pending = this.state.pending;
    if (!pending) return undefined;
    const buffer = Buffer.allocUnsafe(pending.bytes);
    await readAt(this.handle, buffer, pending.bytes, pending.at);
    this.stats.textBytes += pending.bytes;
    return JSON.parse(buffer.toString('utf8')) as PendingTurn;
  }

  /** The text of each message in `indices` (ascending), in that order. */
  async docs(indices: readonly number[], visit: (index: number, doc: MessageDoc) => void): Promise<void> {
    await this.read(indices, false, (index, buffer, start, message) => {
      visit(index, { role: message.role, text: buffer.toString('utf8', start, start + message.textBytes), contentLength: message.contentLength, fingerprint: message.fingerprint });
    }, (index, held) => visit(index, held.doc));
  }

  /** What each message in `indices` (ascending) said, without its tool calls, and its extra; in that order. */
  async details(indices: readonly number[], visit: (index: number, content: string, extra: MessageExtra) => void): Promise<void> {
    await this.read(indices, true, (index, buffer, start, message) => {
      const extra = message.extraBytes ? JSON.parse(buffer.toString('utf8', start + message.textBytes, start + message.textBytes + message.extraBytes)) as MessageExtra : {};
      visit(index, buffer.toString('utf8', start, start + message.contentBytes), extra);
    }, (index, held) => visit(index, held.doc.text.slice(0, held.doc.contentLength), held.extra));
  }

  async close(): Promise<void> {
    await this.handle.close();
  }

  /** Reads the messages' bytes (with their extra: `extra`) in as few reads as fit READ_BYTES, each read made while
   * the one before is handed out: two buffers, and the reading does not wait on the disk between. */
  private async read(
    indices: readonly number[], extra: boolean,
    onFile: (index: number, buffer: Buffer, start: number, message: IndexedMessage) => void,
    onHeld: (index: number, held: { doc: MessageDoc; extra: MessageExtra }) => void,
  ): Promise<void> {
    const filed = this.state.messages.length;
    const span = (message: IndexedMessage): number => message.textBytes + (extra ? message.extraBytes : 0);
    // Each read: a message and the ones after it that are near and fit. Held messages come after every filed one.
    const reads: Array<{ next: number; last: number; start: number; end: number }> = [];
    let next = 0;
    while (next < indices.length && indices[next]! < filed) {
      const start = this.state.messages[indices[next]!]!.at;
      let end = start + span(this.state.messages[indices[next]!]!);
      let last = next;
      while (last + 1 < indices.length && indices[last + 1]! < filed) {
        const message = this.state.messages[indices[last + 1]!]!;
        const to = message.at + span(message);
        if (message.at - end > GAP_BYTES || to - start > READ_BYTES) break;
        end = Math.max(end, to);
        last += 1;
      }
      reads.push({ next, last, start, end });
      next = last + 1;
    }
    const buffers = [Buffer.allocUnsafe(0), Buffer.allocUnsafe(0)];
    const fill = async (step: number): Promise<Buffer> => {
      const { start, end } = reads[step]!;
      const slot = step % 2;
      if (buffers[slot]!.length < end - start) buffers[slot] = Buffer.allocUnsafe(Math.max(end - start, Math.min(READ_BYTES, 1024 * 1024)));
      const read = await readAt(this.handle, buffers[slot]!, end - start, start);
      if (read < end - start) throw new Error(`the search index of ${this.id} ended before its messages did`);
      this.stats.textBytes += read;
      return buffers[slot]!;
    };
    let filling = reads.length ? fill(0) : undefined;
    try {
      for (let step = 0; step < reads.length; step += 1) {
        const current = filling!;
        filling = undefined;
        const buffer = await current;
        filling = step + 1 < reads.length ? fill(step + 1) : undefined;
        const { next: from, last, start } = reads[step]!;
        for (let index = from; index <= last; index += 1) onFile(indices[index]!, buffer, this.state.messages[indices[index]!]!.at - start, this.state.messages[indices[index]!]!);
      }
    } finally {
      // A visit threw while the next read was being made: that read ends before the caller closes the file.
      if (filling) await filling.catch(quiet('search/message-index'));
    }
    for (; next < indices.length; next += 1) onHeld(indices[next]!, this.held[indices[next]! - filed]!);
  }
}

function heldMessage(doc: MessageDoc, hash: string): IndexedMessage {
  return { role: doc.role, length: doc.text.length, contentLength: doc.contentLength, fingerprint: doc.fingerprint, hash, at: -1, contentBytes: 0, textBytes: 0, extraBytes: 0 };
}

/** The chat's index, brought up to its files and open; undefined when the chat has no stored transcript. Throws as
 * readSessionTranscript does for a log that is gone. */
export async function openChatIndex(id: string, stats: IndexStats = newIndexStats()): Promise<ChatIndex | undefined> {
  const path = messageIndexPath(id);
  let source = await sourceOf(id);
  if (!source) {
    // No transcript: or one whose log is gone, which this says.
    await readUnloggedTranscript(id);
    return undefined;
  }
  let opened = await openIndex(path);
  if (!current(opened?.state, source)) {
    await opened?.handle.close();
    opened = undefined;
    await ensurePrivateDirectory(dirname(path));
    let present = true;
    await withFileLock(`${path}.lock`, async () => {
      const old = await openIndex(path);
      try {
        source = await sourceOf(id);
        if (!source) { present = false; return; }
        if (current(old?.state, source)) return;
        present = 'log' in source ? await updateFromLog(id, path, old, stats) : await writeFromJson(id, path, source.json, stats);
      } finally { await old?.handle.close(); }
    });
    if (!present) {
      await readUnloggedTranscript(id);
      return undefined;
    }
    opened = await openIndex(path);
  } else if ('log' in source) await markLogged(id);
  if (!opened?.state) {
    await opened?.handle.close();
    throw new Error(`The search index of conversation ${id} could not be read after it was written (${path}).`);
  }
  // What a build that predates the log wrote into `<id>.json` since the log took it in (transcripts.ts legacyGain).
  const gained = opened.state.header.log ? await legacyGain(id, opened.state.legacy?.file ?? null).catch(async (error: unknown) => {
    await opened!.handle.close();
    throw error;
  }) : undefined;
  const held = (gained?.messages ?? []).map((message) => messageDoc(message));
  return new ChatIndex(id, opened.handle, opened.state, held, gained?.pending, stats);
}
