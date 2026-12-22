/** What each harness call cost.
 *
 * Every call is one line of `invocations.jsonl`, beside the index rather than
 * in it: the log is the biggest thing ClikCode keeps about usage, and it
 * changes once per turn, while the index (the conversation list) is rewritten
 * for every rename and setting. A new call is appended; the file is rewritten
 * only when an older record changed or when old records are folded away.
 *
 * Records are kept for RAW_RETENTION_DAYS -- what usage learning needs to see
 * a weekly window whole -- and older ones fold into per-day, per-account,
 * per-model totals on the index, so totals stay exact forever. */

import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { HarnessState } from '../model.js';
import type { StateIndex } from './index-file.js';
import { atomicWriteFile, ensurePrivateDirectory } from '../store/files.js';
import { stateDirectory } from '../store/paths.js';
import { tokensWithoutTune } from '../../turn/context-shadow.js';

const DAY_MS = 24 * 60 * 60_000;
/** Individual records are kept this long. */
const RAW_RETENTION_DAYS = 30;
/** Folding waits until the oldest record is this much past retention, so the
 * log is rewritten every couple of days rather than on every turn. */
const FOLD_SLACK_DAYS = 2;
/** However busy, the log never holds more than this many records. */
const RAW_HARD_CAP = 50_000;

export type Invocation = HarnessState['invocations'][number];

/** The vendor's total wins. Claude reports cached input separately; Codex's
 * input already includes it, so only Claude adds cache fields when no total
 * was published. */
export function invocationTokenCount(invocation: Invocation): number {
  if (invocation.totalTokens !== undefined) return invocation.totalTokens;
  const base = (invocation.inputTokens ?? 0) + (invocation.outputTokens ?? 0);
  return invocation.provider === 'anthropic'
    ? base + (invocation.cacheReadTokens ?? 0) + (invocation.cacheWriteTokens ?? 0)
    : base;
}

export interface InvocationRollup {
  day: string; accountId: string; provider: string; model?: string;
  calls: number; inputTokens: number; outputTokens: number; latencyMs: number;
  maintenanceCalls?: number; cacheReadTokens?: number; cacheWriteTokens?: number; totalTokens?: number;
  /** Over the calls that carried context readings (turn/context-shadow.ts): their tokens, and the
   * same under the vendor's default compaction -- the comparison survives the fold. */
  shadowCalls?: number; shadowTokens?: number; withoutTuneTokens?: number;
}

function rollupKey(invocation: Invocation): string {
  // An absent model groups with other absent ones rather than being folded
  // into some real model's totals.
  return [String(invocation.at).slice(0, 10), invocation.accountId, invocation.provider, invocation.model ?? ''].join('|');
}

/** Whether a log whose earliest record is `oldestAt`, holding `count` records, is due to fold:
 * known from the log without looking at each record (InvocationLog.oldestAt). */
export function foldDue(oldestAt: string | undefined, count: number, now: number = Date.now()): boolean {
  const foldBefore = new Date(now - (RAW_RETENTION_DAYS + FOLD_SLACK_DAYS) * DAY_MS).toISOString();
  return (oldestAt !== undefined && oldestAt < foldBefore) || count > RAW_HARD_CAP;
}

/** Folds records older than RAW_RETENTION_DAYS (and any beyond RAW_HARD_CAP)
 * into per-day totals, so usage totals stay exact while the log stops growing
 * with every request ever made. */
export function capInvocations(index: Pick<StateIndex, 'invocations' | 'invocationRollups' | 'rolledThrough'>, now: number = Date.now()): void {
  if (!foldDue(oldest(index.invocations, undefined), index.invocations.length, now)) return;
  const cutoff = new Date(now - RAW_RETENTION_DAYS * DAY_MS).toISOString();
  const ordered = index.invocations
    .map((invocation, position) => ({ invocation, position }))
    .sort((left, right) => String(left.invocation.at).localeCompare(String(right.invocation.at)) || left.position - right.position);
  const overflow = ordered.filter((entry, rank) => String(entry.invocation.at) < cutoff || rank < ordered.length - RAW_HARD_CAP);
  const rolled = new Set(overflow.map((entry) => entry.invocation));
  const rollups = { ...index.invocationRollups };
  for (const { invocation } of overflow) {
    const key = rollupKey(invocation);
    const previous = rollups[key] ?? {
      day: String(invocation.at).slice(0, 10), accountId: invocation.accountId, provider: invocation.provider, model: invocation.model,
      calls: 0, inputTokens: 0, outputTokens: 0, latencyMs: 0,
    };
    rollups[key] = {
      ...previous,
      calls: previous.calls + 1,
      maintenanceCalls: (previous.maintenanceCalls ?? 0) + (invocation.kind === 'maintenance' ? 1 : 0),
      inputTokens: previous.inputTokens + (invocation.inputTokens ?? 0),
      outputTokens: previous.outputTokens + (invocation.outputTokens ?? 0),
      cacheReadTokens: (previous.cacheReadTokens ?? 0) + (invocation.cacheReadTokens ?? 0),
      cacheWriteTokens: (previous.cacheWriteTokens ?? 0) + (invocation.cacheWriteTokens ?? 0),
      totalTokens: (previous.totalTokens ?? 0) + invocationTokenCount(invocation),
      latencyMs: previous.latencyMs + (invocation.latencyMs ?? 0),
      ...(invocation.contextCalls || previous.shadowCalls ? {
        shadowCalls: (previous.shadowCalls ?? 0) + (invocation.contextCalls ? 1 : 0),
        shadowTokens: (previous.shadowTokens ?? 0) + (invocation.contextCalls ? invocationTokenCount(invocation) : 0),
        withoutTuneTokens: (previous.withoutTuneTokens ?? 0) + (invocation.contextCalls ? tokensWithoutTune(invocationTokenCount(invocation), invocation) : 0),
      } : {}),
    };
    if (!index.rolledThrough || String(invocation.at) > index.rolledThrough) index.rolledThrough = String(invocation.at);
  }
  index.invocationRollups = rollups;
  index.invocations = index.invocations.filter((invocation) => !rolled.has(invocation));
}

// ---------------------------------------------------------------------------
// The log file
// ---------------------------------------------------------------------------

function invocationLogPath(): string {
  return join(stateDirectory(), 'invocations.jsonl');
}

/** The log as stored. Its records are frozen and shared by every copy of the
 * state that reads them: a record is never changed in place, only replaced,
 * so a write tells what a copy changed by identity, not by comparing each
 * record (see invocationChange in merge.ts). */
export interface InvocationLog {
  readonly invocations: readonly Invocation[];
  /** Every line parsed and the file ends in a newline: safe to append to. A
   *  crash mid-append leaves a torn last line, which is skipped on read and
   *  dropped by the next (full) write. */
  readonly appendable: boolean;
  /** The earliest `at` on record: whether old records are due to fold. */
  readonly oldestAt: string | undefined;
  /** Whether a record with this id is stored. */
  has(id: string): boolean;
}

/** A record is frozen whole (its one nested object too) once it is stored or read. */
export function freezeInvocation(record: Invocation): Invocation {
  if (record.costBreakdown) Object.freeze(record.costBreakdown);
  return Object.freeze(record);
}

const EMPTY_LOG: InvocationLog = { invocations: [], appendable: true, oldestAt: undefined, has: () => false };

/** What this process has read of the log file. The file only grows between
 * rewrites, and a rewrite is a new file (atomic rename), so while it is the
 * same file (inode and birth time) the bytes up to `end` are those already
 * parsed: a load reads only what was appended since. `end` is a line
 * boundary; anything after it is a line still being written, read again
 * next time. */
interface LogRead {
  path: string; ino: number; birth: number;
  /** Bytes parsed, and the file's size when last looked at. */
  end: number; size: number;
  /** The last line parsed, newline included: checked again before a tail is
   *  read, so a rewrite that reused the inode is never mistaken for growth. */
  lastLine: Buffer;
  log: InvocationLog;
  /** Where each id sits in the log's list. Shared by every version of the
   *  log read from this file, which only grows: an id is in a given version
   *  when its position is inside that version's list. */
  positions: Map<string, number>;
  /** A line that did not parse: the file must be rewritten before it is appended to. */
  damaged: boolean;
}

let logRead: LogRead | undefined;

const NEWLINE = 0x0a;

function parseLines(text: string): { records: Invocation[]; damaged: boolean } {
  const records: Invocation[] = [];
  let damaged = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as Invocation;
      if (record && typeof record.id === 'string') { records.push(freezeInvocation(record)); continue; }
    } catch { /* fail-open-ok: a torn line from a crash mid-append */ }
    damaged = true;
  }
  return { records, damaged };
}

export function oldest(records: readonly Invocation[], from: string | undefined): string | undefined {
  let at = from;
  for (const record of records) if (at === undefined || String(record.at) < at) at = String(record.at);
  return at;
}

/** Where the line ending at `end` (just past its newline) starts. */
function lastLineStart(bytes: Buffer, end: number): number {
  return end >= 2 ? bytes.lastIndexOf(NEWLINE, end - 2) + 1 : 0;
}

function logVersion(invocations: readonly Invocation[], positions: Map<string, number>, appendable: boolean, oldestAt: string | undefined): InvocationLog {
  const length = invocations.length;
  return { invocations, appendable, oldestAt, has: (id) => (positions.get(id) ?? length) < length };
}

/** The whole file, parsed: the first load, and after a rewrite. A record
 * stored twice is the later one, in the place of the later one. */
function readWhole(path: string, info: { ino: number; birthtimeMs: number; size: number }, bytes: Buffer): LogRead {
  const end = bytes.lastIndexOf(NEWLINE) + 1;
  const { records, damaged } = parseLines(bytes.subarray(0, end).toString('utf8'));
  const byId = new Map<string, Invocation>();
  for (const record of records) { byId.delete(record.id); byId.set(record.id, record); }
  const invocations = [...byId.values()];
  const positions = new Map(invocations.map((record, position) => [record.id, position]));
  const lastStart = lastLineStart(bytes, end);
  return {
    path, ino: info.ino, birth: info.birthtimeMs, end, size: bytes.length, lastLine: Buffer.from(bytes.subarray(lastStart, end)), positions, damaged,
    log: logVersion(invocations, positions, !damaged && end === bytes.length, oldest(invocations, undefined)),
  };
}

/** The log as it is now. An unchanged file costs one stat; a grown one, a
 * read and parse of what was appended; only a new file is read whole. */
export async function loadInvocationLog(): Promise<InvocationLog> {
  const path = invocationLogPath();
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    logRead = undefined;
    return EMPTY_LOG;
  }
  try {
    // Read through the handle that was stat'ed: the bytes are this file's even if it is replaced meanwhile.
    const info = await handle.stat();
    const held = logRead;
    const same = held && held.path === path && held.ino === info.ino && held.birth === info.birthtimeMs && info.size >= held.end;
    if (same && info.size === held.size) return held.log;
    if (same) {
      const from = held.end - held.lastLine.length;
      const tail = Buffer.alloc(info.size - from);
      const { bytesRead } = await handle.read(tail, 0, tail.length, from);
      const bytes = tail.subarray(0, bytesRead);
      if (bytes.subarray(0, held.lastLine.length).equals(held.lastLine)) {
        const grown = bytes.subarray(held.lastLine.length);
        const end = grown.lastIndexOf(NEWLINE) + 1;
        const { records, damaged } = parseLines(grown.subarray(0, end).toString('utf8'));
        // A record stored again moves to its later place: read whole, as parseLog always did.
        const ids = new Set(records.map((record) => record.id));
        if (ids.size === records.length && !records.some((record) => held.positions.has(record.id))) {
          const before = held.log.invocations;
          for (const [offset, record] of records.entries()) held.positions.set(record.id, before.length + offset);
          const invocations = records.length ? before.concat(records) : before;
          const lastStart = lastLineStart(grown, end);
          logRead = {
            ...held, end: held.end + end, size: from + bytes.length, damaged: held.damaged || damaged,
            lastLine: end ? Buffer.from(grown.subarray(lastStart, end)) : held.lastLine,
            log: logVersion(invocations, held.positions, !(held.damaged || damaged) && end === grown.length, oldest(records, held.log.oldestAt)),
          };
          return logRead.log;
        }
      }
    }
    logRead = readWhole(path, info, await handle.readFile());
    return logRead.log;
  } finally {
    await handle.close();
  }
}

export function resetInvocationLogCache(): void {
  logRead = undefined;
}

const lines = (records: readonly Invocation[]): string => records.map((record) => `${JSON.stringify(record)}\n`).join('');

/** Adds new calls to the end of the log, under the caller's state lock. The
 * next load reads just these lines back. */
export async function appendInvocations(added: readonly Invocation[]): Promise<void> {
  if (!added.length) return;
  await ensurePrivateDirectory(stateDirectory());
  const handle = await open(invocationLogPath(), 'a', 0o600);
  try {
    await handle.writeFile(lines(added), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Replaces the log with exactly `records`, under the caller's state lock:
 * when an older record changed or went, old ones folded away, or the file
 * needs repair. */
export async function rewriteInvocationLog(records: readonly Invocation[]): Promise<void> {
  await atomicWriteFile(invocationLogPath(), lines(records));
}

export const STATE_ROLLUPS = Symbol('clikcode.invocationRollups');

/** Per-day totals of invocations folded out of the log. */
export function invocationRollups(state: HarnessState): InvocationRollup[] {
  return Object.values((state as HarnessState & { [STATE_ROLLUPS]?: Record<string, InvocationRollup> })[STATE_ROLLUPS] ?? {});
}
