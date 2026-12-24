/** The message shapes a session worker and an attached client exchange over
 * their socket. Framed as newline-delimited JSON: `encodeFrame` appends the
 * one separator the wire format depends on, a `FrameDecoder` hands back
 * however many complete frames a chunk completes and holds back a trailing
 * partial one for the next chunk -- a socket delivers bytes, not messages,
 * and JSON has no self-delimiting end marker of its own.
 */
import type { BackgroundWork } from '../harness/protocol/background-agents.js';
import type { HarnessQuestionRequest, HarnessQuestionResult } from '../harness/events/question.js';
import { StringDecoder } from 'node:string_decoder';
import { LineBuffer } from '../harness/protocol/json-lines.js';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';
import type { HarnessSession, TurnActivity, TurnMark } from '../session/model.js';
import type { PlanEntry } from '../tui/render/plan-block.js';
import type { ApprovalPreview } from '../tui/render/approval-block.js';
import type { TakeBackOutcome } from '../turn/live-input.js';
import type { SignInOutcome, SignInRequest } from '../turn/observer.js';
import type { LiveSettingsFields } from '../turn/live-settings.js';
import { swallowed } from '../runtime/lifecycle-log.js';

export interface AgentSummary { id: string; label: string; status: string; startedAt: number; branch?: string }

/** Which key or signal asked for a Stop. */
export type CancelTrigger = 'esc' | 'ctrl-c' | 'sign-in-esc' | 'editor-stop' | 'abort-signal' | 'programmatic' | 'stop-command';
/** Who asked for a Stop: the client kind and its pid, and the trigger. */
export interface CancelOrigin { client: 'window' | 'bridge' | 'scripted' | 'editor'; pid?: number; trigger: CancelTrigger }

export const cancelOrigin = (client: CancelOrigin['client'], trigger: CancelTrigger): CancelOrigin => ({ client, pid: process.pid, trigger });

/** The lifecycle-log fields for a Stop: older clients send no origin. */
export const cancelOriginFields = (command: { origin?: CancelOrigin }): Record<string, unknown> => command.origin
  ? { client: command.origin.client, clientPid: command.origin.pid, trigger: command.origin.trigger }
  : { client: 'unknown', trigger: 'unknown' };

/** What a client may ask the worker to do. `submit`/`steer`/`cancel` mirror
 * the same three actions a terminal already offers a running turn; `attach`
 * is the very first message a connection sends, and the only one the worker
 * answers unconditionally -- everything else assumes a session is already
 * attached to. */
export type ClientCommand =
  /** The one command answered unconditionally: token proves this client was
   * told the socket path by something that already had the runtime record
   * (filesystem permissions restrict who can even try), not a security
   * boundary against a local attacker who could read the record file
   * directly anyway -- just belt-and-suspenders against a stale socket path
   * some other process's connection happened to land on. */
  /** `readsSaved`: this window reads the saved conversation from disk itself,
   * so its snapshots leave the messages out and carry `saved` instead. The
   * worker already read that file; sending it all again scaled every attach,
   * submit and refresh with the length of the conversation. Absent from an
   * older window, which is sent the whole conversation as before. */
  | { type: 'attach'; token: string; readsSaved?: true;
      /** This window attaches again by itself when it next needs the worker (a terminal: its next
       * message starts one): the worker may retire under it when too many are running (worker-idle.ts
       * leaveIfOverCap). A window without it holds the worker as before. */
      reattaches?: true;
      /** This window draws a sign-in the worker itself runs (`sign-in-state`) and answers it with `sign-in-input` / `sign-in-cancel`: a
       * window that is one call long (the canvas's ide-bridge) cannot own a login that must outlive the call. Absent: the window runs
       * the sign-in on its own screen (`sign-in-request`), as a terminal does. */
      signInStates?: true }
  /** `turnId` and `submittedAt` (the window's wall clock at Enter) carry the
   * turn's latency marks across the two processes (runtime/turn-latency.ts);
   * a client without them gets a turn the worker times from its own start. */
  /** `sendId`: the id the sending window gave this message (an IDE `send`'s `id`): the lifecycle log carries it beside `turnId`, so one id
   * joins the window's record of a message to the turn it became. */
  | { type: 'submit'; text: string; echo: boolean; queuedTurnId?: string; foldedQueuedTurnIds?: string[]; turnId?: string; submittedAt?: number; sendId?: string }
  /** A message typed while a turn runs. `id` is echoed back on the
   * `submission` event that says what actually happened to it. */
  | { type: 'steer'; text: string; id?: string; mode?: 'steer' | 'queue' }
  /** A message typed into a sub-agent's own view. `parentId` is the sub-agent
   * row's call id; `label` and `agentId` are the row's (the client has it).
   * What happens depends on the harness's declared `subagents.steer`
   * (docs/SUBAGENTS.md): a `relay` is a visible steer to the main agent; where
   * the harness gives no way the `submission` answer says exactly why. */
  | { type: 'steer-subagent'; parentId: string; text: string; label?: string; agentId?: string; id?: string }
  | { type: 'read-subagent'; parentId: string; id: string }
  /** Send this window `subagent-rows` for every sub-agent that runs, as they grow (and for those running now). Off: stop. */
  | { type: 'watch-subagents'; on: boolean }
  /** `origin` says who asked and by which key, so the lifecycle log can answer
   *  "what stopped my agents". Optional: older clients send none. */
  | { type: 'cancel'; restoreDraft: boolean; origin?: CancelOrigin; target?: TurnSender }
  /** Enter again: the oldest queued user message goes into the running
   *  turn at its next pause. The turn is not cancelled. */
  | { type: 'send-queued' }
  /** `/agents`: list the conversation's background agents, or stop some. A stop is only done with
   *  `confirm`: without it the worker answers `needs-confirm`, naming what would stop. */
  | { type: 'agents'; action: 'list' }
  | { type: 'agents'; action: 'stop'; ids?: string[]; all?: boolean; confirm?: boolean }
  | { type: 'approval-response'; id: string; approved: boolean | 'always' }
  /** The answer to a `question-request` (cancelled when the user dismissed it). */
  | { type: 'question-response'; id: string; result: HarnessQuestionResult }
  /** A private website login requested from this conversation, including a vendor harness chat. */
  | { type: 'computer-login'; id: string; url?: string; newAccount?: true; manage?: true }
  /** A shared computer tool run in this chat's worker (the MCP server and the CLI send these). */
  /** `token`: sent without an attach, on a connection that is not a window
   * (the MCP server's one connection to its chat). Absent: from an attached client. */
  | { type: 'computer-tool'; id: string; tool: string; args: Record<string, unknown>; token?: string }
  /** The caller stopped waiting for call `id` (its own time limit, or the agent withdrew the call). The connection it
   * sent the call on stays open for its other calls, so its closing cannot say so: without this the call ran on, a
   * private prompt it held stayed open, and the finished turn waited on it for ever (computer-tool-calls.ts). */
  | { type: 'computer-tool-cancel'; id: string; token?: string }
  /** The vendor sign-in a `sign-in-request` asked for has finished, on the
   * client's own terminal. `error` when it did not sign in, with how it ended
   * (`outcome`; a client from before it is taken as `failed`). */
  | { type: 'sign-in-response'; id: string; error?: string; outcome?: SignInOutcome }
  /** This window shows the conversation a `sign-in-pending` names and will run
   * it. The first claim of a sign-in no window runs is answered with its
   * `sign-in-request`; any other is ignored. */
  | { type: 'sign-in-claim'; id: string }
  /** What a window typed into a worker-run sign-in (`sign-in-state`): a code, a key, or the number of a choice. */
  | { type: 'sign-in-input'; id: string; text: string; inputId?: string }
  /** The user cancelled a worker-run sign-in. Only this ends it before it finishes: a window leaving does not. */
  | { type: 'sign-in-cancel'; id: string }
  /** The window running a sign-in no longer shows its conversation: taken
   * down unanswered, for a window that does (or this one on its return). */
  | { type: 'sign-in-release'; id: string }
  /** The client changed what the conversation runs on (account, provider,
   * model, effort, route) outside a turn -- a slash command, a sign-in. The
   * worker re-reads state and sends every window a snapshot, so the others
   * stop showing the old one. Sent when `shownSettingsKey` changes. */
  | { type: 'refresh' }
  /** The user changed model, effort, speed, permission mode or route while a
   * turn may be running. The window has already persisted them; the worker
   * holds them for the running turn, which reads them there and not from the
   * state file. */
  | { type: 'settings-changed'; settings: LiveSettingsFields }
  /** Get ready for the conversation's route: on an agent route (the Gateway,
   * ClikCode Local) start its MCP servers and, for the Gateway, open the
   * connection and fetch its model list; on any other route stop them. */
  | { type: 'prepare' }
  /** Stop everything local this worker started for the conversation. */
  | { type: 'release' }
  | { type: 'detach' }
  /** Take a queued message back before its turn (an editor's remove, or its
   * edit, which puts the text back in the composer). One whose turn has
   * already begun is that turn now, and stays. */
  | { type: 'unqueue'; id: string }
  /** Sent by a client on a different build. The worker exits if it is idle
   * and otherwise answers `retire-declined` and exits once it is. With the
   * worker's `token` it is a question on its own: no attach, no snapshot, and
   * the asker is told `shutdown` or `retire-declined` directly. Without one
   * (an older client) it is answered only after an attach. */
  | { type: 'retire'; token?: string; /** The chat moved to another machine (session/move.ts): said so in the shutdown. */ reason?: 'moved' }
  /** With the worker's token, a question on its own (no attach): get the
   * conversation ready for its first turn -- its route's MCP servers, and on
   * a vendor route the vendor started and the thread loaded, up to the prompt
   * (turn/vendor-warm.ts). Sent for a chat that just moved here. */
  | { type: 'warm'; token: string }
  /** With the worker's token, from the guardian worker (guardian.ts): a memory
   * note for this conversation's agent, delivered as the worker's own guard's was. */
  | { type: 'resource-note'; token: string; note: string }
  /** With the worker's token, from another chat's worker (chat-finished.ts): this chat holds the Orchestrator role, and
   * another chat finished a turn. Recorded as a notification and run once no turn is running. */
  | { type: 'chat-finished'; token: string; notice: string };

/** The `attach-rejected` reason of a worker that is winding down: its window must not stay attached to it, and attaches again to its replacement. */
export const SHUTTING_DOWN_REASON = 'worker is shutting down';

/** The `shutdown` reason of a worker whose chat moved to another machine
 * (worker/client.ts retireMovedWorker): a window that hears it does not
 * start another worker for the read-only copy. */
export const MOVED_REASON = 'the chat moved to another machine';

/** One tool row of the running turn, and how much of its answer had streamed
 * when it happened -- where it sits between the answer's paragraphs. The same
 * shape a saved turn keeps its calls in (session/model.ts TurnActivity). */
export type LiveActivity = TurnActivity;

/** A thought is never a transcript row (the prompter shows only the latest
 * one, live), so a running turn keeps every activity but those. Both ends
 * count a turn's activities by this one rule. */
export function isTranscriptActivity(event: HarnessActivityEvent): boolean {
  return event.kind !== 'thinking';
}

/** The turn in flight, as far as it has got: what a window joining it needs
 * to draw it whole. `prompt` is what it was started with, so a client that
 * did not start it can show it as the pending message. `activities` and
 * `plan` are additive: a worker older than them sends text only. */
/** The ids a client sent a turn with: its `sendId`, or the `queuedTurnId` of the queued message it ran. A worker that names them sends `{}` for a turn nobody gave an id to. */
export type TurnSender = { turnId?: string; sendId?: string; queuedTurnId?: string };

export type LiveTurn = {
  text: string; waitingLabel: string; prompt?: string;
  /** The live turn is the vendor's own background work (see waiting-start). */
  vendorWork?: true;
  /** Who sent the turn (see waiting-start `turn`). */
  turn?: TurnSender;
  /** The turn can take a message into itself (it has a steering port): Enter again on a waiting message can put it in. */
  steerable?: true;
  activities?: LiveActivity[]; plan?: PlanEntry[];
  /** The rest of what an attached window has drawn (additive): the thought
   * being had, the turn's settled thoughts / plan / notices / approval
   * outcomes in their own order (TurnMark, placed like a call), the turn's
   * latest phase, and its usage so far. A thought is not an activity, so
   * `activities` never carries one -- a window that took only that lost its
   * reasoning at every mid-turn snapshot. */
  thought?: LiveThought; marks?: TurnMark[]; phase?: string; usage?: TurnUsage;
  /** Background agents the vendor says are still running (standard section
   * 10); `background` is the same by kind, with workflows and the terminals
   * that are a footer indicator. */
  pendingBackground?: number;
  background?: BackgroundWork;
  /** Where in the answer the turn's plan row began (its mark's
   * `responseOffset`), for a window that reads `plan` and not `marks`. */
  planOffset?: number;
};

/** The thought being had, as a joining window continues it. `text` is its
 * newest words; `startedAt` (epoch ms, the worker's clock) lets the window
 * settle it with the duration the attached ones show. */
export type LiveThought = { id?: string; text: string; heading?: string; seq: number; responseOffset: number; startedAt: number };

/** What the worker tells an attached client. `snapshot` is always the first
 * event after `attach` answers -- the full session to paint, and, when a
 * turn is already running, what has streamed of it so far -- so a client is
 * never in the position of reconstructing "what's already on screen" from
 * persisted history the way reseedTranscript used to; it is simply told. */
export type WorkerEvent =
  /** What a running sub-agent has said and done, as it grows (to a window that asked with `watch-subagents`): the rows from index
   * `from` on replace the rows the window holds for `parentId` (the call that started the sub-agent). `running: false` is the last. */
  | { type: 'subagent-rows'; parentId: string; from: number; rows: import('../harness/subagent-read.js').SubAgentRow[]; running: boolean }
  | { type: 'subagent'; id: string; rows: import('../harness/subagent-read.js').SubAgentRow[]; steer: 'relay' | 'direct' | 'none' }
  | { type: 'attach-rejected'; reason: string }
  | { type: 'computer-login-result'; id: string; ok: boolean; message: string }
  | { type: 'computer-login-started'; id: string }
  | { type: 'computer-tool-started'; id: string }
  /** Still working, and why (a prompt waiting on a person): each one restarts the caller's silent-call limit. */
  | { type: 'computer-tool-progress'; id: string; note: string }
  | { type: 'computer-tool-result'; id: string; ok: boolean; output: string }
  | { type: 'retire-declined'; reason: string }
  /** `live` is present exactly while a turn runs: a snapshot without it says
   * nothing is running, including the one that closes a turn. */
  /** `stopped`: the snapshot that closes a stopped turn (see waiting-stop). */
  /** `saved`: sent to a window that `readsSaved`. `session` then has no
   * `messages`; `saved.count` is how many the worker saw, so the window reads
   * exactly that many from the transcript and nothing newer. When `saved.end`
   * is less than `count` the log holds only the first `end` of them (the rest
   * were folded in memory before their write landed): `session.messages` is
   * then just the `count - end` that follow, and the window reads the first
   * `end` and appends those. */
  /** `pending`: an approval or question the turn waits on, in this snapshot itself (sent to a window that attaches, which is also re-sent
   * each as its own event, reofferPending): a window that takes the snapshot as the whole truth has them with it, not a moment after. */
  | { type: 'snapshot'; session: HarnessSession; account?: string; live?: LiveTurn; background?: BackgroundWork; stopped?: true; saved?: { count: number; gen?: string; end?: number }; pending?: Array<Extract<WorkerEvent, { type: 'approval-request' | 'question-request' }>> }
  | { type: 'delta'; text: string; mode: 'append' | 'replace' }
  | { type: 'activity'; event: HarnessActivityEvent }
  /** A line of the turn's own transcript that is not a tool call: an account
   * switch, a model substitution, an answer cut off at its limit. It was
   * sent as a thought, which a window shows only until the next one. */
  | { type: 'note'; message: string; seq?: number; responseOffset?: number }
  /** The answer to an `agents` command. `text` is ready to show. */
  | { type: 'agents'; outcome: 'listed' | 'needs-confirm' | 'stopped' | 'none'; running: AgentSummary[]; stopped?: string[]; text: string }
  | { type: 'phase'; message: string }
  /** `seq`/`responseOffset`: where the plan row began (it updates in place). */
  | { type: 'plan'; entries: readonly PlanEntry[]; seq?: number; responseOffset?: number }
  | { type: 'usage'; usage: TurnUsage }
  /** Background work the vendor says is still running, as a level (0 =
   * none): the turn ends on `Waiting for N background agents`. `pending` is
   * the agents (what older windows read); `work` is every kind. */
  | { type: 'background'; pending: number; work?: BackgroundWork }
  | { type: 'approval-request'; id: string; title: string; detail?: string; preview?: ApprovalPreview; rule?: string; callId?: string; seq?: number; responseOffset?: number }
  /** A harness asks the user a question (options, several questions, free
   * text); answered with `question-response`. */
  | { type: 'question-request'; id: string; request: HarnessQuestionRequest; seq?: number; responseOffset?: number }
  /** An approval or question is no longer wanted (the vendor withdrew it, or
   * the turn ended): every window closes its prompt. */
  /** `outcome`/`label`: the user decided it -- the settled row the request
   * becomes where it was asked (TurnMark `outcome`). Absent when it was
   * withdrawn or the turn ended under it. `callId`: the call the request was
   * about (as on `approval-request`), so a window that never saw the request
   * settles that call's row with the decision. */
  | { type: 'request-closed'; id: string; outcome?: 'approved' | 'denied' | 'answered'; label?: string; callId?: string }
  /** A turn has started. `prompt` (additive) is its text: a client that did
   * not send it -- another window's turn, or one the worker started itself
   * for a finished background shell -- follows it from here to waiting-stop
   * and shows the prompt as the pending message. */
  | { type: 'waiting-start'; message: string; prompt?: string;
      /** Who sent the turn, by the ids it was sent with: a client tells its own turn from another with the same words by these, never by the text. Absent from a worker that does not name them (a client then falls back on the text) and from vendor background work. */
      turn?: TurnSender;
      /** The turn is the vendor's own background work, not one ClikCode started. */
      vendorWork?: true }
  /** The turn is over. `stopped`: it was stopped (Esc or Ctrl+C in any
   * window), so every window ends it as stopped, not finished. */
  | { type: 'waiting-stop'; turn?: TurnSender; stopped?: true;
      /** What ended is the vendor's own background work (see waiting-start), not a turn a client sent. */
      vendorWork?: true }
  /** A Stop was accepted (a turn is being aborted, or one about to start
   * will be): the one source of a client's "stopping". Ended by waiting-stop
   * or `stop-done`. */
  /** The vendor said something with no turn open: the worker has appended it to
   * the conversation (a snapshot follows with it in the transcript) and tells
   * every window, as it said it. */
  | { type: 'out-of-turn'; kind: 'message' | 'thought'; text: string; mode: 'append' | 'replace' }
  | { type: 'stopping'; restoreDraft?: true }
  /** The running turn gained or lost a way to take a message into itself. */
  | { type: 'steerable'; value: boolean }
  /** A Stop that has nothing left to end: `nothing` when there was no turn
   * and no submit in flight to stop, else the vendor's background work it
   * stopped. Clients clear "stopping" on it. */
  | { type: 'stop-done'; nothing?: true }
  /** A `submit` the worker could not take on (it failed before a turn began).
   * The submitting client drops the prompt it echoed. Always followed by
   * `waiting-stop`. With `retry` the worker is going away (replaced by a newer build, moved): the prompt was not started and the sender sends
   * it again to the worker that replaces this one; no `turn-error` or `waiting-stop` follows. */
  | { type: 'submit-rejected'; message: string; retry?: true; sendId?: string; queuedTurnId?: string }
  /** A turn needs the vendor signed in. The worker has no terminal to run a
   * sign-in on, so ONE client runs it on its own and answers with
   * `sign-in-response`; the worker then retries the turn. Sent only to the
   * window that runs it: the turn's sender, or the first to claim it. */
  | ({ type: 'sign-in-request'; id: string } & SignInRequest)
  /** To every window attached: the conversation waits on a sign-in. A window
   * showing it claims it (`sign-in-claim`); one showing another keeps the id,
   * to claim it when it opens this conversation. `request-closed` ends it. */
  | { type: 'sign-in-pending'; id: string; name: string }
  /** A sign-in the WORKER runs (it outlives any window's call): its link, code and question as they stand, sent on every change and to
   * a window that attaches meanwhile. Ended by `request-closed`. Sent only to windows that attached with `signInStates`. */
  | { type: 'sign-in-input-accepted'; id: string; inputId: string }
  | { type: 'sign-in-state'; id: string; name: string; state: 'starting' | 'installing' | 'awaiting-user' | 'awaiting-input' | 'connected' | 'failed' | 'timeout';
      verificationUrl?: string; userCode?: string; prompt?: string; inputId?: string; choices?: string[]; secret?: boolean; acceptsInput?: boolean; error?: string;
      /** Its final state (connected/failed/timeout) only: how it ended, and with `failed` the typed reason (LoginView). */
      outcome?: 'signed-in' | 'failed' | 'cancelled'; reason?: string }
  /** The turn is parked waiting for a sign-in (`pending: true`, sent to every window, and to one attaching meanwhile) or no longer is
   * (`pending: false`). For a surface that shows "needs sign-in" without running it. With `pending: false`, `outcome` says how it
   * ended and `reason` (a typed reason, never vendor text) why it failed -- for a worker-run sign-in, its final state. */
  | { type: 'needs-sign-in'; id: string; pending: boolean; name: string; provider?: string; harness?: string; outcome?: 'signed-in' | 'failed' | 'cancelled'; reason?: string }
  /** `said`: the turn's own note already carries the failure's line. */
  | { type: 'turn-error'; message: string; said?: true; reason?: 'not-signed-in'; provider?: string; harness?: string; name?: string }
  /** A cancelled turn that produced nothing worth keeping is discarded
   * outright (see worker-turn.ts's runTurn) -- but the words the user
   * actually typed are still theirs, so the client's own composer gets them
   * back rather than losing them entirely. Sent only when the client's
   * `cancel` asked for it (restoreDraft: true) and there truly was nothing
   * to preserve as an interrupted turn instead. Also: messages held to go into
   * a turn that stopped or failed before they went in, to the window that sent them. */
  | { type: 'restore-draft'; text: string;
      /** The ids of the messages it carries (the `id` they were sent with: a `steer`'s, a submit's `sendId`), oldest first. It is sent to
       * the window that sent them, or a surface of its kind when that one is gone (worker/returned-drafts.ts): a surface that keeps its
       * own ids (the ClikDeploy canvas) takes back only those, so another's words never land in its composer. */
      ids?: string[] }
  /** What happened to a message typed during a turn -- the worker's answer,
   * not the client's guess. The client used to assume "queued" for every one
   * and never learn otherwise, so a message steered straight into the answer
   * said "queued for next turn" for the rest of the turn. */
  | { type: 'submission'; id: string; disposition: 'steered' | 'queued' | 'command' | 'error'; message?: string;
    /** For a `command` (ClikCode's own line, never the model's): at once (`applied`) or at the turn boundary (`later`). */
    commandOutcome?: 'applied' | 'later';
    /** Where a steered message was placed (its acknowledgement's order). */
    seq?: number; responseOffset?: number }
  /** The worker is exiting (idle timeout, explicit stop, an unrecoverable
   * error) -- told, not just disconnected, so a client can say why instead
   * of a bare "connection closed". */
  | { type: 'shutdown'; reason: string }
  /** The conversation's queued turns changed (a message queued behind a
   * running turn, a background-shell notification recorded). An idle client
   * re-reads them from state and runs the one at the head; it no longer only
   * notices at its next prompt. Additive: a client that ignores it runs the
   * queue at its next prompt as before. */
  | { type: 'queue-changed' }
  /** Answer to a `submit` that arrived while another turn was running, sent
   * to the submitting client only: nothing runs two turns at once, so the
   * message was queued (`queuedTurnId`) and runs after the current one. */
  | { type: 'submit-queued'; queuedTurnId: string }
  /** Answer to `unqueue`, sent to the asking client only. `removed`: it left
   * the queue; `running`: it is the turn running now; `gone`: it was no
   * longer queued (already run or taken back); `error`: the state could not
   * be read or written, and it is still queued. */
  | { type: 'unqueued'; id: string; outcome: TakeBackOutcome; message?: string };

/** What a window shows of a conversation's settings. A client that sees it
 * change between two reads of state sends `refresh`. */
export function shownSettingsKey(session: Pick<HarnessSession, 'id' | 'route' | 'accountId' | 'provider' | 'model' | 'effort' | 'nativeHarness'>): string {
  return [session.id, session.route, session.accountId, session.provider, session.model, session.effort, session.nativeHarness].join('|');
}

const FRAME_SEPARATOR = '\n';

export function encodeFrame(message: ClientCommand | WorkerEvent): string {
  return `${JSON.stringify(message)}${FRAME_SEPARATOR}`;
}

/** One connection's incoming frames. Bytes are decoded as a stream, so a
 * character split across two chunks arrives whole, and only each new chunk
 * is searched for frame ends (json-lines.ts LineBuffer) -- a snapshot of a
 * long conversation arrives in many chunks, and re-splitting everything held
 * on each one cost the square of its size. Unparseable frames are dropped
 * rather than thrown -- one corrupt line must not take the whole connection
 * down when every frame around it is fine. */
export class FrameDecoder {
  private readonly text = new StringDecoder('utf8');
  private readonly lines = new LineBuffer();

  /** The messages this chunk completed, in order. */
  push(chunk: Buffer | string): unknown[] {
    const messages: unknown[] = [];
    for (const frame of this.lines.push(typeof chunk === 'string' ? chunk : this.text.write(chunk))) {
      if (!frame) continue;
      try { messages.push(JSON.parse(frame)); } catch (error) { /* one corrupt frame does not sink the connection */ swallowed('worker/protocol', error); }
    }
    return messages;
  }
}
