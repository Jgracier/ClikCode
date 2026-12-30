/** Durable, provider-neutral representation of a turn that has started but
 * has not reached a successful provider completion yet. */

import { currentTurnId, currentMessageId } from '../runtime/turn-latency.js';
import { lifecycle } from '../runtime/lifecycle-log.js';
import { withoutRecapLine } from '../harness/protocol/recap-line.js';
import { resetUserWait, userWaitedMs } from './user-wait.js';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import { commandIsReadOnly } from '../agent/command-classifier.js';
import { isAgentToolName } from '../harness/protocol/tools.js';
import type { HarnessSession, MessageOrigin, OpenThought, TurnMark } from '../session/model.js';
import { LEGACY_INTERRUPTED_TURN_REQUEST, normalizeImportedTranscript } from './failover-prompt.js';
import { orderMarks } from '../harness/protocol/activity-view.js';
import { activitiesBetween, marksBetween, readTurnActivities, recordTurnActivity, runningTurnActivity, settleOpenActivities, stopOpenActivities } from './turn-activities.js';
import { readTurnMarks, settledThought, upsertMark } from './turn-marks.js';
import { steerTextOffset } from './steer-place.js';

type Message = NonNullable<HarnessSession['messages']>[number];

/** The persisted pending turn plus the replay hints this module records. The
 * extra fields are optional and JSON-serializable, so they ride along in the
 * same session state without a schema change. */
export type PendingTurnWithHints = NonNullable<HarnessSession['pendingTurn']> & {
  /** Files the interrupted turn is known to have started changing. */
  touchedFiles?: string[];
  /** Sticky: some recorded activity may have changed the workspace. Kept
   * separately because `activities` may have dropped its oldest calls to
   * stay within its size (turn-activities.ts). */
  mutatingActivity?: boolean;
};

const MAX_TOUCHED_FILES = 40;

const READ_ONLY_TOOL = /^(?:read|view|open|cat|ls|list(?:_?(?:dir|directory|files))?|glob|grep|search|find|fetch|web_?(?:fetch|search)|(?:notebook|file)_?read|read_?(?:file|many_files|notebook)|codebase_?search|semantic_?search|todo_?(?:read|write)|update_?(?:todos?|plan)|think|toolsearch|get_\w+|describe_\w+|lsp\w*)$/i;
const CODE_CHANGE_TOOL = /^(?:edit|multi_?edit|write|create|patch|apply_?patch|str_?replace\w*|replace|notebook_?edit|(?:edit|write|create|delete|update|replace_in)_?file|delete|remove|rename|move)$/i;
/** A tool row as formatToolRow writes it (harness/protocol/tools.ts): a verb
 * and its target, `$ command`, or `server › tool args`. */
const TOOL_ROW = /^(Read|List|Grep|Glob|Search|Fetch|Web search|Edit|Write|Agent) ([\s\S]+)$/;
const MUTATING_ROW = /^(?:Edit|Write|Agent)$/;
const MCP_ROW = /^\S+ › ([\w.-]+)/;

/** Whether an activity label describes something that cannot have changed the
 * workspace. Deliberately conservative: anything unrecognised is NOT read-only,
 * because the cost of a wrong "safe" is silently re-running edits. */
export function activityLabelIsReadOnly(label: string): boolean {
  const text = label.trim();
  if (!text) return true;
  if (text.startsWith('$ ')) return commandIsReadOnly(text.slice(2));
  const row = TOOL_ROW.exec(text);
  if (row) return !MUTATING_ROW.test(row[1]!);
  const mcp = MCP_ROW.exec(text);
  if (mcp) return READ_ONLY_TOOL.test(mcp[1]!) && !CODE_CHANGE_TOOL.test(mcp[1]!);
  // Rows recorded before the shared format: `name(detail)`.
  const call = /^([\w.:-]+)\(([\s\S]*)\)$/.exec(text);
  const name = (call?.[1] ?? text).replace(/^mcp__\w+?__|^\w+__/, '');
  if (/^(?:bash|shell|sh|exec|execute|run|terminal|command|run_?(?:shell_?)?command|run_?terminal_?cmd|execute_?command|developer__shell)$/i.test(call?.[1] ?? '') || /shell$/i.test(call?.[1] ?? '')) {
    return commandIsReadOnly(call?.[2] ?? '');
  }
  if (call || /^[\w.:-]+$/.test(text)) return READ_ONLY_TOOL.test(name) && !CODE_CHANGE_TOOL.test(name);
  // A bare command line (older Codex rows were the command itself).
  return commandIsReadOnly(text);
}

/** Files an activity is changing, when its label or diff says so. */
export function touchedFilesFromActivity(event: HarnessActivityEvent): string[] {
  const text = event.label.trim();
  const row = TOOL_ROW.exec(text);
  if (row && /^(?:Edit|Write)$/.test(row[1]!)) {
    // `Edit a.ts (3 changes)`, `Edit a.ts, b.ts +2 more`: the paths only.
    return row[2]!.replace(/ \([^)]*\)$/, '').replace(/ \+\d+ more$/, '').split(', ').map((file) => file.trim()).filter(Boolean);
  }
  const call = /^([\w.:-]+)\(([\s\S]*)\)$/.exec(text);
  if (!call) return [];
  const name = call[1]!.replace(/^mcp__\w+?__|^\w+__/, '');
  const target = call[2]!.trim();
  if (!target || (!event.diff && !CODE_CHANGE_TOOL.test(name))) return [];
  // toolLabel() also put commands/patterns/urls in this slot.
  if (/\s/.test(target) && !/[\\/]/.test(target)) return [];
  return [target];
}

/** Steer offsets index the STREAMED response. When a different final text is
 * about to replace it, re-anchor each offset so the steer still lands where
 * the user interjected:
 *  1. inside the prefix both texts share -> unchanged;
 *  2. otherwise, where the streamed text just before the steer reappears in
 *     the final text (the usual case: same prose, different whitespace);
 *  3. otherwise 0. The final text is then something the model wrote after
 *     hearing the steer (a vendor's "final answer only" result), so the steer
 *     precedes it. It is never placed after the reply: a transcript ending in
 *     a user message reads as an unanswered prompt to the next provider. */
export function remapOffset(streamed: string, final: string, offset: number): number {
  const clamped = Math.max(0, Math.min(streamed.length, offset));
  if (streamed === final || clamped === 0) return Math.min(clamped, final.length);
  let shared = 0;
  const limit = Math.min(streamed.length, final.length);
  while (shared < limit && streamed.charCodeAt(shared) === final.charCodeAt(shared)) shared += 1;
  if (clamped <= shared) return clamped;
  const context = streamed.slice(Math.max(0, clamped - 48), clamped).trim();
  if (context.length >= 8) {
    const at = final.indexOf(context);
    if (at >= 0 && final.indexOf(context, at + 1) < 0) return at + context.length;
  }
  return 0;
}

/** Steers, calls and marks all sit at an offset into the streamed answer; a
 * replacement text moves them with it (remapOffset). The live copies a worker
 * keeps for a window joining mid-turn are moved by the same rule
 * (BroadcastObserver.response), so both agree (standard 1.6). */
function remapPendingOffsets(pending: NonNullable<HarnessSession['pendingTurn']>, streamed: string, final: string): void {
  if (pending.steers?.length) {
    pending.steers = pending.steers.map((steer) => ({ ...steer, responseOffset: remapOffset(streamed, final, steer.responseOffset ?? 0) }));
  }
  const marks = readTurnMarks(pending.marks);
  if (marks.length) pending.marks = marks.map((mark) => ({ ...mark, responseOffset: remapOffset(streamed, final, mark.responseOffset) }));
  if (pending.thought) pending.thought = { ...pending.thought, responseOffset: remapOffset(streamed, final, pending.thought.responseOffset) };
  const activities = readTurnActivities(pending.activities, streamed.length);
  if (activities.length) {
    pending.activities = activities.map((activity) => ({ ...activity, responseOffset: remapOffset(streamed, final, activity.responseOffset) }));
  }
}

/** Who answers in `session` now: its harness (or agent route) and the model
 * that harness said it ran. */
export function messageOrigin(session: HarnessSession): MessageOrigin {
  return {
    ...(session.nativeHarness ? { harness: session.nativeHarness } : {}),
    route: session.route, provider: session.provider, model: session.reported?.model ?? session.model,
  };
}

/** Materialize an in-flight turn without mutating the session. This is used by
 * rendering, history, and provider handoff so a process/provider failure never
 * makes submitted work disappear from the portable conversation. */
export function sessionTranscriptMessages(session: HarnessSession): Message[] {
  // Sessions written before rehydration prompts were normalized on import
  // still hold one verbatim; nothing should ever render or replay it.
  const messages = normalizeImportedTranscript(session.messages ?? []);
  const pending = session.pendingTurn;
  if (!pending) return messages;
  // A continuation's prompt in a journal an older build wrote was ClikCode's,
  // not the user's: its answer follows the interrupted one directly.
  if (pending.prompt !== LEGACY_INTERRUPTED_TURN_REQUEST) {
    messages.push({ ...(pending.turnId ? { turnId: pending.turnId, id: pending.messageId ?? pending.turnId } : {}), role: 'user', content: pending.prompt, ...(pending.attachments?.length ? { attachments: [...pending.attachments] } : {}), ...(pending.automatic ? { automatic: pending.automatic } : {}) });
  }
  const response = pending.response ?? '';
  // Each call goes with the part of the answer it happened in: a steer
  // splits the answer into messages, and a call's offset is re-anchored to
  // the message it lands in.
  const recordedActivities = readTurnActivities(pending.activities, response.length);
  const activities = pending.failedAt ? stopOpenActivities(recordedActivities) : recordedActivities;
  const marks = readTurnMarks(pending.marks);
  let first = true;
  // `offset`/`seq` are the steer's own place among the rows (standard 1.5);
  // `text` is where the answer is cut: the end of the block it fell inside,
  // where the live view drew it (steer-place.ts).
  type Boundary = { offset: number; seq?: number; text: number };
  const assistant = (from: Boundary, to: Boundary | undefined): Message | undefined => {
    const text = response.slice(from.text, to?.text);
    const content = text.trim() ? text : '';
    // Rows are cut by their own place and anchored to where this text began.
    const own = activitiesBetween(activities, from.offset, to?.offset, content.length, first, from.seq, to?.seq, from.text);
    const ownMarks = marksBetween(marks, from.offset, to?.offset, content.length, first, from.seq, to?.seq, from.text);
    first = false;
    if (!content && !own.length && !ownMarks.length) return undefined;
    // The journal is this session's own turn, so this session produced it.
    return {
      ...(pending.turnId ? { turnId: pending.turnId } : {}), role: 'assistant', content, ...(own.length ? { activities: own } : {}), ...(ownMarks.length ? { marks: ownMarks } : {}),
      origin: messageOrigin(session),
    };
  };
  // A steer is a row like any other: placed by (offset, seq), so what began
  // before it is above it and what began after is below.
  let from: Boundary = { offset: 0, text: 0 };
  for (const steer of orderMarks(pending.steers ?? [], (item) => ({ responseOffset: item.responseOffset ?? 0, ...(item.seq === undefined ? {} : { seq: item.seq }) }))) {
    const raw = Math.max(from.offset, Math.min(response.length, steer.responseOffset ?? 0));
    const at: Boundary = {
      offset: raw, text: Math.max(from.text, steerTextOffset(response, raw)),
      ...(steer.seq === undefined ? {} : { seq: steer.seq }),
    };
    const before = assistant(from, at);
    if (before) messages.push(before);
    messages.push({ ...(pending.turnId ? { turnId: pending.turnId } : {}), role: 'user', content: steer.text, ...(steer.id ? { id: steer.id } : {}), ...(steer.seq === undefined ? {} : { seq: steer.seq }) });
    from = at;
  }
  const remaining = assistant(from, undefined);
  if (remaining) messages.push(remaining);
  return messages;
}

/** The conversation as it stands BEFORE a turn a worker is still running.
 *
 * sessionTranscriptMessages folds an in-flight journal in as if it had ended
 * -- its prompt, then what it wrote and called -- which is right for a turn
 * nothing is running. For a running turn it drew that turn twice: once
 * folded in, once live beneath it (see the prompter's transcriptMessages).
 * `runningPrompt` is the running turn's prompt; a journal for any other
 * prompt is an older interrupted turn and stays. */
export function settledTranscriptMessages(session: HarnessSession, runningPrompt?: string): Message[] {
  const pending = session.pendingTurn;
  const followed = pending && (runningPrompt === undefined || pending.prompt.trim() === runningPrompt.trim());
  return sessionTranscriptMessages(followed ? { ...session, pendingTurn: undefined } : session);
}

/** What the followed turn is doing right now, from its journal: the call it
 * started last, while nothing has completed it. A window that joins a turn
 * mid-way sees only what happens after it joined, so a twenty-minute command
 * already running showed as a bare "thinking" -- which reads as stuck. */
export function runningActivityLabel(pending: HarnessSession['pendingTurn']): string | undefined {
  if (pending?.failedAt) return undefined;
  const open = runningTurnActivity(readTurnActivities(pending?.activities, pending?.response?.length ?? 0));
  return open ? `running ${open.label}` : undefined;
}

/** The turn ended stopped by the user: the conversation waits for them (HarnessSession.queueHeld). What is queued behind the turn, and
 * anything that arrives later on its own (a background shell that finished, a wakeup), is held until a turn the user starts. Held even
 * with nothing queued yet: a notification that comes after the Stop is queued then. False when it already is. */
export function holdQueuedTurns(session: HarnessSession): boolean {
  if (session.queueHeld) return false;
  session.queueHeld = true;
  return true;
}

/** Starting another turn commits an older interrupted checkpoint first.
 *
 * The session's date moves here and when the turn finishes, not on every
 * streamed delta: it is an index field, and the index is not rewritten while
 * an answer streams (writeTranscriptCheckpoint). */
export function beginPendingTurn(session: HarnessSession, prompt: string, now: string, automatic?: string): void {
  // A turn is starting: whatever Stop was holding back is released to run after it (HarnessSession.queueHeld).
  delete session.queueHeld;
  // And whatever it waited on is over (HarnessSession.queueWait).
  delete session.queueWait;
  const pending = session.pendingTurn;
  // The same request, and it never produced output. A retry is that one
  // line, not a second copy of it in the transcript.
  if (pending && pending.prompt.trim() === prompt.trim() && !pending.outputStarted) {
    if (currentTurnId()) pending.turnId = currentTurnId();
    if (currentMessageId()) pending.messageId = currentMessageId();
    delete pending.failedAt;
    pending.updatedAt = now;
    session.updatedAt = now;
    return;
  }
  if (pending) session.messages = sessionTranscriptMessages(session);
  resetUserWait(session.id);
  session.pendingTurn = {
    ...(currentTurnId() ? { turnId: currentTurnId() } : {}),
    ...(currentMessageId() ? { messageId: currentMessageId() } : {}),
    prompt, ...(session.attachments?.length ? { attachments: [...session.attachments] } : {}),
    ...(automatic ? { automatic } : {}),
    startedAt: now, updatedAt: now, outputStarted: false,
  };
  session.updatedAt = now;
}

export function updatePendingResponse(
  session: HarnessSession, text: string, mode: 'append' | 'replace', now: string,
): void {
  const pending = session.pendingTurn;
  if (!pending || (!text && mode === 'append')) return;
  if (mode === 'replace' && (pending.response ?? '') !== text) remapPendingOffsets(pending, pending.response ?? '', text);
  if (!text) delete pending.response;
  else {
    const before = pending.response ?? '';
    const next = withoutRecapLine(mode === 'replace' ? text : `${before}${text}`);
    if (next !== (mode === 'replace' ? text : `${before}${text}`) && mode === 'append') remapPendingOffsets(pending, `${before}${text}`, next);
    if (next) pending.response = next; else delete pending.response;
  }
  pending.outputStarted = Boolean(text || pending.activities?.length);
  pending.updatedAt = now;
}

/** Which sub-agents are running, kept by call id: a start adds one, its own
 * completion removes it, and a call made INSIDE one (parentId) becomes the
 * step it is on. */
function trackSubagent(pending: NonNullable<HarnessSession['pendingTurn']>, event: HarnessActivityEvent, now: string): void {
  const running = pending.subagents ?? [];
  if (event.parentId) {
    const parent = running.find((agent) => agent.id === event.parentId);
    if (parent && event.kind === 'tool-start') { parent.step = event.label; parent.stepAt = now; }
    return;
  }
  if (!event.id) return;
  // The same test the live row uses (tui/render/waiting.ts liveWaitKind): a
  // shell command is never an agent, whatever its text starts with.
  const isAgent = event.agent || (event.category !== 'run' && isAgentToolName(event.label));
  if (event.kind === 'tool-start' && isAgent) {
    const existing = running.find((agent) => agent.id === event.id);
    if (existing) return;
    pending.subagents = [...running, { id: event.id, label: event.label, startedAt: now }];
  } else if ((event.kind === 'tool-done' || event.kind === 'tool-error') && running.some((agent) => agent.id === event.id)) {
    const left = running.filter((agent) => agent.id !== event.id);
    if (left.length) pending.subagents = left;
    else delete pending.subagents;
  }
}

export function recordPendingActivity(session: HarnessSession, event: HarnessActivityEvent, now: string): void {
  const pending = session.pendingTurn;
  if (!pending || event.kind === 'thinking') return;
  // Before the calls, which leave a sub-agent's own steps out.
  trackSubagent(pending, event, now);
  const hints = pending as PendingTurnWithHints;
  // Hints first: they must outlive a call the size bound later drops.
  for (const touched of touchedFilesFromActivity(event)) {
    if (!hints.touchedFiles?.includes(touched)) hints.touchedFiles = [...(hints.touchedFiles ?? []), touched].slice(-MAX_TOUCHED_FILES);
  }
  // A completion is reported under a generic label by some vendors ("tool");
  // its start already carried the real identity.
  if (Boolean(event.diff) || (!(event.kind !== 'tool-start' && event.label === 'tool') && !activityLabelIsReadOnly(event.label))) hints.mutatingActivity = true;
  const activities = readTurnActivities(pending.activities, pending.response?.length ?? 0);
  const next = recordTurnActivity(activities, event, pending.response?.length ?? 0);
  if (next === pending.activities || (!next.length && !pending.activities)) return;
  pending.activities = next;
  pending.outputStarted = true;
  pending.updatedAt = now;
}

/** `seq`: the order of its acknowledgement, from the turn's one counter
 * (MarkSequencer) -- what places it among the rows that share its offset. */
export function recordPendingSteer(
  session: HarnessSession, text: string, submittedAt: string, responseOffset: number, now: string, id?: string, seq?: number,
): boolean {
  const pending = session.pendingTurn;
  if (!pending || !text.trim()) return false;
  pending.steers = [...(pending.steers ?? []), {
    text: text.trim(), submittedAt, responseOffset: Math.max(0, responseOffset), ...(id ? { id } : {}),
    ...(seq === undefined ? {} : { seq }),
  }];
  pending.updatedAt = now;
  return true;
}

/** A thought, plan, notice or approval outcome, kept with the turn. A mark
 * with an id already kept updates that row in place (the plan). */
export function recordPendingMark(session: HarnessSession, mark: TurnMark, now: string): void {
  const pending = session.pendingTurn;
  if (!pending) return;
  pending.marks = upsertMark(readTurnMarks(pending.marks), mark);
  pending.updatedAt = now;
}

/** The thought being had, so a turn stopped inside it keeps it. */
export function setPendingThought(session: HarnessSession, thought: OpenThought | undefined, now: string): void {
  const pending = session.pendingTurn;
  if (!pending) return;
  if (thought) pending.thought = thought;
  else delete pending.thought;
  pending.updatedAt = now;
}

/** The thought still open settles where it began (`Thought for Ns`). */
function settleOpenThought(pending: NonNullable<HarnessSession['pendingTurn']>, nowMs: number): void {
  if (!pending.thought) return;
  pending.marks = upsertMark(readTurnMarks(pending.marks), settledThought(pending.thought, nowMs));
  delete pending.thought;
}

/** Queue a turn. A notification identical to one still waiting is not
 * queued again: each one runs a model turn, and the model is owed the news
 * once (a worker retired seven times while one was undelivered queued seven).
 * A completion update replaces the one still waiting about the same chat: only
 * its latest turn is news (350 piled up behind a Stop, 2026-12-30). */
export function enqueueSessionTurn(session: HarnessSession, submission: NonNullable<HarnessSession['queuedTurns']>[number], now: string): void {
  if (submission.about) {
    for (const older of (session.queuedTurns ?? []).filter((item) => item.about === submission.about)) consumeSessionTurn(session, older.id, 'replaced');
  }
  const duplicate = (session.queuedTurns ?? []).find((item) => item.id === submission.id
    || (submission.kind === 'notification' && item.kind === 'notification' && item.text === submission.text));
  if (duplicate) {
    // Not silent: ids and kinds only.
    lifecycle('queue.duplicate', { id: submission.id, kind: submission.kind ?? 'message', reason: duplicate.id === submission.id ? 'same-id' : 'same-notification', depth: (session.queuedTurns ?? []).length });
    return;
  }
  session.queuedTurns = [...(session.queuedTurns ?? []), submission];
  session.updatedAt = now;
  // Ids and kinds only, never the text: the queue's one door in (a message typed during a turn, a steer that found no turn, a notification).
  lifecycle('queue.add', { id: submission.id, kind: submission.kind ?? 'message', ...(submission.steer ? { steer: true } : {}), depth: session.queuedTurns.length });
}

export function consumeSessionTurn(session: HarnessSession, id: string, reason = 'taken'): boolean {
  const queued = session.queuedTurns ?? [];
  const next = queued.filter((item) => item.id !== id);
  if (next.length === queued.length) return false;
  if (next.length) session.queuedTurns = next;
  else delete session.queuedTurns;
  lifecycle('queue.drop', { id, reason, depth: next.length });
  return true;
}

/** The answer that is kept: what the user watched arrive, unless the vendor's
 * final report genuinely has more.
 *
 * A turn's text has two sources. The stream is what was on screen; the
 * vendor's final record (`result`, `response`, ...) is what it reports at the
 * end. They are often NOT the same text: Claude-shaped CLIs report only the
 * LAST text block in `result`, dropping everything said before the final tool
 * call. Saving that report replaced the streamed answer at the end of the
 * turn, and every paragraph before the last tool call flashed on screen and
 * vanished.
 *
 * So the stream wins, and the report is used only where it is strictly
 * better: nothing streamed at all (a text-mode CLI, a transport with no
 * deltas), or it contains everything that streamed and more (a trailing chunk
 * never arrived). When they simply differ, what the user watched is kept --
 * a saved answer that differs from the one on screen is exactly the flash.
 * Compared with whitespace collapsed, since streams and reports rarely agree
 * on where the blank lines go. */
function durableAnswer(streamed: string, reported: string): string {
  const stream = streamed.trim();
  const report = reported.trim();
  if (!stream) return report;
  if (!report) return stream;
  const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
  const flatStream = flat(stream);
  const flatReport = flat(report);
  // Everything that was on screen, and more: nothing the user saw is lost.
  if (flatReport.length > flatStream.length && flatReport.includes(flatStream)) return report;
  return stream;
}

export function finishPendingTurn(session: HarnessSession, response: string | undefined, now: string, stopped = false): void {
  if (!session.pendingTurn) return;
  settleOpenThought(session.pendingTurn, Date.parse(now));
  // A turn that finished has no call still running; one that was stopped says so (stopPendingCalls, run before).
  if (!stopped && session.pendingTurn.activities?.length) session.pendingTurn.activities = settleOpenActivities(readTurnActivities(session.pendingTurn.activities, session.pendingTurn.response?.length ?? 0));
  const before = session.messages?.length ?? 0;
  const startedAt = Date.parse(session.pendingTurn.startedAt);
  const { pendingBackground, background } = session.pendingTurn;
  if (response?.trim() || session.pendingTurn.response?.trim()) {
    const pending = session.pendingTurn;
    const streamed = pending.response ?? '';
    const final = withoutRecapLine(durableAnswer(streamed, response ?? ''));
    if (streamed !== final) remapPendingOffsets(pending, streamed, final);
    pending.response = final;
    pending.outputStarted = true;
  }
  session.messages = sessionTranscriptMessages(session);
  delete session.pendingTurn;
  session.updatedAt = now;
  // The answer the turn ended on carries how long it took (see turnEnd).
  const last = session.messages[session.messages.length - 1];
  // Less the time it waited on the user, as both live clocks count it.
  const ms = Date.parse(now) - startedAt - userWaitedMs(session.id, Date.parse(now));
  if (session.messages.length > before && last?.role === 'assistant' && Number.isFinite(ms)) {
    // What THIS turn reported: the session's lastUsage is the latest reading,
    // and an older one from a turn that reported nothing is not this turn's.
    const { at, ...spent } = session.lastUsage ?? { at: '' };
    const reported = Date.parse(at) >= startedAt && Object.keys(spent).length ? spent : undefined;
    last.turnEnd = { ms: Math.max(0, ms), ...(stopped ? { stopped: true as const } : {}), ...(reported ? { usage: reported } : {}), ...(pendingBackground && pendingBackground > 0 ? { pendingBackground } : {}), ...(background ? { background } : {}) };
  }
}

/** The turn was stopped: a call still open did not finish, and the saved
 * turn says so. Settled as finished, a stopped turn read as a completed one. */
export function stopPendingCalls(session: HarnessSession, nowMs = Date.now()): void {
  const pending = session.pendingTurn;
  const activities = readTurnActivities(pending?.activities, pending?.response?.length ?? 0);
  if (pending && activities.length) pending.activities = stopOpenActivities(activities);
  // A thought the turn was stopped inside is a thought that was had.
  if (pending) settleOpenThought(pending, nowMs);
}

export function discardPendingTurn(session: HarnessSession, prompt?: string): boolean {
  if (!session.pendingTurn || (prompt !== undefined && session.pendingTurn.prompt !== prompt)) return false;
  delete session.pendingTurn;
  return true;
}

/** A failed attempt can still have a partial answer and tool rows worth
 * resuming. Keep those facts, while telling the conversation list that the
 * worker is no longer generating this turn. */
export function failPendingTurn(session: HarnessSession, prompt: string, now: string): boolean {
  if (!session.pendingTurn || session.pendingTurn.prompt.trim() !== prompt.trim()) return false;
  stopPendingCalls(session, Date.parse(now));
  session.pendingTurn.failedAt = now;
  session.updatedAt = now;
  return true;
}
