import { CODEX_HOOK_KEY, codexGuardArgs, guardedEnvironment, unguardedCommand } from './output-guard.js';
import { codexMcpLaunch, globalMcpServers } from './acp-mcp-servers.js';
import { askHarnessQuestion, CANCELLED, type HarnessQuestion, type HarnessQuestionRequest, type HarnessQuestionResult } from '../events/question.js';
import { formToQuestions } from '../events/form-questions.js';
import { activityOutput } from '../protocol/activity-events.js';
import { lifecycle, quiet, fallback, swallowed } from '../../runtime/lifecycle-log.js';
import { markTurn } from '../../runtime/turn-latency.js';
import { turnCancelledError } from '../../agent/cancellation.js';
import { type JsonRpcPeer } from './jsonrpc-peer.js';
import type { AiHarnessPermissionMode } from '../definition.js';
import type { HarnessActivityEvent } from '../prompter.js';
import type { HarnessPlanEntry, HarnessTurnObserver } from '../events/turn-observer.js';
import { commandOutcome, fileChangeActivity, thoughtLabel, toolCall } from '../protocol/activity-events.js';
import { categoryOf, commandText, formatToolRow, toolLabel } from '../protocol/tools.js';

/** A Codex commandExecution is a shell call by its envelope's own shape. */
const SHELL = categoryOf('shell');
import { compactCodexThread, codexTurnStartParams, listCodexModels } from './codex-native-methods.js';
import { asRecord } from '../protocol/json-lines.js';
import { countsOf, turnShareOf, turnStopReason, type TurnUsage } from '../protocol/turn-usage.js';
import { BackgroundTurnChannel } from './background-turn.js';
import { BackgroundWorkTracker } from './background-work.js';
import { CANCEL_SETTLE_MS, PersistentSession, runOneTurn, turnFailure, type PersistentSessionOptions, type VendorWorkSession } from './persistent-session.js';
import type { EndedWork, RunningWork } from './handoff-work.js';
import { COMPACTED } from '../../turn/compaction.js';

type JsonObject = Record<string, unknown>;

export interface CodexAppServerTurnInput extends HarnessTurnObserver {
  binary: string;
  prompt: string;
  nativeSessionId?: string;
  cwd: string;
  model?: string | null;
  effort?: string;
  permissionMode: AiHarnessPermissionMode;
  /** The mode as it stands when Codex asks to run something: a switch made while the turn runs applies to the next ask. */
  currentPermissionMode?: () => Promise<AiHarnessPermissionMode | undefined>;
  images?: readonly string[];
  environment?: Readonly<Record<string, string>>;
  /** The account's isolated profile, where Codex reads its own MCP servers (acp-mcp-servers.ts). */
  mcpProfile?: { env: string; path: string };
  signal?: AbortSignal;
  /** Open the thread (start the server, resume or start it) and stop
   *  before the turn: the next turn on this session starts at turn/start
   *  (a failover's standby account). */
  prepareOnly?: boolean;
  /** Warm the process and handshake without creating/loading a thread. */
  initializeOnly?: boolean;
  /** This turn is Codex's own compaction of the thread (turn/compaction.ts), not a prompt. */
  compact?: boolean;
  /** Per-harness Codex config overrides (`config` of thread/start|resume),
   * e.g. `{ 'tools.web_search': true, profile: 'work' }`. */
  configOverrides?: Record<string, unknown>;
  /** Extra top-level thread/start|resume params; wins over the defaults. */
  extraThreadParams?: Record<string, unknown>;
}

type CodexErrorKind = 'quota' | 'auth' | 'context-overflow' | 'other';

export function isCodexContextOverflow(error: unknown): boolean {
  return asRecord(error)?.errorKind === 'context-overflow' || codexErrorKind(error).errorKind === 'context-overflow';
}

export interface CodexSession extends VendorWorkSession {
  readSubagentThread(threadId: string): Promise<import('../subagent-read.js').SubAgentRow[]>;
  runTurn(input: CodexAppServerTurnInput): Promise<CodexAppServerTurnResult>;
  /** Steer the active turn. Rejects when no turn is running. */
  steer(text: string): Promise<void>;
  /** Interrupt the active turn; the child survives if it acknowledges in 2s. */
  cancel(): void;
}

interface CodexAppServerTurnResult {
  text: string;
  nativeSessionId: string;
  isError?: boolean;
  statusCode?: number;
}

export function completedAgentMessageUpdate(
  streamed: string, completed: string,
): { text: string; mode: 'append' } | undefined {
  if (!streamed) return completed ? { text: completed, mode: 'append' } : undefined;
  return completed.startsWith(streamed) && completed.length > streamed.length
    ? { text: completed.slice(streamed.length), mode: 'append' }
    : undefined;
}

export function codexSteerParams(threadId: string, turnId: string, text: string): JsonObject {
  return {
    threadId, expectedTurnId: turnId,
    input: [{ type: 'text', text, text_elements: [] }],
  };
}


/** Codex's command, when it names one (an empty string or argv does not). */
function codexCommandText(command: unknown): string | undefined {
  return (typeof command === 'string' || Array.isArray(command)) && command.length ? commandText(Array.isArray(command) ? command.map((word) => unguardedCommand(String(word))) : unguardedCommand(command)) : undefined;
}

export function codexActivityForItem(item: JsonObject, completed: boolean): HarnessActivityEvent | undefined {
  const type = String(item.type ?? '');
  const id = typeof item.id === 'string' ? item.id : undefined;
  const completedKind = item.status === 'failed' || item.status === 'error'
    || (typeof item.exitCode === 'number' && item.exitCode !== 0)
    || (typeof item.exit_code === 'number' && item.exit_code !== 0)
    ? 'tool-error' as const : 'tool-done' as const;
  // A call the user (or an approval policy) declined never ran; it is not a
  // success, which is how it read.
  if (completed && item.status === 'declined') {
    const declined = codexActivityForItem({ ...item, status: 'completed' }, false);
    if (declined && declined.kind !== 'thinking') return { ...declined, kind: 'tool-error', output: ['declined'] };
  }
  if (type === 'commandExecution') {
    const aggregated = completed && typeof item.aggregatedOutput === 'string' ? activityOutput(item.aggregatedOutput, { tail: true }) : {};
    return {
      kind: completed ? completedKind : 'tool-start', label: formatToolRow('shell', codexCommandText(item.command) ?? 'command', SHELL.category), ...SHELL, ...(id ? { id } : {}),
      ...(codexCommandText(item.command) ? { call: toolCall('shell', { command: codexCommandText(item.command), ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}) }) } : {}),
      ...aggregated,
      ...(completed ? commandOutcome(item) : {}),
    };
  }
  if (type === 'fileChange') return { kind: completed ? completedKind : 'tool-start', ...fileChangeActivity(item.changes), ...(id ? { id } : {}) };
  if (type === 'collabAgentToolCall') {
    const tool = String(item.tool ?? item.name ?? 'agent');
    const detail = typeof item.prompt === 'string' ? item.prompt
      : typeof item.task === 'string' ? item.task
        : typeof item.description === 'string' ? item.description : undefined;
    return {
      kind: completed ? completedKind : 'tool-start', label: formatToolRow('agent', detail ?? tool), agent: true, ...(id ? { id } : {}),
    };
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    const name = typeof item.server === 'string' && typeof item.tool === 'string' ? `mcp__${item.server}__${item.tool}` : String(item.tool ?? item.server ?? item.name ?? 'tool');
    const args = item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments) ? item.arguments as Record<string, unknown> : undefined;
    const classified = categoryOf(name, args, 'codex');
    // What it returned, or why it failed: an MCP result's text content, a
    // dynamic tool's content items, the error's message.
    const error = asRecord(item.error);
    const failed = completed && (item.success === false || (error && typeof error.message === 'string'));
    const resultText = [
      ...(Array.isArray(asRecord(item.result)?.content) ? asRecord(item.result)!.content as unknown[] : []),
      ...(Array.isArray(item.contentItems) ? item.contentItems as unknown[] : []),
    ].flatMap((part) => { const text = asRecord(part)?.text; return typeof text === 'string' ? [text] : []; }).join('\n');
    const said = failed && typeof error?.message === 'string' ? error.message : resultText;
    return {
      kind: failed ? 'tool-error' : completed ? completedKind : 'tool-start', label: toolLabel(name, args, classified.category), ...classified, ...(id ? { id } : {}),
      call: toolCall(name, args),
      ...(completed && said ? activityOutput(said) : {}),
      ...(completed ? commandOutcome(item) : {}),
    };
  }
  if (type === 'webSearch') {
    // What it did: a search, or a page it opened or searched in.
    const action = asRecord(item.action);
    const url = typeof action?.url === 'string' ? action.url : undefined;
    const tool = (action?.type === 'openPage' || action?.type === 'findInPage') && url ? 'web_fetch' : 'web_search';
    const classified = categoryOf(tool);
    const label = action?.type === 'openPage' && url ? formatToolRow(tool, url, classified.category)
      : action?.type === 'findInPage' && url ? formatToolRow(tool, `${typeof action.pattern === 'string' ? `"${action.pattern}" in ` : ''}${url}`, classified.category)
        : formatToolRow(tool, [item.query, action?.query].find((query): query is string => typeof query === 'string' && query.trim().length > 0), classified.category);
    return { kind: completed ? completedKind : 'tool-start', label, ...classified, ...(id ? { id } : {}) };
  }
  if (type === 'reasoning' && completed) {
    // The item's id, so the finished summary replaces the thought that
    // streamed for it rather than adding a second one.
    const summary = Array.isArray(item.summary) ? item.summary.filter((part): part is string => typeof part === 'string').join('\n\n') : '';
    if (summary) return { kind: 'thinking', label: thoughtLabel(summary), ...(id ? { id } : {}) };
  }
  return undefined;
}

/** One turn's usage from Codex's thread-level reading
 * (`thread/tokenUsage/updated`: `{total, last, modelContextWindow}`).
 *
 * `total` is the whole THREAD's, so a resumed conversation's first turn
 * reported everything the thread had ever used as that turn's usage; `last`
 * is the latest model CALL's, one of the several a turn with tools makes. The
 * turn is what the total grew by since the turn began: the total at the
 * turn's first reading less that reading's own call. That also holds when a
 * reading is sent twice, as Codex does alongside rate-limit updates. `start`
 * is the baseline the first reading set, handed back for the next one. */
function codexTurnUsage(reading: JsonObject, start?: TurnUsage): { usage: TurnUsage; start: TurnUsage } | undefined {
  const total = asRecord(reading.total) ?? asRecord(reading.total_token_usage);
  if (!total) return undefined;
  const last = asRecord(reading.last) ?? asRecord(reading.last_token_usage);
  const totalCounts = countsOf(total);
  const lastCounts = countsOf(last);
  const baseline = start ?? turnShareOf(totalCounts, lastCounts);
  const usage = turnShareOf(totalCounts, baseline);
  const window = reading.modelContextWindow ?? reading.model_context_window;
  if (typeof window === 'number' && window > 0) usage.contextWindow = window;
  // The latest call read the whole conversation and wrote on top of it.
  if (lastCounts.totalTokens) usage.contextUsed = lastCounts.totalTokens;
  return { usage, start: baseline };
}

export function codexPermissionSettings(mode: AiHarnessPermissionMode): {
  approvalPolicy: 'never' | 'on-request'; sandbox: 'danger-full-access' | 'workspace-write'; approvalsReviewer: 'user' | 'auto_review';
} {
  return mode === 'bypass'
    ? { approvalPolicy: 'never', sandbox: 'danger-full-access', approvalsReviewer: 'user' }
    : { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: mode === 'auto' ? 'auto_review' : 'user' };
}


/** Classify a Codex failure from its structured error (`codexErrorInfo`,
 * JSON-RPC data) and message. Tolerant by design: the info member is a string
 * in some versions and a tagged object carrying an HTTP status in others. */
export function codexErrorKind(error: unknown): { errorKind: CodexErrorKind; statusCode?: number } {
  const source = error && typeof error === 'object' ? error as JsonObject : { message: String(error ?? '') };
  const info = source.codexErrorInfo ?? source.codex_error_info ?? source.data ?? '';
  // The child's stderr tail rides beside the message as classifier input only
  // (a 401 is printed there and nowhere in the protocol).
  const text = `${typeof info === 'string' ? info : JSON.stringify(info ?? '')} ${String(source.message ?? '')} ${typeof source.stderrTail === 'string' ? source.stderrTail : ''}`;
  const status = /"?http_?status_?code"?\s*[:=]\s*(\d{3})/i.exec(text)?.[1];
  const statusCode = status ? Number(status) : undefined;
  if (/\b(?:contextWindowExceeded|context_length_exceeded|context window exceeded|ran out of room in the model's context window|exceeds? (?:the )?(?:model's )?maximum context length)\b/i.test(text)) {
    return { errorKind: 'context-overflow', ...(statusCode ? { statusCode } : {}) };
  }
  // HTTP 429 covers both a spent subscription and short-lived throttling.
  // Only the vendor's explicit quota wording may mark an account spent.
  if (/subscription:[\w-]*usage-exhausted|usage.?limit|quota (?:exceeded|exhausted|reached)|insufficient.?quota/i.test(text)) {
    return { errorKind: 'quota', ...(statusCode ? { statusCode } : {}) };
  }
  if (statusCode === 401 || statusCode === 403 || /unauthori[sz]ed|authenticat|not logged in|log ?in required|api.?key|\b401\b|\b403\b/i.test(text)) return { errorKind: 'auth', statusCode: statusCode ?? 401 };
  return { errorKind: 'other', ...(statusCode ? { statusCode } : {}) };
}

/** The adapter for a Codex sub-agent thread's final `turn/completed`: a failed turn is the agent cut
 * off, and its error is the evidence -- `codexErrorInfo` and the HTTP status, read by codexErrorKind. */
function codexAgentEnd(agent: { id: string; label: string; prompt?: string }, turn: JsonObject): EndedWork {
  const work: RunningWork = { id: agent.id, kind: 'agent', label: agent.label, ...(agent.prompt ? { prompt: agent.prompt } : {}) };
  if (turn.status !== 'failed' && turn.status !== 'interrupted') return { ...work, outcome: 'finished', tail: '' };
  const error = asRecord(turn.error);
  const message = typeof error?.message === 'string' ? error.message : '';
  const { errorKind, statusCode } = codexErrorKind(error ?? {});
  return {
    ...work, outcome: 'cut-off', tail: message,
    failure: { vendorError: true, errorKind, ...(statusCode ? { statusCode } : {}), ...(message ? { text: message } : {}) },
  };
}

/** The structured fields of a Codex failure, for the failover classifier:
 * the turn error's `codexErrorInfo` (kept as the vendor sent it) and the
 * JSON-RPC code the app-server answered a request with. */
function codexStructuredFields(turnError: JsonObject | undefined, error: unknown): { codexErrorInfo?: unknown; rpcCode?: number } {
  const thrown = asRecord(error);
  const data = asRecord(thrown?.data);
  const info = turnError?.codexErrorInfo ?? turnError?.codex_error_info ?? data?.codexErrorInfo ?? thrown?.codexErrorInfo;
  const code = typeof thrown?.rpcCode === 'number' ? thrown.rpcCode : undefined;
  return { ...(info !== undefined && info !== null ? { codexErrorInfo: info } : {}), ...(code !== undefined ? { rpcCode: code } : {}) };
}

function windowPercent(window: JsonObject | undefined): number | undefined {
  const value = window?.usedPercent ?? window?.used_percent;
  return typeof value === 'number' ? value : undefined;
}

function windowReset(window: JsonObject | undefined): number | undefined {
  const value = window?.resetsAt ?? window?.resets_at ?? window?.reset_at;
  return typeof value === 'number' && value > 0 ? value : undefined;
}

/** Every quota bucket the snapshot carries: the historical primary/secondary
 * pair, and each entry of `rateLimitsByLimitId` (a limit whose legacy pair
 * is null still reports the spent bucket there). */
function rateLimitWindows(snapshot: JsonObject): JsonObject[] {
  const buckets: JsonObject[] = [snapshot];
  const byId = asRecord(snapshot.rateLimitsByLimitId) ?? asRecord(snapshot.rate_limits_by_limit_id);
  for (const value of Object.values(byId ?? {})) {
    const bucket = asRecord(value);
    if (bucket) buckets.push(bucket);
  }
  const windows: JsonObject[] = [];
  for (const bucket of buckets) {
    for (const side of [bucket.primary, bucket.secondary]) {
      const window = asRecord(side);
      if (window) windows.push(window);
    }
  }
  return windows;
}

/** A spent plan as the account's rate-limit snapshot tells it (a window at
 * 100%, `ordinaryUsageAllowed: false`, spend control, or the snapshot's own
 * `rateLimitReachedType`). `codex exec` prints "You've hit your usage limit
 * ... try again at <date>"; over app-server the thread goes to `systemError`
 * and this snapshot, or the error notification after it, is where the reason
 * and the reset time are. A short `rate_limit_reached` is throttling, not a
 * spent plan: another account can take the turn, and this one is not marked
 * exhausted. */
export function codexUsageLimitRefusal(rateLimits: unknown): { message: string; codexErrorInfo: string } | undefined {
  const snapshot = asRecord(rateLimits);
  if (!snapshot) return undefined;
  const windows = rateLimitWindows(snapshot);
  const spent = windows.filter((item) => (windowPercent(item) ?? 0) >= 100);
  const reached = snapshot.rateLimitReachedType ?? snapshot.rate_limit_reached_type;
  const reachedText = typeof reached === 'string' ? reached : '';
  const spendControl = snapshot.spendControlReached === true || snapshot.spend_control_reached === true;
  const usageClosed = snapshot.ordinaryUsageAllowed === false || snapshot.ordinary_usage_allowed === false;
  const rateLimited = reachedText === 'rate_limit_reached' && !spent.length && !spendControl && !usageClosed;
  if (!spent.length && !reachedText && !spendControl && !usageClosed) return undefined;
  const resets = spent.map(windowReset).find((value): value is number => value !== undefined);
  const when = resets !== undefined ? new Date(resets < 1e12 ? resets * 1000 : resets) : undefined;
  const at = when && !Number.isNaN(when.getTime()) ? ` Try again at ${when.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.` : '';
  if (rateLimited) return { message: `Codex is rate limited.${at}`, codexErrorInfo: 'rateLimitExceeded' };
  return { message: `You've hit your usage limit.${at}`, codexErrorInfo: 'usageLimitExceeded' };
}

/** A rate-limit snapshot that tells something of the plan: a window, or a limit reached. */
function codexSnapshotSaysSomething(snapshot: JsonObject): boolean {
  const reached = snapshot.rateLimitReachedType ?? snapshot.rate_limit_reached_type;
  return Boolean(asRecord(snapshot.primary) || asRecord(snapshot.secondary)
    || asRecord(snapshot.rateLimitsByLimitId) || asRecord(snapshot.rate_limits_by_limit_id)
    || snapshot.ordinaryUsageAllowed === false || snapshot.ordinary_usage_allowed === false
    || snapshot.spendControlReached === true || snapshot.spend_control_reached === true
    || (reached !== undefined && reached !== null && reached !== ''));
}

/** What the user is approving: the command and where it runs, or the files. */
function codexApprovalDetail(params: JsonObject, item?: JsonObject): string {
  const lines: string[] = [];
  const command = codexCommandText(params.command) ?? codexCommandText(item?.command);
  if (command) lines.push(`$ ${command}`);
  const cwd = params.cwd ?? item?.cwd;
  if (typeof cwd === 'string' && cwd) lines.push(`cwd: ${cwd}`);
  const changes = params.changes ?? params.fileChanges ?? item?.changes;
  const paths = Array.isArray(changes)
    ? changes.flatMap((change) => typeof (change as JsonObject)?.path === 'string' ? [String((change as JsonObject).path)] : [])
    : changes && typeof changes === 'object' ? Object.keys(changes) : [];
  lines.push(...paths.slice(0, 8), ...(paths.length > 8 ? [`... ${paths.length - 8} more files`] : []));
  if (typeof params.grantRoot === 'string' && params.grantRoot) lines.push(`grants write access to ${params.grantRoot}`);
  if (typeof params.reason === 'string' && params.reason) lines.push(params.reason);
  return lines.join('\n') || 'Codex requested additional permission';
}

function codexPlanEntries(params: JsonObject): HarnessPlanEntry[] {
  return Array.isArray(params.plan)
    ? params.plan.flatMap((entry) => {
      const step = (entry as JsonObject)?.step ?? (entry as JsonObject)?.content;
      return typeof step === 'string' ? [{ content: step, status: String((entry as JsonObject).status ?? 'pending') }] : [];
    })
    : [];
}

const OUTPUT_EMIT_INTERVAL_MS = 150;
const OUTPUT_BUFFER_LIMIT = 4000;

/** Notifications that carry the vendor's work (and so can open a background
 * turn). Status, usage and server bookkeeping never do. */
const CONTENT_NOTIFICATION = /^(?:item\/|turn\/(?:started|completed|plan\/updated)$)/;

/** A sub-agent's name as Codex paths it (`/root/run_tests` -> `run_tests`). */
function subAgentLabel(path: unknown): string {
  const name = typeof path === 'string' ? path.split('/').filter(Boolean).pop() : undefined;
  return name && name !== 'root' ? `subagent ${name}` : 'subagent';
}

interface LiveServer {
  peer: JsonRpcPeer;
  key: string;
  initialized: boolean;
  threadId?: string;
  /** `model/list` has been asked of this server (once per server, not per turn). */
  modelsListed?: boolean;
}

/** Whatever is receiving the vendor's notifications right now: the user's
 * turn, or a background turn when there is none. */
interface Stream {
  observer: HarnessTurnObserver;
  lastAgentMessage: string;
  streamedMessage: string;
  sawActivity: boolean;
  lastError?: JsonObject;
  /** The account's latest `account/rateLimits/updated` snapshot: how a spent
   * plan is told when the thread's error carries no text. */
  rateLimits?: JsonObject;
  items: Map<string, JsonObject>;
  /** `cut`: the buffer has dropped the output's start, so it has no head. */
  output: Map<string, { text: string; emittedAt: number; cut?: boolean }>;
  /** Reasoning streamed so far, per reasoning item (and per raw/summary). */
  thoughts: Map<string, string>;
  /** The thread's usage when this turn began (codexTurnUsage). */
  usageStart?: TurnUsage;
  /** Compaction is announced twice (an item, and a deprecated notification). */
  compacted?: boolean;
}

interface ActiveTurn extends Stream {
  input: CodexAppServerTurnInput;
  done: boolean;
  threadId?: string;
  turnId?: string;
  /** `thread/status/changed` already said `systemError`. The error
   * notification that names a usage limit is sent after that status. */
  systemError?: boolean;
  systemErrorTimer?: ReturnType<typeof setTimeout>;
  complete: (error?: Error) => void;
  fail: (error: Error) => void;
}

/** A fallback, not the ordering: a `systemError` turn ends on the `error`
 * notification that says why, or on its `turn/completed` (openai/codex#47728:
 * status, then `error`, then `turn/completed`, inside the same second).
 * Codex has also left a thread at `systemError` with neither following
 * ("a turn/completed may never follow", settleSystemError); only that case
 * waits this long. */
const SYSTEM_ERROR_WAIT_MS = 1000;

interface BackgroundRun extends Stream {
  channel: BackgroundTurnChannel;
  /** A turn the vendor started on our thread, until its turn/completed. */
  vendorTurnId?: string;
}

class CodexSessionImpl extends PersistentSession<LiveServer, ActiveTurn, BackgroundRun> implements CodexSession {
  /** Work still running on the vendor's side (background-work.ts): our thread's open tool items
   * (`item:<id>`) and active sub-agent threads (`agent:<thread id>`); its level, the background terminals. */
  private readonly work = new BackgroundWorkTracker();
  /** Approval prompts open, by JSON-RPC request id: released by serverRequest/resolved. */
  private readonly openApprovals = new Map<string, () => void>();
  /** An open item of a sub-agent's thread -> the sub-agent row it belongs to
   * (`agent:<thread id>`), so its output progress is a child row too. */
  private readonly childParent = new Map<string, string>();
  private turnCompletedWaiter?: () => void;
  /** A native compaction waiting for `thread/compacted`; rejected when the server goes away. */
  private compactWaiter?: { done: () => void; fail: (error: Error) => void };
  private threadId?: string;
  private lastPermissionMode: AiHarnessPermissionMode = 'ask';

  constructor(options: PersistentSessionOptions) {
    super(options, 'Codex');
  }

  async runTurn(input: CodexAppServerTurnInput): Promise<CodexAppServerTurnResult> {
    this.assertIdle('Codex');
    this.lastPermissionMode = input.permissionMode;
    const { failure, fail } = turnFailure();
    let complete!: (error?: Error) => void;
    const completion = new Promise<void>((resolve, reject) => { complete = (error) => error ? reject(error) : resolve(); });
    completion.catch(quiet('harness/transport/codex-app-server'));
    const turn: ActiveTurn = {
      input, observer: input, done: false, lastAgentMessage: '', streamedMessage: '', sawActivity: false,
      items: new Map(), output: new Map(), thoughts: new Map(), complete, fail,
    };
    let keepFailedWork = false;
    // A process an earlier turn left running is this turn's indicator from the start.
    if (this.terminalCount) input.onBackgroundWork?.({ terminals: this.terminalCount });
    return this.runActive(turn, input.signal, failure, () => this.flow(turn, completion), {
      failed: (error) => {
        // Prefer the server's structured error over the transport's message.
        Object.assign(error, (error as { errorKind?: string }).errorKind ? {} : codexErrorKind(turn.lastError ?? error), codexStructuredFields(turn.lastError, error));
        keepFailedWork = this.work.count() > 0;
        // A failed *turn* leaves a healthy server; anything else is unknown.
        if (!keepFailedWork && !(error as { codexTurnFailed?: boolean }).codexTurnFailed) this.dropLive(error);
      },
      ended: (succeeded) => {
        if (turn.systemErrorTimer) clearTimeout(turn.systemErrorTimer);
        input.onSteerReady?.(undefined);
        // Whatever is still running now has outlived its turn (a failed turn
        // that keeps no work keeps no terminal either).
        if (!succeeded && !keepFailedWork) this.terminals.clear();
        for (const terminal of this.terminals.values()) terminal.background = true;
        this.announceTerminals(turn);
        // A turn/steer in flight when the turn ends is never answered.
        this.live?.peer.rejectPending(new Error('Codex turn ended'), (method) => method !== 'turn/interrupt');
        // A parent failure does not stop items the server already started.
        // Leave that server to finish them before retrying or switching.
        if (!succeeded && !keepFailedWork) { this.work.endAll(); this.settleBackground(); }
        else if (this.work.count() && this.live) {
          const run = this.openBackground('background-work', undefined, turn.items);
          // The background turn starts knowing what runs.
          if (run && this.terminalCount) run.observer.onBackgroundWork?.({ terminals: this.terminalCount });
        }
      },
    });
  }

  async steer(text: string): Promise<void> {
    const turn = this.turn;
    const live = this.live;
    if (!turn || turn.done || !live || !turn.threadId || !turn.turnId) throw new Error('Codex has no active turn to steer');
    await live.peer.request('turn/steer', codexSteerParams(turn.threadId, turn.turnId, text));
  }

  async readSubagentThread(threadId: string): Promise<import('../subagent-read.js').SubAgentRow[]> {
    if (!this.live || this.live.peer.closed) return [];
    const result = await this.live.peer.request('thread/read', { threadId, includeTurns: true }, { timeoutMs: 5_000 });
    const rows: import('../subagent-read.js').SubAgentRow[] = [];
    for (const turn of result.thread?.turns ?? []) for (const item of turn.items ?? []) {
      if (item.type === 'userMessage') {
        const text = (item.content ?? []).filter((part: JsonObject) => part.type === 'text').map((part: JsonObject) => part.text ?? '').join('');
        if (text) rows.push({ kind: 'prompt', text });
      } else if (item.type === 'agentMessage' && typeof item.text === 'string') rows.push({ kind: 'text', text: item.text });
      else {
        const event = codexActivityForItem(item, item.status !== 'inProgress' && item.status !== 'running');
        if (event) rows.push({ kind: 'activity', event });
      }
    }
    return rows;
  }

  protected runningAgents(): RunningWork[] {
    return this.work.running('agent').map((agent): RunningWork => ({ ...agent, kind: 'agent' }));
  }

  protected pendingCount(): number {
    return this.work.count();
  }

  protected clearPending(): void {
    this.work.clear();
    this.terminals.clear();
    this.compactWaiter?.fail(new Error('Codex app-server closed before it finished compacting'));
  }

  protected interrupt(turn: ActiveTurn, live: LiveServer): boolean {
    if (!turn.threadId || !turn.turnId) return false;
    // Let Codex unwind and persist the interrupted turn: up to two seconds
    // for turn/completed before the process is terminated.
    this.settleCancel(live, (settled) => {
      this.turnCompletedWaiter = () => { this.turnCompletedWaiter = undefined; settled(); };
    }, () => { this.turnCompletedWaiter = undefined; });
    live.peer.request('turn/interrupt', { threadId: turn.threadId, turnId: turn.turnId }, { timeoutMs: CANCEL_SETTLE_MS }).catch(quiet('harness/transport/codex-app-server'));
    return true;
  }

  /** The thread's own error, or a rate-limit snapshot that already says why. */
  private knownFailure(turn: ActiveTurn): boolean {
    const thread = turn.lastError;
    if (typeof thread?.message === 'string' && thread.message.trim()) return true;
    if (thread?.codexErrorInfo !== undefined || thread?.codex_error_info !== undefined) return true;
    return codexUsageLimitRefusal(turn.rateLimits) !== undefined;
  }

  /** `systemError` ends the thread. When the reason is already here, fail
   * now. Otherwise Codex still sends the error notification (a usage limit
   * is that notification, not the status), and failing on the status reported
   * a system error instead of switching accounts. */
  private noteSystemError(turn: ActiveTurn): void {
    turn.systemError = true;
    if (turn.done) return;
    if (this.knownFailure(turn)) {
      this.finishSystemError(turn);
      return;
    }
    if (turn.systemErrorTimer) return;
    turn.systemErrorTimer = setTimeout(() => this.finishSystemError(turn), SYSTEM_ERROR_WAIT_MS);
    turn.systemErrorTimer.unref?.();
  }

  private finishSystemError(turn: ActiveTurn): void {
    if (turn.systemErrorTimer) clearTimeout(turn.systemErrorTimer);
    turn.systemErrorTimer = undefined;
    if (turn.done) return;
    if (this.knownFailure(turn)) turn.complete(this.vendorFailure(turn, 'Codex reported a system error on this thread', { codexSystemError: true }));
    else this.settleSystemError(turn);
  }

  /** The error for a thread Codex gave up on or a turn it failed. The words
   * are the vendor's: the thread's error, else the account's spent-plan
   * snapshot (usage limit), else `fallback`. The structured `codexErrorInfo`
   * travels beside them, and the child's stderr tail (where a 401 is printed)
   * rides as `stderrTail` for the failover classifier -- never in the message. */
  private vendorFailure(target: Stream, fallback: string, flags: Record<string, boolean>): Error {
    const thread = target.lastError;
    const refusal = codexUsageLimitRefusal(target.rateLimits);
    const text = typeof thread?.message === 'string' && thread.message ? thread.message : refusal?.message ?? fallback;
    const stderrTail = this.live?.peer.failureDetail();
    const info = thread?.codexErrorInfo ?? thread?.codex_error_info ?? refusal?.codexErrorInfo;
    const error = Object.assign(new Error(text), flags, info !== undefined ? { codexErrorInfo: info } : {}, stderrTail ? { stderrTail } : {});
    return Object.assign(error, codexErrorKind(error));
  }

  /** Codex gave up on the thread. It says why right after -- `error`, then turn/completed with the same
   * error ("You've hit your usage limit", `usageLimitExceeded`) -- but a turn/completed may never follow.
   * Its messages come in order, so the answer to a request sent now comes after everything it said before
   * reading it: the turn ends on the vendor's own reason if it gave one, else as a system error. The
   * request is the account's rate limits, so a spent plan is told even when no reason came. */
  private settleSystemError(turn: ActiveTurn): void {
    const peer = this.live?.peer;
    const end = (): void => {
      if (turn.done || turn !== this.turn || !turn.systemError) return;
      turn.complete(this.vendorFailure(turn, 'Codex reported a system error on this thread', { codexSystemError: true }));
    };
    if (!peer) return end();
    peer.request('account/rateLimits/read', undefined as never, { timeoutMs: CANCEL_SETTLE_MS }).then((answer) => {
      const read = asRecord(asRecord(answer)?.rateLimits);
      if (read && codexSnapshotSaysSomething(read)) turn.rateLimits = read;
    }, fallback('harness/transport/codex-app-server', undefined)).finally(end);
  }

  protected closedTurnError(turn: ActiveTurn, error: Error): Error {
    return typeof turn.lastError?.message === 'string' ? new Error(turn.lastError.message) : error;
  }

  /** Open a background turn for the vendor's out-of-turn work. */
  private openBackground(reason: 'vendor-turn' | 'background-work', vendorTurnId?: string, items?: Map<string, JsonObject>): BackgroundRun | undefined {
    return this.openBackgroundRun(() => {
      const channel = new BackgroundTurnChannel('codex-app-server', reason, this.parentTurnId);
      return {
        channel, observer: channel.observer, lastAgentMessage: '', streamedMessage: '', sawActivity: false,
        items: new Map([...(items ?? [])].filter(([id]) => this.work.has(`item:${id}`))), output: new Map(), thoughts: new Map(),
        ...(vendorTurnId ? { vendorTurnId } : {}),
      };
    });
  }

  /** Unified-exec processes (commandExecution items with source
   * `unifiedExecStartup`, app-server schema v2) by item id. One is a
   * BACKGROUND terminal -- Codex's own word -- once it has outlived the
   * model's wait for it: the model came back to it (an
   * `item/commandExecution/terminalInteraction`, Codex's "Waiting for
   * background terminal"), or the turn ended with it still running. Every
   * Codex command is a unified-exec process, so counting from its start would
   * make the indicator flash for each `ls`. */
  private readonly terminals = new Map<string, { processId?: string; background: boolean }>();
  private get terminalCount(): number { return this.work.fullLevel().terminals; }

  private trackTerminals(target: Stream | undefined, method: string, params: JsonObject): void {
    if (method === 'item/started' || method === 'item/completed') {
      const item = (params.item as JsonObject) ?? {};
      if (item.type !== 'commandExecution' || item.source !== 'unifiedExecStartup' || typeof item.id !== 'string') return;
      if (method === 'item/completed') this.terminals.delete(item.id);
      else if (!this.terminals.has(item.id)) this.terminals.set(item.id, { ...(typeof item.processId === 'string' ? { processId: item.processId } : {}), background: false });
    } else if (method === 'item/commandExecution/terminalInteraction') {
      const itemId = typeof params.itemId === 'string' ? params.itemId : undefined;
      const processId = typeof params.processId === 'string' ? params.processId : undefined;
      for (const [id, terminal] of this.terminals) {
        if (id === itemId || (processId !== undefined && terminal.processId === processId)) terminal.background = true;
      }
    } else return;
    this.announceTerminals(target);
  }

  /** Tells `target` the number of background terminals when it changed. */
  private announceTerminals(target: Stream | undefined): void {
    const count = [...this.terminals.values()].filter((terminal) => terminal.background).length;
    if (count === this.terminalCount) return;
    this.work.replaceLevel({ terminals: count });
    target?.observer.onBackgroundWork?.({ terminals: count });
  }

  private settleBackground(): void {
    const run = this.background;
    if (run && !run.vendorTurnId && this.work.count() === 0) this.finishBackground('completed');
  }

  private async ensureLive(input: CodexAppServerTurnInput, threadKey: string): Promise<LiveServer> {
    // Config and extra thread params are fixed when a thread is opened: changing them
    // means a fresh server that resumes the thread. Permission mode is not here: it is
    // sent with every turn/start (codexTurnStartParams), so changing it restarts nothing.
    const key = JSON.stringify([input.binary, input.cwd, input.environment ?? {}, threadKey]);
    // The global MCP servers go on the launch line (acp-mcp-servers.ts), read when a
    // server is started: like an ACP session's, they are fixed for that server's life.
    const mcp = this.reusable(key) ? { args: [], env: {} } : codexMcpLaunch(await globalMcpServers('codex', input.mcpProfile), { ...process.env, ...input.environment });
    return this.liveFor(key, 'Codex app-server restarted', {
      name: 'Codex', binary: input.binary, argv: ['app-server', '--stdio', ...codexGuardArgs(guardedEnvironment({ ...process.env, ...input.environment })), ...mcp.args], cwd: input.cwd, environment: { ...input.environment, ...mcp.env },
      peer: {
        label: 'Codex app-server',
        jsonrpcVersion: false,
        onRequest: (method, params, id) => this.serverRequest(method, params, id),
        onNotification: (method, params) => this.notification(method, params),
      },
    }, { initialized: false });
  }

  private async flow(turn: ActiveTurn, completion: Promise<void>): Promise<CodexAppServerTurnResult> {
    const { input } = turn;
    const settings = codexPermissionSettings(input.permissionMode);
    const overrides = { ...(input.configOverrides ? { config: input.configOverrides } : {}), ...(input.extraThreadParams ?? {}) };
    const live = await this.ensureLive(input, JSON.stringify(overrides));
    const { peer } = live;
    // Setup is bounded by an idle window, as in the ACP client (SETUP_IDLE_MS); a
    // dead app-server rejects these on exit. turn/start is the turn: no clock.
    const setup = this.setupRequest;
    const stillRunning = (): void => { if (turn.done) throw turnCancelledError(); };
    if (!live.initialized) {
      await peer.request('initialize', { clientInfo: { name: 'clikcode', title: 'ClikCode', version: '1' }, capabilities: { experimentalApi: false, requestAttestation: false } }, setup);
      peer.notify('initialized');
      live.initialized = true;
      // Codex skips a hook it does not trust without a word: an unmasked chat is at least said in the log.
      void peer.request('hooks/list', { cwds: [input.cwd] }, setup).then((listed) => {
        const hook = (listed.data as JsonObject[] | undefined)?.flatMap((entry) => entry.hooks as JsonObject[] ?? []).find((entry) => entry.key === CODEX_HOOK_KEY);
        if (hook && hook.trustStatus !== 'trusted') swallowed('harness/transport/output-guard', new Error(`Codex does not trust ClikCode's masking hook (${String(hook.trustStatus)})`));
      }).catch(quiet('harness/transport/codex-app-server'));
      stillRunning();
    }
    if (!live.modelsListed && input.onSessionModels) {
      // The account's own model list, from the server already running: reported in the shape an
      // ACP session/new answer has, so the catalog takes it as it takes that. Never delays or fails the turn.
      live.modelsListed = true;
      void listCodexModels(peer).then((models) => {
        if (models.length) input.onSessionModels?.({ models: { availableModels: models.map((m) => ({ modelId: m.model, name: m.displayName })) } }, true);
      }).catch(quiet('harness/transport/codex-app-server'));
    }
    if (input.initializeOnly) return { text: '', nativeSessionId: input.nativeSessionId ?? '' };
    const wanted = input.nativeSessionId ?? this.threadId;
    if (!wanted || live.threadId !== wanted) {
      const params = { cwd: input.cwd, model: input.model ?? null, ...settings, ...overrides };
      const threadResult = wanted
        // Only the thread is wanted; its history is already ClikCode's.
        // Without excludeTurns Codex sends every turn back and says the
        // full-history hydration is deprecated (0.155.1).
        ? await peer.request('thread/resume', { threadId: wanted, excludeTurns: true, ...params }, setup)
        : await peer.request('thread/start', params, setup);
      stillRunning();
      const thread = (threadResult.thread as JsonObject | undefined) ?? {};
      const threadId = String(thread.id ?? wanted ?? '');
      if (!threadId) throw new Error('Codex app-server did not return a thread id');
      live.threadId = threadId;
    }
    const threadId = live.threadId!;
    turn.threadId = threadId;
    this.threadId = threadId;
    if (input.prepareOnly) return { text: '', nativeSessionId: threadId };
    await input.onSessionId?.(threadId);
    if (input.compact) {
      // Codex's own compaction (`thread/compact/start`) as this turn: it ends on `thread/compacted`,
      // or on the turn/completed of the turn Codex runs it in.
      const compacted = new Promise<void>((resolve, reject) => { this.compactWaiter = { done: resolve, fail: reject }; });
      compacted.catch(quiet('harness/transport/codex-app-server'));
      try {
        markTurn('prompt-sent');
        await compactCodexThread(peer, threadId);
        await Promise.race([compacted, completion]);
      } finally {
        this.compactWaiter = undefined;
      }
      return { text: '', nativeSessionId: threadId };
    }
    stillRunning();
    markTurn('ready');
    await this.promptSent();
    stillRunning();
    // The turn ends on Codex's own turn/completed, or the user stopping it.
    markTurn('prompt-sent');
    const turnResult = await peer.request('turn/start', codexTurnStartParams({
      threadId, prompt: input.prompt, images: input.images, cwd: input.cwd, model: input.model, effort: input.effort,
      permissionMode: input.permissionMode,
    }), {});
    stillRunning();
    turn.turnId = String(((turnResult.turn as JsonObject) ?? {}).id ?? '');
    if (!turn.turnId) throw new Error('Codex app-server did not return a turn id');
    // Codex takes a steer at any moment: the vendor decides what it does with it.
    input.onSteerReady?.({ offer: async (text) => { if (this.turn !== turn) throw new Error('Codex turn ended'); await this.steer(text); return true; } });
    await completion;
    const text = (turn.lastAgentMessage || turn.streamedMessage).trim();
    // Tool-only turns are real work with nothing to say.
    if (!text && !turn.sawActivity) throw new Error('Codex returned no assistant text');
    return { text, nativeSessionId: threadId };
  }

  /** Every ServerRequest of the app-server schema (codex-cli 0.155) answered
   * with its OWN response shape. A request this client cannot serve is
   * declined in the schema's terms, never -32601: the vendor waits on it. */
  private serverRequest(method: string, params: JsonObject, id?: number | string): Promise<unknown> | undefined {
    const stream = (): Stream | undefined => (this.turn && !this.turn.done ? this.turn : undefined) ?? this.background ?? this.openBackground('vendor-turn');
    const notice = (message: string): void => { stream()?.observer.onNotice?.(message); };
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'item/permissions/requestApproval':
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return this.approvalRequest(method, params, id);
      case 'item/tool/requestUserInput':
        return this.userInputRequest(params, id);
      case 'mcpServer/elicitation/request':
        return this.elicitationRequest(params, id);
      case 'item/tool/call':
        return Promise.resolve({
          contentItems: [{ type: 'inputText', text: `ClikCode does not provide the client-side tool ${String(params.tool ?? '')}`.trim() }],
          success: false,
        });
      case 'account/chatgptAuthTokens/refresh':
        notice('Codex asked ClikCode to refresh its ChatGPT sign-in; sign in again with `codex login`');
        return Promise.reject(Object.assign(new Error('ClikCode does not manage ChatGPT tokens: run `codex login`'), { errorKind: 'auth' }));
      case 'attestation/generate':
        return Promise.reject(new Error('ClikCode does not provide client attestation'));
      default:
        return undefined;
    }
  }

  private approvalRequest(method: string, params: JsonObject, id?: number | string): Promise<unknown> {
    const permissions = method === 'item/permissions/requestApproval';
    const legacy = method === 'execCommandApproval' || method === 'applyPatchApproval';
    const answer = (accepted: boolean, aborted = false): JsonObject => {
      if (permissions) {
        // GrantedPermissionProfile: what was asked for, or nothing.
        return accepted ? { permissions: asRecord(params.permissions) ?? {}, scope: 'turn' } : { permissions: {} };
      }
      return legacy
        ? { decision: aborted ? 'abort' : accepted ? 'approved' : 'denied' }
        : { decision: aborted ? 'cancel' : accepted ? 'accept' : 'decline' };
    };
    return (async () => {
      const turn = this.turn && !this.turn.done ? this.turn : undefined;
      // Out of turn, a vendor turn or a sub-agent still asks the user -- via
      // the background turn, under the permission mode of the last turn.
      const stream: Stream | undefined = turn ?? this.background ?? this.openBackground('vendor-turn');
      if (!stream) return answer(false, true);
      const readLive = turn?.input.currentPermissionMode;
      const liveMode = readLive ? await readLive().catch(quiet('harness/transport/codex-app-server')) : undefined; // fail-open-ok: the mode the turn started with still stands.
      const permissionMode = liveMode ?? turn?.input.permissionMode ?? this.lastPermissionMode;
      if (permissionMode === 'bypass') return answer(true);
      // `auto` delegates routine review to Codex's own auto_review reviewer.
      // Whatever still reaches the client is, by construction, something the
      // reviewer escalated -- so the user decides, exactly as in `ask`.
      const fileChange = /fileChange|applyPatch/.test(method);
      const item = typeof params.itemId === 'string' ? stream.items.get(params.itemId) : undefined;
      // Answered elsewhere (serverRequest/resolved): stop waiting on the user.
      let resolvedElsewhere!: () => void;
      const elsewhere = new Promise<'elsewhere'>((resolve) => { resolvedElsewhere = () => resolve('elsewhere'); });
      const prompt = this.openPrompt();
      if (id !== undefined) this.openApprovals.set(String(id), () => { resolvedElsewhere(); prompt.abort(); });
      try {
        const diff = fileChange ? fileChangeActivity(params.changes ?? params.fileChanges ?? item?.changes).diff : undefined;
        const title = permissions ? 'Approve additional permissions' : fileChange ? 'Approve file changes' : 'Approve command';
        stream.observer.onPhase?.(`waiting for your approval: ${title}`);
        const asked = Promise.resolve(stream.observer.onApproval?.(title, codexApprovalDetail(params, item), diff?.length ? { diff } : undefined, prompt.signal,
          typeof params.itemId === 'string' ? params.itemId : undefined));
        const outcome = await Promise.race([asked, elsewhere]);
        if (outcome === 'elsewhere') return answer(false, true);
        return turn?.done ? answer(false, true) : answer(outcome === true);
      } finally {
        if (id !== undefined) this.openApprovals.delete(String(id));
        prompt.release();
      }
    })();
  }

  /** Puts one question to the user through whichever turn is listening, and
   * closes the prompt when Codex resolves the request elsewhere or the turn
   * ends. Never answered for the user, in any permission mode. */
  private async askUser(request: HarnessQuestionRequest, id: number | string | undefined, declined: string): Promise<HarnessQuestionResult> {
    const turn = this.turn && !this.turn.done ? this.turn : undefined;
    const stream: Stream | undefined = turn ?? this.background ?? this.openBackground('vendor-turn');
    if (!stream) return CANCELLED;
    const prompt = this.openPrompt();
    if (id !== undefined) this.openApprovals.set(String(id), () => prompt.abort());
    try {
      stream.observer.onPhase?.(`waiting for your answer: ${request.title}`);
      const result = await askHarnessQuestion(stream.observer, request, prompt.signal, declined);
      return turn?.done ? CANCELLED : result;
    } finally {
      if (id !== undefined) this.openApprovals.delete(String(id));
      prompt.release();
    }
  }

  /** `item/tool/requestUserInput` (ToolRequestUserInputParams): the answers
   * go back as `{answers: {<question id>: {answers: [...]}}}`. A question left
   * unanswered is absent; none answered is `{answers: {}}`. */
  private async userInputRequest(params: JsonObject, id?: number | string): Promise<unknown> {
    const asked: unknown[] = Array.isArray(params.questions) ? params.questions : [];
    const questions: HarnessQuestion[] = asked.flatMap((entry): HarnessQuestion[] => {
      const q = asRecord(entry);
      if (!q || typeof q.id !== 'string') return [];
      const options = (Array.isArray(q.options) ? q.options : []).flatMap((option) => {
        const o = asRecord(option);
        return o && typeof o.label === 'string' ? [{ label: o.label, ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}) }] : [];
      });
      return [{
        id: q.id, ...(typeof q.header === 'string' && q.header ? { header: q.header } : {}), prompt: String(q.question ?? q.header ?? q.id), options,
        // `isOther`: the user may type an answer beside the options. With no options it is plain text.
        allowFreeText: q.isOther === true || options.length === 0, ...(q.isSecret === true ? { secret: true } : {}),
      }];
    });
    if (!questions.length) return { answers: {} };
    const result = await this.askUser({ title: 'Codex asks', questions }, id, 'Codex asked a question and it was left unanswered: this screen cannot show it');
    if (result.kind !== 'answered') return { answers: {} };
    return { answers: Object.fromEntries(Object.entries(result.answers).map(([key, values]) => [key, { answers: [...values] }])) };
  }

  /** `mcpServer/elicitation/request` (McpServerElicitationRequestParams): a
   * form (`form`, `openai/form`, `openaiForm`) or a link (`url`). The answer
   * is `{action: accept|decline|cancel, content}`. */
  private async elicitationRequest(params: JsonObject, id?: number | string): Promise<unknown> {
    const server = String(params.serverName ?? '').trim();
    const title = server ? `MCP server ${server} asks` : 'An MCP server asks';
    const message = typeof params.message === 'string' ? params.message : '';
    const declined = `${title} for input and it was declined: this screen cannot show it`;
    if (params.mode === 'url') {
      const url = typeof params.url === 'string' ? params.url : '';
      const result = await this.askUser({
        title, ...(url ? { url } : {}),
        questions: [{ id: 'link', prompt: message || 'Open this link to continue.', options: [{ label: 'Continue (I opened the link)' }, { label: 'Decline' }] }],
      }, id, declined);
      if (result.kind !== 'answered') return { action: 'cancel', content: null };
      return result.answers.link?.[0] === 'Decline' ? { action: 'decline', content: null } : { action: 'accept', content: null };
    }
    const form = formToQuestions(message, params.requestedSchema, title);
    if (!form) {
      // Nothing to fill in: the server only wants a yes.
      const result = await this.askUser({ title, questions: [{ id: 'ok', prompt: message || title, options: [{ label: 'Accept' }, { label: 'Decline' }] }] }, id, declined);
      if (result.kind !== 'answered') return { action: 'cancel', content: null };
      return result.answers.ok?.[0] === 'Decline' ? { action: 'decline', content: null } : { action: 'accept', content: {} };
    }
    const result = await this.askUser(form.request, id, declined);
    return result.kind === 'answered' ? { action: 'accept', content: form.content(result.answers) } : { action: 'cancel', content: null };
  }

  /** Where a notification goes: the user's turn while one runs, otherwise a
   * background turn -- opened when the vendor starts a turn of its own, or
   * reports on work a finished turn left running. */
  private targetFor(method: string, params: JsonObject, ours: boolean): Stream | undefined {
    // A stopped turn winding down: what it still says belongs to nobody.
    if (this.turn) return this.turn.done ? undefined : this.turn;
    const turnId = String(((params.turn as JsonObject | undefined) ?? {}).id ?? '');
    const vendorTurn = ours && method === 'turn/started' && turnId ? turnId : undefined;
    if (this.background && !this.background.channel.done) {
      if (vendorTurn) {
        this.background.vendorTurnId = vendorTurn;
        this.background.channel.reason = 'vendor-turn';
      }
      return this.background;
    }
    if (vendorTurn) return this.openBackground('vendor-turn', vendorTurn);
    const childStarted = !ours && method === 'turn/started';
    if ((this.work.count() || childStarted) && CONTENT_NOTIFICATION.test(method)) return this.openBackground('background-work');
    return undefined;
  }

  private notification(method: string, params: JsonObject): void {
    const threadId = typeof params.threadId === 'string' ? params.threadId : undefined;
    // Sub-agents run as threads of their own on this same connection. Their
    // turns, messages and tools are theirs: a sub-agent finishing is not the
    // parent's turn/completed, and its prose is not the parent's answer.
    const ours = threadId === undefined || threadId === this.threadId;
    if (method === 'turn/completed' && ours) this.turnCompletedWaiter?.();
    if (method === 'thread/compacted' && ours) this.compactWaiter?.done();
    const target = this.targetFor(method, params, ours);
    if (ours) this.trackTerminals(target, method, params);
    if (!ours) this.otherThread(target, method, params, threadId!);
    else if (target) this.ownThread(target, method, params);
    else this.bookkeeping(undefined, method, params);
    this.settleBackground();
  }

  /** Pending-work bookkeeping for our own thread, whoever is listening. */
  private bookkeeping(target: Stream | undefined, method: string, params: JsonObject): void {
    if (method !== 'item/started' && method !== 'item/completed') return;
    const item = (params.item as JsonObject) ?? {};
    if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string') {
      const key = `agent:${item.agentThreadId}`;
      if (item.kind === 'started' && method === 'item/started') {
        this.work.start({ id: key, kind: 'agent', label: subAgentLabel(item.agentPath) });
        target?.observer.onActivity?.({ kind: 'tool-start', label: subAgentLabel(item.agentPath), agent: true, id: key });
      } else if (item.kind === 'completed' && this.work.end(key)) {
        target?.observer.onActivity?.({ kind: 'tool-done', label: subAgentLabel(item.agentPath), agent: true, id: key });
      }
      return;
    }
    if (typeof item.id !== 'string') return;
    const key = `item:${item.id}`;
    if (method === 'item/started') {
      if (codexActivityForItem(item, false)?.kind === 'tool-start') {
        this.work.start({ id: key, kind: 'tool', label: String(item.type) });
      }
    } else this.work.end(key);
  }

  /** A sub-agent thread: one row per sub-agent, open while it works, and its
   * own tool calls as that row's children (`parentId`). A child's prose and
   * reasoning are its own: neither is the turn's answer or thought. */
  private otherThread(target: Stream | undefined, method: string, params: JsonObject, threadId: string): void {
    const key = `agent:${threadId}`;
    if (method === 'turn/started') {
      if (this.work.start({ id: key, kind: 'agent', label: 'subagent' })) target?.observer.onActivity?.({ kind: 'tool-start', label: 'subagent', agent: true, id: key });
    } else if (method === 'turn/completed') {
      const known = this.work.end(key);
      if (known) {
        const turn = (params.turn as JsonObject | undefined) ?? {};
        const failed = turn.status === 'failed';
        target?.observer.onActivity?.({ kind: failed ? 'tool-error' : 'tool-done', label: known.label, agent: true, id: key });
        this.agentEnded(codexAgentEnd(known, turn));
      }
    } else if (target && (method === 'item/started' || method === 'item/completed')) {
      const item = (params.item as JsonObject) ?? {};
      const completed = method === 'item/completed';
      if (item.type === 'subAgentActivity') {
        // A sub-agent's own sub-agent: a child row of its parent, and the
        // parent row of what that one does (`agent:<its thread>`).
        if (typeof item.agentThreadId !== 'string') return;
        const id = `agent:${item.agentThreadId}`;
        const label = subAgentLabel(item.agentPath);
        if (item.kind === 'started' && !completed) target.observer.onActivity?.({ kind: 'tool-start', label, agent: true, id, parentId: key });
        else if (item.kind === 'completed') target.observer.onActivity?.({ kind: 'tool-done', label, agent: true, id, parentId: key });
        return;
      }
      if (typeof item.id !== 'string') return;
      if (completed) {
        this.childParent.delete(item.id);
        target.items.delete(item.id);
        target.output.delete(item.id);
      } else {
        this.childParent.set(item.id, key);
        target.items.set(item.id, item);
      }
      const activity = codexActivityForItem(item, completed);
      if (activity && activity.kind !== 'thinking') target.observer.onActivity?.({ ...activity, parentId: key });
    } else if (target && /^item\/(commandExecution|fileChange)\/outputDelta$/.test(method) && typeof params.delta === 'string') {
      this.outputDelta(target, String(params.itemId ?? ''), params.delta);
    }
  }

  private ownThread(target: Stream, method: string, params: JsonObject): void {
    const observer = target.observer;
    this.bookkeeping(target, method, params);
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      target.streamedMessage += params.delta;
      observer.onResponseDelta?.(params.delta);
      observer.onPhase?.('generating response');
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = (params.item as JsonObject) ?? {};
      if (typeof item.id === 'string') {
        if (method === 'item/started') target.items.set(item.id, item);
        else {
          target.items.delete(item.id);
          target.output.delete(item.id);
          target.thoughts.delete(item.id);
          target.thoughts.delete(`${item.id}:raw`);
        }
      }
      if (item.type === 'contextCompaction' && method === 'item/completed') this.compacted(target);
      if (item.type === 'agentMessage' && method === 'item/started') {
        if (target.streamedMessage) observer.onResponseDelta?.('\n\n');
        target.streamedMessage = '';
      }
      if (item.type === 'agentMessage' && method === 'item/completed' && typeof item.text === 'string') {
        target.lastAgentMessage = item.text;
        // Deltas are the normal path. Some app-server/provider combinations
        // can still complete an item without publishing them; surface that
        // text immediately instead of leaving the UI blank until the turn is
        // persisted. If only a suffix was missed, append just that suffix.
        const catchup = completedAgentMessageUpdate(target.streamedMessage, item.text);
        if (catchup) observer.onResponseDelta?.(catchup.text, catchup.mode);
        target.streamedMessage = item.text;
      }
      const activity = codexActivityForItem(item, method === 'item/completed');
      if (activity) {
        if (activity.kind !== 'thinking') target.sawActivity = true;
        observer.onActivity?.(activity);
      }
    } else if (/^item\/(commandExecution|fileChange)\/outputDelta$/.test(method) && typeof params.delta === 'string') {
      this.outputDelta(target, String(params.itemId ?? ''), params.delta);
    } else if (/^item\/reasoning\/(summaryTextDelta|textDelta)$/.test(method) && typeof params.delta === 'string') {
      // Each delta is a fragment; the thought is all of them, per item.
      const id = `${String(params.itemId ?? '')}${method.endsWith('/textDelta') ? ':raw' : ''}`;
      const thought = `${target.thoughts.get(id) ?? ''}${params.delta}`;
      target.thoughts.set(id, thought);
      observer.onThought?.(thought, id);
    } else if (method === 'item/reasoning/summaryPartAdded') {
      // A new section of the same summary.
      const id = String(params.itemId ?? '');
      const thought = target.thoughts.get(id);
      if (thought) target.thoughts.set(id, `${thought}\n\n`);
    } else if (method === 'item/fileChange/patchUpdated' && params.changes) {
      // The patch as it stands while the edit is still being made.
      const itemId = String(params.itemId ?? '');
      if (itemId) {
        target.sawActivity = true;
        observer.onActivity?.({ kind: 'tool-start', id: itemId, ...fileChangeActivity(params.changes) });
      }
    } else if (/^(warning|configWarning|deprecationNotice|guardianWarning)$/.test(method)) {
      // Codex's own word: a misconfiguration or a safety warning is the
      // user's; a deprecation is about how ClikCode drives the protocol, so it
      // is ClikCode's to fix and goes to the lifecycle log, not the chat.
      const message = [params.message, params.summary, params.details].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
      if (message && method === 'deprecationNotice') lifecycle('vendor.deprecation', { harness: 'codex', message: message.trim().slice(0, 300) });
      else if (message) observer.onNotice?.(`Codex: ${message.trim()}`);
    } else if (method === 'item/mcpToolCall/progress' && typeof params.message === 'string') {
      this.progress(target, String(params.itemId ?? ''), { output: [String(params.message)] });
    } else if (method === 'turn/diff/updated') {
      // Deliberately not shown: it is the turn's changes aggregated, and every
      // fileChange item already shows its own paths and diff on its own row.
    } else if (method === 'model/rerouted') {
      // A different model is answering than the one asked for.
      const reason = typeof params.reason === 'string' ? ` (${params.reason})` : '';
      observer.onNotice?.(`Codex moved this turn from ${String(params.fromModel ?? 'the chosen model')} to ${String(params.toModel ?? 'another model')}${reason}`);
    } else if (method === 'thread/compacted') {
      this.compacted(target);
    } else if (method === 'turn/plan/updated') {
      observer.onPlan?.(codexPlanEntries(params), typeof params.explanation === 'string' ? params.explanation : undefined);
    } else if (/token_?usage|token_count/i.test(method)) {
      const reading = asRecord(params.tokenUsage) ?? asRecord(params.token_usage) ?? asRecord(params.info);
      const turnUsage = reading ? codexTurnUsage(reading, target.usageStart) : undefined;
      if (turnUsage) {
        target.usageStart = turnUsage.start;
        observer.onUsage?.(turnUsage.usage);
      }
    } else if (method === 'account/rateLimits/updated') {
      // Codex reports each limit on its own: the plan's (`codex`, with its 5h and weekly windows) and others
      // (`premium`: credits, no windows), back to back. One with no windows and no limit reached says nothing
      // of the plan, and must not replace the reading that does -- it came between a window at 100% and the
      // refusal, and the spent plan was read as an unexplained system error.
      const snapshot = asRecord(params.rateLimits) ?? asRecord(params.rate_limits);
      if (snapshot) {
        const merged: JsonObject = {
          ...snapshot,
          ...(params.ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed: params.ordinaryUsageAllowed } : {}),
          ...(params.ordinary_usage_allowed !== undefined ? { ordinaryUsageAllowed: params.ordinary_usage_allowed } : {}),
          ...(params.rateLimitsByLimitId !== undefined ? { rateLimitsByLimitId: params.rateLimitsByLimitId } : {}),
          ...(params.rate_limits_by_limit_id !== undefined ? { rateLimitsByLimitId: params.rate_limits_by_limit_id } : {}),
        };
        if (codexSnapshotSaysSomething(merged)) target.rateLimits = merged;
      }
      observer.onRateLimits?.(params.rateLimits ?? params.rate_limits);
    } else if (method === 'turn/completed') {
      const completedTurn = (params.turn as JsonObject) ?? {};
      if (target === this.background) {
        if (completedTurn.id === this.background.vendorTurnId) delete this.background.vendorTurnId;
        return;
      }
      const turn = target as ActiveTurn;
      // Only the turn we started ends it (a late turn/completed of an earlier
      // turn must not end this one).
      if (turn.turnId && completedTurn.id !== undefined && completedTurn.id !== turn.turnId) return;
      if (completedTurn.status === 'failed' || turn.systemError) {
        const error = (completedTurn.error as JsonObject | undefined) ?? turn.lastError;
        if (error) turn.lastError = error;
        // `turn/completed` often follows `systemError` with status
        // `completed` and no error of its own. The usage-limit notification
        // is a separate line; ending here before it arrives kept the generic
        // system error and the account did not switch.
        if (turn.systemError) {
          if (this.knownFailure(turn)) return this.finishSystemError(turn);
          // turn/completed closes the turn. A reason Codex sends after it
          // (it has, in the same burst) is read before the answer to the
          // rate-limit request settleSystemError sends now.
          if (turn.systemErrorTimer) clearTimeout(turn.systemErrorTimer);
          turn.systemErrorTimer = undefined;
          return this.settleSystemError(turn);
        }
        return turn.complete(this.vendorFailure(turn, 'Codex turn failed', { codexTurnFailed: true }));
      }
      if (completedTurn.status === 'interrupted') return turn.complete(turnCancelledError());
      const stopReason = turnStopReason(completedTurn.status);
      if (stopReason) observer.onUsage?.({ stopReason });
      turn.complete();
    } else if (method === 'serverRequest/resolved') {
      // Approved or denied somewhere else (another client, the reviewer): the
      // prompt here is moot.
      const id = String(asRecord(params)?.requestId ?? '');
      this.openApprovals.get(id)?.();
    } else if (method === 'thread/status/changed') {
      const status = asRecord(params.status);
      if (status?.type === 'systemError' && target === this.turn) {
        // Codex gave up on the thread. The notification that says why (a
        // usage limit) follows this status; completing here used to drop it.
        this.noteSystemError(target as ActiveTurn);
      } else if (Array.isArray(status?.activeFlags) && status.activeFlags.includes('waitingOnUserInput')) observer.onPhase?.('waiting for input in Codex');
    } else if (method === 'item/autoApprovalReview/started' || method === 'autoApprovalReview/strictReviewRequired') {
      observer.onPhase?.('reviewing an approval');
    } else if (method === 'mcpServer/startupStatus/updated') {
      const name = typeof params.name === 'string' ? params.name : typeof params.serverName === 'string' ? params.serverName : '';
      observer.onPhase?.(`starting MCP server${name ? ` ${name}` : ''}`);
    } else if (method === 'model/verification') {
      observer.onPhase?.('verifying the model');
    } else if (method === 'modelProvider/authRecoveryStarted') {
      observer.onPhase?.('refreshing sign-in');
    } else if (method === 'item/autoApprovalReview/completed' || method === 'modelProvider/authRecoveryCompleted') {
      // Activity only.
    } else if (method === 'error') {
      const error = (params.error as JsonObject) ?? {};
      // Say why it is retrying, not only that it is.
      if (params.willRetry === true) {
        observer.onPhase?.(typeof error.message === 'string' && error.message ? `retrying: ${error.message.split('\n')[0]!.slice(0, 120)}` : 'retrying');
        // A retry is not the thread ending. A systemError that is only the
        // envelope of that retry must not fail the turn out from under it.
        if (target === this.turn) {
          const active = target as ActiveTurn;
          if (active.systemErrorTimer) clearTimeout(active.systemErrorTimer);
          active.systemErrorTimer = undefined;
          active.systemError = false;
        }
      } else if (typeof error.message === 'string' || error.codexErrorInfo !== undefined || error.codex_error_info !== undefined) {
        target.lastError = error;
        if (target === this.turn && (target as ActiveTurn).systemError) this.finishSystemError(target as ActiveTurn);
      }
    }
  }

  /** Live command output. Rate-limited per item: every consumer of activity
   * events persists or repaints, and a build can emit thousands of deltas. */
  private outputDelta(target: Stream, itemId: string, delta: string): void {
    if (!itemId) return;
    const entry = target.output.get(itemId) ?? { text: '', emittedAt: 0 };
    const text = `${entry.text}${delta}`;
    if (text.length > OUTPUT_BUFFER_LIMIT) entry.cut = true;
    entry.text = text.slice(-OUTPUT_BUFFER_LIMIT);
    target.output.set(itemId, entry);
    const now = Date.now();
    if (now - entry.emittedAt < OUTPUT_EMIT_INTERVAL_MS) return;
    entry.emittedAt = now;
    // Once the buffer has dropped the start, its first lines are not the
    // command's, and are not offered as its head.
    const { outputHead, ...output } = activityOutput(entry.text, { tail: true });
    this.progress(target, itemId, entry.cut || !outputHead ? output : { ...output, outputHead });
  }

  /** What a running item has to show so far, on its own row. */
  private progress(target: Stream, itemId: string, output: Pick<HarnessActivityEvent, 'output' | 'outputOmitted' | 'outputTail' | 'outputHead'>): void {
    if (!itemId) return;
    const item = target.items.get(itemId);
    const activity = item ? codexActivityForItem(item, false) : undefined;
    target.sawActivity = true;
    target.observer.onActivity?.({
      kind: 'tool-start', label: activity?.label ?? 'command', id: itemId, ...output,
      ...(activity?.category ? { category: activity.category } : {}),
      ...(activity?.agent ? { agent: activity.agent } : {}),
      ...(this.childParent.has(itemId) ? { parentId: this.childParent.get(itemId)! } : {}),
    });
  }

  /** The conversation was compacted to fit the model's window: the model now
   * works from a summary of what came before. Said once per turn. */
  private compacted(target: Stream): void {
    if (target.compacted) return;
    target.compacted = true;
    target.observer.onNotice?.(COMPACTED);
  }
}

/** One app-server kept alive across turns: initialize once, open or resume the
 * thread once, then one turn/start per turn. If the child dies (or its thread
 * settings change) the next turn respawns and resumes the thread. */
export function createCodexSession(options: PersistentSessionOptions = {}): CodexSession {
  return new CodexSessionImpl(options);
}

/** One Codex turn over the documented app-server JSONL protocol. Unlike
 * `codex exec --json`, app-server publishes real agent-message deltas and
 * server-initiated approval requests, both of which a rich terminal client
 * must handle to preserve streaming and permission semantics together. */
export function runCodexAppServerTurn(input: CodexAppServerTurnInput, options: PersistentSessionOptions = {}): Promise<CodexAppServerTurnResult> {
  return runOneTurn(createCodexSession(options), input);
}
