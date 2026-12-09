/** One record per turn that ran, kept on disk per conversation, so /redo
 * puts back the edits of the conversation's actual turns from any window --
 * the turn ran in a worker or a script, /redo runs wherever it is typed --
 * and /changes, /hindsight and `/changes <path>` can say what each turn edited.
 *
 * Every turn is recorded where every turn path goes through (the turn
 * journal, turn/turn-journal.ts), a turn with no edits too: otherwise an undo
 * after a turn that changed nothing reached back to an older one while saying
 * "the last turn". Each record names the store that owns its edits, fixed when
 * the turn ran, so a conversation that switched harness undoes each turn with
 * the store that recorded it:
 *  - `agent`: ClikCode's own agent; real pre-image snapshots
 *    (agent/file-checkpoints.ts) taken between `startedAt` and `at`, while
 *    that store keeps them; past its retention, the reported diffs below.
 *  - `reported`: a vendor harness; only the diffs its event stream reported
 *    (`changes`). A record without `store` predates this and is `reported`.
 *
 * Retention: every turn of the conversation keeps its record -- its prompt,
 * when, and each file with the lines added and removed -- so the numbers
 * reach back as far as the conversation does. What is bounded is the diff
 * TEXT: once a log is over DIFF_TEXT_BUDGET, the oldest turns' diff lines are
 * dropped (counted in `omitted`) until it fits. /changes N then shows such a
 * turn's files without its lines, and its edits are not reversed by /redo
 * (a change known only in part is never put back), unless the agent's
 * snapshots still hold them. */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { FileDiff } from '../agent/line-diff.js';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import { lifecycle, fallback } from '../runtime/lifecycle-log.js';
import { atomicWriteFile } from './store/files.js';
import { withFileLock } from './store/locks.js';
import { safeRecordFileName } from './store/paths.js';

type TurnChangeStore = 'agent' | 'reported';

export interface TurnChangeRecord {
  /** When the turn ended. */
  at: string;
  startedAt?: string;
  /** What the user sent, to name the turn. */
  prompt?: string;
  store?: TurnChangeStore;
  /** Every finished call's reported diffs, in the order made. */
  changes: FileDiff[];
}

/** Bytes of a log's JSON before its oldest turns' diff text goes (the
 * records stay). A record without its lines is a few hundred bytes, so a
 * conversation of thousands of turns still reads in a moment. */
const DIFF_TEXT_BUDGET = 2 * 1024 * 1024;

/** `records` within `budget` bytes of JSON: the oldest turns' diff lines are
 * dropped first, newest kept whole, every record kept. */
export function withinDiffBudget(records: readonly TurnChangeRecord[], budget = DIFF_TEXT_BUDGET): TurnChangeRecord[] {
  const sizes = records.map((record) => Buffer.byteLength(JSON.stringify(record), 'utf8') + 1);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  const kept = [...records];
  for (let index = 0; index < kept.length - 1 && total > budget; index += 1) {
    const record = kept[index]!;
    if (!record.changes.some((change) => change.lines.length)) continue;
    const stripped: TurnChangeRecord = {
      ...record,
      changes: record.changes.map((change) => {
        const dropped = change.lines.filter((line) => line.kind !== 'gap').length;
        return dropped ? { ...change, lines: [], omitted: (change.omitted ?? 0) + dropped } : change;
      }),
    };
    const size = Buffer.byteLength(JSON.stringify(stripped), 'utf8') + 1;
    total -= sizes[index]! - size;
    kept[index] = stripped;
  }
  return kept;
}

function logPath(stateDir: string, sessionId: string): string {
  return path.join(stateDir, 'turn-changes', `${safeRecordFileName(sessionId)}.json`);
}

/** The log's own cross-process lock: a turn recording itself and a /redo's
 * read-modify-write never interleave, whichever processes they run in. Not
 * the session or state lock -- neither is needed, and a /redo must not wait
 * on a turn's transcript writes. */
export function withTurnChangesLock<T>(stateDir: string, sessionId: string, run: () => Promise<T>): Promise<T> {
  return withFileLock(`${logPath(stateDir, sessionId)}.lock`, run);
}

export async function readTurnChanges(stateDir: string, sessionId: string): Promise<TurnChangeRecord[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(logPath(stateDir, sessionId), 'utf8')) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is TurnChangeRecord => Boolean(item) && Array.isArray((item as TurnChangeRecord).changes)) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    if (error instanceof SyntaxError) {
      // Unreadable is not empty: the next turn's record would otherwise be written over what is left of it. Moved aside whole (never
      // deleted), said in the lifecycle log, and /undo says so (corruptTurnChangeLogs).
      const file = logPath(stateDir, sessionId);
      const aside = `${file}.corrupt-${Date.now()}`;
      await fs.rename(file, aside).catch((renameError: unknown) => lifecycle('turn-changes.quarantine-failed', { sessionId, message: String(renameError) }));
      lifecycle('turn-changes.corrupt', { sessionId, movedTo: aside });
      return [];
    }
    throw error;
  }
}

/** Logs of this conversation that were unreadable and set aside (readTurnChanges), newest last. */
export async function corruptTurnChangeLogs(stateDir: string, sessionId: string): Promise<string[]> {
  const file = logPath(stateDir, sessionId);
  const names = await fs.readdir(path.dirname(file)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
    throw error;
  });
  return names.filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`)).sort().map((name) => path.join(path.dirname(file), name));
}

/** Replace the log. Call inside withTurnChangesLock. */
export async function writeTurnChanges(stateDir: string, sessionId: string, records: readonly TurnChangeRecord[]): Promise<void> {
  const file = logPath(stateDir, sessionId);
  if (!records.length) { await fs.rm(file, { force: true }); return; }
  // Not fsynced, as it never was: an /undo record lost to a power cut loses only that undo.
  await atomicWriteFile(file, JSON.stringify(withinDiffBudget(records)), { durable: false });
}

/** Add one turn's record, under the log's lock. */
export function appendTurnChanges(stateDir: string, sessionId: string, record: TurnChangeRecord): Promise<void> {
  return withTurnChangesLock(stateDir, sessionId, async () => {
    const records = await readTurnChanges(stateDir, sessionId);
    await writeTurnChanges(stateDir, sessionId, [...records, { ...record, changes: [...record.changes] }]);
  });
}

/** One turn being recorded: fed the turn's activity, written when it ends. */
export class TurnRecorder {
  private readonly collector = new TurnChangeCollector();
  private startedAt: string | undefined;

  constructor(private readonly prompt: string, private readonly store: TurnChangeStore) {}

  /** The turn really started (its journal opened): from here it is a turn
   * of the conversation, and is recorded however it ends. */
  start(): void { this.startedAt ??= new Date().toISOString(); }

  add(event: HarnessActivityEvent): void { this.collector.add(event); }

  /** Write the record; nothing for a turn that never started. */
  async finish(stateDir: string, sessionId: string): Promise<void> {
    if (!this.startedAt) return;
    const startedAt = this.startedAt;
    this.startedAt = undefined;
    await appendTurnChanges(stateDir, sessionId, {
      at: new Date().toISOString(), startedAt, prompt: this.prompt, store: this.store, changes: this.collector.take(),
    });
  }
}

/** Collects one turn's reported changes from its activity events. A call
 * reported finished more than once (an update after the result) counts
 * once, with its last diff: reversing the same edit twice would fail. */
class TurnChangeCollector {
  private readonly byCall = new Map<string, FileDiff[]>();
  private readonly order: Array<string | FileDiff[]> = [];

  add(event: HarnessActivityEvent): void {
    if (event.kind !== 'tool-done' || !event.diff?.length) return;
    const files = event.diff.filter((file) => file.path);
    if (!files.length) return;
    if (!event.id) { this.order.push(files); return; }
    const key = `${event.parentId ?? ''}\0${event.id}`;
    if (!this.byCall.has(key)) this.order.push(key);
    this.byCall.set(key, files);
  }

  /** The turn's changes, and a fresh start for the next turn. */
  take(): FileDiff[] {
    const out = this.order.flatMap((item) => typeof item === 'string' ? this.byCall.get(item) ?? [] : item);
    this.byCall.clear();
    this.order.length = 0;
    return out;
  }
}

// ---------------------------------------------------------------------------
// /changes: the recorded turns, newest first, numbered as turns ago -- 1 is
// the last turn.
// ---------------------------------------------------------------------------

function promptLine(record: TurnChangeRecord, width = 60): string {
  const prompt = record.prompt?.replace(/\s+/g, ' ').trim() || '(no prompt recorded)';
  return prompt.length > width ? `${prompt.slice(0, width - 1)}…` : prompt;
}

function shownPath(file: string, workspace: string | undefined): string {
  if (!workspace || !path.isAbsolute(file)) return file;
  const relative = path.relative(workspace, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file;
}

/** The record `n` turns ago (1 = the last), or undefined. */
export function turnChangesAgo(records: readonly TurnChangeRecord[], n: number): TurnChangeRecord | undefined {
  return Number.isInteger(n) && n >= 1 ? records[records.length - n] : undefined;
}

/** `/changes`: one line per recorded turn, newest first -- its prompt, the
 * files it edited, and the lines added and removed. */
export function turnChangesList(records: readonly TurnChangeRecord[], workspace?: string): string {
  if (!records.length) return 'No turns recorded yet in this conversation. Each turn\'s file edits are listed here once it has run.';
  const rows = [...records].reverse().map((record, index) => {
    const files = [...new Set(record.changes.flatMap((change) => (change.path ? [shownPath(change.path, workspace)] : [])))];
    const added = record.changes.reduce((sum, change) => sum + change.additions, 0);
    const removed = record.changes.reduce((sum, change) => sum + change.removals, 0);
    const what = files.length
      ? `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3} more` : ''} · +${added} -${removed}`
      : 'no edits seen';
    return `  ${String(index + 1).padStart(2)}  ${promptLine(record)}\n      ${what}`;
  });
  return [...rows, '', '/changes N shows that turn\'s diff; /redo goes back to before one of your prompts and puts its edits and later ones back.'].join('\n');
}

/** `/changes N`: that turn's diff, file by file. */
export function turnChangesDiff(record: TurnChangeRecord, n: number, workspace?: string): string {
  const head = `Turn ${n} · ${promptLine(record, 80)}`;
  if (!record.changes.length) return `${head}\n\nNo edits seen: edits made by a shell command, or by a tool that reports no diff, are not recorded.`;
  const files = record.changes.map((change) => {
    const title = `${change.path ? shownPath(change.path, workspace) : '(unnamed file)'}  +${change.additions} -${change.removals}${change.change === 'add' ? ' (new)' : change.change === 'delete' ? ' (deleted)' : ''}`;
    const lines = change.lines.map((line) => line.kind === 'gap' ? '  …' : `${line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '} ${line.text}`);
    return [title, ...lines, ...(change.omitted ? [`  … ${change.omitted} more lines not recorded`] : [])].join('\n');
  });
  return [head, ...files].join('\n\n');
}

// ---------------------------------------------------------------------------
// /changes <path>: which conversations' turns edited one file, across every
// conversation's log, newest first.
// ---------------------------------------------------------------------------

export interface FileTurn {
  sessionId: string;
  /** The turn as that conversation's /changes numbers it: 1 is its last. */
  turnsAgo: number;
  record: TurnChangeRecord;
  additions: number;
  removals: number;
}

/** Every recorded turn, in any conversation, whose edits name `file` (a
 * relative path in a record is that conversation's workspace's), newest first. */
export async function turnsThatEdited(
  stateDir: string, sessions: readonly { id: string; workspace?: string }[], file: string,
): Promise<FileTurn[]> {
  const target = path.resolve(file);
  const logged = new Set(await fs.readdir(path.join(stateDir, 'turn-changes')).catch(fallback('session/turn-changes', [] as string[])));
  const found: FileTurn[] = [];
  for (const session of sessions) {
    if (!logged.has(`${safeRecordFileName(session.id)}.json`)) continue;
    const records = await readTurnChanges(stateDir, session.id);
    records.forEach((record, index) => {
      const edits = record.changes.filter((change) => change.path && path.resolve(session.workspace ?? '', change.path) === target);
      if (!edits.length) return;
      found.push({
        sessionId: session.id, turnsAgo: records.length - index, record,
        additions: edits.reduce((sum, change) => sum + change.additions, 0),
        removals: edits.reduce((sum, change) => sum + change.removals, 0),
      });
    });
  }
  return found.sort((left, right) => right.record.at.localeCompare(left.record.at));
}

/** Where the prompt of the turn `n` ago is in `messages`: records and user
 * messages matched newest first, so a prompt sent twice finds its own copy.
 * Undefined when it is not there (a prompt ClikCode expanded, a span
 * compacted since). */
export function turnMessageIndex(
  messages: readonly { role: string; content: string }[], records: readonly TurnChangeRecord[], n: number,
): number | undefined {
  let cursor = messages.length - 1;
  for (let ago = 1; ago <= n && ago <= records.length; ago += 1) {
    const prompt = records[records.length - ago]!.prompt?.trim();
    let found: number | undefined;
    for (let at = cursor; prompt && at >= 0; at -= 1) {
      if (messages[at]!.role === 'user' && messages[at]!.content.trim() === prompt) { found = at; break; }
    }
    if (ago === n) return found;
    if (found !== undefined) cursor = found - 1;
  }
  return undefined;
}

/** One row per turn, for a picker or a panel: when, which conversation,
 * what was asked, and the lines that turn changed in the file. */
export function fileTurnRow(turn: FileTurn, title: string, when: string): { label: string; detail: string } {
  return { label: `${when} · ${title}`, detail: `turn ${turn.turnsAgo} · "${promptLine(turn.record, 50)}" · +${turn.additions} -${turn.removals}` };
}
