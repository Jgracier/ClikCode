// ============================================
// LOCAL AI HARNESS CONTRACT
// ============================================
// The gateway and a user's computer speak this small, provider-neutral
// vocabulary. Provider adapters remain in the router; credentials deliberately
// do not appear here. A BYO account is a local credential *reference*, never a
// token that can be uploaded to or read by the gateway.

export type AiHarnessRoute = 'local' | 'gateway';
export type AiHarnessAuthKind = 'oauth' | 'api-key' | 'vendor-cli';
export type AiHarnessPermissionMode = 'ask' | 'bypass' | 'auto';
/** Honest integration depth. This describes the transport ClikCode actually
 * uses today, not every feature the vendor product happens to offer. */
export type AiHarnessIntegrationLevel = 'native' | 'structured' | 'compatibility';
/** The transport ClikCode PREFERS for a harness. `acp` and `codex-app-server`
 * are shared protocol clients; the two `*-cli` values are the one-shot argv
 * contract in `turn`, which also remains the fallback for an `acp` harness. */
export type AiHarnessTransport = 'codex-app-server' | 'acp' | 'structured-cli' | 'text-cli';
/** Picker placement. `primary` is shown first, `more` sits behind "More
 * providers", `experimental` is reserved for adapters nobody has run live. */
export interface AiHarnessLiveCheck {
  /** ISO date of the check. */
  at: string;
  verified: boolean;
  method: string;
  note?: string;
}
export type AiHarnessTier = 'primary' | 'more' | 'experimental';
/** Stream-adapter FAMILY, not a vendor name: two vendors that emit the same
 * envelope (Qwen/Amp -> Claude stream-json, Kilo -> OpenCode) declare the same
 * family here instead of being name-mapped inside the CLI. */
export type AiHarnessParser =
  | 'claude-stream-json' | 'codex-items' | 'opencode-json'
  | 'cursor-stream-json' | 'pi-json' | 'cline-json' | 'antigravity' | 'goose'
  | 'generic-json' | 'text' | 'aider';
/** Project instruction file the vendor loads on its own; /init and /memory target it. */
export type AiHarnessMemoryFile = 'CLAUDE.md' | 'AGENTS.md' | 'GEMINI.md' | 'QWEN.md' | 'CONVENTIONS.md';

/** Agent Client Protocol launch contract. Everything the shared ACP client
 * needs to spawn a vendor comes from here; it holds no vendor table itself. */
export interface AiHarnessAcpDefinition {
  /** Where the agent writes why it gave up a prompt it then ends as
   * `cancelled` with nothing said: the newest `log-*.log` in `dir` (`~` is
   * the profile's home), and the last match of `pattern`'s first group in
   * it. Junie answers a JetBrains account with no AI plan this way; only its
   * log says "No active JetBrains AI subscription found". */
  silentRefusalLog?: { dir: string; pattern: string };
  /** Argv that puts the vendor binary into ACP-over-stdio mode. */
  argv: readonly string[];
  /** Dedicated ACP executable when it is not `binary` (Mistral `vibe-acp`). */
  binary?: string;
  /** Package providing a separate ACP executable, installed with the CLI. */
  npmPackage?: string;
  /** Where model/effort/permission flags go relative to `argv`. `after` is for
   * vendors whose flags belong to the ACP subcommand (Droid `exec`). */
  optionPlacement?: 'before' | 'after';
  /** False when CLI flags do not belong to the ACP command. Model and mode
   * are then selected over the protocol. */
  inheritCliOptions?: boolean;
  /** The harness has a models command for cold discovery, and its ACP session lists the same models: a
   * session the user opened reports them, so discovery starts no agent for them (Command Code). */
  liveModelList?: boolean;
  /** ACP and the one-shot CLI read and write one session store: either
   * continues a thread the other started (verified live for Grok Build in
   * both directions). Such a thread is never pinned to the transport that
   * created it -- it runs over ACP, and a turn ACP cannot take (an image, a
   * model its list leaves out) uses the CLI for that turn only. Verified live
   * (a thread started by each, continued by the other, remembering a word)
   * for Claude Code, Grok Build, OpenCode, Kilo, GitHub Copilot and Goose
   * (which resumes by its own id: `session.idByName`); the rest
   * keep each thread on the transport that made it until checked the same
   * way (scripts/verify-shared-sessions.mjs). */
  sharedSessions?: boolean;
  /** Once ACP rejects a model that the CLI supports, keep this conversation
   * on the CLI. Some vendors advertise only a partial ACP inventory; retrying
   * that same failed ACP negotiation for every prompt/account adds latency
   * without changing the result. Use only when both transports share history. */
  pinCliFallback?: boolean;
  /** False for an agent whose initialize response lacks
   * `promptCapabilities.image` (Grok Build 1.0.50): images never go over ACP. */
  promptImages?: false;
  /** False for an agent that advertises `_meta.steering.supported` but does
   * not answer `_session/steering` as claude-agent-acp does. Junie 26.9.22
   * (checked 2026-10-12, one `_session/steering` with
   * `idleBehavior: promptRequired` against an idle session, sandboxed)
   * answers `startedNewTurn`, starting a detached turn ClikCode cannot own. */
  steering?: false;
  /** ACP config option that selects the reasoning effort. */
  effortConfigId?: string;
  /** ACP config option used by agents that select a model provider first. */
  providerConfigId?: string;
  /** ACP mode IDs for ClikCode's permission modes, when the agent exposes
   * permission control through session/set_mode. */
  permissionModeIds?: Readonly<Partial<Record<AiHarnessPermissionMode, string>>>;
  /** The ACP mode ID of the agent's read-only planning mode (session/set_mode),
   * for an agent whose plan mode is a session mode rather than a CLI option
   * (`planMode`). Set while the chat's Plan mode is on, in place of the
   * permission mode's; the agent leaving it (its plan approved) turns it off.
   * Only with live proof the agent switches: claude-agent-acp `plan`. */
  planModeId?: string;
  /** Environment the agent must be SPAWNED with to open a session at all, built
   * from the selected model: `{provider}` and `{model}` are the two halves of
   * a `provider<separator>model` id. Goose's `session/new` fails with
   * "Configuration value not found: GOOSE_PROVIDER" unless both are in its
   * environment at launch (live, goose 1.51.0); the model is otherwise only
   * set after session/new. Surfaced as `harnessAcpLaunch().env`. */
  modelEnv?: Readonly<Record<string, string>>;
  /** Only when the ACP mode accepts an effort flag the one-shot mode lacks. */
  effortArgvPrefix?: readonly string[];
  /** Only when ACP needs a different mapping than `permissionArgv`. `ask` is
   * never sent: ACP's own permission requests implement it. */
  permissionArgv?: Readonly<Partial<Record<'bypass' | 'auto', readonly string[]>>>;
  /** Whether model discovery may open a disposable ACP session. Set false
   * when session/new leaves an unwanted conversation in vendor history. */
  listsModels?: boolean;
  /** Appended when ClikCode starts this agent only to ask it something
   * (its model list), never to run a turn: the vendor's own switch that keeps
   * the user's MCP servers from starting, since a question uses none of them
   * and each is a process. Only where the vendor has such a switch. */
  probeArgv?: readonly string[];
  /** For a vendor with no such switch but a per-server one: this prefix is
   *  repeated once for every server in its MCP config (Copilot's
   *  `--disable-mcp-server <name>`). A model-list probe that starts the
   *  user's servers is a session that starts their OAuth -- Copilot opens the
   *  browser for a server that needs a sign-in as its session starts. */
  probeDisableMcpPrefix?: readonly string[];
  /** The usage this agent reports -- its prompt response's `usage` -- is the
   * SESSION's running total, not the turn's (ACP says per turn; Hermes sends
   * `agent.session_*`, Vibe `session_prompt_tokens`). A turn's share is what
   * the total grew by. Read from each vendor's installed source. */
  usageTotals?: 'session';
  /** Each `agent_message_chunk` carrying a `messageId` is that message so far,
   * not a fragment: a chunk that extends the last is appended, one that
   * rewrites it replaces it (Mistral Vibe). */
  cumulativeChunks?: boolean;
  /** Where the agent keeps its session's running usage when its ACP stream
   * carries none: a JSON file (`{id}` is the ACP session id, `~` and
   * `${VAR:-default}` expand against the profile) and the path to the usage
   * object in it. A turn's usage is what that total grew by across the turn. */
  usageFile?: { path: string; field: readonly string[] };
  /** The vendor's own command that compacts the conversation, sent as a
   * prompt, for one that runs it without listing it among its commands
   * (ClikCode's /compact, turn/compaction.ts), and the tool row it reports a
   * failure on, where it has one: Claude Code's `/compact` answers end_turn
   * after a failed "Compact conversation" row, which must not read as a turn
   * that worked. `settledBy`: an agent that answers the prompt at once and
   * compacts afterwards (Devin) says it finished with this notification,
   * `status` completed or failed; the turn waits for it. */
  compactCommand?: { prompt: string; toolLabel?: string; settledBy?: string };
}

export type AiHarnessOptionCategory =
  | 'model' | 'reasoning' | 'mode' | 'permissions' | 'tools' | 'context'
  | 'session' | 'output' | 'safety' | 'advanced';
export type AiHarnessOptionKind = 'boolean' | 'string' | 'enum' | 'string-list' | 'path' | 'path-list' | 'number';

export interface AiHarnessOptionDefinition {
  /** Stable normalized key stored by ClikCode. */
  id: string;
  label: string;
  description: string;
  category: AiHarnessOptionCategory;
  kind: AiHarnessOptionKind;
  values?: readonly string[];
  /** Explicit argv mapping. `repeat` emits the prefix once per list value. */
  argv?: readonly string[];
  argvStyle?: 'value' | 'flag' | 'repeat' | 'csv';
  /** Some CLIs only accept a flag before their turn subcommand. */
  argvPlacement?: 'root' | 'turn';
  appliesTo?: 'start' | 'resume' | 'both';
  dangerous?: boolean;
  requiresNewSession?: boolean;
}

export interface AiHarnessManagerDefinition {
  label: string;
  /** Side-effect-free list/status command, captured by ClikCode. */
  listArgv?: readonly string[];
  /** Vendor-owned interactive manager. ClikCode suspends its TUI before running it. */
  manageArgv?: readonly string[];
  /** Where this vendor keeps its MCP servers: each file it reads them from,
   *  in the order to read them. ClikCode only reads these (its first-run
   *  import, agent/mcp/import.ts, and the list of what a harness already
   *  has); it never writes a vendor's config. */
  serverFiles?: readonly AiHarnessMcpServerFile[];
}

/** One file a vendor reads its MCP servers from. */
export interface AiHarnessMcpServerFile {
  /** Under the user's home (or an isolated profile that is a whole HOME). */
  homeRelative?: readonly string[];
  /** Under the session workspace; these are read for deduplication, never
   * copied into ClikCode's global MCP inventory. */
  projectRelative?: readonly string[];
  /** Under the vendor's own directory variable (CLAUDE_CONFIG_DIR,
   *  CODEX_HOME), which is what an isolated account profile points at. */
  rootRelative?: readonly string[];
  /** That variable, where ClikCode writes the file and the vendor honours one. */
  rootEnv?: string;
  format: 'json' | 'jsonc' | 'toml' | 'yaml';
  /** Path of the name -> server table inside the file. */
  key: readonly string[];
  /** How one server is spelled there. */
  dialect: 'mcp-servers' | 'gemini' | 'opencode' | 'goose' | 'codex';
}

export interface AiHarnessCapabilityManifest {
  options: readonly AiHarnessOptionDefinition[];
  managers?: Readonly<Partial<Record<'mcp' | 'skills' | 'plugins' | 'agents' | 'hooks' | 'tools', AiHarnessManagerDefinition>>>;
  features?: readonly string[];
}

/** One-shot, non-interactive invocation used by the persistent ClikCode UI. */
export interface AiHarnessTurnDefinition {
  /** No native conversation persists between invocations. */
  stateless?: true;
  startArgv: readonly string[];
  resumeArgv?: readonly string[];
  resumeIdPrefix?: readonly string[];
  /** Used instead of `resumeIdPrefix` when the stored id is a session key
   * (`agent:main:main`) rather than the turn's session id. OpenClaw publishes
   * both, and they are not interchangeable. */
  resumeKeyPrefix?: readonly string[];
  resumeIdSuffix?: readonly string[];
  createIdPrefix?: readonly string[];
  promptArgvPrefix?: readonly string[];
  promptInput?: 'argv' | 'stdin';
  /** A piped prompt is a stream-json user message, and stdin stays open after
   * it while the vendor reports background work, so a task that finishes
   * after the turn's `result` still gets its follow-up turn. Claude Code only:
   * its `-p` mode kills background tasks the moment stdin closes. */
  stdinFormat?: 'stream-json' | 'pi-rpc' | 'amp-json';
  /* `pi-rpc`: Pi's `--mode rpc` -- the prompt is a JSON command on stdin, stdin stays open for the
   * turn, and a message typed meanwhile is a `steer` command (delivered after the running tool calls,
   * before the next model call: pi docs/rpc.md; verified against pi 0.87.0). Images travel in the
   * command (`@file` is refused in RPC mode), not in argv. */
  /** Argv standing in for the prompt when it is piped. Defaults to `['-']`
   * (Codex). `[]` is for a vendor that reads stdin when no prompt is given. */
  stdinArgv?: readonly string[];
  /** How an argv prompt beginning with `-` is kept from parsing as a flag.
   * `double-dash` only for a POSITIONAL prompt on a vendor whose parser
   * honors `--`; the default prefixes one space, which every parser treats
   * as a value and no model treats as meaningful. */
  promptGuard?: 'double-dash' | 'space';
  output: 'text' | 'json' | 'json-lines';
  /** Ordered JSON property names that may contain the final assistant text. */
  responseFields?: readonly string[];
  /** A route that keeps no history between one-shot turns: when the turn
   * result's value at `path` is one of `values`, the session it names cannot
   * be resumed with context, so ClikCode carries its own transcript next turn
   * instead. OpenClaw's CLI back ends (`claude-cli`) refuse to reseed history
   * in `agent --local`. */
  statelessRoute?: { path: readonly string[]; values: readonly string[] };
  /** The agent works in a folder of its own whatever directory it is started
   * in, and its CLI takes none (OpenClaw: `agents.defaults.workspace`,
   * ~/.openclaw/workspace). Asked to create a file, it created it there and
   * said DONE; the chat's folder stayed empty. Each turn then says where the
   * chat's folder is. */
  ownWorkspace?: true;
  /** Model providers (the provider half of a model id) whose route keeps no
   * history between turns, known from the id before the turn runs. Goose's
   * `claude-code` provider runs Claude Code fresh each turn: Goose stores
   * the messages but never hands them back to it (checked on Goose 1.51;
   * its `cursor-agent` provider does remember). */
  statelessProviders?: readonly string[];
  /** Flags for a turn in a folder that is not a git repository. Aider
   * creates one there otherwise -- it made the user's whole ~/projects a
   * repository with nothing in it. */
  outsideRepoArgv?: readonly string[];
  /** Literal phrases this vendor writes into its OWN result text when an
   *  account is out of usage, while still reporting the turn as a success.
   *  Matched literally and declared per harness, never inferred -- see
   *  AiLocalHarnessDefinition in the app's definition.ts for why that
   *  distinction matters. */
  quotaSignals?: readonly string[];
  resumeSupportsWorkspaceSelector?: boolean;
  /** Argv flag that takes inline MCP configuration or a path to an MCP config JSON. Amp takes `['--mcp-config']`. */
  mcpConfigArgv?: readonly string[];
  /** Argv flag that takes an extension file or plugin file. Pi takes `['-e']`. */
  extensionArgv?: readonly string[];
}

/** One way a vendor's own installer runs on one family of operating systems.
 *
 * `script`: the vendor's published install script. ClikCode fetches it from
 * `url` -- https only, and only a URL written here, never one derived from
 * input -- and runs it with no terminal attached (bash or sh on Linux and
 * macOS, PowerShell on Windows), so a script that would stop to ask reads
 * end-of-input and takes its non-interactive path. `args` and `env` are the
 * vendor's own documented switches for that (Goose's CONFIGURE=false).
 *
 * `uv-tool`: `uv tool install <package>`, where the vendor documents that as
 * its install and ships no script for this OS.
 *
 * `needs`: command-line tools the script calls and does not provide (found
 * by running it on a bare machine). ClikCode supplies any the machine lacks
 * before it runs the script (runtime/toolbox.ts); POSIX only, as the Windows
 * scripts are PowerShell.
 *
 * `binDirs`: where it puts the executable. Searched after PATH, because these
 * installers add their directory to a shell profile that an already-running
 * ClikCode never reads. `~` is the home directory; `${NAME}` an environment
 * variable (LOCALAPPDATA, ProgramFiles). */
export type AiInstallerTool = 'curl' | 'unzip' | 'git' | 'bzip2';

export type AiHarnessInstallStep =
  | { kind: 'script'; url: string; args?: readonly string[]; env?: Readonly<Record<string, string>>; needs?: readonly AiInstallerTool[]; binDirs: readonly string[] }
  | { kind: 'uv-tool'; package: string; python?: string; with?: readonly string[]; binDirs: readonly string[] };

/** How to install a vendor CLI that is not an npm package. */
export interface AiHarnessInstaller {
  posix?: AiHarnessInstallStep;
  windows?: AiHarnessInstallStep;
  /** The vendor page the installer was taken from. */
  docs: string;
}

/** What a client can do with one sub-agent (docs/SUBAGENTS.md is the evidence
 * for every entry; a cell moves out of `none` only with evidence there).
 * `read`: `transcript` = a saved vendor transcript plus live frames, `thread` =
 * the vendor's own read call on the child, `session` = a child session,
 * `frames` = only what arrives live, `none`. `steer`: `session` / `thread` =
 * a direct send to the sub-agent, `relay` = a visible steer to the main agent
 * asking it to message the sub-agent, `none` = the vendor gives a client no
 * way. */
export interface AiHarnessSubagents {
  read: 'session' | 'thread' | 'transcript' | 'frames' | 'none';
  steer: 'session' | 'thread' | 'relay' | 'none';
}

/** See AiLocalHarnessDefinition.capabilities. */
export interface AiHarnessFlowCapabilities {
  /** A sub-agent's own tool calls (and prose) arrive as `parentId` children of its row. */
  childActivity: boolean;
  /** The model's reasoning is published and drawn as a thought row. */
  thinking: boolean;
  /** The agent's plan / todo list is published as plan updates. */
  plan: boolean;
  /** Per-turn token usage (or cost / context) is reported. */
  usage: boolean;
  /** Tool results carry the output text the row shows. */
  toolOutput: boolean;
  /** The vendor reports how many background agents are still running when a
   * turn ends (the turn's end line says `Waiting for N background agents`,
   * standard section 10). */
  backgroundAgents: boolean;
  /** The vendor reports background terminals (shells / unified-exec
   * processes) still running: the footer's `N background terminals running`
   * indicator, never on the end line (standard section 10). */
  backgroundTerminals: boolean;
  /** The vendor reports dynamic workflows still running when a turn ends: the
   * end line adds `and N dynamic workflows` (standard section 10). */
  workflows: boolean;
}

/**
 * The stable names exposed by the local harness.  They intentionally describe
 * an account surface rather than a vendor's implementation: direct API keys
 * stay direct, and a vendor CLI profile stays on the user's device.
 */
/** How a vendor takes its automatic-compaction threshold (catalog `compactThreshold`). */
export interface AiHarnessCompactThreshold {
  /** The variable that carries it; with `settingsKey`, the settings file ClikCode writes. */
  env?: string;
  /** A key of the thread's config instead (Codex app-server `thread/start|resume` `config`). */
  config?: string;
  /** Dotted key the value goes at, in the settings `env` names. */
  settingsKey?: string;
  /** What the value is: tokens (the default); a share (0-1) or a whole percent of the
   * model's window, which needs the window known; or Claude Code's auto-compact window
   * (turn/compaction.ts claudeCompactWindow). */
  unit?: 'tokens' | 'share' | 'percent' | 'claude-window';
  /** With `config`: the config key of the vendor's compaction prompt, which ClikCode sets to its
   * state-only summary instructions (Codex `compact_prompt`). */
  promptConfig?: string;
}

export interface AiLocalHarnessDefinition {
  command: string;
  /** What this harness's turns feed the normalized event standard
   * (docs/TURN_FLOW_STANDARD.md section 12), on its primary transport. `true`
   * is a claim ClikCode checks: there is evidence the vendor publishes it and
   * the adapter reads it (src/harness/protocol/turn-flow-conformance.vitest.test.ts
   * holds every entry to its family's fixture). `false` is "this vendor does
   * not publish it, or no verified shape of it exists": the surfaces then draw
   * nothing for it, never a guessed row. Optional only so a definition
   * supplied from outside the catalog still loads; absent reads as all false. */
  capabilities?: AiHarnessFlowCapabilities;
  /** What a client can do with a sub-agent: read it, steer it. Tied to
   * `capabilities.childActivity` by subagents-conformance.vitest.test.ts;
   * absent reads as `none` / `none`. */
  subagents?: AiHarnessSubagents;
  provider: string;
  displayName: string;
  /** Picker placement; the CLI sorts on this and never on a command name. */
  tier: AiHarnessTier;
  /** Preferred transport. A harness that is `structured` ONLY through ACP
   * (Copilot, Hermes: their one-shot mode is plain text) says so here. */
  transport: AiHarnessTransport;
  /** Explicit on every catalog entry. Optional only so an externally supplied
   * definition still classifies structurally via harnessIntegrationLevel(). */
  integration?: AiHarnessIntegrationLevel;
  /** Stream-adapter family that decodes `turn` output. */
  parser: AiHarnessParser;
  /** Instruction file the vendor itself loads for a project. */
  memoryFile: AiHarnessMemoryFile;
  /** True only where `/command` sent as the headless prompt is executed by the
   * vendor. False means ClikCode must expand custom commands itself. */
  nativeSlashPassthrough: boolean;
  /** Vendor custom-command directories, project-relative or `~`-relative. */
  customCommandDirs?: readonly string[];
  acp?: AiHarnessAcpDefinition;
  /** The one-shot `turn` contract below comes from vendor documentation and has
   * not been run live by ClikCode. Details are in the comment above the entry. */
  experimental?: boolean;
  /** The last live check of this entry: when, how, and whether a turn ran end
   * to end. `verified: false` carries the reason in `note`, and the tier stays
   * what it was. Declared in LIVE_CHECKS, not inline. */
  liveCheck?: AiHarnessLiveCheck;
  /** Protocol operations the vendor's own server offers that ClikCode should use instead of
   * working around them, each named for what it replaces:
   *   `compact`     the vendor compacts a thread in place (Codex `thread/compact/start`, pi's rpc
   *                 `compact`), sent by its transport for ClikCode's /compact (turn/compaction.ts);
   *   `model-list`  the server lists the account's models (Codex `model/list`).
   * Only what something reads is declared (nativeOperations.vitest.test.ts fails on an operation nothing consumes); declared from the
   * vendor's generated protocol schema; helpers in harness/transport/codex-native-methods.ts. */
  nativeOperations?: readonly ('compact' | 'model-list')[];
  /** Whether ClikCode can read what an account has left from this harness's
   * own CLI or API: `true` means a probe is registered for it in
   * src/harness/accounts/usage-probes.ts (NATIVE_USAGE_PROBES); `{ none }`
   * says the vendor exposes no such read, with the evidence. Failover then
   * relies on the vendor's error text (`replyErrorPatterns`, `quotaSignals`).
   * Not the same as `capabilities.usage`, which is per-turn token usage. */
  quotaProbe?: true | { none: string };
  /** Model families one sign-in meters independently, each named by the
   * words a model id carries (Antigravity: Claude, Gemini and GPT-OSS pools).
   * A refusal for one model holds only its family's pool. */
  quotaScopes?: Readonly<Record<string, readonly string[]>>;
  /** Where the vendor keeps its state when no profile variable points elsewhere:
   * a directory under the user's home (`.codex`). The model catalog reads
   * `modelCatalogFiles` from it. */
  nativeStateDir?: string;
  /** Files, relative to the profile root (or `nativeStateDir`), that the
   * vendor's model list is read from: a change to one is a new list, so the
   * cached catalog is rebuilt. */
  modelCatalogFiles?: readonly string[];
  /** The command that prints the effort levels the vendor accepts when its flag
   * lives on a subcommand (Hermes `chat --help`); default `--help`. */
  effortHelpArgv?: readonly string[];
  /** Files relative to the user's HOME that the model list also depends on
   * (Goose's `~/.config/goose/config.yaml`), whatever the profile. */
  modelCatalogHomeFiles?: readonly string[];
  /** The model list comes from the models.dev catalog (Copilot, Goose), so a
   * newer copy of that catalog is a new list. */
  modelsDevCatalog?: true;
  /** Accepted values for `effortArgvPrefix`, in ascending order. */
  effortValues?: readonly string[];
  /** Live provider options hidden because the normalized permission selector
   * owns them. A stored value under one of these ids is ignored, not an error. */
  normalizedPermissionOptionIds?: readonly string[];
  /** Option ids this adapter once declared and no longer does. Session state
   * written by an older ClikCode is ignored instead of failing its next turn. */
  retiredOptionIds?: readonly string[];
  /** Only for `profileEnv: 'HOME'`. Redirecting HOME also hides the user's git,
   * ssh-agent, npm, gh and docker configuration from the agent's tools; these
   * are the variables the CLI must set (see HOME_REDIRECT_ENV_DEFAULTS) or pass
   * through so real turns still commit, push and install as the user. */
  profileEnvPassthrough?: readonly string[];
  localAuth: readonly AiHarnessAuthKind[];
  /** Official executable; ClikCode never guesses a binary from a provider id. */
  binary: string;
  /** Official package identity where the vendor publishes one. */
  npmPackage?: string;
  /** The vendor's official installer, for a CLI with no npm package. Every
   * terminal harness declares one of the two (a test holds it), so choosing
   * any harness installs it. */
  installer?: AiHarnessInstaller;
  /** Native argv that begins the vendor-owned interactive login flow. */
  loginArgv?: readonly string[];
  /** Screens of the vendor's login that ClikCode's readers do not know
   * (clack/enquirer menus, `(Y)es/(N)o`, `…:` inputs and links are read on
   * their own): when its text shows `when`, send `send` ({enter} {down} {up}
   * {right} {left} {tab} {esc} {space}) or ask the user and send the answer. In order.
   * Every sign-in runs on ClikCode's screen (src/gateway/login/
   * vendor-sign-in.ts); confirmed per vendor against its real login. */
  loginSteps?: readonly { when: string; send?: string; ask?: { prompt: string; secret?: boolean } }[];
  /** loginArgv where no browser is local (SSH from a phone): the vendor's
   * device-code login, or its link with a token pasted back (Devin's
   * --force-manual-token-flow), because its default returns to a localhost
   * callback a phone cannot reach. */
  loginRemoteArgv?: readonly string[];
  /** A sign-in that is only a key, stored by the vendor's own commands with
   * no screen at all (Deep Agents: `dcode auth list`, `dcode auth set
   * <provider>` reading the key from stdin). ClikCode lists the providers
   * from `providersArgv` (the first word of each line), asks which and the
   * key on its own screen, and pipes the key to `setArgv` ({provider}). With
   * loginKeyRoutes the key is asked first and its route's one label is the
   * provider; Enter alone is the list. */
  loginKeyCommand?: { providersArgv: readonly string[]; setArgv: readonly string[] };
  /** A key-first sign-in through the vendor's own menus: ClikCode asks for
   * the key alone, finds the first route whose endpoint accepts it, and
   * answers the vendor's menus with that route's `choose` labels, in order
   * (an option is the label, or starts with it and then a mark: `OpenAI •
   * unconfigured`, `OpenAI ▸ (...)`; one not on screen is typed into the
   * list's search; `?label`, a menu the vendor may not show, is passed over
   * when it does not), and its key field with the key. A route's endpoint is
   * `url`, a chat-completions endpoint of the vendor's own (a request with
   * no messages: refused for the key, 401/403, or for being empty), or
   * `provider`, one of KEY_PROVIDERS. No model runs. Once the key is in, the
   * vendor's defaults are taken (its current option, a question's shown
   * default); every other screen is still asked. An empty key skips all of
   * it: the vendor's own menus, for its browser sign-ins. */
  loginKeyRoutes?: readonly AiHarnessKeyRoute[];
  /** Where the vendor's own API key is made, shown with the key prompt: a vendor whose sign-in is a key (OpenCode's own provider) has no
   * sign-in link of its own, and the prompt said nothing of where to get one. */
  loginKeyPage?: string;
  /** Labels answering the vendor's sign-in menus (as a route's `choose`
   * does) so its link shows at once, the key field open beside it: its own
   * account with loginKeyRoutes (Cline, Kilo, Nous Portal; Enter in the field
   * for its other sign-ins), its browser login otherwise (Aider's OpenRouter,
   * Devin's). */
  loginAccountChoose?: readonly string[];
  /** Where a key pasted at sign-in is stored by the vendor itself, read
   * from stdin (Codex's `login --with-api-key`); without it, a vendor that
   * takes keys only from its variable gets one saved in the account's
   * profile (src/harness/accounts/profile-key.ts). */
  loginKeyStdinArgv?: readonly string[];
  /** `vendor`: the harness writes a title into its own session file and
   * ClikCode reads it (Claude Code). Absent: the chat is named from the first
   * message. */
  titleSource?: 'vendor';
  /** The model a new chat and an unset session start on, when the harness
   * offers it, instead of the first one its discovery lists (Claude Code:
   * `opus`). */
  defaultModel?: string;
  /** Where the vendor says which models its free plan runs, for the model
   * picker's "free plan" label (free-plan.ts). Never the models themselves:
   * `suffix` -- ids ending in it run free (OpenRouter's `:free`, which Cline,
   * Kilo and Nous share; not Command Code, which refuses its `:free` ids at
   * zero credits); `listed` -- the vendor lists only what the account's own
   * plan runs, so on a free plan (account.plan) every listed model is free. */
  freePlan?: { listed?: true; suffix?: ':free' };
  /** Environment a new account profile carries beyond its root, on every
   * spawn under it; `{profile}/...` is a path inside that profile. Antigravity
   * checks the OS keyring (tied to the D-Bus login session, not $HOME) before
   * its own sign-in, so without these every profile resolved to one shared
   * identity; making the keyring unreachable for that one child process makes
   * it fall through to its native browser sign-in (see commands/account.ts). */
  profileExtraEnv?: Readonly<Record<string, string>>;
  /** Settings an API-key account needs written into the vendor's own
   * settings file (`~/`-relative), merged into whatever is there: Antigravity
   * ignores GEMINI_API_KEY unless `modelProvider` is `gemini`. */
  apiKeySettings?: { path: string; set: Readonly<Record<string, string>> };
  statusArgv?: readonly string[];
  logoutArgv?: readonly string[];
  /** The vendor's own command that brings its CLI up to date (`claude update`, `codex update`, `opencode upgrade`), run with the CLI as
   * `binary updateArgv`. ClikCode runs it for `/update <harness>` and when a moment allows (harness/transport/native/update.ts).
   * Absent: the CLI is an npm package, updated by installing the package afresh, or has no update ClikCode may run. Each is from the
   * CLI's own `--help` (2026-12-12). */
  updateArgv?: readonly string[];
  /** Which of the harness's own options is its read-only planning mode, and
   * the value that turns it on. One "Plan mode" setting drives it on every
   * harness that has one, however the vendor spells it (`--plan`,
   * `--mode plan`, `--use-spec`, Auggie's `--ask`). */
  planMode?: { option: string; value: true | string };
  /** Where the vendor keeps its sign-in, for vendors with no status or logout
   * command (see AiHarnessAuthFile). Signed in when any entry is present.
   * Logout removes the entries without `contains` (whole files that hold
   * nothing but the credential) and the `removeLine` lines. */
  authFiles?: readonly AiHarnessAuthFile[];
  /** Environment variables that sign the vendor in by themselves
   * (GEMINI_API_KEY). Any one set counts as signed in. */
  authEnv?: readonly string[];
  /** macOS only: Keychain generic-password services that hold the sign-in
   * where `authFiles` would elsewhere (Claude Code keeps no credentials file
   * on a Mac). Present counts as signed in; only the item's existence is
   * read, never its secret, so no Keychain prompt appears. `{profileHash}`
   * is `-` and the first 8 hex digits of the SHA-256 of the profile
   * variable's value when that is set, else nothing. */
  authKeychain?: readonly string[];
  /** The vendor runs turns with no sign-in at all (OpenCode's free models,
   * `opencode/big-pickle`, in a fresh home). Choosing it never signs in
   * first; a turn the vendor refuses for want of one signs in then. */
  signInOptional?: true;
  /** The vendor reads its own sign-in from the OS keyring (Copilot's token,
   * Droid's file key): a background run keeps the D-Bus session so it can,
   * where every other background run is cut off from it (no keyring unlock
   * prompt, no browser opened over a desktop portal). */
  keyringAuth?: true;
  /** Side-effect-free version probe; defaults to --version. */
  versionArgv?: readonly string[];
  /** Source-backed selectors ClikCode may safely append at launch. */
  modelArgvPrefix?: readonly string[];
  /** Sign-in for one provider inside a multi-provider harness; `{provider}`
   * is replaced with the provider half of a `provider:model` id. */
  providerLoginArgv?: readonly string[];
  /** What separates provider from model in this harness's ids. Default `:`
   * (Hermes); OpenClaw writes `provider/model`. */
  modelProviderSeparator?: ':' | '/';
  /** Replies that are really a failed call (see AiHarnessReplyErrorPattern). */
  replyErrorPatterns?: readonly AiHarnessReplyErrorPattern[];
  /** Notices the vendor writes into the reply itself, at its start, that are
   * not the model's answer (regular-expression sources). Copilot glues
   * "Info: Remote index: queued <owner>/<repo> for indexing" onto the first
   * answer in a GitHub repository, with no line break. */
  replyNoticePatterns?: readonly string[];
  /** For a harness whose model ids carry their provider (`provider:model`,
   * Hermes): the flag that takes the provider half. The model flag then gets
   * the bare model, since the CLI does not parse the combined form. */
  modelProviderArgvPrefix?: readonly string[];
  /** Side-effect-free vendor command that lists models available to the active account. */
  modelDiscoveryArgv?: readonly string[];
  /** Side-effect-free vendor command printing each model's context window, for a vendor that
   * reports only the share of the window in use (Kiro: `contextUsagePercentage`). Read for the
   * windows alone; the model list stays the transport's. Prints
   * `{models: [{model_id, context_window_tokens}]}`. */
  modelWindowArgv?: readonly string[];
  /** The vendor reads Claude Code's MCP servers and skills on its own unless
   * its own config turns that off: the file (relative to the home) and the TOML
   * section holding `mcps = false` / `skills = false` (Grok's `[compat.claude]`). */
  claudeImports?: { file: string; section: string };
  /** The vendor quits outright when an MCP server it was given does not answer
   * (Grok: "worker quit with fatal: Transport channel closed"), so a server
   * that is down is not handed to it. */
  quitsOnDeadMcpServer?: true;
  /** Arguments that print the identity behind an API key placed in `authEnv[0]`
   * (Amp's `usage` opens with "Signed in as <email>"). */
  keyIdentityArgv?: readonly string[];
  /** The harness streams lifecycle events in the shape of the named vendor
   * (Command Code wraps each under `{ type: 'event', event }`). */
  eventDialect?: 'command-code';  /** How ClikCode reads this vendor's own state for models, beyond a list
   * command or ACP: one reader per strategy in src/harness/accounts/model-catalog.ts. */
  modelStrategy?: 'claude-table' | 'codex-cache' | 'hermes-inventory' | 'openclaw-inventory' | 'aider-providers' | 'copilot-server' | 'goose-providers';
  /** How `modelDiscoveryArgv`'s output is read when it is not plain model ids. */
  modelListFormat?: 'opencode-verbose' | 'pi-table';
  workspaceArgvPrefix?: readonly string[];
  effortArgvPrefix?: readonly string[];
  /** Regular-expression sources (matched against the model id) of models that
   * REFUSE the effort flag though the harness has one: no effort argument is
   * sent for them, whatever the session holds. Auggie answers HTTP 400 to
   * `--reasoning-effort` on haiku4.5, and `auggie model list` publishes no
   * per-model capability to read instead. */
  effortUnsupportedModels?: readonly string[];
  /** The effort flag is taken only beside a model flag: with no model chosen it is left out and the
   * vendor runs its default model at its default effort. Junie: "The --effort option (or
   * JUNIE_EFFORT) requires --model (or JUNIE_MODEL)", and the turn failed. */
  effortNeedsModel?: boolean;
  /** Vendor config key used when effort is expressed as --config key=value. */
  effortConfigKey?: string;
  /** Canonical permission modes this vendor CLI actually maps to a real flag.
   * Absent (the common case) means ClikCode's permissionMode setting is a
   * no-op for this harness — declared here so callers can say so instead of
   * silently accepting a setting that changes nothing. */
  permissionModes?: readonly AiHarnessPermissionMode[];
  /** The vendor refuses bypass when it runs as root, unless IS_SANDBOX is set: Claude Code
   * (`claude-agent-acp` permissions/modes.js `ALLOW_BYPASS = !IS_ROOT || !!process.env.IS_SANDBOX`;
   * the CLI refuses --dangerously-skip-permissions as root the same way). */
  bypassRefusedAsRoot?: boolean;
  /** Exact vendor argv for each normalized permission choice. An empty argv is
   * deliberate: it means the vendor's unflagged default implements that mode. */
  permissionArgv?: Readonly<Partial<Record<AiHarnessPermissionMode, {
    argv: readonly string[];
    placement?: 'root' | 'turn';
  }>>>;
  /** One declaration of a mode for a vendor that has it both as launch flags
   * and as an ACP session mode: the catalog derives `permissionArgv` (the
   * `argv`, `placement`) and `acp.permissionModeIds` (the `acpModeId`) from it
   * at load, so the two launch paths cannot drift. A vendor whose ACP launch
   * flags differ from its turn flags (Hermes: `acp.permissionArgv`) keeps the two
   * fields apart, and so does one declaring only one of them. */
  permissions?: Readonly<Partial<Record<AiHarnessPermissionMode, {
    argv: readonly string[];
    placement?: 'root' | 'turn';
    acpModeId?: string;
  }>>>;
  /** Exact vendor ENVIRONMENT for each normalized permission choice, for a
   * vendor that carries its tool-approval policy that way instead of in argv.
   *
   * Goose is the case this exists for: it has no per-run mode flag at all --
   * only `goose configure`, an in-session `/mode`, and GOOSE_MODE. Leaving it
   * unset is not neutral: its own issue tracker records that a missing
   * GOOSE_MODE auto-approves every tool call, so a harness ClikCode drove
   * without this ran in bypass no matter which mode the user had chosen. */
  permissionEnv?: Readonly<Partial<Record<AiHarnessPermissionMode, Readonly<Record<string, string>>>>>;
  /** Environment every TURN of this harness runs with, whatever the permission
   * mode: a vendor feature that is off unless asked for. Claude Code offers its
   * task-list tools in print mode only with CLAUDE_CODE_ENABLE_TODO_TOOLS set
   * (verified on 2.1.281), and without them it cannot keep a checklist. Current Claude models return their
   * thinking empty unless a summary is asked for (CLAUDE_CODE_THINKING_DISPLAY, read by claude-agent-acp):
   * without it a turn showed nothing from the send until the answer began. Cache expiry is the vendor's to
   * decide: nothing here sets it. */
  turnEnv?: Readonly<Record<string, string>>;
  /** The vendor's own automatic-compaction threshold, set on every launch from
   * ClikCode's one threshold (turn/compaction.ts vendorThresholdPlan): the
   * vendor's agent loop checks it before each model call and compacts itself
   * there, mid-turn, with its own summary. Only per launch -- env, a thread's
   * config, a file ClikCode owns -- never the user's own vendor config. */
  compactThreshold?: AiHarnessCompactThreshold;
  /** Argv that precedes each image path on a turn, e.g. `['--image']`. Absent
   * means this vendor CLI has no attach-an-image flag ClikCode knows about. */
  imageArgvPrefix?: readonly string[];
  imageArgvStyle?: 'separate' | 'concatenated';
  /** Vendor-supported configuration root used for isolated local accounts. */
  profileEnv?: string;
  turn?: AiHarnessTurnDefinition;
  /**
   * Source-backed native session invocation.  Omitted means ClikCode may
   * launch the harness but must not claim it can centrally resume its chats.
   */
  session?: {
    resumeIdPrefix?: readonly string[];
    /** See `AiHarnessTurnDefinition.resumeKeyPrefix`. */
    resumeKeyPrefix?: readonly string[];
    /** Let ClikCode allocate the UUID before the vendor process starts. */
    createIdPrefix?: readonly string[];
    /** Ask the vendor CLI to allocate an empty session and print its id. */
    createSessionArgv?: readonly string[];
    /** Aider-style exact history file owned by the ClikCode session. */
    idKind?: 'uuid' | 'history-file';
    /** The `uuid` ClikCode mints is the session's NAME (`createIdPrefix` is
     *  `--name`), and the vendor resumes by an id of its own that neither
     *  its stream nor its exit reports (Goose: `20261005_1`). ClikCode looks
     *  the id up by that name in `discoverArgv`'s listing and keeps the id,
     *  which its ACP agent loads too; a chat stored by name earlier is
     *  looked up the same way. */
    idByName?: true;
    /** Machine-readable (or stable UUID-bearing) vendor session listing. */
    discoverArgv?: readonly string[];
    discoverFormat?: 'json' | 'json-lines' | 'text';
    /** `discoverArgv` lists the vendor's sessions from every folder, not the
     * one it runs in, so one listing serves every folder ClikCode opens in.
     * Nothing in the argv or the rows says so (Hermes' table carries no
     * folder at all); each vendor's own `--help` does: a folder filter that
     * the listing leaves out (Hermes `--workspace`, Goose `--working_dir`), or
     * no folder concept (OpenClaw lists per agent). */
    discoverAllFolders?: true;
  };
}

export const AI_LOCAL_HARNESS_ADAPTER_VERSION = 7;

/** Largest prompt ClikCode will place in argv. Linux caps ONE argument at
 * 128 KiB (MAX_ARG_STRLEN) and Windows caps the whole command line at ~32 KiB
 * of UTF-16; 96 KiB leaves room for the rest of argv on POSIX. A caller with a
 * larger prompt must use a `promptInput: 'stdin'` harness or spill to a file. */
export const maxPromptArgvBytes = 96 * 1024;

/** Variables a HOME-redirected account needs so the agent's tools still act as
 * the user. Value = path under the REAL home to point the variable at; `null`
 * = pass the caller's own value through unchanged. ssh itself resolves keys
 * from the passwd home, not $HOME, so only the agent socket needs carrying. */
export const HOME_REDIRECT_ENV_DEFAULTS: Readonly<Record<string, string | null>> = {
  GIT_CONFIG_GLOBAL: '~/.gitconfig',
  NPM_CONFIG_USERCONFIG: '~/.npmrc',
  // npx keeps every MCP server it runs here; one per profile was 2.5 GB.
  NPM_CONFIG_CACHE: '~/.npm',
  // pnpm's own cache and store, the same duplication for pnpm installs.
  NPM_CONFIG_CACHE_DIR: '~/.cache/pnpm',
  NPM_CONFIG_STORE_DIR: '~/.local/share/pnpm/store',
  GH_CONFIG_DIR: '~/.config/gh',
  DOCKER_CONFIG: '~/.docker',
  GNUPGHOME: '~/.gnupg',
  CARGO_HOME: '~/.cargo',
  RUSTUP_HOME: '~/.rustup',
  // The `junie` launcher reads its installed builds from ${JUNIE_DATA:-$HOME/.local/share/junie}/versions,
  // empty under a private HOME ("[Junie] Error: No version found"); sign-in lives in ~/.junie, so it stays isolated.
  JUNIE_DATA: '~/.local/share/junie',
  SSH_AUTH_SOCK: null,
  GIT_SSH_COMMAND: null,
};
const HOME_REDIRECT_ENV_PASSTHROUGH: readonly string[] = Object.keys(HOME_REDIRECT_ENV_DEFAULTS);

/** The provider labels OpenCode, Kilo, Cline and Pi all show in their own
 * provider menus, in the order they list them. Each harness spreads this and
 * overrides only the labels its menu spells differently, so a provider the
 * menus agree on is written once. */
const SHARED_PROVIDER_MENU_LABELS: Partial<Record<AiKeyProviderId, string | readonly string[]>> = {
  anthropic: 'Anthropic', openrouter: 'OpenRouter', openai: 'OpenAI', google: 'Google Gemini', xai: 'xAI', groq: 'Groq', cerebras: 'Cerebras',
  huggingface: 'Hugging Face', fireworks: 'Fireworks AI', mistral: 'Mistral', deepseek: 'DeepSeek', moonshot: 'Moonshot AI', 'moonshot-cn': 'Moonshot AI (China)',
  zai: 'Z.AI', minimax: 'MiniMax (minimax.io)', together: 'Together AI',
};

/** Kilo Code CLI is an OpenCode fork: same subcommands, same `run --format
 * json` envelope, same session store layout. It derives from this base so a
 * corrected OpenCode flag can never leave a stale copy behind in Kilo. Only
 * identity, packaging and the permission mapping differ per entry.
 * ACP is the primary transport; the structured CLI remains available for
 * turns whose capabilities the agent does not advertise. */
const OPENCODE_FAMILY = {
  modelListFormat: 'opencode-verbose',
  transport: 'acp', integration: 'structured', parser: 'opencode-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false,
  customCommandDirs: ['.opencode/command', '~/.config/opencode/command'],
  // session/new configOptions `mode` (category mode): opencode build|plan (1.x), kilo code|ask|debug|orchestrator|plan.
  // `/compact` sent as the prompt runs the vendor's own session.summarize, though ACP does not list it (live 2026-11-22).
  acp: { argv: ['acp'], inheritCliOptions: false, sharedSessions: true, planModeId: 'plan', compactCommand: { prompt: '/compact' } },
  localAuth: ['api-key', 'oauth', 'vendor-cli'], loginArgv: ['auth', 'login'], providerLoginArgv: ['auth', 'login', '--provider', '{provider}'],
  // Kilo's list (a fork) names them the same; both checked signed out.
  loginKeyRoutes: providerKeyRoutes([], { ...SHARED_PROVIDER_MENU_LABELS, openai: ['OpenAI', 'Manually enter API Key'], google: 'Google', xai: ['xAI', 'Manually enter API Key'] }),
  authFiles: [{ path: '${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json', contains: '"type"' }], modelProviderSeparator: '/', modelArgvPrefix: ['--model'], modelDiscoveryArgv: ['models', '--verbose'], workspaceArgvPrefix: ['--dir'],
  effortArgvPrefix: ['--variant'], effortValues: ['minimal', 'low', 'medium', 'high', 'max'],
  // `ask` is the vendor's own `permission` config set by OPENCODE_PERMISSION (Kilo: KILO_PERMISSION): left unset, opencode/kilo write files and run
  // shell without asking (live 1.18.32 / 7.7.6: hello.txt created). With edit+bash "ask" the same prompt was refused at the permission request
  // ("permission requested: edit ...; auto-rejecting"); over ACP the request reaches ClikCode as session/request_permission.
  permissionModes: ['ask', 'bypass'], permissionArgv: { ask: { argv: [] }, bypass: { argv: ['--auto'] } }, permissionEnv: { ask: { OPENCODE_PERMISSION: '{"edit":"ask","bash":"ask"}' } }, normalizedPermissionOptionIds: ['auto-approve'],
  imageArgvPrefix: ['--file'],
  // `opencode upgrade` / `kilo upgrade [target]` (each CLI's own --help).
  updateArgv: ['upgrade'],
  turn: { promptGuard: 'double-dash', startArgv: ['run', '--format', 'json', '--thinking'], resumeIdPrefix: ['--session'], output: 'json-lines', responseFields: ['text', 'content'] },
  session: { resumeIdPrefix: ['--session'], discoverArgv: ['session', 'list', '--format', 'json'], discoverFormat: 'json' },
} as const satisfies Partial<AiLocalHarnessDefinition>;
// OpenCode-only declarations a fork must not inherit by accident.
const { customCommandDirs: _openCodeCommandDirs, normalizedPermissionOptionIds: _openCodePermissionAliases, ...OPENCODE_FORK_BASE } = OPENCODE_FAMILY;

/** `cmdc acp` (Command Code 1.74.3), read from its installed cli.mjs and run
 * signed in under scripts/vendor-sandbox.mjs on 2026-10-10: session/new returns
 * `modes` (default, auto-accept, plan, dont-ask, bypass), `configOptions` model
 * (84 ids, the same as `--list-models`) and effort (category thought_level; the
 * values depend on the selected model -- Sonnet 5.5 low..max, DeepSeek V4 Flash
 * off/high/max), and it asks permission over session/request_permission.
 * session/set_mode and session/set_config_option(model|effort) all answered.
 * Its ACP command takes no CLI flags, so model/effort/mode go over the protocol.
 * The one-shot `--print` contract stays for turns ACP cannot take. Not claimed:
 * sharedSessions (ACP and `--resume` ids were not shown to name one store). */
const COMMAND_CODE_ACP = {
  argv: ['acp'], inheritCliOptions: false, liveModelList: true, effortConfigId: 'effort',
  planModeId: 'plan',
} as const satisfies AiHarnessAcpDefinition;

/** Hermes ends a failed call as an ordinary turn whose whole reply is the
 * error -- over ACP too, with stop reason `end_turn` -- so the words are the
 * only signal. Read from agent/conversation_loop.py and hermes_cli/auth.py. */
const HERMES_REPLY_ERRORS: readonly AiHarnessReplyErrorPattern[] = [
  { pattern: '^(?:API call failed after \\d+ retries: )?HTTP (\\d{3})\\b' },
  { pattern: '^No access token found for .+ login', status: 401 },
];

/** Copilot reports a failed model call over ACP as an ordinary reply ending
 * the turn normally: `Error: <reason> (Request ID: 4755:2BCAD5:…)`. Captured
 * twice from Copilot 1.0.88 (a monthly-quota refusal); the request id is what
 * no answer of the model's would carry. */
const COPILOT_REPLY_ERRORS: readonly AiHarnessReplyErrorPattern[] = [
  { pattern: '^Error: .+ \\(Request ID: [0-9A-Fa-f:]+\\)$' },
  // Copilot 1.0.x, a model the account lists but may not use, every turn alike: no request id,
  // and the turn still ends end_turn. One line, the vendor's own prefix.
  { pattern: '^Error: Execution failed: [^\\n]+$' },
];

/** Goose writes a provider failure into the chat as its own message, framed
 * by two fixed sentences (both present in the goose 1.51 binary). */
const GOOSE_REPLY_ERRORS: readonly AiHarnessReplyErrorPattern[] = [
  { pattern: '^Ran into this error: [\\s\\S]*Please retry if you think this is a transient or recoverable error\\.$' },
];

/** Auggie emits a quota refusal as assistant prose over ACP, with a warning
 * emoji and bold text, then ends the prompt normally. */
const AUGGIE_REPLY_ERRORS: readonly AiHarnessReplyErrorPattern[] = [
  { pattern: '^\\s*(?:⚠️\\s*)?\\*{0,2}You have run out of usage for\\b', status: 402 },
];

/** Cursor's ActionRequiredError is written into the chat as an ordinary
 * agent_message_chunk, then the turn ends successfully. Confirmed in
 * cursor-agent 2026.09.26: action `upgrade` → "Upgrade your plan to continue",
 * `payment` → "Add a payment method to continue", `login` → "Please sign in
 * to continue". Without these, ClikCode treated the notice as the answer and
 * never switched accounts. The trailing form is deliberate: Cursor appends
 * the notice after any real progress already streamed. */
const CURSOR_REPLY_ERRORS: readonly AiHarnessReplyErrorPattern[] = [
  { pattern: '(?:^|\\n\\n)Upgrade your (?:plan|account) to continue\\.?\\s*$', status: 402 },
  { pattern: '(?:^|\\n\\n)Add a payment method to continue\\.?\\s*$', status: 402 },
  { pattern: '(?:^|\\n\\n)Please sign in to continue\\.?\\s*$', status: 401 },
];

export type AiHarnessKeyRoute = { choose: readonly string[] } & ({ url: string } | { provider: AiKeyProviderId });

/** API-key providers the multi-provider harnesses list, and how to ask one
 * whether it takes a key without running a model: `probe` answers 2xx to
 * a key it takes (a GET of its model list, or its key's own info where the
 * list is public), sent as `header` (default: Authorization: Bearer) with
 * `headers`.
 * `prefixes`: how the provider's keys begin. A key with one of them is
 * sent only to the providers that issue it; a key with none, only to those
 * with no prefixes or with `unprefixed` (OpenAI's older `sk-` keys). A key
 * never goes to a provider that could not have issued it. */
export interface AiKeyProvider {
  probe: string; header?: 'x-api-key' | 'x-goog-api-key'; headers?: Readonly<Record<string, string>>;
  prefixes?: readonly string[]; unprefixed?: true;
}
/** Hermes is signed in by a portal or provider login (auth.json) or a
 * provider key (.env). Not `hermes status`: it exits 0 with neither -- "Model:
 * (not set)", every key "not set" (2026-10-06) -- and two empty profiles read
 * as signed in. */
const HERMES_AUTH_FILES = [
  { path: '${HERMES_HOME:-~/.hermes}/auth.json', contains: '"access_token"' },
  { path: '${HERMES_HOME:-~/.hermes}/.env', contains: '_API_KEY=' },
  // A credential alone is not a usable setup: with auth.json and .env but no model block here, `hermes acp` ends "No LLM provider configured".
  { path: '${HERMES_HOME:-~/.hermes}/config.yaml', contains: 'model:\n  default:' },
] as const;

export const KEY_PROVIDERS = {
  anthropic: { probe: 'https://api.anthropic.com/v1/models', header: 'x-api-key', headers: { 'anthropic-version': '2023-06-01' }, prefixes: ['sk-ant-'] },
  openrouter: { probe: 'https://openrouter.ai/api/v1/key', prefixes: ['sk-or-'] },
  openai: { probe: 'https://api.openai.com/v1/models', prefixes: ['sk-proj-', 'sk-svcacct-', 'sk-admin-'], unprefixed: true },
  google: { probe: 'https://generativelanguage.googleapis.com/v1beta/models', header: 'x-goog-api-key', prefixes: ['AIza'] },
  xai: { probe: 'https://api.x.ai/v1/models', prefixes: ['xai-'] },
  groq: { probe: 'https://api.groq.com/openai/v1/models', prefixes: ['gsk_'] },
  cerebras: { probe: 'https://api.cerebras.ai/v1/models', prefixes: ['csk-'] },
  huggingface: { probe: 'https://huggingface.co/api/whoami-v2', prefixes: ['hf_'] },
  fireworks: { probe: 'https://api.fireworks.ai/inference/v1/models', prefixes: ['fw_'], unprefixed: true },
  mistral: { probe: 'https://api.mistral.ai/v1/models' },
  deepseek: { probe: 'https://api.deepseek.com/models' },
  moonshot: { probe: 'https://api.moonshot.ai/v1/models' },
  'moonshot-cn': { probe: 'https://api.moonshot.cn/v1/models' },
  zai: { probe: 'https://api.z.ai/api/paas/v4/models' },
  minimax: { probe: 'https://api.minimax.io/v1/models' },
  together: { probe: 'https://api.together.xyz/v1/models' },
  // OpenCode's own key (opencode.ai/auth): one key for its Zen and Go plans. Its model list refuses a key it did not issue (401).
  opencode: { probe: 'https://opencode.ai/zen/v1/models' },
} as const satisfies Record<string, AiKeyProvider>;
export type AiKeyProviderId = keyof typeof KEY_PROVIDERS;

/** A multi-provider harness's key routes: per provider, its option in the
 * vendor's provider list and any menu after it, behind `first` (the
 * vendor's own way into its API-key providers). */
function providerKeyRoutes(first: readonly string[], labels: Partial<Record<AiKeyProviderId, string | readonly string[]>>): AiHarnessKeyRoute[] {
  return (Object.entries(labels) as [AiKeyProviderId, string | readonly string[]][])
    .map(([provider, label]) => ({ provider, choose: [...first, ...(typeof label === 'string' ? [label] : label)] }));
}

/** Vendor installers for the CLIs that are not npm packages. Each URL was
 * fetched and read before it was written here (and each one's Windows
 * counterpart is the one the vendor's own install page gives), and each
 * `binDirs` is where that script really writes the binary. */
const LOCAL_BIN = '~/.local/bin';
const HARNESS_INSTALLERS = {
  // Symlinks `cursor-agent` (and `agent`) into ~/.local/bin; on Windows it
  // copies cursor-agent.cmd into %LOCALAPPDATA%\cursor-agent.
  cursor: {
    posix: { kind: 'script', needs: ['curl'], url: 'https://cursor.com/install', binDirs: [LOCAL_BIN] },
    windows: { kind: 'script', url: 'https://cursor.com/install?win32=true', binDirs: ['${LOCALAPPDATA}/cursor-agent'] },
    docs: 'https://cursor.com/docs/cli/installation',
  },
  // aider.chat's scripts install uv, then `uv tool install aider-chat`.
  aider: {
    posix: { kind: 'script', needs: ['curl'], url: 'https://aider.chat/install.sh', binDirs: [LOCAL_BIN] },
    windows: { kind: 'script', url: 'https://aider.chat/install.ps1', binDirs: [LOCAL_BIN] },
    docs: 'https://aider.chat/docs/install.html',
  },
  // block/goose now redirects to aaif-goose/goose: the project moved, it was
  // not forked (same repository, homepage goose-docs.ai). CONFIGURE=false is
  // the scripts' documented switch for not starting `goose configure`.
  goose: {
    posix: { kind: 'script', needs: ['curl', 'bzip2'], url: 'https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh', env: { CONFIGURE: 'false' }, binDirs: [LOCAL_BIN] },
    windows: { kind: 'script', url: 'https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1', env: { CONFIGURE: 'false' }, binDirs: [LOCAL_BIN] },
    docs: 'https://goose-docs.ai/docs/getting-started/installation',
  },
  // A single binary: /usr/local/bin when writable (already on every PATH, so
  // not listed), else ~/.local/bin. There is no Windows script; the
  // documented install there is uv's.
  openhands: {
    posix: { kind: 'script', needs: ['curl'], url: 'https://install.openhands.dev/install.sh', binDirs: [LOCAL_BIN] },
    windows: { kind: 'uv-tool', package: 'openhands', python: '3.12', binDirs: [LOCAL_BIN] },
    docs: 'https://docs.openhands.dev/openhands/usage/cli/installation',
  },
  // Installs uv if needed, then mistral-vibe (which ships `vibe` and `vibe-acp`).
  vibe: {
    posix: { kind: 'script', needs: ['curl'], url: 'https://mistral.ai/vibe/install.sh', binDirs: [LOCAL_BIN] },
    windows: { kind: 'uv-tool', package: 'mistral-vibe', binDirs: [LOCAL_BIN] },
    docs: 'https://docs.mistral.ai/vibe/code/cli/install-setup',
  },
  // --non-interactive / -NonInteractive: the scripts' own switch for skipping
  // the stages that ask (API keys, settings) -- ClikCode signs in separately.
  hermes: {
    posix: { kind: 'script', needs: ['curl', 'git'], url: 'https://hermes-agent.nousresearch.com/install.sh', args: ['--non-interactive'], binDirs: [LOCAL_BIN] },
    windows: { kind: 'script', url: 'https://hermes-agent.nousresearch.com/install.ps1', args: ['-NonInteractive'], binDirs: ['${LOCALAPPDATA}/hermes/bin'] },
    docs: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation',
  },
  // `kiro-cli` into ~/.local/bin on Linux. On macOS the script installs the
  // Kiro CLI app into /Applications, whose bundle carries the binary; on
  // Windows an MSI into Program Files.
  kiro: {
    posix: { kind: 'script', needs: ['curl', 'unzip'], url: 'https://cli.kiro.dev/install', binDirs: [LOCAL_BIN, '/Applications/Kiro CLI.app/Contents/MacOS'] },
    windows: { kind: 'script', url: 'https://cli.kiro.dev/install.ps1', binDirs: ['${ProgramFiles}/Kiro-Cli', '${ProgramFiles}/Kiro-Cli/bin'] },
    docs: 'https://kiro.dev/docs/cli/installation/',
  },
  // A native Go binary -- no Node, no npm -- at ~/.local/bin/agy.
  antigravity: {
    posix: { kind: 'script', needs: ['curl'], url: 'https://antigravity.google/cli/install.sh', binDirs: [LOCAL_BIN] },
    windows: { kind: 'script', url: 'https://antigravity.google/cli/install.ps1', binDirs: ['${LOCALAPPDATA}/agy/bin'] },
    docs: 'https://antigravity.google/docs/cli/install/',
  },
  // The ACP adapter is a separate Python extra, so installing only
  // deepagents-code would leave `dcode --acp` unusable.
  dcode: {
    posix: { kind: 'uv-tool', package: 'deepagents-code', python: '3.12', with: ['deepagents-acp'], binDirs: [LOCAL_BIN] },
    windows: { kind: 'uv-tool', package: 'deepagents-code', python: '3.12', with: ['deepagents-acp'], binDirs: [LOCAL_BIN] },
    docs: 'https://github.com/langchain-ai/deepagents/blob/main/libs/acp/README.md',
  },
  devin: {
    posix: { kind: 'script', needs: ['curl'], url: 'https://cli.devin.ai/install.sh', binDirs: [LOCAL_BIN] },
    windows: { kind: 'script', url: 'https://static.devin.ai/cli/setup.ps1', binDirs: ['${LOCALAPPDATA}/devin/cli/bin'] },
    docs: 'https://docs.devin.ai/cli',
  },
  junie: {
    posix: { kind: 'script', needs: ['curl', 'unzip'], url: 'https://junie.jetbrains.com/install.sh', binDirs: [LOCAL_BIN] },
    windows: { kind: 'script', url: 'https://junie.jetbrains.com/install.ps1', binDirs: [LOCAL_BIN] },
    docs: 'https://junie.jetbrains.com/docs/junie-cli.html',
  },
  mcode: {
    posix: { kind: 'script', needs: ['curl'], url: 'https://filecdn.minimax.chat/public/install.sh', binDirs: ['~/.minimax-code/bin'] },
    windows: { kind: 'script', url: 'https://filecdn.minimax.chat/public/install.ps1', binDirs: ['~/.minimax-code'] },
    docs: 'https://github.com/MiniMax-AI/minimax-code',
  },
} as const satisfies Readonly<Record<string, AiHarnessInstaller>>;

const CATALOG_HARNESSES: readonly AiLocalHarnessDefinition[] = [
  // Auto-compacts at CLAUDE_CODE_AUTO_COMPACT_WINDOW less its summary buffer (code.claude.com/docs/en/env-vars; 2.1.330 bundle).
  { command: 'claude', compactThreshold: { env: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', unit: 'claude-window' }, modelStrategy: 'claude-table', quotaProbe: true, nativeStateDir: '.claude', modelCatalogFiles: ['settings.json'], subagents: { read: 'transcript', steer: 'relay' }, capabilities: { childActivity: true, thinking: true, plan: true, usage: true, toolOutput: true, backgroundAgents: true, backgroundTerminals: true, workflows: true }, provider: 'anthropic', displayName: 'Claude Code', titleSource: 'vendor', defaultModel: 'opus', tier: 'primary', transport: 'acp', acp: { binary: 'claude-agent-acp', npmPackage: '@agentclientprotocol/claude-agent-acp', argv: [], inheritCliOptions: false, listsModels: false, effortConfigId: 'effort', planModeId: 'plan', sharedSessions: true, compactCommand: { prompt: '/compact', toolLabel: 'Compact conversation' } }, integration: 'structured', parser: 'claude-stream-json', memoryFile: 'CLAUDE.md', nativeSlashPassthrough: true, customCommandDirs: ['.claude/commands', '~/.claude/commands'], effortValues: ['low', 'medium', 'high', 'xhigh', 'max'], localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'claude', updateArgv: ['update'], authKeychain: ['Claude Code-credentials{profileHash}'], authFiles: [{ path: '${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json', jsonFields: ['claudeAiOauth.accessToken', 'claudeAiOauth.refreshToken'] }], authEnv: ['ANTHROPIC_API_KEY'], npmPackage: '@anthropic-ai/claude-code', loginArgv: ['auth', 'login'], loginSteps: [{ when: 'Login successful. Press Enter to continue', send: '{enter}' }], statusArgv: ['auth', 'status'], logoutArgv: ['auth', 'logout'], modelArgvPrefix: ['--model'], effortArgvPrefix: ['--effort'], bypassRefusedAsRoot: true, permissionModes: ['ask', 'bypass', 'auto'], permissions: { ask: { argv: ['--permission-mode', 'manual', '--permission-prompts', 'none'], acpModeId: 'default' }, bypass: { argv: ['--permission-mode', 'bypassPermissions', '--permission-prompts', 'none', '--allow-dangerously-skip-permissions'], acpModeId: 'bypassPermissions' }, auto: { argv: ['--permission-mode', 'auto', '--permission-prompts', 'none'], acpModeId: 'auto' } }, turnEnv: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', CLAUDE_CODE_THINKING_DISPLAY: 'summarized' }, profileEnv: 'CLAUDE_CONFIG_DIR', turn: { startArgv: ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages'], createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'], promptInput: 'stdin', stdinFormat: 'stream-json', stdinArgv: [], output: 'json-lines', responseFields: ['result'] }, session: { idKind: 'uuid', createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'] } },
  // Grok Build speaks Claude Code's stream-json shape exactly -- verified live
  // against `grok -p --output-format streaming-messages-json`, whose first
  // line is {"type":"system","subtype":"init","session_id":…} and whose last
  // is {"type":"result",…,"usage":{…}} -- so it reuses that parser rather
  // than getting a near-identical one of its own. Its ACP server publishes
  // session-wide token usage, which ClikCode turns into a per-turn reading.
  // It publishes no quota window (errors are balance-based: HTTP 402).
  // grok 1.0.50 --reasoning-effort accepts none|minimal|low|medium|high|xhigh|max (its own parse error); the session's
  // reasoning_effort configOption narrows this static fallback per model.
  // No compactThreshold: 1.0.92 reads GROK_AUTO_COMPACT_THRESHOLD_PERCENT (binary), but set to 8% of its 256k window it did not
  // compact at 20.6k-24.8k tokens (sandbox, 2026-11-22; why not established). ClikCode compacts it after the turn.
  { command: 'grok', claudeImports: { file: '.grok/config.toml', section: 'compat.claude' }, quitsOnDeadMcpServer: true, quotaProbe: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { listed: true }, provider: 'xai', displayName: 'Grok Build', tier: 'primary', transport: 'acp', acp: { argv: ['agent', 'stdio'], inheritCliOptions: false, effortConfigId: 'reasoning_effort', sharedSessions: true, promptImages: false }, integration: 'structured', parser: 'claude-stream-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, effortValues: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'grok', updateArgv: ['update'], npmPackage: '@xai-official/grok', authFiles: [{ path: '~/.grok/auth.json' }], authEnv: ['XAI_API_KEY'], loginArgv: ['login'], logoutArgv: ['logout'], modelArgvPrefix: ['--model'], modelDiscoveryArgv: ['models'], workspaceArgvPrefix: ['--cwd'], effortArgvPrefix: ['--reasoning-effort'], permissionModes: ['ask', 'bypass', 'auto'], permissionArgv: { ask: { argv: ['--permission-mode', 'default'] }, bypass: { argv: ['--permission-mode', 'bypassPermissions'] }, auto: { argv: ['--permission-mode', 'auto'] } }, turn: { startArgv: ['--output-format', 'streaming-messages-json', '--include-partial-messages'], createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'], promptArgvPrefix: ['-p'], output: 'json-lines', responseFields: ['result'] }, session: { idKind: 'uuid', createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'] } },
  // Restored and re-checked against gemini 0.60.0 on a real install, not the
  // entry this replaces. What changed: --acp is the flag now (the old
  // --experimental-acp is deprecated), -r/--resume takes "latest" or an index
  // rather than an id, --session-id starts a NEW session with a given uuid,
  // and -o/--output-format offers text|json|stream-json (confirmed by the
  // rejection of anything else). Its approval modes are default / auto_edit /
  // yolo / plan.
  //
  // No loginArgv: Gemini's auth lives behind /auth inside its own interactive
  // session, with nothing scriptable. An empty argv is still meaningful --
  // ClikCode's login flow gates on the field being present at all, and
  // without it a fresh install never gets handed a real terminal to sign in.
  // Sign-in (2026-10-03, real gemini 0.62 signed out): --skip-trust skips the
  // folder-trust dialog; its method menu, Google link + authorization code and
  // key box are read on ClikCode's screen. Signed in, it restarts into its chat,
  // which the step quits.
  // CLI turns (0.62.0, 2026-10-04): `--resume <id>` continues a thread by id
  // (without turn.resumeIdPrefix every resumed CLI turn silently started a
  // new thread); headless, a folder not yet trusted exits 55 unless
  // `--skip-trust`. ACP `session/load` reopens only threads ACP started: a
  // CLI-born or written thread loads as "No previous sessions found for this
  // project" AND is reset to its first message on disk -- which is why
  // those stay on the CLI (session nativeTransport) and the thread writer pins
  // its threads there.
  { command: 'gemini', quotaProbe: { none: 'quota shows only in the interactive /stats screen; `gemini --help` has no non-interactive usage command' }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, loginAccountChoose: ['Sign in with Google', 'Yes'], provider: 'google', displayName: 'Gemini CLI', tier: 'primary', // /compress is the TUI's only: its ACP lists no such command (0.68.0 bundle). It compresses itself
    // past model.compressionThreshold (a share of the window); the system-defaults file is below the user's own settings.
    compactThreshold: { env: 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH', settingsKey: 'model.compressionThreshold', unit: 'share' }, transport: 'acp', integration: 'structured', parser: 'claude-stream-json', memoryFile: 'GEMINI.md', nativeSlashPassthrough: false, customCommandDirs: ['.gemini/commands', '~/.gemini/commands'], acp: { argv: ['--acp'], listsModels: true }, normalizedPermissionOptionIds: ['approval-mode'], localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'gemini', npmPackage: '@google/gemini-cli', authFiles: [{ path: '${GEMINI_CLI_HOME:-~}/.gemini/oauth_creds.json' }], authEnv: ['GEMINI_API_KEY'], loginArgv: ['--skip-trust'], loginSteps: [{ when: 'Type your message', send: '/quit{enter}' }], loginKeyRoutes: providerKeyRoutes([], { google: 'Use Gemini API Key' }), modelArgvPrefix: ['--model'], workspaceArgvPrefix: ['--include-directories'], permissionModes: ['ask', 'bypass', 'auto'], permissionArgv: { ask: { argv: ['--approval-mode', 'default'] }, bypass: { argv: ['--approval-mode', 'yolo'] }, auto: { argv: ['--approval-mode', 'auto_edit'] } }, profileEnv: 'GEMINI_CLI_HOME', turn: { startArgv: ['--skip-trust', '--output-format', 'stream-json'], createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'], promptArgvPrefix: ['--prompt'], output: 'json-lines', responseFields: ['response', 'result', 'text', 'content'] }, session: { idKind: 'uuid', createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'] } },
  // `model_auto_compact_token_limit` (tokens; Codex keeps the lower of it and 90% of the window) as the thread's config (app-server thread/start|resume `config`, 0.162.1).
  { command: 'codex', compactThreshold: { config: 'model_auto_compact_token_limit', promptConfig: 'compact_prompt' }, modelStrategy: 'codex-cache', quotaProbe: true, nativeStateDir: '.codex', modelCatalogFiles: ['config.toml', 'models_cache.json'], subagents: { read: 'thread', steer: 'none' }, capabilities: { childActivity: true, thinking: true, plan: true, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: true, workflows: false }, freePlan: { listed: true }, loginKeyStdinArgv: ['login', '--with-api-key'], provider: 'openai', displayName: 'Codex', tier: 'primary', transport: 'codex-app-server', integration: 'native', parser: 'codex-items', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, nativeOperations: ['compact', 'model-list'], customCommandDirs: ['~/.codex/prompts'], effortValues: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'codex', updateArgv: ['update'], authFiles: [{ path: '${CODEX_HOME:-~/.codex}/auth.json' }], authEnv: ['OPENAI_API_KEY'], npmPackage: '@openai/codex', loginRemoteArgv: ['login', '--device-auth'], loginArgv: ['login'], statusArgv: ['login', 'status'], logoutArgv: ['logout'], modelArgvPrefix: ['--model'], workspaceArgvPrefix: ['--cd'], effortArgvPrefix: ['--config'], effortConfigKey: 'model_reasoning_effort', permissionModes: ['ask', 'bypass', 'auto'], permissionArgv: { ask: { argv: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'], placement: 'root' }, bypass: { argv: ['--sandbox', 'danger-full-access', '--ask-for-approval', 'never'], placement: 'root' }, auto: { argv: ['--approve-for-me'], placement: 'root' } }, imageArgvPrefix: ['--image'], profileEnv: 'CODEX_HOME', turn: { startArgv: ['exec', '--json', '--skip-git-repo-check'], resumeArgv: ['exec', 'resume'], resumeIdSuffix: ['--json', '--skip-git-repo-check'], promptInput: 'stdin', output: 'json-lines', responseFields: ['text'], resumeSupportsWorkspaceSelector: false }, session: { resumeIdPrefix: ['resume'] } },
  { ...OPENCODE_FAMILY, command: 'opencode', authEnv: ['OPENCODE_API_KEY'], loginKeyPage: 'https://opencode.ai/auth', modelCatalogFiles: ['.config/opencode/opencode.json'], quotaProbe: { none: '`opencode stats` is local token/cost history, not an allowance; no account quota read' }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'opencode', displayName: 'OpenCode', tier: 'primary', binary: 'opencode', npmPackage: 'opencode-ai', signInOptional: true },
  // No logoutArgv: Copilot signs out only with /logout inside its own chat
  // (1.0.91: `copilot logout` exits 1, "Invalid command format"), and its
  // token is in the system credential store, so ClikCode can remove the
  // account but cannot sign it out.
  // Effort goes over ACP only (`--effort`); the levels are read from
  // `copilot --help` (effort-choices.ts), effortValues is the fallback.
  // Shared sessions (1.0.91, 2026-10-05): a `-p --session-id` thread loads
  // over ACP with its history, and `--session-id` on an ACP thread continues
  // it; each recalled a word the other was told.
  // COPILOT_BACKGROUND_COMPACTION_THRESHOLD: a share of the window (`copilot help environment`, 1.0.114).
  { command: 'copilot', defaultModel: 'auto', compactThreshold: { env: 'COPILOT_BACKGROUND_COMPACTION_THRESHOLD', unit: 'share' }, modelStrategy: 'copilot-server', quotaProbe: true, modelsDevCatalog: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: false, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { listed: true }, provider: 'github-copilot', displayName: 'GitHub Copilot', planMode: { option: 'plan', value: true }, tier: 'primary', transport: 'acp', integration: 'structured', parser: 'text', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { argv: ['--acp', '--stdio'], effortArgvPrefix: ['--effort'], sharedSessions: true, probeDisableMcpPrefix: ['--disable-mcp-server'] }, effortValues: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effortUnsupportedModels: ['^auto$'], retiredOptionIds: ['allow-all'], replyErrorPatterns: COPILOT_REPLY_ERRORS, replyNoticePatterns: ['^Info: Remote index: [^\\n]*? for indexing\\s*'], localAuth: ['oauth', 'vendor-cli'], binary: 'copilot', updateArgv: ['update'], npmPackage: '@github/copilot', loginRemoteArgv: ['login', '--device-code'], loginArgv: ['login', '--device-code'], authFiles: [{ path: '${COPILOT_HOME:-~/.copilot}/config.json', contains: '"loggedInUsers": [\n' }], keyringAuth: true, modelArgvPrefix: ['--model'], workspaceArgvPrefix: ['-C'], permissionModes: ['ask', 'bypass'], permissionArgv: { ask: { argv: [] }, bypass: { argv: ['--allow-all'] } }, imageArgvPrefix: ['--attachment'], profileEnv: 'COPILOT_HOME', turn: { startArgv: ['-s'], createIdPrefix: ['--session-id'], resumeIdPrefix: ['--session-id'], promptArgvPrefix: ['-p'], output: 'text' }, session: { idKind: 'uuid', createIdPrefix: ['--session-id'], resumeIdPrefix: ['--session-id'] } },
  { command: 'aider', modelStrategy: 'aider-providers', quotaProbe: { none: 'no account or quota concept; it only sends requests to whatever provider key is set' }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: true, toolOutput: false, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { suffix: ':free' }, loginAccountChoose: ['Yes'], provider: 'aider', displayName: 'Aider', tier: 'more', transport: 'text-cli', integration: 'compatibility', parser: 'aider', memoryFile: 'CONVENTIONS.md', nativeSlashPassthrough: false, localAuth: ['api-key', 'vendor-cli'], binary: 'aider', installer: HARNESS_INSTALLERS.aider, loginArgv: ['--no-git', '--exit'], authFiles: [{ path: '~/.aider/oauth-keys.env' }], authEnv: ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'VERTEXAI_PROJECT'], modelArgvPrefix: ['--model'], permissionModes: ['bypass'], permissionArgv: { bypass: { argv: ['--yes-always'] } }, imageArgvPrefix: ['--file'], // Aider summarises its chat history itself past this many tokens (--max-chat-history-tokens).
    compactThreshold: { env: 'AIDER_MAX_CHAT_HISTORY_TOKENS' }, turn: { startArgv: ['--no-show-model-warnings', '--no-check-update', '--no-show-release-notes', '--no-analytics', '--no-pretty', '--no-fancy-input', '--no-detect-urls'], createIdPrefix: ['--chat-history-file'], resumeIdPrefix: ['--chat-history-file'], resumeIdSuffix: ['--restore-chat-history'], promptArgvPrefix: ['--message'], output: 'text', outsideRepoArgv: ['--no-git'] }, session: { idKind: 'history-file', createIdPrefix: ['--chat-history-file'], resumeIdPrefix: ['--chat-history-file'] } },
  // Goose effort is the ACP session option `thinking_effort`; its values are
  // read from the session (effort-choices.ts). effortValues, the fallback, are
  // the levels its own `goose configure` prompt offers (off/low/medium/high/max).
  // GOOSE_AUTO_COMPACT_THRESHOLD: a share of the context limit; the variable outranks config.yaml (block/goose context_mgmt, 1.51.0).
  { command: 'goose', compactThreshold: { env: 'GOOSE_AUTO_COMPACT_THRESHOLD', unit: 'share' }, modelStrategy: 'goose-providers', quotaProbe: { none: '`goose --help` has no usage, account or quota subcommand' }, modelsDevCatalog: true, modelCatalogHomeFiles: ['.config/goose/config.yaml', '.config/goose/secrets.yaml'], subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { suffix: ':free' }, provider: 'goose', displayName: 'Goose', replyErrorPatterns: GOOSE_REPLY_ERRORS, tier: 'more', transport: 'acp', integration: 'structured', parser: 'goose', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { argv: ['acp'], inheritCliOptions: false, providerConfigId: 'provider', effortConfigId: 'thinking_effort', modelEnv: { GOOSE_PROVIDER: '{provider}', GOOSE_MODEL: '{model}' }, permissionModeIds: { ask: 'approve', auto: 'smart_approve', bypass: 'auto' }, sharedSessions: true }, effortValues: ['off', 'low', 'medium', 'high', 'max'], localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'goose', updateArgv: ['update'], installer: HARNESS_INSTALLERS.goose, loginArgv: ['configure'], loginSteps: [{ when: 'Share anonymous usage data', send: '{right}{enter}' }], authFiles: [{ path: '${XDG_CONFIG_HOME:-~/.config}/goose/config.yaml', contains: 'GOOSE_PROVIDER' }],
    loginKeyRoutes: providerKeyRoutes(['Manual Configuration'], {
      anthropic: 'Anthropic', openrouter: 'OpenRouter', openai: ['OpenAI', 'Yes'], google: 'Google Gemini (API Key)', xai: 'xAI', groq: 'Groq', cerebras: 'Cerebras', huggingface: 'Hugging Face',
      fireworks: 'Fireworks AI', mistral: 'Mistral AI', deepseek: 'DeepSeek', moonshot: 'Moonshot', zai: 'Z.AI', minimax: 'MiniMax', together: 'Together AI',
    }), providerLoginArgv: ['configure'], modelProviderSeparator: '/', modelProviderArgvPrefix: ['--provider'], modelArgvPrefix: ['--model'], permissionModes: ['ask', 'bypass', 'auto'], permissionEnv: { ask: { GOOSE_MODE: 'approve' }, bypass: { GOOSE_MODE: 'auto' }, auto: { GOOSE_MODE: 'smart_approve' } }, turn: { startArgv: ['run', '--output-format', 'stream-json'], createIdPrefix: ['--name'], resumeIdPrefix: ['--resume', '--session-id'], promptArgvPrefix: ['--text'], output: 'json-lines', responseFields: ['text', 'content', 'response'], statelessProviders: ['claude-code'] }, session: { idKind: 'uuid', idByName: true, createIdPrefix: ['--name'], resumeIdPrefix: ['session', '--resume', '--session-id'], discoverArgv: ['session', 'list', '--format', 'json'], discoverFormat: 'json', discoverAllFolders: true } },
  // Amp's native JSON stdin and safe steering passed a live turn on 2026-10-25.
  // Input closes after the main reply and background agents settle; the final
  // result follows EOF. It shares Claude-shaped output, not Claude's lifecycle.
  { command: 'amp', keyIdentityArgv: ['usage'], quotaProbe: true, subagents: { read: 'frames', steer: 'none' }, capabilities: { childActivity: true, thinking: true, plan: true, usage: true, toolOutput: true, backgroundAgents: true, backgroundTerminals: false, workflows: false }, provider: 'amp', displayName: 'Amp', tier: 'more', transport: 'structured-cli', integration: 'structured', parser: 'claude-stream-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'amp', updateArgv: ['update'], npmPackage: '@ampcode/cli', authFiles: [{ path: '${XDG_DATA_HOME:-~/.local/share}/amp/secrets.json', contains: 'apiKey@' }], authEnv: ['AMP_API_KEY'], loginArgv: ['login'], versionArgv: ['version'], turn: { startArgv: ['--execute', '--stream-json', '--stream-json-input', '--no-archive-after-execute'], resumeArgv: ['threads', 'continue'], resumeIdSuffix: ['--execute', '--stream-json', '--stream-json-input', '--no-archive-after-execute'], promptInput: 'stdin', stdinFormat: 'amp-json', stdinArgv: [], output: 'json-lines', responseFields: ['result'], mcpConfigArgv: ['--mcp-config'] }, session: { resumeIdPrefix: ['threads', 'continue'] } },
  // agy 1.4.12 exposes ACP through `agy acp`. Its subcommand accepts
  // permission flags but not the print-mode --model/--mode switches; model
  // and mode selection use the session protocol. Keep the native parser
  // for image fallback. Both directions of scripts/verify-shared-sessions.mjs
  // passed on 1.4.12: ACP resumes CLI history and CLI resumes ACP history.
  // Bare agy remains the interactive OAuth login;
  // print mode can answer signed out and cannot establish authentication.
  // Each account redirects HOME and disables keyring reuse. ACP publishes
  // its own model IDs and thought_level options; CLI IDs encode effort.
  // No independent CLI --effort flag is sent.
  { command: 'antigravity', quotaProbe: true, quotaScopes: { claude: ['claude', 'anthropic'], gemini: ['gemini', 'google'], 'gpt-oss': ['gpt-oss', 'openai'] }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { listed: true }, provider: 'antigravity', displayName: 'Antigravity CLI', tier: 'primary', transport: 'acp', acp: { argv: ['acp'], inheritCliOptions: false, listsModels: true, liveModelList: false, sharedSessions: true, pinCliFallback: true, effortConfigId: 'thought_level', permissionArgv: { bypass: ['--dangerously-skip-permissions'] } }, integration: 'structured', parser: 'antigravity', effortValues: ['low', 'medium', 'high'], memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, profileEnvPassthrough: HOME_REDIRECT_ENV_PASSTHROUGH, profileExtraEnv: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent', XDG_RUNTIME_DIR: '{profile}/runtime' }, apiKeySettings: { path: '~/.gemini/antigravity-cli/settings.json', set: { modelProvider: 'gemini' } }, localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'agy', installer: HARNESS_INSTALLERS.antigravity, loginArgv: [], loginSteps: [{ when: 'Choose your color scheme', send: '{enter}' }, { when: 'Terms of Service & Data Use', send: '{enter}{down}{right}{enter}' }, { when: 'Do you trust the contents of this project', send: '{enter}' }, { when: 'Select login method', send: '{enter}' }, { when: 'paste the authorization code below', ask: { prompt: 'Paste the code from the Google page' } }], authFiles: [{ path: '~/.gemini/antigravity-cli/antigravity-oauth-token', jsonFields: ['token.access_token', 'token.refresh_token'] }], modelDiscoveryArgv: ['models'], modelArgvPrefix: ['--model'], permissionModes: ['ask', 'bypass'], permissionArgv: { ask: { argv: [] }, bypass: { argv: ['--dangerously-skip-permissions'] } }, profileEnv: 'HOME', turn: { startArgv: ['--output-format', 'stream-json'], promptArgvPrefix: ['-p'], resumeIdPrefix: ['--conversation'], output: 'json-lines', responseFields: ['text', 'result', 'response'] }, session: { resumeIdPrefix: ['--conversation'] } },
  // Pi signs in only inside its own session (`/login`); `pi auth` just prints
  // or checks credentials. The steps type /login, its method/provider menus
  // and key field are read on ClikCode's screen, and Ctrl+D leaves once it
  // says the credentials are saved (verified 2026-10-03, pi 0.87 signed out).
  // `compact`: pi's rpc-mode `compact` command (pi-rpc.ts PI_RPC_COMPACT).
  { command: 'pi', nativeOperations: ['compact'], modelListFormat: 'pi-table', nativeStateDir: '.pi/agent', modelCatalogFiles: ['settings.json'], quotaProbe: { none: '`pi auth` only prints or checks credentials; no usage read' }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { suffix: ':free' }, provider: 'pi', displayName: 'Pi Coding Agent', tier: 'more', transport: 'structured-cli', integration: 'structured', parser: 'pi-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, effortValues: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], localAuth: ['api-key', 'oauth', 'vendor-cli'], loginArgv: [], binary: 'pi', npmPackage: '@earendil-works/pi-coding-agent', loginSteps: [{ when: '/login to log into a provider', send: '/login{enter}' }, { when: 'Credentials saved to', send: '{ctrl-d}' }], loginKeyRoutes: providerKeyRoutes(['Sign in with an API key'], { ...SHARED_PROVIDER_MENU_LABELS, google: 'Google', fireworks: 'Fireworks', 'moonshot-cn': 'Moonshot AI CN', minimax: 'MiniMax', together: 'Together' }), authFiles: [{ path: '${PI_CODING_AGENT_DIR:-~/.pi/agent}/auth.json', contains: '"type"' }], modelDiscoveryArgv: ['--list-models'], modelProviderSeparator: '/', modelArgvPrefix: ['--model'], effortArgvPrefix: ['--thinking'], imageArgvPrefix: ['@'], imageArgvStyle: 'concatenated', profileEnv: 'PI_CODING_AGENT_DIR', turn: { startArgv: ['--mode', 'rpc'], createIdPrefix: ['--session-id'], resumeIdPrefix: ['--session'], promptInput: 'stdin', stdinFormat: 'pi-rpc', stdinArgv: [], output: 'json-lines', responseFields: ['text', 'content'], extensionArgv: ['-e'] }, session: { idKind: 'uuid', createIdPrefix: ['--session-id'], resumeIdPrefix: ['--session'] } },
  // Checked against droid 0.223.0: `droid exec` takes -m/--model,
  // -r/--reasoning-effort, --cwd, -s/--session-id, --auto low|medium|high and
  // --skip-permissions-unsafe, all as declared here. Two things were missing:
  // it ships on npm as plain `droid` (so ClikCode can install it), and its
  // --output-format accepts stream-json, which `zzz` does not -- the reject
  // is how the accepted set was confirmed, since --help swallows the flag
  // before it is validated.
  // Droid 0.223.0: `droid exec --help` says "CLI flags do not configure JSON-RPC sessions: -m, --auto, -r ... are still validated, but session settings come
  // from JSON-RPC requests", so ACP is launched bare. Run signed in under vendor-sandbox 2026-10-10, session/new gave modes normal|spec|auto-low|auto-medium|
  // auto-high (= ask, plan, `--auto low|medium|high`) and config options autonomy_level and reasoning_effort ("options depend on the selected model"; this
  // model: none..max). effortValues is that union; the session's own list narrows it per model once the picker reads it (see report, effort-choices.ts).
  // compactionTokenLimit (tokens) in a runtime settings file merged for this process only (`droid exec --settings`, 0.223.0).
  { command: 'droid', compactThreshold: { env: 'FACTORY_RUNTIME_SETTINGS_PATH', settingsKey: 'compactionTokenLimit' }, quotaProbe: { none: '`droid --help` and `droid exec --help` list no usage or quota command' }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: false, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'factory', displayName: 'Factory Droid', planMode: { option: 'spec-mode', value: true }, tier: 'more', transport: 'acp', integration: 'structured', parser: 'generic-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { argv: ['exec', '--output-format', 'acp'], inheritCliOptions: false, listsModels: true, effortConfigId: 'reasoning_effort', planModeId: 'spec' }, effortValues: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'droid', updateArgv: ['update'], npmPackage: 'droid', loginArgv: [], loginSteps: [{ when: 'Please login with your Factory account', send: '{enter}' }], keyringAuth: true, authFiles: [{ path: '${FACTORY_HOME_OVERRIDE:-~/.factory}/auth.v2.file' }, { path: '${FACTORY_HOME_OVERRIDE:-~/.factory}/auth.v2.key' }, { path: '${FACTORY_HOME_OVERRIDE:-~/.factory}/auth.v2.keyring' }, { path: '${FACTORY_HOME_OVERRIDE:-~/.factory}/auth.encrypted' }], authEnv: ['FACTORY_API_KEY'], modelArgvPrefix: ['--model'], workspaceArgvPrefix: ['--cwd'], effortArgvPrefix: ['--reasoning-effort'], permissionModes: ['ask', 'bypass', 'auto'], permissions: { ask: { argv: [], acpModeId: 'normal' }, bypass: { argv: ['--skip-permissions-unsafe'], acpModeId: 'auto-high' }, auto: { argv: ['--auto', 'low'], acpModeId: 'auto-low' } }, turn: { startArgv: ['exec', '--output-format', 'stream-json'], resumeIdPrefix: ['--session-id'], output: 'json-lines', responseFields: ['result', 'response', 'text'] }, session: { resumeIdPrefix: ['--session-id'] } },
  // Checked against a real install (`curl -fsSL https://cli.kiro.dev/install`):
  // chat takes --model, --effort, -r/--resume, --resume-id, -a/--trust-all-tools
  // and --output-format stream-json ("JSON Lines on stdout", which implies
  // --no-interactive). Everything here was already right except --model,
  // which the CLI has and this entry did not.
  { command: 'kiro', quotaProbe: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { listed: true }, provider: 'kiro', displayName: 'Kiro CLI', tier: 'more', transport: 'acp', integration: 'structured', parser: 'generic-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { argv: ['acp'], optionPlacement: 'after', compactCommand: { prompt: '/compact', settledBy: '_kiro.dev/compaction/status' } }, modelWindowArgv: ['chat', '--list-models', '--format', 'json'], effortValues: ['low', 'medium', 'high', 'xhigh', 'max'], localAuth: ['oauth', 'vendor-cli'], loginRemoteArgv: ['login', '--license', 'free', '--use-device-flow'], loginArgv: ['login'], logoutArgv: ['logout'], statusArgv: ['whoami'], binary: 'kiro-cli', updateArgv: ['update'], authFiles: [{ path: '~/.local/share/kiro-cli/data.sqlite3', sqliteQuery: "select value from auth_kv where key in ('kirocli:social:token', 'kirocli:odic:token') order by key", sqliteCarry: "delete from auth_kv where key like 'kirocli:%'; insert into auth_kv select * from source.auth_kv where key like 'kirocli:%'" }], installer: HARNESS_INSTALLERS.kiro, modelArgvPrefix: ['--model'], effortArgvPrefix: ['--effort'], permissionModes: ['ask', 'bypass'], permissionArgv: { ask: { argv: [] }, bypass: { argv: ['--trust-all-tools'] } }, turn: { promptGuard: 'double-dash', startArgv: ['chat', '--no-interactive', '--agent-engine', 'v3', '--output-format', 'stream-json'], resumeIdPrefix: ['--resume-id'], output: 'json-lines', responseFields: ['text', 'content', 'result'] }, session: { resumeIdPrefix: ['chat', '--resume-id'], discoverArgv: ['chat', '--list-sessions', '--format', 'json'], discoverFormat: 'json' } },
  // Sign-in (2026-10-03, real qwen 0.24 signed out): its provider menus and
  // key/model boxes are read on ClikCode's screen; once configured it sits in
  // its chat, which the step quits.
  // Qwen signs in only through its own /auth screen (0.25: Qwen OAuth is
  // discontinued, `qwen auth` removed). /auth asks plan, region -- US
  // (Virginia) included -- key and models, and saves them in settings.json
  // with security.auth.selectedType, so that is the one sign-in file. A bare
  // DASHSCOPE_API_KEY is not a sign-in to Qwen: it needs the region and
  // method from settings too, so there is no ClikCode API-key path here.
  // Its menus are answered from the key: every endpoint /auth offers, in its
  // own words, and the first that accepts the key picks plan and region. A
  // QwenCloud key (sk-ws-, home.qwencloud.com) lands on Singapore; US
  // (Virginia) refuses it, which is how a hand-picked region failed.
  // /auth's last step, Model IDs, is answered here, never asked: Enter applies
  // the models it pre-checks -- the plan's own list, which Coding Plan and
  // Token Plan read from the endpoint -- and the session lists what it saved.
  // Qwen 0.25.0 ACP, read from chunks/acpAgent (buildModesData/buildConfigOptions) and run signed in under vendor-sandbox 2026-10-10: session/new
  // config options are mode (plan|default|auto-edit|auto|yolo = --approval-mode), model, and reasoning_effort (category thought_level; per-model: this
  // account's model offered only none/default). ClikCode's ask/auto/bypass are default/auto/yolo; plan is the session mode `plan`.
  // context.autoCompactThreshold (a share of the window, 0.24.3); the system-defaults file is below the user's own settings.
  { command: 'qwen', compactThreshold: { env: 'QWEN_CODE_SYSTEM_DEFAULTS_PATH', settingsKey: 'context.autoCompactThreshold', unit: 'share' }, quotaProbe: { none: '`qwen --help` has no usage or quota command (Qwen OAuth is discontinued)' }, subagents: { read: 'frames', steer: 'none' }, capabilities: { childActivity: true, thinking: true, plan: true, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'qwen', displayName: 'Qwen Code', tier: 'more', npmPackage: '@qwen-code/qwen-code', transport: 'acp', integration: 'structured', parser: 'claude-stream-json', memoryFile: 'QWEN.md', nativeSlashPassthrough: false, customCommandDirs: ['.qwen/commands', '~/.qwen/commands'], acp: { argv: ['--acp'], probeArgv: ['--allowed-mcp-server-names', 'clikcode-probe-none'], effortConfigId: 'reasoning_effort', planModeId: 'plan' }, effortValues: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], normalizedPermissionOptionIds: ['approval-mode'], localAuth: ['vendor-cli'], binary: 'qwen', loginArgv: [], loginKeyRoutes: [{ url: 'https://dashscope-us.aliyuncs.com/compatible-mode/v1/chat/completions', choose: ['Alibaba ModelStudio', 'Standard API Key', 'US (Virginia)'] }, { url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions', choose: ['Alibaba ModelStudio', 'Standard API Key', 'Singapore'] }, { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', choose: ['Alibaba ModelStudio', 'Standard API Key', 'China (Beijing)'] }, { url: 'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', choose: ['Alibaba ModelStudio', 'Standard API Key', 'China (Hong Kong)'] }, { url: 'https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions', choose: ['Alibaba ModelStudio', 'Coding Plan', 'Singapore'] }, { url: 'https://coding.dashscope.aliyuncs.com/v1/chat/completions', choose: ['Alibaba ModelStudio', 'Coding Plan', 'China (Beijing)'] }, { url: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions', choose: ['Alibaba ModelStudio', 'Token Plan', 'Singapore'] }, { url: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions', choose: ['Alibaba ModelStudio', 'Token Plan', 'China (Beijing)'] }], loginSteps: [{ when: 'Enter model IDs directly', send: '{enter}' }, { when: 'Type your message', send: '/quit{enter}' }], authFiles: [{ path: '${QWEN_HOME:-~/.qwen}/settings.json', contains: '"selectedType"' }], modelArgvPrefix: ['--model'], permissionModes: ['ask', 'bypass', 'auto'], permissions: { ask: { argv: ['--approval-mode', 'default'], acpModeId: 'default' }, bypass: { argv: ['--approval-mode', 'yolo'], acpModeId: 'yolo' }, auto: { argv: ['--approval-mode', 'auto'], acpModeId: 'auto' } }, profileEnv: 'QWEN_HOME', turn: { startArgv: ['-p', '--output-format', 'stream-json', '--include-partial-messages'], createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'], output: 'json-lines', responseFields: ['result', 'response', 'text'] }, session: { idKind: 'uuid', createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'], discoverArgv: ['sessions', 'list', '--json'], discoverFormat: 'json-lines' } },
  // CLINE_SESSION_BACKEND_MODE=local runs the session inside the ACP child.
  // Left on `auto`, the first prompt starts a `--cline-hub-daemon` (~200 MB,
  // its own process group) that outlives the chat, and ClikCode's sandboxed
  // runs too. Measured on 3.0.68: same session files, session/load resumes,
  // and no daemon.
  // Cline 3.0.70 ACP, run signed in under vendor-sandbox 2026-10-10: session/new `modes` are plan|act (act is the default; plan = no file changes, set
  // with session/set_mode -> {} and mirrored in config option `mode`), plus boolean config option `auto_approve`. Its modes are NOT permission levels,
  // so ask and bypass both map to `act` (which also leaves plan when Plan mode turns off); bypass is `--auto-approve true` at launch. It publishes no effort option.
  { command: 'cline', quotaProbe: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { suffix: ':free' }, provider: 'cline', displayName: 'Cline CLI', planMode: { option: 'plan', value: true }, tier: 'more', transport: 'acp', integration: 'structured', parser: 'cline-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { argv: ['--acp'], listsModels: true, planModeId: 'plan', usageFile: { path: '~/.cline/data/sessions/{id}/{id}.json', field: ['metadata', 'usage'] } }, effortValues: ['none', 'low', 'medium', 'high', 'xhigh'], normalizedPermissionOptionIds: ['auto-approve'], localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'cline', npmPackage: 'cline', authFiles: [{ path: '~/.cline/data/settings/providers.json', contains: '"auth"' }, { path: '~/.cline/data/settings/providers.json', contains: '"apiKey"' }], loginArgv: ['auth'], loginAccountChoose: ['Sign in with Cline'], loginKeyRoutes: providerKeyRoutes(['Bring your own provider'], SHARED_PROVIDER_MENU_LABELS), modelArgvPrefix: ['--model'], workspaceArgvPrefix: ['--cwd'], effortArgvPrefix: ['--thinking'], permissionModes: ['ask', 'bypass'], permissions: { ask: { argv: ['--auto-approve', 'false'], acpModeId: 'act' }, bypass: { argv: ['--auto-approve', 'true'], acpModeId: 'act' } }, turn: { startArgv: ['--json'], resumeIdPrefix: ['--id'], output: 'json-lines', responseFields: ['text', 'content', 'result'] }, turnEnv: { CLINE_SESSION_BACKEND_MODE: 'local' }, session: { resumeIdPrefix: ['--id'] } },
  // No compactThreshold: Kilo's compaction.threshold_percent is a hard limit, not a trigger -- a context its compaction
  // cannot get under it fails the turn ("Compaction exhausted: context still exceeds model limits after 3 attempts", 7.7.6
  // live 2026-11-22). It compacts after the turn with its own /compact instead.
  { ...OPENCODE_FORK_BASE, command: 'kilo', quotaProbe: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { suffix: ':free' }, loginAccountChoose: ['Kilo Gateway'], provider: 'kilo', displayName: 'Kilo Code CLI', tier: 'more', binary: 'kilo', authFiles: [{ path: '${XDG_DATA_HOME:-~/.local/share}/kilo/auth.json', contains: '"type"' }], npmPackage: '@kilocode/cli', permissionModes: ['ask', 'auto'], permissionArgv: { ask: { argv: [] }, auto: { argv: ['--auto'] } }, permissionEnv: { ask: { KILO_PERMISSION: '{"edit":"ask","bash":"ask"}' } } },
  { command: 'cursor', quotaProbe: true, subagents: { read: 'frames', steer: 'none' }, capabilities: { childActivity: true, thinking: true, plan: true, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'cursor', displayName: 'Cursor Agent', planMode: { option: 'mode', value: 'plan' }, tier: 'primary', transport: 'acp', acp: { argv: ['acp'], inheritCliOptions: false, listsModels: true, planModeId: 'plan' }, integration: 'structured', parser: 'cursor-stream-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, customCommandDirs: ['.cursor/commands', '~/.cursor/commands'], normalizedPermissionOptionIds: ['auto-review', 'force'], replyErrorPatterns: CURSOR_REPLY_ERRORS, localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'cursor-agent', updateArgv: ['update'], authKeychain: ['cursor-access-token'], authFiles: [{ path: '~/.config/cursor/auth.json', contains: '"accessToken"' }], installer: HARNESS_INSTALLERS.cursor, loginArgv: ['login'], statusArgv: ['status', '--format', 'json'], logoutArgv: ['logout'], modelArgvPrefix: ['--model'], workspaceArgvPrefix: ['--workspace'], permissionModes: ['ask', 'bypass', 'auto'], permissionArgv: { ask: { argv: [] }, bypass: { argv: ['--force'] }, auto: { argv: ['--auto-review'] } }, turn: { promptGuard: 'double-dash', startArgv: ['-p', '--output-format', 'stream-json', '--stream-partial-output'], resumeIdPrefix: ['--resume'], output: 'json-lines', responseFields: ['result', 'response', 'text'] }, session: { createSessionArgv: ['create-chat'], resumeIdPrefix: ['--resume'] } },
  // Hermes 0.20.5, read from hermes_cli/main.py (cmd_acp) and acp_adapter/{server,session}.py: `hermes acp` takes only --accept-hooks/--check/--setup,
  // and cmd_acp never reads the top-level --model/--provider/--reasoning, so they are not passed (inheritCliOptions false). The model is chosen with
  // session/set_model over the `provider:model` list session/new publishes. ACP has NO effort control: _make_agent builds AIAgent with no
  // reasoning_config and set_config_option stores any id it is given without effect, so a non-default effort fails the ACP turn
  // (acpUnsupportedEffort) and runs it over `chat --quiet --reasoning`, which does apply it. Bypass is `--yolo` (sets HERMES_YOLO_MODE), the only flag
  // honoured; its session modes (default|accept-edits|dont-ask) are edit-approval policies, not ClikCode's ask/bypass, so none is mapped.
  // Checked against the installed CLI. `hermes model` is an interactive picker
  // and there is no `models list`; the configured model is `hermes config get
  // model --json` (`default`). ACP (`hermes acp`) is the turn that streams
  // tool calls. `chat --quiet` is only the text fallback.
  // Hermes is one ClikCode account over many inference providers. A model id
  // is `provider:model`, so choosing a model chooses the provider, and the old
  // separate provider option is retired. `hermes login` was removed upstream
  // (it prints a notice and exits 0), so signing in is `hermes model`, and a
  // single provider is `hermes auth add <provider>`, which picks OAuth or an
  // API key for that provider itself.
  { command: 'hermes', modelStrategy: 'hermes-inventory', quotaProbe: true, nativeStateDir: '.hermes', effortHelpArgv: ['chat', '--help'], modelCatalogFiles: ['config.yaml', 'provider_models_cache.json', 'auth.json', '.env'], subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { suffix: ':free' }, loginAccountChoose: ['Nous Portal'], provider: 'nous', displayName: 'Hermes', tier: 'more', transport: 'acp', integration: 'structured', parser: 'text', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { argv: ['acp'], inheritCliOptions: false, permissionArgv: { bypass: ['--yolo'] }, listsModels: false, usageTotals: 'session' }, effortValues: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], normalizedPermissionOptionIds: ['yolo'], localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'hermes', updateArgv: ['update'], installer: HARNESS_INSTALLERS.hermes, loginArgv: ['model'], loginKeyRoutes: providerKeyRoutes([], {
    anthropic: ['Anthropic', 'Anthropic API key'], openrouter: 'OpenRouter', openai: ['OpenAI', 'OpenAI API'], google: 'Google AI Studio', xai: ['xAI Grok', 'xAI'],
    huggingface: 'Hugging Face Inference Providers', fireworks: 'Fireworks AI', deepseek: 'DeepSeek', moonshot: ['Kimi / Moonshot', 'Kimi / Kimi Coding Plan'],
    'moonshot-cn': ['Kimi / Moonshot', 'Kimi / Moonshot (China)'], zai: ['Z.AI / GLM', 'Global (https://api.z.ai/api/paas/v4)'], minimax: ['MiniMax', 'MiniMax'],
  }), providerLoginArgv: ['auth', 'add', '{provider}'], authFiles: HERMES_AUTH_FILES, logoutArgv: ['logout'], retiredOptionIds: ['provider'], replyErrorPatterns: HERMES_REPLY_ERRORS, modelArgvPrefix: ['--model'], modelProviderArgvPrefix: ['--provider'], workspaceArgvPrefix: ['--in'], effortArgvPrefix: ['--reasoning'], permissionModes: ['ask', 'bypass'], permissionArgv: { ask: { argv: [] }, bypass: { argv: ['--yolo'] } }, imageArgvPrefix: ['--image'], profileEnv: 'HERMES_HOME', turn: { startArgv: ['chat', '--quiet'], resumeIdPrefix: ['--resume'], promptArgvPrefix: ['--query'], output: 'text' }, session: { resumeIdPrefix: ['--resume'], discoverArgv: ['sessions', 'list', '--limit', '50'], discoverFormat: 'text', discoverAllFolders: true } },
  // Same kind of product as Hermes, not a fork; checked against a real
  // install (OpenClaw 2026.9.6). The one-shot turn is `agent --local --json`,
  // whose answer is `meta.finalAssistantVisibleText` -- the generic fields
  // also match `meta.executionTrace…result: "success"`, which used to become
  // the reply. Without --session-id every turn joins the shared
  // `agent:main:main` session, so each chat gets its own. A model is
  // `provider/model` and --model takes it whole; one provider signs in with
  // `models auth login --provider <id>`, the whole setup is `onboard`. The
  // CLI back ends (a Claude Code login) keep no history between --local
  // turns, so those turns carry ClikCode's transcript instead.
  { command: 'openclaw', modelStrategy: 'openclaw-inventory', quotaProbe: { none: '`openclaw status --usage` prints provider usage snapshots, but its JSON shape could not be observed signed out, so no parser is written against it' }, nativeStateDir: '.openclaw', modelCatalogFiles: ['openclaw.json', 'agents/main/agent/openclaw-agent.sqlite'], subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: true, toolOutput: false, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'openclaw', displayName: 'OpenClaw', tier: 'more', transport: 'structured-cli', integration: 'structured', parser: 'generic-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, npmPackage: 'openclaw', localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'openclaw', loginArgv: ['onboard'], loginSteps: [{ when: 'How would you like to start?', send: '{enter}' }, { when: 'What would you like to create?', send: '{enter}' }],
    // After the key OpenClaw saves it and comes back to its provider list
    // (its route check fails even for a key that works): Skip for now ends
    // the onboarding. A provider's plugin is installed the first time only.
    loginKeyRoutes: providerKeyRoutes([], {
      openai: ['OpenAI', 'OpenAI API Key'], openrouter: ['OpenRouter', 'OpenRouter API key'], xai: ['xAI (Grok)', 'xAI API key'], google: 'Google', anthropic: ['Anthropic', 'Anthropic API key'],
      cerebras: ['More…', 'Cerebras'], deepseek: ['More…', 'DeepSeek'], fireworks: ['More…', 'Fireworks'], groq: ['More…', 'Groq'], huggingface: ['More…', 'Hugging Face'],
      minimax: ['More…', 'MiniMax', 'MiniMax API key (Global)'], mistral: ['More…', 'Mistral AI'], moonshot: ['More…', 'Moonshot AI', 'Moonshot API key (.ai)'],
      'moonshot-cn': ['More…', 'Moonshot AI', 'Moonshot API key (.cn)'], together: ['More…', 'Together AI'], zai: ['More…', 'Z.AI', 'Global'],
    }).map((route) => ({ ...route, choose: [...route.choose, '?Download from npm', 'Skip for now'] })), providerLoginArgv: ['models', 'auth', 'login', '--provider', '{provider}'], modelProviderSeparator: '/', authFiles: [{ path: '${OPENCLAW_STATE_DIR:-~/.openclaw}/openclaw.json' }], modelArgvPrefix: ['--model'], effortArgvPrefix: ['--thinking'], effortValues: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'adaptive', 'max', 'ultra'], profileEnv: 'OPENCLAW_STATE_DIR', turn: { startArgv: ['agent', '--local', '--json', '--agent', 'main'], resumeArgv: ['agent', '--local', '--json', '--agent', 'main'], createIdPrefix: ['--session-id'], resumeIdPrefix: ['--session-id'], resumeKeyPrefix: ['--session-key'], promptArgvPrefix: ['--message'], output: 'json', responseFields: ['finalAssistantVisibleText'], statelessRoute: { path: ['meta', 'systemPromptReport', 'provider'], values: ['claude-cli', 'google-gemini-cli'] }, ownWorkspace: true }, session: { idKind: 'uuid', createIdPrefix: ['--session-id'], resumeIdPrefix: ['--session-id'], resumeKeyPrefix: ['--session-key'], discoverArgv: ['sessions', '--json', '--limit', '50'], discoverFormat: 'json', discoverAllFolders: true } },
  // Stays on its one-shot CLI, not `cmdc acp` (checked on 1.74.1, sandbox):
  // the ACP agent initializes, opens, loads (a written thread replays) and
  // shares the CLI's session files, but offers and accepts only Command
  // Code's gateway models -- a BYOK model (`mock/mock-model` from
  // providers.json) is "Unknown model" over ACP, while the CLI runs it.
  { command: 'command', eventDialect: 'command-code', quotaProbe: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: false, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'command-code', displayName: 'Command Code', planMode: { option: 'plan', value: true }, tier: 'more', transport: 'acp', integration: 'structured', parser: 'generic-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: COMMAND_CODE_ACP, effortValues: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], profileEnvPassthrough: HOME_REDIRECT_ENV_PASSTHROUGH, localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'cmdc', authFiles: [{ path: '~/.commandcode/auth.json', contains: '"apiKey"' }], npmPackage: 'command-code', loginArgv: ['login'], statusArgv: ['status'], logoutArgv: ['logout'], modelArgvPrefix: ['--model'], modelDiscoveryArgv: ['--list-models'], effortArgvPrefix: ['--effort'], permissionModes: ['ask', 'bypass', 'auto'], permissions: { ask: { argv: ['--permission-mode', 'standard'], acpModeId: 'default' }, bypass: { argv: ['--yolo'], acpModeId: 'bypass' }, auto: { argv: ['--permission-mode', 'auto-accept'], acpModeId: 'auto-accept' } }, profileEnv: 'HOME', turn: { startArgv: ['--print', '--output-format', 'json', '--skip-onboarding', '--no-auto-update'], resumeIdPrefix: ['--resume'], output: 'json-lines', responseFields: ['result', 'response', 'text'] }, session: { resumeIdPrefix: ['--resume'] } },
  // ---- Added from vendor documentation; none of these binaries was available
  // to run live, so every one-shot contract below is `experimental` and only
  // flags the vendor documents are declared. No session selectors are claimed:
  // an absent `session` means ClikCode launches but never pretends to resume.
  // Kimi CLI (MoonshotAI): `kimi --acp` is the documented ACP entry point and
  // the preferred transport. `--print` is its non-interactive mode and
  // `--command` carries the prompt; stream-json output is left undeclared.
  // Rewritten against the real CLI (Kimi Code 2.0.2, `@moonshot-ai/kimi-code`
  // on npm -- pypi's `kimi-cli` is the wound-down Python predecessor and npm's
  // bare `kimi-cli` is an unrelated front-end generator). The previous entry
  // could not have run a turn: it passed --print and --command, and this CLI
  // has neither; the flags are -p/--prompt and --output-format stream-json.
  // ACP is a subcommand here, not a --acp flag.
  //
  // The permission names invert: -y/--yolo is "Ask When Needed" (routine edits
  // run, risky ones still ask) and --auto is "Never Ask". So yolo maps to
  // ClikCode's `auto` and --auto maps to `bypass`, which is the opposite of
  // what the spellings suggest.
  //
  // Its sign-in is two files: `login` writes the provider (and where its OAuth
  // token lives) into config.toml, and the token into credentials/. Either
  // alone is not a sign-in -- "no provider configured" without the first.
  { command: 'kimi', quotaProbe: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: true, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'kimi', displayName: 'Kimi CLI', tier: 'more', transport: 'acp', integration: 'structured', parser: 'generic-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { argv: ['acp'], inheritCliOptions: false, effortConfigId: 'thinking', planModeId: 'plan' }, planMode: { option: 'plan', value: true }, effortValues: ['low', 'high', 'max'], experimental: true, localAuth: ['api-key', 'oauth', 'vendor-cli'], binary: 'kimi', npmPackage: '@moonshot-ai/kimi-code', authFiles: [{ path: '${KIMI_CODE_HOME:-~/.kimi-code}/credentials/' }, { path: '${KIMI_CODE_HOME:-~/.kimi-code}/config.toml', contains: '[providers.' }], authEnv: ['KIMI_API_KEY'], loginArgv: ['login', '--region', 'global'], modelArgvPrefix: ['--model'], permissionModes: ['ask', 'bypass', 'auto'], permissions: { ask: { argv: [], acpModeId: 'default' }, bypass: { argv: ['--auto'], acpModeId: 'auto' }, auto: { argv: ['--yolo'], acpModeId: 'yolo' } }, turn: { startArgv: ['--output-format', 'stream-json'], promptArgvPrefix: ['--prompt'], output: 'json-lines', responseFields: ['text', 'content', 'response', 'result'] }, session: { resumeIdPrefix: ['--session'] } },
  // Augment Auggie: `--print` with `--output-format json` returns one JSON
  // document; `--acp` is documented. The JSON field holding the answer is not
  // confirmed, so responseFields is the usual best-effort list.
  // Read from `auggie --help` on a real install: -w/--workspace-root,
  // -c/--continue, -r/--resume [sessionId], --reasoning-effort <effort>.
  // No effortValues: the flag is real but the levels it accepts are
  // undocumented, and a picker offering invented ones is worse than a picker
  // offering none. -a/--ask is deliberately NOT mapped to the `ask`
  // permission mode -- it means "retrieval and non-editing tools only", which
  // is read-only, not approval-prompting, so mapping it would quietly make
  // the harness unable to edit whenever someone chose Ask.
  // turn.resumeIdPrefix, live against auggie 0.36.0 (2026-10-05,
  // vendor-sandbox): `--print --output-format json --resume <id>` reported the
  // same session_id and appended its request to that `<id>.json` as the
  // second exchange (one file, chatHistory 1 -> 2) -- the file is the history
  // auggie sends. The account was out of usage, so the model's recall is unproved.
  { command: 'auggie', quotaProbe: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: true, plan: true, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'augment', displayName: 'Augment Auggie', replyErrorPatterns: AUGGIE_REPLY_ERRORS, planMode: { option: 'ask', value: true }, tier: 'more', transport: 'acp', integration: 'structured', parser: 'generic-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, customCommandDirs: ['.augment/commands', '~/.augment/commands'], acp: { argv: ['--acp'] }, experimental: true, localAuth: ['oauth', 'vendor-cli'], binary: 'auggie', npmPackage: '@augmentcode/auggie', statusArgv: ['account', 'status'], loginArgv: ['login', '--headless'], logoutArgv: ['logout'], authFiles: [{ path: '~/.augment/session.json', jsonFields: ['accessToken'] }], modelDiscoveryArgv: ['model', 'list'], modelArgvPrefix: ['--model'], workspaceArgvPrefix: ['--workspace-root'], effortValues: ['low', 'medium', 'high'], effortArgvPrefix: ['--reasoning-effort'], effortUnsupportedModels: ['^haiku4\\.5$'], imageArgvPrefix: ['--image'], turn: { startArgv: ['--print', '--output-format', 'json'], resumeIdPrefix: ['--resume'], output: 'json', responseFields: ['result', 'response', 'text'], quotaSignals: ['You have run out of usage for', 'run out of usage'] }, session: { resumeIdPrefix: ['--resume'] } },
  // Mistral Vibe ships ACP as a SEPARATE executable, `vibe-acp`, with no argv.
  // `vibe --prompt` is its documented programmatic mode (plain text).
  // Read from mistral-vibe on a real install (pip/uv, not npm, so there is no
  // npmPackage to declare). ACP stays the primary path -- `vibe-acp` is a
  // binary it really ships -- and the CLI fallback below is no longer a
  // text-only stub: --output streaming is documented as "newline-delimited
  // JSON per message", and its agents (ask / smart-approve / auto-approve)
  // map onto the three permission modes without inventing anything.
  // Sign-in (2026-10-03, real vibe signed out): the steps pass its animated
  // welcome and theme screens; its method cards, provider choice, browser link
  // and titled key field are read on ClikCode's screen.
  // No compactThreshold: VIBE_AUTO_COMPACT_THRESHOLD sets only the global auto_compact_threshold, and Vibe's built-in models
  // each set their own (200000), which wins (2.25.7: resolved config, and live over ClikCode it grew to 41k at 20k unchecked).
  { command: 'vibe', quotaProbe: true, nativeStateDir: '.vibe', modelCatalogFiles: ['config.toml'], subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, loginAccountChoose: ['Launch browser'], provider: 'mistral-vibe', displayName: 'Mistral Vibe', tier: 'more', transport: 'acp', integration: 'structured', parser: 'generic-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { binary: 'vibe-acp', argv: [], listsModels: true, usageTotals: 'session', cumulativeChunks: true }, experimental: true, localAuth: ['api-key', 'vendor-cli'], binary: 'vibe', installer: HARNESS_INSTALLERS.vibe, loginArgv: ['--setup'], loginKeyRoutes: providerKeyRoutes([], { mistral: 'Use an API key' }), loginSteps: [{ when: 'Where do you sign in?', send: '{enter}' }, { when: 'Welcome to Mistral Vibe - Let', send: '{enter}' }, { when: 'Select your preferred theme', send: '{enter}' }], authFiles: [{ path: '${VIBE_HOME:-~/.vibe}/.env', contains: 'MISTRAL_API_KEY=', removeLine: true }], authEnv: ['MISTRAL_API_KEY'], profileEnv: 'VIBE_HOME', modelArgvPrefix: [], workspaceArgvPrefix: ['--workdir'], permissionModes: ['ask', 'bypass', 'auto'], permissionArgv: { ask: { argv: ['--agent', 'ask'] }, bypass: { argv: ['--auto-approve'] }, auto: { argv: ['--smart-approve'] } }, turn: { startArgv: ['--output', 'streaming'], promptArgvPrefix: ['--prompt'], output: 'json-lines', responseFields: ['text', 'content', 'response', 'result'] }, session: { resumeIdPrefix: ['--resume'] } },
  // OpenHands CLI: `openhands acp` is documented; headless is `--headless`
  // with the task in `-t`. Its JSON event mode is left undeclared.
  // Checked against the real CLI (OpenHands SDK v1.21.0, `uv tool install
  // openhands`): --headless and the `acp` subcommand both exist, as declared.
  // Worth recording why that needed checking twice: PyPI's `openhands-ai` is
  // the OLD distribution, pinned below 1.0 on this machine's Python, and it
  // has neither -- the package moved to plain `openhands`, and reading the
  // stale one made a correct entry look broken.
  //
  // --json is documented as "Streams JSONL event outputs", so the turn reads
  // as lines rather than text. Only bypass and auto are offered: --headless
  // auto-approves by definition ("no UI output, auto-approve actions"), so an
  // `ask` mode on this path would be a promise the CLI cannot keep. The ACP
  // path above is the one that can actually prompt.
  { command: 'openhands', quotaProbe: { none: '`openhands --help` has no usage command; cloud billing is on the web only' }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: true, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'openhands', displayName: 'OpenHands CLI', tier: 'more', transport: 'acp', integration: 'structured', parser: 'generic-json', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { argv: ['acp'] }, experimental: true, localAuth: ['api-key', 'vendor-cli'], binary: 'openhands', installer: HARNESS_INSTALLERS.openhands, authFiles: [{ path: '${OPENHANDS_PERSISTENCE_DIR:-~/.openhands}/cloud/api_key.txt' }, { path: '${OPENHANDS_PERSISTENCE_DIR:-~/.openhands}/agent_settings.json', contains: 'api_key', required: true }], authEnv: ['LLM_API_KEY'], loginArgv: ['login'], logoutArgv: ['logout'], permissionModes: ['bypass', 'auto'], permissionArgv: { bypass: { argv: ['--always-approve'] }, auto: { argv: ['--llm-approve'] } }, turn: { startArgv: ['--headless', '--json'], promptArgvPrefix: ['-t'], output: 'json-lines', responseFields: ['text', 'content', 'response', 'result'] }, session: { resumeIdPrefix: ['--resume'] } },
  // Continue CLI: `cn -p` is the documented headless mode and prints the final
  // answer as text. No ACP mode is declared because none is documented.
  // Flags read from `cn --help` on a real install: -p/--print for headless,
  // --model <slug>, and a permission surface of --readonly (plan, read-only
  // tools) / --auto (all tools allowed) / --allow / --exclude. `--format json`
  // exists too but is left unwired: the flag is documented, the shape its
  // output takes is not, and a parser declared against an unverified shape
  // fails at the one moment it matters.
  // cn 1.5.47 has no model selector: `--model <slug>` ADDS a hub model (owner/package), so a
  // plain model id is not passed; the model comes from the assistant's config.yaml / --config.
  // ACP entrypoints checked against each vendor's own source. Devin CLI and
  // MiniMax Code also have session stores and native-thread writers, and
  // their failover carry was verified live on 2026-10-05: Devin with signed-in
  // ACP turns, MiniMax Code only against a local stub model (its sign-ins had
  // expired). Deep Agents Code and Junie have run no turn. All four stay in
  // the experimental picker tier until each has run signed-in turns on its
  // own models through ClikCode's normal path.
  // dcode 0.x `--help`: `-y, --auto-approve` = "classifier-backed Auto mode (TUI or ACP); ignored with a warning in headless mode", so only `auto` is
  // mapped; Ask is its unflagged default (permission requests over ACP). It has no bypass switch (`-S all` is a shell allow-list, not file edits).
  { command: 'dcode', quotaProbe: { none: '`dcode --help` / `dcode auth` list provider keys only, no quota read' }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: false, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'deepagents-code', displayName: 'Deep Agents Code', tier: 'experimental', transport: 'acp', integration: 'structured', parser: 'text', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, experimental: true, acp: { argv: ['--acp'], optionPlacement: 'after' }, permissionModes: ['ask', 'auto'], permissionArgv: { ask: { argv: [] }, auto: { argv: ['-y'] } }, localAuth: ['api-key', 'vendor-cli'], binary: 'dcode', authFiles: [{ path: '~/.deepagents/.state/auth.json', contains: '"type":' }], installer: HARNESS_INSTALLERS.dcode, loginArgv: [], loginKeyCommand: { providersArgv: ['auth', 'list'], setArgv: ['auth', 'set', '{provider}'] },
    // Its provider names (`dcode auth list`), for the key's provider.
    loginKeyRoutes: providerKeyRoutes([], { anthropic: 'anthropic', openai: 'openai', google: 'google_genai' }), authEnv: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY'], modelArgvPrefix: ['--model'] },
  // devin 3000.11.3 session/new: starts in `accept-edits` (workspace edits auto-approved) and offers
  // modes accept-edits|smart|ask|plan|bypass (configOptions id `mode`, category `mode`). `ask` is its
  // read-only Q&A mode, the strict end of ClikCode's ask.
  { command: 'devin', quotaProbe: true, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: false, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, freePlan: { listed: true }, loginAccountChoose: ['Log in with browser'], provider: 'devin', displayName: 'Devin CLI', tier: 'more', transport: 'acp', integration: 'structured', parser: 'text', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, acp: { compactCommand: { prompt: '/compact', settledBy: '_cognition.ai/compaction' }, argv: ['acp'], optionPlacement: 'after', permissionModeIds: { ask: 'ask', auto: 'smart', bypass: 'bypass' }, planModeId: 'plan' }, permissionModes: ['ask', 'auto', 'bypass'], localAuth: ['oauth', 'api-key', 'vendor-cli'], binary: 'devin', authFiles: [{ path: '${XDG_DATA_HOME:-~/.local/share}/devin/credentials.toml', contains: 'api_key' }], installer: HARNESS_INSTALLERS.devin, loginArgv: ['auth', 'login'], loginRemoteArgv: ['auth', 'login', '--force-manual-token-flow'], statusArgv: ['auth', 'status'], logoutArgv: ['auth', 'logout'], authEnv: ['WINDSURF_API_KEY'], modelArgvPrefix: ['--model'] },
  // junie 26.9.22 initialize (vendor-sandbox, 2026-10-11): `_meta.steering.supported: true`. Checked 2026-10-12: it does NOT answer `_session/steering`
  // as claude-agent-acp does (idle, with `promptRequired`, it answers `startedNewTurn`), so `acp.steering: false` keeps ClikCode from steering it. session/new (signed in): modes default|plan, config
  // options mode, model, effort (low|medium|high), brave_mode (brave-auto|on|off) -- brave_mode is a config option, not a mode id, so no permission mapping.
  { command: 'junie', quotaProbe: { none: '`junie --help` has no usage or quota command' }, profileExtraEnv: { JAVA_TOOL_OPTIONS: '-Duser.home={profile}' }, loginSteps: [{ when: 'Share anonymous statistics', send: '{down}{enter}' }, { when: 'Use custom models and endpoints', send: '{enter}' }], subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: false, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'junie', displayName: 'Junie CLI', tier: 'experimental', transport: 'acp', integration: 'structured', parser: 'text', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, experimental: true, acp: { argv: ['--acp', 'true'], effortConfigId: 'effort', planModeId: 'plan', steering: false, silentRefusalLog: { dir: '~/.junie/logs', pattern: '\\{"type":"[A-Z_]+","message":"((?:[^"\\\\]|\\\\.)*)"' } }, localAuth: ['oauth', 'api-key', 'vendor-cli'], binary: 'junie', authFiles: [{ path: '~/.junie/secure_credentials.json', contains: 'jb-account-stored' }], installer: HARNESS_INSTALLERS.junie, loginArgv: [], authEnv: ['JUNIE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'], modelArgvPrefix: ['--model'], effortArgvPrefix: ['--effort'], effortNeedsModel: true, effortValues: ['low', 'medium', 'high'] },
  // Sign-in evidence: the OAuth record `mcode login` writes under
  // ~/.minimax/auth/prod/<region>/<client>/auth.json (vendor-identity.ts
  // reads the same record for the account's email).
  { command: 'mcode', quotaProbe: { none: '`mcode --help` could not be run under the sandbox (it writes ~/.minimax-code); no usage command known' }, subagents: { read: 'none', steer: 'none' }, capabilities: { childActivity: false, thinking: false, plan: false, usage: false, toolOutput: true, backgroundAgents: false, backgroundTerminals: false, workflows: false }, provider: 'minimax-code', displayName: 'MiniMax Code', tier: 'experimental', transport: 'acp', integration: 'structured', parser: 'text', memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, experimental: true, acp: { argv: ['acp'] }, localAuth: ['oauth', 'api-key', 'vendor-cli'], binary: 'mcode', installer: HARNESS_INSTALLERS.mcode, loginArgv: ['login', '--region', 'global'], logoutArgv: ['logout'], authFiles: [{ path: '~/.minimax/auth/prod/*/*/auth.json', contains: '"accessToken"' }], authEnv: ['MCODE_PROVIDER_API_KEY'] },
];


const SANDBOX_TURN = '`clikcode send --harness <h> "Reply with the single word PONG"` under scripts/vendor-sandbox.mjs --auth <h>';
/** What running each thin entry for real showed (2026-10-12). A tier is only
 * promoted past `experimental` with `verified: true`; the rest keep theirs and
 * say what blocked the check. */
const LIVE_CHECKS: Readonly<Record<string, AiHarnessLiveCheck>> = {
  devin: { at: '2026-10-12', verified: true, method: `${SANDBOX_TURN}: model swe-1-6-slow discovered over ACP, native session id captured, reply and token usage (input, output, cache) reported` },
  junie: { at: '2026-10-12', verified: false, method: 'raw ACP session under the sandbox, and one `clikcode send` turn', note: 'the sandbox cannot read the sign-in (prompt answers "Authentication is required" or stopReason cancelled); initialize, session/new with model, effort and mode options, and `_session/steering` were read live' },
  amp: { at: '2026-10-12', verified: false, method: `${SANDBOX_TURN}, and \`amp usage\``, note: 'the account session has expired ("Session expired and could not be refreshed"); signing in again is an account change' },
  aider: { at: '2026-10-12', verified: false, method: `${SANDBOX_TURN} with a free OpenRouter model`, note: 'the turn ran and its error was reported cleanly (OpenRouter 404: the cached free model is gone); no PONG reached because a second turn was not allowed' },
  dcode: { at: '2026-10-12', verified: false, method: `${SANDBOX_TURN}`, note: 'no provider key stored (~/.deepagents/.state/auth.json absent), so ClikCode refuses the turn as not signed in' },
  openclaw: { at: '2026-10-12', verified: false, method: 'not run', note: 'declares no sign-in file to link, and its configured models route through the claude-cli runtime, i.e. another harness account' },
  mcode: { at: '2026-10-12', verified: false, method: 'not run', note: 'account is exhausted' },
  kimi: { at: '2026-10-12', verified: false, method: 'not run', note: 'account needs login' },
  openhands: { at: '2026-10-12', verified: false, method: 'not run', note: 'account needs login' },
  auggie: { at: '2026-10-12', verified: false, method: 'not run', note: 'account is out of credits' },
  vibe: { at: '2026-10-12', verified: false, method: 'not run', note: 'the plan allows no requests' },
};

/** `permissionArgv` and `acp.permissionModeIds` from the one `permissions` declaration. */
function deriveModes(entry: AiLocalHarnessDefinition): AiLocalHarnessDefinition {
  const permissions = entry.permissions;
  if (!permissions) return entry;
  const modes = Object.entries(permissions) as [AiHarnessPermissionMode, NonNullable<typeof permissions[AiHarnessPermissionMode]>][];
  const permissionArgv = Object.fromEntries(modes.map(([mode, { argv, placement }]) => [mode, { argv, ...(placement ? { placement } : {}) }]));
  const ids = Object.fromEntries(modes.filter(([, { acpModeId }]) => acpModeId).map(([mode, { acpModeId }]) => [mode, acpModeId!]));
  return {
    ...entry,
    permissionArgv,
    ...(entry.acp && Object.keys(ids).length ? { acp: { ...entry.acp, permissionModeIds: ids } } : {}),
  };
}

/** Every native-login account gets its own vendor configuration root by
 * default. Harnesses with a documented root declare it; the remaining CLIs
 * use an isolated HOME. */
export const AI_LOCAL_HARNESSES: readonly AiLocalHarnessDefinition[] = CATALOG_HARNESSES.map((entry) => {
  const liveCheck = LIVE_CHECKS[entry.command];
  const harness = deriveModes(liveCheck ? { ...entry, liveCheck } : entry);
  if (harness.profileEnv) return harness;
  return { ...harness, profileEnv: 'HOME', profileEnvPassthrough: HOME_REDIRECT_ENV_PASSTHROUGH };
});

/** Every catalog entry declares `integration`; this reads it first. The
 * remainder is a purely STRUCTURAL classification for definitions supplied
 * from outside the catalog -- it never looks at a command or provider name. */
export function harnessIntegrationLevel(harness: AiLocalHarnessDefinition): AiHarnessIntegrationLevel {
  if (harness.integration) return harness.integration;
  if (harness.transport === 'codex-app-server') return 'native';
  if (harness.transport === 'acp' && harness.acp) return 'structured';
  if (harness.transport === 'text-cli') return 'compatibility';
  return harness.turn && harness.turn.output !== 'text' ? 'structured' : 'compatibility';
}

const flag = (
  id: string, label: string, description: string, category: AiHarnessOptionCategory,
  argv: readonly string[], extra: Partial<AiHarnessOptionDefinition> = {},
): AiHarnessOptionDefinition => ({ id, label, description, category, kind: 'boolean', argv, argvStyle: 'flag', appliesTo: 'both', ...extra });
const value = (
  id: string, label: string, description: string, category: AiHarnessOptionCategory,
  argv: readonly string[], kind: AiHarnessOptionKind = 'string', extra: Partial<AiHarnessOptionDefinition> = {},
): AiHarnessOptionDefinition => ({ id, label, description, category, kind, argv, argvStyle: 'value', appliesTo: 'both', ...extra });

/**
 * Heterogeneous vendor behavior belongs here. The UI consumes this data and
 * never branches on a provider name. Entries are intentionally explicit: a
 * missing capability means "not verified", not "probably supported".
 */
export const AI_LOCAL_HARNESS_CAPABILITIES: Readonly<Record<string, AiHarnessCapabilityManifest>> = {
  claude: {
    options: [
      value('agent', 'Agent', 'Use a configured Claude agent', 'mode', ['--agent']),
      value('tools', 'Built-in tools', 'Choose the built-in tools available to the session', 'tools', ['--tools'], 'string-list', { argvStyle: 'csv' }),
      value('allowed-tools', 'Allowed tools', 'Tool patterns allowed without prompting', 'permissions', ['--allowed-tools'], 'string-list', { argvStyle: 'csv' }),
      value('disallowed-tools', 'Denied tools', 'Tool patterns that must not run', 'permissions', ['--disallowed-tools'], 'string-list', { argvStyle: 'csv' }),
      value('add-dir', 'Additional directories', 'Additional directories Claude may access', 'context', ['--add-dir'], 'path-list', { argvStyle: 'repeat' }),
      value('fallback-model', 'Fallback models', 'Ordered models used when the primary is unavailable', 'model', ['--fallback-model']),
      value('max-budget-usd', 'Maximum budget (USD)', 'Maximum API spend for a print-mode turn', 'safety', ['--max-budget-usd'], 'number'),
      value('mcp-config', 'MCP configuration', 'JSON files or inline MCP configuration', 'tools', ['--mcp-config'], 'path-list', { argvStyle: 'repeat' }),
      value('plugin-dir', 'Plugin directories', 'Plugin folders or archives loaded for this session', 'tools', ['--plugin-dir'], 'path-list', { argvStyle: 'repeat' }),
      value('autocompact', 'Auto compact', 'Automatic context compaction threshold', 'session', ['--autocompact']),
      flag('safe-mode', 'Safe mode', 'Disable customizations, plugins, skills, hooks, and MCP', 'safety', ['--safe-mode']),
      flag('restricted', 'Restricted mode', 'Remove code-running tools and constrain file access', 'safety', ['--restricted']),
      flag('bare', 'Bare mode', 'Skip hooks, plugins, memory, settings, and instruction discovery', 'safety', ['--bare']),
      flag('disable-skills', 'Disable skills', 'Disable skill slash commands', 'tools', ['--disable-slash-commands']),
      flag('chrome', 'Chrome integration', 'Enable Claude in Chrome integration', 'tools', ['--chrome']),
    ],
    managers: {
      // User scope: Claude's default is the current folder only. `--` keeps a
      // local server's own dash arguments from being read as Claude's options.
      mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.claude.json'], rootRelative: ['.claude.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] },
      plugins: { label: 'Plugins', listArgv: ['plugin', 'list'], manageArgv: ['plugin'] },
      agents: { label: 'Agents', listArgv: ['agents'], manageArgv: ['agents'] },
    },
    features: ['skills', 'hooks', 'custom commands', 'settings layers'],
  },
  codex: {
    options: [
      value('profile', 'Configuration profile', 'Layer a named Codex profile over config.toml', 'advanced', ['--profile']),
      value('add-dir', 'Additional writable directories', 'Writable roots in addition to the workspace', 'context', ['--add-dir'], 'path-list', { argvStyle: 'repeat' }),
      value('output-schema', 'Output schema', 'JSON Schema for the final response', 'output', ['--output-schema'], 'path'),
      value('local-provider', 'Local provider', 'Local OSS runtime used with OSS mode', 'model', ['--local-provider'], 'enum', { values: ['lmstudio', 'ollama'] }),
      flag('oss', 'Open-source model', 'Use a configured local open-source provider', 'model', ['--oss']),
      flag('search', 'Web search', 'Enable the native web-search tool', 'tools', ['--search'], { argvPlacement: 'root' }),
      flag('network-access', 'Network access', 'Allow outbound network from Codex workspace-write commands (required for GitHub in Ask mode)', 'safety', ['--config', 'sandbox_workspace_write.network_access=true'], { argvPlacement: 'root' }),
      flag('worktree', 'Managed worktree', 'Run in a new managed Git worktree', 'session', ['--worktree'], { requiresNewSession: true }),
      flag('ephemeral', 'Ephemeral session', 'Do not persist native session files', 'session', ['--ephemeral'], { requiresNewSession: true }),
      flag('ignore-user-config', 'Ignore user config', 'Do not load CODEX_HOME/config.toml', 'safety', ['--ignore-user-config']),
      flag('ignore-rules', 'Ignore execution rules', 'Do not load user or project execpolicy rules', 'safety', ['--ignore-rules']),
      flag('strict-config', 'Strict configuration', 'Fail on unrecognized configuration keys', 'safety', ['--strict-config']),
    ],
    managers: {
      mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.codex', 'config.toml'], rootRelative: ['config.toml'], format: 'toml', key: ['mcp_servers'], dialect: 'codex' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] },
      plugins: { label: 'Plugins', listArgv: ['plugin', 'list'], manageArgv: ['plugin'] },
      agents: { label: 'Agents', listArgv: ['agents'], manageArgv: ['agents'] },
    },
    features: ['skills', 'plugins', 'approval policies', 'feature flags', 'configuration profiles'],
  },
  opencode: {
    options: [
      value('agent', 'Agent', 'Agent configuration used for the turn', 'mode', ['--agent']),
      value('title', 'Session title', 'Title assigned to a new native session', 'session', ['--title'], 'string', { appliesTo: 'start' }),
      flag('pure', 'Pure mode', 'Run without external plugins', 'safety', ['--pure']),
      flag('auto-approve', 'Auto approve', 'Auto-approve permissions not explicitly denied', 'permissions', ['--auto'], { dangerous: true }),
      flag('thinking-output', 'Show thinking events', 'Include provider thinking blocks in event output', 'output', ['--thinking']),
      flag('fork-native-session', 'Fork native session', 'Fork before continuing the selected session', 'session', ['--fork'], { appliesTo: 'resume', requiresNewSession: true }),
      flag('share', 'Share session', 'Publish the native session through OpenCode', 'session', ['--share']),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.config', 'opencode', 'opencode.json'], format: 'jsonc', key: ['mcp'], dialect: 'opencode' }, { homeRelative: ['.config', 'opencode', 'opencode.jsonc'], format: 'jsonc', key: ['mcp'], dialect: 'opencode' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] }, agents: { label: 'Agents', manageArgv: ['agent'] } },
    features: ['plugins', 'commands', 'remote server attachment'],
  },
  copilot: {
    options: [
      value('agent', 'Agent', 'Custom Copilot agent', 'mode', ['--agent']),
      value('additional-mcp-config', 'Additional MCP config', 'Per-session MCP JSON or @file', 'tools', ['--additional-mcp-config']),
      value('allow-tool', 'Allowed tools', 'Tool or MCP permission patterns', 'permissions', ['--allow-tool'], 'string-list', { argvStyle: 'repeat' }),
      value('deny-tool', 'Denied tools', 'Tool or MCP denial patterns', 'permissions', ['--deny-tool'], 'string-list', { argvStyle: 'repeat' }),
      value('context-tier', 'Context tier', 'Context-window tier for supported models', 'model', ['--context'], 'enum', { values: ['default', 'long_context'] }),
      value('max-autopilot-continues', 'Autopilot continuation limit', 'Maximum automatic continuation messages', 'safety', ['--max-autopilot-continues'], 'number'),
      flag('plan', 'Plan mode', 'Start in read-only planning mode', 'mode', ['--plan']),
      flag('no-ask-user', 'Disable questions', 'Prevent the agent from asking clarifying questions', 'mode', ['--no-ask-user']),
      flag('sandbox', 'Shell sandbox', 'Enable Copilot’s OS-level shell sandbox', 'safety', ['--sandbox']),
      flag('no-custom-instructions', 'Ignore custom instructions', 'Do not load repository instruction files', 'context', ['--no-custom-instructions']),
      flag('no-remote', 'Disable remote access', 'Disable remote control for this session', 'safety', ['--no-remote']),
      flag('no-remote-export', 'Disable remote export', 'Do not export this session to GitHub remote clients', 'safety', ['--no-remote-export']),
      flag('worktree', 'Managed worktree', 'Run in a separate managed Git worktree', 'session', ['--worktree'], { requiresNewSession: true }),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.copilot', 'mcp-config.json'], rootRelative: ['mcp-config.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], listArgv: ['mcp', 'list', '--json'], manageArgv: ['mcp'] }, plugins: { label: 'Plugins', manageArgv: ['plugin'] }, skills: { label: 'Skills', manageArgv: ['skill'] }, agents: { label: 'Instructions and agents', manageArgv: ['instruction'] } },
    features: ['skills', 'custom agents', 'hooks', 'plugins', 'built-in GitHub MCP'],
  },
  aider: {
    options: [
      value('edit-format', 'Edit format', 'Editing protocol used by the primary model', 'mode', ['--edit-format']),
      value('weak-model', 'Weak model', 'Model used for commits and history summarization', 'model', ['--weak-model']),
      value('editor-model', 'Editor model', 'Model used for editor tasks', 'model', ['--editor-model']),
      value('file', 'Editable files', 'Files added to the editable chat context', 'context', ['--file'], 'path-list', { argvStyle: 'repeat' }),
      value('read', 'Read-only files', 'Files added as read-only context', 'context', ['--read'], 'path-list', { argvStyle: 'repeat' }),
      value('lint-command', 'Lint command', 'Command Aider runs to lint changes', 'tools', ['--lint-cmd']),
      value('test-command', 'Test command', 'Command Aider runs for tests', 'tools', ['--test-cmd']),
      value('map-tokens', 'Repository map tokens', 'Token budget for the repository map', 'context', ['--map-tokens'], 'number'),
      value('map-refresh', 'Repository map refresh', 'When Aider refreshes its repository map', 'context', ['--map-refresh'], 'enum', { values: ['auto', 'always', 'files', 'manual'] }),
      value('max-history-tokens', 'History token limit', 'Soft limit before chat-history summarization', 'session', ['--max-chat-history-tokens'], 'number'),
      flag('architect', 'Architect mode', 'Use architect/editor two-stage changes', 'mode', ['--architect']),
      flag('dry-run', 'Dry run', 'Analyze without modifying files', 'safety', ['--dry-run']),
      flag('no-git', 'Disable Git integration', 'Do not inspect or modify Git state', 'safety', ['--no-git']),
      flag('no-auto-commits', 'Disable auto commits', 'Do not automatically commit agent changes', 'safety', ['--no-auto-commits']),
      flag('cache-prompts', 'Prompt caching', 'Enable provider prompt caching', 'advanced', ['--cache-prompts']),
    ],
    features: ['architect/ask/code modes', 'lint and test commands', 'repository map', 'voice'],
  },
  goose: {
    options: [
      value('provider', 'Inference provider', 'Provider used for this run', 'model', ['--provider']),
      value('system', 'Additional instructions', 'Additional system instructions for the agent', 'context', ['--system']),
      value('max-tool-repetitions', 'Tool repetition limit', 'Maximum identical consecutive tool calls', 'safety', ['--max-tool-repetitions'], 'number'),
      value('max-turns', 'Maximum turns', 'Maximum autonomous turns without user input', 'safety', ['--max-turns'], 'number'),
      value('container', 'Extension container', 'Run extensions in the selected Docker container', 'safety', ['--container']),
      value('with-extension', 'Stdio extensions', 'Additional stdio extension commands', 'tools', ['--with-extension'], 'string-list', { argvStyle: 'repeat' }),
      value('with-http-extension', 'HTTP extensions', 'Additional Streamable HTTP extension URLs', 'tools', ['--with-streamable-http-extension'], 'string-list', { argvStyle: 'repeat' }),
      value('with-builtin', 'Built-in extensions', 'Built-in extensions enabled for the run', 'tools', ['--with-builtin'], 'string-list'),
      flag('ephemeral', 'Ephemeral session', 'Do not store the Goose session', 'session', ['--no-session'], { requiresNewSession: true }),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.config', 'goose', 'config.yaml'], format: 'yaml', key: ['extensions'], dialect: 'goose' }], manageArgv: ['configure'] }, skills: { label: 'Skills', listArgv: ['skills', 'list'] }, plugins: { label: 'Plugins', manageArgv: ['plugin'] } },
    features: ['extensions', 'recipes', 'ACP', 'scheduled recipes', 'session export'],
  },
  // MCP surfaces read from each CLI's own --help on a real install. These
  // three support MCP and had no capability entry at all, so ClikCode offered
  // them no /mcp even though the harness has one.
  //
  // Options read from `grok --help`: --allow/--deny are permission RULES (the
  // --allowedTools/--disallowedTools aliases sit beside them), while
  // --disallowed-tools removes built-in tools outright. --always-approve is
  // deliberately absent: it is a bypass-permission spelling the permission
  // selector already owns, and a raw row beside it would disagree with Ask.
  grok: {
    options: [
      value('agent', 'Agent', 'Agent name or definition file used for the session', 'mode', ['--agent']),
      value('allow', 'Allowed tools', 'Permission allow rules for tools', 'permissions', ['--allow'], 'string-list', { argvStyle: 'repeat' }),
      value('deny', 'Denied tools', 'Permission deny rules for tools', 'permissions', ['--deny'], 'string-list', { argvStyle: 'repeat' }),
      value('disallowed-tools', 'Removed built-in tools', 'Built-in tools to remove, comma-separated', 'tools', ['--disallowed-tools'], 'string-list', { argvStyle: 'csv' }),
      flag('disable-web-search', 'Disable web search', 'Disable web search and web fetch tools', 'tools', ['--disable-web-search']),
      flag('no-subagents', 'Disable subagents', 'Disable subagent spawning', 'mode', ['--no-subagents']),
      flag('no-plan', 'Disable plan mode', 'Skip the plan phase before execution', 'mode', ['--no-plan']),
      value('rules', 'Rules', 'Extra rules appended to the system prompt', 'context', ['--rules'], 'path'),
      value('sandbox', 'Sandbox', 'Sandbox profile for filesystem and network access', 'safety', ['--sandbox']),
      value('system-prompt', 'System prompt', 'Override the agent system prompt', 'context', ['--system-prompt-override']),
      value('tools', 'Built-in tools', 'Built-in tools to allow, comma-separated', 'tools', ['--tools'], 'string-list', { argvStyle: 'csv' }),
      flag('verbatim', 'Verbatim prompt', 'Send the prompt exactly as given', 'output', ['--verbatim']),
      value('json-schema', 'Output schema', 'JSON schema constraining the final response', 'output', ['--json-schema']),
      value('max-turns', 'Maximum turns', 'Maximum number of agent turns', 'safety', ['--max-turns'], 'number'),
      flag('worktree', 'Managed worktree', 'Start the session in a new Git worktree', 'session', ['--worktree'], { requiresNewSession: true }),
      flag('fork-session', 'Fork on resume', 'Create a new session id when resuming', 'session', ['--fork-session'], { appliesTo: 'resume', requiresNewSession: true }),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.grok', 'config.toml'], format: 'toml', key: ['mcp_servers'], dialect: 'codex' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] }, plugins: { label: 'Plugins', manageArgv: ['plugin'] } },
    features: ['skills', 'plugins', 'subagents', 'plan mode', 'memory'],
  },
  kimi: {
    options: [
      value('agent', 'Agent', 'Agent profile starting the new session', 'mode', ['--agent'], 'string', { appliesTo: 'start', requiresNewSession: true }),
      value('agent-file', 'Agent definition file', 'Markdown agent definition loaded for the session', 'mode', ['--agent-file'], 'path', { appliesTo: 'start', requiresNewSession: true }),
      value('skills-dir', 'Skills directory', 'Load skills from this directory instead of auto-discovery', 'tools', ['--skills-dir'], 'path-list', { argvStyle: 'repeat' }),
      value('add-dir', 'Additional directories', 'Additional workspace directories for the session', 'context', ['--add-dir'], 'path-list', { argvStyle: 'repeat' }),
      // `--plan` ("Start in plan mode", kimi 2.0.2 --help) is the Plan mode switch (`planMode`),
      // no longer the argv sent for Ask: Ask is Kimi's unflagged default (ACP mode `default`).
      flag('plan', 'Plan mode', 'Start in read-only plan mode', 'mode', ['--plan'], { appliesTo: 'start', requiresNewSession: true }),
    ],
    // No MCP here: `kimi --help` lists export/fork/provider/session/acp/web/
    // server/rc/login/doctor/vis/install-desktop and mentions mcp nowhere.
    // An earlier entry claimed one on a misreading of that list.
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.kimi-code', 'mcp.json'], rootRelative: ['mcp.json'], rootEnv: 'KIMI_CODE_HOME', format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], manageArgv: ['mcp'] },},
    features: ['skills', 'agents', 'ACP'],
  },
  openhands: {
    options: [
      value('file', 'Seed file', 'File whose contents seed the initial conversation', 'context', ['--file'], 'path'),
      flag('exit-without-confirmation', 'Exit without confirmation', 'Exit even when an action would require confirmation', 'safety', ['--exit-without-confirmation']),
      flag('override-with-envs', 'Override env vars', 'Read LLM_API_KEY, LLM_BASE_URL and LLM_MODEL from the environment', 'advanced', ['--override-with-envs']),
    ],
    managers: { mcp: { label: 'MCP servers', listArgv: ['mcp', 'list'], manageArgv: ['mcp'] } },
    features: ['ACP', 'web UI'],
  },
  // Amp is the only harness of the 25 that reports a CREDIT BALANCE rather
  // than spend: `amp usage` is documented as "Show your current Amp usage and
  // credit balance", with --details for a credit/token/thread breakdown.
  //
  // Not wired, and deliberately so: it needs an Amp login to return anything
  // ("Invalid or missing API key"), so its output shape is unverified here. A
  // parser written against a guessed shape would put an invented money figure
  // on screen, which is worse than showing nothing. Wire it from a real
  // response, not from this comment.
  amp: {
    options: [
      value('mcp-config', 'MCP configuration', 'Per-turn MCP server configuration', 'tools', ['--mcp-config']),
      value('mode', 'Agent mode', 'Amp agent mode: low, medium, high or ultra. Picks the model, system prompt and tools -- a model tier, not a permission level', 'model', ['--mode'], 'enum', { values: ['low', 'medium', 'high', 'ultra'] }),
      flag('fast', 'Fast mode', 'Use Amp Fast mode for this invocation', 'mode', ['--fast']),
      value('plugin-ready-timeout', 'Plugin startup timeout', 'Wait this many seconds for plugins before starting', 'tools', ['--plugin-ready-timeout'], 'number'),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.config', 'amp', 'settings.json'], format: 'json', key: ['amp.mcpServers'], dialect: 'mcp-servers' }], manageArgv: ['mcp'] } },
    features: ['skills', 'plugins', 'orbs', 'settings layers'],
  },
  antigravity: {
    options: [
      value('agent', 'Agent', 'Agent used for the current session', 'mode', ['--agent']),
      value('add-dir', 'Additional directories', 'Additional directories included in the workspace', 'context', ['--add-dir'], 'path-list', { argvStyle: 'repeat' }),
      value('json-schema', 'Output schema', 'JSON schema string or file for the final result', 'output', ['--json-schema']),
      value('print-timeout', 'Turn timeout', 'Maximum print-mode duration, such as 15m', 'safety', ['--print-timeout']),
      value('project', 'Project', 'Project id or name for this session', 'context', ['--project'], 'string', { requiresNewSession: true }),
      value('mode', 'Execution mode', 'Use edit-accepting or read-only planning behavior', 'mode', ['--mode'], 'enum', { values: ['accept-edits', 'plan'] }),
      flag('sandbox', 'Terminal sandbox', 'Run terminal commands with sandbox restrictions', 'safety', ['--sandbox']),
      flag('disable-skills', 'Disable skills', 'Disable slash-command and skill expansion', 'tools', ['--disable-slash-commands']),
    ],
    managers: {
      mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.gemini', 'config', 'mcp_config.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] },
      plugins: { label: 'Plugins', listArgv: ['plugin', 'list'], manageArgv: ['plugin'] },
      agents: { label: 'Agents', listArgv: ['agents'], manageArgv: ['agents'] },
    },
    features: ['skills', 'plugins', 'custom agents', 'remote control', 'sandbox'],
  },
  pi: {
    options: [
      value('provider', 'Inference provider', 'Provider used for this turn', 'model', ['--provider']),
      value('tools', 'Allowed tools', 'Allowlist built-in, extension, and custom tools', 'tools', ['--tools'], 'string-list', { argvStyle: 'csv' }),
      value('exclude-tools', 'Excluded tools', 'Disable matching tool names', 'tools', ['--exclude-tools'], 'string-list', { argvStyle: 'csv' }),
      value('models', 'Model cycle', 'Models available for in-session cycling', 'model', ['--models'], 'string-list', { argvStyle: 'csv' }),
      value('session-dir', 'Session directory', 'Custom directory for native session storage', 'session', ['--session-dir'], 'path', { requiresNewSession: true }),
      value('session-name', 'Session name', 'Name assigned to a new native session', 'session', ['--name'], 'string', { appliesTo: 'start' }),
      flag('no-builtin-tools', 'Disable built-in tools', 'Keep extension tools but disable built-in tools', 'tools', ['--no-builtin-tools']),
      flag('no-tools', 'Disable all tools', 'Start without any tools enabled', 'tools', ['--no-tools']),
      flag('ephemeral', 'Ephemeral session', 'Do not save a native session', 'session', ['--no-session'], { requiresNewSession: true }),
    ],
    managers: { plugins: { label: 'Packages and extensions', listArgv: ['list'], manageArgv: ['config'] } },
    features: ['extensions', 'skills', 'prompt templates', 'provider/model registry'],
  },
  droid: {
    options: [
      value('restrict-tools', 'Restricted tools', 'Allow only the selected tool ids', 'tools', ['--restrict-tools'], 'string-list'),
      value('additional-tools', 'Additional tools', 'Enable tools beyond the defaults', 'tools', ['--additional-tools'], 'string-list'),
      value('disabled-tools', 'Disabled tools', 'Disable selected tool ids', 'tools', ['--disabled-tools'], 'string-list'),
      value('spec-model', 'Specification model', 'Model used during specification planning', 'model', ['--spec-model']),
      value('spec-effort', 'Specification effort', 'Reasoning effort used during specification planning', 'reasoning', ['--spec-reasoning-effort']),
      value('append-system-prompt', 'Additional instructions', 'Append text to Droid’s system prompt', 'context', ['--append-system-prompt']),
      value('append-system-prompt-file', 'Instruction file', 'Append a file to Droid’s system prompt', 'context', ['--append-system-prompt-file'], 'path'),
      flag('spec-mode', 'Specification mode', 'Plan in read-only specification mode before execution', 'mode', ['--use-spec']),
      // `--disable-builtin-skills` is deliberately absent: droid 0.223.0 refuses it in ACP
      // modes ("Invalid flags: --disable-builtin-skills is not supported in ACP modes"),
      // which is how every droid turn runs, so the child died at launch.
      flag('worktree', 'Managed worktree', 'Run in an isolated Droid worktree', 'session', ['--worktree'], { requiresNewSession: true }),
      flag('mission', 'Mission mode', 'Run multi-agent mission orchestration', 'mode', ['--mission']),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.factory', 'mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], manageArgv: ['mcp'] }, plugins: { label: 'Plugins', manageArgv: ['plugin'] } },
    features: ['skills', 'custom droids', 'hooks', 'missions', 'auto/spec modes', 'JSON-RPC permission transport'],
  },
  kiro: {
    options: [
      value('agent-engine', 'Agent engine', 'Headless engine version', 'advanced', ['--agent-engine'], 'enum', { values: ['v1', 'v2', 'v3'], requiresNewSession: true }),
      value('trusted-tools', 'Trusted tools', 'Tool categories approved in advance', 'permissions', ['--trust-tools'], 'string-list', { argvStyle: 'csv' }),
      flag('require-mcp-startup', 'Require MCP startup', 'Fail the run if any MCP server cannot start', 'tools', ['--require-mcp-startup']),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.kiro', 'settings', 'mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] } },
    features: ['skills', 'custom agents', 'hooks', 'steering', 'powers', 'plan mode'],
  },
  // Every flag here read from `gemini --help` on a real install. --safe-mode
  // was in the entry this replaces and no longer exists in 0.60.0; --policy
  // and --extensions are new and did not. --allowed-tools is documented as
  // deprecated in favour of the policy engine but still accepted, so it stays
  // until it actually stops working.
  gemini: {
    options: [
      value('approval-mode', 'Approval mode', 'Tool-call approval policy', 'permissions', ['--approval-mode'], 'enum', { values: ['default', 'auto_edit', 'yolo', 'plan'] }),
      value('allowed-tools', 'Allowed tools', 'Tools that bypass confirmation', 'permissions', ['--allowed-tools'], 'string-list'),
      value('policy', 'Policy files', 'Additional policy files or directories to load', 'permissions', ['--policy'], 'path-list'),
      value('allowed-mcp-servers', 'Allowed MCP servers', 'MCP servers enabled for this session', 'tools', ['--allowed-mcp-server-names'], 'string-list'),
      value('include-directories', 'Additional directories', 'Additional directories included in context', 'context', ['--include-directories'], 'path-list'),
      value('extensions', 'Extensions', 'Extensions to load; all are used when unset', 'tools', ['--extensions'], 'string-list'),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.gemini', 'settings.json'], format: 'json', key: ['mcpServers'], dialect: 'gemini' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] }, plugins: { label: 'Extensions', listArgv: ['extensions', 'list'], manageArgv: ['extensions'] } },
    features: ['skills', 'agents', 'extensions', 'custom commands', 'memory'],
  },
  qwen: {
    options: [
      value('approval-mode', 'Approval mode', 'Tool-call approval policy', 'permissions', ['--approval-mode'], 'enum', { values: ['plan', 'default', 'auto-edit', 'auto', 'yolo'] }),
      value('include-directories', 'Additional directories', 'Additional roots included in context', 'context', ['--include-directories'], 'path-list'),
      value('max-session-turns', 'Maximum turns', 'Limit model/tool turns in this run', 'safety', ['--max-session-turns'], 'number'),
      value('max-wall-time', 'Maximum wall time', 'Wall-clock limit such as 10m', 'safety', ['--max-wall-time']),
      value('max-tool-calls', 'Maximum tool calls', 'Cumulative tool-call limit', 'safety', ['--max-tool-calls'], 'number'),
      flag('safe-mode', 'Safe mode', 'Disable context, hooks, extensions, skills, MCP, subagents, and memory', 'safety', ['--safe-mode']),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.qwen', 'settings.json'], format: 'json', key: ['mcpServers'], dialect: 'gemini' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] }, skills: { label: 'Skills', manageArgv: ['skills'] } },
    features: ['skills', 'extensions', 'subagents', 'workflows', 'memory', 'plan mode'],
  },
  cline: {
    options: [
      value('provider', 'Inference provider', 'Cline inference provider id', 'model', ['--provider']),
      value('system-prompt', 'System prompt', 'Override the default system prompt', 'context', ['--system']),
      value('auto-approve', 'Auto approve', 'Whether Cline auto-approves tool use', 'permissions', ['--auto-approve'], 'enum', { values: ['true', 'false'], dangerous: true }),
      value('compaction', 'Context compaction', 'Context compaction strategy', 'session', ['--compaction'], 'enum', { values: ['agentic', 'basic', 'off'] }),
      value('retries', 'Retry limit', 'Maximum consecutive mistakes before stopping', 'safety', ['--retries'], 'number'),
      value('timeout', 'Turn timeout', 'Maximum run time in seconds; zero disables the limit', 'safety', ['--timeout'], 'number'),
      value('data-dir', 'Data directory', 'Isolated Cline state directory', 'session', ['--data-dir'], 'path', { requiresNewSession: true }),
      value('hooks-dir', 'Hooks directory', 'Additional runtime hooks directory', 'tools', ['--hooks-dir'], 'path'),
      flag('plan', 'Plan mode', 'Run read-only planning behavior', 'mode', ['--plan']),
      flag('worktree', 'Managed worktree', 'Run in a detached managed worktree', 'session', ['--worktree'], { requiresNewSession: true }),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.cline', 'data', 'settings', 'cline_mcp_settings.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], manageArgv: ['mcp'] }, plugins: { label: 'Plugins', manageArgv: ['plugin'] }, skills: { label: 'Skills', manageArgv: ['skill'] }, hooks: { label: 'Hooks', manageArgv: ['hook'] } },
    features: ['skills', 'rules', 'checkpoints', 'plan/act modes', 'schedules'],
  },
  kilo: {
    options: [
      value('agent', 'Agent', 'Agent configuration used for the turn', 'mode', ['--agent']),
      value('title', 'Session title', 'Title assigned to a new native session', 'session', ['--title'], 'string', { appliesTo: 'start' }),
      flag('pure', 'Pure mode', 'Run without external plugins', 'safety', ['--pure']),
      flag('thinking-output', 'Show thinking events', 'Include provider thinking blocks in event output', 'output', ['--thinking']),
      flag('fork-native-session', 'Fork native session', 'Fork before continuing the selected session', 'session', ['--fork'], { appliesTo: 'resume', requiresNewSession: true }),
      flag('cloud-fork', 'Fork cloud session', 'Fetch and fork the selected cloud session locally', 'session', ['--cloud-fork'], { appliesTo: 'resume', requiresNewSession: true }),
      flag('share', 'Share session', 'Publish the native session through Kilo', 'session', ['--share']),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.config', 'kilo', 'kilo.json'], format: 'jsonc', key: ['mcp'], dialect: 'opencode' }, { homeRelative: ['.config', 'kilo', 'kilo.jsonc'], format: 'jsonc', key: ['mcp'], dialect: 'opencode' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] }, plugins: { label: 'Plugins', manageArgv: ['plugin'] } },
    features: ['skills', 'architect/ask/debug/orchestrator modes', 'custom agents'],
  },
  cursor: {
    options: [
      value('mode', 'Execution mode', 'Read-only plan or question mode', 'mode', ['--mode'], 'enum', { values: ['plan', 'ask'] }),
      value('sandbox', 'Sandbox', 'Explicitly enable or disable the Cursor sandbox', 'safety', ['--sandbox'], 'enum', { values: ['enabled', 'disabled'] }),
      value('add-dir', 'Additional directories', 'Additional workspace roots', 'context', ['--add-dir'], 'path-list', { argvStyle: 'repeat' }),
      value('plugin-dir', 'Plugin directories', 'Local plugins loaded for the session', 'tools', ['--plugin-dir'], 'path-list', { argvStyle: 'repeat' }),
      flag('auto-review', 'Auto review', 'Automatically run safe tools and review the rest', 'permissions', ['--auto-review']),
      flag('approve-mcps', 'Approve MCP servers', 'Automatically approve configured MCP servers', 'permissions', ['--approve-mcps'], { dangerous: true }),
      flag('trust', 'Trust workspace', 'Trust the current workspace without prompting', 'permissions', ['--trust'], { dangerous: true }),
      flag('force', 'Force commands', 'Allow commands unless explicitly denied', 'permissions', ['--force'], { dangerous: true }),
      flag('worktree', 'Managed worktree', 'Start in an isolated Cursor worktree', 'session', ['--worktree'], { requiresNewSession: true }),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.cursor', 'mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] }, plugins: { label: 'Plugins', manageArgv: ['plugin'] } },
    features: ['plugins', 'rules', 'worktrees', 'plan/ask modes'],
  },
  // Hermes is deliberately absent from the `mcp add` grammars even though it
  // has one: `hermes mcp add --url ...` opens an interactive prompt ("Does
  // this server require authentication?") and waits on stdin, so driving it
  // headlessly hangs the fan-out rather than failing it. Checked live.
  auggie: {
    // Options read from `auggie --help`. `-a/--ask` stays a raw row, not a
    // permission mode: it means "retrieval and non-editing tools only" (the
    // read-only mode), which is orthogonal to ClikCode's ask/bypass/auto
    // approval modes. --add-workspace folds into the /add-dir control.
    options: [
      value('persona', 'Persona', 'Agent persona used for the session', 'mode', ['--persona']),
      value('add-dir', 'Additional workspaces', 'Additional workspace directories to index', 'context', ['--add-workspace'], 'path-list', { argvStyle: 'repeat' }),
      value('rules', 'Additional rules', 'Additional rules file loaded for the session', 'context', ['--rules'], 'path-list', { argvStyle: 'repeat' }),
      flag('ask', 'Read-only ask mode', 'Retrieval and non-editing tools only', 'mode', ['--ask']),
      value('max-turns', 'Maximum turns', 'Limit the number of agentic turns', 'safety', ['--max-turns'], 'number'),
      value('mcp-config', 'MCP configuration', 'MCP server configuration', 'tools', ['--mcp-config'], 'string-list', { argvStyle: 'repeat' }),
      value('plugin-dir', 'Plugin directories', 'Local plugin marketplace directories', 'tools', ['--plugin-dir'], 'path-list', { argvStyle: 'repeat' }),
      value('permission', 'Tool permissions', 'Tool permission rules in tool-name:policy form', 'permissions', ['--permission'], 'string-list', { argvStyle: 'repeat' }),
      value('remove-tool', 'Removed tools', 'Remove a tool by name', 'tools', ['--remove-tool'], 'string-list', { argvStyle: 'repeat' }),
      value('shell', 'Shell', 'Shell used for commands', 'advanced', ['--shell'], 'enum', { values: ['bash', 'zsh', 'fish', 'sh', 'powershell'] }),
      value('retry-timeout', 'Retry timeout', 'Timeout for rate-limit retries, in seconds', 'safety', ['--retry-timeout'], 'number'),
      value('startup-script', 'Startup script', 'Inline startup script run before each command', 'session', ['--startup-script']),
      value('startup-script-file', 'Startup script file', 'Load the startup script from a file', 'session', ['--startup-script-file'], 'path'),
      flag('enhance-prompt', 'Enhance prompt', 'Enhance the prompt before sending', 'advanced', ['--enhance-prompt']),
      flag('show-cost', 'Show cost', 'Show the billing cost summary at the end of the run', 'output', ['--show-cost']),
      flag('allow-indexing', 'Allow indexing', 'Skip the indexing confirmation screen', 'context', ['--allow-indexing']),
      flag('wait-for-indexing', 'Wait for indexing', 'Wait for workspace indexing before inference', 'context', ['--wait-for-indexing']),
      flag('ephemeral', 'Do not save session', 'Do not save conversation history', 'session', ['--dont-save-session'], { requiresNewSession: true }),
      value('augment-cache-dir', 'Cache directory', 'Cache directory, defaults to ~/.augment', 'advanced', ['--augment-cache-dir'], 'path'),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.augment', 'settings.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] } },
  },
  vibe: {
    // Options read from `vibe --help`. --smart-approve and --auto-approve are
    // deliberately absent: they are the permission selector's own spellings,
    // and a raw row beside Ask/Bypass/Auto would disagree with the selector.
    options: [
      value('max-turns', 'Maximum turns', 'Maximum number of assistant turns', 'safety', ['--max-turns'], 'number'),
      value('max-price', 'Maximum price', 'Maximum cost in dollars for the session', 'safety', ['--max-price'], 'number'),
      value('max-tokens', 'Maximum tokens', 'Maximum total prompt plus completion tokens', 'safety', ['--max-tokens'], 'number'),
      value('enabled-tools', 'Enabled tools', 'Enable specific tools; disables all others', 'tools', ['--enabled-tools'], 'string-list', { argvStyle: 'repeat' }),
      value('disabled-tools', 'Disabled tools', 'Disable tools after enabled-tools filtering', 'tools', ['--disabled-tools'], 'string-list', { argvStyle: 'repeat' }),
      value('agent', 'Agent', 'Agent used for the session', 'mode', ['--agent']),
      flag('trust', 'Trust workspace', 'Trust the working directory for this invocation only', 'permissions', ['--trust'], { dangerous: true }),
      value('add-dir', 'Additional directories', 'Additional working directories for file access', 'context', ['--add-dir'], 'path-list', { argvStyle: 'repeat' }),
      flag('worktree', 'Managed worktree', 'Run inside a Git worktree under $VIBE_HOME/worktrees', 'session', ['--worktree'], { requiresNewSession: true }),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.vibe', 'config.toml'], rootRelative: ['config.toml'], rootEnv: 'VIBE_HOME', format: 'toml', key: ['mcp_servers'], dialect: 'mcp-servers' }], manageArgv: ['mcp'] } },
  },
  dcode: {
    options: [],
    managers: { mcp: { label: 'MCP servers', serverFiles: [
      { homeRelative: ['.deepagents', '.mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' },
      { projectRelative: ['.deepagents', '.mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' },
    ] } },
  },
  junie: {
    options: [],
    managers: { mcp: { label: 'MCP servers', serverFiles: [
      { homeRelative: ['.junie', 'mcp', 'mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' },
      { projectRelative: ['.junie', 'mcp', 'mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' },
    ] } },
  },
  devin: {
    options: [],
    managers: { mcp: { label: 'MCP servers', serverFiles: [
      { homeRelative: ['.config', 'devin', 'mcp_config.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' },
      { projectRelative: ['.devin', 'mcp_config.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' },
      { projectRelative: ['.devin', 'mcp_config.local.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' },
    ] } },
  },
  mcode: {
    options: [],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ projectRelative: ['.mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }] } },
  },
  // `openclaw agent` (2026.9.6). --agent, --session-id/--session-key,
  // --model, --thinking and --message are the turn itself; delivery flags
  // (--channel, --deliver, --reply-*) send the reply to a chat app, which is
  // not a coding turn.
  openclaw: {
    options: [
      value('timeout', 'Turn timeout (seconds)', 'Override the agent command timeout', 'safety', ['--timeout'], 'number'),
      value('verbose', 'Verbose', 'Persist the agent verbose level for the session', 'output', ['--verbose'], 'enum', { values: ['on', 'off'] }),
    ],
    managers: {
      mcp: {
        label: 'MCP servers',
        listArgv: ['mcp', 'list'],
        manageArgv: ['mcp'],
      },
      plugins: { label: 'Plugins', manageArgv: ['plugins'] },
      skills: { label: 'Skills', manageArgv: ['skills'] },
      hooks: { label: 'Hooks', manageArgv: ['hooks'] },
    },
    features: ['plugins', 'skills', 'hooks', 'memory', 'chat channels', 'model fallbacks'],
  },
  hermes: {
    options: [
      value('toolsets', 'Toolsets', 'Toolsets enabled for the turn, from hermes tools list', 'tools', ['--toolsets'], 'string-list', { argvStyle: 'csv' }),
      value('skills', 'Preloaded skills', 'Skills loaded for this session', 'tools', ['--skills'], 'string-list', { argvStyle: 'csv' }),
      value('max-turns', 'Maximum turns', 'Maximum tool-calling iterations in one turn', 'safety', ['--max-turns'], 'number'),
      value('run-budget', 'Run budget (seconds)', 'Wall-clock budget for one run', 'safety', ['--run-budget'], 'number'),
      flag('worktree', 'Isolated worktree', 'Run in an isolated Git worktree', 'session', ['--worktree'], { requiresNewSession: true }),
      flag('checkpoints', 'Checkpoints', 'Snapshot files before destructive edits', 'safety', ['--checkpoints']),
      flag('accept-hooks', 'Accept hooks', 'Auto-approve unseen shell hooks', 'safety', ['--accept-hooks']),
      flag('pass-session-id', 'Pass session id', 'Include the session id in the system prompt', 'session', ['--pass-session-id']),
      flag('verbose', 'Verbose', 'Verbose output', 'output', ['--verbose']),
      flag('safe-mode', 'Safe mode', 'Disable user config, rules, plugins, and MCP', 'safety', ['--safe-mode']),
      flag('ignore-user-config', 'Ignore user config', 'Use built-in defaults while retaining credentials', 'safety', ['--ignore-user-config']),
      flag('ignore-rules', 'Ignore rules', 'Skip AGENTS.md, memory, and preloaded skills', 'safety', ['--ignore-rules']),
      flag('yolo', 'Bypass approvals', 'Bypass dangerous-command approvals', 'permissions', ['--yolo'], { dangerous: true }),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.hermes', 'config.yaml'], format: 'yaml', key: ['mcp_servers'], dialect: 'mcp-servers' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] }, skills: { label: 'Skills', manageArgv: ['skills'] }, plugins: { label: 'Plugins', manageArgv: ['plugins'] }, tools: { label: 'Tools', manageArgv: ['tools'] }, hooks: { label: 'Hooks', manageArgv: ['hooks'] } },
    features: ['skills', 'bundles', 'plugins', 'hooks', 'memory', 'fallback providers', 'toolsets'],
  },
  command: {
    options: [
      value('max-turns', 'Maximum turns', 'Maximum turns in print mode', 'safety', ['--max-turns'], 'number'),
      value('add-dir', 'Additional directories', 'Additional directories in workspace context', 'context', ['--add-dir'], 'path-list', { argvStyle: 'repeat' }),
      value('mod', 'Mods', 'Mod files or directories loaded for this session', 'tools', ['--mod'], 'path-list', { argvStyle: 'repeat' }),
      value('mod-option', 'Mod options', 'Mod-declared name=value settings', 'tools', ['--mod-option'], 'string-list', { argvStyle: 'repeat' }),
      value('skill', 'Skill paths', 'Additional skill directories', 'tools', ['--skill'], 'path-list', { argvStyle: 'repeat' }),
      flag('plan', 'Plan mode', 'Start in read-only planning mode', 'mode', ['--plan']),
      flag('local-only', 'Local-only inference', 'Use BYOK providers without Command Code traffic', 'safety', ['--local-only']),
      flag('trust', 'Trust project', 'Skip the initial workspace trust prompt', 'permissions', ['--trust'], { dangerous: true }),
      flag('tools-all', 'Enable all tools', 'Enable tools normally withheld in headless mode', 'tools', ['--tools-all'], { dangerous: true }),
      flag('no-skills', 'Disable skills', 'Skip automatic skill discovery', 'tools', ['--no-skills']),
      flag('worktree', 'Managed worktree', 'Run in an isolated managed worktree', 'session', ['--worktree'], { requiresNewSession: true }),
      flag('ephemeral', 'Ephemeral session', 'Do not persist the native session', 'session', ['--no-session'], { requiresNewSession: true }),
    ],
    managers: { mcp: { label: 'MCP servers', serverFiles: [{ homeRelative: ['.commandcode', 'mcp.json'], format: 'json', key: ['mcpServers'], dialect: 'mcp-servers' }], listArgv: ['mcp', 'list'], manageArgv: ['mcp'] }, skills: { label: 'Skills', manageArgv: ['skills'] }, plugins: { label: 'Mods', manageArgv: ['mods'] } },
    features: ['skills', 'mods', 'taste learning', 'MCP', 'managed worktrees', 'plan mode'],
  },
};

/** Provider-native switches owned by the normalized permission selector, plus
 * ids retired from an adapter. Both are declared ON the entry
 * (`normalizedPermissionOptionIds`, `retiredOptionIds`) so there is no second
 * per-vendor table to drift. Hiding the live aliases prevents a stored raw
 * option from contradicting Ask, Bypass, or Auto; ignoring both kinds in
 * appendDeclaredHarnessOptions keeps an upgraded session's next turn working. */
function ignoredStoredOptionIds(harness: AiLocalHarnessDefinition): ReadonlySet<string> {
  return new Set([...(harness.normalizedPermissionOptionIds ?? []), ...(harness.retiredOptionIds ?? [])]);
}

export function localHarnessCapabilityManifest(harness: AiLocalHarnessDefinition): AiHarnessCapabilityManifest {
  const declared = AI_LOCAL_HARNESS_CAPABILITIES[harness.command] ?? { options: [] };
  const normalizedPermissionIds = new Set(harness.normalizedPermissionOptionIds ?? []);
  const normalized: AiHarnessOptionDefinition[] = [];
  if (harness.modelArgvPrefix) normalized.push(value('model', 'Model', 'Provider model id or alias', 'model', harness.modelArgvPrefix));
  if (harness.workspaceArgvPrefix) normalized.push(value('workspace', 'Workspace', 'Working directory for the native agent', 'context', harness.workspaceArgvPrefix, 'path', { requiresNewSession: true }));
  if (harnessSupportsEffort(harness)) {
    const effortArgv = harness.effortArgvPrefix ?? harness.acp?.effortArgvPrefix;
    const values = harness.effortValues ?? [];
    normalized.push(effortArgv
      ? value('effort', 'Reasoning effort', 'Provider-native reasoning level', 'reasoning', effortArgv, 'enum', { values })
      : { id: 'effort', label: 'Reasoning effort', description: 'Provider-native reasoning level', category: 'reasoning', kind: 'enum', values });
  }
  // Only the modes something carries to the vendor (argv, environment or an ACP session mode): a mode
  // the harness declares but nothing applies would be a control that does nothing.
  const effectivePermissionModes = (harness.permissionModes ?? []).filter((mode) => harnessSupportsPermissionMode(harness, mode));
  if (effectivePermissionModes.length) normalized.push({ id: 'permissions', label: 'Permissions', description: 'Normalized ClikCode approval behavior', category: 'permissions', kind: 'enum', values: effectivePermissionModes });
  return { ...declared, options: [...normalized, ...declared.options.filter((option) => !normalizedPermissionIds.has(option.id))] };
}

/** A session key (`agent:main:main`) is not a session id. Only a harness that
 * declares both prefixes gets the key form, and only when the stored value
 * contains a colon — OpenClaw's ids do not. */
function sessionSelector(
  id: string, idPrefix?: readonly string[], keyPrefix?: readonly string[],
): readonly string[] | undefined {
  if (keyPrefix && id.includes(':')) return keyPrefix;
  return idPrefix;
}

/** `provider:model` split the way Hermes splits it: a `custom:<name>`
 * provider keeps its own colon, and a left side with `/` or `.` is part of a
 * model name (`anthropic/claude-3.5-sonnet:beta`), not a provider. */
export function splitProviderModel(model: string): { provider: string; model: string } | undefined {
  const match = /^(custom:[^:/]+|[a-z][a-z0-9_-]*):(.+)$/i.exec(model.trim());
  return match ? { provider: match[1]!, model: match[2]! } : undefined;
}

/** A model id split at the harness's own separator: `provider:model`
 * (Hermes) or, for a harness that writes `provider/model` (Goose), at the
 * first slash, so `openrouter/anthropic/claude` keeps its model whole. */
export function splitHarnessModel(harness: AiLocalHarnessDefinition, model: string): { provider: string; model: string } | undefined {
  if (harness.modelProviderSeparator === '/') {
    const slash = model.indexOf('/');
    return slash > 0 && slash < model.length - 1 ? { provider: model.slice(0, slash), model: model.slice(slash + 1) } : undefined;
  }
  return splitProviderModel(model);
}

/** Whether a harness's model ids name the provider they run on: the
 * harnesses that drive other providers (Hermes, OpenClaw, Goose, OpenCode,
 * Kilo, Pi). */
export function harnessCarriesProvider(harness: AiLocalHarnessDefinition): boolean {
  return Boolean(harness.modelProviderSeparator || harness.modelProviderArgvPrefix);
}

/** One way to show a multi-provider model: `provider:model`. Hermes writes
 * that already; the rest write `provider/model`, which put
 * `openrouter/anthropic/claude` beside `nous:z-ai/glm-5.2` in the same kind
 * of list. Display only -- the vendor still gets its own id. */
export function modelDisplayId(harness: AiLocalHarnessDefinition, model: string): string {
  if (!harnessCarriesProvider(harness)) return model;
  const split = splitHarnessModel(harness, model);
  return split ? `${split.provider}:${split.model}` : model;
}

/** The harness's own id for one typed as it is shown (`claude-code:sonnet`
 * for Goose's `claude-code/sonnet`). An id already in the harness's form
 * (a `/` before any `:`) is kept, so `ollama/qwen3:8b` stays itself. */
export function modelIdFromDisplay(harness: AiLocalHarnessDefinition, typed: string): string {
  const model = typed.trim();
  if (harness.modelProviderSeparator !== '/') return model;
  const colon = model.indexOf(':');
  const slash = model.indexOf('/');
  return colon > 0 && (slash < 0 || colon < slash) ? `${model.slice(0, colon)}/${model.slice(colon + 1)}` : model;
}

/** The provider half of a model id, in the harness's own spelling. */
export function modelProvider(harness: AiLocalHarnessDefinition, model: string): string | undefined {
  if (harness.modelProviderSeparator === '/') {
    const slash = model.indexOf('/');
    return slash > 0 ? model.slice(0, slash) : undefined;
  }
  return splitProviderModel(model)?.provider;
}

/** The model flag, plus the provider flag when the harness takes the provider
 * separately and the id names one. */
/** Whether this model takes the harness's effort flag (see `effortUnsupportedModels`). */
export function harnessModelAcceptsEffort(harness: AiLocalHarnessDefinition, model: string | null | undefined): boolean {
  if (!model) return !harness.effortNeedsModel;
  return !harness.effortUnsupportedModels?.some((source) => new RegExp(source, 'i').test(model));
}

export function modelSelectorArgv(harness: AiLocalHarnessDefinition, model: string): string[] {
  if (!harness.modelArgvPrefix?.length) return [];
  const split = harness.modelProviderArgvPrefix ? splitHarnessModel(harness, model) : undefined;
  return split
    ? [...harness.modelProviderArgvPrefix!, split.provider, ...harness.modelArgvPrefix, split.model]
    : [...harness.modelArgvPrefix, model];
}

/** One place a vendor stores its sign-in. `path` expands `~` to the home
 * directory and `${VAR:-default}` to the profile's environment, so an isolated
 * account (GEMINI_CLI_HOME) is checked in its own directory. A path ending in
 * `/` is a directory that counts when it holds any file. `contains` requires
 * the text in the file, for a credential kept inside a shared config
 * (Continue's config.yaml, Vibe's .env); `removeLine` lets logout delete just
 * the lines holding it, for a one-key-per-line file like `.env`. */
export interface AiHarnessAuthFile {
  path: string;
  contains?: string;
  removeLine?: boolean;
  /** A JSON credential must parse and contain these nonempty string paths. */
  jsonFields?: readonly string[];
  /** The file is a SQLite database: signed in when this read-only query
   * returns a row whose first column is nonempty (the credential itself, so
   * a sign-in is told apart by what it holds, not by the vendor's other
   * writes to the same file). Never a text search of the file: a deleted row
   * stays in a freed page, and Kiro's signed-out database still held
   * `kirocli:odic:token` that way. Such a file is never removed at logout. */
  sqliteQuery?: string;
  /** How a sign-in carries into another profile's copy of that database:
   * run there with the signed-in one attached as `source`. The vendor's
   * chats live in the same file, so it is never copied over a target that
   * exists. */
  sqliteCarry?: string;
  /** The vendor cannot run without this one, whatever else is there: the
   * account is signed in only once it exists, and a sign-in is not over until
   * it is written (OpenHands writes its cloud key first and its agent
   * settings a moment later; ended at the key, it never had settings). */
  required?: true;
}


/** A reply that is a failed call. `pattern` is matched against the whole
 * trimmed reply; the status is the first capture group, else `status`. */
export interface AiHarnessReplyErrorPattern { pattern: string; status?: number }

export function harnessReplyError(harness: AiLocalHarnessDefinition, text: string): { notice: string; statusCode?: number; withoutNotice?: string } | undefined {
  const reply = text.trim();
  for (const entry of harness.replyErrorPatterns ?? []) {
    const match = new RegExp(entry.pattern).exec(reply);
    if (!match) continue;
    const captured = match[1] ? Number(match[1]) : undefined;
    const statusCode = captured !== undefined && Number.isFinite(captured) ? captured : entry.status;
    // Everything before the matched notice is real progress. Cursor appends
    // its upgrade banner after the answer; keeping that banner in the
    // checkpoint made failover look like the model had only written the
    // refusal. Only set when there is something to keep.
    const withoutNotice = match.index > 0 ? reply.slice(0, match.index).trimEnd() : undefined;
    // The notice alone is the vendor's error; the progress before it is the
    // model's, and is never read as a failure reason.
    return {
      notice: reply.slice(match.index).trim(),
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(withoutNotice !== undefined ? { withoutNotice } : {}),
    };
  }
  return undefined;
}

/** The sign-in to run for a model: its own provider's when the harness has
 * one and the id names a provider, else the harness's whole sign-in. */
export function harnessLoginArgvForModel(harness: AiLocalHarnessDefinition, model: string | null | undefined): readonly string[] | undefined {
  const provider = model && harness.providerLoginArgv ? modelProvider(harness, model) : undefined;
  return provider ? harness.providerLoginArgv!.map((part) => part === '{provider}' ? provider : part) : harness.loginArgv;
}

export interface AiNativeHarnessTurnInput {
  nativeSessionId?: string;
  createdHere?: boolean;
  model?: string | null;
  workspace?: string | null;
  effort?: string | null;
  prompt: string;
  permissionMode?: AiHarnessPermissionMode;
  images?: readonly string[];
  /** Provider-native values validated against the selected capability manifest. */
  options?: Readonly<Record<string, unknown>>;
}

function appendDeclaredHarnessOptions(
  argv: string[], harness: AiLocalHarnessDefinition, values: Readonly<Record<string, unknown>> | undefined, resumed: boolean,
): void {
  if (!values) return;
  const options = new Map(localHarnessCapabilityManifest(harness).options.map((option) => [option.id, option]));
  const normalizedPermissionIds = ignoredStoredOptionIds(harness);
  for (const [id, raw] of Object.entries(values)) {
    const option = options.get(id);
    if (!option && normalizedPermissionIds.has(id)) continue;
    if (!option) throw new Error(`${harness.displayName} does not declare option "${id}"`);
    if (!option.argv || id === 'model' || id === 'workspace' || id === 'effort' || id === 'permissions') continue;
    if (option.appliesTo === 'start' && resumed) continue;
    if (option.appliesTo === 'resume' && !resumed) continue;
    const append = (...parts: string[]): void => {
      if (option.argvPlacement === 'root') argv.unshift(...parts);
      else argv.push(...parts);
    };
    if (option.kind === 'boolean') {
      if (raw === true) append(...option.argv);
      else if (raw !== false && raw !== undefined) throw new Error(`${option.label} must be true or false`);
      continue;
    }
    const items = Array.isArray(raw) ? raw : [raw];
    const renderedItems = items.map((item) => String(item).trim()).filter(Boolean);
    for (const rendered of renderedItems) {
      if (option.values?.length && !option.values.includes(rendered)) throw new Error(`${option.label} must be one of ${option.values.join(', ')}`);
    }
    if (option.argvStyle === 'csv') {
      if (renderedItems.length) append(...option.argv, renderedItems.join(','));
      continue;
    }
    for (const rendered of renderedItems) append(...option.argv, rendered);
  }
}

/** Build a single non-interactive turn while keeping terminal ownership in ClikCode. */
export function nativeHarnessTurnArgv(harness: AiLocalHarnessDefinition, input: AiNativeHarnessTurnInput): string[] {
  if (!harness.turn) throw new Error(`${harness.displayName} has no centralized turn adapter`);
  const resumed = Boolean(input.nativeSessionId && !input.createdHere);
  let argv = [...(resumed && harness.turn.resumeArgv ? harness.turn.resumeArgv : harness.turn.startArgv)];
  if (input.nativeSessionId) {
    const prefix = input.createdHere
      ? harness.turn.createIdPrefix
      : sessionSelector(input.nativeSessionId, harness.turn.resumeIdPrefix, harness.turn.resumeKeyPrefix);
    if (prefix) argv.push(...prefix, input.nativeSessionId, ...(input.createdHere ? [] : harness.turn.resumeIdSuffix ?? []));
    else if (resumed && harness.turn.resumeArgv) argv.push(input.nativeSessionId, ...(harness.turn.resumeIdSuffix ?? []));
  }
  if (input.model) argv.push(...modelSelectorArgv(harness, input.model));
  if (input.workspace && harness.workspaceArgvPrefix && (!resumed || harness.turn.resumeSupportsWorkspaceSelector !== false)) argv.push(...harness.workspaceArgvPrefix, input.workspace);
  if (input.effort && harness.effortArgvPrefix && harnessModelAcceptsEffort(harness, input.model)) argv.push(...harness.effortArgvPrefix, harness.effortConfigKey ? `${harness.effortConfigKey}="${input.effort}"` : input.effort);
  if (input.permissionMode && harness.permissionModes?.includes(input.permissionMode)) {
    const mapping = harness.permissionArgv?.[input.permissionMode];
    // Goose carries its mode in GOOSE_MODE (turnEnvironment), not in argv.
    if (!mapping && !harness.permissionEnv?.[input.permissionMode]) throw new Error(`${harness.displayName} has no argv mapping for ${input.permissionMode} permissions`);
    if (mapping?.placement === 'root') argv.unshift(...mapping.argv);
    else if (mapping) argv.push(...mapping.argv);
  }
  // A model that names its provider already chose it; a separately stored
  // provider option would come later on the line and win.
  const carriesProvider = Boolean(input.model && harness.modelProviderArgvPrefix && splitHarnessModel(harness, input.model));
  const { provider: _provider, ...withoutProvider } = input.options ?? {};
  appendDeclaredHarnessOptions(argv, harness, carriesProvider ? withoutProvider : input.options, resumed);
  if (harness.imageArgvPrefix && harness.turn.stdinFormat !== 'pi-rpc') for (const image of input.images ?? []) {
    if (harness.imageArgvStyle === 'concatenated') {
      const prefix = harness.imageArgvPrefix.join('');
      argv.push(`${prefix}${image}`);
    } else argv.push(...harness.imageArgvPrefix, image);
  }
  if (harness.turn.promptInput === 'stdin') {
    const placeholder = harness.turn.stdinArgv ?? ['-'];
    if (placeholder.length && harness.turn.promptArgvPrefix) argv.push(...harness.turn.promptArgvPrefix);
    argv.push(...placeholder);
    return argv;
  }
  if (harness.turn.promptArgvPrefix) argv.push(...harness.turn.promptArgvPrefix);
  argv.push(...guardedPromptArgv(harness.turn, input.prompt));
  return argv;
}

/** Keep a prompt that begins with `-` from being parsed as a vendor flag.
 * `--` is only correct for a positional prompt (after a flag such as `-p` it
 * would BECOME the flag's value), and only where the entry declares the vendor
 * parser honors it; everywhere else one leading space is a value to every
 * argv parser. The prompt is never otherwise altered. */
export function guardedPromptArgv(turn: Pick<AiHarnessTurnDefinition, 'promptGuard' | 'promptArgvPrefix'>, prompt: string): string[] {
  if (!prompt.startsWith('-')) return [prompt];
  if (turn.promptGuard === 'double-dash' && !turn.promptArgvPrefix?.length) return ['--', prompt];
  return [` ${prompt}`];
}

/** True when this prompt cannot safely travel in argv for this harness. */
export function promptExceedsArgvLimit(harness: AiLocalHarnessDefinition, prompt: string): boolean {
  if (harness.turn?.promptInput === 'stdin') return false;
  return new TextEncoder().encode(prompt).length > maxPromptArgvBytes;
}

export interface AiHarnessAcpLaunchInput {
  model?: string | null;
  effort?: string | null;
  permissionMode?: AiHarnessPermissionMode;
}

/** Spawn contract for the shared ACP client, built only from declarations.
 * `ask` adds nothing: the protocol's own permission requests implement it. */
export interface AiHarnessAcpLaunch {
  binary: string;
  /** Complete spawn argv: `modeArgv` and `optionArgv` in the declared order. */
  argv: string[];
  /** The declared ACP mode argv alone. */
  modeArgv: string[];
  /** Model / effort / permission flags alone, for a client that places them itself. */
  optionArgv: string[];
  optionPlacement: 'before' | 'after';
  /** Environment to spawn with, from `acp.modelEnv` and the selected model. Empty when the harness declares none. */
  env: Record<string, string>;
}

/** `acp.modelEnv` filled in for one model. A model that does not name its provider yields nothing: the harness then starts as it always did. */
function acpModelEnv(harness: AiLocalHarnessDefinition, model: string | null | undefined): Record<string, string> {
  const template = harness.acp?.modelEnv;
  const split = template && model ? splitHarnessModel(harness, model) : undefined;
  if (!template || !split) return {};
  return Object.fromEntries(Object.entries(template).map(([name, value]) => [name, value.replace('{provider}', split.provider).replace('{model}', split.model)]));
}

export function harnessAcpLaunch(harness: AiLocalHarnessDefinition, input: AiHarnessAcpLaunchInput = {}): AiHarnessAcpLaunch | undefined {
  const acp = harness.acp;
  if (!acp) return undefined;
  const options: string[] = [];
  // The CLI's own flags describe the CLI. A separate ACP program (Vibe's
  // `vibe-acp`) takes only what `acp` declares for it: handed `--auto-approve`
  // it refused to start, and every Vibe turn fell back to the CLI. It needs no
  // more -- the model is chosen over the protocol, and approvals are answered
  // by ClikCode on the permission requests the agent sends.
  const sameProgram = (!acp.binary || acp.binary === harness.binary) && acp.inheritCliOptions !== false;
  if (input.model && sameProgram) options.push(...modelSelectorArgv(harness, input.model));
  const effortPrefix = acp.effortArgvPrefix ?? (sameProgram ? harness.effortArgvPrefix : undefined);
  if (input.effort && effortPrefix && harnessModelAcceptsEffort(harness, input.model)) options.push(...effortPrefix, harness.effortConfigKey && !acp.effortArgvPrefix ? `${harness.effortConfigKey}="${input.effort}"` : input.effort);
  if (input.permissionMode === 'bypass' || input.permissionMode === 'auto') {
    options.push(...(acp.permissionArgv?.[input.permissionMode]
      ?? (sameProgram && harness.permissionModes?.includes(input.permissionMode) ? harness.permissionArgv?.[input.permissionMode]?.argv : undefined) ?? []));
  }
  const optionPlacement = acp.optionPlacement ?? 'before';
  return {
    binary: acp.binary ?? harness.binary,
    argv: optionPlacement === 'after' ? [...acp.argv, ...options] : [...options, ...acp.argv],
    modeArgv: [...acp.argv], optionArgv: options, optionPlacement,
    env: acpModelEnv(harness, input.model),
  };
}

/** The transport to use for this turn. An ACP declaration is primary. */
export function harnessTurnTransport(harness: AiLocalHarnessDefinition): AiHarnessTransport {
  if (harness.transport === 'codex-app-server') return 'codex-app-server';
  const cli: AiHarnessTransport = harness.turn?.output === 'text' ? 'text-cli' : 'structured-cli';
  if (!harness.acp) return harness.turn ? cli : harness.transport;
  return 'acp';
}

/** A harness can serve a ClikCode conversation through either contract. */
export function harnessCanRunTurns(harness: AiLocalHarnessDefinition): boolean {
  return Boolean(harness.turn || harness.acp);
}

const TIER_ORDER: Readonly<Record<AiHarnessTier, number>> = { primary: 0, more: 1, experimental: 2 };
/** Picker order: tier first, catalog order within a tier. */
export function harnessTierRank(harness: AiLocalHarnessDefinition): number {
  return TIER_ORDER[harness.tier] ?? TIER_ORDER.experimental;
}

export interface AiCustomAcpHarnessInput {
  command: string;
  binary: string;
  argv: readonly string[];
  displayName?: string;
  provider?: string;
  memoryFile?: AiHarnessMemoryFile;
}

/** Broker ANY Agent Client Protocol agent with zero vendor code: a Zed
 * registry agent, `claude-code-acp`, `codex-acp`, an in-house agent. The result
 * is an ordinary definition, so every catalog-driven code path applies. It has
 * no one-shot `turn`, no login argv and no permission flags: the protocol
 * carries prompts, sessions and approvals itself. */
export function customAcpHarness(definition: AiCustomAcpHarnessInput): AiLocalHarnessDefinition {
  const command = definition.command.trim().replace(/^\//, '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(command)) throw new Error(`Custom ACP harness command "${definition.command}" must be a simple lowercase name`);
  if (!definition.binary.trim()) throw new Error(`Custom ACP harness "${command}" needs a binary`);
  return {
    command,
    provider: definition.provider?.trim().toLowerCase() || `acp:${command}`,
    displayName: definition.displayName?.trim() || command,
    tier: 'more', transport: 'acp', integration: 'structured', parser: 'text',
    memoryFile: definition.memoryFile ?? 'AGENTS.md', nativeSlashPassthrough: false,
    localAuth: ['vendor-cli'], binary: definition.binary.trim(),
    // Nothing is known of where this agent keeps a sign-in, so ClikCode cannot tell signed out from signed in: the background gate
    // (mayRunInBackground) never starts a vendor with no declared sign-in files, and answered "signed out" for every custom agent, so
    // model discovery never ran and its account was marked as needing a sign-in. The agent says so itself when a turn needs one.
    signInOptional: true,
    acp: { argv: [...definition.argv] },
  };
}

let customHarnesses: readonly AiLocalHarnessDefinition[] = [];

/** Replace the user-configured harness list consulted after the catalog. A
 * custom definition can never shadow a built-in command or provider, and every
 * one must be able to run a turn. Returns the definitions actually registered. */
export function registerCustomHarnesses(definitions: readonly AiLocalHarnessDefinition[]): readonly AiLocalHarnessDefinition[] {
  const accepted: AiLocalHarnessDefinition[] = [];
  for (const definition of definitions) {
    const shadowsBuiltIn = AI_LOCAL_HARNESSES.some((item) => item.command === definition.command || item.provider === definition.provider);
    const duplicate = accepted.some((item) => item.command === definition.command || item.provider === definition.provider);
    if (shadowsBuiltIn || duplicate || !harnessCanRunTurns(definition)) continue;
    accepted.push(definition);
  }
  customHarnesses = accepted;
  return customHarnesses;
}

/** Built-in catalog followed by registered custom harnesses. */
export function allLocalHarnesses(): readonly AiLocalHarnessDefinition[] {
  return customHarnesses.length ? [...AI_LOCAL_HARNESSES, ...customHarnesses] : AI_LOCAL_HARNESSES;
}

export function localHarnessForCommand(command: string): AiLocalHarnessDefinition | undefined {
  const normalized = command.trim().replace(/^\//, '').toLowerCase();
  return allLocalHarnesses().find((item) => item.command === normalized);
}

/** ClikCode's CLI/provider ids for a vendor the Gateway names by provider id (mirrors ClikDeploy's
 *  CLI_TO_GATEWAY map): a sign-in request for either name reaches the same harness. */
const CLI_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  chatgpt: 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  grok: 'grok',
  copilot: 'copilot',
};

export function localHarnessForProvider(provider: string): AiLocalHarnessDefinition | undefined {
  const normalized = provider.trim().toLowerCase();
  const harnesses = allLocalHarnesses();
  const exact = harnesses.find((item) => item.provider === normalized || item.command === normalized);
  if (exact) return exact;
  // ClikCode's id where the Gateway names a vendor differently (claude / codex / gemini / grok / copilot):
  // the caller asked to sign in to that vendor, and the alias is the same vendor's harness.
  const alias = CLI_PROVIDER_ALIASES[normalized];
  return alias ? harnesses.find((item) => item.command === alias || item.provider === alias) : undefined;
}

/** Whether setting this field on this harness actually changes its argv, so a
 * caller can refuse an override instead of silently accepting one that does
 * nothing — effort and permission mode are both vendor-declared capabilities,
 * not universal ones every harness honors. */
export function harnessSupportsEffort(harness: AiLocalHarnessDefinition): boolean {
  // An ACP agent may carry effort only over ACP: a flag its ACP mode alone
  // accepts (Copilot `--effort`) or a session config option (Goose
  // `thinking_effort`). Either is as real a control as a one-shot flag.
  return Boolean(harness.effortArgvPrefix || harness.acp?.effortArgvPrefix || harness.acp?.effortConfigId);
}

/** Whether a model can be chosen for this harness: a model flag, or an ACP
 * agent whose session lists its models. `acp.listsModels` unset counts as
 * listing, exactly as model discovery reads it (OpenHands, MiniMax Code);
 * only an explicit `false` says the session must not be asked. */
export function harnessSupportsModelSelection(harness: AiLocalHarnessDefinition): boolean {
  return harness.modelArgvPrefix !== undefined || Boolean(harness.acp && harness.acp.listsModels !== false);
}

/** `mode` is one this harness refuses on this machine: bypass for a vendor that refuses it as root,
 * run here as root without IS_SANDBOX. Answered where the chat runs -- the machine that owns it. */
export function permissionModeRefusedHere(harness: Pick<AiLocalHarnessDefinition, 'bypassRefusedAsRoot'>, mode: AiHarnessPermissionMode): boolean {
  if (mode !== 'bypass' || !harness.bypassRefusedAsRoot || typeof process === 'undefined') return false;
  return process.getuid?.() === 0 && !process.env.IS_SANDBOX;
}

export function harnessSupportsPermissionMode(harness: AiLocalHarnessDefinition, mode: AiHarnessPermissionMode): boolean {
  if (!harness.permissionModes?.includes(mode)) return false;
  if (permissionModeRefusedHere(harness, mode)) return false;
  // Declaring the mode is not enough: something has to actually carry it to
  // the vendor, or selecting it would silently do nothing -- which is the one
  // outcome a permission control must never have.
  return Boolean(harness.permissionArgv?.[mode] ?? harness.permissionEnv?.[mode] ?? harness.acp?.permissionModeIds?.[mode]);
}

/** A turn may carry images: the one-shot CLI has an attach flag, or the ACP
 * agent can be handed image blocks. For ACP the agent's own initialize response
 * (`promptCapabilities.image`) has the last word at turn time (the client then
 * fails with `acpUnsupportedImages` and the turn runs on the CLI, which has an attach flag or refuses the images);
 * `acp.promptImages: false` records an agent verified not to advertise it. */
export function harnessSupportsImages(harness: AiLocalHarnessDefinition): boolean {
  return Boolean(harness.imageArgvPrefix) || (harnessTurnTransport(harness) === 'acp' && harness.acp?.promptImages !== false);
}

export interface AiHarnessAccount {
  /** Stable only on the owning device. Never use this as a gateway identity. */
  id: string;
  provider: string;
  label: string;
  authKind: AiHarnessAuthKind;
  /** Provider model ids the locally connected account can serve. */
  models: string[];
  status: 'ready' | 'needs_login' | 'offline';
  /** Local adapter's latest quota signal; never inferred from a generic error. */
  quotaState?: 'available' | 'exhausted';
  quotaRetryAt?: string;
  /**
   * Opaque local keychain/CLI-profile reference. It MUST NOT contain a token,
   * OAuth refresh token, cookie, or password and is never included in a
   * gateway registration or invocation log.
   */
  credentialRef: string;
}
