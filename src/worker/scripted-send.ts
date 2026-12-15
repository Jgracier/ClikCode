/** A turn sent from a script -- `clikcode send`, `sessions send`, a headless
 * slash command -- into a conversation a worker may be serving.
 *
 * These ran the turn in-process whatever else was running it. With a worker
 * mid-turn, the second turn's checkpoint marked the worker's journal finished
 * (beginPendingTurn), both wrote the whole transcript, and the last writer
 * won. Now a worker runs it, queued behind a running turn exactly as a
 * message typed in a window is -- started for it when none is running, so
 * what the turn leaves running (a background shell, a vendor's background
 * work) has an owner after this process exits: its exit reaches the model,
 * and nothing is orphaned. Only when no worker can start does it run here,
 * holding the conversation so none starts mid-turn. */
import { quiet, fallback } from '../runtime/lifecycle-log.js';
import type Conf from 'conf';
import { stdout as output } from 'node:process';
import { WorkerClient } from './client.js';

/** Waits between attempts to attach to the worker again (3 tries, then it is gone). */
const REATTACH_WAITS_MS = [250, 250, 250] as const;
import { takeConversation } from './registry.js';
import { cancelOrigin, type TurnSender, type WorkerEvent } from './protocol.js';
import { runSessionTurn } from '../turn/session-turn.js';
import { consumeSessionTurn, sessionTranscriptMessages } from '../turn/checkpoint.js';
import { disposeSessionState, sessionState } from '../agent/session-state.js';
import { existingSessionAgents } from '../agent/background-agents.js';
import { stateDirectory } from '../session/store/paths.js';
import type { HarnessSession } from '../session/model.js';
import { textTranscript } from '../turn/turn-activities.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { isJsonDefaultMode } from '../cli/output-mode.js';
import { emitHarnessOutput } from '../harness/output.js';
import { renderActivityLine } from '../harness/protocol/activity-line.js';
import { turnCancelledError } from '../agent/cancellation.js';
import { sleep } from '../runtime/sleep.js';
import { reattachWorker } from './reattach.js';
import { randomUUID } from 'node:crypto';
import { COMPACTED, COMPACTING, isCompactRequest } from '../turn/compaction.js';

/** How long after its turn ends a send waits for the vendor's background turn
 * that answers it (an agent's report the turn left owed): the worker starts
 * that turn in the same tick it ends this one (worker-turn.ts userTurnEnded). */
export const BACKGROUND_FOLLOW_MS = 300;

/** The turn's answer: every assistant message after the last user message --
 * the turn's own, then what background turns that followed it said. */
export function answerSinceLastPrompt(messages: readonly { role: 'user' | 'assistant'; content: string }[]): string {
  const lastUser = messages.map((message) => message.role).lastIndexOf('user');
  return messages.slice(lastUser + 1).filter((message) => message.role === 'assistant' && message.content.trim()).map((message) => message.content).join('\n\n');
}

export async function sendScriptedTurn(config: Conf, sessionId: string, prompt: string, signal?: AbortSignal): Promise<void> {
  const text = prompt.trim();
  if (!text) throw new Error('prompt is required');
  let spawnFailed = false;
  for (;;) {
    if (signal?.aborted) throw turnCancelledError();
    const client = await WorkerClient.attachExisting(sessionId).catch(quiet('worker/scripted-send'))
      ?? (spawnFailed ? undefined : await WorkerClient.attach(sessionId).catch((error: unknown) => { spawnFailed = true; return fallback('worker/scripted-send', undefined)(error); }));
    if (client) {
      try {
        if (await turnThroughWorker(client, sessionId, text, signal)) return;
      } finally {
        client.send({ type: 'detach' });
        client.close();
      }
      continue;
    }
    const taken = await takeConversation(sessionId, 'turn');
    if ('hold' in taken) {
      try {
        return await runSessionTurn(config, sessionId, text, signal);
      } finally {
        // No worker will own what the turn left running: stop it.
        await settleInProcessWork(sessionId);
        await taken.hold.release();
      }
    }
    // A worker is coming up (it answers in a moment), or another scripted
    // turn is running here (this one goes after it).
    await sleep(250);
  }
}

/** True once the turn has run; false when the worker went away before it
 * started, and the message was taken back out of its queue to be sent again. */
function turnThroughWorker(firstClient: WorkerClient, sessionId: string, text: string, signal?: AbortSignal): Promise<boolean> {
  /** The connection the turn is followed on: the one it was sent on, or the one that took its place after the worker let that window go. */
  let client = firstClient;
  const compacting = isCompactRequest(text);
  const initial = client.initialEvent;
  /** Whether a turn this message waits behind is running (the vendor's background work is not one), and whether it is this one. */
  let running = initial?.type === 'snapshot' && Boolean(initial.live) && !initial.live?.vendorWork;
  let ours = false;
  let owner: TurnSender | undefined;
  let completedSession: HarnessSession | undefined;
  const turnIds = new Set<string>();
  /** The id this message goes to the worker with: the worker names it on the turn it starts for it (waiting-start `turn`). */
  const sendId = randomUUID();
  /** Whether a turn is this message's: by the ids it was sent with when the worker names them, by its words only for a worker that does not (and then only the first, never one that came after ours ran). */
  const isOurs = (turn: TurnSender | undefined, prompt: string | undefined, compactingLine = false): boolean => {
    if (turn) return (turn.turnId !== undefined && turnIds.has(turn.turnId)) || turn.sendId === sendId || (queuedTurnId !== undefined && turn.queuedTurnId === queuedTurnId);
    if (answered || claimedByText) return false;
    return prompt?.trim() === text || compactingLine;
  };
  const claim = (turn: TurnSender | undefined): void => {
    owner = turn;
    if (turn?.turnId) turnIds.add(turn.turnId);
    ours = true;
    if (!turn) claimedByText = true;
  };
  const recordedTurn = (session: HarnessSession | undefined): boolean => {
    const prompt = session?.messages?.find((item) => item.role === 'user' && (item.id === sendId || (queuedTurnId !== undefined && item.id === queuedTurnId)));
    if (!prompt?.turnId) return false;
    turnIds.add(prompt.turnId);
    return true;
  };
  let claimedByText = false;
  let queuedTurnId: string | undefined;
  let failure: Error | undefined;
  let stopping = false;
  /** Ours ended: a vendor background turn starting now is its answer, followed to its end. */
  let following: ReturnType<typeof setTimeout> | undefined;
  /** Our turn has run: nothing sends it again. */
  let answered = false;
  return new Promise<boolean>((resolveTurn, rejectTurn) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      if (following) clearTimeout(following);
      client.off('event', onEvent);
      client.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      // The caller closes the connection it passed; one that replaced it is closed here.
      if (client !== firstClient) { client.send({ type: 'detach' }); client.close(); }
      settle();
    };
    const dequeue = async (): Promise<void> => {
      if (!queuedTurnId) return;
      const state = await readState({ transcripts: [sessionId] });
      const session = state.sessions.find((item) => item.id === sessionId);
      if (session && consumeSessionTurn(session, queuedTurnId, 'started')) await writeState(state);
    };
    /** Queued behind another turn: sent again once it is at the head of the
     * queue and nothing is running -- which a window also does, and the
     * worker runs it once whoever asks first. */
    const sendWhenDue = async (): Promise<void> => {
      if (!queuedTurnId || running || ours || answered) return;
      const session = (await readState({ transcripts: [sessionId] })).sessions.find((item) => item.id === sessionId);
      const queue = session?.queuedTurns ?? [];
      if (!queue.some((item) => item.id === queuedTurnId)) {
        finish(() => rejectTurn(new Error('The queued message was removed before it ran.')));
        return;
      }
      if (queue[0]?.id === queuedTurnId && !running && !ours) client.send({ type: 'submit', text, echo: true, queuedTurnId, sendId });
    };
    let ending = false;
    const done = async (): Promise<void> => {
      // Once: the timer, a close and a waiting-stop can each end it.
      if (ending || settled) return;
      ending = true;
      if (failure) { finish(() => rejectTurn(failure)); return; }
      if (stopping) { finish(() => rejectTurn(turnCancelledError())); return; }
      const state = await readState({ transcripts: [sessionId] });
      const session = (turnIds.size ? undefined : completedSession) ?? state.sessions.find((item) => item.id === sessionId);
      const messages = session ? sessionTranscriptMessages(session) : [];
      const ownMessages = turnIds.size ? messages.filter((item) => item.turnId && turnIds.has(item.turnId)) : undefined;
      const answer = ownMessages ? ownMessages.filter((item) => item.role === 'assistant').map((item) => item.content).join('\n\n') : answerSinceLastPrompt(textTranscript(messages));
      const invocation = state.invocations.filter((item) => item.sessionId === sessionId && item.turnId && turnIds.has(item.turnId)).at(-1);
      const usage = ownMessages?.filter((item) => item.turnEnd?.usage).at(-1)?.turnEnd?.usage;
      emitHarnessOutput({
        session, text: compacting ? COMPACTED : answer,
        ...(invocation ? { invocation } : {}), ...(usage ? { usage } : {}),
      });
      finish(() => resolveTurn(true));
    };
    const onEvent = (event: WorkerEvent): void => {
      switch (event.type) {
        case 'submit-queued':
          queuedTurnId = event.queuedTurnId;
          return;
        case 'waiting-start':
          running = !event.vendorWork;
          if (following) {
            clearTimeout(following);
            following = undefined;
            // The vendor answering what our turn left owed; anything else ends ours here.
            if (event.vendorWork && event.turn?.turnId && turnIds.has(event.turn.turnId)) { claim(event.turn); return; }
            void done().catch((error: unknown) => finish(() => rejectTurn(error)));
            return;
          }
          // A compaction is not named to the windows (worker-turn.ts): its line is.
          if (isOurs(event.turn, event.prompt, compacting && event.message === COMPACTING)) claim(event.turn);
          else {
            ours = false;
            if (answered) void done().catch((error: unknown) => finish(() => rejectTurn(error)));
          }
          return;
        case 'snapshot':
          if (event.live) running = !event.live.vendorWork;
          if (ours && !event.live && event.session.messages) completedSession = event.session;
          if (event.live) {
            ours = isOurs(event.live.turn, event.live.prompt);
            if (ours) claim(event.live.turn);
            else if (answered) void done().catch((error: unknown) => finish(() => rejectTurn(error)));
          }
          return;
        case 'activity':
          if (ours && !isJsonDefaultMode()) for (const line of renderActivityLine(event.event)) output.write(`${line}\n`);
          return;
        case 'turn-error':
          if (ours) failure = new Error(event.message);
          return;
        case 'waiting-stop':
          running = false;
          if (event.turn && !isOurs(event.turn, undefined) && !event.vendorWork) { void sendWhenDue().catch((error: unknown) => finish(() => rejectTurn(error))); return; }
          if (ours) {
            if (failure || stopping) { void done().catch((error: unknown) => finish(() => rejectTurn(error))); return; }
            ours = false;
            answered = true;
            following = setTimeout(() => {
              following = undefined;
              void done().catch((error: unknown) => finish(() => rejectTurn(error)));
            }, BACKGROUND_FOLLOW_MS);
          } else void sendWhenDue().catch((error: unknown) => finish(() => rejectTurn(error)));
          return;
        case 'queue-changed':
          void sendWhenDue().catch(quiet('worker/scripted-send'));
          return;
        // A script or pipe has no one to answer. The worker waits on each of
        // these for ever (a signed-out amp/aider/devin/mcode send, a goose
        // ask-mode send hung with no output), so each is answered at once:
        // sign-in fails as 'not signed in', an approval is refused, a
        // question is cancelled -- never answered on the user's behalf.
        case 'sign-in-request':
          if (ours) client.send({ type: 'sign-in-response', id: event.id, outcome: 'unavailable', error: `${event.name} is not signed in; run "clikcode accounts login <harness>" in a terminal` });
          return;
        case 'approval-request':
          if (ours) {
            (isJsonDefaultMode() ? process.stderr : output).write(`Declined (no one to ask in a script; use --permissions auto or bypass): ${event.title}\n`);
            client.send({ type: 'approval-response', id: event.id, approved: false });
          }
          return;
        case 'question-request':
          if (ours) {
            (isJsonDefaultMode() ? process.stderr : output).write(`A question was cancelled because a script cannot answer it: ${event.request.title}\n`);
            client.send({ type: 'question-response', id: event.id, result: { kind: 'cancelled' } });
          }
          return;
        case 'submit-rejected':
          // The worker was being replaced and did not start the turn; nothing follows.
          if (event.sendId !== undefined ? event.sendId !== sendId : event.queuedTurnId !== undefined ? event.queuedTurnId !== queuedTurnId : ours || answered) return;
          finish(() => event.retry ? resolveTurn(false) : rejectTurn(new Error(event.message)));
          return;
        case 'shutdown':
          onGone(event.reason);
          return;
        default:
      }
    };
    const onGone = (reason?: string): void => {
      if (answered && !ours) { void done().catch((error: unknown) => finish(() => rejectTurn(error))); return; }
      // Not started: taken back out of the queue, and sent again wherever it
      // can run now.
      void (async () => {
        const session = (await readState({ transcripts: [sessionId] })).sessions.find((item) => item.id === sessionId);
        const pending = session?.pendingTurn;
        if (recordedTurn(session) && !(pending?.turnId && turnIds.has(pending.turnId))) { await done(); return; }
        if (ours) {
          finish(() => rejectTurn(new Error(reason
            ? `The session worker reported shutdown during this turn: ${reason}. The message was not sent again.`
            : 'The connection closed and the session worker could not be reached. This message already started and was not sent again (see "clikcode logs").')));
          return;
        }
        if (session?.pendingTurn?.messageId === sendId || (queuedTurnId !== undefined && session?.pendingTurn?.messageId === queuedTurnId)) {
          finish(() => rejectTurn(new Error('The worker is unreachable; this message already started and was not sent again.')));
          return;
        }
        await dequeue();
        finish(() => resolveTurn(false));
      })().catch((error: unknown) => finish(() => rejectTurn(error)));
    };
    const onAbort = (): void => {
      stopping = true;
      if (ours && owner?.turnId) client.send({ type: 'cancel', restoreDraft: false, target: owner, origin: cancelOrigin('scripted', 'abort-signal') });
      // Waiting for a cancellation must never attach this send to a later turn.
      if (ours) { finish(() => rejectTurn(turnCancelledError())); return; }
      void dequeue().then(() => finish(() => rejectTurn(turnCancelledError())), (error: unknown) => finish(() => rejectTurn(error)));
    };
    client.on('event', onEvent);
    /** The connection ended with no word from the worker. A worker lets go of a window that has not read what it was sent (broadcast-observer.ts
     * sendEvent): the worker is then alive and the turn still running in it. The turn is followed on a new connection; only a worker that
     * cannot be reached is gone. */
    let reattaching = false;
    const onClose = (): void => {
      if (settled || reattaching) return;
      reattaching = true;
      void (async () => {
        let next: WorkerClient | undefined;
        try {
          next = await reattachWorker(
            () => WorkerClient.attachExisting(sessionId).catch(quiet('worker/scripted-send')),
            { waits: REATTACH_WAITS_MS, sleep, stop: () => settled },
          );
        } finally { reattaching = false; }
        if (settled) { next?.send({ type: 'detach' }); next?.close(); return; }
        if (next) { follow(next); return; }
        onGone();
      })();
    };
    /** Carry on watching the same turn on `next`: it is told where the turn stands by its first snapshot. */
    const follow = (next: WorkerClient): void => {
      client.off('event', onEvent);
      client.off('close', onClose);
      if (client !== firstClient) client.close();
      client = next;
      reattaching = false;
      next.on('event', onEvent);
      next.on('close', onClose);
      const snapshot = next.initialEvent;
      if (snapshot?.type !== 'snapshot') return;
      if (recordedTurn(snapshot.session)) answered = true;
      if (snapshot.live) {
        running = !snapshot.live.vendorWork;
        const wasOurs = ours;
        ours = isOurs(snapshot.live.turn, snapshot.live.prompt) || (wasOurs && !answered && !snapshot.live.turn && snapshot.live.prompt?.trim() === text);
        if (ours) claim(snapshot.live.turn);
        else if (wasOurs || answered) void done().catch((error: unknown) => finish(() => rejectTurn(error)));
        return;
      }
      // Nothing is running: the turn ended while this was away.
      if (ours || answered) void done().catch((error: unknown) => finish(() => rejectTurn(error)));
      else onGone();
    };
    client.on('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    client.send({ type: 'submit', text, echo: true, sendId });
  });
}

/** After a turn run here (no worker could start): background shells it
 * started are stopped -- they are detached, and would otherwise outlive this
 * process with nobody to report them. Nothing is queued about it. */
async function settleInProcessWork(sessionId: string): Promise<void> {
  // An agent this process ran cannot outlive it: it stops now, its work committed to its branch.
  const agents = existingSessionAgents(sessionState(stateDirectory(), sessionId));
  if (agents?.running()) await Promise.race([agents.stopAll('the command that started it ended and no ClikCode worker could keep it; its work is committed to its branch'), new Promise<void>((resolve) => { setTimeout(resolve, 30_000).unref(); })]);
  disposeSessionState(stateDirectory(), sessionId);
}
