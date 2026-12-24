/** One conversation's messages as an append-only log, `sessions/<id>.jsonl`,
 * and its streaming journal, `sessions/<id>.pending`. The format, and how it
 * lives beside `<id>.json`, is in transcripts.ts; this file only reads and
 * writes it.
 *
 * Every line is one JSON object, ended by `\n`. The first is the header,
 * `{"v":2,"gen":"<random>","id":"<id>"}`; `gen` is new each time the file is
 * written whole, so an append is never mistaken for a new file that happens to
 * reuse an inode. Each later line is a record, applied in order:
 *
 * - `add`: messages appended to the history (`[]` says the history exists and
 *   is empty -- a chat whose messages were never set has none).
 * - `p`: the running turn's journal from here on; `null` ends it.
 * - `legacy`: how much of `<id>.json` the log has taken in (transcripts.ts).
 *
 * One record is one write: a turn's end (its prompt, its answer, the journal
 * closed) lands whole or not at all. A line without its `\n` is a write still
 * going on or one a crash cut short: it is not read, and the next append
 * starts on a fresh line so it can never join it. A complete line that does
 * not parse is skipped -- damage loses that record, never the chat.
 *
 * The streaming journal (a turn's answer so far, four times a second) is not
 * a record here: appended, it would add the whole answer again at every step;
 * overwritten in place at the log's tail, a crash mid-write can leave the
 * old record's end behind the new one's start -- a line that may even parse.
 * So it is `<id>.pending`: the journal whole, then each step as what changed
 * (see "The streaming journal" below), written whole again by rename once its
 * steps outweigh it. Not `<id>.turn`, the same journal for `<id>.json` (records.ts):
 * builds that predate the log remove that file whenever they write
 * `<id>.json` and lay it over their own copy of the chat. */

import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, open, readFile, stat, unlink } from 'node:fs/promises';
import type { HarnessSession } from '../model.js';
import { check, knownAs, lifecycle, quiet, type Check } from '../../runtime/lifecycle-log.js';
import { readLines } from './lines.js';
import { atomicWriteFile } from './files.js';
import { sessionLoggedPath, sessionLogPath, sessionPendingPath } from './paths.js';

export type TranscriptMessage = NonNullable<HarnessSession['messages']>[number];
export type PendingTurn = NonNullable<HarnessSession['pendingTurn']>;

/** What the log has taken in of `<id>.json` (transcripts.ts, "builds that
 * predate the log"). */
export interface LegacyBase {
  /** `<id>.json` as it was then (fileIdentity), or null: there was none. */
  file: string | null;
  /** How many messages it held, and their digest (messagesDigest). */
  count: number;
  digest: string;
  /** The digest of its running turn's journal (pendingDigest). */
  pending: string;
  /** The log's message count once it had taken them in. */
  at: number;
}

export interface LogRecord {
  add?: TranscriptMessage[];
  p?: PendingTurn | null;
  legacy?: LegacyBase;
}

const LOG_VERSION = 2;

/** One version of a log file, parsed. Never changed: a newer version is a new object. */
export interface ChatLog {
  readonly gen: string;
  /** Deep-frozen, and shared by every reader of this version. */
  readonly messages: readonly TranscriptMessage[];
  readonly hasMessages: boolean;
  readonly pending: PendingTurn | undefined;
  readonly legacy: LegacyBase | undefined;
  /** Written by a newer build (a header with another version): read as far as
   * this build understands it, and never written. */
  readonly foreign: boolean;
  readonly ino: number;
  readonly mtimeMs: number;
  /** The file's size when read, and how much of it ends in complete lines. */
  readonly size: number;
  readonly consumed: number;
  readonly skipped: number;
}

const STATS = { fullReads: 0, tailReads: 0, streamedReads: 0, appends: 0, rewrites: 0, bytesRead: 0, pendingWholes: 0, pendingSteps: 0, pendingBytes: 0 };
export function chatLogStats(): Readonly<typeof STATS> { return STATS; }

/**
 * The logs this process keeps parsed between reads, so the next read takes only what was appended. Least recently read
 * first, bounded by 128 MB of log file: kept without a bound, every chat a long-lived reader opened stayed
 * in its heap for good (a conversation-tools server at 3.9 GB, each IDE bridge ~700 MB within minutes, 2026-12-24).
 * The log just read is always kept, so a chat's own worker never re-reads its log whole, however large it grows.
 */
const cache = new Map<string, ChatLog>();
let cacheBudgetBytes = 128 * 1024 * 1024;
let cachedBytes = 0;
/** Test seam: the parsed-log cache's budget in log file bytes. Returns the one it replaces. */
export function setChatLogCacheBudget(bytes: number): number {
  const previous = cacheBudgetBytes;
  cacheBudgetBytes = bytes;
  return previous;
}

function remember(path: string, log: ChatLog): void {
  forget(path);
  cache.set(path, log);
  cachedBytes += log.size;
  for (const held of cache.keys()) {
    if (cachedBytes <= cacheBudgetBytes || held === path) break;
    forget(held);
  }
}
function forget(path: string): void {
  const held = cache.get(path);
  if (!held) return;
  cache.delete(path);
  cachedBytes -= held.size;
}

/** The log of `id` as this process last read it, without reading: possibly
 * behind the file (an append since), never ahead of it within its generation. */
export function cachedChatLog(id: string): ChatLog | undefined {
  return cache.get(sessionLogPath(id));
}
/** What the parsed-log cache holds: logs and their file bytes. */
export function chatLogCacheSize(): { logs: number; bytes: number } {
  return { logs: cache.size, bytes: cachedBytes };
}
export function resetChatLogCache(): void {
  cache.clear();
  cachedBytes = 0;
  pendingCache.clear();
  logged.clear();
}

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const item of Object.values(value)) deepFreeze(item);
}

/** `v` and `gen` first, at a fixed place: telling an append from a new file reads only that much. */
function generationPrefix(gen: string): string {
  return `{"v":${LOG_VERSION},"gen":${JSON.stringify(gen)}`;
}
function headerLine(gen: string, id: string): string {
  return `${generationPrefix(gen)},"id":${JSON.stringify(id)}}\n`;
}
const GEN_PREFIX_BYTES = 64;

interface Building {
  gen: string; foreign: boolean; hasMessages: boolean;
  /** The journal as the records read left it, and whether any of them set it. */
  pending: PendingTurn | undefined; pendingRead?: boolean;
  legacy: LegacyBase | undefined; skipped: number;
  /** Takes each message the log adds, in order: kept (loadChatLog), or handed on and let go (streamChatLog). */
  add: (message: TranscriptMessage) => void;
}

/** A Building that keeps what the log adds in `added`. */
function keeping(base: Omit<Building, 'add'>): { building: Building; added: TranscriptMessage[] } {
  const added: TranscriptMessage[] = [];
  return { building: { ...base, add: (message) => { added.push(message); } }, added };
}

/** One line of the log. `header`: the file's first line, which may be the `v`/`gen` header. */
function applyLine(into: Building, line: string, header: boolean): void {
  if (!line.trim()) return;
  const parsed = parseLine(line);
  if (header && parsed && 'v' in parsed) {
    into.gen = typeof parsed.gen === 'string' ? parsed.gen : '';
    into.foreign = parsed.v !== LOG_VERSION;
    return;
  }
  const record = parsed as LogRecord | undefined;
  if (!record || (record.add !== undefined && !Array.isArray(record.add))) { into.skipped += 1; return; }
  if (record.add) {
    into.hasMessages = true;
    for (const message of record.add) if (message && typeof message === 'object') into.add(message);
  }
  if (record.p !== undefined) {
    into.pending = record.p && typeof record.p === 'object' ? record.p : undefined;
    into.pendingRead = true;
  }
  if (record.legacy && typeof record.legacy === 'object') into.legacy = record.legacy;
}

function applyLines(into: Building, text: string, first: boolean): void {
  const lines = text.split('\n');
  lines.pop(); // text ends with `\n`: the last piece is empty
  lines.forEach((line, index) => applyLine(into, line, first && index === 0));
}

/** The records in [from, to) of the file, a line at a time (lines.ts): a log of any size is read. A line
 * too long to hold is counted as damaged (skipped) and the rest is read. Returns where the last whole line ends.
 * `flush` is awaited after each part of the file read, with where its last whole line ends. */
async function applyRange(into: Building, handle: import('node:fs/promises').FileHandle, from: number, to: number, first: boolean, flush?: (consumed: number) => Promise<void>): Promise<number> {
  let header = first;
  const end = await readLines(handle, from, to, (line) => {
    if (line === undefined) into.skipped += 1;
    else applyLine(into, line, header);
    header = false;
  }, flush);
  STATS.bytesRead += to - from;
  return end;
}

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { /* fallback-ok: a line that is not JSON is not a record */
    return undefined;
  }
}

async function readRange(handle: import('node:fs/promises').FileHandle, from: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, from + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  STATS.bytesRead += done;
  return done === length ? buffer : buffer.subarray(0, done);
}

/** The log of `id` as it is on disk now, or undefined when it has none. Reads
 * only what was appended since the cached version when that is all that changed.
 * `keep: false`: a log not already cached is read and not cached (a reader of
 * some other conversation that needs it whole once). */
export async function loadChatLog(id: string, options: { keep?: boolean } = {}): Promise<ChatLog | undefined> {
  const path = sessionLogPath(id);
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!handle) {
    forget(path);
    return undefined;
  }
  try {
    const info = await handle.stat();
    const cached = cache.get(path);
    if (cached && cached.ino === info.ino && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      remember(path, cached);
      return cached;
    }
    let log: ChatLog;
    if (cached && cached.ino === info.ino && info.size > cached.size && cached.gen
      && (await readRange(handle, 0, GEN_PREFIX_BYTES)).toString('utf8').startsWith(generationPrefix(cached.gen))) {
      log = await readTail(handle, cached, info);
    } else log = await readWhole(handle, info);
    if (log.skipped > (cached?.gen === log.gen ? cached.skipped : 0)) lifecycle('store.log-damaged', { session: id, skipped: log.skipped });
    if (options.keep !== false || cached) remember(path, log);
    return log;
  } finally {
    await handle.close();
  }
}

/** Where a reader of a log left off (streamChatLog): the log's generation and file, how much of it ends in complete
 * lines, and its size and time then. A reader that keeps what it read (search's message index) reads only what was
 * appended since. */
export interface LogPlace {
  gen: string;
  ino: number;
  consumed: number;
  size: number;
  mtimeMs: number;
}

/** What streamChatLog read, besides the messages it handed on. */
export interface LogRead {
  /** Read from the start: there was no place to go on from, or the log is no longer its continuation. */
  whole: boolean;
  /** Where this read left off. */
  place: LogPlace;
  /** The last `legacy` record read, and the last `p` (the running turn's journal; `turn` undefined: it ended). */
  legacy?: LegacyBase;
  pending?: { turn: PendingTurn | undefined };
  /** Records read that could not be (damaged, or a line too long to hold: lines.ts). */
  skipped: number;
}

/** Whether the log at `info` goes on from `from`: the same file, grown or as it was, and not rewritten in place (the
 * same size at another time) -- loadChatLog's rule for reading only a log's tail. */
function continues(from: LogPlace | undefined, info: { ino: number; size: number; mtimeMs: number }): from is LogPlace {
  if (!from?.gen || from.ino !== info.ino || info.size < from.size) return false;
  return info.size > from.size || info.mtimeMs === from.mtimeMs;
}

/** The records of `id`'s log a line at a time, each message one adds handed to `visit` in order and let go, and the log
 * not cached: a reader of every conversation holds one record at a time, never a whole log. From `from` on when the
 * log still continues it (nothing at all when it has not changed since), else from the start. `start` is told which,
 * before the first message; `flush` is awaited after each part of the file read (lines.ts) with where it stands, so a
 * reader that writes what it is handed holds only that part. Undefined when the chat has no log. */
export async function streamChatLog(
  id: string, visit: (message: TranscriptMessage) => void,
  options: { from?: LogPlace; start?: (whole: boolean) => Promise<void> | void; flush?: (place: LogPlace) => Promise<void> } = {},
): Promise<LogRead | undefined> {
  const path = sessionLogPath(id);
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    const from = options.from;
    if (continues(from, info) && info.size === from.size) {
      await options.start?.(false);
      return { whole: false, place: from, skipped: 0 };
    }
    const tail = continues(from, info)
      && (await readRange(handle, 0, GEN_PREFIX_BYTES)).toString('utf8').startsWith(generationPrefix(from.gen));
    await options.start?.(!tail);
    const seen = { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs };
    STATS.streamedReads += 1;
    const read: Building = { gen: tail ? from.gen : '', foreign: false, hasMessages: false, pending: undefined, pendingRead: false, legacy: undefined, skipped: 0, add: visit };
    const flush = options.flush;
    const consumed = await applyRange(read, handle, tail ? from.consumed : 0, info.size, !tail, flush && ((at) => flush({ gen: read.gen, consumed: at, ...seen })));
    // Read once: a reader that keeps what it read (the message index) is not handed these records again.
    if (read.skipped) lifecycle('store.log-damaged', { session: id, skipped: read.skipped });
    return {
      whole: !tail, place: { gen: read.gen, consumed, ...seen },
      ...(read.legacy ? { legacy: read.legacy } : {}), ...(read.pendingRead ? { pending: { turn: read.pending } } : {}), skipped: read.skipped,
    };
  } finally {
    await handle.close();
  }
}

async function readWhole(handle: import('node:fs/promises').FileHandle, info: { ino: number; size: number; mtimeMs: number }): Promise<ChatLog> {
  STATS.fullReads += 1;
  const { building, added } = keeping({ gen: '', foreign: false, hasMessages: false, pending: undefined, legacy: undefined, skipped: 0 });
  const end = await applyRange(building, handle, 0, info.size, true);
  deepFreeze(added);
  return {
    gen: building.gen, messages: Object.freeze(added), hasMessages: building.hasMessages, pending: building.pending,
    legacy: building.legacy, foreign: building.foreign, ino: info.ino, mtimeMs: info.mtimeMs,
    size: info.size, consumed: end, skipped: building.skipped,
  };
}

async function readTail(handle: import('node:fs/promises').FileHandle, cached: ChatLog, info: { ino: number; size: number; mtimeMs: number }): Promise<ChatLog> {
  STATS.tailReads += 1;
  const { building, added } = keeping({
    gen: cached.gen, foreign: cached.foreign, hasMessages: cached.hasMessages, pending: cached.pending,
    legacy: cached.legacy, skipped: cached.skipped,
  });
  const end = await applyRange(building, handle, cached.consumed, info.size, false);
  deepFreeze(added);
  return {
    gen: cached.gen,
    // A new array (the one readers hold is frozen); its messages are shared.
    messages: added.length ? Object.freeze([...cached.messages, ...added]) : cached.messages,
    hasMessages: building.hasMessages, pending: building.pending, legacy: building.legacy, foreign: cached.foreign,
    ino: info.ino, mtimeMs: info.mtimeMs, size: info.size, consumed: end, skipped: building.skipped,
  };
}

function recordLine(record: LogRecord): string {
  return `${JSON.stringify(record)}\n`;
}

/** Appends records to the log `log` was read from, as one write. The caller
 * holds the conversation's lock and read `log` under it. `durable`: synced
 * before this returns (a turn's end; a streamed step is not). */
export async function appendChatLog(id: string, log: ChatLog, records: readonly LogRecord[], options: { durable: boolean }): Promise<void> {
  if (log.foreign) throw new Error(`the history of conversation ${id} was written by a newer ClikCode; this one does not change it`);
  if (!records.length) return;
  // A torn last line (a crash mid-append) is closed first, so this record starts a line of its own.
  const text = (log.consumed === log.size ? '' : '\n') + records.map(recordLine).join('');
  // Never created here: a log that is gone was removed on purpose (a delete).
  const handle = await open(sessionLogPath(id), constants.O_WRONLY | constants.O_APPEND);
  try {
    await handle.writeFile(text);
    if (options.durable) await handle.sync();
  } finally {
    await handle.close();
  }
  STATS.appends += 1;
}

interface LogContent {
  messages?: readonly TranscriptMessage[];
  pending?: PendingTurn;
  legacy?: LegacyBase;
}

/** The text of a whole log holding `content`, one line per message. */
export function chatLogText(id: string, content: LogContent): string {
  const parts = [headerLine(randomBytes(8).toString('hex'), id)];
  if (content.legacy) parts.push(recordLine({ legacy: content.legacy }));
  if (content.messages) {
    if (!content.messages.length) parts.push(recordLine({ add: [] }));
    for (const message of content.messages) parts.push(`{"add":[${JSON.stringify(message)}]}\n`);
  }
  if (content.pending) parts.push(recordLine({ p: content.pending }));
  return parts.join('');
}

/** Replaces the whole log (a new conversation, a history rewritten: undo,
 * clear). Atomic and synced: a reader sees the old file or the new one. */
export async function writeChatLog(id: string, content: LogContent): Promise<void> {
  await atomicWriteFile(sessionLogPath(id), chatLogText(id, content));
  STATS.rewrites += 1;
}

/** Parses log text the way loadChatLog does (migration checks what it wrote). */
export function parseChatLog(text: string): Pick<ChatLog, 'messages' | 'hasMessages' | 'pending' | 'legacy' | 'skipped'> {
  const end = text.lastIndexOf('\n') + 1;
  const { building, added } = keeping({ gen: '', foreign: false, hasMessages: false, pending: undefined, legacy: undefined, skipped: 0 });
  applyLines(building, text.slice(0, end), true);
  return { messages: added, hasMessages: building.hasMessages, pending: building.pending, legacy: building.legacy, skipped: building.skipped + (end < text.length ? 1 : 0) };
}

// ---------------------------------------------------------------------------
// The streaming journal
// ---------------------------------------------------------------------------

// `<id>.pending` is the running turn's journal, saved several times a second while it streams. Its first line is the journal
// whole -- exactly what builds before this wrote as the whole file, so they still read it -- and each later line is a STEP: what
// changed since the line before. A field set or dropped; a string that only grew, by what it grew; a list (activities, marks...)
// from the first item that changed. Written whole at every save, a long turn's journal (1,801 activities and 1,412 marks, 2.6 MB,
// 2026-12-24) cost gigabytes of writes an hour per running chat, and every reader parsed it all again for each save. A step is
// appended; the file is written whole again, atomically by rename, only once its steps outweigh its first line, so a turn writes a
// few times its journal's final size in all. A reader that has read the file reads only the steps after what it read. A line
// without its `\n` is an append still going on, or one a crash cut short: not read, as in the log.

/** One field of the journal as the file holds it: a list item by item, anything else whole (and a string's own text). */
type PendingField = { list: string[] } | { json: string; text?: string };
type PendingImage = Map<string, PendingField>;

interface CachedPending {
  ino: number; mtimeMs: number; size: number;
  /** Bytes of the file read or written, all of them whole lines, and its first bytes: an append continues exactly these. */
  consumed: number; head: string;
  turn: PendingTurn;
  /** Set where this process wrote the file: the journal as written, the first line's bytes and the steps' since. */
  written?: { image: PendingImage; base: number; steps: number };
}
const pendingCache = new Map<string, CachedPending>();
const PENDING_HEAD_BYTES = 64;

function pendingImage(turn: PendingTurn): PendingImage {
  const image: PendingImage = new Map();
  for (const [key, value] of Object.entries(turn)) {
    if (value === undefined) continue;
    image.set(key, Array.isArray(value) ? { list: value.map((item) => JSON.stringify(item)) } : { json: JSON.stringify(value), ...(typeof value === 'string' ? { text: value } : {}) });
  }
  return image;
}

function imageText(image: PendingImage): string {
  return `{${[...image].map(([key, field]) => `${JSON.stringify(key)}:${'list' in field ? `[${field.list.join(',')}]` : field.json}`).join(',')}}`;
}

/** The step from `before` to `after`, as one line without its `\n`; undefined when nothing changed. */
function pendingStep(before: PendingImage, after: PendingImage): string | undefined {
  const set: string[] = [], grow: string[] = [], lists: string[] = [], unset: string[] = [];
  for (const [key, field] of after) {
    const old = before.get(key);
    const name = JSON.stringify(key);
    if ('list' in field) {
      const held = old && 'list' in old ? old.list : [];
      let from = 0;
      while (from < field.list.length && from < held.length && field.list[from] === held[from]) from += 1;
      if (old && 'list' in old && from === field.list.length && from === held.length) continue;
      lists.push(`${name}:[${[String(from), ...field.list.slice(from)].join(',')}]`);
    } else if (!old || 'list' in old || old.json !== field.json) {
      if (old && !('list' in old) && old.text !== undefined && field.text !== undefined && field.text.startsWith(old.text)) grow.push(`${name}:${JSON.stringify(field.text.slice(old.text.length))}`);
      else set.push(`${name}:${field.json}`);
    }
  }
  for (const key of before.keys()) if (!after.has(key)) unset.push(JSON.stringify(key));
  if (!set.length && !grow.length && !lists.length && !unset.length) return undefined;
  const parts = [`"step":1`];
  if (set.length) parts.push(`"set":{${set.join(',')}}`);
  if (grow.length) parts.push(`"grow":{${grow.join(',')}}`);
  if (lists.length) parts.push(`"lists":{${lists.join(',')}}`);
  if (unset.length) parts.push(`"unset":[${unset.join(',')}]`);
  return `{${parts.join(',')}}`;
}

/** `turn` with one step laid over it (a new object; `turn` is not changed), or undefined when the line is not a step that fits it. */
function applyPendingStep(turn: PendingTurn, line: string): PendingTurn | undefined {
  let step: { step?: unknown; set?: Record<string, unknown>; grow?: Record<string, unknown>; lists?: Record<string, unknown>; unset?: unknown };
  try { step = JSON.parse(line); } catch { return undefined; }
  if (!step || step.step !== 1) return undefined;
  const next: Record<string, unknown> = { ...turn };
  for (const [key, value] of Object.entries(step.set ?? {})) next[key] = value;
  for (const [key, value] of Object.entries(step.grow ?? {})) {
    if (typeof next[key] !== 'string' || typeof value !== 'string') return undefined;
    next[key] = next[key] + value;
  }
  for (const [key, value] of Object.entries(step.lists ?? {})) {
    const held = Array.isArray(next[key]) ? next[key] as unknown[] : [];
    if (!Array.isArray(value) || !Number.isInteger(value[0]) || value[0] < 0 || value[0] > held.length) return undefined;
    next[key] = [...held.slice(0, value[0]), ...value.slice(1)];
  }
  if (step.unset !== undefined) {
    if (!Array.isArray(step.unset)) return undefined;
    for (const key of step.unset) delete next[String(key)];
  }
  return next as PendingTurn;
}

const isTurn = (value: unknown): value is PendingTurn => Boolean(value) && typeof value === 'object' && typeof (value as PendingTurn).startedAt === 'string';

/** The journal a file's text holds, and how many of its bytes that took (whole lines only). A file from a build before this is
 * one JSON object without a `\n`. A step that does not fit ends the read there: the journal as of the step before. */
export function parsePendingText(text: string): { turn: PendingTurn; consumed: number } | undefined {
  const end = text.lastIndexOf('\n') + 1;
  if (end === 0) {
    const turn: unknown = JSON.parse(text);
    return isTurn(turn) ? { turn, consumed: Buffer.byteLength(text) } : undefined;
  }
  const lines = text.slice(0, end - 1).split('\n');
  let turn: unknown = JSON.parse(lines[0]!);
  if (!isTurn(turn)) return undefined;
  let consumed = Buffer.byteLength(lines[0]!) + 1;
  for (const line of lines.slice(1)) {
    const next = applyPendingStep(turn as PendingTurn, line);
    if (!next) break;
    turn = next;
    consumed += Buffer.byteLength(line) + 1;
  }
  return { turn: turn as PendingTurn, consumed };
}

/** The running turn's journal as its answer streams, newer than the log's `p` for the same turn. A step appended when this
 * process wrote the file and nothing has replaced it since, else the journal whole, atomically; unsynced either way: a crash
 * keeps the previous step, or the log's `p`. */
export async function storePendingFile(id: string, turn: PendingTurn): Promise<void> {
  const path = sessionPendingPath(id);
  const image = pendingImage(turn);
  const held = pendingCache.get(path);
  if (held?.written && held.turn.startedAt === turn.startedAt && held.turn.turnId === turn.turnId) {
    const info = await stat(path).catch(quiet('session/store/chat-log'));
    if (info && info.ino === held.ino && info.size === held.size && info.mtimeMs === held.mtimeMs) {
      const step = pendingStep(held.written.image, image);
      if (step === undefined) {
        pendingCache.set(path, { ...held, turn, written: { ...held.written, image } });
        return;
      }
      const bytes = Buffer.byteLength(step) + 1;
      if (held.written.steps + bytes <= held.written.base) {
        await appendFile(path, `${step}\n`);
        STATS.pendingSteps += 1;
        STATS.pendingBytes += bytes;
        const after = await stat(path).catch(quiet('session/store/chat-log'));
        if (after) pendingCache.set(path, { ino: after.ino, mtimeMs: after.mtimeMs, size: after.size, consumed: held.consumed + bytes, head: held.head, turn, written: { image, base: held.written.base, steps: held.written.steps + bytes } });
        else pendingCache.delete(path);
        return;
      }
    }
  }
  const text = `${imageText(image)}\n`;
  await atomicWriteFile(path, text, { durable: false });
  const base = Buffer.byteLength(text);
  STATS.pendingWholes += 1;
  STATS.pendingBytes += base;
  const info = await stat(path).catch(quiet('session/store/chat-log'));
  if (info) pendingCache.set(path, { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size, consumed: base, head: Buffer.from(text).subarray(0, PENDING_HEAD_BYTES).toString('latin1'), turn, written: { image, base, steps: 0 } });
  else pendingCache.delete(path);
}

/** The steps appended to a file this process has read, laid over what it read; undefined when the file is not that one grown. */
async function readPendingSteps(path: string, cached: CachedPending, size: number): Promise<{ turn: PendingTurn; consumed: number } | undefined> {
  const handle = await open(path, 'r').catch(quiet('session/store/chat-log'));
  if (!handle) return undefined;
  try {
    const head = (await readRange(handle, 0, Math.min(PENDING_HEAD_BYTES, size))).toString('latin1');
    if (head !== cached.head.slice(0, head.length) || (await readRange(handle, cached.consumed - 1, 1)).toString('latin1') !== '\n') return undefined;
    const text = (await readRange(handle, cached.consumed, size - cached.consumed)).toString('utf8');
    const end = text.lastIndexOf('\n') + 1;
    let turn = cached.turn;
    let consumed = cached.consumed;
    for (const line of end ? text.slice(0, end - 1).split('\n') : []) {
      const next = applyPendingStep(turn, line);
      if (!next) return undefined;
      turn = next;
      consumed += Buffer.byteLength(line) + 1;
    }
    return { turn, consumed };
  } finally {
    await handle.close();
  }
}

export async function loadPendingFile(id: string): Promise<PendingTurn | undefined> {
  const path = sessionPendingPath(id);
  const info = await stat(path).catch(quiet('session/store/chat-log'));
  if (!info) {
    pendingCache.delete(path);
    return undefined;
  }
  const cached = pendingCache.get(path);
  if (cached && cached.ino === info.ino && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.turn;
  try {
    const grown = cached && cached.ino === info.ino && info.size > cached.consumed ? await readPendingSteps(path, cached, info.size) : undefined;
    if (grown) {
      pendingCache.set(path, { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size, consumed: grown.consumed, head: cached!.head, turn: grown.turn });
      return grown.turn;
    }
    const buffer = await readFile(path);
    STATS.bytesRead += buffer.length;
    const read = parsePendingText(buffer.toString('utf8'));
    if (!read) return undefined;
    pendingCache.set(path, { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size, consumed: read.consumed, head: buffer.subarray(0, PENDING_HEAD_BYTES).toString('latin1'), turn: read.turn });
    return read.turn;
  } catch { /* fallback-ok: display: an unreadable streamed journal leaves the log's own pending turn standing; nothing is removed */
    return undefined;
  }
}

export async function removePendingFile(id: string): Promise<void> {
  const path = sessionPendingPath(id);
  pendingCache.delete(path);
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

/** Conversations known to have had a log, by path: what is asked of the disk once. */
const logged = new Set<string>();

/** Records that `id` has a log, durably, beside it (sessionLoggedPath). Called
 * wherever a log is found, so a log this build did not make is marked the
 * first time it is seen; made after the log, never before, so a crash between
 * leaves a log without its mark (marked next time), never a mark without a log. */
export async function markLogged(id: string): Promise<void> {
  const path = sessionLoggedPath(id);
  if (logged.has(path)) return;
  try {
    await (await open(path, 'wx', 0o600)).close();
  } catch (error) {
    // EEXIST: already marked. Anything else (a read-only disk) leaves this one unmarked until it can be.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return;
  }
  logged.add(path);
}

/** Whether `id` has ever had a log. A conversation that has, and has none now, lost
 * it: its history is not to be rebuilt from `<id>.json`, which is older. Known false only
 * when the mark is not there; a mark that cannot be read (EACCES, EIO) is unknown, and
 * unknown never rebuilds (transcripts.ts refuseLostLog). */
export async function hadLog(id: string): Promise<Check<boolean>> {
  const path = sessionLoggedPath(id);
  if (logged.has(path)) return knownAs(true);
  const had = await check('session/store/chat-log', stat(path).then(() => true), { absentAs: false });
  if (had.known && had.value) logged.add(path);
  return had;
}

/** Forgets that `id` had a log: the conversation is being deleted. */
export async function unmarkLogged(id: string): Promise<void> {
  const path = sessionLoggedPath(id);
  logged.delete(path);
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export async function removeChatLog(id: string): Promise<void> {
  forget(sessionLogPath(id));
  await unlink(sessionLogPath(id)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await removePendingFile(id);
}

/** The id a log's header names (listing a digest-named file). */
export async function chatLogId(path: string): Promise<string | undefined> {
  const handle = await open(path, 'r').catch(quiet('session/store/chat-log'));
  if (!handle) return undefined;
  try {
    const head = (await readRange(handle, 0, 4096)).toString('utf8');
    const line = head.slice(0, head.indexOf('\n'));
    const header = parseLine(line);
    return typeof header?.id === 'string' ? header.id : undefined;
  } finally {
    await handle.close();
  }
}
