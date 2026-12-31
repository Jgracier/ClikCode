/** Durable turn state, completion, and interrupted-turn recovery. */
import chalk from 'chalk';
import { cloneData } from '../session/store/data.js';
import { normalizeSessionTitle, titleFromFirstMessage } from '../session/title.js';
import type { HarnessSession, HarnessState, OpenThought, TurnMark } from '../session/model.js';
import type { AiHarnessAccount } from '../harness/definition.js';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import type { LiveTurnSubmission } from './live-input.js';
import type { TurnRunOptions } from './session-turn.js';
import { lifecycle, quiet } from '../runtime/lifecycle-log.js';
import { readState } from '../session/state/read.js';
import { writeState, writeTranscriptCheckpoint } from '../session/state/write.js';
import { beginPendingTurn, consumeSessionTurn, discardPendingTurn, enqueueSessionTurn, failPendingTurn, finishPendingTurn, recordPendingActivity, recordPendingMark, recordPendingSteer, setPendingThought, stopPendingCalls, updatePendingResponse } from './checkpoint.js';
import { MarkSequencer, readTurnMarks } from './turn-marks.js';
import { readTurnActivities } from './turn-activities.js';
import { modelStartWord } from '../harness/protocol/turn-pace.js';
import { recordSuccessfulAccountTurn } from './account-outcome.js';
import { recordInvocation, showStopReason } from './turn-output.js';

/** Name a chat: the vendor's own title when it reports one, else the user's
 * first message. A /rename is the user's and is left alone; a name taken from
 * the first message gives way to the vendor's title once the vendor has one. */
async function nameSession(
  session: HarnessSession,
  sources: { vendor?: () => Promise<string | undefined> },
): Promise<void> {
  if (session.nameSource === 'user') return;
  if (session.nameSource !== 'message' && session.name) return;
  const vendorRaw = await sources.vendor?.().catch(quiet('turn/turn-journal'));
  const vendorTitle = vendorRaw ? normalizeSessionTitle(vendorRaw) : undefined;
  if (vendorTitle) {
    session.name = vendorTitle;
    session.nameSource = 'provider';
    return;
  }
  if (session.name) return;
  const first = session.messages?.find((message) => message.role === 'user')?.content ?? session.pendingTurn?.prompt;
  const title = first ? titleFromFirstMessage(first) : undefined;
  if (!title) return;
  session.name = title;
  session.nameSource = 'message';
}

function interruptedTurnMessages(
  messages: NonNullable<HarnessSession['messages']>, prompt: string, partialResponse: string, outputStarted: boolean,
): NonNullable<HarnessSession['messages']> {
  if (!outputStarted) return messages;
  const next = [...messages, { role: 'user' as const, content: prompt }];
  if (partialResponse) next.push({ role: 'assistant', content: partialResponse });
  return next;
}

export async function preserveInterruptedTurn(id: string, prompt: string, partialResponse: string, outputStarted: boolean): Promise<void> {
  if (!outputStarted) return;
  const state = await readState({ transcripts: [id] });
  const session = state.sessions.find((item) => item.id === id);
  if (!session) return;
  if (session.pendingTurn?.prompt === prompt) {
    stopPendingCalls(session);
    if (partialResponse) updatePendingResponse(session, partialResponse, 'replace', new Date().toISOString());
    finishPendingTurn(session, partialResponse || undefined, new Date().toISOString(), true);
  } else session.messages = interruptedTurnMessages(session.messages ?? [], prompt, partialResponse, outputStarted);
  session.attachments = [];
  session.shellNotes = [];
  session.updatedAt = new Date().toISOString();
  await writeState(state);
}

export async function discardInterruptedTurn(id: string, prompt: string): Promise<void> {
  const state = await readState({ transcripts: [id] });
  const session = state.sessions.find((item) => item.id === id);
  if (!session || !discardPendingTurn(session, prompt)) return;
  session.updatedAt = new Date().toISOString();
  await writeState(state);
}

/** End the live status after a failed turn without losing the request and
 * partial answer that a later account or provider may continue. */
export async function markFailedTurn(id: string, prompt: string, unsaved?: { marks?: readonly TurnMark[] }): Promise<void> {
  const state = await readState({ transcripts: [id] });
  const session = state.sessions.find((item) => item.id === id);
  if (!session) return;
  const now = new Date().toISOString();
  // Preflight can fail before the route opens its journal. The worker has
  // already accepted this request and shown its notices; keep those facts
  // before its final snapshot replaces the live view with saved state.
  if (unsaved) {
    if (session.pendingTurn?.prompt.trim() !== prompt.trim()) beginPendingTurn(session, prompt, now);
    for (const mark of unsaved.marks ?? []) recordPendingMark(session, mark, now);
  }
  if (failPendingTurn(session, prompt, now)) await writeState(state);
}

const QUEUED_TURN_ALREADY_RUN = 'ERR_QUEUED_TURN_ALREADY_RUN';

function queuedTurnAlreadyRunError(queuedTurnId: string): Error {
  return Object.assign(new Error(`queued turn ${queuedTurnId} already ran`), { code: QUEUED_TURN_ALREADY_RUN });
}

/** A queued turn that another submit had already taken off the queue. */
export function isQueuedTurnAlreadyRun(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === QUEUED_TURN_ALREADY_RUN;
}

/** Serializes bounded checkpoint writes for one in-flight turn. Deltas update
 * memory immediately and coalesce into a write of the transcript alone (never
 * the shared index), while start, provider identity changes, completion, and
 * error unwinding force a full durable flush. */
export class DurableTurnCheckpoint {
  private timer: NodeJS.Timeout | undefined;
  private writes: Promise<void> = Promise.resolve();
  private dirty = false;
  /** Something on the session's index row changed since the last full write
   *  (touch): the debounced write must be a full one. */
  private rowDirty = false;
  /** close(): the turn was settled from outside; nothing more is written. */
  private closed = false;
  /** Also told every activity: the turn's record for /undo (session/turn-changes.ts). */
  private recorder: { add(event: HarnessActivityEvent): void } | undefined;

  /** The turn's one counter. The worker's observer takes it over when it is
   * bound to this journal (TurnObserver.bindJournal), so a row's number is
   * the same on the screen and in the saved turn. */
  readonly sequencer = new MarkSequencer();

  private constructor(private readonly state: HarnessState, readonly session: HarnessSession) {
    // A journal already holding rows (a turn resumed) goes on after them.
    const pending = session.pendingTurn;
    if (pending) {
      for (const activity of readTurnActivities(pending.activities)) this.sequencer.raiseTo(activity.event.seq ?? 0);
      for (const mark of readTurnMarks(pending.marks)) this.sequencer.raiseTo(mark.seq);
      for (const steer of pending.steers ?? []) this.sequencer.raiseTo(steer.seq ?? 0);
    }
  }

  static async start(
    state: HarnessState, session: HarnessSession, prompt: string, queuedTurnId?: string, automatic?: string, foldedQueuedTurnIds: readonly string[] = [],
  ): Promise<DurableTurnCheckpoint> {
    // Taking a queued turn off the queue is what claims it. One already gone
    // was run by another submit of the same entry (a second window whose
    // read of the queue predates that run): running it again is the double.
    const before = queuedTurnId ? { queuedTurns: session.queuedTurns, pendingTurn: cloneData(session.pendingTurn), messages: session.messages, updatedAt: session.updatedAt } : undefined;
    if (queuedTurnId && !consumeSessionTurn(session, queuedTurnId, 'started')) throw queuedTurnAlreadyRunError(queuedTurnId);
    if (queuedTurnId) for (const id of foldedQueuedTurnIds) consumeSessionTurn(session, id, 'folded');
    const checkpoint = new DurableTurnCheckpoint(state, session);
    beginPendingTurn(session, prompt, new Date().toISOString(), automatic);
    if (!before) {
      // The prompt does not wait for this write. A failed one never stopped the turn (it runs in
      // memory and later writes retry), and the vendor answering is what the journal records --
      // every later write is ordered after this one. Awaited, it was the full transcript rewritten
      // before the prompt went out: 300-800 ms on a 24 MB conversation, under the state lock.
      void checkpoint.enqueue().catch((error: unknown) => checkpoint.persistFailed('start', error));
      return checkpoint;
    }
    try {
      await checkpoint.enqueue();
    } catch (error) {
      // A queued turn is consumed by this very write. If it did not land the
      // entry is still queued on disk, and running anyway would let it run
      // again: the turn does not start, and the entry stays (restored here,
      // so a later write of this state does not drop it) for the caller to
      // report as stalled.
      checkpoint.persistFailed('start', error);
      session.queuedTurns = before.queuedTurns;
      if (!session.queuedTurns) delete session.queuedTurns;
      if (before.pendingTurn) session.pendingTurn = before.pendingTurn; else delete session.pendingTurn;
      if (before.messages) session.messages = before.messages; else delete session.messages;
      session.updatedAt = before.updatedAt;
      throw error;
    }
    return checkpoint;
  }

  /** The turn is waiting on a private model finding a server or loading. Saved at most every ten seconds: the
   *  phase is reported every second and the list only needs to know the turn is alive and what it waits on. */
  waitingOnModel(phase: string): void {
    const pending = this.session.pendingTurn;
    if (!pending) return;
    const word = modelStartWord(phase);
    const now = Date.now();
    if (pending.waitingOn === word && now - Date.parse(pending.updatedAt) < 10_000) return;
    pending.waitingOn = word;
    pending.updatedAt = new Date(now).toISOString();
    this.schedule();
  }

  response(text: string, mode: 'append' | 'replace' = 'append'): void {
    if (this.session.pendingTurn?.waitingOn) delete this.session.pendingTurn.waitingOn;
    updatePendingResponse(this.session, text, mode, new Date().toISOString());
    this.schedule();
  }

  activity(event: HarnessActivityEvent): void {
    // Numbered here, in place: the observer is shown the same object next.
    if (this.session.pendingTurn?.waitingOn) delete this.session.pendingTurn.waitingOn;
    const stamped = this.sequencer.stamp(event);
    this.recorder?.add(stamped);
    recordPendingActivity(this.session, stamped, new Date().toISOString());
    this.schedule();
  }

  /** A thought, plan, notice or approval outcome of the turn, from the
   * observer that saw it (TurnMarkJournal). */
  recordMark(mark: TurnMark): void {
    recordPendingMark(this.session, mark, new Date().toISOString());
    this.schedule();
  }

  /** The thought being had; undefined when it settled. */
  setThought(thought: OpenThought | undefined): void {
    setPendingThought(this.session, thought, new Date().toISOString());
    this.schedule();
  }

  /** Where a steer the turn took was placed: what its message and its
   * `submission` answer carry, so every window orders it the same. */
  steerOrder(id: string): { seq: number; responseOffset: number } | undefined {
    const steer = this.session.pendingTurn?.steers?.find((item) => item.id === id);
    return steer?.seq === undefined ? undefined : { seq: steer.seq, responseOffset: steer.responseOffset ?? 0 };
  }

  /** Queues a message behind this turn: `steer` marks it to go into the turn when the vendor can take it. */
  async queue(submission: LiveTurnSubmission, steer = false): Promise<void> {
    // ClikCode's own note to the model (steerNote) is never a queued turn.
    const { kind, ...rest } = submission;
    if (kind === 'note') return;
    enqueueSessionTurn(this.session, { ...rest, ...(kind ? { kind } : {}), ...(steer ? { steer: true } : {}) }, new Date().toISOString());
    try {
      await this.persistNow();
    } catch (error) {
      // Queued in memory and then failed to write is the one outcome the
      // composer cannot represent: this call rejecting hands the text back to
      // the draft, while the entry a later flush persists runs the turn
      // anyway -- the message both came back and was sent. Take it out again
      // so the rejection is the truth.
      consumeSessionTurn(this.session, submission.id, 'persist-failed');
      throw error;
    }
  }

  /** The oldest waiting message the user typed, marked to go into this turn or not. */
  oldestMessage(): LiveTurnSubmission | undefined {
    const entry = (this.session.queuedTurns ?? []).find((item) => item.kind === undefined);
    return entry && { id: entry.id, text: entry.text, submittedAt: entry.submittedAt };
  }

  /** The oldest waiting message marked to go into this turn. */
  nextSteer(): LiveTurnSubmission | undefined {
    const entry = (this.session.queuedTurns ?? []).find((item) => item.kind === undefined && item.steer);
    return entry && { id: entry.id, text: entry.text, submittedAt: entry.submittedAt };
  }

  /** Marks a waiting message to go into this turn. */
  async mark(id: string): Promise<boolean> {
    const entry = (this.session.queuedTurns ?? []).find((item) => item.id === id);
    if (!entry) return false;
    if (!entry.steer) { entry.steer = true; await this.persistNow(); }
    return true;
  }

  /** The reverse of mark: the message runs as the next turn, not into this one. */
  async unmark(id: string): Promise<boolean> {
    const entry = (this.session.queuedTurns ?? []).find((item) => item.id === id);
    if (!entry) return false;
    if (entry.steer) { delete entry.steer; await this.persistNow(); }
    return true;
  }

  /** Takes a waiting message out of the queue. */
  async remove(id: string): Promise<boolean> {
    if (!consumeSessionTurn(this.session, id, 'removed')) return false;
    await this.persistNow();
    return true;
  }

  /** A steer recorded on the turn that never reached the model: taken off the
   * turn and queued as a message for the next one, so transcript and model agree. */
  async requeueSteer(submission: LiveTurnSubmission): Promise<void> {
    const pending = this.session.pendingTurn;
    if (pending?.steers) pending.steers = pending.steers.filter((item) => item.id !== submission.id);
    await this.queue(submission);
  }

  /** Records the steer and drops any queued copy of it in one write, so disk
   * never holds both. Rejects when the turn is already over (nothing to
   * record it on): the broker then queues the message instead. */
  async steer(submission: LiveTurnSubmission): Promise<void> {
    const recorded = recordPendingSteer(
      this.session, submission.text, submission.submittedAt,
      this.session.pendingTurn?.response?.length ?? 0, new Date().toISOString(), submission.id, this.sequencer.take(),
    );
    if (!recorded) throw new Error('turn is finishing');
    consumeSessionTurn(this.session, submission.id, 'recorded');
    await this.persistNow();
  }

  /** The turn was ended from outside it (a hard Stop): what settles it reads
   * and writes the conversation itself, so nothing this turn still does may
   * write it after. Every later write is a no-op, a message queued into it is
   * refused (it goes back to the composer); resolves once a write already
   * under way has landed. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.dirty = false;
    await this.writes;
  }

  /** The turn failed: settled in this journal's own copy of the conversation, written in full, and the journal closed.
   * Settled through another copy (a fresh read, as markFailedTurn does), this journal still held the turn as running,
   * and its next write -- the error's own notice, moments later -- put it back: the chat read as working for good and
   * a Stop found nothing to stop. False, having changed nothing, when this journal is not that turn's any more. */
  async fail(prompt: string): Promise<boolean> {
    if (this.closed || !failPendingTurn(this.session, prompt, new Date().toISOString())) return false;
    try {
      await this.persistNow();
    } finally {
      await this.close();
    }
    return true;
  }

  /** What this journal still holds is written, then it is closed: what settles the turn from here reads and writes
   * the conversation itself, and nothing of this turn may write it after. */
  async settle(): Promise<void> {
    if (this.closed) return;
    try {
      await this.flush();
    } finally {
      await this.close();
    }
  }

  async persistNow(): Promise<void> {
    if (this.closed) throw new Error('turn is over');
    this.dirty = true;
    await this.flush();
  }

  /** Resolves once steers still in flight have landed or failed (bound by startTurnCheckpoint). */
  settleInput: (() => Promise<void>) | undefined;

  async complete(response: string): Promise<void> {
    if (this.closed) return;
    // A steer still in flight lands before the final record, or finds the
    // turn over and falls back to the queue; never after, silently.
    if (this.settleInput) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.settleInput(), new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); })]);
      if (timer) clearTimeout(timer);
    }
    finishPendingTurn(this.session, response, new Date().toISOString());
    this.dirty = true;
    // The vendor's answer exists and is shown whether or not ClikCode could
    // save it: a failed save is logged and retried by the next write, never
    // allowed to end the turn or hide the reply.
    await this.flush().catch((error: unknown) => this.persistFailed('complete', error));
  }

  /** Where a save that failed is said to the person (the turn's own notes); set by startTurnCheckpoint. */
  notify: ((message: string) => void) | undefined;
  /** One notice per failing stretch: saying it at every retry would bury the turn. */
  private saveFailureSaid = false;

  /** The turn's state could not be written. Kept dirty so the next write
   *  carries everything, recorded where a person can find it, and SAID: the
   *  errno text (a full disk is the realistic cause) in the turn itself, since
   *  a conversation that is not being saved is not something to learn later. */
  private persistFailed(stage: string, error: unknown): void {
    this.dirty = true;
    const reason = error instanceof Error ? error.message : String(error);
    lifecycle('turn.persist-failed', { stage, session: this.session.id, error: reason });
    if (this.saveFailureSaid) return;
    this.saveFailureSaid = true;
    this.notify?.(`This conversation could not be saved: ${reason}. It is kept in memory and saved again at the next write; free up the space or fix the permission and it goes through.`);
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.dirty) {
      this.dirty = false;
      await this.enqueue();
    } else await this.writes;
  }

  /** Mark the session dirty so the next flush writes it, without awaiting.
   *
   * For callers inside a SYNCHRONOUS callback, which cannot await and have
   * nowhere to report to. They used to write
   * `void checkpoint.persistNow().catch(() => undefined)`, which discarded
   * the failure outright; the debounced write here goes through the same
   * path as every other write, and its failure is remembered rather than
   * dropped (see persistFailed). */
  record(recorder: { add(event: HarnessActivityEvent): void }): void {
    this.recorder = recorder;
  }

  /** The session's record (not just its answer) changed: a native identity
   *  confirmed, a self-reported model. Written in full, debounced. */
  touch(): void {
    this.schedule(true);
  }

  /** The running turn's own record (pendingTurn) changed and nothing on the
   *  session's row did: the transcript alone, debounced, as for a delta. */
  pendingChanged(): void {
    this.schedule();
  }

  private schedule(row = false): void {
    this.dirty = true;
    if (row) this.rowDirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.dirty) return;
      this.dirty = false;
      // A debounced write has no caller to reject to: its failure is said
      // from here (persistFailed), not left for the end of the turn.
      void this.enqueue(!this.rowDirty).catch((error: unknown) => this.persistFailed('write', error));
    }, 250);
  }

  /** `transcriptOnly`: a streamed delta, stored without touching the index
   *  (falls back to a full write when that cannot be done). */
  private enqueue(transcriptOnly = false): Promise<void> {
    // `this.writes.then(...)` off a REJECTED promise never runs its callback,
    // so chaining the next write onto a failed one permanently stopped
    // writeState from ever being called again -- the turn kept streaming and
    // nothing was saved for the rest of the checkpoint's life, with no error
    // anywhere. Proven with a four-write reproduction: two landed.
    //
    // So the chain the NEXT write builds on is always settled, while the
    // promise handed back to THIS caller still carries its own real failure.
    if (!transcriptOnly) this.rowDirty = false;
    const write = this.writes.catch(quiet('turn/turn-journal')).then(async () => {
      if (this.closed) return;
      if (transcriptOnly && await writeTranscriptCheckpoint(this.state, this.session.id)) return;
      await writeState(this.state);
      this.saveFailureSaid = false;
    });
    this.writes = write.catch(quiet('turn/turn-journal'));
    return write;
  }
}

/** Open the turn journal and connect live input before any provider work. */
export async function startTurnCheckpoint(
  state: HarnessState, session: HarnessSession, prompt: string, run: TurnRunOptions,
): Promise<DurableTurnCheckpoint> {
  const checkpoint = await DurableTurnCheckpoint.start(state, session, prompt, run.queuedTurnId, run.automatic, run.foldedQueuedTurnIds);
  run.onCheckpoint?.(checkpoint);
  // What the observer sees that no driver reports to the journal (a plan, a
  // notice, a thought, an approval's outcome) is kept with the turn.
  run.prompter?.bindJournal?.(checkpoint);
  if (run.recorder) {
    run.recorder.start();
    checkpoint.record(run.recorder);
  }
  checkpoint.notify = (message) => run.prompter?.activity?.(chalk.yellow(message));
  if (run.liveInput) { const live = run.liveInput; checkpoint.settleInput = () => live.settled(); }
  run.liveInput?.bindLedger({
    queue: (submission, steer) => checkpoint.queue(submission, steer),
    nextSteer: () => checkpoint.nextSteer(),
    oldestMessage: () => checkpoint.oldestMessage(),
    delivered: (submission) => checkpoint.steer(submission),
    mark: (id) => checkpoint.mark(id),
    remove: (id) => checkpoint.remove(id),
    unmark: (id) => checkpoint.unmark(id),
  });
  return checkpoint;
}

/** Apply the successful turn's common state changes before the durable write. */
export async function completeTurnCheckpoint(
  session: HarnessSession, checkpoint: DurableTurnCheckpoint, response: string,
  sources: { vendor?: () => Promise<string | undefined> } = {},
): Promise<string> {
  // A turn ClikCode sent itself (a compaction) did not carry what waits for the next request.
  if (!session.pendingTurn?.automatic) {
    session.attachments = [];
    session.shellNotes = [];
    // The note a moved chat's first turn carried (session/move.ts) was said; a command prompt
    // (`/compact`) went without it (turn/resource-notes.ts).
    delete session.moveNote;
  }
  await nameSession(session, sources);
  await checkpoint.complete(response);
  return response;
}

/** The end every turn shares, once it has answered: the account's outcome, the invocation
 * record, the stop reason, and the checkpoint completed with the final text. Each route still
 * decides what it records (its model, its context tally); this holds the order and the steps
 * they were each repeating. Returns the completed text the route shows.
 *
 * `outcome` is recorded before the checkpoint completes, and the checkpoint's write carries
 * that account change with the session, so a turn that changes nothing spends one write, not two.
 */
export async function finishTurnCheckpoint(input: {
  state: HarnessState; session: HarnessSession; checkpoint: DurableTurnCheckpoint;
  invocation: Parameters<typeof recordInvocation>[1];
  account?: AiHarnessAccount; model?: string | null; prompter?: TurnRunOptions['prompter'];
  response: string; sources?: { vendor?: () => Promise<string | undefined> };
}): Promise<string> {
  recordInvocation(input.state, input.invocation);
  if (input.account) recordSuccessfulAccountTurn(input.account, input.model ?? undefined);
  showStopReason(input.prompter, input.invocation.usage?.stopReason);
  return completeTurnCheckpoint(input.session, input.checkpoint, input.response, input.sources ?? {});
}
