import { ResourceBusyError, resourceBusyResult } from '../worker/resource-admission.js';
import { retainToolOutput } from './tool-output.js';
/** Running a step's tool calls: validation, hooks, the permission decision and
 * its approval, the tool itself under the turn's abort, and the results' record. */
import { scrubSecrets } from './computer/secret-scrubber.js';
import { toolOutputCap } from './context.js';
import { claudeToolName } from './hooks.js';
import { addPermissionAllowRule, buildApprovalPrompt, decidePermission, parsePermissionRules, suggestPermissionRule, visibleTools } from './permissions.js';
import { validateAgainstSchema } from './schema-validate.js';
import { eventOutputPreview } from './security.js';
import { sessionState } from './session-state.js';
import { isTurnCancelled, turnCancelledError } from './cancellation.js';
import type { ConversationItem, AgentTurnInput, AgentTurnResult, ModelToolCall } from './model-client.js';
import type { SubagentCall, ToolContext, ToolDefinition, ToolRunResult } from './tool-contract.js';
import { recordUsage } from './usage.js';
import { createSubagentRunner } from './subagent.js';
import { FAIL_STREAK_LIMIT, REPEAT_CHECKED, REPEAT_NOTE_AT, REPEAT_STOP_AT, STALL_LIMIT } from './stall.js';
import type { AiHarnessPermissionMode } from '../harness/definition.js';
import { lifecycle, quiet } from '../runtime/lifecycle-log.js';
import { firstErrorLine } from '../turn/tool-log.js';
import type { ApprovalPreview } from '../tui/render/approval-block.js';
import { abortable, type CallOutcome, SHELL_TOOLS, stableStringify, categoryForTool } from './turn-support.js';
import { steerAlert, type TurnRuntime } from './turn-runtime.js';
import { currentToolName } from './computer/tool-names.js';

const STREAM_EVENT_INTERVAL_MS = 150;
/** Read results one step may bring in. */
const MIN_STEP_RESULT_BYTES = 40 * 1024;
const MAX_STEP_RESULT_BYTES = 160 * 1024;
/** About 10K tokens for a small window, more for a large one: a model with room should not be sent back for the rest of a batch of reads. */
const stepResultBytes = (contextWindow: number | undefined): number => Math.min(MAX_STEP_RESULT_BYTES, Math.max(MIN_STEP_RESULT_BYTES, Math.floor((contextWindow ?? 0) * 0.4)));

/** Plan mode the user set while this turn runs, onto the session the loop reads. */
export function applyLivePlan(rt: TurnRuntime): void {
  const read = rt.input.currentPlanMode;
  if (!read) return;
  let on: boolean;
  try { on = read(); } catch { /* fallback-ok: the plan mode the turn started with stands */ return; }
  // The setting at the turn's start is the baseline. Only a change after it is
  // the user's: enforcing the level on every step turned plan mode back on the
  // moment the agent's approved plan turned it off.
  if (on === rt.livePlanSeen) return;
  rt.livePlanSeen = on;
  if (on !== rt.session.plan.active) rt.session.plan = { ...rt.session.plan, active: on };
}

function sandboxNow(input: AgentTurnInput): AgentTurnInput['sandbox'] {
  if (!input.currentSandbox) return input.sandbox;
  try {
    return input.currentSandbox() ?? input.sandbox;
  } catch { /* fallback-ok: the sandbox the turn started with stands */
    return input.sandbox;
  }
}

/** Builds what a turn's tool calls run with: its sub-agent runner and approval queue. */
export function createToolRunner(rt: TurnRuntime, runTurn: (input: AgentTurnInput) => Promise<AgentTurnResult>) {
  const { input, signal, cwd, addDirs, tools, session, scope, turnRules } = rt;
  let approvalChain: Promise<unknown> = Promise.resolve();
  // One prompt at a time: parallel reads, and parallel sub-agents, must not stack dialogs.
  // The mode as the user has it NOW (input.currentPermissionMode reads it back
  // from where /permissions saved it); unreadable falls back to the mode the
  // turn started with, never to a more permissive one.
  const permissionModeNow = async (): Promise<AiHarnessPermissionMode> => {
    try {
      return (await input.currentPermissionMode?.()) ?? input.permissionMode;
    } catch {
      // fail-open-ok: the turn's own starting mode is the fallback, exactly as before this lookup existed.
      return input.permissionMode;
    }
  };
  const queueApproval = <T>(ask: () => Promise<T>): Promise<T> => {
    const next = approvalChain.then(ask);
    approvalChain = next.catch(quiet('agent/turn-tools'));
    return next;
  };
  const onApproval = input.onApproval;
  const innerSubagent = input.subagent ? undefined : createSubagentRunner({
    // A sub-agent runs under its parent's profile, whatever decided it.
    parent: { ...input, contextProfile: rt.profile.name, permissionRules: turnRules, runMutation: rt.mutate }, tools: tools.filter((tool) => !['read_context', 'load_tools', 'load_mcp_tools'].includes(tool.name)), runTurn,
    checkpoint: { sessionId: input.sessionId, turnId: rt.turnId }, workSystem: rt.baseSystem,
    ...(onApproval ? { approve: (title: string, detail?: string, rule?: string, preview?: ApprovalPreview) => queueApproval(() => onApproval(title, detail, rule, preview)) } : {}),
    // A sub-agent's spend is this turn's spend: it lands in the same ledger
    // and is reported as it happens, not when the task returns.
    onUsage: (delta) => {
      rt.ledger = recordUsage(rt.ledger, delta);
      input.onUsage?.({ ...rt.ledger.total, ...rt.lastContext });
    },
  });
  const runSubagent = innerSubagent;

  /** A sub-agent the model waits on. It is steerable while its call is open (turn-runtime.ts), and a message the user types
   * must not wait for it: the call returns at once, the agent carries on as a background agent (its own abort, no longer the
   * turn's; agent_send / agent_wait reach it) and its result arrives later as a notification, as for `background: true`. */
  const foregroundSubagent = (callId: string, request: SubagentCall, run: NonNullable<typeof runSubagent>): Promise<ToolRunResult> => {
    const hand = (handler?: (text: string) => Promise<void>): void => { if (handler) rt.foregroundSteers.set(callId, handler); else rt.foregroundSteers.delete(callId); };
    const agents = rt.backgroundAgents;
    if (request.background || !agents) return run({ ...request, callId, ...(request.background ? {} : signal ? { signal } : {}), ...(request.background ? {} : { onSteerReady: hand }) });
    const own = new AbortController();
    const relay = (): void => own.abort();
    if (signal?.aborted) own.abort(); else signal?.addEventListener('abort', relay, { once: true });
    let current: ((text: string) => Promise<void>) | undefined;
    let promoted: ((handler?: (text: string) => Promise<void>) => void) | undefined;
    let over = false;
    const running = run({
      ...request, callId, signal: own.signal,
      onSteerReady: (handler) => { current = handler; if (promoted) promoted(handler); else hand(handler); },
    });
    const alert = steerAlert(rt);
    return new Promise<ToolRunResult>((resolve, reject) => {
      const detach = (): void => { alert.signal.removeEventListener('abort', promote); alert.dispose(); };
      function promote(): void {
        if (over) return;
        detach();
        hand(undefined);
        signal?.removeEventListener('abort', relay);
        const label = request.description?.trim() || request.prompt.split('\n')[0]!.slice(0, 80);
        const id = agents!.start(label, (ready) => { promoted = ready; ready(current); return running; });
        resolve({
          output: `[Returned early because the user sent a message; read it before anything else. The sub-agent is NOT stopped: it carries on as background agent ${id}, and its result arrives as a message when it finishes. agent_send("${id}", ...) gives it instructions, agent_wait("${id}") gets its result.]`,
          continuesAs: id,
        });
      }
      running.then(
        (result) => { over = true; detach(); signal?.removeEventListener('abort', relay); resolve(result); },
        (error: unknown) => { over = true; detach(); signal?.removeEventListener('abort', relay); reject(error); },
      );
      if (alert.signal.aborted) queueMicrotask(promote);
      else alert.signal.addEventListener('abort', promote, { once: true });
    });
  };

  const toolContext = (callId: string, toolName: string, emitOutput: (chunk: string) => void): ToolContext => ({
    cwd, addDirs,
    // A coding child shares its parent's background shell lifecycle. A shell
    // it starts can keep running after the child finishes; the parent hears
    // its exit and can read or stop it on the next step or turn.
    sessionId: input.subagent?.checkpoint && SHELL_TOOLS.has(toolName) ? input.subagent.checkpoint.sessionId : input.sessionId,
    turnId: input.subagent?.checkpoint && SHELL_TOOLS.has(toolName) ? input.subagent.checkpoint.turnId : rt.turnId,
    stateDir: input.stateDir, homeDir: rt.homeDir, signal, checkpoints: rt.checkpoints,
    session: input.subagent?.checkpoint && SHELL_TOOLS.has(toolName) ? sessionState(input.stateDir, input.subagent.checkpoint.sessionId) : session,
    callId, emitOutput: (chunk: string) => emitOutput(scrubSecrets(chunk)),
    ...(input.onPrivateLogin ? { requestPrivateLogin: input.onPrivateLogin } : {}),
    ...(input.onPrivateSecret ? { requestPrivateSecret: input.onPrivateSecret } : {}),
    ...(input.onMcpSignIn ? { signInMcp: input.onMcpSignIn } : {}),
    ...(input.subagent?.checkpoint ? { checkpoint: input.subagent.checkpoint } : {}),
    outputCap: toolOutputCap(rt.contextWindow, rt.profile.toolOutputBytes),
    ...(rt.stepAcceptsImages ? { acceptsImages: true } : {}),
    ...(input.onPlan ? { onPlan: input.onPlan } : {}), ...(input.net ? { net: input.net } : {}),
    ...(sandboxNow(input) === 'workspace' ? { sandbox: 'workspace' as const } : {}),
    ...(runSubagent ? { runSubagent: (request: SubagentCall) => foregroundSubagent(callId, request, runSubagent) } : {}),
    ...(rt.backgroundAgents ? { agents: rt.backgroundAgents } : {}),
  });

  /** The permission decision for a call and, when it asks, the user's answer.
   * A refusal comes back as the result the model hears; undefined lets the call run. */
  const authorize = async (call: ModelToolCall, tool: ToolDefinition, ctx: ToolContext): Promise<ToolRunResult | undefined> => {
    applyLivePlan(rt);
    const verdict = decidePermission({ tool, args: call.args, mode: await permissionModeNow(), rules: turnRules.current, planMode: session.plan.active, scope, hasApprover: !!input.onApproval });
    if (verdict.decision === 'deny') {
      if (verdict.invalidArguments) return { output: `Invalid arguments: ${verdict.reason}. Correct the call and try again.`, isError: true };
      return { output: `Permission denied: ${verdict.reason}. Do not retry this call; choose another approach or tell the user what you need.`, isError: true };
    }
    if (verdict.decision === 'ask') {
      // The rule this call could be answered with once and for all, e.g.
      // `Bash(npm test:*)`. Absent where no honest rule can be formed -- a
      // compound shell line, or a tool with no path or host to key on -- and
      // the approver then simply does not offer "always".
      const rule = suggestPermissionRule(tool, call.args, scope);
      const ask = queueApproval(async () => {
        rt.throwIfAborted();
        // Queued behind another approval while the user switched modes: judge it
        // again now, so a switch to bypass stops the prompts that were waiting.
        applyLivePlan(rt);
        const now = decidePermission({ tool, args: call.args, mode: await permissionModeNow(), rules: turnRules.current, planMode: session.plan.active, scope, hasApprover: true });
        if (now.decision === 'allow') return true;
        const prompt = await buildApprovalPrompt(tool, call.args, ctx, verdict.reason);
        input.onPhase?.('waiting for approval');
        rt.notifyHook(`ClikCode needs your permission to use ${claudeToolName(tool.name)}`, 'permission_prompt');
        return input.onApproval!(prompt.title, prompt.detail, rule, prompt.diff ? { diff: prompt.diff } : undefined);
      });
      const approved = await abortable(ask, signal);
      if (!approved) return { output: 'This action was not approved: the user declined it, or no one was available to answer (an unattended run). Do not retry it; say what you could not do, and ask what they would prefer or take a different approach.', isError: true };
      // Persisted BEFORE the tool runs, so a rule the user just agreed to is
      // already in force if this same call asks again -- and a failed write
      // only costs the remembering, never the approval they already gave.
      if (approved === 'always' && rule) {
        turnRules.current = { ...turnRules.current, allow: await addPermissionAllowRule(ctx.cwd, input.stateDir, rule).catch(() => [...turnRules.current.allow, ...parsePermissionRules([rule]).allow]) };
      }
    }
    return undefined;
  };

  /** Runs the tool under the turn's abort, with the plan-mode events and the PostToolUse hook. */
  const runTool = async (call: ModelToolCall, tool: ToolDefinition, ctx: ToolContext, started: () => void): Promise<ToolRunResult> => {
    const wasPlanning = session.plan.active;
    input.onPhase?.('running tools');
    let result: ToolRunResult;
    started();
    rt.callsOpen++;
    const alert = steerAlert(rt);
    ctx.steerSignal = alert.signal;
    try {
      const invoke = async () => { rt.throwIfAborted(); return tool.run(call.args, ctx); };
      // Delegation itself must not hold the shared lock while its child edits.
      result = await abortable((tool.class === 'write' || tool.class === 'exec') && tool.name !== 'agent'
        ? rt.mutate(invoke) : invoke(), signal);
    } catch (error) {
      if (isTurnCancelled(error) || signal?.aborted) throw turnCancelledError();
      result = error instanceof ResourceBusyError ? resourceBusyResult(error)
        : { output: error instanceof Error ? error.message : String(error), isError: true };
    } finally {
      alert.dispose();
      rt.callsOpen--;
    }
    if (wasPlanning && !session.plan.active) input.onPlanModeExit?.(session.plan.approvedPlan ?? '');
    if (!wasPlanning && session.plan.active) input.onPlanModeEnter?.();
    result = { ...result, output: scrubSecrets(result.output) };
    const rewritten = await abortable(Promise.resolve(input.hooks?.postToolUse?.(call, result, rt.turnHookInfo)), signal);
    if (rewritten && typeof rewritten.output === 'string') result = { ...result, output: scrubSecrets(rewritten.output) };
    return result;
  };

  const executeCall = async (call: ModelToolCall): Promise<ToolRunResult> => {
    const tool: ToolDefinition | undefined = tools.find((candidate) => candidate.name === currentToolName(call.name));
    let label = call.name;
    if (tool) { try { label = tool.label(call.args); } catch { /* fail-open-ok: invalid args: fall back to the name */ } }
    const category = categoryForTool(tool, call.args && typeof call.args === 'object' ? call.args as Record<string, unknown> : undefined);
    // Already on screen as it was written, under this label: not again.
    if (rt.shownCalls.get(call.id) !== label) input.onActivity?.({ kind: 'tool-start', label, id: call.id, ...category });
    let startedAt: number | undefined;
    const finish = async (result: ToolRunResult): Promise<ToolRunResult> => {
      result = { ...result, output: scrubSecrets(result.output) };
      const err = result.isError ? firstErrorLine(result.output) : undefined;
      lifecycle('turn.tool', {
        name: call.name, ok: !result.isError, id: call.id.slice(-8), ...(category.category ? { category: category.category } : {}),
        ...(startedAt !== undefined ? { ms: Date.now() - startedAt } : {}),
        ...(result.exitCode !== undefined ? { exit: result.exitCode } : {}),
        ...(result.continuesAs ? { state: 'background' } : {}),
        ...(err ? { err } : {}),
      });
      const output = eventOutputPreview(result.output);
      // A background agent's call returns at launch; its row is the agent's, and
      // settles when the agent does, not as a one-off command.
      if (result.continuesAs && rt.backgroundAgents) {
        input.onActivity?.({ kind: 'tool-start', label, id: call.id, ...category, agentId: result.continuesAs });
        rt.backgroundAgents.whenEnded(result.continuesAs, (ended) => input.onActivity?.({
          kind: ended?.isError ? 'tool-error' : 'tool-done', label, id: call.id, ...category,
          ...(ended ? eventOutputPreview(ended.output) : {}),
          ...(startedAt !== undefined ? { durationMs: Date.now() - startedAt } : {}),
        }));
        return { ...result, output: await retainToolOutput(result.output, toolOutputCap(rt.contextWindow, rt.profile.toolOutputBytes), input.stateDir, input.sessionId, call.id) };
      }
      input.onActivity?.({
        kind: result.isError ? 'tool-error' : 'tool-done', label, id: call.id, ...category,
        ...output, ...(result.diff ? { diff: result.diff } : {}),
        ...(startedAt !== undefined ? { durationMs: Date.now() - startedAt } : {}),
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      });
      return { ...result, output: await retainToolOutput(result.output, toolOutputCap(rt.contextWindow, rt.profile.toolOutputBytes), input.stateDir, input.sessionId, call.id) };
    };
    if (!tool) {
      const names = visibleTools(rt.advertised(rt.items), session.plan.active).map((entry) => entry.name);
      // A harness brings its own spelling for a tool that differs only by case (Claude's `Bash` for our
      // `bash`): name the one it should call instead of listing everything and leaving it to guess.
      const wanted = call.name.toLowerCase();
      const twin = names.filter((name) => name.toLowerCase() === wanted);
      const instead = twin.length === 1 ? ` Tool names are case-sensitive: call ${twin[0]} instead.` : '';
      return finish({ output: `Unknown tool "${call.name}".${instead} Available tools: ${names.join(', ')}.`, isError: true });
    }
    if (call.skipped) return finish({ output: call.skipped, isError: true });
    if (call.argumentsError) {
      return finish({ output: `The arguments for ${tool.name} were not a valid JSON object (${call.argumentsError}). Call the tool again with a single JSON object.`, isError: true });
    }
    const problems = validateAgainstSchema(call.args, tool.parameters);
    if (problems.length) {
      return finish({ output: `Invalid arguments for ${tool.name}:\n- ${problems.join('\n- ')}\nExpected schema: ${JSON.stringify(tool.parameters)}\nFix the arguments and call the tool again.`, isError: true });
    }
    const veto = await abortable(Promise.resolve(input.hooks?.preToolUse?.(call, rt.turnHookInfo)), signal);
    if (veto && typeof veto.deny === 'string') return finish({ output: `Blocked by a hook: ${veto.deny}`, isError: true });

    let streamed = '';
    let lastEmit = 0;
    const ctx = toolContext(call.id, tool.name, (chunk) => {
      streamed = `${streamed}${chunk}`.slice(-8000);
      const now = Date.now();
      if (now - lastEmit < STREAM_EVENT_INTERVAL_MS) return;
      lastEmit = now;
      const output = eventOutputPreview(streamed);
      if (output) input.onActivity?.({ kind: 'tool-start', label, id: call.id, ...output, ...category });
    });
    const refusal = await authorize(call, tool, ctx);
    if (refusal) return finish(refusal);
    return finish(await runTool(call, tool, ctx, () => { startedAt = Date.now(); }));
  };

  /** Consecutive read-class calls (and calls whose tool says they touch
   * nothing the others see) run together; everything else runs alone, in the
   * order the model asked, so a read after a write sees the write. */
  const executeCalls = async (calls: readonly ModelToolCall[], collected: CallOutcome[]): Promise<void> => {
    const isRead = (call: ModelToolCall): boolean => {
      const tool = tools.find((candidate) => candidate.name === currentToolName(call.name));
      if (!tool) return false;
      if (tool.class === 'read') return true;
      try { return tool.concurrent?.(call.args) === true; } catch { /* fallback-ok: not known to touch nothing: runs alone, the conservative answer */ return false; }
    };
    for (let index = 0; index < calls.length;) {
      rt.throwIfAborted();
      let end = index + 1;
      if (isRead(calls[index])) while (end < calls.length && isRead(calls[end])) end++;
      const batch = calls.slice(index, end);
      const settled = await Promise.allSettled(batch.map((call) => executeCall(call)));
      let failure: unknown;
      settled.forEach((entry, offset) => {
        if (entry.status === 'fulfilled') collected.push({ call: batch[offset], result: entry.value });
        else failure ??= entry.reason;
      });
      if (failure !== undefined) throw failure;
      index = end;
    }
  };

  return { executeCalls };
}

type ToolRunner = ReturnType<typeof createToolRunner>;

/** Runs a step's calls and records their results. A result ends the turn
 * (ask_user put a question to the user); undefined goes on to the next step. */
export async function runToolCalls(rt: TurnRuntime, runner: ToolRunner, calls: readonly ModelToolCall[]): Promise<AgentTurnResult | undefined> {
  const { input, session, tools } = rt;
  const outcomes: CallOutcome[] = [];
  try {
    await runner.executeCalls(calls, outcomes);
  } finally {
    // Persist whatever finished, even when the turn is being cancelled.
    const done = new Map(outcomes.map((outcome) => [outcome.call.id, outcome]));
    // Reads beyond a step's budget are answered with a request to make them again: a slow model that asked for twenty files at once
    // spends minutes reading them, and a small one loses the thread. Calls that change things are never held back, since they ran.
    let stepBytes = 0;
    const stepBudget = stepResultBytes(rt.contextWindow);
    const resultItems = calls.flatMap((call): ConversationItem[] => {
      const outcome = done.get(call.id);
      if (outcome && !outcome.result.isError && tools.find((candidate) => candidate.name === currentToolName(call.name))?.class === 'read') {
        if (stepBytes > 0 && stepBytes + outcome.result.output.length > stepBudget) {
          outcome.result = { output: `Not shown: this step's results already reached ${Math.round(stepBytes / 1024)} KB. Make this call again in a later step, on its own or with a few others.`, isError: true };
        } else stepBytes += outcome.result.output.length;
      }
      return outcome ? [{ type: 'tool_result', id: call.id, name: call.name, output: outcome.result.output, ...(outcome.result.isError ? { isError: true } : {}), ...(outcome.result.images?.length ? { images: outcome.result.images } : {}) }] : [];
    });
    // A result that is not on disk reads, on resume, as a call that never
    // finished (repairDanglingCalls), though it ran. One retry covers a
    // transient write error; past that the turn fails rather than carry
    // on with memory and disk disagreeing. This replaces a cancel's error
    // too: the lost results are the more important thing to report.
    if (resultItems.length) {
      rt.items.push(...resultItems);
      await rt.store.append(...resultItems).catch(() => rt.store.append(...resultItems)).catch((error: unknown) => {
        throw new Error(`could not save the results of ${resultItems.length} tool call(s) to the conversation: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      });
    }
  }

  // ask_user put a question to the user: the turn ends on it, and their
  // next message is the answer.
  if (!input.subagent && session.pendingQuestion) {
    const question = session.pendingQuestion;
    session.pendingQuestion = undefined;
    input.onResponseDelta?.(`${rt.needsSeparator ? '\n\n' : ''}${question}`, 'append');
    rt.segments.push(question);
    await rt.append({ type: 'text', role: 'assistant', text: question });
    rt.notifyHook(question, 'idle_prompt');
    return rt.result({ stopReason: 'completed' });
  }

  const executed = outcomes.filter(({ result }) => result.structuredContent?.code !== 'RESOURCE_BUSY' || result.structuredContent.started !== false);
  for (const { call, result: outcome } of executed) {
    const toolClass = tools.find((candidate) => candidate.name === currentToolName(call.name))?.class;
    const stalled = rt.stall.record(`${call.name}\0${stableStringify(call.args)}`, {
      failed: Boolean(outcome.isError),
      mayChangeState: toolClass === 'write' || toolClass === 'exec',
    });
    if (stalled) rt.stalledCall ??= call;
    if (!outcome.isError && toolClass === 'write') rt.repeats.reset();
    if (!outcome.isError && REPEAT_CHECKED.has(call.name)) {
      const times = rt.repeats.record(`${call.name}\0${stableStringify(call.args)}`, outcome.output);
      if (times >= REPEAT_NOTE_AT && (!rt.repeatedCall || times > rt.repeatedCall.times)) rt.repeatedCall = { call, times };
    }
  }
  // Many different calls failing in a row is the same dead end as one call failing three times: the per-call
  // guard above never sees it, because each variation is a new key.
  if (rt.stall.recordStreak(executed.map(({ call, result: outcome }) => ({
    failed: Boolean(outcome.isError),
    mayChangeState: ['write', 'exec'].includes(tools.find((candidate) => candidate.name === currentToolName(call.name))?.class ?? ''),
    isShell: SHELL_TOOLS.has(currentToolName(call.name)),
  })))) rt.stalledStreak = true;
  const repeated = rt.repeatedCall;
  rt.repeatedCall = undefined;
  if (repeated && repeated.times >= REPEAT_STOP_AT) {
    // Told at every repeat since the third (below), still at it: end here with what was done, rather than spend the rest of the budget.
    const summary = `Stopped: ${repeated.call.name} has now returned exactly the same result ${repeated.times} times, so repeating it cannot change anything. What is done so far is in place; tell me what to do next if it is not enough.`;
    input.onResponseDelta?.(`${rt.needsSeparator ? '\n\n' : ''}${summary}`, 'append');
    rt.segments.push(summary);
    await rt.append({ type: 'text', role: 'assistant', text: summary });
    return rt.result({ stopReason: 'completed' });
  }
  if (repeated) {
    await rt.append({ type: 'text', role: 'user', source: 'harness', text: `[harness] ${repeated.call.name}(${JSON.stringify(repeated.call.args).slice(0, 300)}) has now returned exactly the same result ${repeated.times} times. Nothing it checks can change by repeating it. Use the result you have: give your answer now, or do something different.` });
  }
  if (rt.stalledCall) {
    await rt.append({ type: 'text', role: 'user', text: `[harness] The call ${rt.stalledCall.name}(${JSON.stringify(rt.stalledCall.args).slice(0, 400)}) has now failed ${STALL_LIMIT} times in a row with identical arguments and nothing changed in between. Repeating it will not work. Tools are disabled for this reply: explain to the user what you were trying to do, what is failing, and what you need from them.` });
  } else if (rt.stalledStreak) {
    await rt.append({ type: 'text', role: 'user', text: `[harness] Your last ${FAIL_STREAK_LIMIT} calls have failed one after another and none of them changed anything on disk or in a repository. Trying more variations will not work either. Tools are disabled for this reply: explain what you were trying to do, what keeps failing (quote the exact error), and what you need from the user or which different approach you would take.` });
  }
  return undefined;
}
