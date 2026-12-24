/** A conversation's transcript -- its messages and its running turn -- on disk.
 *
 * FORMATS
 *
 * - `<id>.jsonl`, the message log (chat-log.ts): a header, then one record per
 *   line, only ever appended to. A turn's end is one appended line; a history
 *   rewritten (undo, clear) replaces the file whole, atomically. Every chat
 *   this build writes is in this format. A fork holds its own copy of the
 *   history it was forked with (copy on fork): nothing ever refers into
 *   another chat's log, so no write of one chat ever has to touch another.
 * - `<id>.pending`: the running turn's journal while its answer streams,
 *   newer than the log's `p` record for the same turn (same prompt and start,
 *   no older). Replaced whole, unsynced, four times a second; removed by the
 *   next record that sets or ends the journal in the log.
 * - `<id>.json` (records.ts): how builds before the log stored a chat, the
 *   whole of it in one file -- a fork possibly only a reference into its
 *   parent's `<id>.json` -- with `<id>.turn`, the newer journal such a build
 *   streams. Read for as long as it exists; never written by this build,
 *   except two things, both creations or what such a build would do: the
 *   stub for a chat born here (below), and a fork's own copy before the chat
 *   its reference points into is deleted (giveLegacyChildrenTheirCopy).
 * - `<id>.json-v1`: a second name (hard link, else a copy) for `<id>.json` as
 *   it was when its chat moved to the log, so those bytes survive any later
 *   rewrite of `<id>.json`. Removed only when the chat is deleted.
 *
 * One lock per conversation, `<id>.json.lock` -- the lock builds since
 * per-session locks take to write `<id>.json` -- covers every write of these
 * files, so a migration or an intake (below) never races such a build.
 *
 * MIGRATION (lazy, lossless). A chat stays in `<id>.json` until this build
 * first writes it. Then, under the chat's lock: read `<id>.json` (its
 * identity -- inode, size, times -- the same before and after the read);
 * write the log beside it under a temporary name and sync it; read that back
 * and check it holds exactly the same messages and journal; give `<id>.json`
 * its second name; rename the log into place. Only that rename moves the
 * chat to the log: a failure or a crash at any earlier step leaves the chat
 * whole in `<id>.json`, which nothing has changed, and the next write starts
 * over. `<id>.json` itself is never changed or removed by migration. States:
 * (a) no log -- read from `<id>.json`; (b) log present -- read from the log,
 * plus whatever `<id>.json` gained since the log last took it in.
 *
 * BUILDS THAT PREDATE THE LOG (the mixed-build rule). They know `<id>.json`
 * and `<id>.turn` only, and never open, change or remove `<id>.jsonl`,
 * `<id>.pending` or `<id>.json-v1` (no name they list, sweep or delete ends
 * like those). What such a build sees:
 *
 * - a chat not yet migrated: everything, as before;
 * - a migrated chat: the chat as it was when it migrated, plus what builds
 *   like it wrote since -- nothing this build added;
 * - a chat born here: a stub `<id>.json` holding one note (marked
 *   `storedInLog`, which this build never shows or takes in) that the chat
 *   lives in a newer format. Without it such a build read the chat as empty,
 *   and its blank-chat sweep would drop it from the list.
 *
 * What such a build writes into `<id>.json` after the chat moved is taken
 * in, never lost: the log's `legacy` record says what of `<id>.json` it
 * holds (its identity, message count and digest, and journal digest). When
 * `<id>.json` is no longer that file, a read shows -- and the next write here
 * appends, with a new `legacy` record -- the messages it gained beyond that
 * many (when its first that-many are still the ones taken in; any shared with
 * what this build appended meanwhile are not repeated), and its running turn
 * if it changed it. Should it have rewritten those messages instead (an undo
 * there), the messages past the longest prefix it shares with the log are
 * taken in: an undo made in such a build is not applied here, and nothing it
 * holds is lost (`store.legacy-diverged` is logged). What such a build
 * streams into `<id>.turn` is seen here once it next writes `<id>.json`.
 *
 * WRITING. A writer hands the transcript it holds and the one it last agreed
 * with on disk (its base). History that only grew since the base is appended
 * -- O(what was added), never the history -- after anything another writer
 * appended meanwhile, without repeating what that writer already stored of
 * the same messages; the journal is recorded when the writer changed it.
 * That is the three-way merge's "writer only appended" case (mergeTranscripts),
 * computed from where the base is known to stand in the log (positions)
 * instead of by comparing histories; anything else -- the writer rewrote
 * history, or its base's place is not known -- goes through the merge
 * itself, and is appended when the result extends the log, else the file is
 * rewritten whole. A record that adds messages or ends the turn
 * is synced; a turn's start or a journal step is not (a crash loses at most
 * that step, never a message). */

import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { HarnessSession } from '../model.js';
import { lifecycle, quiet } from '../../runtime/lifecycle-log.js';
import {
  appendChatLog, cachedChatLog, chatLogText, hadLog, loadChatLog, loadPendingFile, markLogged, unmarkLogged, parseChatLog, removeChatLog, removePendingFile, storePendingFile, streamChatLog, writeChatLog,
  type ChatLog, type LegacyBase, type LogRecord, type PendingTurn, type TranscriptMessage,
} from './chat-log.js';
import { cloneData, sameData } from './data.js';
import { ensurePrivateDirectory } from './files.js';
import { withFileLock, type StateLockHeld } from './locks.js';
import { safeRecordFileName, sessionFilePath, sessionLegacyBackupPath, sessionLockPath, sessionLogPath, sessionsDirectory } from './paths.js';
import { continuesTurn, fileIdentity, giveLegacyChildrenTheirCopy, loadLegacyFile, readLegacyTranscript, removeLegacyFiles, type LegacyTranscript, type SessionFile } from './records.js';


/** The unbounded part of a conversation, as callers see it (always materialized). */
export interface SessionTranscript {
  messages?: TranscriptMessage[];
  pendingTurn?: HarnessSession['pendingTurn'];
}

export function transcriptOf(session: HarnessSession): SessionTranscript {
  return {
    ...(session.messages !== undefined ? { messages: session.messages } : {}),
    ...(session.pendingTurn !== undefined ? { pendingTurn: session.pendingTurn } : {}),
  };
}

/** The conversation's stored history is gone: its log existed once (a mark beside it says so) and does
 * not now. `<id>.json`, if it is still there, is how an older build stored the chat, and holds nothing
 * newer than the day the log took over -- rebuilding from it silently put a conversation back to that
 * day with the rest unrecoverable. Nothing is rebuilt: the read or write stops, and says so. */
export class ConversationLogMissingError extends Error {
  constructor(readonly sessionId: string) {
    super(`The stored history of conversation ${sessionId} is missing. ClikCode will not rebuild it from an older copy. `
      + `Run \`clikcode sessions audit\` to see what survives, then \`clikcode sessions repair ${sessionId}\`.`);
    this.name = 'ConversationLogMissingError';
  }
}

/** Whether the conversation ever had a log cannot be read (its mark beside the log: EACCES, EIO). Not
 * known to be new, so not rebuilt from `<id>.json`: the read or write stops here, as for a missing log,
 * and a listing leaves it unopened the same way. */
export class ConversationLogUnreadableError extends ConversationLogMissingError {
  constructor(sessionId: string, reason: string) {
    super(sessionId);
    this.message = `ClikCode can't read this chat's log (conversation ${sessionId}: ${reason}), so it will not open or rebuild it. `
      + 'Check the permissions and disk of the ClikCode state directory, then try again.';
    this.name = 'ConversationLogUnreadableError';
  }
}

/** The log of `id`, marked as having existed. */
async function openLog(id: string): Promise<ChatLog | undefined> {
  const log = await loadChatLog(id);
  if (log) await markLogged(id);
  return log;
}

/** For a read or write that found no log: stops when there was one, or when that cannot be known. */
async function refuseLostLog(id: string): Promise<void> {
  const had = await hadLog(id);
  if (!had.known) {
    lifecycle('store.log-unreadable', { session: id });
    throw new ConversationLogUnreadableError(id, had.reason);
  }
  if (had.value) {
    lifecycle('store.log-missing', { session: id });
    throw new ConversationLogMissingError(id);
  }
}

function withSessionLock<T>(id: string, run: () => Promise<T>): Promise<T> {
  return withFileLock(sessionLockPath(id), run);
}

// ---------------------------------------------------------------------------
// Comparing histories
// ---------------------------------------------------------------------------

function sameMessage(left: TranscriptMessage | undefined, right: TranscriptMessage | undefined): boolean {
  return !!left && !!right && (left === right || (left.role === right.role && left.content === right.content && sameData(left, right)));
}

function commonPrefixLength(left: readonly TranscriptMessage[], right: readonly TranscriptMessage[]): number {
  if (left === right) return left.length;
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && sameMessage(left[index], right[index])) index += 1;
  return index;
}

function extendsHistory(prefix: readonly TranscriptMessage[], list: readonly TranscriptMessage[]): boolean {
  return list.length >= prefix.length && commonPrefixLength(prefix, list) === prefix.length;
}

/** Three-way merge of a transcript a writer rewrote: `base` the writer last
 * agreed with, `next` the writer's copy, `disk` what is stored now.
 *
 * - Disk still holds `base`: `next`.
 * - The writer only appended to `base`: disk as it is, then the writer's
 *   appended messages (any it shares with disk's own appends are not
 *   repeated). Two processes appending to one chat both keep theirs.
 * - The writer rewrote history (undo, clear) and disk only appended: the
 *   writer's history, then disk's appends -- messages the writer never saw
 *   are never silently dropped.
 * - Both rewrote: the writer's, the newer write, wins.
 *
 * The pending turn is the writer's if it changed it, otherwise disk's. */
function mergeTranscripts(base: SessionTranscript, next: SessionTranscript, disk: SessionTranscript): SessionTranscript {
  const before = base.messages ?? [];
  const mine = next.messages ?? [];
  const theirs = disk.messages ?? [];
  const iAppended = commonPrefixLength(before, mine) === before.length;
  const theyAppended = commonPrefixLength(before, theirs) === before.length;
  let messages: TranscriptMessage[] | undefined;
  if (theyAppended && theirs.length === before.length) messages = next.messages;
  else if (iAppended) {
    const ours = mine.slice(before.length);
    const theirAppends = theyAppended ? theirs.slice(before.length) : [];
    messages = [...theirs, ...ours.slice(commonPrefixLength(theirAppends, ours))];
  } else if (theyAppended) messages = [...mine, ...theirs.slice(before.length)];
  else messages = next.messages;
  const pendingTurn = sameData(base.pendingTurn, next.pendingTurn) ? disk.pendingTurn : next.pendingTurn;
  if (messages === next.messages && pendingTurn === next.pendingTurn) return next;
  return {
    ...(messages !== undefined ? { messages } : {}),
    ...(pendingTurn !== undefined ? { pendingTurn } : {}),
  };
}

/** Where a history a writer holds stands in the log: every message in it is
 * in the log of generation `gen`, which had `end` messages when that was last
 * true. A writer whose base is known here appends without comparing its
 * history with the log's at all. Arrays registered here are never changed:
 * reads hand out frozen ones and writers' bases are copies nothing mutates. */
const positions = new WeakMap<readonly TranscriptMessage[], { gen: string; end: number }>();

// ---------------------------------------------------------------------------
// Builds that predate the log: what `<id>.json` gained since it was taken in
// ---------------------------------------------------------------------------

const digests = new WeakMap<readonly TranscriptMessage[], { count: number; digest: string }>();

function messagesDigest(messages: readonly TranscriptMessage[], count = messages.length): string {
  const known = digests.get(messages);
  if (known?.count === count) return known.digest;
  const hash = createHash('sha256');
  for (let index = 0; index < count; index += 1) hash.update(JSON.stringify(messages[index])).update('\n');
  const digest = hash.digest('hex');
  digests.set(messages, { count, digest });
  return digest;
}

function pendingDigest(turn: PendingTurn | undefined): string {
  return createHash('sha256').update(JSON.stringify(turn ?? null)).digest('hex');
}

const EMPTY_BASE: Omit<LegacyBase, 'file'> = { count: 0, digest: messagesDigest([]), pending: pendingDigest(undefined), at: 0 };

interface LegacyIntake {
  /** Messages `<id>.json` gained that the log does not hold yet. */
  add: TranscriptMessage[];
  /** Its running turn, when it changed it (`turn` undefined: it ended it). */
  pending?: { turn: PendingTurn | undefined };
  /** What the log has taken in, once these are added. */
  base: LegacyBase;
  /** False: read while it changed; shown, never recorded (readLegacySteady). */
  steady: boolean;
}

/** `<id>.json` read with its identity unchanged across the read. `steady`
 * false: it kept changing (a writer that takes no chat lock), and `identity`
 * may not be the version read -- not to be recorded as taken in. */
async function readLegacySteady(id: string): Promise<{ identity: string | null; legacy: LegacyTranscript | undefined; steady: boolean }> {
  const path = sessionFilePath(id);
  let identity = (await fileIdentity(path)) ?? null;
  for (let attempt = 0; ; attempt += 1) {
    const legacy = identity === null ? undefined : await readLegacyTranscript(id);
    const after = (await fileIdentity(path)) ?? null;
    if (after === identity) return { identity, legacy, steady: true };
    if (attempt >= 4) return { identity: after, legacy, steady: false };
    identity = after;
  }
}

const intakes = new WeakMap<ChatLog, { identity: string; intake: LegacyIntake }>();

/** What `<id>.json` holds that `log` has not taken in yet, or undefined when
 * it is still the file the log last took in. Reads nothing else: one stat. */
async function legacyIntake(id: string, log: ChatLog): Promise<LegacyIntake | undefined> {
  const known = log.legacy?.file ?? null;
  const now = (await fileIdentity(sessionFilePath(id))) ?? null;
  if (now === known) return undefined;
  const memo = intakes.get(log);
  if (memo && memo.identity === now) return memo.intake;
  const { identity, legacy, steady } = await readLegacySteady(id);
  if (identity === known) return undefined;
  const base = log.legacy ?? { file: null, ...EMPTY_BASE };
  const theirs = legacy?.messages ?? [];
  let add: TranscriptMessage[] = [];
  if (!legacy) {
    // Gone, or set aside as damaged: nothing to take in, and not a delete.
  } else if (theirs.length >= base.count && messagesDigest(theirs, base.count) === base.digest) {
    const gained = theirs.slice(base.count);
    // The same messages both sides stored (a stale turn each settled) once.
    const since = log.messages.slice(Math.min(base.at, log.messages.length));
    add = gained.slice(commonPrefixLength(since, gained));
  } else {
    add = theirs.slice(commonPrefixLength(log.messages, theirs));
    lifecycle('store.legacy-diverged', { session: id, legacyMessages: theirs.length, logMessages: log.messages.length, takenIn: add.length });
  }
  const theirTurn = legacy?.pendingTurn;
  const turnChanged = legacy !== undefined && pendingDigest(theirTurn) !== base.pending;
  const intake: LegacyIntake = {
    add, steady,
    ...(turnChanged ? { pending: { turn: theirTurn } } : {}),
    // A file that went away keeps what was taken in of it: should that build
    // write it again (its copy, plus anything new), only the new is taken in.
    base: legacy
      ? { file: identity, count: theirs.length, digest: messagesDigest(theirs), pending: pendingDigest(theirTurn), at: log.messages.length + add.length }
      : { ...base, file: identity },
  };
  if (identity !== null && steady) intakes.set(log, { identity, intake });
  return intake;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

interface LogView { messages: readonly TranscriptMessage[] | undefined; pending: PendingTurn | undefined }

const views = new WeakMap<ChatLog, { intake: LegacyIntake; view: LogView }>();

/** The log with what `<id>.json` gained laid over it, as a reader sees it. */
function logView(log: ChatLog, intake: LegacyIntake | undefined): LogView {
  if (!intake) {
    if (log.hasMessages && !positions.has(log.messages)) positions.set(log.messages, { gen: log.gen, end: log.messages.length });
    return { messages: log.hasMessages ? log.messages : undefined, pending: log.pending };
  }
  const known = views.get(log);
  if (known?.intake === intake) return known.view;
  const view: LogView = {
    messages: intake.add.length ? Object.freeze([...log.messages, ...intake.add]) : log.hasMessages || intake.base.count ? log.messages : undefined,
    pending: intake.pending ? intake.pending.turn : log.pending,
  };
  views.set(log, { intake, view });
  return view;
}

/** The running turn's journal as readers see it: the log's, or the newer
 * streamed step of that same turn in `<id>.pending`. */
async function streamedTurn(id: string, pending: PendingTurn | undefined): Promise<PendingTurn | undefined> {
  if (!pending) return undefined;
  const streamed = await loadPendingFile(id);
  return streamed && continuesTurn(pending, streamed) ? streamed : pending;
}

/** Reads one conversation's transcript, in whichever format it is stored.
 * `messages` is the cached history, frozen: callers must not change it in
 * place (replace the array instead). `pendingTurn` is the caller's own copy. */
export async function readSessionTranscript(id: string): Promise<SessionTranscript> {
  const log = await openLog(id);
  if (!log) {
    await refuseLostLog(id);
    const legacy = await readLegacyTranscript(id);
    if (!legacy) return {};
    return {
      ...(legacy.messages !== undefined ? { messages: legacy.messages as TranscriptMessage[] } : {}),
      ...(legacy.pendingTurn !== undefined ? { pendingTurn: cloneData(legacy.pendingTurn) } : {}),
    };
  }
  const view = logView(log, await legacyIntake(id, log));
  const pendingTurn = await streamedTurn(id, view.pending);
  return {
    ...(view.messages !== undefined ? { messages: view.messages as TranscriptMessage[] } : {}),
    ...(pendingTurn !== undefined ? { pendingTurn: cloneData(pendingTurn) } : {}),
  };
}

/** Each message readSessionTranscript would return for `id`, in order, handed to `visit` and let go: for a
 * reader of other conversations (search, the conversation tools) that needs each message once and must not
 * hold them all. A log this process already holds (its own conversation) is read as readSessionTranscript
 * reads it; any other is read a line at a time (chat-log.ts streamChatLog) and not kept. Returns how many
 * records of the log could not be read, or undefined when the chat has no stored transcript. Throws as
 * readSessionTranscript does for a log that is gone. */
export async function eachTranscriptMessage(id: string, visit: (message: TranscriptMessage, index: number) => void): Promise<{ skipped: number } | undefined> {
  let count = 0;
  const each = (message: TranscriptMessage): void => { visit(message, count); count += 1; };
  if (cachedChatLog(id)) {
    const transcript = await readSessionTranscript(id);
    transcript.messages?.forEach(each);
    return { skipped: cachedChatLog(id)?.skipped ?? 0 };
  }
  const streamed = await streamChatLog(id, each);
  if (!streamed) {
    await refuseLostLog(id);
    const legacy = await readLegacyTranscript(id);
    if (!legacy) return undefined;
    (legacy.messages as TranscriptMessage[] | undefined)?.forEach(each);
    return { skipped: 0 };
  }
  await markLogged(id);
  // `<id>.json` is not the file the log last took in: a build that predates the log wrote it since, and what
  // it gained follows the log's messages (legacyIntake). Worked out against the whole log, read for it and not kept.
  if (((await fileIdentity(sessionFilePath(id))) ?? null) !== (streamed.legacy?.file ?? null)) {
    const log = await loadChatLog(id, { keep: false });
    if (log) logView(log, await legacyIntake(id, log)).messages?.slice(count).forEach(each);
  }
  return { skipped: streamed.skipped };
}

/** Messages of a history compared in full against the log when placing it
 * (placeInLog): the ones that are not the log's own objects. A turn's history
 * is the log's frozen messages plus the few it folded in; past this many it is
 * not one the log holds, and comparing more would cost the conversation's size. */
const PLACE_COMPARED_MESSAGES = 256;

/** Where a history read or written by this process stands in its log
 * (generation, and how many messages): what a snapshot names so a window reads
 * exactly those messages. Undefined for one this process cannot place.
 *
 * `id`: the conversation, so a history known to no write can still be placed
 * against the log as last read. A turn's working history is one: a turn that
 * starts on a conversation with an unfinished turn folds that turn into a new
 * array, and the write that stores it registers the baseline's copy
 * (merge.ts baselineList), never the array the turn and its snapshots hold.
 * Unplaced, every snapshot for the whole turn carried the whole conversation,
 * and on a long one that was what got the window dropped (broadcast-observer.ts). */
export function transcriptPosition(messages: readonly TranscriptMessage[], id?: string): { gen: string; end: number } | undefined {
  const at = positions.get(messages);
  if (at && at.end === messages.length) return { ...at };
  return id === undefined ? undefined : placeInLog(id, messages);
}

/** The longest start of `messages` that is exactly the start of the log of `id` last read here, and where that stands: `end` messages of
 * generation `gen`, for a history the log holds only the first part of. A turn's answer is folded into the history in memory before the write
 * that stores it lands, so the history is longer than the log and `transcriptPosition` cannot place it; its beginning still can, and only
 * the messages after it need to be sent (a window reads the first `end` itself). Undefined when none of it is the log's. Sound whatever it
 * stops at: every message before `end` was compared with the log's, by identity or in full (at most PLACE_COMPARED_MESSAGES of the latter). */
export function transcriptPrefix(messages: readonly TranscriptMessage[], id: string): { gen: string; end: number } | undefined {
  const exact = transcriptPosition(messages, id);
  if (exact) return exact;
  const log = cachedChatLog(id);
  if (!log || log.foreign || !log.hasMessages || !messages.length) return undefined;
  const limit = Math.min(messages.length, log.messages.length);
  let compared = 0;
  let end = 0;
  for (; end < limit; end += 1) {
    const mine = messages[end];
    const theirs = log.messages[end];
    if (mine === theirs) continue;
    compared += 1;
    if (compared > PLACE_COMPARED_MESSAGES || !sameMessage(mine, theirs)) break;
  }
  return end > 0 ? { gen: log.gen, end } : undefined;
}

/** `messages` as the first messages of the log of `id` last read here, or
 * undefined when they are not exactly those. Mostly an identity check: a
 * history built on a read shares the log's frozen messages. */
function placeInLog(id: string, messages: readonly TranscriptMessage[]): { gen: string; end: number } | undefined {
  const log = cachedChatLog(id);
  if (!log || log.foreign || !log.hasMessages || !messages.length || log.messages.length < messages.length) return undefined;
  let compared = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const mine = messages[index];
    const theirs = log.messages[index];
    if (mine === theirs) continue;
    compared += 1;
    if (compared > PLACE_COMPARED_MESSAGES || !sameMessage(mine, theirs)) return undefined;
  }
  return { gen: log.gen, end: messages.length };
}

/** The first `at.end` messages of the log of generation `at.gen`: exactly
 * the history a snapshot named (transcriptPosition). Undefined when the log
 * was rewritten since (a rewind, a fold): that history is gone, and the
 * snapshot that described it with it. */
export async function readTranscriptAt(id: string, at: { gen: string; end: number }): Promise<TranscriptMessage[] | undefined> {
  const log = await openLog(id);
  if (!log || log.gen !== at.gen || log.messages.length < at.end) return undefined;
  return log.messages.slice(0, at.end) as TranscriptMessage[];
}

/** Just the running turn's journal, as readSessionTranscript would return it (not a copy: do not change it). */
export async function readStoredPendingTurn(id: string): Promise<PendingTurn | undefined> {
  const log = await openLog(id);
  if (!log) {
    await refuseLostLog(id);
    return (await readLegacyTranscript(id))?.pendingTurn;
  }
  return streamedTurn(id, logView(log, await legacyIntake(id, log)).pending);
}

/** What a read of `id`'s messages depends on, as one string that changes
 * whenever any of those files does; undefined when the chat has no file. */
export async function transcriptIdentity(id: string): Promise<string | undefined> {
  const log = await fileIdentity(sessionLogPath(id));
  const own = await fileIdentity(sessionFilePath(id));
  if (log) return `log:${log}|json:${own ?? '-'}`;
  if (!own) return undefined;
  // A fork stored by reference reads through its parents' `<id>.json`.
  const parts = [`${id}:${own}`];
  const seen = new Set([id]);
  let ref = (await loadLegacyFile(id))?.transcriptRef;
  while (ref && !seen.has(ref.sessionId) && seen.size < 64) {
    seen.add(ref.sessionId);
    parts.push(`${ref.sessionId}:${(await fileIdentity(sessionFilePath(ref.sessionId))) ?? '-'}`);
    ref = (await loadLegacyFile(ref.sessionId))?.transcriptRef;
  }
  return parts.join('|');
}

// ---------------------------------------------------------------------------
// Migration and the stub
// ---------------------------------------------------------------------------

/** Test hook: called at each step of a migration; throwing there is a failure (or crash) at that step. */
export const MIGRATION_FAULTS: { at?: (step: 'read' | 'write' | 'sync' | 'verify' | 'backup' | 'rename' | 'placed') => void } = {};

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r').catch(quiet('session/store/transcripts'));
  if (!handle) return;
  try { await handle.sync(); } catch { /* fail-open-ok: some filesystems refuse a directory fsync */ } finally { await handle.close(); }
}

/** A second name for `<id>.json` as it is now (see the module header). */
async function keepLegacyCopy(id: string): Promise<void> {
  const source = sessionFilePath(id);
  const sourceInfo = await stat(source);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const target = attempt === 0 ? sessionLegacyBackupPath(id) : `${sessionLegacyBackupPath(id)}-${Date.now()}${attempt}`;
    const existing = await stat(target).catch(quiet('session/store/transcripts'));
    if (existing) {
      if (existing.ino === sourceInfo.ino && existing.dev === sourceInfo.dev) return;
      continue; // an earlier copy (an earlier version of the file) is kept as it is
    }
    try {
      await link(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      // No hard links here: a copy, which never replaces anything.
      try {
        await copyFile(source, target, constants.COPYFILE_EXCL);
        return;
      } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw copyError;
      }
    }
  }
  throw new Error(`could not keep a copy of ${source}`);
}

/** Moves a chat from `<id>.json` to the log (see MIGRATION). Under the chat's
 * lock. Undefined, having changed nothing, when there is no `<id>.json` to move. */
async function migrate(id: string): Promise<ChatLog | undefined> {
  const fault = MIGRATION_FAULTS.at ?? (() => undefined);
  fault('read');
  const { identity, legacy, steady } = await readLegacySteady(id);
  if (!steady) throw new Error(`${sessionFilePath(id)} kept changing while it was read; the conversation stays in it until the next write`);
  if (!legacy || identity === null) return undefined;
  const messages = legacy.messages;
  const pending = legacy.pendingTurn;
  const base: LegacyBase = { file: identity, count: messages?.length ?? 0, digest: messagesDigest(messages ?? []), pending: pendingDigest(pending), at: messages?.length ?? 0 };
  const path = sessionLogPath(id);
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const started = Date.now();
  let placed = false;
  try {
    await ensurePrivateDirectory(dirname(path));
    fault('write');
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(chatLogText(id, { ...(messages ? { messages } : {}), ...(pending ? { pending } : {}), legacy: base }));
      fault('sync');
      await handle.sync();
    } finally {
      await handle.close();
    }
    fault('verify');
    const back = parseChatLog(await readFile(temporary, 'utf8'));
    if (back.skipped || back.hasMessages !== (messages !== undefined) || !sameData(back.messages, messages ?? []) || !sameData(back.pending, pending) || !sameData(back.legacy, base)) {
      throw new Error(`the history of conversation ${id} did not read back as written; it stays in ${sessionFilePath(id)}`);
    }
    fault('backup');
    await keepLegacyCopy(id);
    fault('rename');
    await rename(temporary, path);
    placed = true;
  } finally {
    if (!placed) await unlink(temporary).catch(quiet('session/store/transcripts'));
  }
  fault('placed');
  await syncDirectory(dirname(path));
  const log = await openLog(id);
  if (!log) throw new Error(`the history of conversation ${id} vanished as it was moved`);
  // The history just read is exactly the log's: a writer holding it appends straight on.
  if (messages && log.messages.length === messages.length) positions.set(messages, { gen: log.gen, end: messages.length });
  lifecycle('store.migrated', { session: id, messages: messages?.length ?? 0, bytes: log.size, ms: Date.now() - started });
  return log;
}

const STUB_NOTE = 'This conversation is stored in a newer format that this version of ClikCode cannot read. Update ClikCode to see it and go on with it.';

/** `<id>.json` for a chat born in the log, for builds that predate the log
 * (see the module header). Created only where there is none: linked into
 * place from a temporary, so an existing file is never replaced. */
async function writeStub(id: string): Promise<string | undefined> {
  const path = sessionFilePath(id);
  const stub: SessionFile = { v: 1, id, messages: [{ role: 'assistant', content: STUB_NOTE, storedInLog: true } as TranscriptMessage] };
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(stub)); } finally { await handle.close(); }
    await link(temporary, path);
  } catch (error) {
    // Already there (an older build wrote one meanwhile: taken in like any), or no links: no stub.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') lifecycle('store.stub-failed', { session: id, error: (error as Error).message });
  } finally {
    await unlink(temporary).catch(quiet('session/store/transcripts'));
  }
  return fileIdentity(path);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function changedTurn(before: PendingTurn | undefined, after: PendingTurn | undefined): boolean {
  return !sameData(before, after);
}

/** Appends one record, synced when it adds messages or ends the turn, and
 * retires a streamed journal the record supersedes.
 *
 * A later step of the turn the log already holds, with nothing else in the
 * record, is never appended: it goes to `<id>.pending` (readers lay it over
 * the log's, streamedTurn). Appending it put the whole journal -- every
 * activity so far -- in the log again at every save of a running turn; one
 * long agent turn saved 704 times grew its log to 922 MB, past the longest
 * string a reader can hold, so the chat could not be read at all. The log
 * gets a turn's journal when it starts and when it ends, nothing between. */
async function commit(id: string, log: ChatLog, record: LogRecord): Promise<void> {
  if (record.add === undefined && record.p === undefined && record.legacy === undefined) return;
  if (record.add === undefined && record.legacy === undefined && record.p && log.pending && continuesTurn(log.pending, record.p)) {
    await storePendingFile(id, record.p);
    return;
  }
  const durable = (record.add?.length ?? 0) > 0 || record.p === null || record.legacy !== undefined;
  await appendChatLog(id, log, [record], { durable });
  if (record.p !== undefined) await removePendingFile(id);
}

/** Persists `next` as one conversation's transcript. Under that
 * conversation's lock; see WRITING in the module header. */
async function storeTranscript(id: string, next: SessionTranscript, base: SessionTranscript | undefined): Promise<void> {
  let log = await openLog(id);
  if (!log) await refuseLostLog(id);
  log ??= await migrate(id);
  if (!log) {
    // A conversation new to disk. Nothing in it: nothing to store.
    if (next.messages === undefined && next.pendingTurn === undefined) return;
    await writeChatLog(id, { ...(next.messages ? { messages: next.messages } : {}), ...(next.pendingTurn ? { pending: next.pendingTurn } : {}) });
    const born = await openLog(id);
    if (born && next.messages) positions.set(next.messages, { gen: born.gen, end: next.messages.length });
    const stub = await writeStub(id);
    if (born && stub) await commit(id, born, { legacy: { file: stub, ...EMPTY_BASE, at: born.messages.length } });
    return;
  }
  if (log.foreign) throw new Error(`the history of conversation ${id} was written by a newer ClikCode; this one does not change it`);
  const intake = await legacyIntake(id, log);
  if (intake && !intake.steady) throw new Error(`${sessionFilePath(id)} kept changing while it was read; nothing was written`);
  if (intake) {
    await commit(id, log, {
      ...(intake.add.length ? { add: intake.add } : {}),
      ...(intake.pending ? { p: intake.pending.turn ?? null } : {}),
      legacy: intake.base,
    });
    log = (await loadChatLog(id))!;
  }
  const nextMessages = next.messages;
  const at = base?.messages ? positions.get(base.messages) : undefined;
  if (base?.messages && nextMessages && at && at.gen === log.gen && at.end <= log.messages.length && extendsHistory(base.messages, nextMessages)) {
    // Only appended since the base, which is all in the log: append the rest.
    const ours = nextMessages.slice(base.messages.length);
    const add = ours.slice(commonPrefixLength(log.messages.slice(at.end), ours));
    await commit(id, log, {
      ...(add.length ? { add } : {}),
      ...(changedTurn(base.pendingTurn, next.pendingTurn) ? { p: next.pendingTurn ?? null } : {}),
    });
    positions.set(nextMessages, { gen: log.gen, end: log.messages.length + add.length });
    return;
  }
  // The running turn as it stands: the log's, or its later step in `<id>.pending` (commit).
  const diskTurn = await streamedTurn(id, log.pending);
  const disk: SessionTranscript = {
    ...(log.hasMessages ? { messages: log.messages as TranscriptMessage[] } : {}),
    ...(diskTurn ? { pendingTurn: diskTurn } : {}),
  };
  let merged = base ? mergeTranscripts(base, next, disk) : next;
  // A transcript whose messages were never read says nothing about them: they stay.
  if (merged.messages === undefined && disk.messages !== undefined) merged = { ...merged, messages: disk.messages };
  const diskMessages = log.messages;
  const mergedMessages = merged.messages;
  if ((mergedMessages ? extendsHistory(diskMessages, mergedMessages) : !log.hasMessages)) {
    const add = mergedMessages ? mergedMessages.slice(diskMessages.length) : undefined;
    await commit(id, log, {
      ...(add && (add.length || !log.hasMessages) ? { add } : {}),
      ...(changedTurn(diskTurn, merged.pendingTurn) ? { p: merged.pendingTurn ?? null } : {}),
    });
    if (mergedMessages && mergedMessages === nextMessages) positions.set(nextMessages, { gen: log.gen, end: diskMessages.length + (add?.length ?? 0) });
    return;
  }
  // History rewritten: the whole file, atomically. What the log took in of `<id>.json` stays taken in.
  const legacy = log.legacy ? { ...log.legacy, at: Math.min(log.legacy.at, mergedMessages?.length ?? 0) } : undefined;
  await writeChatLog(id, { ...(mergedMessages ? { messages: mergedMessages } : {}), ...(merged.pendingTurn ? { pending: merged.pendingTurn } : {}), ...(legacy ? { legacy } : {}) });
  await removePendingFile(id);
  const rewritten = await loadChatLog(id);
  if (rewritten && mergedMessages && mergedMessages === nextMessages) positions.set(nextMessages, { gen: rewritten.gen, end: nextMessages.length });
}

/** Persists one conversation's transcript, under the caller's state lock and
 * that conversation's own. `base`: the transcript the writer last agreed with
 * on disk; without one, `next` replaces what is stored. */
export async function writeSessionTranscript(_held: StateLockHeld, id: string, next: SessionTranscript, options: { base?: SessionTranscript } = {}): Promise<void> {
  await withSessionLock(id, () => storeTranscript(id, next, options.base));
}

/** A conversation's transcript, written under its own lock only -- not the
 * state lock every window and worker shares. `listed` is asked under this
 * lock: a conversation deleted meanwhile is not written back (false). */
export function writeOwnTranscript(id: string, next: SessionTranscript, base: SessionTranscript, listed: () => Promise<boolean>): Promise<boolean> {
  return withSessionLock(id, async () => {
    if (!await listed()) return false;
    await storeTranscript(id, next, base);
    return true;
  });
}

/** Removes a conversation's transcript in both formats, first giving any
 * `<id>.json` fork that refers into its `<id>.json` its own copy. Under the
 * caller's state lock, like writeSessionTranscript. */
export async function deleteSessionTranscript(_held: StateLockHeld, id: string): Promise<void> {
  await giveLegacyChildrenTheirCopy(id, withSessionLock);
  await withSessionLock(id, async () => {
    await removeChatLog(id);
    await removePendingFile(id);
    await removeLegacyFiles(id);
    await unmarkLogged(id);
  });
}

/** Writes `messages` as the whole of a conversation's log, for `clikcode sessions repair`: the one
 * place a log is rebuilt from outside evidence rather than appended to. Under the conversation's
 * lock, after every file the conversation has is copied into `backupDir` -- nothing is lost by it.
 * What an older `<id>.json` holds is recorded as taken in, so a later write does not mix it back. */
export async function replaceTranscriptFromEvidence(id: string, messages: readonly TranscriptMessage[], backupDir: string): Promise<{ backedUp: string[] }> {
  return withSessionLock(id, async () => {
    await ensurePrivateDirectory(backupDir);
    const own = safeRecordFileName(id);
    const backedUp: string[] = [];
    for (const name of await readdir(sessionsDirectory())) {
      if (!name.startsWith(`${own}.`) || name.endsWith('.lock') || name.endsWith('.tmp')) continue;
      await copyFile(join(sessionsDirectory(), name), join(backupDir, name));
      backedUp.push(name);
    }
    const log = await loadChatLog(id);
    const { identity, legacy, steady } = await readLegacySteady(id);
    let taken: LegacyBase | undefined;
    if (legacy && steady && identity !== null) {
      const old = legacy.messages ?? [];
      taken = { file: identity, count: old.length, digest: messagesDigest(old), pending: pendingDigest(legacy.pendingTurn), at: messages.length };
    } else if (log?.legacy) taken = { ...log.legacy, at: Math.min(log.legacy.at, messages.length) };
    await writeChatLog(id, {
      messages: [...messages], ...(log?.pending ? { pending: log.pending } : {}), ...(taken ? { legacy: taken } : {}),
    });
    await markLogged(id);
    return { backedUp };
  });
}
