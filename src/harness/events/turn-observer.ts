/**
 * What a harness reports while a turn runs, in one place.
 *
 * Every transport used to declare its own turn input with its own callbacks,
 * and they had drifted: codex-app-server carried nine, ACP eight, the gateway
 * two, and the structured CLI adapter none at all -- it reports through
 * harness-event-adapters instead. Four event models for one UI, with nothing
 * saying what a harness owes it. Whether a plan, a thought or a rate limit
 * reached the screen depended on which of two dozen harnesses had been picked,
 * and no test could have caught the gap because there was nothing to compare
 * against.
 *
 * Every member is optional. A transport that cannot report something simply
 * does not call it, which is honest and visible here rather than implied by
 * absence in a private interface. What is NOT optional is the shape: a plan
 * entry means the same thing whichever harness produced it.
 *
 * Transport-specific launch configuration -- binaries, argv, base URLs, config
 * overrides -- is not part of this and stays with each transport, because it
 * genuinely differs.
 */
import type { SteerPort } from '../../turn/live-input.js';
import type { HarnessActivityEvent } from '../prompter.js';
import type { TurnUsage } from '../protocol/turn-usage.js';
import type { UsageReading } from '../accounts/usage-reading.js';
import type { BackgroundWorkUpdate } from '../protocol/background-agents.js';

/** One step of an agent's plan. Codex publishes `{content, status}`, ACP adds
 * a `priority`; the UI reads content and status and ignores the rest. */
export interface HarnessPlanEntry {
  content: string;
  /** Free-form as published. Normalised for display, not for logic. */
  status?: string;
  priority?: string;
}

/** A slash command an agent offers for this session. */
export interface HarnessAvailableCommand {
  name: string;
  description?: string;
  hint?: string;
}

/** A vendor's compaction as the vendor states it. `auto`: its own threshold; `idle`: the ACP adapter
 * compacting an idle conversation before its prompt cache expires (claude-agent-acp
 * idle-compaction.js); `manual`: a `/compact`. Tokens are the vendor's own count. */
export interface VendorCompactionFacts {
  trigger: 'auto' | 'idle' | 'manual';
  preTokens?: number;
  postTokens?: number;
}

/** The turn's reporting surface. Implemented by the caller, called by the
 * transport. Ordering is the transport's: these are notifications, not a
 * protocol. */
export interface HarnessTurnObserver {
  /** The harness's own id for this conversation, once it is known, so the next
   * turn can resume rather than start again. */
  onSessionId?: (id: string) => void | Promise<void>;
  /** Answer text as it streams. `replace` rewrites what has been shown so far;
   * the default appends. */
  onResponseDelta?: (text: string, mode?: 'append' | 'replace') => void;
  /** Tools starting, finishing and failing, and thinking markers. */
  onActivity?: (event: HarnessActivityEvent) => void;
  /** Reasoning as it streams, where the harness publishes it separately from
   * the answer: the WHOLE thought so far for reasoning item `id`, each call
   * replacing the last one for that id. Without an id, one standalone thought. */
  onThought?: (text: string, id?: string) => void;
  /** The model the server says is answering, each time that changes: the
   * Gateway's pick for Auto, or the model chosen. */
  onServedModel?: (model: string) => void;
  /** Something about the turn the user should be told beside the answer: the
   * vendor substituting another model, compacting the conversation. */
  onNotice?: (message: string) => void;
  /** The vendor's own record of a compaction it made (Claude Code's `compact_boundary`): what
   * started it and the context before and after. Comes beside the "Compacted" notice, not instead
   * of it -- over ACP after it (claude-agent-acp enriches the finished row with these). */
  onCompaction?: (facts: VendorCompactionFacts) => void;
  /** What the vendor says is still running in the background, each time that
   * changes: a level, not an edge, and only the kinds the record names (0 is
   * "none"; see protocol/background-agents.ts). The turn's end says `Waiting
   * for N background agents` from the agents and workflows; background
   * terminals are a footer indicator (standard section 10). */
  onBackgroundWork?: (work: BackgroundWorkUpdate) => void;
  /** The agent's plan, republished whole each time it changes. */
  onPlan?: (entries: readonly HarnessPlanEntry[], explanation?: string) => void;
  /** The agent left its read-only plan mode during the turn: the user approved
   * its plan (ClikCode's exit_plan_mode, an ACP agent's own mode change). */
  onPlanModeExit?: (plan?: string) => void;
  /** ClikCode's own agent entered plan mode itself (enter_plan_mode, approved
   * by the user): the chat stays in it for later turns. */
  onPlanModeEnter?: () => void;
  /** The turn's usage so far. Each transport normalises what its harness
   * publishes before calling this; a later call's fields replace earlier ones
   * (the readings are cumulative within one attempt). */
  onUsage?: (usage: TurnUsage) => void;
  /** The account's plan usage, when the turn itself carries it (Claude
   * Code's rate-limit windows, over its stream or ACP). */
  onQuotaReading?: (reading: UsageReading) => void;
  /** A tool or command needing a yes or no before it runs. `signal` aborts
   * when the vendor withdraws the request (answered elsewhere, the turn
   * ended): the prompt closes and the promise settles `false`. */
  onApproval?: (title: string, detail?: string, preview?: import('../../tui/render/approval-block.js').ApprovalPreview, signal?: AbortSignal,
    /** The vendor's id of the call being asked about, where it has one: the
     * decision settles that call's row instead of adding a second. */
    callId?: string) => Promise<boolean>;
  /** A real question from the harness: options, several questions, free text.
   * Absent on a surface that cannot ask; the transport then cancels the
   * question with a notice (askHarnessQuestion). Never answered for the user. */
  onQuestion?: import('./question.js').HarnessQuestionAsk;
  /** Coarse progress ("generating response", "retrying"), for the waiting line. */
  onPhase?: (phase: string) => void;
  /** Quota and limit numbers the harness volunteers mid-turn. */
  onRateLimits?: (rateLimits: unknown) => void;
  /** Published with a port while a turn can be steered, and with nothing when it can no longer be
   * (live-input.ts SteerPort): `offer` takes a message in now, or says it is not a moment it can. */
  onSteerReady?: (port?: SteerPort) => void;
  /** Slash commands the agent offers for this session. */
  onAvailableCommands?: (commands: readonly HarnessAvailableCommand[]) => void;
  /** The session/new or session/load answer, with the models the agent
   * offers: the same list model discovery would otherwise spawn the agent to
   * read. `fresh` is a new session, whose current model is the agent's
   * default; a loaded one reports the model that chat last used. */
  onSessionModels?: (answer: Readonly<Record<string, unknown>>, fresh: boolean) => void;
}
