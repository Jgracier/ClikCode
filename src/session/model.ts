/** What a session and the state file around it are: the conversation, the
 * harness and account it is attached to, and the defaults it inherits. */

import type { BackgroundWork } from '../harness/protocol/background-agents.js';
import type { AiHarnessAccount, AiHarnessPermissionMode, AiHarnessRoute } from '../harness/definition.js';
import type { ShellNote } from '../commands/ai/shell-run.js';
import type { ConversationSummary, PreviousNativeThread } from './conversation-summary.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import type { AccountMoveReason } from '../turn/failover.js';

/** One tool call of a turn: the harness's own event, merged frame by frame
 * into one record per call (activity-view.ts mergeActivity), and how much of
 * the message's text had been written when it began -- where it sits between
 * the paragraphs. The running turn keeps them in `pendingTurn.activities`;
 * the turn's assistant message keeps them once it has ended, so a reopened
 * chat draws every call where it happened. Bounded by size, not by count
 * (turn/turn-activities.ts). */
export type TurnActivity = { event: HarnessActivityEvent; responseOffset: number };

/** What a turn kept besides its tool calls, in its own order (standard 4, 7,
 * 8, 11): a settled thought, the plan, a notice, the outcome of an approval
 * or question. Placed like a call -- `responseOffset` into the answer text
 * when the row began, then `seq`, the worker's order of first sight -- so a
 * reopened chat draws every one where it appeared live. Kept beside
 * `activities` (never inside it), so a reader that does not know them is
 * unaffected. Bounded (turn/turn-marks.ts). */
export type TurnMark = { id: string; seq: number; responseOffset: number } & (
  /** `heading`: the model's own `**heading**` when it wrote one. `text` is
   * capped; the heading and the duration are not optional. */
  | { kind: 'thought'; durationMs: number; heading?: string; text?: string }
  /** Updated in place: one per turn, kept after every step is done. */
  | { kind: 'plan'; entries: Array<{ content: string; status?: string; priority?: string }> }
  | { kind: 'notice'; message: string }
  /** `callId`: the vendor's id of the call the decision was about, where it
   * named one -- replay settles that call's row with the decision instead of
   * drawing a second row (standard section 8). Absent on a mark saved before
   * it was kept, and where the vendor reports no call. */
  | { kind: 'outcome'; outcome: 'approved' | 'denied' | 'answered'; label: string; callId?: string }
);

/** The thought being had when the journal was last written: settled into a
 * `thought` mark when the turn goes on or is stopped. */
export type OpenThought = { id?: string; text: string; heading?: string; seq: number; responseOffset: number; startedAtMs: number };

/** A message of the conversation. `activities` only on an assistant message,
 * with `responseOffset` into this message's `content`; absent on anything
 * saved before they were kept (and on turns that called nothing).
 * `attachments` only on a user message: the files sent with it, by path
 * (`content` is only what was typed), so a provider taking the conversation
 * over later still learns what an earlier request was about. */
export type TranscriptMessage = {
  /** Durable identity of the turn that produced this row. */
  turnId?: string;
  role: 'user' | 'assistant'; content: string; activities?: TurnActivity[]; attachments?: string[];
  /** On an assistant message: its thoughts, plan, notices and approval
   * outcomes, offsets into `content` like `activities`. */
  marks?: TurnMark[];
  /** On a user message that was a steer: the worker's order of its
   * acknowledgement (HarnessActivityEvent.seq). */
  seq?: number;
  /** The steer this user message was, when it was typed into a running turn.
   *  The live copy and this one are the same message, matched by this id. */
  id?: string;
  /** On the request of a compaction ClikCode ran (turn/compaction.ts): the notice drawn in its
   * place ("Compacted"), so the vendor's command never shows as the user's request. */
  automatic?: string;
  /** Whose turn a message was: an answer is stamped when its turn is
   * committed (checkpoint.ts sessionTranscriptMessages), every message when
   * the conversation moves to another provider (leaveProvider). The
   * session's own harness says only who answers NEXT; an unstamped message
   * is that harness's. */
  origin?: MessageOrigin;
  /** On the answer a turn ended on: how long the turn took, and whether it
   * was stopped. The turn's closing line ("Worked for 12s", "Stopped")
   * is drawn from this, so it is there however the conversation is
   * opened again -- not only in the window that watched the turn end.
   * `usage` is what the turn reported it spent, when it reported any: the
   * closing line adds tokens and cost from it. */
  /** `pendingBackground`: background agents the vendor said were still
   * running when the turn ended (standard section 10); absent is none.
   * `background` is the same by kind (agents and workflows; a background
   * terminal is never part of the end line). */
  turnEnd?: { ms: number; stopped?: true; usage?: TurnUsage; pendingBackground?: number; background?: BackgroundWork };
  /** On the answer a turn ended on: the account it moved to on the way,
   * from which, and why (turn/failover.ts accountSwitchLine). */
  accountSwitch?: AccountSwitch;
};

/** A turn moved to another account of the same provider (turn/account-routing.ts). */
export type AccountSwitch = { from: string; to: string; reason: AccountMoveReason };

/** The harness (or, for ClikCode's own agent, the route) and model that
 * produced a message. */
export interface MessageOrigin { harness?: string; route: AiHarnessRoute; provider: string | null; model: string | null }

export interface HarnessSession {
  id: string;
  /** Stable ClikCode conversation root, shared by its forks. */
  conversationId?: string;
  /** The session this one was forked from (/fork, /compact), or -- in
   * conversations from before provider switches happened in place -- the
   * branch a switch was made from. */
  parentSessionId?: string;
  /** Made by /fork or /compact: a chat of its own beside the conversation's
   * history, not a piece of it. Set when the fork is made, and on a fork from
   * before the marker existed the first time it is read. */
  fork?: true;
  route: AiHarnessRoute;
  accountId: string | null;
  provider: string | null;
  model: string | null;
  /** The model this conversation last used on each route it has left (session/route-models.ts). */
  routeModels?: Record<string, string | null>;
  /** Gateway only: the account-private platform agent chosen in /model.
   * UI state until a separate durable-agent execution path exists. */
  gatewayAgentId?: string;
  /** The private Gateway DM this session uses for the chosen agent. */
  gatewayAgentThreadId?: string;
  /** The chosen agent's display name, for the footer (set when chosen and by each turn). */
  gatewayAgentName?: string;
  effort: string;
  permissionMode?: AiHarnessPermissionMode;
  /** ClikCode's own agent: whether its shell commands run in the OS sandbox
   * (agent/sandbox.ts, /sandbox). Absent = on (`workspace`); only an explicit
   * `off` turns it off. Read it through sessionSandboxMode. */
  sandbox?: 'off' | 'workspace';
  /** ClikDeploy Gateway only: `fast` asks to be served by the fastest
   * measured provider of the model rather than the cheapest (/fast). */
  speed?: 'fast';
  /** ClikDeploy Gateway, super admin only: the one funded source (provider id) that serves this chat's model, chosen after the model
   * in /model. Absent = the Gateway routes. A different model clears it: a source is a choice about one model. */
  source?: string;
  /** ClikCode's own agent: plan mode -- research only, no edits or commands,
   * until the user approves the plan it proposes (exit_plan_mode), which turns
   * it off. Absent = off. Vendor harnesses keep theirs in harnessOptions. */
  planMode?: boolean;
  /** The roles it holds (session/roles.ts): optional behaviours, any number; absent or empty = a regular chat. */
  roles?: string[];
  name?: string;
  /** Who named it. `user` is a /rename and is never overwritten; `provider` is
   * the harness's own title; `message` is the user's first message, which gives
   * way to a vendor title. A name with no source is a legacy one. */
  nameSource?: 'user' | 'provider' | 'message';
  createdAt: string;
  updatedAt: string;
  /** A closed chat is retained for history but is never reopened implicitly. */
  status: 'active' | 'closed' | 'archived';
  closedAt?: string;
  /** Native agent identity, owned by the selected vendor CLI and never sent to Gateway. */
  nativeHarness?: string;
  /**
   * Set only by an explicit Gateway selection (newGatewayConversation) --
   * never by aiSessionOpenDefault's own default-session-creation path, which
   * silently carries `route`/`provider`/`accountId` forward from whatever
   * session came before even when the user has configured nothing yet.
   * Mirrors nativeHarness's role as an "explicit choice happened" signal for
   * the one route (Gateway) that doesn't otherwise have one.
   */
  gatewayConfirmed?: true;
  nativeSessionId?: string;
  /** A resumable thread parked when this conversation leaves a harness.
   * `through` counts transcript messages that thread already knew. On return,
   * only later messages are carried into it. A missing or invalid thread is
   * discarded and rebuilt from the canonical transcript. */
  nativeThreads?: Record<string, {
    id: string;
    accountId?: string;
    transport?: 'acp' | 'structured-cli' | 'text-cli';
    workspace?: string;
    through: number;
    anchor?: string;
  }>;
  /** The transport that owns nativeSessionId. A thread stays on its transport
   * so an ACP id is never passed to a one-shot CLI, or vice versa. */
  nativeTransport?: 'acp' | 'structured-cli' | 'text-cli';
  /** `nativeSessionId` was minted by ClikCode (structured-CLI `idKind: 'uuid'`)
   * and the vendor process has not yet confirmed it exists. While set, a retry
   * re-creates with the same id instead of resuming a session that never was. */
  nativeSessionPreallocated?: true;
  /** `harness:model` pairs whose turn here came back through a route that
   * keeps no history (OpenClaw answering `anthropic/*` through the `claude`
   * program). The model's name does not say so -- only the result does -- so
   * it is remembered: the next turn carries the conversation itself instead
   * of resuming a thread the provider never saw. */
  statelessRoutes?: string[];
  /** The account whose profile holds `nativeSessionId`'s files. A vendor
   * reads a thread only from the profile it was written in, so this -- not
   * `accountId`, which the user changes at any moment, from any process --
   * says where the thread is and whether it has to move before a turn runs
   * (session/carry.ts reconcileNativeThread). Absent on a conversation from
   * before it was kept; the first turn finds the thread and stamps it. */
  nativeThreadAccountId?: string;
  /** How many of the conversation's turns ClikCode's own agent has in its
   * memory (`sessions/<id>/harness.jsonl`). The agent only remembers what
   * it ran itself, so turns that ran elsewhere -- before the conversation
   * moved onto the Gateway or ClikCode Local, or while it was on another
   * provider -- are written into that memory before its next model call
   * (turn/agent-history.ts). */
  agentThreadTurns?: number;
  /** The conversation's summary, from whichever harness compacted it: the
   * next provider gets it in place of the turns it covers
   * (session/conversation-summary.ts). */
  summary?: ConversationSummary;
  /** The vendor thread the conversation had before it moved to another
   * provider: a summary that vendor wrote is read from it. */
  previousNativeThread?: PreviousNativeThread;
  nativeStartedAt?: string;
  /** Every vendor thread this conversation has used and let go of (a
   * switch, a new account, a thread the vendor lost), as `<harness>:<id>`.
   * They are ClikCode's own, so another CLI's history never lists them as
   * chats to adopt (session/discovery/owned.ts). */
  ownedThreads?: string[];
  workspace?: string;
  /** Latest token/context reading reported by the transport for this chat. */
  lastUsage?: TurnUsage & { at: string };
  /** The conversation's latest compaction (turn/compaction.ts). */
  compaction?: import('../turn/compaction.js').CompactionRecord;
  /** What the context would read under the vendor's default compaction (turn/context-shadow.ts). */
  contextShadow?: import('../turn/context-shadow.js').ContextShadow;
  /** Files this conversation has read and not changed since, newest last: a read of one again is a
   *  context auto-tune signal (turn/context-signals.ts). */
  readFiles?: string[];
  /** The vendor thread was started from a record that did not carry the conversation whole: the
   * messages before this one reached it fitted or not at all (turn/compaction.ts recallBoundary). */
  recallFrom?: number;
  /** What the harness said about itself on its own stream, rather than what it
   * was asked for. `model` is the model it actually ran -- a session set to
   * `automatic`, or one whose vendor silently substituted, showed the request
   * and not the answer. `permissionMode` is the mode it applied. */
  reported?: { at: string; model?: string; modelSelection?: string; permissionMode?: string };
  messages?: TranscriptMessage[];
  /** Last thing asked, for the conversation list. Written when the transcript
   * changes, so the list does not open the transcript. */
  listPreview?: string;
  /** How many messages the transcript holds. Same purpose as `listPreview`. */
  listMessageCount?: number;
  /** Set once the transcript has been summarized onto this row. Distinguishes
   * "not looked at yet" from "looked at, and it was empty". */
  listChecked?: boolean;
  /** Crash-safe turn journal. It remains separate until completion so a
   * provider retry cannot accidentally submit the same user prompt twice. */
  pendingTurn?: {
    turnId?: string;
    messageId?: string;
    prompt: string;
    /** What the turn is waiting on while it makes no output by design: a private model finding a server or loading ('finding a server', 'starting model'). Gone with the first output. */
    waitingOn?: string;
    /** Read only, from a turn an older build journaled before it was interrupted (TranscriptMessage.automatic). */
    automatic?: string;
    /** The files attached to this request (`attachments` when it began). */
    attachments?: string[];
    response?: string;
    /** The turn's tool calls so far, offsets into `response`. Journals
     * written before this held one-line strings ("completed Bash"); read
     * them through readTurnActivities, never directly. */
    activities?: TurnActivity[];
    /** Additional user instructions accepted by a provider's active-turn
     * steering protocol. They are part of this turn, not future prompts. */
    steers?: Array<{ text: string; submittedAt: string; responseOffset?: number; id?: string; seq?: number }>;
    /** The turn's thoughts, plan, notices and approval outcomes so far,
     * offsets into `response` (TurnMark). Absent on journals written before. */
    marks?: TurnMark[];
    /** The thought being had right now, so a turn stopped mid-thought still
     * keeps it (checkpoint.ts stopPendingCalls). */
    thought?: OpenThought;
    startedAt: string;
    updatedAt: string;
    outputStarted: boolean;
    /** The worker ended this attempt with an error. Keep its partial work
     * for a later continuation, but do not show it as a live turn. */
    failedAt?: string;
    /** Sub-agents this turn has running, so another terminal's conversation
     * list can show them. Part of the journal, so it ends with the turn. */
    subagents?: Array<{ id: string; label: string; startedAt: string; step?: string; stepAt?: string }>;
    /** The account this turn moved to, carried onto its answer at the end. */
    accountSwitch?: AccountSwitch;
    /** Background agents the vendor says are still running: carried onto
     * the answer's `turnEnd` when the turn ends (`background`: the same,
     * with workflows). */
    pendingBackground?: number;
    background?: BackgroundWork;
  };
  /** User messages submitted while a provider without active steering was
   * running. Persisted independently so process exit cannot discard them. */
  queuedTurns?: Array<{
    id: string; text: string; submittedAt: string; kind?: 'command' | 'notification';
    /** Recovery for an interrupted vendor agent remains actionable after a worker restart. */
    durable?: boolean;
    /** To go into the running turn, not wait for the next: when the vendor can take it without
     * interrupting anything, or at its next opening. Cleared by nothing -- a turn that ends first
     * simply runs it as the next turn. */
    steer?: boolean;
  }>;
  /** The user pressed Stop on a turn: whatever is queued behind it, and whatever the conversation owes itself later (a background shell
   * that finished, a wakeup), is held, not run, until a turn is started by the user (a message of their own, or running a queued one).
   * Saved with the conversation so a worker that replaces the one that heard the Stop holds it too. Set when the stopped turn ends
   * (worker-io.ts holdQueue); cleared where a turn begins (turn/checkpoint.ts beginPendingTurn). */
  queueHeld?: true;
  /** Why what is queued is not running: its provider's usage, or a model that refused the last turn (session/queue-wait.ts). */
  queueWait?: import('./queue-wait.js').QueueWait;
  /** A turn that ran out of usage everywhere, parked until the provider's
   * quota resets ("Wait for reset"); the worker sends it then. */
  resumeAt?: import('../turn/usage-exhausted.js').ResumeAt;
  attachments?: string[];
  /** Output the user's `!<command>` runs produced between turns. Injected into
   * the next turn the way attachments are (see shellContextBlock and
   * turn/session-turn.ts), then cleared at the same sites as `attachments`. Kept separate
   * from `messages` so a resumed native-harness thread -- which never replays
   * ClikCode's own transcript -- still learns what the shell printed. */
  shellNotes?: ShellNote[];
  /** Provider-native values validated against the selected harness manifest. */
  harnessOptions?: Record<string, unknown>;
  /** The plan (todo list) the provider last published, and when. Kept so a
   * provider taking the conversation over learns what was still open. */
  plan?: { entries: Array<{ content: string; status?: string; priority?: string }>; at: string };
  /** A branch from before provider switches happened in place, whose whole
   * history the named session carries on (its turns
   * the other lacked were merged into it first). Kept, never listed. */
  foldedInto?: string;
  /** The chat went on on another machine (/machine, the editor's machine
   * chip): this copy is read-only, and opening it offers the moved one
   * (session/move.ts). One live copy, always. */
  movedTo?: ChatMovedTo;
  /** Imported from another machine: what the agent is told, unseen, with the
   * first turn here -- that files and processes from before are on the other
   * machine. Never in the transcript; cleared when that turn completes. */
  moveNote?: string;
}

/** Where a moved chat went: the machine by name as the mover knew it (and
 * its installation id, which other clients find it by), and its id there. */
export interface ChatMovedTo { machine: string; installationId?: string; sessionId: string; at: string }

export interface HarnessDefaultSettings {
  effort: string;
  permissionMode: AiHarnessPermissionMode;
  /** Global only: what a message typed mid-turn does (`/send`,
   *  turn/send-mode.ts). Absent means steer. */
  sendMode?: 'steer' | 'queue';
  /** Global only: the context, in tokens, at which ClikCode compacts a conversation, `off` to
   *  leave it to the vendor, or `auto` (absent too) to tune it per model (`/compact`,
   *  turn/compaction.ts compactSetting, turn/context-tune.ts). */
  compactAt?: number | 'auto' | 'off';
}

export interface HarnessState {
  version: number;
  installationId: string;
  /** Bearer secret for the loopback protocol; never rendered by CLI commands or HTTP responses. */
  localApiToken: string;
  /** Device-authentication keypair, never a provider credential. Private half stays local. */
  devicePrivateKeyPem: string;
  devicePublicKey: Record<string, unknown>;
  accounts: AiHarnessAccount[];
  sessions: HarnessSession[];
  /** `model` is OPTIONAL on purpose. It used to be required, which forced
   *  every writer to invent a value when it did not know one --
   *  'provider-default', 'platform' -- and those fake ids then flowed into
   *  usage rollups as if a model by that name had served the request. An
   *  absent model is a fact; a fabricated one corrupts the accounting. */
  invocations: Array<{ turnId?: string; id: string; accountId: string; provider: string; model?: string; at: string; kind?: 'maintenance'; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; totalTokens?: number; costUsd?: number; costBreakdown?: { meteredUsd?: number; gpuUsd?: number }; credits?: number; sessionId?: string; latencyMs: number; contextProfile?: string; stopReason?: 'stopped' | 'error'; contextCalls?: number; contextSum?: number; shadowSum?: number }>;
  /** Applies to every provider unless a providerSettings entry overrides it. */
  globalSettings: HarnessDefaultSettings;
  /** Keyed by AiLocalHarnessDefinition.provider; only the fields a user has set. */
  providerSettings: Record<string, Partial<HarnessDefaultSettings & { model: string }>>;
}
