/** The data half of the slash registry: every command's name, group, description, handler key and availability rule. registry.ts
 * generates the palette, help, controls and routing from it. Pure: no I/O, no state. */
import type { AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessSession } from '../../session/model.js';
import { isClikCodeAgent, isGatewayService } from '../../session/route.js';
import { compactDescription } from '../../turn/compaction.js';
import { harnessSupportsEffort, harnessSupportsModelSelection } from '../../runtime/lazy-bridge.js';
import { sessionPermissionModes } from '../../session/options.js';

export type SlashGroup =
  | 'Common' | 'Conversation' | 'Workspace' | 'Provider' | 'Settings' | 'Sessions' | 'Info' | 'Tools' | 'Custom' | 'Switch harness';

/** Every handler a dispatcher must implement. `as const` so both handler
 * tables are typed `Record<SlashHandlerKey, …>` and a missing or extra handler
 * is a compile error as well as a parity-test failure. */
export const SLASH_HANDLER_KEYS = [
  'help', 'status', 'new', 'redraw', 'exit', 'stop', 'restart', 'compact', 'context', 'export', 'history', 'hindsight', 'copy', 'select', 'changes',
  'review', 'init', 'memory', 'diff', 'cwd', 'add-dir', 'mention',
  'provider', 'accounts', 'machine', 'login', 'logout', 'gateway',
  'model', 'hostedModels', 'effort', 'fast', 'role', 'roles', 'permissions', 'sandbox', 'computer', 'browsers', 'send', 'options', 'capabilities', 'settings',
  'sessions', 'resume', 'search', 'rename', 'fork', 'redo', 'archive', 'delete',
  'usage', 'doctor', 'agents', 'update',
] as const;
export type SlashHandlerKey = typeof SLASH_HANDLER_KEYS[number];

export interface SlashAvailability {
  available: boolean;
  reason?: string;
  /** What is MISSING, when supplying it would make the command available. A
   * caller that can ask for it should do that instead of refusing: the user
   * typed `/model`, so wanting to choose a model is not in doubt, and
   * "choose a provider first" is a smaller answer than the question. Absent
   * where the answer is a real limit -- a vendor with no model selector, a
   * gateway route whose policy is not the user's to set. */
  needs?: 'provider';
}

export interface SlashCommandEntry {
  /** Without the leading slash. */
  name: string;
  aliases: readonly string[];
  argHint?: string;
  description: string;
  group: SlashGroup;
  /** `args`, where known: a form of the command can need less (`/changes
   * <path>` reads every conversation's records, not this harness's).
   * `native`: the command names the agent advertised this session. */
  availability(
    session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined, args?: string, native?: readonly string[],
  ): SlashAvailability;
  handlerKey: SlashHandlerKey;
  /** `apply` means the ARGUMENT form of this command is a pure state write
   * that can run while a turn is streaming: no picker, no panel, nothing on
   * screen but the status line it is already reflected in. Those apply the
   * moment they are typed. Everything else waits for the turn to end, which
   * is the next moment it could run without taking the screen. */
  duringTurn?: 'apply';
}

const always = (): SlashAvailability => ({ available: true });
const GATEWAY_MANAGED = 'ClikDeploy Gateway selects this by platform policy; it applies only to local harnesses.';
const CLIKCODE_LOCAL_AGENT = "A model on this computer runs ClikCode's own agent; this applies only to vendor harnesses.";
const CLIKCODE_LOCAL_NO_EFFORT = 'A model on this computer runs with its own default reasoning; llama.cpp publishes no effort control to set.';
/** Vendor-harness commands: neither route that runs ClikCode's own agent has
 * a harness for them to reach. The reason names why for each route. */
const localOnly = (session: HarnessSession | undefined): SlashAvailability => {
  if (!isClikCodeAgent(session)) return { available: true };
  return { available: false, reason: isGatewayService(session) ? GATEWAY_MANAGED : CLIKCODE_LOCAL_AGENT };
};
/** A command ClikCode's own agent implements and a vendor runs itself: relayed
 * to a vendor that takes slash commands, not available for one that does not. */
const ownOrNative = (name: string) => (
  session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined, _args?: string, native: readonly string[] = [],
): SlashAvailability => {
  if (isClikCodeAgent(session)) return { available: true };
  if (!harness) return { available: false, reason: `Choose a provider before /${name}.`, needs: 'provider' };
  // Its own command of that name, where it takes slash commands or says it has one
  // (Grok's, Copilot's and Kilo's /review were refused here as not available).
  const has = harness.nativeSlashPassthrough || native.some((command) => command.replace(/^\//, '').toLowerCase() === name);
  return has ? { available: true } : { available: false, reason: `/${name} is not available for ${harness.displayName}.` };
};
/** ClikCode's own agent's settings: a vendor harness runs its own commands. */
const agentOnly = (session: HarnessSession | undefined): SlashAvailability => (isClikCodeAgent(session)
  ? { available: true }
  : { available: false, reason: "The sandbox applies to ClikCode's own agent (ClikDeploy Gateway, a model on this computer included); a vendor harness sandboxes its own commands." });
const needsHarness = (what: string) => (session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined): SlashAvailability => {
  const local = localOnly(session);
  if (!local.available) return local;
  return harness ? { available: true } : { available: false, reason: `Choose a provider before ${what}.`, needs: 'provider' };
};

/** A control the vendor does not expose: said as such, and nothing is sent in
 * its place. Applies only where a vendor harness runs the conversation. */
const notOffered = (
  what: string, base: SlashAvailability, harness: AiLocalHarnessDefinition | undefined,
  offered: (harness: AiLocalHarnessDefinition) => boolean, session?: HarnessSession,
): SlashAvailability => {
  if (!base.available || !harness || isClikCodeAgent(session)) return base;
  return offered(harness) ? base : { available: false, reason: `${what} are not available for ${harness.displayName}.`.replace('effort are', 'effort is') };
};

/** Governs what the agent may do to THIS machine, so it applies on both
 * routes. The gateway picks the model; it does not get to pick how much of
 * the user's filesystem an agent may touch without asking. */
const bothRoutes = (what: string) => (
  session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined,
): SlashAvailability => (isClikCodeAgent(session)
  ? { available: true }
  : harness ? { available: true } : { available: false, reason: `Choose a provider before ${what}.`, needs: 'provider' });

/** /changes lists ClikCode's agent's own snapshots, or the edits a vendor
 * harness reports with their diffs. A plain-text CLI reports none: its
 * output is prose, so there is nothing for ClikCode to list. `/changes
 * <path>` looks through every conversation's records, so it is always there. */
const recordedEditsAvailability = (session: HarnessSession | undefined, harness: AiLocalHarnessDefinition | undefined, args?: string): SlashAvailability => {
  if (isClikCodeAgent(session) || harness?.transport !== 'text-cli') return { available: true };
  if (args?.trim() && !/^\d+$/.test(args.trim())) return { available: true };
  return {
    available: false,
    reason: `${harness.displayName} runs as a plain-text CLI: its output reports no file edits ClikCode could record. Use /diff to see what changed and git to revert it.`,
  };
};

function entry(
  name: string, group: SlashGroup, description: string,
  extra: Partial<Pick<SlashCommandEntry, 'aliases' | 'argHint' | 'availability' | 'handlerKey' | 'duringTurn'>> = {},
): SlashCommandEntry {
  return {
    name, group, description, aliases: extra.aliases ?? [], availability: extra.availability ?? always,
    handlerKey: extra.handlerKey ?? name as SlashHandlerKey, ...(extra.argHint ? { argHint: extra.argHint } : {}),
    ...(extra.duringTurn ? { duringTurn: extra.duringTurn } : {}),
  };
}

/** Commands about the terminal itself -- its mouse, its screen, leaving it.
 * An editor client neither lists nor runs them. */
export const TERMINAL_ONLY_COMMANDS: ReadonlySet<string> = new Set(['select', 'redraw', 'exit', 'restart']);

export const SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  entry('new', 'Conversation', 'start a fresh conversation (the current one stays resumable)', { aliases: ['clear', 'reset'], argHint: '[first message]' }),
  // The description names the threshold as it stands (turn/compaction.ts).
  Object.defineProperty(entry('compact', 'Conversation', '', { argHint: '[auto|off|tokens]' }), 'description', { get: compactDescription, enumerable: true }),
  entry('history', 'Conversation', 'show this conversation'),
  entry('hindsight', 'Conversation', 'this conversation by topic, with the files each changed; numbered as /fork and /redo take them'),
  entry('copy', 'Conversation', 'copy the last answer'),
  entry('export', 'Conversation', 'write the transcript as markdown', { argHint: '[path]' }),
  entry('changes', 'Conversation', "each turn's file edits; N shows that turn's diff; a path lists the conversations that edited it", { argHint: '[N|path]', availability: recordedEditsAvailability }),
  entry('select', 'Conversation', "hand the mouse to the terminal's own selection (drag-to-copy works without it)"),
  entry('redraw', 'Conversation', 'repaint the screen'),
  entry('exit', 'Conversation', 'save and leave', { aliases: ['quit'] }),
  entry('stop', 'Conversation', 'end this chat\'s turn and the servers and background commands it started (Esc and Ctrl+C leave them running)'),
  entry('restart', 'Info', 'switch this window to the newest installed ClikCode; the chat stays and what is running keeps running'),

  entry('review', 'Workspace', 'review uncommitted changes (the provider\'s own /review where it has one)', { argHint: '[focus]', availability: ownOrNative('review') }),
  entry('init', 'Workspace', "create or improve the agent instructions file (the provider's own /init where it has one)", { availability: ownOrNative('init') }),
  entry('memory', 'Workspace', "show the harness's memory file; `edit` opens $EDITOR", { argHint: '[edit]' }),
  entry('diff', 'Workspace', 'changes against HEAD, staged included, plus untracked files'),
  entry('cwd', 'Workspace', 'show or change the working directory', { argHint: '[dir]' }),
  entry('add-dir', 'Workspace', 'give the harness another writable directory', { argHint: '<dir>', availability: bothRoutes('adding directories') }),
  entry('mention', 'Workspace', 'attach a file to the next request; alone, lists what is attached', { argHint: '[path|clear]' }),

  entry('provider', 'Provider', 'choose a provider', { aliases: ['switch'] }),
  entry('account', 'Provider', 'switch, add or remove accounts', { aliases: ['accounts'], handlerKey: 'accounts', argHint: '[label|login|add|remove …]', duringTurn: 'apply' }),
  entry('machine', 'Provider', 'the machine this chat runs on: move it, add one (Tailscale or SSH), or Tab to update or remove one'),
  entry('login', 'Provider', 'sign in to the current provider', { availability: needsHarness('signing in') }),
  entry('logout', 'Provider', 'sign the current account out', { availability: needsHarness('signing out') }),
  entry('gateway', 'Provider', 'route this conversation through ClikDeploy Gateway'),

  entry('model', 'Settings', 'choose or set a model', {
    argHint: '[name]',
    duringTurn: 'apply',
    availability: (session, harness) => {
      // The Gateway publishes its own list; the user chooses from it.
      if (isGatewayService(session)) return { available: true };
      // ClikCode Local's models are its engine's catalog, not a harness's.
      if (session?.route === 'clikcode-local') return { available: true };
      const base = needsHarness('choosing a model')(session, harness);
      if (!base.available) return base;
      return harnessSupportsModelSelection(harness!) ? { available: true } : { available: false, reason: `${harness!.displayName} does not publish a model selector.` };
    },
  }),
  entry('hosted', 'Settings', 'hosted AI: run a model on this computer or on a ClikDeploy GPU', {
    handlerKey: 'hostedModels', argHint: 'ai',
    // Any chat that runs ClikCode's own agent: a model on this computer is hosted AI under the Gateway, so a chat that chose one
    // keeps this command -- it is how the next hosted model is chosen. A vendor harness's chat has to choose the Gateway first.
    availability: (session) => isClikCodeAgent(session)
      ? { available: true }
      : { available: false, reason: 'Hosted AI runs on ClikDeploy Gateway: choose it with /provider first.' },
  }),
  entry('effort', 'Settings', 'reasoning level', {
    argHint: '[level]', duringTurn: 'apply',
    availability: (session, harness) => (session?.route === 'clikcode-local'
      ? { available: false, reason: CLIKCODE_LOCAL_NO_EFFORT }
      // The Gateway takes a reasoning level with every step.
      : isGatewayService(session) ? { available: true }
        : notOffered('Reasoning effort', needsHarness('setting effort')(session, harness), harness, harnessSupportsEffort)),
  }),
  entry('fast', 'Settings', 'serve from the fastest provider instead of the cheapest', {
    argHint: '[on|off]', duringTurn: 'apply',
    availability: (session) => (isGatewayService(session)
      ? { available: true }
      : { available: false, reason: 'Speed is a ClikDeploy Gateway choice: it picks among the providers of one model.' }),
  }),
  entry('role', 'Settings', 'toggle Orchestrator for this chat; Enter switches it on or off', { argHint: '[on|off]', duringTurn: 'apply' }),
  entry('roles', 'Settings', 'view or set this chat’s roles', { argHint: '[none | <role>[,<role>] | +<role> | -<role>]', duringTurn: 'apply' }),
  entry('permissions', 'Settings', 'approval behavior', {
    aliases: ['permission'], argHint: '[ask|bypass|auto]', duringTurn: 'apply',
    availability: (session, harness) => notOffered('Permission modes', bothRoutes('setting permissions')(session, harness), harness,
      (found) => sessionPermissionModes(session ?? { route: 'local' }, found).length > 0, session),
  }),
  entry('sandbox', 'Settings', "whether the agent's shell commands write only the workspace, temp and caches (on by default)", { argHint: '[on|off]', availability: agentOnly, duringTurn: 'apply' }),
  entry('computer', 'Settings', 'let the agent use this computer’s browser and desktop', { argHint: '[on|off|inspect|logins|login [url] [--new]]', duringTurn: 'apply' }),
  entry('browsers', 'Tools', 'every tab ClikCode’s browser has open: who holds it, what waits on you; watch, front or close one; notices from background programs', { argHint: '[watch|front|close <n> | dismiss <key>]', duringTurn: 'apply' }),
  entry('send', 'Settings', 'messages typed mid-turn: steer into the turn, or queue for after it', { argHint: '[steer|queue]', duringTurn: 'apply' }),
  entry('options', 'Settings', 'provider-specific modes and controls', { availability: needsHarness('setting options') }),
  entry('capabilities', 'Settings', 'what the selected provider supports'),
  entry('settings', 'Settings', 'configure this workspace', { argHint: '[tools|model|effort|permissions|option|global|provider …]' }),

  entry('sessions', 'Sessions', 'manage conversations', { argHint: '[list|show|open|close <id>]' }),
  entry('resume', 'Sessions', 'resume another conversation'),
  entry('search', 'Sessions', 'open the conversation that mentions something most, at each mention', { argHint: '<words>' }),
  entry('rename', 'Sessions', 'name this conversation', { argHint: '[name]' }),
  entry('fork', 'Sessions', 'branch this conversation, or only through message N', { argHint: '[@N] [name]' }),
  entry('redo', 'Conversation', 'go back to before one of your prompts and send it again, edited or not; its edits and later ones are put back unless "keep"', { argHint: '[@N] [keep]' }),
  entry('archive', 'Sessions', 'archive this conversation'),
  entry('delete', 'Sessions', 'delete this conversation', { argHint: '[confirm]' }),

  entry('status', 'Info', 'current configuration'),
  entry('context', 'Info', 'context window and token usage reported by the harness'),
  entry('usage', 'Info', 'quota, tokens, and cost for this provider; all accounts; or tokens per hour/day/week/month/year with and without context auto-tune', { aliases: ['cost'], argHint: '[all|hour|day|week|month|year [N]]' }),
  entry('agents', 'Tools', 'background agents: list, view recorded work, or stop one', { argHint: '[view [id]|stop <id>|stop all] [confirm]', duringTurn: 'apply' }),
  entry('doctor', 'Info', 'check installed harnesses and accounts'),
  entry('update', 'Info', "update ClikCode on the machine this chat runs on (to GitHub main, or a commit for a ClikCode Remote install), or a provider's CLI by its own update command: /update codex, /update claude code, /update all", { argHint: '[harness|all|commit]' }),
  entry('help', 'Info', 'all commands'),
];
