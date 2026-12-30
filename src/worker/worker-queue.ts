/** The worker's queue: starting a turn, draining notifications, handling `submit`
 * and the queued-turn bookkeeping that keeps two turns from running at once. */
import { randomUUID } from 'node:crypto';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { enqueueSessionTurn } from '../turn/checkpoint.js';
import { takeShellNotifications } from '../agent/session-state.js';
import { diagnostic, fallback, lifecycle, quiet } from '../runtime/lifecycle-log.js';
import { queueWaitsForUsage } from '../session/exhaustion.js';
import { modelChoiceKey } from '../turn/model-refusal.js';
import { sameQueueWait, type QueueWait } from '../session/queue-wait.js';
import { RESUME_MAX_SLEEP_MS } from '../turn/usage-exhausted.js';
import { turnNeedsWindow } from '../session/queue-next.js';
import { consumeQueuedTurns } from './consume-queued.js';
import { receivesCompletionUpdates } from '../session/roles.js';
import { currentWorkerBuild } from './registry.js';
import { sendEvent } from './broadcast-observer.js';
import { markTurnRunning, markTurnOver, releaseTurnControls } from './worker-turn.js';
import type { HarnessSession } from '../session/model.js';
import type { ClientCommand } from './protocol.js';
import type { Socket } from 'node:net';
import type { WorkerContext } from './worker-context.js';

export function createWorkerQueue(ctx: WorkerContext) {
  const { observer, sessionId, agentSession } = ctx;
  const { currentSessionAndAccount, broadcastQueueChanged, recordNotifications } = ctx.io;
  /** Notifications queued by an earlier worker (older builds recorded them at shutdown) are not run: the shells they speak of are gone. */
  const startedAt = Date.now();
  /** A background shell finished. A running turn hands it to the model
   * before its next step (run-turn.ts) and needs nothing from here; with no
   * turn running, it is recorded and run as a follow-up turn, whether or not
   * any window is open -- an attached window follows that turn like its own. */
  const deliverNotifications = async (): Promise<void> => {
    try {
      if (!ctx.turnRunning && agentSession.notifications.length) {
        await recordNotifications(takeShellNotifications(agentSession));
        broadcastQueueChanged();
        await drainQueue();
      }
    } catch (error) {
      diagnostic('worker.notification-undelivered', error instanceof Error ? error.message : String(error));
    } finally {
      ctx.idle.scheduleIdleExit();
    }
  };

  /** Starts a turn unless one is already running. Synchronous from the check
   * to the flag, so nothing can slip a second turn in between. */
  const startTurn = (command: Extract<ClientCommand, { type: 'submit' }>): boolean => {
    // A shutting-down worker starts nothing: what is queued waits for the worker that replaces it.
    if (ctx.turnRunning || ctx.shuttingDown) return false;
    stopUsageWait();
    markTurnRunning(ctx);
    ctx.activeQueuedTurnId = command.queuedTurnId;
    // runTurn settles its own end; this is for a throw it did not foresee,
    // which must still end the turn on every window rather than leave it open.
    void ctx.runTurn(command).catch((error: unknown) => {
      releaseTurnControls(ctx);
      markTurnOver(ctx);
      ctx.activeQueuedTurnId = undefined;
      ctx.pendingCancel = undefined;
      observer.broadcast({ type: 'turn-error', message: error instanceof Error ? error.message : String(error) });
      observer.endTurn();
      ctx.idle.scheduleIdleExit();
    });
    return true;
  };

  /** Runs the queue's head when the worker can: a notification, or a message
   * the user queued whose provider needs nothing prepared in a window first
   * (turnNeedsWindow) -- so a message typed during a turn is sent when it
   * ends even if the window that typed it was closed meanwhile. One that
   * needs a window (a ClikCode Local model to load, a sign-in), and a slash
   * command, are left for it, and the windows are told the queue changed.
   * A turn that ended stopped runs nothing the user queued behind it. */
  const reportDrainFailure = (error: unknown): void => {
    diagnostic('worker.queue-unreadable', error instanceof Error ? error.message : String(error));
  };
  const needsWindow = async (session: HarnessSession): Promise<boolean> => turnNeedsWindow(session, (await readState({ transcripts: [] })).accounts);
  const stopUsageWait = (): void => {
    if (ctx.usageWait) clearTimeout(ctx.usageWait);
    ctx.usageWait = undefined;
  };
  /** Nothing queued starts while every account of the chat's provider is out of usage: each would be refused in turn
   * and its words settled as a failure (2026-12-23 03:16: seven background-agent notices, one after another, on
   * spent accounts). The queue stays as it is and is drained again at the soonest reset an account names, or on the
   * next drain (a turn's end, a window) when none does. Never longer than one look (RESUME_MAX_SLEEP_MS). */
  /** The same for a model that refused the last turn for capacity (turn/model-refusal.ts): until the time it named,
   * or, none named, until the person's next turn clears it. */
  /** The wait, saved on the conversation where every view of it reads it (session/queue-wait.ts); written only when it changed. */
  const sayQueueWait = async (wait: QueueWait): Promise<void> => {
    const latest = await readState({ transcripts: [sessionId] });
    const found = latest.sessions.find((item) => item.id === sessionId);
    if (!found || sameQueueWait(found.queueWait, wait)) return;
    found.queueWait = wait;
    await writeState(latest);
  };
  const modelWait = (session: HarnessSession): { until?: Date; detail?: string } | undefined => {
    const hold = ctx.modelHold;
    if (!hold) return undefined;
    // Lapsed, or the chat now runs on something else (a /model, an Orchestrator's configure_conversation): not held.
    if ((hold.until !== undefined && hold.until <= Date.now()) || hold.of !== modelChoiceKey(session)) { ctx.modelHold = undefined; return undefined; }
    return { ...(hold.until !== undefined ? { until: new Date(hold.until) } : {}), ...(hold.detail ? { detail: hold.detail } : {}) };
  };
  const waitsForUsage = async (session: HarnessSession): Promise<boolean> => {
    stopUsageWait();
    const refused = modelWait(session);
    const wait = refused ?? queueWaitsForUsage((await readState({ transcripts: [] })).accounts, session.provider);
    if (!wait) return false;
    lifecycle(refused ? 'worker.queue.model-wait' : 'worker.queue.usage-wait', { queued: session.queuedTurns?.length ?? 0, ...(wait.until ? { until: wait.until.toISOString() } : {}) });
    await sayQueueWait({ reason: refused ? 'model' : 'usage', ...(wait.until ? { until: wait.until.toISOString() } : {}), ...(refused?.detail ? { detail: refused.detail } : {}) })
      .catch(quiet('worker/worker-queue'));
    if (wait.until) {
      // Not unref'd: this timer is what the worker is staying up for.
      ctx.usageWait = setTimeout(() => {
        ctx.usageWait = undefined;
        void drainQueue().catch(reportDrainFailure).finally(() => ctx.idle.scheduleIdleExit());
      }, Math.min(Math.max(wait.until.getTime() - Date.now(), 0), RESUME_MAX_SLEEP_MS));
    }
    broadcastQueueChanged();
    return true;
  };
  const leadingNotifications = (queued: NonNullable<HarnessSession['queuedTurns']>) => {
    const end = queued.findIndex((item) => item.kind !== 'notification');
    return end === -1 ? queued : queued.slice(0, end);
  };
  const drainQueue = async (): Promise<void> => {
    if (ctx.turnRunning) return;
    // A drain under way may have read the queue before what was just queued: it looks again before it ends.
    if (ctx.draining) { ctx.drainAgain = true; return; }
    ctx.draining = true;
    try {
      do {
        ctx.drainAgain = false;
        await drainOnce();
      } while (ctx.drainAgain && !ctx.turnRunning && !ctx.shuttingDown);
    } finally {
      ctx.draining = false;
    }
  };
  const drainOnce = async (): Promise<void> => {
    let { session: current } = await currentSessionAndAccount();
    // Dropped without a word, and never run, in one write: a notification an earlier worker recorded (the shells it speaks of
    // are gone), and a completion update to a chat that no longer holds a role told of them (turned off after it was queued).
    const told = receivesCompletionUpdates(current.roles);
    const dropped = (current.queuedTurns ?? []).filter((item) => item.kind === 'notification'
      && ((!item.durable && Date.parse(item.submittedAt) < startedAt) || (item.about !== undefined && !told)));
    if (dropped.length) {
      await consumeQueuedTurns(sessionId, dropped.map((item) => item.id), 'dropped');
      current = (await currentSessionAndAccount()).session;
    }
    const head = current.queuedTurns?.[0];
    ctx.queuedUserTurn = false;
    if (!head || head.id === ctx.stalledQueuedTurnId) return;
    // The user stopped the last turn: nothing starts on its own until they do, a finished shell's notification included
    // (it would look as if the Stop had failed). It stays queued and goes in once their next turn has begun.
    if (current.queueHeld) { broadcastQueueChanged(); return; }
    if (head.kind !== 'notification') {
      const message = head.kind === undefined;
      const runnable = message && !await needsWindow(current);
      ctx.queuedUserTurn = runnable;
      if (!runnable) { broadcastQueueChanged(); return; }
    }
    if (await waitsForUsage(current)) { ctx.queuedUserTurn = false; return; }
    // A newer build is installed and no window is attached: what is queued runs on it, in a successor, rather than on
    // this one. A worker draining its queue turn after turn is never quiet, so it never retired and kept running an
    // old build for as long as work arrived (2026-12-23). An attached window asks for the swap itself.
    if (ctx.spawnedBuild && observer.attachedCount === 0) {
      const installed = currentWorkerBuild();
      if (installed && installed !== ctx.spawnedBuild) {
        lifecycle('worker.queue.handover', { queued: current.queuedTurns?.length ?? 0 });
        ctx.queueHandover = true;
        void ctx.shutdown('replaced by a newer ClikCode build');
        return;
      }
    }
    // The notifications waiting at the head go to the model as one turn. One turn each read the whole conversation to
    // take in one line: fifteen finish notices behind a refused model were fifteen turns (2026-12-23). The entries stay
    // as they are (the queue is add-or-remove only, merge.ts) and leave it with the turn that claims the first.
    const folded = head.kind === 'notification' ? leadingNotifications(current.queuedTurns ?? []).slice(1) : [];
    if (folded.length) lifecycle('worker.queue.folded', { id: head.id, notifications: folded.length + 1 });
    const text = [head, ...folded].map((item) => item.text).join('\n\n');
    if (startTurn({ type: 'submit', text, echo: true, queuedTurnId: head.id, ...(folded.length ? { foldedQueuedTurnIds: folded.map((item) => item.id) } : {}) })) observer.noteTurnSender(undefined);
    ctx.queuedUserTurn = false;
  };

  /** A message just typed and queued, with no turn of the user's running: it starts now, over whatever the vendor
   * still runs in the background and ahead of what a Stop left queued, as a `submit` does. While a turn runs it
   * stays queued and that turn's end drains it; one that needs a window is left for the windows, told of the queue. */
  const startTyped = async (socket: Socket, queuedTurnId: string): Promise<void> => {
    if (ctx.turnRunning || ctx.shuttingDown) return;
    await ctx.resumeWaiter.cancel();
    if (await needsWindow((await currentSessionAndAccount()).session)) return;
    // Read last, with nothing awaited before the start: taken back meanwhile, it is not run.
    const entry = (await currentSessionAndAccount()).session.queuedTurns?.find((item) => item.id === queuedTurnId);
    if (entry && startTurn({ type: 'submit', text: entry.text, echo: true, queuedTurnId })) observer.noteTurnSender(socket);
  };

  /** `submit`. A queued turn this worker is already running is followed,
   * not run again; one no longer in the queue already ran. A submit while
   * another turn runs is queued behind it (it used to start a second turn
   * beside the first). */
  const handleSubmit = async (socket: Socket, command: Extract<ClientCommand, { type: 'submit' }>): Promise<void> => {
    // The client already shows the prompt; the snapshot brings it up to date
    // with what has streamed, and the turn's own events carry it from there.
    // `live` is read when the snapshot is sent, not before the state read:
    // what streamed during that read reached this window as events already,
    // and a snapshot older than them took them back off its screen.
    const follow = (): void => {
      void currentSessionAndAccount().then(({ session: current, account }) => observer.snapshotFor(socket, current, account), fallback('worker/worker-queue', undefined));
    };
    if (command.queuedTurnId) {
      if (command.queuedTurnId === ctx.stalledQueuedTurnId) {
        sendEvent(socket, { type: 'turn-error', message: 'This queued message already failed and could not be taken out of the queue; remove it to continue.' });
        sendEvent(socket, { type: 'waiting-stop' });
        return;
      }
      if (ctx.turnRunning && ctx.activeQueuedTurnId === command.queuedTurnId) { follow(); return; }
      const { session: current, account } = await currentSessionAndAccount();
      if (ctx.turnRunning && ctx.activeQueuedTurnId === command.queuedTurnId) { follow(); return; }
      if (!current.queuedTurns?.some((item) => item.id === command.queuedTurnId)) {
        sendEvent(socket, { type: 'snapshot', session: current, ...(account ? { account } : {}) });
        sendEvent(socket, { type: 'waiting-stop' });
        return;
      }
    }
    // A new message from the user replaces a turn parked for the reset. The
    // window that sent it says so, in a line before its answer (a notice
    // from here was drawn under that answer).
    if (!command.queuedTurnId) await ctx.resumeWaiter.cancel();
    // The shutdown began while this was being read: the turn would run on a vendor that is being closed and be lost. Refused, so the sender takes it
    // to the replacement (worker-commands.ts answers `submit-rejected` with `retry`).
    if (ctx.shuttingDown) throw new Error('This conversation\'s worker is being replaced.');
    if (startTurn(command)) { observer.noteTurnSender(socket); return; }
    let queuedTurnId = command.queuedTurnId;
    if (!queuedTurnId) {
      queuedTurnId = randomUUID();
      const latest = await readState({ transcripts: [sessionId] });
      const found = latest.sessions.find((item) => item.id === sessionId);
      if (!found) throw new Error(`AI session "${sessionId}" was not found`);
      const submittedAt = new Date().toISOString();
      enqueueSessionTurn(found, { id: queuedTurnId, text: command.text.trim(), submittedAt }, submittedAt);
      await writeState(latest);
    }
    sendEvent(socket, { type: 'submit-queued', queuedTurnId });
    broadcastQueueChanged();
    // The window follows the running turn until it ends; this brings it up
    // to date with what has streamed.
    follow();
  };
  return { startTurn, startTyped, drainQueue, handleSubmit, deliverNotifications, reportDrainFailure };
}

export type WorkerQueue = ReturnType<typeof createWorkerQueue>;
