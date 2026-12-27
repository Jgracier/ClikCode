/** The seam between the agent loop and whatever supplies model intelligence:
 * one step in, one step out. Deliberately mirrors the vendor transports'
 * callback shape so the UI treats this as one more harness. */

import type { AiHarnessPermissionMode } from '../harness/definition.js';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import type { ToolDefinition, ToolRunResult } from './tool-contract.js';
import type { ContextHints, ContextProfileName } from './context-profile.js';
import type { PermissionRules } from './permissions.js';
import type { OwnModelStatus } from '../gateway/own-models.js';

export interface TokenUsage {
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
  reasoning?: number;
  costMicroUsd?: number;
  /** Of the cost, what the metered model and the GPU time were (the Gateway's `cost_breakdown`). */
  meteredMicroUsd?: number;
  gpuMicroUsd?: number;
}

/** An image the user attached, carried inline so a resumed conversation can
 * resend it after the original file has moved or gone. `data` is base64
 * without a `data:` prefix. */
export interface ImageInput {
  mimeType: string;
  data: string;
  /** The file it came from, for display and for clients that only name it. */
  name?: string;
}

export type ConversationItem =
  /** On a text item, `images` only ever rides on a user item, and only when the model client
   * said it accepts them; `text` still names the files, so a client that
   * cannot send pixels loses nothing by ignoring the field. */
  | { type: 'text'; role: 'user' | 'assistant'; text: string; source?: 'harness'; images?: readonly ImageInput[] }
  /** `signature` is what the vendor issued with the call and requires back with it (see ToolCallSignature). */
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown>; signature?: ToolCallSignature }
  /** `images` are what the tool showed the model (read_file on a picture);
   * `output` still describes them in words for a client that cannot see. */
  | { type: 'tool_result'; id: string; name: string; output: string; isError?: boolean; images?: readonly ImageInput[] }
  | { type: 'summary'; text: string }
  /** A reasoning block the model produced, with the vendor's signature (or redacted form). Sent back
   * on the next step, and only to the model that produced it (`model`): a signature is valid for its vendor alone. */
  | ({ type: 'reasoning' } & ReasoningBlock);

/** What a vendor issued with a tool call and requires back with that call on the next step (Google's thought
 * signature: without one it refuses the step). Like a reasoning block's signature it goes back only to the model
 * that produced it. Google checks that it issued the value, not what the call says (measured 2026-12-24: a call
 * whose arguments were shortened afterwards is accepted with its signature), so a shortened call keeps it. */
export interface ToolCallSignature {
  value: string;
  /** The model the request named when it produced this call. */
  model: string;
}

/** A finished reasoning block that can be sent back: only blocks carrying a signature or redacted data are kept. */
export interface ReasoningBlock {
  text: string;
  signature?: string;
  redactedData?: string;
  /** The model the request named when it produced this block. */
  model: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** A loader's loadable names (ToolDefinition.loadable): read by decision models only. */
  loadable?: readonly string[];
  /** Kept in every request with its schema (ToolDefinition.always). */
  always?: true;
}

export interface ModelStepRequest {
  system: string;
  items: readonly ConversationItem[];
  tools: readonly ToolSpec[];
  /** `none`: the tools stay declared (a history holding tool calls needs
   * them -- Anthropic rejects the request otherwise) but the model may not
   * call one this step. */
  toolChoice?: 'none';
  /** Output headroom reserved by the request budget, even when the client has no window metadata. */
  maxOutputTokens?: number;
  signal?: AbortSignal;
  onTextDelta(text: string): void;
  onReasoningDelta?(text: string): void;
  /** A tool call as it is being written: everything streamed for it so far.
   * `id` is the one the finished call carries in `toolCalls`, so a row
   * opened from this is the row the call settles. */
  onToolCallDelta?(call: StreamingToolCall): void;
  /** The model the server says is answering, as soon as it says so (the
   * Gateway's first frame), with the window it serves when known. */
  onServedModel?(model: string, contextWindow?: number): void;
}

interface StreamingToolCall {
  id: string;
  name: string;
  /** The JSON arguments received so far, possibly cut mid-value. */
  arguments: string;
}

export interface ModelToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** What the vendor issued with this call, kept on the conversation's item so it can be sent back. */
  signature?: ToolCallSignature;
  /** Set when the model's arguments were not a JSON object. The loop answers
   * the call with this instead of running it, so the model hears that its
   * JSON was broken rather than that some required field is missing. */
  argumentsError?: string;
  /** Set by the loop on a call it did not run, with why: answered as an error that says to make the call again. */
  skipped?: string;
}

export interface ModelStepResult {
  text: string;
  toolCalls: ModelToolCall[];
  stopReason: string;
  usage: TokenUsage;
  servedModel?: string;
  contextWindow?: number;
  /** Reasoning blocks of this step with their signatures, to be kept in the conversation. */
  reasoning?: ReasoningBlock[];
}

export interface ModelClient {
  step(request: ModelStepRequest): Promise<ModelStepResult>;
  /** True when the model can see images sent as `ImageInput`s. Without it
   * the loop does not read attached images into the transcript at all. */
  readonly acceptsImages?: boolean;
  /** What is known up front about the inference behind this client (its
   * window, how fast it reads prompts, whether it is hosted). The loop picks
   * the session's context profile from it (context-profile.ts). */
  readonly contextHints?: ContextHints;
  /** How the start of a model that is coming up is going (looking for a server, loading, what is left). Asked
   * while a step waits for the user's own model; absent for a client with nothing to say. */
  startStatus?(): Promise<OwnModelStatus | undefined>;
  /** This client with its calls tagged for `feature` instead (gateway/feature-tag.ts): a sub-agent's steps are not
   * the user's chat in the Gateway's usage log. Absent where nothing is tagged (a model on this machine). */
  forFeature?(feature: string): ModelClient;
}

export type HarnessErrorKind = 'quota' | 'auth' | 'other';

export type PlanEntry = { content: string; status: 'pending' | 'in_progress' | 'completed' };

/** The turn's usage so far, where its context stands, and why the latest
 * model step stopped (`length` is an answer cut off at its output limit). */
export type UsageReport = TokenUsage & { contextTokens?: number; contextWindow?: number; servedModel?: string; contextProfile?: ContextProfileName; stopReason?: string };

/** Optional pre/post tool interception. A pre hook may only veto (it can
 * never widen permissions); a post hook may only rewrite what the model sees. */
/** What every hook call is told; `signal` is the turn's, and cancelling it
 * stops a hook that is still running. */
export interface HookInfo { sessionId: string; cwd: string; signal?: AbortSignal }

interface HarnessHooks {
  preToolUse?(call: ModelToolCall, info: HookInfo): Promise<{ deny?: string } | void> | { deny?: string } | void;
  postToolUse?(call: ModelToolCall, result: ToolRunResult, info: HookInfo): Promise<{ output?: string } | void> | { output?: string } | void;
  /** May refuse the prompt (`block`, shown to the user) or add context to it. */
  userPromptSubmit?(prompt: string, info: HookInfo): Promise<{ block?: string; context?: string } | void>;
  /** Context for a conversation's first turn (`startup`) or its first after a restart (`resume`). */
  sessionStart?(info: HookInfo & { source: 'startup' | 'resume' }): Promise<{ context?: string } | void>;
  /** May keep the agent working when it would finish (`continueWith` is given to the model). */
  stop?(info: HookInfo & { stopHookActive: boolean }): Promise<{ continueWith?: string } | void>;
  /** The same, for a sub-agent about to hand its answer back to its parent. */
  subagentStop?(info: HookInfo & { stopHookActive: boolean; agentId: string; agentType: string; agentTranscriptPath: string }): Promise<{ continueWith?: string } | void>;
  /** The agent is waiting on the user: an approval, or a question it ended its turn on. Watches only. */
  notification?(info: HookInfo & { message: string; notificationType: 'permission_prompt' | 'idle_prompt' }): Promise<void>;
}

export interface AgentTurnInput {
  /** Shared only by agents using the same working directory. Isolated worktrees own their queue. */
  runMutation?<T>(work: () => Promise<T>): Promise<T>;
  sessionId: string;
  cwd: string;
  /** The Gateway agent's instructions (context.ts agentInstructions), when the conversation runs as one. */
  agentInstructions?: string;
  addDirs?: readonly string[];
  prompt: string;
  images?: readonly string[];
  permissionMode: AiHarnessPermissionMode;
  /** The mode as it stands NOW, read before every tool call: a change the user
   * makes mid-turn (ask -> bypass while a turn is running) applies to the rest
   * of that turn, not only the next one. Absent = `permissionMode` throughout. */
  currentPermissionMode?: () => Promise<AiHarnessPermissionMode | undefined>;
  /** The bash tool's OS sandbox (sandbox.ts), resolved from the session's
   * setting by the caller (sessionSandboxMode: unset = on). Absent = off. */
  sandbox?: import('./sandbox.js').SandboxMode;
  /** The sandbox as it stands now, read before every tool call. Absent = `sandbox` throughout. */
  currentSandbox?: () => import('./sandbox.js').SandboxMode | undefined;
  planMode?: boolean;
  /** The chat holds the Orchestrator role: its agent gets the tools to message and stop other chats. */
  orchestrator?: boolean;
  /** Plan mode as it stands now, read before every model step and tool call. Absent = `planMode` throughout. */
  currentPlanMode?: () => boolean;
  modelClient: ModelClient;
  /** Before each model step. A returned client is the one that step calls.
   * `'switch'` ends the loop: the user moved the conversation onto an
   * account this agent does not run, and the caller continues it there. */
  modelClientForStep?: () => Promise<ModelClient | 'switch' | undefined>;
  signal?: AbortSignal;
  /** e.g. ~/.clikcode — always injected, never derived from the real home. */
  stateDir: string;
  /** Where the user-level AGENTS.md lives. Defaults to `stateDir`. */
  userConfigDir?: string;
  /** Home directory used for `~` expansion and the write-deny list.
   * Defaults to os.homedir(); tests inject a temp dir. */
  homeDir?: string;
  /** Default context window when the model client reports none. */
  contextWindow?: number;
  /** The conversation's working size (turn/context-tune.ts workingSize): the view the model reads is held
   * within it, whether or not compaction is on. Absent: only the model's own limits bound the view. */
  contextLimit?: number;
  /** The session's own context profile setting. CLIKCODE_CONTEXT_PROFILE
   * still overrides it; absent, the profile is chosen from the model
   * client's hints (context-profile.ts). */
  contextProfile?: ContextProfileName;
  onResponseDelta?: (text: string, mode?: 'append' | 'replace') => void;
  onActivity?: (event: HarnessActivityEvent) => void;
  onPhase?: (phase: string) => void;
  /** Answering 'always' means "and remember this": the caller offered `rule`
   *  and the agent persists it before proceeding. Returning a plain boolean
   *  stays valid, so an approver that cannot remember anything is unchanged. */
  onApproval?: (title: string, detail?: string, rule?: string, preview?: import('../tui/render/approval-block.js').ApprovalPreview) => Promise<boolean | 'always'>;
  /** Credential fields go from the terminal/panel to the local vault, never into model context. */
  onPrivateSecret?: (name: string, hint: string, signal?: AbortSignal) => Promise<string | undefined>;
  /** ToolContext.signInMcp. */
  onMcpSignIn?: (server: string, signal?: AbortSignal) => Promise<boolean>;
  onPrivateLogin?: (site: string, fields: readonly import('./computer/login-fields.js').LoginField[], signal?: AbortSignal) => Promise<Record<string, string> | undefined>;
  /** Published while the turn can be steered, and with nothing when it cannot (live-input.ts SteerPort). */
  onSteerReady?: (port?: import('../turn/live-input.js').SteerPort) => void;
  /** Steered messages still waiting in the agent's queue when the turn closed
   *  (cancelled, failed, or arrived after the loop's last check): they never
   *  reached the model, so the caller takes them back out of the turn. */
  onSteersUndelivered?: (texts: string[]) => Promise<void>;
  /** The turn's request is in the agent's memory (awaited): the caller records that, durably, before the turn goes on. */
  onRemembered?: () => Promise<void>;
  onUsage?: (usage: UsageReport) => void;
  onPlan?: (entries: PlanEntry[]) => void;
  /** Fired when the user approves a plan and plan mode switches off mid-turn,
   * so the caller can stop passing `planMode: true` on later turns. */
  onPlanModeExit?: (plan: string) => void;
  /** Fired when the agent itself enters plan mode (enter_plan_mode, approved
   * by the user), so the chat keeps it on for later turns. */
  onPlanModeEnter?: () => void;
  /** MCP / skills plug in here later. */
  extraTools?: readonly ToolDefinition[];
  hooks?: HarnessHooks;
  /** The turn's allow rules, shared by reference with its sub-agents so an
   * "always" given anywhere applies to the rest of the turn. Read from the
   * workspace's settings when absent. */
  permissionRules?: { current: PermissionRules };
  /** Replaces the built-in tool set (tests, restricted embeddings). */
  tools?: readonly ToolDefinition[];
  /** Network seams for web_fetch; tests inject fakes. */
  net?: NetworkSeams;
  /** Set when this turn is a `task` sub-agent's: `system` replaces the built-in
   * prompt, the conversation goes to `transcriptFile`, and the turn cannot
   * start sub-agents of its own. `parentSessionId` and `kind` name it to a
   * SubagentStop hook. */
  subagent?: { system: string; transcriptFile: string; checkpoint?: { sessionId: string; turnId: string }; parentSessionId?: string; kind?: 'research' | 'work'; agentType?: string };
}

export interface AgentTurnResult {
  text: string;
  nativeSessionId: string;
  isError?: boolean;
  errorKind?: HarnessErrorKind;
  /** Server-advised wait before retrying a quota failure, in seconds. */
  retryAfter?: number;
  /** The model server's HTTP status for a failed step, where it answered with one. */
  statusCode?: number;
  usage: TokenUsage;
  steps: number;
  /** Why the loop ended. */
  stopReason: 'completed' | 'model-error' | 'account-switch';
  /** The model kept repeating a failing call, so its last reply was asked for
   * with tools off (stall.ts). The turn still completed: that reply is the
   * answer, and the caller says so beside it. */
  stalled?: boolean;
  /** The context profile the turn ran under, so usage can be attributed to it. */
  contextProfile?: ContextProfileName;
}

export interface ResolvedAddress { address: string; family: 4 | 6 }

export interface PinnedResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: AsyncIterable<Uint8Array>;
}

/** GET unless stated: web_search POSTs to Tavily's API and DuckDuckGo's search form. */
export interface PinnedRequestOptions {
  signal?: AbortSignal;
  headers: Record<string, string>;
  method?: 'GET' | 'POST';
  body?: string;
}

export interface NetworkSeams {
  lookup?(hostname: string): Promise<ResolvedAddress[]>;
  /** Performs ONE request (no redirect following) against the already
   * vetted address, so a DNS answer cannot change between check and use. */
  request?(url: URL, pinned: ResolvedAddress, options: PinnedRequestOptions): Promise<PinnedResponse>;
}
