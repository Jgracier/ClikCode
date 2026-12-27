/** ClikCode's own agent turn, using Gateway or a local model for inference. */
import { modelSelectionKey } from '../session/reported-model.js';
import { diagnostic } from '../runtime/lifecycle-log.js';
import { agentMcpServer, gatewayAgentSession, gatewayRunLifecycle, type GatewayAgentSession, type GatewayRunOutcome } from '../platform/gateway.js';
import type Conf from 'conf';
import { routeMcpServers } from '../platform/gateway.js';
import { gatewayConnection } from '../platform/gateway-connection.js';
import { modelClientForSession, type LocalModelHooks } from '../agent/models/for-session.js';
import { sessionSandboxMode } from '../agent/sandbox.js';
import { isClikCodeAgent, isGatewayService } from '../session/route.js';
import { LiveSettings } from './live-settings.js';
import { discardInterruptedTurn } from './turn-journal.js';
import { isModelStartPhase } from '../harness/protocol/turn-pace.js';
import { agentTurnUsage, runAgentSessionTurn } from '../platform/gateway.js';
import { turnStopReason, type TurnUsage } from '../harness/protocol/turn-usage.js';
import { localModelTurnHooks } from '../commands/ai/local-model.js';
import { completeTurnCheckpoint, finishTurnCheckpoint, startTurnCheckpoint } from './turn-journal.js';
import type { TurnRunOptions } from './session-turn.js';
import type { HarnessSession, HarnessState } from '../session/model.js';
import { emitHarnessOutput } from '../harness/output.js';
import { prepareAttachments } from '../session/attachments.js';
import { setPlanMode, unfinishedUsageRecorder } from './turn-steps.js';
import { isTurnCancelled } from '../agent/cancellation.js';
import { agentTurnFailureKind } from './failover.js';
import { turnModelError } from './model-refusal.js';
import { usageExhaustedMessage } from './usage-exhausted.js';
import { signInGatewayForTurn } from '../platform/gateway.js';
import { seedAgentConversation } from './agent-history.js';
import { BYTES_PER_TOKEN } from '../agent/token-measure.js';
import { workingSize } from './context-tune.js';
import { readBudgetFor } from '../agent/turn-runtime.js';
import { ConversationStore } from '../agent/conversation.js';
import { stateDirectory } from '../session/store/paths.js';
import { lifecycle, fallback } from '../runtime/lifecycle-log.js';
import { withMoveNote, withResourceNotes, withRoleNote } from './resource-notes.js';

/** The account and model as the user has them now, before each model step.
 * Leaving this agent route hands the conversation to that account without
 * ending it. A client that cannot be rebuilt keeps the previous one: a bad
 * setting is logged, not thrown as a failed turn. */
export function stepClientRefresher(input: {
  session: HarnessSession; config: Conf; agentModel: string | undefined; live: LiveSettings;
  /** A model on this machine: held for the turn, as the turn's first client was. */
  local?: LocalModelHooks;
  current: () => Awaited<ReturnType<typeof modelClientForSession>>;
  adopt: (client: Awaited<ReturnType<typeof modelClientForSession>>) => void;
}) {
  const { session, config, live } = input;
  return async () => {
    if (!isClikCodeAgent({ route: live.route })) {
      lifecycle('turn.switch', { route: live.route });
      return 'switch' as const;
    }
    // Model, effort and speed are the worker's live settings, read before every model step: a change
    // made while the turn runs applies to the next call, not to the next turn.
    const model = live.model ?? null;
    const effort = live.effort ?? session.effort;
    if (model === session.model && effort === session.effort && live.speed === session.speed) return undefined;
    const before = { model: session.model, effort: session.effort, speed: session.speed, source: session.source };
    // A source is a choice about one model.
    if (model !== session.model) delete session.source;
    session.model = model;
    session.effort = effort;
    session.speed = live.speed;
    try {
      // The same effective session the turn started with: the agent's own
      // model, unless the conversation chose one.
      const next = await modelClientForSession(input.agentModel && !session.model ? { ...session, model: input.agentModel } : session, config, input.local);
      input.adopt(next);
      return next;
    } catch (error) {
      Object.assign(session, before);
      diagnostic('turn.model-settings-unapplied', error instanceof Error ? error.message : String(error));
      return input.current();
    }
  };
}

/** A turn on a route that runs ClikCode's own agent: the Gateway, or
 * ClikCode Local. */
export async function runAgentTurn(input: {
  config: Conf; state: HarnessState; session: HarnessSession; prompt: string; signal?: AbortSignal; run: TurnRunOptions;
}): Promise<'continue' | 'resend' | void> {
  // A model on this machine is held for this turn, and let go when it is over however it ends: the window that sent the
  // turn holds it only for the chat it shows, and it may leave the chat while the turn runs. Its load shows on the turn's
  // own line, in every window following it.
  const { prompter } = input.run;
  const local = input.session.route === 'clikcode-local'
    ? localModelTurnHooks(input.session.id, prompter?.phase ? (label) => prompter.phase!(label) : undefined) : undefined;
  try {
    const { config, session, signal } = input;
    const agentId = session.route === 'gateway' ? session.gatewayAgentId : undefined;
    if (!agentId || !input.prompt.trim()) return await runAgentTurnOn(input, local);

    const connection = gatewayConnection(config);
    const agent = await gatewayAgentSession(config, { ...session, gatewayAgentId: agentId }, signal, connection);
    const { runId } = agent;
    const controller = new AbortController();
    const turnSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let checking = false;
    const watch = setInterval(() => {
      if (checking || turnSignal.aborted) return;
      checking = true;
      void gatewayRunLifecycle(connection, agentId, { statusRunId: runId }, turnSignal)
        .then((stopped) => { if (stopped) controller.abort(); })
        .catch((error: unknown) => { if (!turnSignal.aborted) diagnostic('turn.gateway-run-status', String(error)); })
        .finally(() => { checking = false; });
    }, 8_000);
    let outcome: GatewayRunOutcome = 'failed';
    try {
      const result = await runAgentTurnOn({ ...input, signal: turnSignal }, local, agent);
      outcome = result || turnSignal.aborted ? 'cancelled' : 'succeeded';
      return result;
    } catch (error) {
      if (turnSignal.aborted || isTurnCancelled(error)) outcome = 'cancelled';
      throw error;
    } finally {
      clearInterval(watch);
      controller.abort();
      await gatewayRunLifecycle(connection, agentId, { finish: { id: runId, outcome } })
        .catch((error: unknown) => diagnostic('turn.gateway-run-finish', String(error)));
    }
  } finally { await local?.release(); }
}

async function runAgentTurnOn(input: {
  config: Conf; state: HarnessState; session: HarnessSession; prompt: string; signal?: AbortSignal; run: TurnRunOptions;
}, local: ReturnType<typeof localModelTurnHooks> | undefined, agent?: GatewayAgentSession): Promise<'continue' | 'resend' | void> {
  const { config, state, session, prompt, signal, run } = input;
  const prompter = run.prompter;
  const liveSettings = run.liveSettings ?? new LiveSettings(session);
  const gatewayService = isGatewayService(session);
  // Attribution for the invocation log and the output payload: the route's
  // own name, so ClikCode Local turns are never counted as Gateway usage.
  const attributedTo = gatewayService ? 'gateway' : 'clikcode-local';
  const text = prompt.trim();
  if (!text) throw new Error('prompt is required');
  const prepared = await prepareAttachments(session.attachments ?? []);
  // Images are not refused: the agent loop runs on this machine and reads the
  // attached files with its own tools (run-turn.ts names them).
  // Resource notes ClikCode held for this conversation ride the same way (turn/resource-notes.ts).
  const turnText = withRoleNote(session, withMoveNote(session, withResourceNotes(session.id, `${text}${prepared.textContext}`)));
  // Before the checkpoint, so a route that cannot serve a turn (the Gateway
  // not signed in, ClikCode Local's engine absent) fails without recording
  // a turn that never ran.
  // ClikCode Local shows its model coming up here, on the turn's line (stderr headless): this is where it is
  // loaded, inside the turn, so a window can leave or stop it meanwhile like any other turn.
  const localHooks = local;
  let modelClient: Awaited<ReturnType<typeof modelClientForSession>>;
  // The agent's own model, unless the conversation chose one.
  const modelSession = agent?.model && !session.model ? { ...session, model: agent.model } : session;
  try { modelClient = await modelClientForSession(modelSession, config, localHooks); }
  finally { localHooks?.done(); }
  /** The account and model as the user has them now, before each model
   * step. Leaving this agent route hands the conversation to that account
   * without ending it. */
  const modelClientForStep = stepClientRefresher({
    session, config, agentModel: agent?.model ?? undefined, live: liveSettings, ...(localHooks ? { local: localHooks } : {}),
    current: () => modelClient, adopt: (next) => { modelClient = next; },
  });
  const agentServer = agent ? agentMcpServer(config, agent) : undefined;
  const startedAt = Date.now();
  const checkpoint = await startTurnCheckpoint(state, session, text, run);
  let turnUsage: TurnUsage | undefined;
  /** The turn's usage went into the invocation log: once, however it ended. */
  let usageRecorded = false;
  const recordUnfinished = unfinishedUsageRecorder(state, undefined, () => {
    if (usageRecorded) return undefined;
    usageRecorded = true;
    // Every model step reported its running total through onUsage: a turn
    // stopped, failed or handed on mid-way spent that much all the same.
    return {
      sessionId: session.id, accountId: attributedTo, provider: session.provider ?? attributedTo,
      model: (gatewayService ? session.reported?.model : undefined) ?? session.model, startedAt, usage: turnUsage,
    };
  });
  // The agent remembers what it ran itself. Turns that ran elsewhere -- the
  // conversation moved here from another harness, or was away on one since --
  // go into its memory first (agent-history.ts), so the model the Gateway
  // serves starts from the conversation, not from this prompt alone.
  const memory = new ConversationStore(stateDirectory(), session.id);
  let held: Awaited<ReturnType<typeof seedAgentConversation>> = { total: 0, seeded: 0 };
  let memoryBytes = 0;
  let agentText = turnText;
  let seededOk = false;
  // Steers handed to the agent's queue: any the model never saw go back to the queue (onSteersUndelivered).
  const accepted: Array<import('./live-input.js').LiveTurnSubmission> = [];
  // The coding agent runs here, on this machine; the model server supplies
  // the model step and nothing else. A server that cannot serve one fails the
  // turn with its own reason (for-session.ts gatewayErrorMessage).
  // What this agent's model reads is held within the conversation's working size (context-tune.ts workingSize): the
  // threshold where one is set, else this model's tuned level. Compaction off leaves compacting to a vendor, and this agent
  // has none, so off bounded it only by the window: an Orchestrator on a 4M-window model sent 967k tokens a turn
  // (2026-12-23). What is older stays reachable (hindsight, the record file).
  const contextLimit = workingSize(state.globalSettings, attributedTo, session.model ?? null, modelClient.contextHints?.contextWindow);
  const readLimit = readBudgetFor(modelClient, contextLimit);
  // A /compact let the agent's memory go (compaction-run.ts compactByRewrite): it is seeded afresh with half of what this model works
  // with, as a vendor's rewritten thread is (vendor-thread-takeup.ts), so it is not due again at once.
  const rewrite = Boolean(session.compaction?.rewrite);
  const seedLimit = rewrite
    ? Math.min(readLimit ?? Infinity, Math.floor(workingSize(state.globalSettings, attributedTo, session.model ?? null, modelClient.contextHints?.contextWindow) / 2))
    : readLimit;
  try {
    held = await seedAgentConversation({
      session, stateDir: stateDirectory(), ...(modelClient.contextHints?.contextWindow ? { contextWindow: modelClient.contextHints.contextWindow } : {}),
      ...(seedLimit ? { readableTokens: seedLimit } : {}),
    });
    if (rewrite) delete session.compaction!.rewrite;
    if (held.seeded) lifecycle('thread.take-up', { harness: attributedTo, how: 'agent-memory', turns: held.total, seeded: held.seeded });
    session.agentThreadTurns = held.total;
    memoryBytes = await memory.size();
    seededOk = true;
    // What the agent's view of its memory has left behind and the request clearly points at, after the
    // request (search/recall.ts). Time-boxed; most turns add nothing.
    const hints = modelClient.contextHints;
    const readable = readLimit ?? (hints?.contextWindow ? Math.floor(hints.contextWindow * 0.75) : undefined);
    const { agentRecallBoundary, withRecall } = await import('../search/recall.js');
    agentText = await withRecall({
      sessionId: session.id, query: text, hasHindsight: true,
      boundary: agentRecallBoundary(session.messages ?? [], memoryBytes, readable, BYTES_PER_TOKEN),
    }, turnText);
    // The Gateway refused this machine's sign-in before anything ran: sign in
    // (sign-in-for-turn.ts) and ask again, once, as a vendor turn does.
    // Not the shared failover step (account-routing.ts accountAfterFailure), on purpose: that step
    // moves a turn among state.accounts of one provider, and this route has none -- the Gateway is
    // the one sign-in of this machine (attributed 'gateway'/'clikcode-local', no account record), so
    // there it could only mark nothing and end "All accounts exhausted". The fix here is signing the
    // machine in again, taking the request back out of the agent's memory and rebuilding the model
    // client. Nor is the 'account-switch' stop below a failover: it is the user moving the
    // conversation to an account between model steps (stepClientRefresher), which session-turn.ts
    // follows by running the request there.
    let signInTried = false;
    let harnessTurn: Awaited<ReturnType<typeof runAgentSessionTurn>>;
    for (;;) {
      harnessTurn = await runAgentSessionTurn({
        session, prompt: agentText, modelClient, modelClientForStep,
        ...(contextLimit ? { contextLimit } : {}),
        currentPermissionMode: async () => liveSettings.permissionMode,
        currentSandbox: () => sessionSandboxMode(liveSettings.sandbox),
        currentPlanMode: () => liveSettings.planMode === true,
        // ClikDeploy's own account tools come with the Gateway.
        // Through the same proxy as a vendor session's: one key choice with the step-up, and an admin change asks for the code itself.
        mcpServers: [...routeMcpServers(session, liveSettings.permissionMode), ...(agentServer ? [agentServer] : [])],
        ...(agent?.system ? { agentInstructions: agent.system } : {}),
        ...(prompter ? { prompter } : {}),
        ...(signal ? { signal } : {}),
        // The request is in the agent's memory from here: counted at once and saved, not in the `finally` a
        // killed worker never reaches -- or the next worker writes this turn into memory a second time.
        onRemembered: async () => { session.agentThreadTurns = held.total + 1; checkpoint.touch(); await checkpoint.flush(); },
        ...(prepared.images.length ? { images: prepared.images } : {}),
        // What streams is saved as it streams, as on every other route: a
        // worker that dies mid-turn leaves the answer so far, not nothing.
        onResponseDelta: (delta, mode) => checkpoint.response(delta, mode ?? 'append'),
        onActivity: (event) => checkpoint.activity(event),
        // A private model finding a server or loading is the turn's progress: saved, so no list calls it stalled.
        onPhase: (phase) => { if (isModelStartPhase(phase)) checkpoint.waitingOnModel(phase); },
        onUsage: (usage) => {
          turnUsage = { ...turnUsage, ...usage };
          session.lastUsage = { ...turnUsage, at: new Date().toISOString() };
        },
        // The model that answered, where a vendor's own report of its model
        // goes (vendor-cli-attempt.ts): the status line and the editor name it,
        // and for Auto it is the only place that says which model it was.
        // The plan was approved: the chat leaves plan mode, saved with the turn.
        onPlanModeExit: () => setPlanMode(session, checkpoint, prompter, false),
        // The agent asked to plan and the user agreed: the chat stays in plan mode.
        onPlanModeEnter: () => setPlanMode(session, checkpoint, prompter, true),
        onServedModel: (served) => {
          // Auto stays Auto: a Gateway that names its pick is not echoed back onto the chat.
          if (!session.model && !session.gatewayAgentId) return;
          session.reported = { ...session.reported, at: new Date().toISOString(), model: served, modelSelection: modelSelectionKey(session) };
          checkpoint.touch();
          prompter?.render(session);
        },
        // The loop takes steering before each model step (run-turn.ts). What it took in is kept to hand back
        // if the turn ends before the model hears it (onSteersUndelivered).
        onSteerReady: (port) => run.liveInput?.setSteerPort(port ? {
          offer: async (steerText, submission) => {
            const taken = await port.offer(steerText, submission);
            if (taken && submission.kind !== 'note') accepted.push(submission);
            return taken;
          },
        } : undefined),
        onSteersUndelivered: async (texts) => {
          // What the broker was recording as the turn closed lands first, so the steer is taken off the turn after it is on it.
          await run.liveInput?.settled();
          for (const text of texts) {
            const at = accepted.findIndex((item) => item.text === text.trim());
            if (at < 0) continue;
            const [submission] = accepted.splice(at, 1);
            await checkpoint.requeueSteer(submission);
          }
        },
      });
      const nothingRan = harnessTurn.steps === 0 && !session.pendingTurn?.response?.trim();
      if (!harnessTurn.isError || !gatewayService || signInTried || !nothingRan
        || agentTurnFailureKind(harnessTurn) !== 'authentication-required') break;
      signInTried = true;
      if (!await signInGatewayForTurn(config, prompter, signal)) break;
      // What the refused attempt wrote to the agent's memory (the request) is
      // taken back: the retry writes it again.
      await memory.truncate(memoryBytes);
      modelClient = await modelClientForSession(modelSession, config, localHooks);
    }
    if (harnessTurn.stopReason === 'account-switch') {
      recordUnfinished('stopped');
      const progressed = Boolean(harnessTurn.text.trim() || harnessTurn.steps > 0);
      if (!progressed) {
        await discardInterruptedTurn(session.id, text);
        return 'resend';
      }
      await completeTurnCheckpoint(session, checkpoint, harnessTurn.text);
      return 'continue';
    }
    if (harnessTurn.isError) {
      // Out of Gateway usage is the outcome every provider's running out is
      // (account-routing.ts terminalFailoverError): "All accounts exhausted",
      // which offers Resume in on another provider. The Gateway's own words
      // (what it ran out of, where to add credit) stay on the turn.
      if (gatewayService && agentTurnFailureKind(harnessTurn) === 'quota-exhausted') {
        diagnostic('turn.gateway-quota', harnessTurn.text);
        throw new Error(usageExhaustedMessage());
      }
      throw turnModelError(harnessTurn.text || `${attributedTo} harness turn failed`, harnessTurn);
    }
    const usage = { ...agentTurnUsage(harnessTurn.usage), ...turnUsage };
    // The loop's own reason wins where it ended the turn early (no progress, a model error).
    const loopStop = turnStopReason(harnessTurn.stopReason);
    if (loopStop && loopStop !== 'completed') usage.stopReason = loopStop;
    usageRecorded = true;
    const harnessInvocation = {
      sessionId: session.id, accountId: attributedTo, provider: session.provider ?? attributedTo,
      // The model that answered: for Auto the session names none.
      model: (gatewayService ? session.reported?.model : undefined) ?? session.model, startedAt, usage,
      // Which context profile the agent ran under, so an evaluation can
      // attribute time and quality to it (agent/context-profile.ts).
      contextProfile: harnessTurn.contextProfile,
    };
    const completedText = await finishTurnCheckpoint({
      state, session, checkpoint, invocation: harnessInvocation, prompter, response: harnessTurn.text,
      // The account the turn ran on: the one the loop attributed it to.
      account: state.accounts.find((item) => item.id === attributedTo),
    });
    if (harnessTurn.stalled) diagnostic('turn.stalled-call', 'The agent stopped repeating a call that kept failing and explained instead.');
    if (!prompter) {
      emitHarnessOutput({
        session, text: completedText, invocation: harnessInvocation,
        usage: {
          attributedBy: attributedTo, ...usage,
          ...(harnessTurn.contextProfile ? { contextProfile: harnessTurn.contextProfile } : {}),
        },
      });
    }
  } catch (error) {
    recordUnfinished(isTurnCancelled(error) ? 'stopped' : 'error');
    throw error;
  } finally {
    // The turn is in the agent's memory once it wrote to it -- also when the
    // turn then failed or was stopped, which leaves its prompt there.
    if (seededOk && await memory.size().catch(fallback('turn/agent-turn', 0)) > memoryBytes) session.agentThreadTurns = held.total + 1;
    checkpoint.touch();
    await checkpoint.flush();
  }
}
