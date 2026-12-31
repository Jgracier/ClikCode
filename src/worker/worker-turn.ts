/** One turn of the worker: run it for the attached windows, and settle how it
 * ended -- cancelled, failed or finished -- before the next one may start. */
import { finishedTurn, tellOrchestrators } from './chat-finished.js';
import { notSignedInFields } from '../turn/not-signed-in.js';
import { randomUUID } from 'node:crypto';
import { isTurnCancelled, turnCancelledError } from '../agent/cancellation.js';
import chalk from 'chalk';
import { failureText } from '../harness/protocol/stderr-line.js';
import { diagnostic, lifecycle, quiet, fallback } from '../runtime/lifecycle-log.js';
import { turnModelFields } from './turn-model-line.js';
import { beginTurnClock, endTurnClock, markTurn } from '../runtime/turn-latency.js';
import { isUsageExhaustedMessage } from '../turn/usage-exhausted.js';
import { runSessionTurn } from '../turn/session-turn.js';
import { LiveTurnInputBroker } from '../turn/live-input.js';
import { discardInterruptedTurn, markFailedTurn, preserveInterruptedTurn, type DurableTurnCheckpoint } from '../turn/turn-journal.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { consumeSessionTurn } from '../turn/checkpoint.js';
import { releaseMcp } from '../agent/mcp/manager.js';
import { holdChatLeases, quietChat } from '../platform/leases.js';
import { consumeQueuedTurn, consumeQueuedTurns } from './consume-queued.js';
import type { ClientCommand } from './protocol.js';
import type { WorkerContext } from './worker-context.js';
import type { ReturnedDraft } from './returned-drafts.js';
import { modelThreshold } from '../turn/context-tune.js';
import { VENDOR_THRESHOLD_BACKSTOP, COMPACT_REQUEST, COMPACTING, NOTHING_TO_COMPACT, compactFailedLine, isCompactRequest, noteContextAfterCompaction, shouldCompact } from '../turn/compaction.js';
import { compactThresholdLaunch, hasThreadToCompact } from '../turn/compaction-run.js';
import { persistentWorkRunning } from '../turn/vendor-process.js';
import { isClikCodeAgent } from '../session/route.js';
import { localHarnessForCommand } from '../runtime/lazy-bridge.js';
import { turnBackendForAccount } from '../turn/account-routing.js';
import { modelChoiceKey, modelHoldAfter } from '../turn/model-refusal.js';

/** The refusal's own words, one line, for the queue's wait (session/queue-wait.ts). */
const oneLineDetail = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 200);

type SubmitCommand = Extract<ClientCommand, { type: 'submit' }>;

/** How long a hard Stop waits for the stopped turn's write in flight. */
const CLOSE_WAIT_MS = 2_000;

async function pendingSteerCount(sessionId: string): Promise<number> {
  const state = await readState({ transcripts: [sessionId] }).catch(quiet('worker/worker-turn'));
  return state?.sessions.find((entry) => entry.id === sessionId)?.pendingTurn?.steers?.length ?? 0;
}

/** A message marked to go into the running turn (steer) that never went in: a
 * stopped or failed turn must not run it on its own as the next turn. It is
 * taken off the queue and its text is handed back to the composer, as a
 * take-back does. */
async function takeUnsentHeldSteers(sessionId: string): Promise<ReturnedDraft[]> {
  const state = await readState({ transcripts: [sessionId] }).catch(quiet('worker/worker-turn'));
  const session = state?.sessions.find((entry) => entry.id === sessionId);
  if (!state || !session) return [];
  const held = (session.queuedTurns ?? []).filter((entry) => entry.steer === true && entry.kind !== 'command' && entry.kind !== 'notification');
  if (!held.length) return [];
  for (const entry of held) consumeSessionTurn(session, entry.id, 'returned-to-composer');
  await writeState(state);
  return held.map((entry) => ({ id: entry.id, text: entry.text }));
}

/** A turn is running from here: the one place that says so (the worker's
 * flag, and its record for lists). Set synchronously by whoever starts it
 * (worker-queue.ts startTurn), so nothing slips a second turn in between. */
export function markTurnRunning(ctx: WorkerContext): void {
  ctx.turnRunning = true;
  ctx.turnStartedAt = new Date().toISOString();
  void ctx.onTurnRunningChange?.(ctx.turnStartedAt);
}

/** What a turn holds to be stopped or steered, let go when it ends -- its own
 * end (finalizeTurn) or a throw the runner did not foresee (worker-queue.ts). */
export function releaseTurnControls(ctx: WorkerContext): void {
  ctx.activeController = undefined;
  ctx.activeLiveInput = undefined;
  ctx.activeSubmissions = undefined;
  ctx.activeRestoreDraft = undefined;
  ctx.stopAnnounced = false;
  ctx.turnWorkDone = false;
  if (ctx.stopEscalation) clearTimeout(ctx.stopEscalation);
  ctx.stopEscalation = undefined;
  ctx.forceStop = undefined;
}

/** No turn is running from here. Its record's write is not awaited: nothing
 * may sit between the turn being over and its end being told (a message typed
 * in that gap is queued and announced by the order of the caller's next two
 * lines); the record's writes are chained, so this one lands after the start's. */
export function markTurnOver(ctx: WorkerContext): void {
  ctx.turnRunning = false;
  ctx.turnStartedAt = undefined;
  void ctx.onTurnRunningChange?.(undefined);
}

export function createTurnRunner(ctx: WorkerContext) {
  const { observer, sessionId, config, agentSession } = ctx;
  const { currentSessionAndAccount } = ctx.io;

  /** A turn that was stopped: something worth keeping (text or tool activity
   * already streamed) is preserved as an interrupted turn a future turn can
   * carry on from; nothing yet is simply discarded, as if it was never sent. */
  const settleCancelledTurn = async (command: SubmitCommand): Promise<void> => {
    // Same distinction interactive.ts's own catch makes today: something
    // worth keeping (text or tool activity already streamed) is
    // preserved as an interrupted turn a future turn can carry on from;
    // nothing yet is simply discarded, as if it was never sent.
    // Text or a tool row is an answer. Thinking, and a notice, are not:
    // the prompt comes back when the client asked, and the turn is not
    // kept. An answer is kept even when the client asked for the draft.
    // A steer the turn recorded is the user's words already part of it: it
    // is kept like an answer, not discarded with the turn.
    const steered = await pendingSteerCount(sessionId) > 0;
    const answered = observer.turnHasAnswer || steered;
    const heldBack = await takeUnsentHeldSteers(sessionId).catch(fallback('worker/worker-turn', []));
    // The prompt goes back to the window that took it back, and only there: every other window is only told the turn
    // stopped. A message held for the turn goes back to the window that sent it (returned-drafts.ts).
    const target = answered ? undefined : ctx.activeRestoreDraft;
    if (answered) await preserveInterruptedTurn(sessionId, command.text, observer.liveResponseText, true);
    else await discardInterruptedTurn(sessionId, command.text);
    // Nothing is said: a stopped turn that kept an answer ends on its own
    // "Stopped" row (the saved turn's end), one that gave the prompt back
    // simply has it back.
    observer.returnDrafts(heldBack, target && !target.destroyed ? { to: target, draft: { ...(command.sendId ? { id: command.sendId } : {}), text: command.text } } : undefined);
  };

  /** A turn that failed: journaled as failed, told to the windows, and its queue entry taken out.
   * `checkpoint`: the turn's own journal. The failure is settled in it (its copy is the one that writes last), and only
   * through a fresh read when the turn never opened one. */
  const settleFailedTurn = async (command: SubmitCommand, error: unknown, resumed: boolean, checkpoint: DurableTurnCheckpoint | undefined): Promise<void> => {
    const message = error instanceof Error ? error.message : String(error);
    const heldBack = await takeUnsentHeldSteers(sessionId).catch(fallback('worker/worker-turn', []));
    observer.returnDrafts(heldBack);
    // The cause, in full, in the turn, saved with it: said before the turn is settled, so the journal's last write holds both.
    // Running out of usage is said by whoever carries on from it (the window's own next step).
    const said = !isUsageExhaustedMessage(message);
    // A compaction that failed is one plain line.
    if (said && isCompactRequest(command.text)) observer.activity(message === NOTHING_TO_COMPACT ? message : compactFailedLine(failureText(message)));
    else if (said) observer.activity(chalk.red(`Error: ${failureText(message)}`));
    const journalError = (saveError: unknown) => {
      lifecycle('worker.turn.failed-journal-error', { message: saveError instanceof Error ? saveError.message : String(saveError) });
    };
    const failed = checkpoint ? await checkpoint.fail(command.text).catch((saveError: unknown) => { journalError(saveError); return false; }) : false;
    if (!failed) {
      await checkpoint?.close().catch(quiet('worker/worker-turn'));
      await markFailedTurn(sessionId, command.text, observer.liveSnapshot()).catch(journalError);
    }
    observer.broadcast({ type: 'turn-error', message, ...(said ? { said: true as const } : {}), ...notSignedInFields(error) });
    // The one retry after the reset ran out too: it is not parked again.
    if (resumed && isUsageExhaustedMessage(message)) diagnostic('worker.resume-still-exhausted', message);
    // A queued turn is consumed once its checkpoint starts; one that
    // failed before that is still at the head, and would be run again
    // straight after this -- and fail the same way, for ever. When it
    // cannot be taken out, it is not run again by this worker.
    if (command.queuedTurnId) {
      await consumeQueuedTurns(sessionId, command.foldedQueuedTurnIds ?? [], 'folded').catch(quiet('worker/worker-turn'));
      await consumeQueuedTurn(sessionId, command.queuedTurnId).catch((consumeError: unknown) => {
        ctx.stalledQueuedTurnId = command.queuedTurnId;
        diagnostic('worker.queue-stalled', consumeError instanceof Error ? consumeError.message : String(consumeError));
      });
    }
  };

  /** After the turn, success or not: the turn's own state cleared, the windows
   * told it ended, and whatever is owed or queued next started. */
  /** After a completed turn: the conversation is compacted when its context passed the threshold
   * (turn/compaction.ts shouldCompact), as a turn of its own. Not while anything of the
   * conversation's still runs: notifications, the vendor's own turn or words, its background work. */
  const compactIfDue = async (turnStarted: number): Promise<boolean> => {
    const state = await readState({ transcripts: [sessionId] });
    const session = state.sessions.find((item) => item.id === sessionId);
    const harness = session && !isClikCodeAgent(session) && session.nativeHarness ? localHarnessForCommand(session.nativeHarness) : undefined;
    if (!session || !harness) return false;
    if (noteContextAfterCompaction(session)) await writeState(state);
    // A vendor whose own threshold carries ClikCode's compacts itself, mid-turn. Here it is only
    // checked: a context well past the threshold means the vendor ignored its setting.
    const account = state.accounts.find((item) => item.id === session.accountId);
    const model = session.model ?? account?.models[0] ?? session.reported?.model ?? null;
    // Off: compaction is the vendor's alone.
    const level = modelThreshold(state.globalSettings, harness.command, model);
    if (level === undefined) return false;
    const launch = account && turnBackendForAccount(account) === 'vendor'
      ? await compactThresholdLaunch(harness, state, model, session) : undefined;
    const vendorCompacts = !!launch?.set;
    const threshold = vendorCompacts ? (launch.threshold ?? level) * VENDOR_THRESHOLD_BACKSTOP : level;
    if (!hasThreadToCompact(session) || !shouldCompact(session, threshold, turnStarted)) return false;
    if (ctx.turnRunning || agentSession.notifications.length || ctx.vendorBackground.busy || ctx.outOfTurn.active
      // A completion update (`about`) does not hold it off: an Orchestrator nearly always has one waiting, and was never compacted.
      || session.queuedTurns?.some((entry) => entry.kind === 'notification' && !entry.about) || await persistentWorkRunning(sessionId)) return false;
    lifecycle('worker.compact', { context: session.lastUsage?.contextUsed, threshold, vendorCompacts });
    return ctx.queue.startTurn({ type: 'submit', text: COMPACT_REQUEST, echo: false });
  };

  const finalizeTurn = async (command: SubmitCommand, turnId: string, turnStarted: number, turnOutcome: string, lastHarness: string | undefined, liveInput: LiveTurnInputBroker, submissions: Set<Promise<void>>, quietTurn: boolean): Promise<void> => {
    liveInput.close();
    releaseTurnControls(ctx);
    // A message typed as the turn ended may still be on its way into the
    // queue (the broker falls back to it once steering has closed). The
    // final snapshot, the queue drained below and its answer to the window
    // must all come after it lands: otherwise the window was told the turn
    // was over, cleared the message's row, redrew from a queue that did
    // not have it yet -- and the message vanished until the next key.
    await Promise.allSettled([...submissions]);
    // What background work this turn superseded did, now that the turn's own
    // save (which rewrites the transcript) is done.
    await ctx.vendorBackground.saveSuperseded().catch(quiet('worker/worker-turn'));
    // The terminal event goes out whatever the read of the conversation did:
    // a window waits on it, and a worker that never sent it would hold the
    // turn open on every window for ever.
    const ended = await currentSessionAndAccount().catch(quiet('worker/worker-turn'));
    markTurnOver(ctx);
    // Stopped with messages queued behind it: they are held, on the conversation itself, so a worker that replaces this one holds them too.
    if (turnOutcome === 'cancelled' && !ctx.sendQueuedOnStop) await ctx.io.holdQueue().catch(quiet('worker/worker-turn'));
    ctx.sendQueuedOnStop = undefined;
    observer.endTurn(ended?.session, ended?.account, turnOutcome === 'cancelled');
    lifecycle('worker.turn.end', { turnId, outcome: turnOutcome, ms: Date.now() - turnStarted });
    // The one model line for this turn: which model, how long, what it used (turn-model-line.ts).
    lifecycle('turn.model', turnModelFields(ended?.session, turnId, turnStarted, turnOutcome));
    // Only a completed Claude Code turn refreshes its prompt cache window.
    void ctx.keepWarm?.turnEnded(turnOutcome === 'completed' ? lastHarness : undefined).catch(quiet('worker/worker-turn'));
    // The Orchestrator chats on this machine are told it finished (chat-finished.ts).
    const finished = ended && !quietTurn ? finishedTurn(ended.session, command.text, turnOutcome, isCompactRequest(command.text), observer.liveResponseText) : undefined;
    if (finished) void tellOrchestrators(finished).catch(quiet('worker/worker-turn'));
    // Its new messages, embedded for search by meaning (search/hybrid.ts); in the background, never failing the turn.
    void import('../search/hybrid.js').then((hybrid) => hybrid.indexAfterTurn(sessionId)).catch(quiet('worker/worker-turn'));
    endTurnClock(turnId);
    ctx.idle.vendorUsed();
    ctx.activeQueuedTurnId = undefined;
    // Vendor work that arrived while this turn was finishing.
    ctx.vendorBackground.userTurnEnded();
    // Everyone left while it ran: now nothing is using what it started.
    if (observer.attachedCount === 0) void releaseMcp();
    // Shells that finished after the turn's last step, then whatever is
    // queued next; either may start the next turn at once.
    // A conversation whose context passed the threshold is compacted first, at this boundary
    // between turns; what is queued runs after it.
    if (agentSession.notifications.length) void ctx.queue.deliverNotifications();
    else {
      const next = async (): Promise<void> => {
        if (turnOutcome === 'completed' && !isCompactRequest(command.text) && await compactIfDue(turnStarted)) return;
        await ctx.queue.drainQueue();
      };
      void next().catch(ctx.queue.reportDrainFailure).finally(() => {
        ctx.idle.scheduleIdleExit();
      });
    }
    ctx.idle.scheduleIdleExit();
    // Parked while this turn ran (another window's "Wait for reset").
    void ctx.resumeWaiter.check();
  };

  /** Runs one turn. The caller has marked it running (markTurnRunning). */
  return async (command: SubmitCommand): Promise<void> => {
    const turnStarted = Date.now();
    let turnOutcome = 'completed';
    let turnError: unknown;
    // The window's clock when it sent one; else this turn is timed from here
    // (a queued notification, a scripted send).
    const turnId = command.turnId ?? randomUUID();
    lifecycle('worker.turn.start', { turnId, queued: Boolean(command.queuedTurnId), clients: observer.attachedCount, ...(command.sendId ? { sendId: command.sendId } : {}), ...(command.queuedTurnId ? { queuedTurnId: command.queuedTurnId } : {}) });
    // The join: the id the window gave the message, and the turn it became.
    lifecycle('turn.accepted', { turnId, ...(command.sendId ? { sendId: command.sendId } : { source: command.queuedTurnId ? 'queue' : 'worker' }) });
    beginTurnClock({ turnId, messageId: command.sendId ?? command.queuedTurnId, ...(command.submittedAt !== undefined ? { startedAt: command.submittedAt } : {}) });
    if (command.submittedAt === undefined) markTurn('submit');
    markTurn('accepted', { queued: Boolean(command.queuedTurnId) });
    const resumed = ctx.resumingTurn;
    ctx.resumingTurn = false;
    if (ctx.idleTimer) clearTimeout(ctx.idleTimer);
    ctx.idleTimer = undefined;
    const controller = new AbortController();
    const liveInput = new LiveTurnInputBroker();
    // A waiting message that goes into the turn later (its opening came) is shown so on every window.
    liveInput.onSteerableChange((steerable) => observer.setSteerable(steerable));
    liveInput.onLaterDelivery(() => { ctx.io.broadcastQueueChanged(); ctx.io.showEveryWindow(); });
    const submissions = new Set<Promise<void>>();
    ctx.activeController = controller;
    ctx.activeLiveInput = liveInput;
    ctx.activeSubmissions = submissions;
    ctx.turnWorkDone = false;
    // A hard Stop ends the turn here even when what it waits on never answers. The turn runs on:
    // its checkpoint is closed first, so nothing it still writes lands after the stop is settled
    // (or after the next turn started) and puts the stopped turn back.
    let checkpoint: DurableTurnCheckpoint | undefined;
    let closing: Promise<void> | undefined;
    const forced = new Promise<never>((_, reject) => {
      ctx.forceStop = () => {
        closing ??= checkpoint?.close().catch(quiet('worker/worker-turn')) ?? Promise.resolve();
        reject(turnCancelledError());
      };
    });
    forced.catch(quiet('worker/worker-turn'));
    // A Stop that arrived before this turn started: applied now, and the turn
    // ends through the ordinary cancelled path.
    const earlyStop = ctx.pendingCancel;
    ctx.pendingCancel = undefined;
    if (earlyStop) {
      if (earlyStop.restoreDraft) ctx.activeRestoreDraft = earlyStop.restoreDraft;
      controller.abort();
    }
    // startWaiting/stopWaiting bracket the call the same way interactive.ts's
    // own runInteractiveTurn does today -- the turn itself never calls
    // either, by design (see turn/observer.ts): they are the ORCHESTRATOR
    // signalling "a turn is in flight", not something a turn declares about
    // itself. In the worker model the worker is that orchestrator now, and
    // stopWaiting is the one event every client needs regardless of outcome
    // to know a `submit` it sent has actually finished -- broadcast in
    // `finally`, covering success, a caught failure, and cancellation alike.
    ctx.keepWarm?.stop();
    let lastHarness: string | undefined;
    // What the vendor was saying on its own is saved first: this turn's journal reads the conversation, and its
    // live view takes the windows over from that one.
    const outOfTurnStarted = performance.now();
    if (ctx.outOfTurn.active) await ctx.outOfTurn.settle();
    const outOfTurnSettleMs = Math.round(performance.now() - outOfTurnStarted);
    // A prompt ClikCode sent itself is not named to the windows: they would echo it as the
    // user's. Its journal, written next, carries it with the notice drawn in its place.
    const compacting = isCompactRequest(command.text);
    // A compaction (`/compact`, sent by a window or by compactIfDue) is not echoed as the user's words.
    observer.startTurn(compacting ? COMPACTING : 'working', compacting ? undefined : command.text, false, { turnId, ...(command.sendId ? { sendId: command.sendId } : {}), ...(command.queuedTurnId ? { queuedTurnId: command.queuedTurnId } : {}) });
    // A platform's own check tells no Orchestrator it finished; read before the lease below, which is forgotten as the turn ends.
    const quietTurn = quietChat(sessionId);
    // What a platform handed this chat for the turn (a key, say) is this turn's: kept while it runs, ended with it.
    const turnKey = holdChatLeases(sessionId);
    try {
      // A background turn's record still being saved: this turn's checkpoint
      // would read the conversation without it and then write it back whole.
      const vendorBackgroundStarted = performance.now();
      await ctx.vendorBackground.settled();
      const vendorBackgroundSettleMs = Math.round(performance.now() - vendorBackgroundStarted);
      // The vendor being opened ahead of this turn (a chat that moved here):
      // the turn starts on it once it is ready, instead of opening a second.
      const warmStarted = performance.now();
      if (ctx.warming) await ctx.warming;
      const warmWaitMs = Math.round(performance.now() - warmStarted);
      if (controller.signal.aborted) throw turnCancelledError();
      markTurn('worker-ready', { outOfTurnSettleMs, vendorBackgroundSettleMs, warmWaitMs });
      const running = runSessionTurn(config, sessionId, command.text, controller.signal, {
        onWorkFinished: () => { ctx.turnWorkDone = true; },
        onCompletedHarness: (harness) => { lastHarness = harness; },
        onCheckpoint: (opened) => {
          checkpoint = opened;
          // Opened after a hard Stop already ended the turn: closed at once.
          if (closing) void opened.close().catch(quiet('worker/worker-turn'));
        },
        persistentTransports: true,
        prompter: observer,
        liveInput,
        liveSettings: ctx.liveSettings,
        ...(command.queuedTurnId ? { queuedTurnId: command.queuedTurnId } : {}),
        ...(command.foldedQueuedTurnIds?.length ? { foldedQueuedTurnIds: command.foldedQueuedTurnIds } : {}),
      });
      running.catch(quiet('worker/worker-turn'));
      await Promise.race([running, forced]);
    } catch (error) {
      turnError = error;
      const cancelled = isTurnCancelled(error);
      turnOutcome = cancelled ? 'cancelled' : `error: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
      try {
        // A write already under way lands before the stop is settled; a hung one is not waited on.
        // A Stop that was not a hard one left the journal open: what it still holds is written, then it is closed, before the
        // stopped turn is settled from a fresh read -- else its next write would put the turn back as running.
        if (cancelled) closing ??= checkpoint?.settle().catch(quiet('worker/worker-turn'));
        if (closing) await Promise.race([closing, new Promise<void>((resolveWait) => { setTimeout(resolveWait, CLOSE_WAIT_MS).unref(); })]);
        if (cancelled) await settleCancelledTurn(command);
        else await settleFailedTurn(command, error, resumed, checkpoint);
      } catch (settleError) {
        // Settling is bookkeeping; the turn's end must still be told.
        observer.broadcast({ type: 'turn-error', message: settleError instanceof Error ? settleError.message : String(settleError) });
      }
    } finally {
      // What the queue does next follows how this turn ended: a capacity refusal holds it, anything else lets it go.
      if (turnOutcome !== 'cancelled') {
        const hold = turnError === undefined ? undefined : modelHoldAfter(turnError);
        const refused = hold ? (await currentSessionAndAccount().catch(quiet('worker/worker-turn')))?.session : undefined;
        ctx.modelHold = hold ? { ...hold, of: modelChoiceKey(refused), detail: oneLineDetail(turnError) } : undefined;
      }
      await turnKey.release().catch(quiet('worker/worker-turn'));
      await finalizeTurn(command, turnId, turnStarted, turnOutcome, lastHarness, liveInput, submissions, quietTurn);
    }
  };
}
