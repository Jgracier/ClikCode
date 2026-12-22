/** What a running turn may tell whoever is watching it -- and, in the one
 * case that blocks on an answer (approval), ask.
 *
 * TerminalHarnessPrompter satisfies this structurally, with no `implements`
 * needed: TypeScript checks the shape, not the declaration. That is
 * deliberate. The turn code must never import the concrete class (a real TUI
 * renderer, ANSI painting and all) merely to type its own parameter -- a
 * worker's own broadcaster to attached remote clients satisfies the exact
 * same interface without being a terminal at all, or importing one.
 */
import type { HarnessActivityEvent } from '../harness/prompter.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';
import type { BackgroundWork } from '../harness/protocol/background-agents.js';
import type { HarnessSession } from '../session/model.js';
import type { PlanEntry } from '../tui/render/plan-block.js';
import type { ApprovalPreview } from '../tui/render/approval-block.js';
import type { ApprovalAnswer } from '../harness/prompter.js';
import type { LiveTurnInputResult, TakeBackOutcome } from './live-input.js';
import type { TurnMarkJournal } from './turn-marks.js';

export interface TurnObserver {
  render(session: HarnessSession, account?: string, notice?: string): void;
  response(text: string, mode?: 'append' | 'replace'): void;
  activity(message: string): void;
  activityEvent(event: HarnessActivityEvent): void;
  phase(message: string): void;
  approval(title: string, detail?: string, preview?: ApprovalPreview, rule?: string, signal?: AbortSignal, callId?: string): Promise<ApprovalAnswer>;
  /** A vendor's question (options, several questions, free text). Absent where
   * the surface cannot ask: the turn then cancels the question with a notice. */
  askQuestions?(request: import('../harness/events/question.js').HarnessQuestionRequest, signal?: AbortSignal): Promise<import('../harness/events/question.js').HarnessQuestionResult>;
  /** Shared computer tools can outlive the vendor's final response while awaiting the user. */
  waitForComputerTools?(signal?: AbortSignal): Promise<void>;
  setPlan(entries: readonly PlanEntry[]): void;
  setTurnUsage(usage: TurnUsage): void;
  /** Background work the vendor says is still running, by kind, as the whole
   * level (undefined = none): agents and workflows are what the turn's end
   * line says it waits for; terminals are a footer indicator while any run.
   * Optional: a surface that draws the end line from the saved turn alone
   * has nothing to do live. */
  setBackgroundWork?(work: BackgroundWork | undefined): void;
  startWaiting(
    message: string,
    onCancel?: (restoreDraft: boolean) => void,
    onSubmit?: (text: string, id?: string) => Promise<LiveTurnInputResult>,
    /** A ClikCode slash command typed during the turn: queued, then run when
     * the turn ends. See tui/slash/queue.ts. */
    onCommand?: (text: string) => Promise<LiveTurnInputResult>,
    /** Stop showing this turn and leave it running, where that is possible
     * (a worker's turn: the worker keeps it, and any window can follow it). */
    onLeave?: () => void,
    /** Take a waiting message back out of the queue to edit (Esc). */
    onTakeBack?: (id: string) => Promise<TakeBackOutcome>,
    /** Put the oldest waiting user message into the chat (Enter again).
     *  The turn is not stopped. */
    onSendWaiting?: () => void,
  ): void;
  stopWaiting(refresh?: boolean): void;
  /** The turn's journal exists now: send it the turn's thoughts, plan,
   * notices and approval outcomes, and number rows from its counter, so what
   * is shown and what is saved agree (turn-marks.ts). Optional: a surface
   * that keeps no copy of its own has nothing to hand over. */
  bindJournal?(journal: TurnMarkJournal | undefined): void;
  /** Runs a vendor sign-in somewhere with a terminal. A worker has none, so
   * it asks its client; absent, the turn signs in where it runs. */
  signIn?(request: SignInRequest, signal?: AbortSignal): Promise<void>;
}

/** How a sign-in run for a worker ended without signing in. `unavailable`:
 * nobody here can sign in (no window open, a script), so nothing was
 * attempted. `cancelled`, `failed`: the window that ran it said so. */
export type SignInOutcome = 'cancelled' | 'failed' | 'unavailable';

/** A sign-in that ended without signing in (TurnObserver.signIn), its
 * outcome already said wherever it needed saying. */
export class SignInEnded extends Error {
  constructor(message: string, readonly outcome: SignInOutcome) { super(message); }
}

/** A sign-in a turn needs, run where the user is (TurnObserver.signIn).
 * `name`: what the user is signing in to (`Hermes › nous`). */
export type SignInRequest =
  /** A vendor's own login. `command`: the harness, resolved again where it runs. */
  | { kind?: 'vendor'; command: string; argv: readonly string[]; environment: Record<string, string>; name: string; provider?: string }
  /** The Gateway's device sign-in (gateway/sign-in-for-turn.ts). */
  | { kind: 'gateway'; name: string }
  /** An MCP server of ClikCode's own agent (agent/mcp/oauth.ts): `name` is the server's, as `clikcode mcp login <name>` takes it. */
  | { kind: 'mcp'; name: string };
