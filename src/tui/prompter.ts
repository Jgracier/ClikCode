/** The interactive terminal, drawn on the alternate screen: the conversation
 * as a transcript this UI keeps and scrolls itself, and below it one live
 * region holding the changing response, controls and composer. Every row is
 * written at an address, and a frame writes only the rows that changed. */

import { lifecycle, setLifecycleSession } from '../runtime/lifecycle-log.js';
import type { PaletteEntry, PaletteWindow } from './command-palette.js';
import { stdin as input, stdout as output } from 'node:process';
import { createStreamingBlockParser } from './render/markdown.js';
import { inlineHistoryMode } from './inline.js';
import { historyDump, installTerminalRestoreSignals, parseReexecHandover, REEXEC_TERMINAL_ENV, reconcileScreen, restoreTerminal, terminalModes, terminalPrepare } from './restore.js';
import type { FocusState } from './terminal-signals.js';
import { sessionTranscriptMessages, settledTranscriptMessages } from '../turn/checkpoint.js';
import { TurnTranscript } from '../turn/transcript.js';
import { VoiceReply, voicePresence } from './voice-reply.js';
import { onVoiceTurn } from './input-decoder.js';
import type { HarnessPrompter, JournalState, PickerOption, PickerSettings } from '../harness/prompter.js';
import type { HarnessSession } from '../session/model.js';
import { ActivityEntry, commonPrefixLength, rebaseActivityOffsets } from './render/activity-log.js';
import type { OpenTool, Thought } from '../harness/protocol/activity-view.js';
import type { BackgroundWork, EndedCommand } from '../harness/protocol/background-agents.js';
import { logProcessWarnings } from './warnings.js';
import { CallGrouping, GroupRegistry } from './render/call-groups.js';
import { GroupExpansion } from './render/group-rows.js';
import { toggleLatestGroup, tapGroupRow, type GroupAnchor, type AnchorTarget } from './prompter/group-actions.js';
import { ApprovalRequest } from './render/approval-block.js';
import { EmittedTranscript } from './render/emitted-transcript.js';
import { LiveChildren } from './render/child-rows.js';
import type { SteerRow } from './render/steer-rows.js';
import { pendingPromptText } from './render/pending-prompt.js';
import type { MentionFocus } from './render/search-focus.js';
import type { Selection } from './render/selection.js';
import type { DraftWithPastes } from './render/held-pastes.js';
import { reducedMotion } from './capabilities.js';
import { KEEP_STDIN_FLOWING, onTerminalFocus } from './input-decoder.js';
import { sessionModesOn, setTerminalRawMode, type Redraw } from './modes.js';
import { anchorInFlight, asksCoveredTop, coveredTopKnown, newScreenState, onCoveredTopChange, probeTerminal, screenRows, type ScreenState } from './probe.js';
import { PlanEntry } from './render/plan-block.js';
import { type ComposerFrame, EMPTY_COMPOSER, type WaitingTurn } from './prompter/state.js';
import { takeHistoryDump } from './prompter/history-dump.js';
import { retakeScreen, retakeTerminalSignals, takeTerminalTitle, terminalSignals, notifyIfAway, suspendToShell, onContinue, close, suspend, resume } from './prompter/terminal-lifecycle.js';
import { HistoryWindow } from './prompter/history-window.js';
import { scrollTranscript, drainScroll, queueScroll, drainAtBatchEnd, scheduleScrollPaint, handleScrollKey, handleSelection, lineAtScreenRow, selectionText, followSelectionEdge, stepSelectionScroll, stopSelectionScroll, forgetScreenPosition } from './prompter/scroll-selection.js';
import { showMention, mentionKey, endMention, jumpToMention } from './prompter/mention.js';
import { showTransientNotice, clearTransientNotice, panel, panelKey } from './prompter/notices.js';
import { answerApproval, restoreTellingDraft, approval, withdrawApproval, askQuestions, questionKey, openQuestionCall, presentNextApproval, settleApprovals } from './prompter/approvals.js';
import { activity, setPlan, settlePlan, activityEvent, settleThought, markDrawn, joinMark, joinThought, settleDecision, ofThisTurn, settleSavedStops } from './prompter/activity-state.js';
import { editTurnDraft, echoDraft, waitingUserMessages, enterAgainReady, turnHasAnswer, takeBackWaiting, submitWaiting, waitingLabel, updateWaitingLabel, joinedWaiting, startWaiting, turnStarting, adoptSubmission, toolStatus, turnWaits, waitingOnUser, scheduleWaitingTick, setBackgroundWork, pauseClock, resumeClock, flushWaitingSubmissions, leaveTurn, turnStopped, turnStopping, stopSettled, onWaitingEnded, stopWaiting, vendorAnswered, phase } from './prompter/waiting-turn.js';
import { statusText, waitingLine, escStops, updateWaiting, schedulePaint, flushPaint, paintWaiting, waitingPalette, paintCurrent, redrawScreen, repairNext, repairScreen } from './prompter/waiting-band.js';
import { Composer } from './prompter/composer.js';
import { onWaitingKey } from './prompter/waiting-keys.js';
import { SwipeArrowGate } from './swipe-arrows.js';
import { openSubView, closeSubView, subViewKey, paintSubView, subAgentActed, type SubView } from './prompter/subagent-host.js';
import { viewportRows, onResize, repaintAfterResize, rewrapIfWidthChanged, anchorBlock, clearTranscript } from './prompter/viewport.js';
import { signInScreen } from './prompter/sign-in.js';
import { renderFrame, flushFrame, flushAlternateFrame, flushInlineFrame } from './prompter/frame-flush.js';
import { clearInteractiveFrame, select, board, pickerHost } from './prompter/picker-host.js';
import { question } from './prompter/prompt-input.js';
import { paint } from './prompter/paint/frame.js';
import { contextGaugeLabel } from './render/context-gauge.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';

type PaintHoldOwner = 'startup' | 'follow' | 'leave' | 'remote-open';
/** Who has the screen (see TerminalHarnessPrompter.screenOwner). */
type ScreenOwner = 'chat' | 'picker' | 'held' | 'suspended' | 'closed';
/** Rows of the live conversation with their group tags. */
type ScrollTail = { rows: string[]; tags: Array<string | undefined> };
const EMPTY_TAIL: ScrollTail = { rows: [], tags: [] };

/** How long after the phone's voice note the sentence it belongs to may start a turn. */
const VOICE_NOTE_MS = 10_000;

export class TerminalHarnessPrompter implements HarnessPrompter {
  closed = false;
  history: string[] = [];
  currentSession?: HarnessSession;
  /** History borrows provider controls, but owns no conversation's live work. */
  readonly screen: ScreenState = newScreenState();
  get surface(): ScreenState['surface'] { return this.screen.surface; }
  set surface(value: ScreenState['surface']) { this.screen.surface = value; }
  /** Where the open list's window starts, kept between frames so a change of height does not slide it (paletteDisplayRows). */
  paletteWindow: PaletteWindow = { key: '', start: 0 };
  /** The conversation's draft, at rest and while a turn runs (prompter/composer.ts): the one place it is kept. */
  readonly composer = new Composer();
  /** The prompt open at rest, if one is: it draws the current state while it is (paintCurrent). */
  restingPrompt?: { draw(): void };
  /** The composer frame as the last paint drew it: what an open picker's frame is drawn again from (paintCurrent). */
  drawnComposer: ComposerFrame = EMPTY_COMPOSER;
  /** The turn (or other wait) in flight: see WaitingTurn. */
  turn?: WaitingTurn;
  waitingFrame = 0;
  /** Background terminals the vendor says are running (the footer indicator). */
  backgroundTerminals = 0;
  backgroundWork?: BackgroundWork;
  /** Background commands that ended lately, newest last: the status line says each end for a moment (waitingOnCommands). */
  endedCommands: EndedCommand[] = [];
  /** Orders answer text against call starts for answerWriting: a counter, so
   * two events in one millisecond keep their order. */
  statusOrder = 0;
  /** Whether the pending tick is the spinner's (true) or the clock's. */
  waitingTickFast = false;
  activityEntries: ActivityEntry[] = [];
  /** The calls sub-agents of this turn made (parentId), bounded per agent, kept so an agent's row can open to them. */
  childEntries: ActivityEntry[] = [];
  /** A link sign-in's link and code, drawn above the waiting band while it
   * runs (linkWait). */
  signInLines: string[] = [];
  /** The conversation the sign-in on screen was asked in, and how to take it down. */
  signInOwner?: { session: string | undefined; withdraw(): void };
  /** What the waiting composer is for while a sign-in asks for a code or a
   * key: Enter hands the draft here instead of to the turn. */
  signInInput?: { secret: boolean; optional?: boolean; alongside?: boolean; submit: (text: string) => void };
  /** A sign-in is up: the wait is on the user, in their browser, so the band
   * holds still as it does for an approval -- a ●, the clock stopped. */
  signingIn = false;
  /** collapseToolRuns over activityEntries, redone only when they change. */
  collapsedActivity?: { source: readonly ActivityEntry[]; entries: ActivityEntry[] };
  /** The steers this window drew into the running turn, by row id, kept past
   * the sources they were drawn from (the live submission is dropped when the
   * turn ends; the journal's copy is gone once the turn is saved). The saved
   * list then holds each as a user message of its own, and what was drawn
   * live is what decides which of those are copies (liveTurnSpan). */
  turnSteers = new Map<string, SteerRow>();
  /** Waiting messages Esc has asked the worker to hand back and it has not yet answered (`unqueued`): drawn nowhere, taken back once. */
  takingBack = new Set<string>();
  /** The calls still open: the status line names the newest (toolStatus). */
  activeTools = new Map<string, OpenTool>();
  /** The calls inside running sub-agents, one live slot each
   * (render/child-rows.ts). Drawn nested under the agent, never retired. */
  readonly liveChildren = new LiveChildren();
  /** When each running sub-agent's row was first drawn, for its clock. */
  /** Which of this turn's calls and thoughts are one group (call-groups.ts). */
  readonly callGrouping = new CallGrouping();
  /** The groups of this view, kept so one can be opened (call-groups.ts). */
  readonly callGroups = new GroupRegistry();
  /** Which groups and items are open, read by the rows (render/group-rows.ts). */
  readonly groupExpansion = new GroupExpansion();
  /** Where a toggled group's row must land once the transcript is written again (group-actions.ts). */
  groupAnchor?: GroupAnchor;
  anchorTarget?: AnchorTarget;
  /** The tag of each transcript line that belongs to a group, by line
   * number (alternateTrimmed + index), taken out of the row text where the
   * frame is built (render/row-tags.ts). */
  readonly lineTags = new Map<number, string>();
  liveResponse = '';
  /** The answer as words for ClikDeploy's phone, which can read it aloud (voice-reply.ts). */
  readonly voiceReply = new VoiceReply();
  /** Set while a turn that carries on is started again (drawn early): the phone is not told it ended. */
  keepVoiceReply = false;
  /** The running turn can take a message into itself (the worker says so): Enter again on a waiting one can put it in. */
  steerable = false;
  responsePaintTimer?: NodeJS.Timeout;
  frameInFlight = false;
  /** Why the next frame that draws rows is drawn, when it is not routine:
   * after a resize, or a repair (Ctrl+L). See redrawPreamble. */
  pendingRedraw: Redraw | undefined;
  /** The last conversation turn ended stopped; read once by the loop (takeStopped). */
  turnEndedStopped = false;
  /** A message typed and sent (Enter) under a sign-in's own wait, and any
   * keys after it: typed into the prompt that opens next, as if typed there,
   * so it is sent -- the wait has no turn to send it to. */
  typedAhead: string[] = [];
  /** The turn this window stepped out of (leaveTurn), still running in its
   * worker. What it already wrote to scrollback is remembered here, nothing
   * more of it is drawn while away, and following the same turn again
   * carries on from where scrollback stops. */
  steppedOut?: { sessionId: string; prompt?: string; anchor: number };
  /** The highest index of the running turn's activities already shown (see
   * activityEvent's `live`), so replaying them on a (re)join adds only the
   * ones this window has not seen. */
  liveActivitiesShown = -1;
  /** What the last render said about `currentSession`'s journal. */
  journal: JournalState = { running: true };
  /** `id` arrives with the answer to the submission, and is the same id its
   * durable copy (a queued turn, a recorded steer) is stored under. */
  waitingSubmissions: Array<{ localId: number; id?: string; text: string; responseOffset: number; sequence: number; ack?: { sequence: number; responseOffset: number }; state: 'sending' | 'queued' | 'steered' | 'error' | 'command' }> = [];
  waitingSubmissionId = 0;
  timelineSequence = 0;
  readonly waitingSubmissionWrites = new Set<Promise<void>>();
  suspended = false;
  readonly reducedMotion = reducedMotion();
  activityAnchor = 0;
  /** Rows retired since the last frame reached the terminal, and the live
   * region that frame will draw below them. */
  pendingFinished: string[] = [];
  pendingLive?: { live: string[]; cursorRow: number; cursorColumn: number; hideCursor: boolean; tags: Array<string | undefined>; tail?: ScrollTail };
  /** The last row retired, so a blank separator is never doubled across the
   * boundary between one frame and the next. */
  lastFinishedRow?: string;
  /** The row before it, so the guard that separates messages can tell one
   * empty row from two across a frame boundary. */
  secondLastFinishedRow?: string;
  readonly turnTranscript = new TurnTranscript();
  /** What is already in the transcript. See emitted-transcript.ts: a retired
   *  row is never rewritten in place, so the rules live in one place. */
  readonly emitted = new EmittedTranscript();
  /** The width the transcript's rows were wrapped at. A resize to another
   * width wraps the whole conversation again (see rewrapTranscript). */
  transcriptColumns = output.columns || 0;
  /** Where the history dump stands, by message (which a rewrite at another width keeps; row numbers it does not): the messages
   * before `message` are written, and `into` rows of the one at `message` (the answer that was still streaming). */
  dumpCursor: { session: string | undefined; message: number; into: number } | undefined;
  usageLabel?: string;
  /** `41k/100k`: the open chat's context against where it compacts (render/context-gauge.ts). */
  contextGauge?: string;
  /** The owner of a conversation reached over SSH, shown in the status line. */
  remoteMachineName?: string;
  /** An open list, drawn over the chat just above the footer (frame-flush.ts). Empty when none. */
  pickerOverlay: string[] = [];
  /** The command menu's chosen row while a turn runs (waiting-keys.ts). */
  waitingPaletteSelected = 0;
  /** When Ctrl+C last stopped a running chat: a second press within EXIT_CONFIRM_MS closes ClikCode. */
  waitingExitArmedAt = 0;
  /** Runs a bare picker command (`/model`, `/effort` …) typed mid-turn, here and now: its picker opens over the running turn,
   * which keeps streaming, and its choice applies at the turn's next model call. Set by the interactive loop. */
  pickDuringTurn?: (line: string) => Promise<void>;
  /** How many live rows at the bottom are the footer. The overlay sits above them and never on them. */
  chromeRows = 0;
  usageResetLabel?: string;
  selecting = false;
  /** A mouse selection in progress, in conversation lines, not screen rows
   * (see lineAtRow): a drag that scrolls the view keeps what it selected, and
   * one longer than the screen copies whole. */
  selection?: Selection;
  /** While a drag rests on the top or bottom edge, the view keeps scrolling
   * that way, a line at a time, extending the selection -- the way every
   * terminal's own selection does. */
  selectionScroll?: { timer: NodeJS.Timeout; direction: 1 | -1; col: number };
  /** Rows dropped from the front of alternateTranscript, so a line's number
   * stays the same when older rows are trimmed. */
  alternateTrimmed = 0;
  /** Each message's first line in the transcript, numbered as
   * alternateTrimmed + index, so it holds while rows are trimmed. */
  readonly messageLines = new Map<number, number>();
  /** /search: the mention being looked at in the conversation shown, its
   * words highlighted; `jumped` once the view has been moved to it. */
  mentionFocus?: MentionFocus & { sessionId: string; jumped: boolean };
  /** The live rows below the transcript in the last frame: the text a
   * selection copies from them. */
  frameLayout = { live: [] as string[], tags: [] as Array<string | undefined> };
  /** The live conversation's rows (a running agent, the answer being written),
   * all of them, as of the last frame. Scrolled back they are the end of what
   * can be read -- they are not in the transcript until they retire. */
  scrollTail: ScrollTail = { rows: [], tags: [] };
  /** The scrollable length (transcript plus tail) of the last frame drawn
   * scrolled back: what holds the view still while rows arrive. */
  scrollBodyLength: number | undefined;
  /** The rows the view scrolls over beyond the transcript: the live tail, while scrolled back. */
  get viewExtra(): ScrollTail { return this.alternateScrollback > 0 && !this.scrollWindow.detached ? this.scrollTail : EMPTY_TAIL; }
  /** What the composer's slash palette offers, remembered from the last
   * question() so a turn in flight can offer the same commands. A turn does
   * not change which commands exist; each is re-checked when it runs. */
  paletteCommands: readonly PaletteEntry[] = [];
  /** A newer list for the conversation's open prompt: the harness's own
   * commands, learnt after the prompt opened (vendor-commands-probe.ts). A
   * prompt with no palette (a name, a key) is left alone. */
  refreshPaletteCommands(commands: readonly PaletteEntry[]): void {
    if (this.paletteCommands.length) this.paletteCommands = commands;
  }
  /** The prompt this client submitted, held from Enter until the turn ends.
   * See render/pending-prompt.ts: the snapshot alone cannot draw it for the
   * whole turn, so the client keeps its own copy of what it sent. */
  submittedPrompt?: string;
  pendingApproval?: ApprovalRequest & { shownAt: number; needsFocus: boolean; focused: boolean };
  approvalGuardTimer?: NodeJS.Timeout;
  /** A short-lived hint (the Ctrl+C exit warning) that takes the notice row. */
  transientNotice?: string;
  transientNoticeTimer?: NodeJS.Timeout;
  thought?: Thought;
  /** When the thought on screen began, and how much of the answer had
   * streamed: it settles there as "Thought for 3s" (settleThought). */
  thoughtStart?: { at: number; offset: number; markId?: string };
  /** `<anchor>:<mark id>` of every worker mark already on screen (markDrawn). */
  readonly drawnMarks = new Set<string>();
  panelState?: { title: string; lines: string[]; offset: number; page: number; total: number };
  planEntries: readonly PlanEntry[] = [];
  /** The length of the answer when this turn's plan first appeared (settlePlan). */
  planStart: number | undefined;
  /** The most rows the plan block has had this turn: it keeps that height (blank rows) so the chat does not move as steps change. */
  planHold = 0;
  streamingBlocks = createStreamingBlockParser();
  /** Providers fan out parallel tool calls, so a second request can arrive
   * while the first is still on screen. Queueing asks them one at a time;
   * resolving the extras false meant silently denying a tool the user was
   * never shown. */
  approvalQueue: ApprovalRequest[] = [];
  /** Approvals answered since the last time none was waiting: this one is
   * number answered + 1 of answered + 1 + queued. */
  approvalsAnswered = 0;
  /** Whether the terminal says it is being looked at (terminal-signals.ts). */
  focus: FocusState = { since: 0 };
  stopFocusReports?: () => void;
  stopVoiceTurns?: () => void;
  /** The phone's note for the sentence it is typing because the person said it (input-decoder.ts VOICE_TURN), until a turn takes it. */
  private voiceNote: { note: string; at: number } | undefined;
  /** The note for a turn starting now, once: only for a sentence the phone said it was typing a moment ago (a typed one gets none). */
  takeVoiceNote(): string | undefined {
    const held = this.voiceNote;
    this.voiceNote = undefined;
    return held && Date.now() - held.at < VOICE_NOTE_MS ? held.note : undefined;
  }
  /** The window title last written, so an unchanged one is not written. */
  terminalTitle?: string;
  /** Long pastes held as placeholders so far, for the next one's number. */
  pasteCount = 0;
  /** "Tell it instead" (or a question's answer) is being typed; the draft the composer held before. */
  tellingInstead?: DraftWithPastes;
  approvalRestoreLabel?: string;
  /** The last label a phase report set ("switching to …", "retrying"): what
   * the turn was doing before the vendor answered. The vendor's first output
   * after it ends it; labels this window sets itself (stopping, waiting for
   * approval) are not phases and stay. */
  reportedPhase?: string;
  /** The sub-agent open in full view, if one is (prompter/subagent-host.ts). */
  subView?: SubView;
  /** Sends a message typed into a sub-agent's view to the worker; resolves to the refusal, if any. Set by the window that follows the turn. */
  subAgentSteer?: (ref: import('../harness/protocol/activity-normalize.js').SubAgentRef, text: string) => Promise<string | undefined>;
  activityDetails?: (ids: string[], messageIndex: number) => Promise<import('../harness/prompter.js').HarnessActivityEvent[]>;
  subAgentRead?: (parentId: string) => Promise<import('../harness/subagent-read.js').SubAgentRow[]>;
  /** Up/Down told apart as a swipe or a key press (swipe-arrows.ts), shared by the composer and the waiting band. */
  readonly swipeArrows = new SwipeArrowGate();
  readonly onWaitingKey = (...args: Parameters<typeof onWaitingKey>): ReturnType<typeof onWaitingKey> => onWaitingKey.apply(this, args);

  readonly onResize = (...args: Parameters<typeof onResize>): ReturnType<typeof onResize> => onResize.apply(this, args);

  /** The settled frame a resize burst ends with (viewport.ts onResize): the burst's one clear, after its last size.
   *
   * A keyboard sliding away is not one SIGWINCH, it is a burst of them -- the
   * session log has 70x55, 70x63, 70x40, 70x32 inside four hundred
   * milliseconds -- and painting per signal sent a full-screen repaint for
   * each. At 63 rows of styled transcript that is 4KB a piece, several of them
   * inside the moment the client is dismissing its keyboard and rebuilding the
   * view it decides gestures against.
   *
   * That collision is measured, not guessed. In one session, seven swipes with
   * the keyboard hidden delivered nothing at all; the eighth, with a
   * diagnostic that made every write slower, delivered wheel reports normally.
   * The same swipe works through a recording pty (which delays writes) and in
   * a bare script whose repaint is a tenth the size. Everything that slows or
   * shrinks this write makes the gesture arrive.
   *
   * So the burst blanks the screen once, in the frame drawn once the size has
   * stopped changing (its first size is drawn at once, without a clear). Short
   * enough not to be seen, long enough to land after the client has finished. */
  resizePaintTimer?: NodeJS.Timeout;

  /** Rows retired out of the viewport, kept so the conversation above the
   * live region is still there to scroll back to on the alternate screen. */
  readonly alternateTranscript: string[] = [];
  /** The window of messages the transcript holds rows for, and what stands in for the rest (prompter/history-window.ts). */
  readonly scrollWindow = new HistoryWindow();
  /** Exactly the rows the last alternate-screen frame left on screen, so the
   * next one writes only what differs. */
  alternatePrevious: string[] = [];
  /** How many rows above the live region the viewport is held back by. Zero
   * follows the conversation, which is what a transcript does until someone
   * asks to look at what went past. Drawing on the alternate screen took the
   * terminal's own scrollback away; this is what replaces it. */
  alternateScrollback = 0;
  /** Rows the last frame gave the transcript above the live region. The
   * scroll offset is bounded by it, and it changes with the screen. */
  alternateAbove = 0;
  /** Whether the last frame left the cursor shown (undefined: not known), and
   * where it parked it, so a frame that changes neither writes nothing. */
  cursorShown: boolean | undefined;
  lastPark = '';

  /** The alternate screen is not optional: construction is gated on
   * terminalUiSupported(), which requires a TTY, and a non-TTY caller fails
   * here rather than entering a half-working mode. */
  constructor() {
    if (!output.isTTY) {
      throw new Error('TerminalHarnessPrompter requires a TTY on stdout; construct it behind terminalUiSupported()');
    }
    const handover = parseReexecHandover(process.env[REEXEC_TERMINAL_ENV]);
    const inheritedScreen = handover !== undefined;
    delete process.env[REEXEC_TERMINAL_ENV];
    terminalModes.uiStarted = true;
    // Focus and mouse reports can arrive as soon as their modes are enabled.
    // Take raw input first so the terminal cannot echo them as composer text.
    setTerminalRawMode(true);
    // Stdin is kept flowing for the whole session.
    //
    // Every reader attaches its own `data` listener and removes it again --
    // seven attach/detach cycles a session -- and removing the LAST one puts
    // the stream back into paused mode. So between a prompt ending and the
    // next one opening, stdin was stopped, and anything the client sent in
    // that window sat in the pty buffer instead of being read. The diagnostic
    // UI which does receive the keyboard-hidden swipe on this user's phone
    // never stops reading, and neither does Claude Code.
    //
    // A listener that does nothing is enough: its presence is what keeps the
    // stream flowing. The readers still come and go and still do the work.
    input.on('data', KEEP_STDIN_FLOWING);
    input.resume();
    // Undo whatever the last program left set, before asking for anything.
    // The session before this one may have been closed from the client, in
    // which case its teardown was written into a pty that no longer existed.
    output.write(terminalPrepare() + voicePresence(true));
    {
      // Every mode in one breath, with the screen, in this order -- copied
      // from the bare script that receives the gesture on this user's phone
      // when this program does not. Measured minutes apart in the same
      // failing state: that script took 64,214 wheel reports with the
      // keyboard hidden and ClikCode took none, and the opening was the only
      // thing left that differed. It asked for all seven the moment it took
      // the screen; this asked for the four mouse modes and left paste, theme
      // and focus until the first prompt opened, several frames later.
      //
      // The `?1006l` before `?1006h` is the script's, kept deliberately: it
      // makes SGR reporting a transition rather than a no-op, and a client
      // deciding how to route touches has something to notice.
      logProcessWarnings();
      // The terminal is made to match THIS process's screen model, whatever the predecessor drew with (restore.ts reconcileScreen).
      // Inline: the shell's own screen stays; screen and saved lines are cleared once and the first frame starts on the LAST row so
      // the composer sits at the bottom edge with the conversation printed above it.
      output.write(reconcileScreen(handover, inlineHistoryMode(), screenRows()).write);
      if (!inlineHistoryMode()) terminalModes.alternateScreen = true;
      // Asked for: bracketed paste, because pasted text must not be read as
      // keystrokes; the mouse, because that is how the transcript is read
      // back; and focus reports, because a turn that ends or an approval
      // that waits while the user has looked away is worth a notification
      // (see notifyIfAway). Not theme notifications: nothing acts on them,
      // and the filter that drops them stays for a terminal that sends them
      // unasked.
      //
      // Selection mode means the user asked for the mouse back; taking the
      // screen must not quietly take it again.
      output.write(sessionModesOn());
      if (!inlineHistoryMode()) historyDump.source = () => this.takeHistoryDump();
      // Asked, not believed; never waited for (see probe.ts for the fallback when nothing answers).
      void probeTerminal();
      // ClikDeploy's phone covers rows at the top; drawn before it has said how many, the first frame was drawn again a moment later.
      // It answers within a frame or two: the first paint waits for that (never more than a quarter second).
      if (asksCoveredTop() && !this.paintHolds.has('startup')) {
        this.holdPaints('startup');
        void coveredTopKnown().then(() => this.releasePaints('startup'));
      }
      // The terminal covers a different number of rows at the top than it did: the view is drawn for that.
      onCoveredTopChange(() => { if (!this.closed && !this.suspended && !anchorInFlight(this.screen)) this.redrawScreen(); });
    }
    // The shell's own title is saved, to be put back on the way out; this
    // UI sets its own while it runs (syncTerminalSignals).
    if (inheritedScreen) terminalModes.titlePushed = true;
    else this.takeTerminalTitle();
    this.stopVoiceTurns = onVoiceTurn((note) => { this.voiceNote = { note, at: Date.now() }; });
    this.stopFocusReports = onTerminalFocus((focused) => { this.focus = { focused, since: Date.now() }; });
    output.write('\u001b[?25h');
    process.on('SIGWINCH', this.onResize);
    // Any exit path -- process.exit() deep in a command, an uncaught error, a
    // signal handler elsewhere -- must not leave the shell in raw mode with a
    // hidden cursor and bracketed paste on.
    process.on('exit', restoreTerminal);
    installTerminalRestoreSignals();
  }

  /** What this client just sent, from the moment Enter was pressed until the
   * turn ends. The turn's own journal (`session.pendingTurn`) is the other
   * source and arrives later; see render/pending-prompt.ts. */
  submitted(prompt: string | undefined): void {
    // A held prompt let go before its turn (its sign-in did not sign in): a
    // line written after it now goes after the conversation, or it would sit
    // past the end and never be drawn.
    if (prompt === undefined && this.submittedPrompt !== undefined && !this.turn && this.currentSession) {
      const end = this.transcriptMessages(this.currentSession).length;
      this.activityEntries = this.activityEntries.map((entry) => (entry.anchor > end ? { ...entry, anchor: end } : entry));
    }
    this.submittedPrompt = prompt;
  }

  /** The conversation as the transcript writes it outside a turn's own view.
   *
   * A journal nothing runs is an interrupted turn, folded in as one (its
   * prompt, then its text and calls). A journal a
   * worker is still running is NOT: the live view owns that turn. Folded, it
   * went into scrollback -- which cannot be taken back -- above the same turn
   * drawn live, a second copy for every trip to the board and back; and its
   * summary text, which grows with each call, then hid the seam, so the real
   * answer was never written at all. Decided here, for every paint, from what
   * the render said: unsaid means it may be running, so no caller that does
   * not know can fold it. */
  transcriptMessages(session: HarnessSession): NonNullable<HarnessSession['messages']> {
    return this.journal.running ? settledTranscriptMessages(session, this.journal.prompt) : sessionTranscriptMessages(session);
  }

  /** Where activity outside a turn goes: after the conversation as drawn --
   * a prompt held for a turn not started yet (a sign-in before it) included,
   * or its outcome line lands at a place already written and is never drawn. */
  restingAnchor(): number {
    const session = this.currentSession;
    if (!session) return 0;
    const stable = session.messages ?? [];
    const held = pendingPromptText({ ...(this.submittedPrompt ? { sticky: this.submittedPrompt } : {}), lastMessage: stable[stable.length - 1] });
    return held ? stable.length + 1 : this.transcriptMessages(session).length;
  }

  render(session: HarnessSession, _account?: string, journal?: JournalState): void {
    // Mid-turn the vendor's own readings (setTurnUsage) are newer than the saved session's.
    if (!this.turn || this.currentSession?.id !== session.id) this.setContextGauge(contextGaugeLabel(session));
    if (this.currentSession?.id !== session.id) {
      setLifecycleSession(session.id);
      lifecycle('window.conversation', { from: this.currentSession?.id ?? null, harness: session.nativeHarness ?? session.route });
      // A /search mention belongs to the conversation it was found in.
      if (this.mentionFocus?.sessionId !== session.id) this.mentionFocus = undefined;
      // A sign-in's link is the conversation's that asked for it: not carried
      // into the next one this window opens (it showed there as if asked).
      if (this.signInOwner && this.signInOwner.session !== session.id) this.signInOwner.withdraw();
      this.activityEntries = [];
      this.childEntries = [];
      this.liveChildren.reset();
      this.activeTools.clear();
      this.callGrouping.reset();
      this.liveActivitiesShown = -1;
      this.drawnMarks.clear();
      this.turnSteers.clear();
      this.thought = undefined;
      this.thoughtStart = undefined;
      this.backgroundWork = undefined;
      this.endedCommands = [];
      this.backgroundTerminals = 0;
      this.planEntries = [];
      this.planStart = undefined;
      this.planHold = 0;
      this.panelState = undefined;
      this.groupExpansion.clear();
      // The conversation opened is the only one in the transcript, and it opens at its live end.
      this.emitted.requestReseed();
      this.alternateScrollback = 0;
      this.scrollWindow.anchor = undefined;
      // Rewritten whole, a turn still running included, once it is followed.
      this.steppedOut = undefined;
    }
    this.journal = journal ?? { running: true };
    // The turn stepped out of is over -- ended, with its record saved, or
    // interrupted. What it streamed is matched against that like any end.
    if (this.steppedOut && (!this.journal.running || (session.messages?.length ?? 0) > this.steppedOut.anchor)) {
      this.steppedOut = undefined;
    }
    // A snapshot that already holds this turn's durable record -- folded into
    // `messages`, its journal gone -- IS the end of the turn for the screen,
    // whichever order it and "stopped waiting" arrive in. The worker sends the
    // final snapshot first; the in-process path stops first. Ending it here,
    // before anything is drawn, is what makes that order irrelevant: the live
    // answer is retired once, into the place the saved one is then matched
    // against. Drawing the snapshot while still waiting put the answer on
    // screen twice (saved and live); dropping the live copy without retiring
    // it made the last block vanish. Both were seen, in that order, across
    // two fixes that each chose one arrival order. See scripts/tui-e2e.
    // Only a snapshot that says the turn is over: one taken while it still
    // runs (a worker's carries `live`) never ends it, whatever its record
    // holds.
    if (this.turn && !this.journal.running && this.currentSession?.id === session.id && !session.pendingTurn
      && (session.messages?.length ?? 0) > this.activityAnchor) {
      this.settleSavedStops(session);
      this.stopWaiting(false, 'saved');
    }
    if (!this.turn) this.waitingSubmissions = [];
    this.currentSession = session;
    // What was said about this chat while another was open: said now, where it belongs.
    const held = this.heldNotes.get(session.id);
    if (held) { this.heldNotes.delete(session.id); for (const text of held) this.activity(text); }
    // A render receives authoritative persisted state. Drop the transient
    // stream so the just-saved assistant message is never painted twice --
    // but NOT while a turn is running, where the live answer is the one thing
    // that is not persisted yet. A setting applied mid-turn renders the status
    // line (see harness/output.ts), and clearing here would take the
    // half-written answer off the screen with it. Nor while stepped out of a
    // turn: that answer is carried on from when the turn is followed again.
    if (!this.turn && !this.steppedOut) {
      if (this.responsePaintTimer) clearTimeout(this.responsePaintTimer);
      this.responsePaintTimer = undefined;
      this.liveResponse = '';
    }
    // A picker owns the screen while it is open. A setting flipped from inside
    // one renders the status line (harness/output.ts), and painting the
    // composer here would draw it over the list being used; the state is kept
    // and the frame repaints with it when the picker closes.
    if (!this.canPaint()) return;
    // A running turn's composer is its draft, not empty. While it runs the
    // frame goes through the coalescing scheduler: a snapshot, a queue change
    // and a stop arrive together, and a direct paint drew each in between.
    if (this.turn) this.updateWaiting();
    else if (!(this.journal.running && this.journal.following)) this.paintCurrent();
  }

  setSteerable(value: boolean): void {
    if (this.steerable === value) return;
    this.steerable = value;
    if (this.turn) this.updateWaiting();
  }

  response(text: string, mode: 'append' | 'replace' = 'append'): void {
    // An empty replacement is meaningful when a failed streaming attempt is
    // about to retry on another account. Appends with no content remain a
    // no-op, but replace must clear the obsolete partial response.
    if (!text && mode === 'append') return;
    // The thought led to this text: it settles where it was had.
    if (text) { this.settleThought(); this.vendorAnswered(); if (this.turn) { this.turn.activeAt = Date.now(); this.turn.writingAt = ++this.statusOrder; } }
    if (mode === 'replace') {
      // Only a turn in flight has tool rows whose place in the answer can
      // move. After it, a replacement (a snapshot's copy of the finished
      // answer) would rebase them against an empty stream -- to offset zero,
      // above the prose they followed.
      if (this.turn) {
        const commonPrefix = commonPrefixLength(this.liveResponse, text);
        this.activityEntries = rebaseActivityOffsets(this.activityEntries, this.activityAnchor, commonPrefix);
        this.liveChildren.rebase(commonPrefix);
      }
      this.liveResponse = text;
    } else this.liveResponse += text;
    // The voice is handed the delta itself, not the whole answer to diff again: a replacement is
    // the only time it needs the whole text, and it is passed the one the screen now holds.
    if (this.turn) this.voiceReply.answer(mode === 'replace' ? this.liveResponse : text, mode);
    this.schedulePaint();
  }

  /** A message handed back to the composer -- one that never reached its turn, a cancelled one the worker returns, a line the
   * board composed -- in front of whatever is typed (composer.ts restore). */
  restoreDraft(value: string): void {
    this.composer.restore(value);
    this.schedulePaint();
  }
  /** Whether the turn that just ended was stopped: what was queued behind it must not run on its own. */
  takeStopped(): boolean { const stopped = this.turnEndedStopped; this.turnEndedStopped = false; return stopped; }
  markTurnStopped(): void { this.turnEndedStopped = true; }

  /** A resize outranks a repair: it does all a repair does, and more. */
  requestRedraw(redraw: Redraw): void {
    if (this.pendingRedraw !== 'resize') this.pendingRedraw = redraw;
  }

  /** Title and progress sequences owed to the terminal, written inside the
   * next synchronized frame rather than on their own beside it. */
  pendingSignals = '';

  /** Esc on an empty composer, while a turn is parked for the quota reset:
   * the interactive loop's way to stop waiting (one press, then cleared). */
  idleEscape?: () => void;

  /** What a chat is fetching (a model being downloaded), by chat: shown in the chat that asked and in no other. Another chat has
   * nothing of it on screen, and the one that asked has it again when it is opened -- the composer is free throughout. */
  private readonly transfers = new Map<string, string>();
  setTransfer(sessionId: string, label?: string): void {
    if (this.transfers.get(sessionId) === label) return;
    if (label === undefined) this.transfers.delete(sessionId); else this.transfers.set(sessionId, label);
    // A chat that is not open has nothing to redraw: its row is drawn when it is opened.
    if (this.currentSession?.id === sessionId) this.schedulePaint();
  }
  transferOf(sessionId: string): string | undefined { return this.transfers.get(sessionId); }

  /** A line about a chat that is not open stays until it is: said in the chat it names, never in another. */
  private readonly heldNotes = new Map<string, string[]>();
  noteFor(sessionId: string, text: string): void {
    if (this.currentSession?.id === sessionId) { this.activity(text); return; }
    this.heldNotes.set(sessionId, [...(this.heldNotes.get(sessionId) ?? []), text]);
  }

  /** The open chat's context, read as the vendor reports it mid-turn (worker/turn-bridge.ts). */
  setTurnUsage(usage: TurnUsage): void {
    const session = this.currentSession;
    if (!session) return;
    this.setContextGauge(contextGaugeLabel({ ...session, lastUsage: { ...session.lastUsage, ...usage, at: new Date().toISOString() } }));
  }

  setContextGauge(gauge: string | undefined): void {
    if (this.contextGauge === gauge) return;
    this.contextGauge = gauge;
    this.schedulePaint();
  }

  usage(label?: string, resetLabel?: string): void {
    if (this.usageLabel === label && this.usageResetLabel === resetLabel) return;
    this.usageLabel = label;
    this.usageResetLabel = resetLabel;
    this.schedulePaint();
  }

  paint(...args: Parameters<typeof paint>): ReturnType<typeof paint> {
    // The primitive both the chat and an open picker draw through (a picker's frames, and a prompt one of its actions asks).
    if (!this.canPaint('picker')) return;
    return paint.apply(this, args);
  }

  /** Who has the screen, the one thing every paint path asks. A closed window draws nothing; a suspended one has handed the
   * terminal over; a held one (joining a running turn) draws once, when released; an open picker draws its own frames;
   * otherwise the chat does. Frames in flight and resize coalescing are scheduling, not ownership. */
  get screenOwner(): ScreenOwner {
    if (this.closed) return 'closed';
    if (this.suspended) return 'suspended';
    if (this.paintsHeld) return 'held';
    if (this.selecting) return 'picker';
    return 'chat';
  }

  /** Whether a frame drawn by `by` may reach the screen: the chat's own paths only while it owns the screen, a picker's while
   * it or the chat does. */
  canPaint(by: 'chat' | 'picker' = 'chat'): boolean {
    const owner = this.screenOwner;
    return owner === 'chat' || (by === 'picker' && owner === 'picker');
  }

  /** True from a window starting to join a running turn until the turn is drawn. Every step of a
   * join (the prompt, the history, the live text, the calls) used to paint as it went, so the
   * screen showed the chat built up in pieces, each one moving the rows already there. Held, the
   * join paints once, with all of it. Holds are by owner: paints are held back by name, one name per place that holds: 'startup' (the phone's covered rows), 'follow' (joining a running
   * turn), 'leave' (stepping out of a turn to the board), 'remote-open' (opening a remote chat). One owner's release ends only its
   * own hold, so no other holder's release paints a half-built screen. No default owner: a shared name is what let one release
   * clear every holder. */
  private readonly paintHolds = new Set<PaintHoldOwner>();
  get paintsHeld(): boolean { return this.paintHolds.size > 0; }
  holdPaints(owner: PaintHoldOwner): void { this.paintHolds.add(owner); }
  /** Ends `owner`'s hold without painting (the caller paints its own screen next). */
  dropPaintHold(owner: PaintHoldOwner): void { this.paintHolds.delete(owner); }
  releasePaints(owner: PaintHoldOwner): void {
    if (!this.paintHolds.delete(owner) || this.paintHolds.size > 0) return;
    this.paintCurrent();
  }

  /** The last frame's live rows and live conversation made safe, by the row as built and the width. */
  safeLiveRows = { limit: 0, rows: new Map<string, string>() };

  /** How much of a pending scroll to apply now, carrying the rest.
   *
   * Transcribed from Claude Code's proportional drain, which is what it runs
   * on a terminal that is not xterm.js:
   *
   *     const step = Math.min(height - 1, Math.max(4, |delta| * 3 >> 2));
   *     if (|delta| <= step) return delta;          // small moves land whole
   *     pending = delta - step; return step;        // the rest drains later
   *
   * Three quarters of what is outstanding, never more than a screenful in one
   * frame, and at least four rows so it always finishes. A single notch is
   * three rows and lands whole and at once; a flick of three hundred notches
   * becomes a handful of bounded frames instead of three hundred full
   * repaints, which is what made the client stop forwarding the gesture. */
  pendingScroll = 0;
  /** True while the frame being drawn is the result of a scroll. */
  paintingScroll = false;
  scrollDrainTimer?: NodeJS.Timeout;

  stopDrainBatch?: () => void;

  /** One repaint per burst of wheel notches, not one per notch.
   *
   * A flick on a phone is not a few notches, it is momentum: the client
   * delivers them in bursts of three hundred and more, measured here in single
   * reads of over a thousand. Painting per notch asked the link to carry a
   * full-screen repaint for each -- in a long conversation that is about 4KB a
   * frame, so one flick is upwards of a megabyte, and the client stops
   * forwarding the gesture rather than fall further behind.
   *
   * That is the whole bug, and it is why it depended on the conversation:
   * measured on the device, a fresh chat (246 transcript rows, small frames)
   * took 221 wheel reports with the keyboard hidden, and this conversation
   * (2000 rows, full-width styled frames) took none. The same shape showed up
   * in a bare script -- plain rows 46,048 reports, styled 4KB rows 3,751.
   *
   * The offset is still updated per notch, so nothing is lost and the view
   * lands exactly where the finger left it; only the drawing is coalesced. */
  scrollPaintQueued = false;
  stopScrollBatch?: () => void;

  /** True while the reader is looking at something other than the live end. */
  get scrolledBack(): boolean { return this.alternateScrollback > 0; }

  readonly onContinue = (...args: Parameters<typeof onContinue>): ReturnType<typeof onContinue> => onContinue.apply(this, args);

  select<T>(
    title: string,
    options: readonly PickerOption<T>[],
    onAction?: (value: T, action: string) => Promise<void>,
    settings?: PickerSettings<T>,
  ): Promise<T | undefined> {
    const run = select<T>;
    return run.call(this, title, options, onAction, settings);
  }

  /** The terminal said it lost focus and has not said it got it back. One
   * that never reports focus is always looked at. */
  lookedAway(): boolean {
    return this.focus.focused === false;
  }

  /** Nothing is using this terminal: no turn, no picker, and no typed or
   * queued draft (an open palette is a typed `/`). A newer build may replace the process here. */
  idleForBuildReplace(): boolean {
    return this.screenOwner === 'chat'
      && !this.turn && !this.composer.text;
  }

}

/** The prompter's behaviour lives in ./prompter/*.ts as functions of `this`; they are its methods.
 * One table, not a forwarding method each: the forwarding was a hundred lines that said only
 * "this name is that function". */
const methods = {
  openSubView,
  closeSubView,
  subViewKey,
  paintSubView,
  subAgentActed,
  editTurnDraft,
  echoDraft,
  waitingUserMessages,
  enterAgainReady,
  turnHasAnswer,
  takeBackWaiting,
  submitWaiting,
  answerApproval,
  settleDecision,
  restoreTellingDraft,
  viewportRows,
  repaintAfterResize,
  rewrapIfWidthChanged,
  anchorBlock,
  clearTranscript,
  takeHistoryDump,
  activity,
  setPlan,
  settlePlan,
  activityEvent,
  settleThought,
  markDrawn,
  joinMark,
  joinThought,
  panel,
  panelKey,
  waitingLabel,
  updateWaitingLabel,
  joinedWaiting,
  signInScreen,
  startWaiting,
  turnStarting,
  adoptSubmission,
  toolStatus,
  turnWaits,
  waitingOnUser,
  scheduleWaitingTick,
  setBackgroundWork,
  pauseClock,
  resumeClock,
  flushWaitingSubmissions,
  leaveTurn,
  turnStopped,
  turnStopping,
  stopSettled,
  onWaitingEnded,
  stopWaiting,
  retakeScreen,
  retakeTerminalSignals,
  takeTerminalTitle,
  terminalSignals,
  notifyIfAway,
  ofThisTurn,
  settleSavedStops,
  vendorAnswered,
  phase,
  approval,
  withdrawApproval,
  askQuestions,
  questionKey,
  openQuestionCall,
  presentNextApproval,
  settleApprovals,
  statusText,
  waitingLine,
  escStops,
  waitingPalette,
  updateWaiting,
  schedulePaint,
  flushPaint,
  paintWaiting,
  paintCurrent,
  redrawScreen,
  repairNext,
  repairScreen,
  renderFrame,
  flushFrame,
  flushAlternateFrame,
  flushInlineFrame,
  showMention,
  mentionKey,
  endMention,
  jumpToMention,
  scrollTranscript,
  drainScroll,
  queueScroll,
  drainAtBatchEnd,
  scheduleScrollPaint,
  toggleLatestGroup,
  tapGroupRow,
  handleScrollKey,
  handleSelection,
  lineAtScreenRow,
  selectionText,
  followSelectionEdge,
  stepSelectionScroll,
  stopSelectionScroll,
  forgetScreenPosition,
  showTransientNotice,
  clearTransientNotice,
  suspendToShell,
  clearInteractiveFrame,
  question,
  board,
  pickerHost,
  close,
  suspend,
  resume,
};
type Methods = { [K in keyof typeof methods]: OmitThisParameter<(typeof methods)[K]> };
// eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unsafe-declaration-merging
export interface TerminalHarnessPrompter extends Methods {}
Object.assign(TerminalHarnessPrompter.prototype, methods);
