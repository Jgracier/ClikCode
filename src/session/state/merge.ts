/** Three-way merge. A write reconciles the baseline read at load time, the
 * working copy in memory, and whatever is on disk now, so two ClikCode
 * processes editing different sessions do not clobber each other. */

import { randomUUID } from 'node:crypto';
import type { AiHarnessAccount } from '../../harness/definition.js';
import type { HarnessDefaultSettings, HarnessSession, HarnessState } from '../model.js';
import { cloneData, hidden, mergeFields, sameData } from '../store/data.js';
import { lifecycle } from '../../runtime/lifecycle-log.js';
import { transcriptOf, type SessionTranscript } from '../store/transcripts.js';
import { withoutReading } from './account-readings.js';
import { nextTombstones } from './deletions.js';
import type { InvocationChange, StateIndex, StoredIndex } from './index-file.js';
import { freezeInvocation, type Invocation, type InvocationLog } from './invocations.js';
import { HARNESS_STATE_VERSION } from './paths.js';

export type SessionMeta = Omit<HarnessSession, 'messages' | 'pendingTurn'>;

type Identified = { id: string };

function mergeAccount(baseline: AiHarnessAccount | undefined, working: AiHarnessAccount, disk: AiHarnessAccount | undefined): AiHarnessAccount {
  const merged = mergeFields(baseline, working, disk);
  if (!disk) return merged;
  // The profile is several independent facts (path, env, extraEnv), not one.
  if (working.nativeProfile && disk.nativeProfile) {
    merged.nativeProfile = mergeFields(baseline?.nativeProfile, working.nativeProfile, disk.nativeProfile);
  }
  // An estimate older ClikCode kept on the account is no longer read or written.
  delete (merged as { usageLearning?: unknown }).usageLearning;
  return merged;
}

/** Entity-level three-way merge. Records this process did not touch are taken
 * from disk, so a stale snapshot can never erase another terminal's work.
 * Removing a record is still expressed: present in the baseline and absent
 * from the working copy means a deliberate delete -- and present in the
 * baseline but absent from disk means someone else deleted it, which stands. */
function mergeById<T extends Identified>(
  baseline: readonly T[], working: readonly T[], disk: readonly T[],
  mergeRecordFields: (baseline: T | undefined, working: T, disk: T | undefined) => T = (_before, after) => after,
): T[] {
  const before = new Map(baseline.map((item) => [item.id, item]));
  const workingIds = new Set(working.map((item) => item.id));
  const merged = new Map(disk.map((item) => [item.id, item]));
  for (const id of before.keys()) if (!workingIds.has(id)) merged.delete(id);
  for (const item of working) {
    // Present in the baseline and gone from disk: deleted elsewhere. A stale
    // copy changing a field of it must not bring it back.
    if (before.has(item.id) && !merged.has(item.id)) continue;
    const previous = before.get(item.id);
    if (previous === undefined) merged.set(item.id, item);
    else if (!sameData(previous, item)) merged.set(item.id, mergeRecordFields(previous, item, merged.get(item.id)));
  }
  return [...merged.values()];
}

/** The conversation rows, merged. The one rule that differs from mergeById: a row is removed
 * only for a deliberate deletion -- `removed`, by this writer, or a tombstone another writer
 * left (deletions.ts) -- never for being absent. A row this copy read that is not on disk and
 * has no tombstone was lost from the index, not deleted; this copy holds it, so it is put back. */
function mergeSessionRows(
  baseline: readonly SessionMeta[], working: readonly SessionMeta[], disk: readonly SessionMeta[],
  drafts: ReadonlyMap<string, SessionMeta> | undefined, removed: ReadonlySet<string>, tombstoned: ReadonlySet<string>,
): SessionMeta[] {
  const before = new Map(baseline.map((item) => [item.id, item]));
  const merged = new Map(disk.map((item) => [item.id, item]));
  for (const id of removed) merged.delete(id);
  for (const item of working) {
    if (removed.has(item.id)) continue;
    const known = before.has(item.id);
    if (known && tombstoned.has(item.id)) { merged.delete(item.id); continue; }
    if (known && !merged.has(item.id)) {
      lifecycle('state.index-row-restored', { session: item.id });
      merged.set(item.id, item);
      continue;
    }
    const previous = before.get(item.id) ?? (merged.has(item.id) ? drafts?.get(item.id) : undefined);
    if (previous === undefined) merged.set(item.id, item);
    else if (!sameData(previous, item)) merged.set(item.id, mergeSessionMeta(previous, item, merged.get(item.id)));
  }
  return [...merged.values()];
}

/** Same rule, per key, for the settings maps. */
function mergeRecord<T extends object>(baseline: T, working: T, disk: T): T {
  return mergeFields(baseline ?? ({} as T), working ?? ({} as T), disk ?? ({} as T));
}

type QueuedTurns = NonNullable<HarnessSession['queuedTurns']>;

/** The queue is a set of messages, each added and taken out on its own, by
 * whichever process is acting (the running turn adds a held steer; a window
 * or the worker takes one back). Merged as a whole list the writer that
 * added one also wrote back every message it still remembered -- including
 * one another process had taken out, which then ran as a turn the user had
 * taken back. So: what the writer removed is removed, what it added is
 * added, a message it changed in place (marked to steer in, or kept for the
 * next turn) is as it left it, and everything else is the disk's. Without the
 * third, a change to a message already saved never reached the disk: Enter
 * again marked a waiting message to steer in and the mark was lost, and keeping
 * one for the next turn left it marked, so the stopped turn handed it back to
 * the composer instead of running it (2026-12-31). */
export function mergeQueuedTurns(
  baseline: QueuedTurns | undefined, working: QueuedTurns | undefined, disk: QueuedTurns | undefined,
): QueuedTurns {
  const was = new Set((baseline ?? []).map((item) => item.id));
  const has = new Set((working ?? []).map((item) => item.id));
  const before = new Map((baseline ?? []).map((item) => [item.id, item]));
  const mine = new Map((working ?? []).map((item) => [item.id, item]));
  const merged = (disk ?? []).filter((item) => !(was.has(item.id) && !has.has(item.id)))
    .map((item) => {
      const changed = mine.get(item.id);
      const first = before.get(item.id);
      return changed && first && !sameData(first, changed) ? changed : item;
    });
  for (const item of working ?? []) {
    if (!was.has(item.id) && !merged.some((entry) => entry.id === item.id)) merged.push(item);
  }
  return merged;
}

function mergeSessionMeta(baseline: SessionMeta | undefined, working: SessionMeta, disk: SessionMeta | undefined): SessionMeta {
  const merged = mergeFields(baseline, working, disk);
  if (!disk || merged === working) return merged;
  const queue = mergeQueuedTurns(baseline?.queuedTurns, working.queuedTurns, disk.queuedTurns);
  if (queue.length) merged.queuedTurns = queue;
  else delete merged.queuedTurns;
  return merged;
}

/** A draft lives only in this process (session/ephemeral.ts), so two copies of
 * the state that each read it -- a sign-in choosing its account, a background
 * model sync that read the state before it -- would otherwise replace it whole,
 * last writer winning. Merged like a stored record: what this copy changed since
 * it read the draft is its; the rest is the draft as it is now. */
export function mergedDraft(read: BaselineSession, working: HarnessSession, held: HarnessSession): HarnessSession {
  const mine = splitSession(working);
  const now = splitSession(held);
  const meta = mergeSessionMeta(read.meta, mine.meta, now.meta);
  const transcript = sameData(read.transcript, mine.transcript) ? now.transcript : mine.transcript;
  return { ...meta, ...transcript } as HarnessSession;
}

function splitSession(session: HarnessSession): { meta: SessionMeta; transcript: SessionTranscript } {
  const { messages: _messages, pendingTurn: _pendingTurn, ...meta } = session;
  return { meta, transcript: transcriptOf(session) };
}

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

interface BaselineSession {
  meta: SessionMeta;
  transcript: SessionTranscript;
  /** The working array `transcript.messages` was copied from. */
  messagesFrom?: ListSource<NonNullable<HarnessSession['messages']>[number]>;
}

/** Which working list a baseline copy was taken from, and how it looked. */
interface ListSource<T> { list: readonly T[]; length: number; last: T | undefined }

/** A deep copy of `working` for a baseline, reusing `kept` when nothing in
 * it can have changed: the same array, as long as it was, ending in the same
 * element with the same contents. That takes the cost of an unchanged list
 * from its whole length to its last entry -- a conversation's history on
 * every 250 ms checkpoint of a streaming turn. Lists
 * here only ever grow or are replaced: nothing rewrites an entry in the
 * middle of one in place. Any other change falls back to comparing the whole
 * list, and a copy only when it really differs -- of the entries that are not
 * frozen: a history as read is (store/transcripts.ts), so a turn's end copies
 * the messages it added, not the conversation. */
function baselineList<T>(
  working: readonly T[] | undefined, kept: readonly T[] | undefined, from: ListSource<T> | undefined,
): { copy: T[] | undefined; from: ListSource<T> | undefined } {
  if (!working) return { copy: undefined, from: undefined };
  const source = { list: working, length: working.length, last: working[working.length - 1] };
  const unchanged = kept !== undefined && (
    (from?.list === working && from.length === working.length && from.last === source.last
      && sameData(kept[kept.length - 1], source.last))
    || sameData(kept, working));
  // A frozen entry (a history as read: store/transcripts.ts) cannot change, so the copy shares it.
  const copy = unchanged ? kept as T[]
    : Object.isFrozen(working) ? working as T[]
      : working.map((item) => (Object.isFrozen(item) ? item : cloneData(item)));
  return { copy, from: source };
}

export interface StateBaselineData {
  installationId: string;
  devicePublicKey?: Record<string, unknown>;
  localApiToken?: string;
  devicePrivateKeyPem?: string;
  accounts: AiHarnessAccount[];
  /** The invocations as they were, in order: the records themselves (frozen), not copies. */
  invocations: readonly Invocation[];
  globalSettings: HarnessDefaultSettings;
  providerSettings: HarnessState['providerSettings'];
  sessions: Map<string, BaselineSession>;
}

/** The snapshot a state object was last known to agree with on disk. Writes
 * diff against it so a process only ever persists what it actually changed. */
export const STATE_BASELINE = Symbol('clikcode.stateBaseline');
/** The drafts a read added (withDrafts), each as it was then. Not part of the
 * baseline -- a draft was never on disk, so dropping one is not a delete --
 * but the baseline its record merges against if it is stored meanwhile. */
export const DRAFT_BASELINE = Symbol('clikcode.draftBaseline');

export type BaselinedState = HarnessState & { [STATE_BASELINE]?: StateBaselineData; [DRAFT_BASELINE]?: Map<string, BaselineSession> };

/** One session as it is at this instant, sharing whatever `kept` already
 * holds unchanged (see baselineOf). */
export function baselineSession(session: HarnessSession, kept: BaselineSession | undefined): BaselineSession {
  const { meta } = splitSession(session);
  // Messages left unset were not opened. That is not an empty transcript:
  // reuse the one this baseline already holds so a later write cannot
  // replace the file with nothing. A transcript that was opened and cleared
  // has `messages: []`, which still takes the path below.
  if (session.messages === undefined && session.pendingTurn === undefined && kept) {
    return {
      meta: cloneData(meta),
      transcript: kept.transcript,
      ...(kept.messagesFrom ? { messagesFrom: kept.messagesFrom } : {}),
    };
  }
  const messages = baselineList(session.messages, kept?.transcript.messages, kept?.messagesFrom);
  const pendingTurn = kept && sameData(kept.transcript.pendingTurn, session.pendingTurn) ? kept.transcript.pendingTurn : cloneData(session.pendingTurn);
  const transcript: SessionTranscript = kept && messages.copy === kept.transcript.messages && pendingTurn === kept.transcript.pendingTurn
    ? kept.transcript
    : { ...(messages.copy !== undefined ? { messages: messages.copy } : {}), ...(pendingTurn !== undefined ? { pendingTurn } : {}) };
  return {
    meta: cloneData(meta),
    transcript,
    ...(messages.from ? { messagesFrom: messages.from } : {}),
  };
}

/** `state` exactly as it is at this instant. Whatever `previous` already
 * holds unchanged is shared with it rather than copied: history that did not
 * change is neither compared in full nor copied again, so a checkpoint's cost
 * follows what changed (the pending turn) rather than total history -- and
 * an unchanged transcript, or its unchanged history, is recognisable by
 * identity (see writeState and writeSessionTranscript). */
export function baselineOf(state: HarnessState, previous?: StateBaselineData): StateBaselineData {
  const sessions = new Map<string, BaselineSession>();
  for (const session of state.sessions ?? []) sessions.set(session.id, baselineSession(session, previous?.sessions.get(session.id)));
  return {
    installationId: state.installationId,
    devicePublicKey: cloneData(state.devicePublicKey),
    localApiToken: state.localApiToken,
    devicePrivateKeyPem: state.devicePrivateKeyPem,
    accounts: cloneData(state.accounts ?? []),
    invocations: invocationSnapshot(state.invocations ?? []),
    globalSettings: cloneData(state.globalSettings),
    providerSettings: cloneData(state.providerSettings),
    sessions,
  };
}

/** The invocations as they are at this instant. A record is frozen once it is
 * stored or read (invocations.ts), so this copy's own new calls are frozen here
 * and every record is shared, never copied: what changes later is a record
 * replaced, an identity the next write sees (invocationChange). */
function invocationSnapshot(working: readonly Invocation[]): readonly Invocation[] {
  for (const record of working) if (!Object.isFrozen(record)) freezeInvocation(record);
  return working.slice();
}

/** What this write does to the invocation log, by identity. A call is only ever
 * added at the end, so when the records this copy read are all still where they
 * were -- the same objects -- the rest is new and is appended: those another
 * writer has not stored already (the same copy written twice at once). Only a
 * record replaced or taken out (an account folded into another) needs the
 * whole list, merged by id with the log as it is now and stored whole. */
export function invocationChange(baseline: readonly Invocation[], working: readonly Invocation[], log: InvocationLog, disk: readonly Invocation[]): InvocationChange {
  let kept = working.length >= baseline.length;
  for (let position = 0; kept && position < baseline.length; position += 1) kept = working[position] === baseline[position];
  if (kept) return { append: working.slice(baseline.length).filter((record) => !log.has(record.id)) };
  return { rewrite: mergeById(baseline, working, disk) };
}

/** Take `stored` -- an account as it is on disk now -- as this copy's record of
 * it, as if just read: in the working copy (the same object, so whoever holds
 * it sees it) and in the baseline, so a later write does not store its fields
 * as this copy's own change over a newer one. A record this copy changed and
 * has not written yet is left as it is -- its usage reading aside, which was
 * published the moment it was taken (account-readings.ts). */
export function refreshAccount(state: HarnessState, stored: AiHarnessAccount): void {
  const working = state.accounts.find((account) => account.id === stored.id);
  if (!working || working === stored) return;
  const baseline = (state as BaselinedState)[STATE_BASELINE];
  const at = baseline ? baseline.accounts.findIndex((account) => account.id === stored.id) : -1;
  if (baseline && at >= 0 && !sameData(withoutReading(baseline.accounts[at]!), withoutReading(working))) return;
  for (const key of Object.keys(working)) delete (working as unknown as Record<string, unknown>)[key];
  Object.assign(working, cloneData(stored));
  if (baseline && at >= 0) baseline.accounts[at] = cloneData(stored);
}

/** Take on an account another window stored since this copy was read, as if read with it: not this copy's own change to write
 * back. Nothing is done for one this copy already holds (see refreshAccount). */
export function adoptStoredAccount(state: HarnessState, stored: AiHarnessAccount): void {
  if (state.accounts.some((account) => account.id === stored.id)) return;
  state.accounts.push(cloneData(stored));
  const baseline = (state as BaselinedState)[STATE_BASELINE];
  if (baseline && !baseline.accounts.some((account) => account.id === stored.id)) baseline.accounts.push(cloneData(stored));
}

export function rememberBaseline(state: HarnessState, baseline: StateBaselineData = baselineOf(state)): HarnessState {
  return hidden(state, STATE_BASELINE, baseline);
}

/** The index for a state that was not read from disk (no baseline to diff against). It stands for
 * what it holds and takes nothing away: a conversation or account on disk that it does not list
 * is kept, since a state built from scratch does not know what else is stored. */
export function indexFromWorking(state: HarnessState, disk: StateIndex | undefined, removed: ReadonlySet<string> = new Set()): StoredIndex {
  const sessions = (state.sessions ?? []).map((session) => splitSession(session).meta);
  const accounts = state.accounts ?? [];
  const listed = new Set(sessions.map((session) => session.id));
  const known = new Set(accounts.map((account) => account.id));
  const deletedSessions = nextTombstones(disk?.deletedSessions, removed, listed);
  return {
    version: HARNESS_STATE_VERSION,
    installationId: state.installationId || disk?.installationId || randomUUID(),
    ...(state.devicePublicKey && Object.keys(state.devicePublicKey).length ? { devicePublicKey: state.devicePublicKey } : {}),
    accounts: [...(disk?.accounts ?? []).filter((account) => !known.has(account.id)), ...accounts],
    sessions: [...(disk?.sessions ?? []).filter((session) => !listed.has(session.id) && !removed.has(session.id)), ...sessions],
    ...(deletedSessions ? { deletedSessions } : {}),
    // Rollups are derived on disk under the lock and never come from a snapshot.
    invocationRollups: disk?.invocationRollups ?? {},
    ...(disk?.rolledThrough ? { rolledThrough: disk.rolledThrough } : {}),
    globalSettings: state.globalSettings,
    providerSettings: state.providerSettings ?? {},
  };
}

export function mergedIndex(baseline: StateBaselineData, state: HarnessState, disk: StateIndex, drafts?: ReadonlyMap<string, BaselineSession>, removed: ReadonlySet<string> = new Set()): StoredIndex {
  const changed = <T>(before: T, after: T, onDisk: T): T => (!sameData(before, after) ? after : onDisk);
  const devicePublicKey = changed(baseline.devicePublicKey, state.devicePublicKey, disk.devicePublicKey);
  const { devicePublicKey: _previousKey, deletedSessions: stored, invocations: _logged, ...rest } = disk;
  const sessions = mergeSessionRows(
    [...baseline.sessions.values()].map((entry) => entry.meta),
    (state.sessions ?? []).map((session) => splitSession(session).meta),
    disk.sessions ?? [], drafts && new Map([...drafts].map(([id, entry]) => [id, entry.meta])), removed, new Set(Object.keys(stored ?? {})),
  );
  const deletedSessions = nextTombstones(stored, removed, new Set(sessions.map((session) => session.id)));
  return {
    ...rest,
    // Never stamp this writer's version over what is on disk.
    version: disk.version,
    installationId: disk.installationId || state.installationId,
    ...(devicePublicKey && Object.keys(devicePublicKey).length ? { devicePublicKey } : {}),
    accounts: mergeById(baseline.accounts, state.accounts ?? [], disk.accounts ?? [], mergeAccount),
    sessions,
    ...(deletedSessions ? { deletedSessions } : {}),
    globalSettings: mergeRecord(baseline.globalSettings, state.globalSettings, disk.globalSettings),
    providerSettings: mergeRecord(baseline.providerSettings, state.providerSettings, disk.providerSettings),
  };
}
