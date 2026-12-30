/** What an editor extension and `clikcode ide-bridge` say to each other.
 *
 * The bridge is the editor's ClikCode client: the same job the interactive
 * terminal does (attach to the conversation's worker, prepare what a turn
 * needs, drain queued messages, run the pickers), with the editor's own
 * widgets where the terminal draws its own. It runs as the user's installed
 * ClikCode, not a copy inside the extension, so the build the editor talks to
 * is the build the terminal talks to -- a second build would retire the
 * other client's workers on every attach (see worker/client.ts).
 *
 * Carried over Node's IPC channel, not stdio: vendor CLIs the bridge starts
 * inherit its stdout, and one stray line there must not be able to corrupt
 * the conversation. stdout and stderr are logs.
 *
 * Every worker event reaches the editor unchanged inside a `worker` message,
 * so a worker that learns a new event needs no change here -- and an editor
 * that does not know one ignores it.
 */
import type { HostedRow, HostedSignIn } from '../hosted-models/types.js';
import type { PeerMachine } from '../remote/peer.js';
import type { ConversationSection, TurnFacts } from '../session/conversation-state.js';
import type { HarnessSession } from '../session/model.js';
import type { WorkerEvent } from '../worker/protocol.js';
import type { IdeUsageInfo } from './usage-info.js';
import type { MoveRequest } from '../session/move-chat.js';

export type { WorkerEvent };

/** One row of a picker. `actions` and `deleteAction` are the row's Tab
 * and Delete actions in the terminal picker; `inline` is a setting cycled in
 * place. */
export interface IdePickItem {
  label: string;
  detail?: string;
  group?: string;
  argHint?: string;
  actions?: ReadonlyArray<{ label: string; value: string }>;
  deleteAction?: { label: string; value: string };
  inline?: { choices: ReadonlyArray<{ label: string; value: string }>; current: string };
}

export type IdeUiRequest =
  | { kind: 'pick'; title: string; items: readonly IdePickItem[]; canGoBack: boolean; searchable?: boolean }
  | { kind: 'input'; prompt: string; secret?: boolean };

/** `index` is into the items last sent for this request (an update replaces
 * them); `action` is one of that row's action values, or its deleteAction's;
 * `value`, for an inline row, the choice to set (absent: the next one, as
 * the terminal's →). */
export type IdeUiResult =
  | { cancelled: true; back?: boolean }
  | { index: number; action?: string; value?: string }
  | { text: string };

export type IdeRequest =
  /** A file from the device the chat is on, sent in order as base64 chunks and
   * answered each time by `result`. `upload-finish` answers with the staged
   * `path`: name it in `send.attachments` and that turn takes the file. */
  | { type: 'upload-start'; requestId: string; uploadId: string; name: string; size: number }
  | { type: 'upload-chunk'; requestId: string; uploadId: string; offset: number; data: string }
  | { type: 'upload-finish'; requestId: string; uploadId: string }
  | { type: 'upload-abort'; requestId: string; uploadId: string }
  /** A page of the open chat's messages, newest first from `before` (an index into the chat; default its end): the chat's earlier
   * history for a viewer that opened only its tail. Answers `result` with `{ from, total, messages: [{ role, content, automatic? }] }`. */
  | { type: 'messages-page'; requestId: string; before?: number; limit?: number }
  | { type: 'activity-details'; requestId: string; ids: string[]; messageIndex?: number; userIndex?: number }
  | { type: 'subagent'; requestId: string; parentId: string; action: 'read' | 'steer'; text?: string; agentId?: string }
  /** Show a conversation: `resume` an id, `continue` the workspace's latest,
   * or start a `new` one in `workspace`. `workspace` is a folder of the
   * machine running the bridge: a client on another machine names none (or
   * one that machine listed), and the bridge takes its own -- a resumed chat
   * keeps its saved workspace, a new one starts in this machine's home. */
  | { type: 'open'; requestId: string; workspace?: string; mode: 'new' | 'continue' | 'resume'; sessionId?: string; features?: readonly IdeFeature[];
    /** What the client kept of this chat from last time (`session-delta`): the reply is only what follows it, when it is the start of the chat. */
    held?: import('./session-delta.js').HeldChat;
    /** With `session-delta`: send only the last `tail` messages of the chat (`messagesFrom` says where they start), not all of it.
     * For a viewer that shows a chat's end; an older bridge ignores it and sends the whole chat. */
    tail?: number;
    /** Revision 13: the ClikDeploy key this chat's ClikDeploy tools run as, instead of the machine's sign-in
     * (platform/platform.ts ChatLease): the ClikDeploy canvas running its agent on this machine's
     * subscription hands in its turn's key. An older bridge ignores it.
     * `lean`: the chat works through those tools, so it starts with them loaded and the harness's own behind its tool search.
     * `quiet`: the platform's own check (a release's live test): its turns tell no Orchestrator they finished. */
    clikdeploy?: { url: string; key: string; lean?: true; quiet?: true } }
  /** A composer line, exactly as typed: conversation, `/command`, or `!shell`.
   * During a turn it steers (or queues); `id` comes back on the worker's
   * `submission` event. */
  | { type: 'send'; text: string; id?: string;
    /** Paths `upload-finish` answered with. An image is shown to the model; any other file is kept with the conversation and named to the agent. */
    attachments?: readonly string[];
    /** What a message typed while a turn runs does, as the window that typed it has chosen (`/send`): into the turn, or behind it. Absent: the setting of the machine the chat is on. */
    mode?: 'steer' | 'queue' }
  /** `sendId`: the message whose turn is meant (the id it was sent with): a Stop that arrives late, or is delivered again, ends only that
   * turn, never one started after it. Absent: whatever turn runs. */
  | { type: 'cancel'; restoreDraft: boolean; trigger?: 'editor-stop' | 'programmatic'; sendId?: string }
  /** Enter again: the oldest queued user message goes into the running turn. */
  | { type: 'send-queued' }
  /** The editor's stop-agents action: the worker names what it would stop, and stops only with `confirm`. */
  | { type: 'stop-agents'; ids?: string[]; all?: boolean; confirm?: boolean }
  /** Take a queued message back before its turn (see the worker's `unqueue`). */
  | { type: 'unqueue'; id: string }
  | { type: 'approval-response'; id: string; approved: boolean | 'always' }
  /** The answer to a `question-request` worker event (cancelled: dismissed). */
  | { type: 'question-response'; id: string; result: import('../harness/events/question.js').HarnessQuestionResult }
  | { type: 'ui-response'; id: string; result: IdeUiResult }
  | { type: 'ui-search'; id: string; query: string }
  | { type: 'sign-in-result'; id: string; error?: string }
  /** Stop the link sign-in a `sign-in-link` event is showing. */
  | { type: 'sign-in-cancel'; id: string }
  /** What was typed into the key row a `sign-in-link` offered (its `ask`). */
  | { type: 'sign-in-answer'; id: string; text: string; inputId?: string }
  /** The pages this computer's browser has open (browser-pages.ts). No ticket until `browser-open`. */
  | { type: 'browser-pages'; requestId: string }
  /** A control link for one page (its number, name or id). `local` is this computer; `shared` is the tailnet or public address. */
  | { type: 'browser-open'; requestId: string; tab: string }
  /** Save a login for a page in Secrets Manager. The password is not returned and is not written into the chat. */
  | { type: 'browser-login'; requestId: string; url: string; username: string; password: string }
  /** Data for the editor's own screens. Only `slash-commands` before
   * revision 2 (a bridge from then answers every query with the command list,
   * so an editor checks `ready.revision` before asking for anything else). */
  | { type: 'query'; requestId: string; query: IdeQueryName; provider?: string; network?: boolean;
      /** `hosted`: what to look for (and where: `local`, `cloud`). `hosted-plan`: the row to plan (revision 9). */
      search?: string; row?: HostedRow }
  /** A choice made in the editor's own widgets, applied as the terminal's
   * picker would apply it (revision 2). Answered by a `result`. */
  | { type: 'choose'; requestId: string; choice: IdeChoice }
  /** The conversations list is open (`on`) or closed in the editor: while
   * one is open the bridge sends `conversations-changed`. Counted, so two
   * open lists need two closes. An older bridge ignores it. */
  | { type: 'watch-conversations'; on: boolean }
  /** A key while /search walks mentions (`search` events): ↓ next, ↑
   * previous, Tab the next conversation, Esc done. */
  | { type: 'search-key'; key: 'next' | 'previous' | 'chat' | 'done' }
  /** Whether the chat is on screen in the editor. Only a shown chat polls
   * its usage: one editor window runs a bridge per chat, and every one of
   * them re-reading every account was most of what ClikCode wrote while
   * idle. Shown until said otherwise; an older bridge ignores it. */
  | { type: 'visible'; visible: boolean }
  /** Revision 4: moving a chat to another machine (session/move.ts). The
   * client asks the machine it is on to `export-chat`, the one it goes to to
   * `import-chat` (once: nothing is asked first; a `dryRun` from an older
   * client is still answered with what would change), then the first to
   * `mark-moved`. Answered by a `result`. Revision 5: `chat-have` first --
   * what the target holds of the chat already -- and `export-chat` with
   * `since`, so only the rest travels (session/move-chat.ts moveChat).
   * Revision 6: `reclaim-moved` -- the copy of a moved chat goes on there,
   * the machine it went to being out of the client's reach. */
  | (MoveRequest & { requestId: string })
  | { type: 'close' };

/** What an editor handles beyond the base protocol, named with `open`; the
 * bridge uses one only when the editor names it, so an older editor keeps
 * the old behaviour. `copy`: /copy sends the text (a `copy` event) for the
 * editor's own clipboard. `search-walk`: /search walks mention by mention
 * (`search` events, answered by `search-key`) instead of a results panel.
 * `session-delta` (revision 7): after the first whole one, `session` events
 * and relayed worker snapshots carry only what the editor lacks of the
 * conversation -- `messagesFrom` and the messages from there on
 * (session-delta.ts). `subagent-rows` (revision 15): what each running sub-agent has said and
 * done is pushed as it grows (`worker` events `subagent-rows`, worker/subagent-feed.ts). */
export type IdeFeature = 'copy' | 'search-walk' | 'session-delta' | 'subagent-rows';

/** Where /search is: the conversation open in the editor, the message and
 * which occurrence of the first word in it, the words to mark, and the line
 * that says where the walk is and which keys move it. */
export interface IdeSearchFocus { sessionId: string; messageIndex: number; occurrence: number; words: string[]; status: string }

export interface IdeSlashCommand {
  command: string; description: string; argHint?: string; group?: string;
  /** Other names the command answers to. */
  aliases?: readonly string[];
  /** The values its argument takes (models, effort levels, accounts, chats),
   * as the terminal's palette completes them when the list was read. */
  argValues?: ReadonlyArray<{ value: string; label?: string; detail?: string }>;
}

// ---- revision 2: structured data for the editor's screens -----------------

export type IdeQueryName = 'slash-commands' | 'providers' | 'models' | 'conversations' | 'accounts' | 'chat-settings' | 'send-mode' | 'gateway' | 'hosted' | 'hosted-plan';

/** One thing a conversation can run on: a vendor harness, ClikDeploy
 * Gateway, or ClikCode Local. `id` is what `choose` takes back. */
export interface IdeProvider {
  id: string;
  kind: 'harness' | 'gateway' | 'clikcode-local';
  name: string;
  installed: boolean;
  version?: string;
  /** `auto`: choosing it installs it; `manual`: the user installs it. */
  install: 'ready' | 'auto' | 'manual';
  integration?: string;
  /** A ready account, a credential the vendor keeps on disk, or a Gateway key. */
  signedIn: boolean;
  /** The one status (session/provider-status.ts): `signedIn` also counts a ready account whose credential is gone, this does not.
   * Absent from a bridge before it; the Gateway and ClikCode Local are `ready` or `not-signed-in` (the Gateway key). */
  status?: 'ready' | 'not-installed' | 'not-signed-in';
  /** Runs only through the macOS legacy shim (`claude` on a Mac older than its build). Still `ready` when signed in. */
  compat?: true;
  current: boolean;
  /** Whether it has a model list to choose from. */
  choosesModel: boolean;
}

/** How the chat's model reads beside its provider (`big-pickle` for
 * OpenCode's `opencode/big-pickle`), for the model it names: the session's
 * reported model, else its chosen one. Display only; ids stay as they are. */
export interface IdeModelLabel { model: string; label: string }

export interface IdeModel {
  id: string;
  /** How the model reads beside its provider; `id` is what is sent. */
  label: string;
  detail?: string;
  /** The heading it is listed under (its maker), when the list is grouped. */
  group?: string;
  current: boolean;
  /** Listed but not choosable here, and why (a local model that does not fit). */
  unavailable?: string;
}

/** A Gateway agent private to the connected account (`GET /v1/agents`). */
interface IdeAgent {
  id: string;
  name: string;
  detail?: string;
  /** Selected for this chat: its turns run as this agent. */
  current: boolean;
}

export interface IdeModels {
  provider: string;
  models: IdeModel[];
  /** The Gateway only: the account's agents, listed before its models. Never
   * cached by the editor across accounts; the bridge asks with the current key. */
  agents?: IdeAgent[];
  /** Why the agent roster could not be read; the models still list. */
  agentsError?: string;
  /** The terminal offers "Enter a model ID…" here. */
  custom: boolean;
  error?: string;
  /** The Gateway only: this chat runs a model on this computer (hosted AI, revision 9). Its name, for the Hosted AI row. */
  onThisComputer?: string;
}

export interface IdeConversation {
  id: string;
  title: string;
  /** The machine that owns the chat resolves relative paths in this workspace. */
  workspace?: string;
  /** Not drawn on the row; the history menu's search still matches it. */
  provider?: string;
  updatedAt: string;
  messages: number;
  /** First words of the last thing the user asked, for the list. */
  preview?: string;
  activity?: 'working' | 'idle';
  /** Which workers run could not be read: whether it is working or idle is not known. */
  liveness?: 'unknown';
  /** The generating turn, when `working`: what the row's state is read from
   * (conversationState). Absent from a bridge before this field. */
  turn?: TurnFacts;
  /** An approval in it is waiting on the user. */
  needsYou?: boolean;
  /** A turn parked until the quota resets: when it sends again. */
  resumeAt?: string;
  /** Where the terminal board lists it: Working (generating), Recent (last
   * 24 hours), Older. Absent from a bridge before this field. */
  section?: ConversationSection;
  /** Sent only by a bridge from before moved chats were left out of the list:
   * a chat that went on on another machine (named so). Such a row is not
   * listed (listedChats): the chat is listed where it is live. */
  movedTo?: string;
  current: boolean;
}

interface IdeUsageWindow { name: string; usedPct: number; resetsAt?: string }

export interface IdeAccount {
  id: string;
  provider: string;
  /** The harness that signs it in. */
  harness?: string;
  providerName: string;
  label: string;
  status: 'ready' | 'needs_login' | 'offline';
  /** `sign-in`: never signed in (the provider's first account, made when
   *  it was chosen); `reauth`: signed out since. */
  problem?: 'verify' | 'sign-in' | 'reauth' | 'out-of-usage';
  /** With 'out-of-usage': when it is back, where something says (accountBackAt). */
  backAt?: string;
  current: boolean;
  usage?: { label?: string; windows: IdeUsageWindow[] };
  actions: Array<'reauthenticate' | 'disconnect' | 'remove' | 'verified'>;
}

export interface IdeAccounts {
  accounts: IdeAccount[];
  /** Harnesses an account can be added to, by `choose add-account`. */
  addable: Array<{ provider: string; name: string }>;
  /** The provider this chat runs on, as the bridge reads it now: what the
   * account menu titles, lists and adds to. The panel's own copy can lag a
   * switch, and a menu built from both once added a Grok account under a
   * Copilot title. Absent on the Gateway and ClikCode Local. */
  chat?: { provider: string; name: string };
}

export interface IdeChatSettings {
  effort?: { current?: string; choices: string[] };
  permissions?: { current: string; choices: string[] };
  plan?: boolean;
  /** The chat's roles (session/roles.ts), and every role there is. */
  roles?: { current: string[]; choices: string[] };
  fast?: boolean;
  /** `/send`: what a message typed mid-turn does, in every chat. */
  send?: 'steer' | 'queue';
}

export interface IdeGateway {
  connected: boolean;
  apiUrl: string;
  credit?: { unlimited: boolean; balanceUsd?: number; allowed?: boolean; autoTopUp?: boolean };
  error?: string;
}

export type IdeChoice =
  /** Move this chat onto a provider (in place, history and all),
   * then optionally a model on it. */
  | { kind: 'provider'; provider: string; model?: string }
  | { kind: 'model'; model: string }
  /** Run this Gateway chat as one of the account's agents; null for none. */
  | { kind: 'agent'; agent: string | null }
  | { kind: 'effort'; value: string }
  | { kind: 'permissions'; value: string }
  | { kind: 'plan'; on: boolean }
  /** `/roles`: the chat's roles (session/roles.ts), all of them; none makes it a regular chat again. */
  | { kind: 'roles'; roles: string[] }
  /** ClikDeploy Gateway: served by the fastest provider instead of the cheapest. */
  | { kind: 'fast'; on: boolean }
  /** `/send`: what a message typed mid-turn does, in every chat (one global setting). */
  | { kind: 'send'; mode: 'steer' | 'queue' }
  | { kind: 'account'; accountId: string }
  | { kind: 'add-account'; provider: string }
  | { kind: 'account-action'; accountId: string; action: 'reauthenticate' | 'disconnect' | 'remove' | 'verified' }
  /** Fork and archive are slash commands (/fork, /archive). */
  | { kind: 'conversation'; sessionId: string; action: 'rename' | 'delete'; name?: string }
  /** A Stripe checkout page for Gateway credit: `data.url`. */
  | { kind: 'gateway-credit' }
  /** Hosted AI (revision 9): start this model where its row says -- download it for this computer, or deploy it on
   * ClikDeploy -- and move the chat onto it. The editor asks `hosted-plan` first and shows the size or price. */
  | { kind: 'hosted'; row: HostedRow }
  /** The sign-in a `hosted` answer offered (`signIn`), run on the chat's sign-in screen. */
  | { kind: 'hosted-sign-in'; signIn: HostedSignIn };

/** The context gauge as numbers (tui/render/context-gauge.ts contextGaugeInfo). `limit`/`pct` absent when no limit is known. */
export interface IdeContext { used: number; limit?: number; pct?: number; model?: string }

export type IdeEvent =
  /** `protocol` is IDE_PROTOCOL.version (protocol-version.ts); a ClikCode
   * from before it sends none. `revision` is IDE_PROTOCOL.revision: which
   * additive requests it understands (absent: 1). */
  | { type: 'ready'; version: string; protocol?: number; revision?: number; build?: string; pid: number }
  /** The conversation shown, from the state file: on open, on a switch, and
   * after anything that changed it outside a turn. `messagesFrom` (the
   * `session-delta` feature): `session.messages` is only the messages from
   * that index on; the editor keeps the first `messagesFrom` it holds. */
  | { type: 'session'; session: HarnessSession; account?: string; modelLabel?: IdeModelLabel; providerId?: string; providerName?: string; messagesFrom?: number;
      /** The context gauge as numbers (the same reading as the terminal's `41k/100k`): tokens held, the limit it is measured against, its percent, the model. */
      context?: IdeContext;
      /** The account usage label as data, as last read (a `usage` event follows each change). */
      usage?: IdeUsageInfo }
  /** `level`: how a `note` event reads (red, yellow or plain in the terminal),
   * so the editor need not parse the colour back out of its text.
   * `messagesFrom`: as on `session`, for a `snapshot`'s session. */
  | { type: 'worker'; sessionId: string; event: WorkerEvent; level?: 'info' | 'warning' | 'error'; messagesFrom?: number }
  /** This client submitted a turn; `prompt` is what to show as the user's
   * message until the worker's snapshot carries it (absent for synthetic
   * prompts such as /review). */
  | { type: 'turn-start'; sessionId: string; prompt?: string; queuedTurnId?: string; submissionId?: string }
  /** The requested line has finished, including any turn or picker it opened. */
  | { type: 'send-complete'; id: string }
  /** Work outside a turn the user is waiting on (a picker's lookups, a local
   * model loading); undefined label when it is over. */
  | { type: 'busy'; label?: string }
  | { type: 'notice'; message: string; level: 'info' | 'warning' | 'error' }
  | { type: 'panel'; title: string; body: string }
  /** A command's structured result, as `--json` would print it. `formatted`
   * is what the terminal would show for it (plain text, titled), absent for a
   * payload with nothing for a person to read and from an older bridge. */
  | { type: 'output'; payload: Record<string, unknown>; formatted?: { title: string; body: string } }
  | { type: 'restore-draft'; text: string }
  | { type: 'ui-request'; id: string; request: IdeUiRequest }
  | { type: 'ui-closed'; id: string }
  | { type: 'ui-update'; id: string; items: readonly IdePickItem[] }
  /** Run `clikcode ide-terminal <spec>` in a terminal; answer sign-in-result
   * when it exits. */
  | { type: 'sign-in'; id: string; name: string; spec: string; environment: Record<string, string> }
  /** A link sign-in running in the bridge: show the link and code, open the
   * link, and offer `sign-in-cancel`. Sent again if the code arrives later;
   * `done` when it is over, however it ended. `ask`: a key it takes
   * instead, offered as a row on the card (answered by `sign-in-answer`) --
   * the terminal's hint line under the link, never a sheet over it. With `done`, a worker-run sign-in's `outcome` (from its final
   * state) and, when `failed`, `reason`: a typed reason such as `signed-in-but-not-stored:keychain-unavailable`, never secrets. */
  | { type: 'sign-in-input-accepted'; id: string; inputId: string }
  | { type: 'sign-in-link'; id: string; name: string; url?: string; code?: string; done?: boolean; ask?: { prompt: string; secret?: boolean; inputId?: string };
      outcome?: 'signed-in' | 'failed' | 'cancelled'; reason?: string }
  /** A provider switch (`choose` kind `provider`) ended: the target's status as chosen (`ready`, `not-installed`, `not-signed-in`),
   * `compat` when `claude` runs through the macOS legacy shim, `signedIn` after the switch, and `outcome`. A signed-out target
   * signs in at once, on a `sign-in-link` card, before the chat moves; `sign-in-cancelled` / `sign-in-failed` mean it did NOT
   * move (still on its previous provider; `error` says why). Counts only -- never message text. */
  | { type: 'provider-switch'; sessionId: string; provider: string; name: string; status: 'ready' | 'not-installed' | 'not-signed-in'; compat?: true; signedIn: boolean; outcome: 'switched' | 'unchanged' | 'signed-in' | 'sign-in-cancelled' | 'sign-in-failed'; error?: string }
  | { type: 'open-file'; path: string }
  /** `chatCost`: this conversation's dollars so far (/usage's "This chat"), the total
   * of whatever was used, absent when no turn reported a cost. `sessionId`: the conversation the reading is for (additive; absent from an
   * older ClikCode) -- an editor drops one that is not for the chat it shows. */
  | { type: 'usage'; sessionId?: string; label?: string; reset?: string; next?: string; detail?: string; chatCost?: number; usage?: IdeUsageInfo; context?: IdeContext }
  /** The context gauge moved (a turn ended) on a window that is not polling usage; same shape as `session.context`. `sessionId` as on `usage`. */
  | { type: 'context'; sessionId?: string; context?: IdeContext }
  /** /copy: put this on the editor's clipboard (`copy` feature). */
  | { type: 'copy'; text: string }
  /** /search walking mentions (`search-walk` feature): show this one;
   * no `focus` when the walk is over. */
  | { type: 'search'; focus?: IdeSearchFocus }
  | { type: 'result'; requestId: string; ok: boolean; error?: string; data?: unknown }
  /** The conversation was left (/exit, /archive, /delete). */
  | { type: 'closed'; sessionId: string }
  /** Something a conversations list shows may have changed (a turn started
   * or ended, a worker exited): query it again. Sent while a list is open. */
  | { type: 'conversations-changed' }
  /** Revision 3. The bridge is leaving for a newer ClikCode build installed
   * since it started (bridge-retire.ts): it does so only while quiet, closes
   * the chat as on a disconnect, and exits. Not an error: start the bridge
   * again and re-open the same chat. A client from before this sees a close. */
  | { type: 'retiring'; reason: 'newer-build' };

/** What `ide-terminal` runs: one of a vendor's own interactive commands,
 * with a real terminal. Base64 JSON on the command line, so no shell ever
 * re-parses an argv the vendor published. */
export interface IdeTerminalSpec { command: string; mode: 'run'; argv: readonly string[] }

/** A machine's chats as listed: without any an older bridge still sends of
 * chats that moved on from it (`movedTo`) -- each chat is listed once, under
 * the machine where it is live. */
export function listedChats(chats: readonly IdeConversation[]): IdeConversation[] {
  return chats.filter((chat) => !chat.movedTo);
}

export function encodeTerminalSpec(spec: IdeTerminalSpec): string {
  return Buffer.from(JSON.stringify(spec), 'utf8').toString('base64url');
}

export function decodeTerminalSpec(encoded: string): IdeTerminalSpec {
  const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<IdeTerminalSpec>;
  if (typeof parsed.command !== 'string' || parsed.mode !== 'run' || !Array.isArray(parsed.argv)) {
    throw new Error('not an ide-terminal spec');
  }
  return { command: parsed.command, mode: parsed.mode, argv: parsed.argv.map(String) };
}

/** One `ide-bridge` process serving every chat of an editor window
 * (bridge-mux.ts): each chat speaks the protocol above unchanged, inside an
 * envelope naming it. Every bridge does this from revision 11; an older one
 * answers a plain `ready` unless asked, and is refused (protocol-version.ts). */
export type IdeHostRequest =
  /** A chat joins: it is answered by its own `ready`, inside the envelope. */
  | { type: 'chat-attach'; chat: string }
  /** `close` inside the envelope ends that chat only. */
  | { type: 'chat'; chat: string; request: IdeRequest }
  /** ClikCode Remote's connection, after host-ready: the machine connecting,
   * and how to reach it back (remote/peer.ts). A bridge before it ignores it. */
  | { type: 'host-peer'; machine: PeerMachine };

export type IdeHostEvent =
  /** First, instead of `ready`: this process serves chats. */
  | { type: 'host-ready'; version: string; protocol: number; revision: number; build?: string; pid: number;
    /** The git commit of the build (version.ts CLIKCODE_COMMIT), and this
     * ClikCode state's installation id: what ClikCode Remote compares and
     * dedupes machines by (src/remote). Absent from a bridge before them. */
    commit?: string; installationId?: string }
  | { type: 'chat'; chat: string; event: IdeEvent }
  /** The chat's `close` is done: it left its conversation. */
  | { type: 'chat-closed'; chat: string }
  /** Revision 3: the process is leaving for a newer build (the per-chat
   * `retiring` says why); every chat is closed and the process exits next.
   * Connect again, at once and without telling the user. */
  | { type: 'host-retiring'; reason: 'newer-build' };
