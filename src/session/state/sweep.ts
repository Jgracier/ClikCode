/** One housekeeping pass over the state directory, at most once a day.
 *
 * Deleting a chat removes everything it had (writeState ->
 * forgetSessionArtifacts). This pass is for what older builds, crashes and
 * other processes left: artifacts of chats that no longer exist, temporaries a crash stranded, stored empty chats, and the
 * journals of turns whose process died long ago. Bounded and best-effort:
 * nothing depends on it running, and a failure only means the next one
 * tries again. */

import { quiet } from '../../runtime/lifecycle-log.js';
import { stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blankChatSweepable } from '../blank.js';
import { sessionFromIndex } from '../list-facts.js';
import { liveForDecision, liveWorkers } from '../liveness.js';
import type { HarnessSession } from '../model.js';
import { ensurePrivateDirectory } from '../store/files.js';
import { forgetSessionArtifacts, hasTranscript, removeStrandedFiles, sessionIdsWithArtifacts } from '../store/forget.js';
import { safeRecordFileName, stateDirectory } from '../store/paths.js';
import { sessionTranscriptMessages } from '../../turn/checkpoint.js';
import { loadIndex } from './index-file.js';
import { openedSession, readState } from './read.js';
import { writeState } from './write.js';
import { deleteConversations } from './deletions.js';

const HOUR_MS = 60 * 60_000;
const SWEEP_EVERY_MS = 24 * HOUR_MS;
/** Anything younger may belong to a chat being created right now. */
const ORPHAN_MIN_AGE_MS = HOUR_MS;
/** A turn journal with no process behind it for this long is settled into
 * the conversation, exactly as the chat's next turn would (beginPendingTurn). */
const STALE_TURN_MS = 24 * HOUR_MS;
/** At most this many orphans are removed per pass. */
const MAX_ORPHANS = 500;
/** A listed chat with no transcript at all, untouched this long, is a row a
 * lost index entry left behind (a transcript is rewritten on every turn). */
const ROW_WITHOUT_TRANSCRIPT_MS = 30 * 24 * HOUR_MS;

interface SweepReport { orphans: number; stranded: number; blank: number; settled: number; rows: number }

/** A turn journal nothing is running, old enough that no one is waiting on it. */
function staleTurn(session: HarnessSession, workerIsLive: (id: string) => boolean, isOpen: (id: string) => boolean, now: number): boolean {
  const pending = session.pendingTurn;
  if (!pending || session.resumeAt || workerIsLive(session.id) || isOpen(session.id)) return false;
  return now - (Date.parse(pending.updatedAt ?? pending.startedAt) || 0) > STALE_TURN_MS;
}

async function oldEnough(path: string, now: number): Promise<boolean> {
  const info = await stat(path).catch(quiet('session/state/sweep'));
  return !info || now - info.mtimeMs > ORPHAN_MIN_AGE_MS;
}

export async function sweepState(now = Date.now()): Promise<SweepReport> {
  const report: SweepReport = { orphans: 0, stranded: 0, blank: 0, settled: 0, rows: 0 };
  report.stranded = await removeStrandedFiles(HOUR_MS, now);

  // Which chats the passes below may act on, found one transcript at a time: readState() holds every transcript at once (2.4 GB
  // for 540 chats). Only those chats are then opened together, which are few: an empty chat, a turn with no process behind it.
  const light = await readState({ transcripts: [] });
  const first = await liveWorkers();
  const firstIsLive = liveForDecision(first);
  const candidates = new Set<string>();
  for (const meta of light.sessions) {
    const session = sessionFromIndex(meta) ? await openedSession(meta) ?? meta : meta;
    if ((sessionFromIndex(session) && blankChatSweepable(session, firstIsLive, now, first.isOpen)) || staleTurn(session, firstIsLive, first.isOpen, now)) candidates.add(meta.id);
  }
  const state = candidates.size ? await readState({ transcripts: [...candidates] }) : light;
  // Which workers run could not be read: every chat counts as running, so no blank one is deleted
  // and no journal settled as a crash on a guess (the next pass knows). Read again now: the pass above took a while.
  const workers = await liveWorkers();
  const workerIsLive = liveForDecision(workers);
  const { isOpen } = workers;
  let changed = false;
  // Empty chats left on disk (with or without a transcript file), under the
  // same rule as every other blank sweep: never one something may be using.
  const blank = state.sessions.filter((session) => candidates.has(session.id) && sessionFromIndex(session) && blankChatSweepable(session, workerIsLive, now, isOpen)).map((session) => session.id);
  report.blank = blank.length;
  if (report.blank) { deleteConversations(state, blank); changed = true; }
  for (const session of state.sessions) {
    if (!candidates.has(session.id) || !staleTurn(session, workerIsLive, isOpen, now)) continue;
    session.messages = sessionTranscriptMessages(session);
    delete session.pendingTurn;
    report.settled += 1;
    changed = true;
  }
  if (changed) await writeState(state);

  // Artifacts of conversations that were deleted (a tombstone in the index), under every name the
  // stores give their ids. A chat merely missing from the index is not deleted: its checkpoints and
  // tool output are the one copy there is, and stay.
  const names = (id: string): string[] => [id, safeRecordFileName(id), id.replace(/[^A-Za-z0-9._-]/g, '_')];
  const deleted = new Set(Object.keys((await loadIndex())?.deletedSessions ?? {}).flatMap(names));
  const listed = new Set(state.sessions.flatMap((session) => names(session.id)));
  const root = stateDirectory();
  for (const id of await sessionIdsWithArtifacts()) {
    if (report.orphans >= MAX_ORPHANS) break;
    const places = [join(root, 'sessions', id), join(root, 'checkpoints', id), join(root, 'turn-changes', `${id}.json`)];
    if (!(await Promise.all(places.map((path) => oldEnough(path, now)))).every(Boolean)) continue;
    // A sub-agent's directory is named for a chat that still exists but is not
    // one (sessions/<parent>.task.<uuid>), so listing alone calls it live and
    // it stays forever. It goes once the chat it ran for is gone or the run is
    // long dead; a live run's directory is touched every turn.
    const parent = id.split('.task.')[0];
    if (listed.has(id) || (!deleted.has(id) && (listed.has(parent) || !id.includes('.task.')))) continue;
    await forgetSessionArtifacts(id);
    report.orphans += 1;
  }
  // A conversation row whose transcript is gone is not a conversation. It is
  // kept when something may still be holding it (a row is not a file, so it
  // has no age of its own: only a tombstone, or being old itself, says gone).
  const gone: string[] = [];
  for (const session of state.sessions) {
    if (await hasTranscript(session.id)) continue;
    const stamp = Date.parse(session.updatedAt) || 0;
    if (!deleted.has(session.id) && now - stamp < ROW_WITHOUT_TRANSCRIPT_MS) continue;
    gone.push(session.id);
  }
  if (gone.length) {
    // One write: the row is deleted from the copy on disk, not only from this
    // one, or the next read brings it back (a write merges against disk).
    deleteConversations(state, gone);
    report.rows = gone.length;
    await writeState(state);
  }
  return report;
}

let running: Promise<SweepReport | undefined> | undefined;

/** sweepState, at most once a day per state directory and once per process.
 * Not under the test runner, whose fixtures are full of old, empty chats a
 * background pass would delete mid-test; tests call sweepState directly. */
export function sweepStateDaily(): Promise<SweepReport | undefined> {
  if (process.env.VITEST) return Promise.resolve(undefined);
  running ??= (async () => {
    await ensurePrivateDirectory(join(stateDirectory(), 'cache'));
    const marker = join(stateDirectory(), 'cache', 'state-sweep');
    const last = await stat(marker).catch(quiet('session/state/sweep'));
    if (last && Date.now() - last.mtimeMs < SWEEP_EVERY_MS) return undefined;
    // Claimed before the pass, so two launches at once do not both run it.
    await writeFile(marker, '', { mode: 0o600 }).catch(quiet('session/state/sweep'));
    const now = new Date();
    await utimes(marker, now, now).catch(quiet('session/state/sweep'));
    return sweepState();
  })();
  return running;
}
