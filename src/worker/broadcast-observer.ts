/** The worker's own TurnObserver: satisfies exactly what the turn code and
 * gateway/harness.ts need from "whoever is watching this turn", by
 * broadcasting to every currently-attached client socket instead of
 * painting a terminal directly. This is the one place a worker and a real
 * TerminalHarnessPrompter genuinely differ in behaviour -- everywhere else,
 * the turn cannot tell the difference, by construction (see turn/observer.ts).
 *
 * Also the one in-memory copy of "what has streamed so far" a late-attaching
 * client's snapshot is built from -- there is no second copy anywhere to
 * drift from it, which is the entire point of this architecture (see
 * clikcode-worker-client-split project memory for why that matters).
 */
import { recordedActivityEvent } from '../harness/protocol/activity-normalize.js';
import { mergeBackgroundWork, type BackgroundWork } from '../harness/protocol/background-agents.js';
import type { HarnessQuestionRequest, HarnessQuestionResult } from '../harness/events/question.js';
import { setUserWaiting } from '../turn/user-wait.js';
import { lifecycle, quiet } from '../runtime/lifecycle-log.js';
import { ToolCalls } from './computer-tool-calls.js';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';
import type { HarnessSession, OpenThought, TurnMark } from '../session/model.js';
import { remapOffset } from '../turn/checkpoint.js';
import { transcriptPrefix } from '../session/store/transcripts.js';
import { MarkSequencer, stepThought, settledThought, upsertMark, type TurnMarkJournal } from '../turn/turn-marks.js';
import type { PlanEntry } from '../tui/render/plan-block.js';
import type { ApprovalPreview } from '../tui/render/approval-block.js';
import type { LiveTurnInputResult } from '../turn/live-input.js';
import { SignInEnded, type SignInOutcome, type SignInRequest, type TurnObserver } from '../turn/observer.js';
import { ownedSignIn, ownedSignInKey, signInStateEvent } from './owned-sign-in.js';
import { loginEnding, type LoginEnding, type ServiceLogin } from '../service/logins.js';
import { SubagentFeed } from './subagent-feed.js';
import type { SubAgentRow } from '../harness/subagent-read.js';
import { encodeFrame, isTranscriptActivity, type LiveActivity, type LiveThought, type LiveTurn, type TurnSender, type WorkerEvent } from './protocol.js';
import { routeReturnedDrafts, type ReturnedDraft } from './returned-drafts.js';

/** Characters of the thought a joining window is sent: its newest words. */
const LIVE_THOUGHT_CHARS = 1000;

/** How far a window may fall behind before it is let go. A window that stops
 * reading -- a suspended terminal, a hung process -- would otherwise have
 * every event of every turn held for it in this worker's memory, without
 * bound. Closed, it attaches again when it next reads, and the snapshot it
 * gets then is whole: nothing is lost by dropping what it did not read. */
const MAX_UNREAD_BYTES = 16 * 1024 * 1024;

/** Windows that read the saved conversation from disk themselves (attach's
 * `readsSaved`). The worker has just read the same file, so a snapshot sent
 * them the whole conversation a second time -- the size of the conversation,
 * on every attach, submit, refresh and turn end, and past MAX_UNREAD_BYTES it
 * was itself what got a healthy window dropped. */
const readsSaved = new WeakSet<Socket>();

export function windowReadsSaved(socket: Socket): void {
  readsSaved.add(socket);
}

/** The event as this window is sent it: a snapshot for a window that reads the
 * saved conversation leaves the messages out, saying where they stand in the
 * log (its generation and how many), so the window reads exactly those. A
 * history the log holds only the start of -- a turn's answer folded in memory
 * before its write landed -- is sent as that start plus the messages after it
 * (`saved.end` below `count`): not the conversation again. Only a history none
 * of which this process can place in the log is sent whole. */
function forWindow(socket: Socket, event: WorkerEvent): WorkerEvent {
  if (event.type !== 'snapshot' || !event.session.messages || !readsSaved.has(socket)) return event;
  const { messages, ...rest } = event.session;
  const at = transcriptPrefix(messages, event.session.id);
  if (!at) return event;
  if (at.end >= messages.length) return { ...event, session: rest as HarnessSession, saved: { count: messages.length, ...at } };
  return { ...event, session: { ...rest, messages: messages.slice(at.end) } as HarnessSession, saved: { count: messages.length, ...at } };
}

/** What a window has been sent and not yet read, by snapshot. A snapshot that
 * carries a whole conversation (one this worker cannot place in the log) is
 * queued in one write, and on a long conversation it alone is past
 * MAX_UNREAD_BYTES; the events after it must not drop a window that has not
 * fallen behind at all. So the allowance is every snapshot still unread, each
 * counted for the part of it the window has not yet taken: a later, smaller
 * snapshot does not replace the allowance of an earlier large one still queued
 * (the three 81 MB snapshots of one attach, then a 17 KB one, 2026-12-11).
 * Behind is what it has not read beyond those. `written` is the bytes this
 * module has queued for the socket (it is the only writer of events); the
 * unread ones are the last `writableLength` of them. */
const written = new WeakMap<Socket, number>();
const queuedSnapshots = new WeakMap<Socket, Array<{ end: number; bytes: number }>>();

/** Bytes of snapshots this window has been sent and has not read. */
function unreadSnapshotBytes(socket: Socket): number {
  const list = queuedSnapshots.get(socket);
  if (!list?.length) return 0;
  const taken = (written.get(socket) ?? 0) - socket.writableLength;
  while (list.length && list[0]!.end <= taken) list.shift();
  let unread = 0;
  for (const snapshot of list) unread += snapshot.end - Math.max(snapshot.end - snapshot.bytes, taken);
  return unread;
}

/** A snapshot this large sent whole is said, with whether the window reads the saved conversation. */
const LARGE_SNAPSHOT_BYTES = 4 * 1024 * 1024;

/** Writes one event to one window, unless that window is too far behind. */
export function sendEvent(socket: Socket, event: WorkerEvent): void {
  if (socket.destroyed) return;
  const unread = socket.writableLength;
  const snapshots = unreadSnapshotBytes(socket);
  if (unread > MAX_UNREAD_BYTES + snapshots) {
    lifecycle('worker.client.dropped', { unreadBytes: unread, snapshotBytes: snapshots });
    socket.destroy();
    return;
  }
  const sent = forWindow(socket, event);
  const frame = encodeFrame(sent);
  const bytes = Buffer.byteLength(frame);
  const end = (written.get(socket) ?? 0) + bytes;
  written.set(socket, end);
  if (sent.type === 'snapshot') {
    const list = queuedSnapshots.get(socket) ?? [];
    list.push({ end, bytes });
    queuedSnapshots.set(socket, list);
    if (bytes >= LARGE_SNAPSHOT_BYTES) lifecycle('worker.snapshot.whole', { bytes, messages: sent.session.messages?.length ?? 0, readsSaved: readsSaved.has(socket), saved: sent.saved !== undefined });
  }
  socket.write(frame);
}

/** Where a request was asked, and what it was about: its settled row goes
 * there when the user decides. */
type Place = { seq: number; responseOffset: number; label: string };

export class BroadcastObserver implements TurnObserver {
  readonly computerTools = new ToolCalls(sendEvent);

  waitForComputerTools(signal?: AbortSignal): Promise<void> {
    return this.computerTools.settled(signal);
  }

  private readonly clients = new Set<Socket>();
  /** Windows that asked to be told what each running sub-agent says and does as it grows (`watch-subagents`). */
  private readonly subagentWatchers = new Set<Socket>();
  /** Reads one sub-agent of the conversation (set by the worker: it holds the session). */
  readSubagent: ((parentId: string) => Promise<SubAgentRow[]>) | undefined;
  private readonly subagents = new SubagentFeed({
    read: (parentId) => this.readSubagent?.(parentId) ?? Promise.resolve([]),
    send: (event) => { for (const client of this.subagentWatchers) sendEvent(client, event); },
    watching: () => this.subagentWatchers.size > 0,
  });
  /** Mirrors exactly what a client would have painted, so `snapshot()` can
   * hand a late attacher the same thing an already-attached client already
   * sees -- not a re-derivation, a read of the one copy this class owns. */
  private liveText = '';
  private waitingLabel = '';
  /** True once ANY
   * visible content -- an answer token or a tool activity line -- has
   * streamed for the turn currently in flight. What a cancel handler needs
   * to decide between preserveInterruptedTurn (something real to keep) and
   * discardInterruptedTurn (nothing happened yet, safe to drop entirely). */
  private outputStarted = false;
  /** What the running turn was started with (see WorkerEvent's waiting-start). */
  private livePrompt: string | undefined;
  private liveTurn: TurnSender | undefined;
  /** The running turn is the vendor's own background work (waiting-start `vendorWork`). */
  private liveVendorWork = false;
  private liveSteerable = false;
  /** Vendor background tasks continue after the parent turn ends. */
  private backgroundLevel?: BackgroundWork;
  /** The running turn's tool rows and plan, so a window joining it mid-way
   * draws those too, not only its text. */
  private liveActivities: LiveActivity[] = [];
  /** Top-level calls started and not yet finished, by call id: what a held steer is waiting behind. */
  private readonly openCalls = new Map<string, { label: string; since: number; agent: boolean }>();
  private livePlan: readonly PlanEntry[] = [];
  /** The rest of what an attached window has drawn, so a joining one draws it
   * too: the turn's settled thoughts, plan, notices and approval outcomes
   * (the same marks the journal keeps), the thought being had, the turn's
   * phase and usage so far. */
  private liveMarks: TurnMark[] = [];
  private liveThought: OpenThought | undefined;
  private livePhase: string | undefined;
  private liveUsage: TurnUsage | undefined;
  private liveBackground: BackgroundWork | undefined;
  /** The turn's one counter: rows are numbered once, when first seen
   * (turn/turn-marks.ts). The journal's own once it is bound, so a row has
   * the same number on the screen and in the saved turn. */
  private sequencer = new MarkSequencer();
  private journal: TurnMarkJournal | undefined;
  /** The turn and the session spool can both report one clerk event. */
  private readonly seenActivity = new Map<string, string>();
  /** Each open request is kept WITH the event that asked it, so a client
   * attaching later is asked too (reofferPending). They used to go only to
   * whoever was attached at that moment: a turn waiting on an approval with
   * nobody watching waited forever, and reattaching showed nothing to answer. */
  private readonly pendingApprovals = new Map<string, { resolve: (approved: boolean | 'always') => void; event: WorkerEvent; place?: Place }>();
  private readonly pendingQuestions = new Map<string, { resolve: (result: HarnessQuestionResult) => void; event: WorkerEvent; place?: Place }>();
  /** A sign-in belongs to the conversation, and runs in ONE window showing
   * it: its `runner`. Every window it reached used to start its own vendor
   * login (two links, two codes, of which only one could work), and a window
   * that had moved to another conversation kept it where no one showing this
   * one could answer it. The turn's sender runs it first; a runner that stops
   * showing the conversation releases it, and the first window showing it to
   * claim it runs it next (`sign-in-pending`, `sign-in-claim`). */
  private readonly pendingSignIns = new Map<string, { resolve: () => void; reject: (error: Error) => void; event: WorkerEvent & { type: 'sign-in-request' }; runner?: Socket; unwatch: () => void;
    /** Run by this worker (owned-sign-in.ts), not by a window: `promise` is what a second ask for the same account waits on. */
    owned?: { login: ServiceLogin; key: string; promise: Promise<void> } }>();
  /** Windows that draw worker-run sign-ins (they attached with `signInStates`). */
  private readonly signInStateWindows = new Set<Socket>();
  /** The window that sent the running turn: a sign-in it needs is offered to
   * it first. Undefined for a turn the worker started itself (a queued
   * message drained after its window closed). */
  private turnSender?: Socket;

  noteTurnSender(socket: Socket | undefined): void {
    this.turnSender = socket;
  }

  /** Who sent each message typed into the running turn (by its id): words handed back when the turn stops go to them (returned-drafts.ts). */
  private readonly steerSenders = new Map<string, { socket: Socket; bridge: boolean }>();

  noteSteerSender(id: string, socket: Socket): void {
    this.steerSenders.set(id, { socket, bridge: this.signInStateWindows.has(socket) });
  }

  /** Words a stopped turn hands back (its prompt to `own.to`, the messages held for it that never went in), each to the window that sent it. */
  returnDrafts(held: readonly ReturnedDraft[], own?: { to: Socket; draft: ReturnedDraft }): void {
    const attached = [...this.clients].filter((socket) => !socket.destroyed);
    const routes = routeReturnedDrafts({
      ...(own && !own.to.destroyed ? { own } : {}), held, attached,
      senderOf: (id) => this.steerSenders.get(id),
      isBridge: (socket) => this.signInStateWindows.has(socket),
    });
    for (const id of held.map((draft) => draft.id)) if (id) this.steerSenders.delete(id);
    if (routes.length) this.lastActivityAt = Date.now();
    for (const route of routes) for (const socket of route.to) sendEvent(socket, { type: 'restore-draft', text: route.text, ...(route.ids.length ? { ids: route.ids } : {}) });
  }

  /** Told when the oldest approval still waiting changes (undefined: none
   * waits). The worker records it beside its runtime record, so another
   * process can say a conversation is waiting on the user without
   * attaching to it. */
  onAwaitingApproval?: (approval: { title: string; since: string } | undefined) => Promise<void> | void;
  /** Told when the background work the vendor reports changes (undefined: none). Recorded beside the runtime record like an approval. */
  onBackgroundWork?: (work: BackgroundWork | undefined) => Promise<void> | void;
  /** The conversation this worker runs: its turn's time waiting on the
   * user is kept under it (turn/user-wait.ts). */
  sessionId?: string;

  /** Approvals and sign-ins open: the turn waits on the user while any is. */
  private userWaitChanged(): void {
    if (this.sessionId) setUserWaiting(this.sessionId, this.pendingApprovals.size + this.pendingQuestions.size + this.pendingSignIns.size > 0);
  }
  private awaitingSince = new Map<string, string>();

  private announceAwaiting(): Promise<void> | void {
    const first = this.pendingApprovals.entries().next().done ? this.pendingQuestions.entries().next() : this.pendingApprovals.entries().next();
    if (first.done) return this.onAwaitingApproval?.(undefined);
    const [id, pending] = first.value;
    const title = pending.event.type === 'approval-request' ? pending.event.title : pending.event.type === 'question-request' ? pending.event.request.title : 'approval';
    return this.onAwaitingApproval?.({ title, since: this.awaitingSince.get(id) ?? new Date().toISOString() });
  }

  /** When anything last happened here: an event for the windows (sent or not -- the vendor
   * working with no window open still counts), or a window coming or going. A newer build
   * replaces this worker only once this is old enough (worker-idle.ts RETIRE_QUIET_MS). */
  lastActivityAt = Date.now();

  attach(socket: Socket): void {
    this.lastActivityAt = Date.now();
    this.clients.add(socket);
  }

  /** Sent to a client that just attached, after its snapshot. */
  reofferPending(socket: Socket): void {
    for (const pending of [...this.pendingApprovals.values(), ...this.pendingQuestions.values()]) sendEvent(socket, pending.event);
    // A sign-in is only named: the window claims it if it shows this conversation.
    for (const [id, pending] of this.pendingSignIns) {
      sendEvent(socket, needsSignIn(pending.event, true));
      if (pending.owned) { if (this.signInStateWindows.has(socket)) sendEvent(socket, signInStateEvent(id, pending.event.name, pending.owned.login.view())); }
      else sendEvent(socket, signInPending(pending.event));
    }
  }

  /** This window draws the sign-ins the worker runs. Told before it is sent what is pending. */
  windowDrawsSignIns(socket: Socket): void { this.signInStateWindows.add(socket); }

  get pendingRequestCount(): number {
    return this.pendingApprovals.size + this.pendingQuestions.size + this.pendingSignIns.size;
  }

  detach(socket: Socket): void {
    // Only a window going counts: a connection that never attached (a liveness probe, the retire question, a warm) is not
    // activity, and counted it kept a worker that was being replaced from ever being quiet while anything looked at it.
    this.subagentWatchers.delete(socket);
    if (this.clients.delete(socket)) this.lastActivityAt = Date.now();
    if (this.turnSender === socket) this.turnSender = undefined;
    this.signInStateWindows.delete(socket);
    // Its window closed mid sign-in: a window still showing the conversation runs it.
    for (const [id] of this.pendingSignIns) this.releaseSignIn(id, socket);
  }

  get attachedCount(): number {
    return this.clients.size;
  }

  /** What a freshly-attached client needs painted immediately: the turn in
   * flight, if any, exactly as far along as it has actually gotten. */
  liveSnapshot(session?: HarnessSession): LiveTurn | undefined {
    return this.turnView(session ?? ({} as HarnessSession)).live;
  }

  /** The conversation and the turn in flight, as one consistent picture.
   *
   * While a user turn runs with its journal bound, the conversation's history
   * and journal are the journal's own, in memory: the live view is sent with
   * exactly the record it continues, and only while that record still has the
   * turn in it -- once folded (or with no turn) the turn is in the history and
   * is not also sent live. A disk read could be from either side of a write
   * (the start's, not awaited; the fold's), and a window drew a turn twice, or
   * not at all, into scrollback that cannot be taken back. Before the journal
   * exists, and for the vendor's own work, nothing is saved yet to disagree with. */
  private turnView(session: HarnessSession): { session: HarnessSession; live?: LiveTurn } {
    if (!this.waitingLabel) return { session };
    const record = this.liveVendorWork ? undefined : this.journal?.session;
    if (!record) return { session, live: this.liveView() };
    const { messages: _messages, pendingTurn: _pendingTurn, ...rest } = session;
    const own = {
      ...rest, ...(record.messages ? { messages: record.messages } : {}), ...(record.pendingTurn ? { pendingTurn: record.pendingTurn } : {}),
    } as HarnessSession;
    return { session: own, ...(record.pendingTurn ? { live: this.liveView() } : {}) };
  }

  private liveView(): LiveTurn {
    return {
      text: this.liveText, waitingLabel: this.waitingLabel, ...(this.livePrompt !== undefined ? { prompt: this.livePrompt } : {}),
      ...(this.liveTurn ? { turn: this.liveTurn } : {}),
      ...(this.liveVendorWork ? { vendorWork: true as const } : {}),
      ...(this.liveSteerable ? { steerable: true as const } : {}),
      activities: [...this.liveActivities], plan: [...this.livePlan],
      ...(this.livePlan.length ? this.planOffset() : {}),
      ...(this.liveMarks.length ? { marks: [...this.liveMarks] } : {}),
      ...(this.liveThought ? { thought: liveThought(this.liveThought) } : {}),
      ...(this.livePhase ? { phase: this.livePhase } : {}),
      ...(this.liveUsage ? { usage: this.liveUsage } : {}),
      ...(this.liveBackground ? { background: { ...this.liveBackground }, ...(this.liveBackground.agents ? { pendingBackground: this.liveBackground.agents } : {}) } : {}),
    };
  }

  private planOffset(): { planOffset: number } | {} {
    const plan = this.liveMarks.find((mark) => mark.kind === 'plan');
    return plan ? { planOffset: plan.responseOffset } : {};
  }

  /** The whole conversation, and the turn in flight if there is one, for one
   * window -- read synchronously, so no event can fall between what the
   * snapshot holds and what the window is sent after it. */
  snapshotFor(socket: Socket, read: HarnessSession, account?: string): void {
    const { session, live } = this.turnView(read);
    const pending = [...this.pendingApprovals.values(), ...this.pendingQuestions.values()].map((request) => request.event)
      .filter((event): event is Extract<WorkerEvent, { type: 'approval-request' | 'question-request' }> => event.type === 'approval-request' || event.type === 'question-request');
    sendEvent(socket, { type: 'snapshot', session, ...(account ? { account } : {}), ...(live ? { live } : {}),
      ...(this.backgroundLevel ? { background: this.backgroundLevel } : {}), ...(pending.length ? { pending } : {}) });
  }

  /** `decided`: the user chose (a window's answer), as against the vendor
   * withdrawing it. Only a decision leaves a settled row behind. */
  resolveApproval(id: string, approved: boolean | 'always', decided = true): void {
    const pending = this.pendingApprovals.get(id);
    if (!pending) return;
    this.pendingApprovals.delete(id);
    this.awaitingSince.delete(id);
    this.userWaitChanged();
    pending.resolve(approved);
    this.announceAwaiting();
    const callId = pending.event.type === 'approval-request' ? pending.event.callId : undefined;
    const outcome = decided && pending.place ? this.recordOutcome(pending.place, approved === false ? 'denied' : 'approved', id, callId) : undefined;
    // Answered in one window: the others close their copy.
    this.broadcast({ type: 'request-closed', id, ...(outcome ?? {}) });
  }

  resolveQuestion(id: string, result: HarnessQuestionResult, decided = true): void {
    const pending = this.pendingQuestions.get(id);
    if (!pending) return;
    this.pendingQuestions.delete(id);
    this.awaitingSince.delete(id);
    this.userWaitChanged();
    pending.resolve(result);
    this.announceAwaiting();
    const outcome = decided && pending.place ? this.recordOutcome(pending.place, result.kind === 'answered' ? 'answered' : 'denied', id) : undefined;
    // The others see it answered: their prompt closes.
    this.broadcast({ type: 'request-closed', id, ...(outcome ?? {}) });
  }

  /** The settled row of a decided request, kept at the place it was asked. */
  private recordOutcome(place: Place, outcome: 'approved' | 'denied' | 'answered', id: string, callId?: string): { outcome: 'approved' | 'denied' | 'answered'; label: string; callId?: string } {
    const call = callId ? { callId } : {};
    this.putMark({ kind: 'outcome', id: `outcome:${id}`, seq: place.seq, responseOffset: place.responseOffset, outcome, label: place.label, ...call });
    return { outcome, label: place.label, ...call };
  }

  /** Where a request being asked now sits in the turn. */
  private placeOf(label: string): Place | undefined {
    return this.waitingLabel ? { seq: this.sequencer.take(), responseOffset: this.liveText.length, label } : undefined;
  }

  /** A mark of the turn: kept for a window joining, and handed to the
   * journal. The copy kept is the merged one (a plan updates in place). */
  private putMark(mark: TurnMark): void {
    if (!this.waitingLabel) return;
    this.liveMarks = upsertMark(this.liveMarks, mark);
    const kept = this.liveMarks.find((item) => item.id === mark.id);
    if (kept) this.journal?.recordMark(kept);
  }

  /** The turn's journal exists: from here its counter numbers rows and every
   * mark goes to it. What the observer made before that is handed over. */
  bindJournal(journal: TurnMarkJournal | undefined): void {
    this.journal = journal;
    if (!journal) return;
    journal.sequencer.raiseTo(this.sequencer.peek());
    this.sequencer = journal.sequencer;
    for (const mark of this.liveMarks) journal.recordMark(mark);
    if (this.liveThought) journal.setThought(this.liveThought);
  }

  /** Where the steer `id` was placed, when the turn has taken it. */
  steerOrder(id: string): { seq: number; responseOffset: number } | undefined {
    return this.journal?.steerOrder(id);
  }

  /** The thought being had settles where it began (`Thought for Ns`). */
  private settleLiveThought(): void {
    const open = this.liveThought;
    if (!open) return;
    this.liveThought = undefined;
    this.journal?.setThought(undefined);
    this.putMark(settledThought(open, Date.now()));
  }

  /** A hard Stop: nothing the turn asked is answered any more. */
  /** `reason`: a typed reason the sign-ins it ends carry on their `needs-sign-in` (`worker-exit`); none for a turn's end. */
  rejectPendingRequests(reason?: string): void { this.dropPending(reason); }

  /** The worker is going: everything pending ends (rejectPendingRequests, `reason` on each sign-in), and this resolves once
   * every login it ran has wound down -- its vendor process gone -- so none outlives the worker. */
  async endPendingRequests(reason: string): Promise<void> {
    const logins = [...this.pendingSignIns.values()].flatMap((pending) => (pending.owned ? [pending.owned.login] : []));
    this.dropPending(reason);
    await Promise.all(logins.map((login) => login.settled().catch(quiet('worker/broadcast-observer'))));
  }

  /** A turn's end, whatever it was: nobody is left to answer what it asked. */
  private dropPending(reason?: string): void {
    const hadApprovals = this.pendingApprovals.size > 0 || this.pendingQuestions.size > 0;
    // A sign-in this worker runs ends as cancelled, its own final state saying so (settleSignIn, from its onChange).
    for (const pending of [...this.pendingSignIns.values()]) pending.owned?.login.cancel(reason);
    // A sign-in too: the window running it takes it down, and none still holds it.
    for (const id of [...this.pendingApprovals.keys(), ...this.pendingQuestions.keys(), ...this.pendingSignIns.keys()]) this.broadcast({ type: 'request-closed', id });
    for (const pending of this.pendingSignIns.values()) this.broadcast(needsSignIn(pending.event, false, loginEnding({ state: 'failed', cancelled: true, ...(reason ? { reason } : {}) })));
    for (const pending of this.pendingApprovals.values()) pending.resolve(false);
    this.pendingApprovals.clear();
    for (const pending of this.pendingQuestions.values()) pending.resolve({ kind: 'cancelled' });
    this.pendingQuestions.clear();
    this.awaitingSince.clear();
    if (hadApprovals) this.announceAwaiting();
    for (const pending of this.pendingSignIns.values()) { pending.unwatch(); pending.reject(new SignInEnded(reason === 'worker-exit' ? 'the worker stopped' : 'the turn ended', 'cancelled')); }
    this.pendingSignIns.clear();
    this.turnSender = undefined;
    this.userWaitChanged();
  }

  /** A window asks to be told (or not) what each running sub-agent says and does, as it grows. */
  watchSubagents(socket: Socket, on: boolean): void {
    if (!on) { this.subagentWatchers.delete(socket); return; }
    this.subagentWatchers.add(socket);
    this.subagents.catchUp();
  }

  /** To every attached window, or every one but `except` (sent its own). */
  broadcast(event: WorkerEvent, except?: Socket): void {
    this.lastActivityAt = Date.now();
    for (const client of this.clients) if (client !== except) sendEvent(client, event);
  }

  render(read: HarnessSession, account?: string): void {
    const { session, live } = this.turnView(read);
    this.broadcast({ type: 'snapshot', session, ...(account ? { account } : {}), ...(live ? { live } : {}) });
  }

  response(text: string, mode: 'append' | 'replace' = 'append'): void {
    if (text) this.outputStarted = true;
    if (mode === 'replace') {
      // Every row that began in the replaced text moves with it, by the rule
      // the journal uses (checkpoint.ts remapOffset): a window joining now
      // must place them where a reopened chat will (standard 1.6).
      const before = this.liveText;
      if (before !== text) {
        const at = (offset: number): number => remapOffset(before, text, offset);
        this.liveActivities = this.liveActivities.map((row) => ({ ...row, responseOffset: at(row.responseOffset) }));
        this.liveMarks = this.liveMarks.map((mark) => ({ ...mark, responseOffset: at(mark.responseOffset) }));
        if (this.liveThought) this.liveThought = { ...this.liveThought, responseOffset: at(this.liveThought.responseOffset) };
      }
    } else if (text.trim()) {
      // The answer began (or went on): the thought before it is over.
      this.settleLiveThought();
    }
    this.liveText = mode === 'replace' ? text : this.liveText + text;
    this.broadcast({ type: 'delta', text, mode });
  }

  /** Sub-agent calls still open: stopping the turn would end them (a vendor harness cancels them with the turn). */
  openAgentCalls(): Array<{ id: string; label: string }> {
    return [...this.openCalls.entries()].filter(([, call]) => call.agent).map(([id, call]) => ({ id, label: call.label }));
  }

  /** The oldest call still running, and for how long: what a typed message waits behind. */
  openCall(): { label: string; seconds: number; count: number } | undefined {
    let oldest: { label: string; since: number } | undefined;
    for (const call of this.openCalls.values()) if (!oldest || call.since < oldest.since) oldest = call;
    return oldest ? { label: oldest.label, seconds: Math.round((Date.now() - oldest.since) / 1000), count: this.openCalls.size } : undefined;
  }

  activity(message: string): void {
    this.outputStarted = true;
    const place = this.waitingLabel ? { seq: this.sequencer.take(), responseOffset: this.liveText.length } : undefined;
    if (place) this.putMark({ kind: 'notice', id: `notice:${place.seq}`, ...place, message });
    this.broadcast({ type: 'note', message, ...(place ?? {}) });
  }

  activityEvent(raw: HarnessActivityEvent): void {
    // Numbered once, here or already in the journal: the same object, so
    // whichever saw it first gave the number.
    const event = this.sequencer.stamp(recordedActivityEvent(raw));
    if (event.id) {
      const key = `${event.id}\0${event.kind}\0${event.parentId ?? ''}\0${event.label}`;
      const value = JSON.stringify(event);
      if (this.seenActivity.get(key) === value) return;
      this.seenActivity.set(key, value);
    }
    this.outputStarted = true;
    if (event.id && !event.parentId) {
      if (event.kind === 'tool-start') {
        this.openCalls.set(event.id, { label: event.label, since: Date.now(), agent: event.agent === true });
        if (event.agent === true) this.subagents.open(event.id);
      } else if (event.kind === 'tool-done' || event.kind === 'tool-error') {
        this.openCalls.delete(event.id);
        void this.subagents.close(event.id);
      }
    }
    if (this.waitingLabel && !event.parentId) this.foldThought(event);
    if (this.waitingLabel && isTranscriptActivity(event)) this.liveActivities.push({ event, responseOffset: this.liveText.length });
    this.broadcast({ type: 'activity', event });
  }

  /** The turn's own thinking, as a row (standard 4): accumulates by the rule
   * every surface uses, settles when a call starts, the answer begins or a
   * new reasoning item takes over. A sub-agent's thinking is its own. */
  private foldThought(event: HarnessActivityEvent): void {
    if (event.kind === 'tool-start') { this.settleLiveThought(); return; }
    if (event.kind !== 'thinking') return;
    const step = stepThought(this.liveThought, this.liveMarks, { label: event.label, ...(event.id ? { id: event.id } : {}), seq: event.seq ?? this.sequencer.seqFor(event) },
      { offset: this.liveText.length, now: Date.now() });
    if (step.unchanged) return;
    if (step.mark) this.putMark(step.mark);
    if (step.thought !== this.liveThought) {
      this.liveThought = step.thought;
      this.journal?.setThought(step.thought);
    }
  }

  phase(message: string): void {
    if (this.waitingLabel) this.livePhase = message;
    this.broadcast({ type: 'phase', message });
  }

  /** The turn's plan: one row, drawn where it first appeared, updated in
   * place and kept after every step is done (standard 7). */
  setPlan(entries: readonly PlanEntry[]): void {
    let place: { seq: number; responseOffset: number } | undefined;
    if (this.waitingLabel) {
      this.livePlan = entries;
      const kept = this.liveMarks.find((mark) => mark.id === 'plan');
      if (entries.length || kept) {
        place = kept ?? { seq: this.sequencer.take(), responseOffset: this.liveText.length };
        this.putMark({ kind: 'plan', id: 'plan', seq: place.seq, responseOffset: place.responseOffset, entries: entries.map((entry) => ({ ...entry })) });
      }
    }
    this.broadcast({ type: 'plan', entries, ...(place ? { seq: place.seq, responseOffset: place.responseOffset } : {}) });
  }

  setBackgroundWork(work: BackgroundWork | undefined): void {
    const level = mergeBackgroundWork(undefined, work ?? {});
    this.backgroundLevel = level;
    if (this.waitingLabel) this.liveBackground = level;
    void this.onBackgroundWork?.(level);
    this.broadcast({ type: 'background', pending: level?.agents ?? 0, ...(level ? { work: level } : {}) });
  }

  setTurnUsage(usage: TurnUsage): void {
    if (this.waitingLabel) this.liveUsage = { ...this.liveUsage, ...usage };
    this.broadcast({ type: 'usage', usage });
  }

  approval(title: string, detail?: string, preview?: ApprovalPreview, rule?: string, signal?: AbortSignal, callId?: string): Promise<boolean | 'always'> {
    const id = randomUUID();
    if (signal?.aborted) return Promise.resolve(false);
    // Withdrawn by the vendor, not decided by the user: no outcome row.
    signal?.addEventListener('abort', () => { if (this.pendingApprovals.has(id)) { this.resolveApproval(id, false, false); } }, { once: true });
    const place = this.placeOf(title);
    const event: WorkerEvent = {
      type: 'approval-request', id, title, ...(detail ? { detail } : {}), ...(preview ? { preview } : {}), ...(rule ? { rule } : {}),
      ...(callId ? { callId } : {}),
      ...(place ? { seq: place.seq, responseOffset: place.responseOffset } : {}),
    };
    return new Promise((resolveApproval) => {
      this.pendingApprovals.set(id, { resolve: resolveApproval, event, ...(place ? { place } : {}) });
      this.awaitingSince.set(id, new Date().toISOString());
      this.userWaitChanged();
      // Recorded before anyone is asked: once a window sees the question,
      // the record already says the turn waits on it.
      const recorded = this.announceAwaiting();
      if (recorded instanceof Promise) void recorded.then(() => { if (this.pendingApprovals.has(id)) this.broadcast(event); });
      else this.broadcast(event);
    });
  }

  askQuestions(request: HarnessQuestionRequest, signal?: AbortSignal): Promise<HarnessQuestionResult> {
    const id = randomUUID();
    if (signal?.aborted) return Promise.resolve({ kind: 'cancelled' });
    const place = this.placeOf(request.title);
    const event: WorkerEvent = { type: 'question-request', id, request, ...(place ? { seq: place.seq, responseOffset: place.responseOffset } : {}) };
    signal?.addEventListener('abort', () => { if (this.pendingQuestions.has(id)) this.resolveQuestion(id, { kind: 'cancelled' }, false); }, { once: true });
    return new Promise((resolveQuestion) => {
      this.pendingQuestions.set(id, { resolve: resolveQuestion, event, ...(place ? { place } : {}) });
      this.awaitingSince.set(id, new Date().toISOString());
      this.userWaitChanged();
      const recorded = this.announceAwaiting();
      if (recorded instanceof Promise) void recorded.then(() => { if (this.pendingQuestions.has(id)) this.broadcast(event); });
      else this.broadcast(event);
    });
  }

  /** onCancel/onSubmit are part of TurnObserver's shape because a real
   * TerminalHarnessPrompter needs them for its own key handling, but the
   * worker never calls them: a client's `cancel`/`steer` commands are
   * handled directly by session-worker.ts against its own AbortController
   * and LiveTurnInputBroker for the turn currently running, not through the
   * observer at all. Accepted and ignored here rather than left off the
   * signature, so this still satisfies the one interface both a worker and
   * a real terminal are held to. */
  startWaiting(message: string, _onCancel?: (restoreDraft: boolean) => void, _onSubmit?: (text: string, id?: string) => Promise<LiveTurnInputResult>, _onCommand?: (text: string) => Promise<LiveTurnInputResult>): void {
    this.startTurn(message);
  }

  /** Counts turns started through this observer, user and background alike,
   * so a turn can tell whether the waiting line is still its own. */
  private generation = 0;

  get turnGeneration(): number {
    return this.generation;
  }

  /** The running turn gained or lost a way to take a message into itself. */
  setSteerable(value: boolean): void {
    if (this.liveSteerable === value) return;
    this.liveSteerable = value;
    this.broadcast({ type: 'steerable', value });
  }

  /** startWaiting, naming the prompt the turn runs, for clients following it. */
  startTurn(message: string, prompt?: string, vendorWork = false, sender?: TurnSender): void {
    this.generation++;
    this.liveVendorWork = vendorWork;
    this.liveSteerable = false;
    this.seenActivity.clear();
    this.liveText = '';
    this.waitingLabel = message;
    this.livePrompt = prompt;
    this.liveTurn = sender ?? (vendorWork ? undefined : {});
    this.liveActivities = [];
    this.livePlan = [];
    this.resetLiveMarks();
    this.outputStarted = false;
    this.broadcast({ type: 'waiting-start', message, ...(prompt !== undefined ? { prompt } : {}), ...(this.liveTurn ? { turn: this.liveTurn } : {}), ...(vendorWork ? { vendorWork: true as const } : {}) });
  }

  stopWaiting(): void {
    this.endWaiting(false);
  }

  /** A new turn's rows are numbered from its own counter; the last one's
   * journal is no longer this turn's. */
  private resetLiveMarks(): void {
    this.liveMarks = [];
    this.liveThought = undefined;
    this.livePhase = undefined;
    this.liveUsage = undefined;
    this.liveBackground = undefined;
    this.journal = undefined;
    this.sequencer = new MarkSequencer();
  }

  /** `stopped`: the turn was stopped, not finished -- whichever window
   * stopped it, every one ends it that way. */
  private endWaiting(stopped: boolean): void {
    this.openCalls.clear();
    void this.subagents.closeAll();
    this.waitingLabel = '';
    this.livePrompt = undefined;
    const turn = this.liveTurn;
    this.liveTurn = undefined;
    const vendorWork = this.liveVendorWork;
    this.liveVendorWork = false;
    this.liveSteerable = false;
    this.liveActivities = [];
    this.livePlan = [];
    this.resetLiveMarks();
    this.dropPending();
    // Settled by now (worker-turn.ts hands back what it holds before the turn's end is told).
    this.steerSenders.clear();
    this.broadcast({ type: 'waiting-stop', ...(turn && Object.keys(turn).length ? { turn } : {}), ...(stopped ? { stopped: true as const } : {}), ...(vendorWork ? { vendorWork: true as const } : {}) });
  }

  /** The turn is over: the conversation as it now stands, then waiting-stop.
   * The snapshot goes first because a window stops listening at waiting-stop;
   * it carries no `live`, because nothing is running any more -- a journal it
   * still holds is an interrupted turn, and a window draws it as one. */
  endTurn(session?: HarnessSession, account?: string, stopped = false): void {
    // The snapshot ends the turn on a window's screen when it holds the
    // turn's record, before waiting-stop arrives: both say it was stopped.
    if (session) this.broadcast({ type: 'snapshot', session, ...(account ? { account } : {}), ...(stopped ? { stopped: true as const } : {}) });
    this.endWaiting(stopped);
  }

  get turnOutputStarted(): boolean {
    return this.outputStarted;
  }

  /** The turn has an answer the user can see: assistant text, or a tool
   *  row. A thought, and a notice, are not an answer. Esc uses this to
   *  decide whether the prompt comes back or the turn stops. */
  get turnHasAnswer(): boolean {
    return Boolean(this.liveText.trim()) || this.liveActivities.length > 0;
  }

  get activeTurnIdentity(): TurnSender | undefined { return this.liveTurn; }

  get liveResponseText(): string {
    return this.liveText;
  }

  /** The sign-in runs on the client's terminal (see SignInRequest). With no
   * client attached there is nowhere to run it, so the turn fails with its
   * authentication error and the user signs in on reattaching. */
  signIn(request: SignInRequest, signal?: AbortSignal): Promise<void> {
    if (this.clients.size === 0) return Promise.reject(new SignInEnded(`sign in to ${request.name} needs an open ClikCode window`, 'unavailable'));
    if (signal?.aborted) return Promise.reject(new SignInEnded('stopped', 'cancelled'));
    // The window that sent the turn draws worker-run sign-ins (the canvas's one-call bridge): the worker runs the login itself, once.
    const drawsHere = this.turnSender && this.clients.has(this.turnSender) ? this.signInStateWindows.has(this.turnSender) : this.signInStateWindows.size > 0;
    if ((request.kind === undefined || request.kind === 'vendor') && drawsHere) return this.ownedSignIn(request, signal);
    const id = randomUUID();
    const event = { type: 'sign-in-request' as const, id, ...request };
    const runner = this.turnSender && this.clients.has(this.turnSender) ? this.turnSender : undefined;
    return new Promise((resolve, reject) => {
      // Stop ends a sign-in the user left waiting.
      const stop = (): void => this.settleSignIn(id, new SignInEnded('stopped', 'cancelled'));
      signal?.addEventListener('abort', stop, { once: true });
      this.pendingSignIns.set(id, { resolve, reject, event, runner, unwatch: () => signal?.removeEventListener('abort', stop) });
      this.userWaitChanged();
      this.broadcast(signInPending(event));
      this.broadcast(needsSignIn(event, true));
      if (runner) sendEvent(runner, event);
    });
  }

  /** The login runs here, in this worker; windows only watch and answer it. A second ask for the same account waits on the one pending. */
  private ownedSignIn(request: Extract<SignInRequest, { command: string }>, signal?: AbortSignal): Promise<void> {
    const key = ownedSignInKey(request);
    for (const pending of this.pendingSignIns.values()) if (pending.owned?.key === key) return pending.owned.promise;
    const id = randomUUID();
    const event = { type: 'sign-in-request' as const, id, ...request };
    const login = ownedSignIn(request);
    const promise = new Promise<void>((resolve, reject) => {
      const stop = (): void => this.settleSignIn(id, new SignInEnded('stopped', 'cancelled'));
      signal?.addEventListener('abort', stop, { once: true });
      this.pendingSignIns.set(id, { resolve, reject, event, unwatch: () => signal?.removeEventListener('abort', stop), owned: { login, key, promise: undefined as unknown as Promise<void> } });
      login.onChange = (view) => {
        for (const window of this.signInStateWindows) sendEvent(window, signInStateEvent(id, request.name, view));
        // Ended (its view says how): the request settles with that.
        if (view.outcome === 'signed-in') this.settleSignIn(id);
        else if (view.outcome) this.settleSignIn(id, new SignInEnded(view.error ?? 'the sign-in did not finish', view.outcome));
      };
    });
    this.pendingSignIns.get(id)!.owned!.promise = promise;
    this.userWaitChanged();
    this.broadcast(needsSignIn(event, true));
    for (const window of this.signInStateWindows) sendEvent(window, signInStateEvent(id, request.name, login.view()));
    return promise;
  }

  /** What a window typed into a worker-run sign-in. */
  inputSignIn(id: string, text: string, inputId?: string): boolean {
    const login = this.pendingSignIns.get(id)?.owned?.login;
    if (!login) return false;
    try { login.input(text, inputId); return true; }
    catch (error) { lifecycle('worker.sign-in.input-rejected', { id, inputId, reason: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'invalid-input' }); return false; }
  }

  /** The user cancelled a worker-run sign-in. */
  cancelOwnedSignIn(id: string): void { this.pendingSignIns.get(id)?.owned?.login.cancel(); }

  /** A window showing the conversation will run the sign-in: it does, unless one already is. */
  claimSignIn(id: string, socket: Socket): void {
    const pending = this.pendingSignIns.get(id);
    if (!pending || pending.owned || (pending.runner && this.clients.has(pending.runner)) || !this.clients.has(socket)) return;
    pending.runner = socket;
    sendEvent(socket, pending.event);
  }

  /** The window running the sign-in stopped showing the conversation (or
   * closed): every window is told it waits, and one showing it claims it. */
  releaseSignIn(id: string, socket: Socket): void {
    const pending = this.pendingSignIns.get(id);
    if (!pending || pending.runner !== socket) return;
    pending.runner = undefined;
    this.broadcast(signInPending(pending.event), socket);
  }

  /** The window running the sign-in says how it ended. Only that window's
   * word counts: another window, or one that has since released it, is
   * ignored. */
  answerSignIn(id: string, socket: Socket, answer: { error?: string; outcome?: SignInOutcome } = {}): void {
    if (this.pendingSignIns.get(id)?.runner !== socket) return;
    this.settleSignIn(id, answer.error === undefined ? undefined : new SignInEnded(answer.error, answer.outcome ?? 'failed'));
  }

  private settleSignIn(id: string, failure?: SignInEnded): void {
    const pending = this.pendingSignIns.get(id);
    if (!pending) return;
    this.pendingSignIns.delete(id);
    pending.unwatch();
    this.userWaitChanged();
    // A worker-run login still going (Stop) ends first: its final state goes out before the request closes, and is how it ended.
    pending.owned?.login.cancel();
    // A worker-run login's final state is its view; a window-run one's is how the window said it ended.
    const ending = loginEnding(pending.owned?.login.view() ?? {
      state: failure ? 'failed' : 'connected', cancelled: failure?.outcome === 'cancelled',
      ...(failure && failure.outcome !== 'cancelled' ? { reason: `sign-in-${failure.outcome}` } : {}),
    });
    // Every other window attached asked the same question: it is over for them too.
    this.broadcast({ type: 'request-closed', id });
    this.broadcast(needsSignIn(pending.event, false, ending));
    if (failure) pending.reject(failure);
    else pending.resolve();
  }
}

/** `ending`: how it ended, on its `needs-sign-in pending:false` (loginEnding). */
const needsSignIn = (event: { id: string; name: string } & Partial<{ command: string; provider: string }>, pending: boolean, ending?: LoginEnding): WorkerEvent => ({
  type: 'needs-sign-in', id: event.id, pending, name: event.name,
  ...(event.provider ? { provider: event.provider } : {}), ...(event.command ? { harness: event.command } : {}),
  ...(ending ? { outcome: ending.outcome, ...(ending.reason ? { reason: ending.reason } : {}) } : {}),
});

const signInPending = (event: { id: string; name: string }): WorkerEvent => ({ type: 'sign-in-pending', id: event.id, name: event.name });

const liveThought = (open: OpenThought): LiveThought => ({
  ...(open.id === undefined ? {} : { id: open.id }),
  text: open.text.length > LIVE_THOUGHT_CHARS ? `…${open.text.slice(-(LIVE_THOUGHT_CHARS - 1))}` : open.text,
  ...(open.heading ? { heading: open.heading } : {}),
  seq: open.seq, responseOffset: open.responseOffset, startedAt: open.startedAtMs,
});
