/** What one vendor turn's transports report, folded into the checkpoint and the
 * screen: the shared observer, usage and pending work. */
import { modelSelectionKey } from '../session/reported-model.js';
import { diagnostic, lifecycle, quiet } from '../runtime/lifecycle-log.js';
import { COMPACTED, compactSetting, contextTokens, nextCompactionRecord, noteContextStep, noteVendorFloor, overWindow } from './compaction.js';
import { knownVendorMeasures, rememberVendorMeasure } from './vendor-floors.js';
import { noteVendorCompactionFacts } from './vendor-compaction.js';
import { addToTally, emptyTally, noteShadowReading, noteVendorCompaction, vendorDefaultTrigger, type ContextTally } from './context-shadow.js';
import { catalogContextWindow } from '../harness/accounts/model-catalog.js';
import { markTurn } from '../runtime/turn-latency.js';
import type { ApprovalPreview } from '../tui/render/approval-block.js';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import type { HarnessAvailableCommand, HarnessPlanEntry, HarnessTurnObserver, VendorCompactionFacts } from '../harness/events/turn-observer.js';
import { withWorkspacePaths } from '../harness/protocol/activity-view.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';
import { thoughtLabel } from '../harness/protocol/activity-events.js';
import { sessionTurnTransport } from '../harness/transport/select.js';
import { mergeBackgroundWork, type BackgroundWork, type BackgroundWorkUpdate } from '../harness/protocol/background-agents.js';
import { createPendingWorkTracker } from './pending-work.js';
import { createToolLog } from './tool-log.js';
import { createSignalTracker, type SignalCounts } from './context-signals.js';
import type { TuneBounds } from './context-tune.js';
import { unfinishedUsageRecorder } from './turn-steps.js';
import { turnSink } from './turn-output.js';
import { nativeAvailableCommands } from './vendor-process.js';
import { rememberVendorCommands } from './vendor-commands.js';
import type { VendorTurnContext } from './vendor-turn-context.js';

export type VendorTransport = ReturnType<typeof sessionTurnTransport>;

export function createVendorObserver(ctx: VendorTurnContext) {
  const { session, harness, prompter, checkpoint } = ctx;
  /** Shared by every transport: usage seen on the wire for this attempt.
   * Each report is the attempt's running total, so its fields replace. */
  let turnUsage: TurnUsage | undefined;
  let backgroundNow: BackgroundWork | undefined;
  let activeTransport: VendorTransport | undefined;
  // A compaction says "Compacting…" and "Compacted" (turn/compaction.ts), not the vendor's rows for it.
  const compacting = Boolean(ctx.run.compaction);
  // After the vendor's own compaction, its first call on the compacted thread is the floor its
  // next trigger must clear (compaction.ts noteVendorFloor); after ClikCode's, this turn's first
  // call is (its end-of-turn reading counts the turn's own work too). Each call's growth over
  // the one before sets how far past the floor the next compaction goes (compactionHeadroom).
  // Kept per harness and model too, for the next chat's first launch (turn/vendor-floors.ts).
  let floorPending = false;
  let lastContext: number | undefined;
  let largestStep = 0;
  let toldOverWindow = false;
  // A vendor that says only how full its window is (Kiro's percentage) is read against the
  // window its own model list states: without one there were no tokens, and no compaction.
  let catalogWindow: number | undefined;
  void catalogContextWindow(harness, ctx.account, ctx.model).then((window) => { catalogWindow = window; }, quiet('turn/vendor-observer'));
  const remember = (measure: { floor?: number; step?: number; window?: number }): void => {
    void rememberVendorMeasure(harness.command, ctx.model, session.id, measure);
  };
  // The same readings as the vendor's default compaction would have left them (context-shadow.ts).
  let tally: ContextTally = emptyTally();
  const claudeWindow = harness.compactThreshold?.unit === 'claude-window';
  // Where the vendor compacts by itself: observed from its own compaction records (vendor-compaction.ts).
  const defaultTrigger = (): number | undefined => {
    const known = knownVendorMeasures(harness.command, ctx.model);
    return vendorDefaultTrigger(turnUsage?.contextWindow || catalogWindow || known.window, claudeWindow, known.trigger);
  };
  const noteShadow = (used: number): void => {
    // The shadow is what ClikCode's own threshold took out. With compaction off there is none: each
    // call reads what it would have, and nothing is kept on the conversation for it -- it changed on
    // every call and was carried by every write of the row (state.write.slow, 2026-12-22).
    if (compactSetting(ctx.state.globalSettings) === 'off') {
      delete session.contextShadow;
      addToTally(tally, used, used);
      return;
    }
    const shadow = session.contextShadow ??= { removed: 0 };
    addToTally(tally, used, noteShadowReading(shadow, used, session.compaction?.at, defaultTrigger()));
  };
  const noteContext = (used: number): void => {
    noteShadow(used);
    const record = session.compaction;
    if (floorPending && noteVendorFloor(record, lastContext, used)) {
      floorPending = false;
      lifecycle('turn.vendor-floor', { harness: harness.command, floor: used, vendorFloor: record?.vendorFloor });
      remember({ floor: used });
      checkpoint.touch();
    } else if (lastContext === undefined && record && record.after === undefined && Date.parse(record.at) < ctx.startedAt) {
      record.after = used;
      checkpoint.touch();
    } else {
      const before = record?.largestStep;
      const step = noteContextStep(record, lastContext, used);
      if (step !== undefined && step > largestStep) { largestStep = step; remember({ step }); }
      if (record?.largestStep !== before) checkpoint.touch();
    }
    lastContext = used;
  };
  const noteUsage = (usage: TurnUsage): void => {
    turnUsage = { ...turnUsage, ...usage };
    if (turnUsage.contextPercent !== undefined && !turnUsage.contextWindow && catalogWindow) turnUsage.contextWindow = catalogWindow;
    const shown = turnUsage!;
    const used = contextTokens(shown);
    // Past the whole window it is no call's reading: kept on lastUsage, where the next turn lets
    // the thread go (vendor-turn.ts), but no floor, step or shadow is measured from it.
    const impossible = overWindow(shown);
    if (impossible && !toldOverWindow) {
      toldOverWindow = true;
      lifecycle('turn.context-over-window', { harness: harness.command, context: shown.contextUsed, window: shown.contextWindow });
    }
    // A compaction's own readings are of the summarizing call, not of the conversation.
    if (used !== undefined && !compacting && !impossible) noteContext(used);
    if ((shown.contextWindow ?? 0) > 0) remember({ window: shown.contextWindow });
    session.lastUsage = { ...shown, at: new Date().toISOString() };
    prompter?.setTurnUsage(shown);
  };
  /** An attempt that ends without completing -- stopped, failed, or moved to
   * another account -- still spent what it reported, on the account it ran on.
   * Taken once: the attempt's usage is cleared as it is recorded. */
  const recordUnfinishedAttempt = unfinishedUsageRecorder(ctx.state, checkpoint, () => {
    const usage = turnUsage;
    const context = tally;
    turnUsage = undefined;
    tally = emptyTally();
    return { sessionId: session.id, accountId: ctx.account.id, provider: harness.provider, model: ctx.model, startedAt: ctx.startedAt, usage, context };
  });
  const pendingWork = createPendingWorkTracker(harness.command);
  /** The response-delta rule, in one place: to the checkpoint and to the
   * screen alike, so what is shown and what is saved cannot differ. */
  const sink = turnSink(checkpoint, prompter);
  const toolLog = createToolLog();
  // What the turn shows about lost context, for auto-tune (turn/context-signals.ts).
  const signals = createSignalTracker(session.readFiles ??= [], session.workspace);
  const onActivity = (event: HarnessActivityEvent): void => {
    pendingWork.note(event);
    toolLog.note(event);
    if (event.kind === 'tool-done' || event.kind === 'tool-error') lifecycle('turn.tool', { ...toolLog.finished(event) });
    if (compacting) return;
    signals.note(event as Parameters<typeof signals.note>[0]);
    sink.activity(withWorkspacePaths(event, session.workspace));
  };
  /** A transport's thought is the whole of it so far: one row per id,
   *  replaced as it grows (activity-events.ts thoughtLabel). */
  const onThought = (thought: string, id?: string): void => {
    markTurn('first-thought');
    const label = thoughtLabel(thought);
    if (label) onActivity({ kind: 'thinking', label, ...(id ? { id } : {}) });
  };
  /** A vendor thread stays on the transport that created it (select.ts),
   * unless ACP and the CLI share its store and it is tied to neither. */
  const keepTransport = (transport: VendorTransport | undefined): void => {
    if (harness.acp?.sharedSessions) return;
    if (transport === 'acp') session.nativeTransport ??= transport;
    if (transport === 'acp-cli') session.nativeTransport ??= harness.turn?.output === 'text' ? 'text-cli' : 'structured-cli';
  };
  const onSessionId = async (nativeSessionId: string): Promise<void> => {
    if (session.nativeSessionId === nativeSessionId && !session.nativeSessionPreallocated) return;
    session.nativeSessionId = nativeSessionId;
    session.nativeThreadAccountId = ctx.account.id;
    keepTransport(activeTransport);
    delete session.nativeSessionPreallocated;
    await checkpoint.persistNow();
  };
  /** The observer members every transport implements identically. Each
   * transport spreads this and then overrides only what genuinely differs
   * for it (codex's rate limits and steering, the structured CLI's own idle
   * bookkeeping) -- so a member absent from a transport's literal is a
   * deliberate default, not a forgotten one. */
  let modelSelection = modelSelectionKey(session);
  const sharedObserver = {
    onActivity, onThought, onUsage: noteUsage,
    onServedModel: (model: string): void => {
      ctx.model = model;
      session.reported = { ...session.reported, at: new Date().toISOString(), model, modelSelection };
      checkpoint.touch();
    },
    // The vendor's own count of what still runs in the background, by kind:
    // agents and workflows are carried to the turn's end line (checkpoint
    // turnEnd), terminals only live; shown to the windows following it.
    onBackgroundWork: (update: BackgroundWorkUpdate): void => {
      backgroundNow = mergeBackgroundWork(backgroundNow, update);
      if (session.pendingTurn) {
        // Terminals stay live-only: a saved turn must not claim one is
        // still running on the next open. A command's end is told once, live.
        const { terminals: _live, ended: _ended, ...ends } = backgroundNow ?? {};
        const kept = mergeBackgroundWork(undefined, ends);
        if (kept) session.pendingTurn.background = kept; else delete session.pendingTurn.background;
        if (kept?.agents) session.pendingTurn.pendingBackground = kept.agents; else delete session.pendingTurn.pendingBackground;
        checkpoint.pendingChanged();
      }
      prompter?.setBackgroundWork?.(backgroundNow);
    },
    onResponseDelta: compacting ? () => undefined : sink.response,
    onPhase: (phase: string) => { if (!compacting) prompter?.phase(phase); },
    onNotice: (message: string) => {
      diagnostic('vendor.notice', message);
      // The vendor compacted its thread by itself (its own threshold, turn/compaction.ts), mid-turn: the
      // conversation keeps it as it keeps one ClikCode ran -- the next turn is told where the whole
      // conversation is, and recall (search/recall.ts) searches what came before it.
      if (message === COMPACTED && !compacting) {
        noteVendorCompaction(tally, session.contextShadow, defaultTrigger());
        session.compaction = nextCompactionRecord(session.compaction, session.messages?.length ?? 0, { noteRecord: true });
        floorPending = true;
        lifecycle('turn.vendor-compacted', { harness: harness.command, through: session.compaction.through, context: session.lastUsage?.contextUsed });
        checkpoint.touch();
      }
      if (!compacting) prompter?.activity(message);
    },
    onCompaction: (facts: VendorCompactionFacts) => noteVendorCompactionFacts({
      harness: harness.command, model: ctx.model, conversation: session.id, settings: ctx.state.globalSettings,
      window: turnUsage?.contextWindow || catalogWindow,
    }, facts),
    onPlan: (entries: readonly HarnessPlanEntry[]) => {
      // Kept on the session too: a provider taking the conversation over is
      // told the todos still open (session/canonical.ts).
      session.plan = { entries: entries.map((entry) => ({ ...entry })), at: new Date().toISOString() };
      checkpoint.touch();
      prompter?.setPlan(entries);
    },
    // A native harness runs its OWN tools, so ClikCode has no rule to
    // remember on its behalf -- and with no rule offered the prompter never
    // returns 'always' anyway. Collapsed to a boolean here so that boundary
    // is stated rather than implied.
    // Told-instead never reaches here: the worker's observer answers only yes
    // or no, and a window sends the told text itself after the denial.
    onApproval: async (title: string, detail?: string, preview?: ApprovalPreview, signal?: AbortSignal, callId?: string) => (await prompter?.approval(title, detail, preview, undefined, signal, callId)) === true,
    // Only where the screen can ask: a missing member is how a transport
    // learns to cancel the question with a notice instead of hanging on it.
    ...(prompter?.askQuestions ? { onQuestion: (request, signal) => prompter.askQuestions!(request, signal) } : {}),
    onAvailableCommands: (commands: readonly HarnessAvailableCommand[]) => {
      nativeAvailableCommands.set(session.id, commands);
      // For the windows: this runs in the session worker (vendor-commands.ts).
      void rememberVendorCommands(harness.command, commands);
    },
  } satisfies HarnessTurnObserver;
  return {
    sharedObserver, onActivity, onSessionId, keepTransport, recordUnfinishedAttempt, pendingWork,
    /** The attempt's usage so far. */
    usage: (): TurnUsage | undefined => turnUsage,
    /** The attempt's context readings, beside the vendor-default shadow of them. */
    contextTally: (): ContextTally => tally,
    /** This turn's auto-tune signals; undefined for a compaction turn. */
    signals: (request: string): SignalCounts | undefined => compacting ? undefined : signals.counts(request),
    /** The bounds auto-tune keeps this model's level in. */
    tuneBounds: (): TuneBounds => {
      const known = knownVendorMeasures(harness.command, ctx.model);
      const window = turnUsage?.contextWindow || catalogWindow || known.window;
      return { ...(known.floor !== undefined ? { floor: known.floor } : {}), ...(window ? { window } : {}) };
    },
    /** The per-attempt resets, and the transport this attempt runs on. */
    beginAttempt(transport: VendorTransport): void {
      activeTransport = transport;
      modelSelection = modelSelectionKey(session);
    },
    resetAttempt(): void {
      turnUsage = undefined;
      tally = emptyTally();
      pendingWork.reset();
    },
  };
}

export type VendorObserver = ReturnType<typeof createVendorObserver>;
