/** A line typed between turns, decided once for every client.
 *
 * The terminal loop (commands/ai/interactive.ts) and the editor bridge
 * (ide/bridge.ts) route a line the same way: a file to attach, a message, a
 * vendor command, a handoff, or one of ClikCode's commands -- most of which
 * open a picker. What differs is only the screen, and that is the host: where
 * a panel goes, how a wait shows, how a file is edited, how a vendor's own
 * manager gets a terminal. The handler table is here, once.
 *
 * `!<command>` lines are not routed here: each client runs them its own way
 * (runShellLine, in tui/slash/handlers.ts). */
import { replaceWindowBuild } from '../../commands/ai/interactive/build-replace.js';
import { quiet } from '../../runtime/lifecycle-log.js';
import { existsSync } from 'node:fs';
import type Conf from 'conf';
import type { AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessPrompter } from '../../harness/prompter.js';
import type { HarnessSession, HarnessState } from '../../session/model.js';
import { readState } from '../../session/state/read.js';
import { writeState } from '../../session/state/write.js';
import { isClikCodeAgent } from '../../session/route.js';
import { chatNamed } from '../../session/options.js';
import { embeddedImagePaths, expandHomePath, queueAttachment, resolveStandaloneAttachment } from '../../session/attachments.js';
import { compactPath } from '../../harness/protocol/labels.js';
import { turnEnvironment } from '../../turn/turn-environment.js';
import { localHarnessCapabilityManifest, localHarnessForCommand, localHarnessForProvider } from '../../runtime/lazy-bridge.js';
import { aiSessionLeave } from '../../commands/ai/sessions.js';
import { moveToProvider, newConversation } from '../../commands/ai/conversations.js';
import { aiHarnessSelect } from '../../commands/ai/harness.js';
import { chooseOption } from '../pickers/choose.js';
import { interactiveEnginePicker } from '../pickers/engine.js';
import { selectProviderConversation } from '../pickers/conversation.js';
import { addAccountForHarness, interactiveAccountPicker, manageAccountAction, useAddedAccount } from '../pickers/account.js';
import { interactiveHostedPicker, interactiveModelPicker } from '../pickers/model.js';
import { interactiveEffortPicker } from '../pickers/effort.js';
import { interactivePermissionPicker } from '../pickers/permissions.js';
import { interactiveHarnessOptionPicker } from '../pickers/options.js';
import { interactiveToolsPicker } from '../pickers/tools.js';
import { interactiveSettingsPicker } from '../pickers/settings.js';
import { doctorSummary } from '../doctor-summary.js';
import { parseCommitArgument, updateThisMachine } from '../../remote/self-update.js';
import { harnessNamed, updateHarnessCommand } from '../../harness/transport/native/update-command.js';
import { localMachineName } from '../../remote/board-rows.js';
import { emitHarnessOutput } from '../../harness/output.js';
import { sendModeOf, SEND_MODE_DETAIL, SEND_MODES } from '../../turn/send-mode.js';
import { aiSessionCommand, lastAnswer, slashRouteTurn } from './handlers.js';
import { copyToClipboard } from '../../session/attachments.js';
import { parseSlashInput, routeSlashInput, type SlashAvailability, type SlashHandlerKey, type SlashRoute } from './registry.js';
import { loginMcpServer, mcpServersText, mcpSignInUiFor } from '../../commands/mcp.js';
import { forgetMcpOAuth } from '../../agent/mcp/oauth.js';
import { stripAnsi } from '../render/width.js';
import { stateDirectory } from '../../session/store/paths.js';
import { sessionHarness, slashRouteContextFor } from './context.js';
import { enqueueCommandLine } from './queue.js';
import { impliedHarnessCommand } from './infer-provider.js';
import { capabilitiesText } from './capabilities-text.js';
import { forkPoint, forkPointOptions, userMessageIndexes } from './fork-at.js';
import { sessionTranscriptMessages } from '../../turn/checkpoint.js';
import { compactConversation } from './compact.js';
import { searchConversations } from '../../search/engine.js';
import { searchResultsText } from '../../search/navigate.js';
import { exportTranscript } from './export-transcript.js';
import { changesPath, fileTurnRows, isChangesPath, noFileTurns } from './file-changes.js';
import { initPrompt, readMemoryFile, reviewPrompt } from './memory.js';
import { nativeManagerListing } from './native-manager.js';
import type { InteractiveSlashHandlerKey, InteractiveSlashOutcome } from './interactive-keys.js';

type CommandRoute = Extract<SlashRoute, { kind: 'command' }>;

/** The screen a line is dispatched for. */
export interface SlashHost {
  readonly config: Conf;
  /** Answers every picker and question. Its optional `notice` confirms a
   * setting typed with its value ("Model set to …"). */
  readonly prompter: HarnessPrompter;
  /** Whether a picker can be shown at all (a terminal without an alternate
   * screen cannot). Without one, a command that needs a provider says so. */
  readonly canPick: boolean;
  /** A message with no provider chosen yet: choosing one comes first. */
  readonly pickProviderBeforeSending?: boolean;
  /** A titled panel. `kind` and `plain` are the record a client that draws
   * none emits instead. */
  panel(kind: string, title: string, body: string, plain: string): void;
  withBusy<T>(label: string, work: () => Promise<T>): Promise<T>;
  /** A one-line question ("Conversation name"). Undefined: Esc cancelled
   * it, and the command does nothing. */
  ask(label: string): Promise<string | undefined>;
  redraw(id: string): Promise<void>;
  /** A synthetic turn (/compact), with this client's waiting UI. */
  runTurn(targetId: string, prompt: string): Promise<void>;
  /** /resume and /sessions without a name. */
  openConversationPicker(id: string): Promise<InteractiveSlashOutcome>;
  /** /search <words> where the conversation can be walked mention by
   * mention. Absent: the results are listed in a panel. */
  browseSearch?(query: string): Promise<InteractiveSlashOutcome>;
  /** /changes <path>: open the chosen turn's conversation at its prompt,
   * the others a key away (search-browse.ts walkTurns). Absent: the chosen
   * conversation opens at its end. */
  walkTurns?(turns: readonly { sessionId: string; turnsAgo: number }[], start: number): Promise<InteractiveSlashOutcome>;
  /** `/memory edit`. */
  editFile(path: string, cwd: string): Promise<void>;
  /** A vendor's own manager (an argv it runs interactively), given a
   * terminal. Absent: the client has none to give. */
  runManager?(harness: AiLocalHarnessDefinition, label: string, argv: readonly string[], environment: Readonly<Record<string, string>>): Promise<void>;
  /** Written by /export. */
  exported?(path: string): void;
  /** A file attached by naming it: the attachments now queued. */
  attached?(attachments: readonly string[]): void;
  /** /machine: move the chat to another machine (remote/move-terminal.ts).
   * Absent: this client chooses the machine another way (the editor's chip). */
  moveToMachine?(id: string): Promise<InteractiveSlashOutcome>;
  /** A progress line in the chat (each step of a machine's install, of
   * /update). Absent: the prompter's activity line, else an output record. */
  line?(text: string): void;
  /** The client's own answer to a command, before the shared handlers: a
   * command it replaced, or its own list. Undefined to carry on. */
  intercept?(route: CommandRoute, session: HarnessSession, harness: AiLocalHarnessDefinition | undefined): Promise<InteractiveSlashOutcome | undefined> | InteractiveSlashOutcome | undefined;
}

type ManagerSpec = { label: string; listArgv?: readonly string[]; manageArgv?: readonly string[] };

function sessionAccount(state: HarnessState, session: HarnessSession) {
  return session.accountId ? state.accounts.find((item) => item.id === session.accountId) : undefined;
}

async function hasHarness(id: string): Promise<boolean> {
  const session = (await readState({ transcripts: [] })).sessions.find((item) => item.id === id);
  return Boolean(session && (session.nativeHarness || isClikCodeAgent(session)));
}

/** `/mcp`, `/mcp login <name>`, `/mcp logout <name>`. A sign-in runs only
 * here, because the user typed it: a turn never starts one (agent/mcp/oauth.ts). */
async function agentMcpCommand(host: SlashHost, words: readonly string[]): Promise<InteractiveSlashOutcome> {
  const [action, name] = words;
  if ((action === 'login' || action === 'logout') && !name) throw new Error(`Usage: /mcp ${action} <name>`);
  if (action === 'logout') {
    await forgetMcpOAuth(stateDirectory(), name!);
    return {};
  }
  if (action === 'login') {
    const screen = host.prompter.signInScreen?.(name!);
    if (!screen) throw new Error(`Sign in from a terminal: clikcode mcp login ${name}`);
    try {
      await loginMcpServer(name!, mcpSignInUiFor(screen));
    } catch (error) {
      if (screen.signal.aborted) return {};
      throw error;
    } finally { screen.stop(); }
    return {};
  }
  if (action) throw new Error('Usage: /mcp [login|logout <name>]');
  const text = await host.withBusy('checking MCP servers…', () => mcpServersText());
  host.panel('mcp', 'MCP servers', text, `MCP servers\n\n${stripAnsi(text)}`);
  return {};
}

/** Route one line on conversation `id`. A line taken from the queue as a
 * command (`fromQueuedCommand`) is never handed back to the queue. */
export async function dispatchLine(host: SlashHost, id: string, line: string, options: { fromQueuedCommand?: boolean } = {}): Promise<InteractiveSlashOutcome> {
  const rl = host.prompter;
  const viaHeadless = async (text: string): Promise<InteractiveSlashOutcome> => {
    const resulting = await aiSessionCommand(id, text);
    return resulting !== id ? { id: resulting } : {};
  };
  const state = await readState({ transcripts: [id] });
  const session = state.sessions.find((item) => item.id === id);
  if (!session) throw new Error(`AI session "${id}" was not found`);
  const workspace = session.workspace ?? process.cwd();
  const attachment = await resolveStandaloneAttachment(line, workspace);
  if (attachment) {
    await queueAttachment(session, attachment);
    session.updatedAt = new Date().toISOString();
    await writeState(state);
    host.attached?.(session.attachments ?? []);
    return {};
  }
  const harness = sessionHarness(session);
  // `/etc/hosts explain this` is a request about a file, not a command.
  const route = routeSlashInput(line, slashRouteContextFor(session, harness, (path) => existsSync(expandHomePath(path))));
  if (route.kind === 'prompt') {
    // An image named in the message goes with the message.
    const images = await embeddedImagePaths(route.prompt, workspace);
    if (images.length) {
      for (const image of images) await queueAttachment(session, image).catch(quiet('tui/slash/dispatch'));
      await writeState(state);
    }
    if (host.pickProviderBeforeSending && !session.nativeHarness && !isClikCodeAgent(session)) {
      const chosen = await interactiveEnginePicker(host.config, rl, id) ?? id;
      return { id: chosen, ...(await hasHarness(chosen) ? { prompt: route.prompt, echo: true } : { notice: 'Choose a provider to send this.' }) };
    }
    return { prompt: route.prompt, echo: true };
  }
  // `/mcp` on ClikCode's own agent: its MCP servers and their sign-ins. On a
  // vendor harness /mcp is that harness's own manager (below).
  if (isClikCodeAgent(session) && (route.kind === 'unknown' ? route.head : route.kind === 'manager' ? route.name : undefined) === 'mcp') {
    return agentMcpCommand(host, parseSlashInput(line)?.words ?? []);
  }
  if (route.kind === 'native' || route.kind === 'custom' || route.kind === 'unknown') {
    return slashRouteTurn(route, session, harness) ?? {};
  }
  if (route.kind === 'harness') {
    // `/<harness> [request]`: the conversation moves there, and the request
    // runs there.
    await moveToProvider(id, route.command, { background: true });
    return route.args ? { prompt: route.args, echo: true } : {};
  }
  if (route.kind === 'manager') {
    const manager = harness ? (localHarnessCapabilityManifest(harness).managers as Record<string, ManagerSpec | undefined> | undefined)?.[route.name] : undefined;
    if (!harness || !manager) throw new Error('Choose a provider first.');
    if (manager.listArgv) {
      const listing = await host.withBusy(`loading ${manager.label}…`, () => nativeManagerListing(state, session, route.name));
      host.panel(route.name, listing.label, listing.text, `${listing.label}\n\n${listing.text}`);
    } else if (manager.manageArgv && host.runManager) {
      await host.runManager(harness, manager.label, manager.manageArgv, turnEnvironment(harness, sessionAccount(state, session)));
    } else throw new Error(`${harness.displayName} requires an interactive terminal for ${manager.label}.`);
    return {};
  }
  const intercepted = await host.intercept?.(route, session, harness);
  if (intercepted) return intercepted;
  // Availability is decided BEFORE any picker opens, so `/model` on a
  // harness without a model selector says so instead of offering a list.
  const availability: SlashAvailability = route.entry.availability(session, harness, route.args, slashRouteContextFor(session, harness).nativeCommands);
  // The one refusal worth turning into a question: the command needs a
  // provider and none is chosen. The command is queued on the chat the
  // picker produced (choosing a provider can branch it) rather than run on
  // the stale copy read above.
  if (!availability.available && availability.needs === 'provider' && !options.fromQueuedCommand) {
    const commandLine = `/${route.entry.name}${route.args ? ` ${route.args}` : ''}`;
    // Derived before asked: `/model claude-opus-5` has already named its
    // provider if exactly one configured account publishes that model.
    const implied = impliedHarnessCommand(route, state.accounts, localHarnessForProvider);
    if (implied) {
      await aiHarnessSelect(implied, id);
      await enqueueCommandLine(id, commandLine);
      return {};
    }
    if (!host.canPick) throw new Error(availability.reason ?? `/${route.entry.name} is not available here.`);
    const chosen = await interactiveEnginePicker(host.config, rl, id) ?? id;
    if (await hasHarness(chosen)) await enqueueCommandLine(chosen, commandLine);
    return { id: chosen };
  }
  if (!availability.available) throw new Error(availability.reason ?? `/${route.entry.name} is not available here.`);
  const text = `/${route.entry.name}${route.args ? ` ${route.args}` : ''}`;
  const { args } = route;
  const progressLine = (panel: string) => (line: string): void => {
    if (host.line) host.line(line);
    else if (rl.activity) rl.activity(line);
    else emitHarnessOutput({ panel, text: line });
  };
  const handlers: Record<InteractiveSlashHandlerKey, () => Promise<InteractiveSlashOutcome | void>> = {
    exit: async () => { await aiSessionLeave(id); return { exit: true }; },
    restart: async () => {
      const leaving = replaceWindowBuild();
      if (!leaving) return { notice: 'This window already runs the newest ClikCode.' };
      await leaving;
      return { exit: true };
    },
    new: async () => ({ id: await newConversation(id), ...(args ? { prompt: args, echo: true } : {}) }),
    redraw: () => host.redraw(id),
    provider: async () => ({ id: await interactiveEnginePicker(host.config, rl, id) ?? id }),
    // This conversation, moved to the Gateway in place -- as choosing it in
    // /provider does, history and all. (Headless, only a fresh one can be.)
    gateway: async () => ({ id: await selectProviderConversation(host.config, rl, id, '__gateway__') }),
    accounts: async () => {
      // `/accounts login <harness>` and `/accounts add <harness>` sign in with
      // a terminal handed over, the same as + Add account.
      const [action, name] = args.split(/\s+/);
      const target = (action === 'login' || action === 'add') && name ? localHarnessForCommand(name.toLowerCase()) : undefined;
      if (target) {
        const added = await addAccountForHarness(rl, target);
        if (added && target.provider === session.provider) await useAddedAccount(id, target, added);
        return {};
      }
      return args ? viaHeadless(text) : { id: await interactiveAccountPicker(rl, id) ?? id };
    },
    model: async () => {
      if (!args) return interactiveModelPicker(rl, id);
      return viaHeadless(text);
    },
    hostedModels: async () => {
      if (args && args.toLowerCase() !== 'ai') throw new Error('Usage: /hosted ai');
      return interactiveHostedPicker(rl, id);
    },
    effort: async () => args ? viaHeadless(text) : interactiveEffortPicker(rl, id),
    permissions: async () => args ? viaHeadless(text) : interactivePermissionPicker(rl, id),
    sandbox: async () => viaHeadless(text),
    computer: async () => viaHeadless(text),
    browsers: async () => viaHeadless(text),
    send: async () => {
      if (args) return viaHeadless(text);
      // Two rows, the current one marked: what a message typed while a turn
      // runs does from now on, in every conversation.
      const current = sendModeOf(state.globalSettings);
      const chosen = await chooseOption(rl, 'Messages typed mid-turn', SEND_MODES.map((mode) => ({
        label: mode[0]!.toUpperCase() + mode.slice(1), detail: `${mode === current ? '· current ' : ''}· ${SEND_MODE_DETAIL[mode]}`, value: mode,
      })), undefined, { startAt: current });
      if (!chosen) return {};
      await viaHeadless(`/send ${chosen}`);
      return {};
    },
    // Said in the TUI too, where the `copied` panel is a confirmation it
    // drops: over SSH (OSC 52) nothing else shows it happened.
    copy: async () => {
      await copyToClipboard(lastAnswer(session));
      return {};
    },
    options: async () => interactiveHarnessOptionPicker(rl, id),
    capabilities: async () => {
      const [title = 'Capabilities', ...rest] = capabilitiesText(session).split('\n');
      host.panel('capabilities', title, rest.join('\n'), [title, ...rest].join('\n'));
    },
    settings: async () => {
      // `/settings tools`: straight to Tools & integrations (MCP servers, skills, agents).
      if (args.trim().toLowerCase() === 'tools') {
        if (!harness) throw new Error('Choose a provider first: tools and MCP servers belong to a harness.');
        await interactiveToolsPicker(rl, id, harness);
        return {};
      }
      return args ? viaHeadless(text) : { id: await interactiveSettingsPicker(host.config, rl, id) ?? id };
    },
    sessions: async () => (args ? viaHeadless(text) : host.openConversationPicker(id)),
    // Resume reopens the chosen conversation at its source: its account,
    // harness and native session. `/resume <name>` goes straight there when
    // the name picks out one conversation.
    resume: async () => {
      const named = args ? chatNamed(state.sessions, args, id) : undefined;
      return named ? { id: named } : host.openConversationPicker(id);
    },
    search: async () => {
      const query = args.trim();
      if (!query) throw new Error('usage: /search <words>');
      if (host.browseSearch) return host.browseSearch(query);
      const result = await host.withBusy('searching conversations…', () => searchConversations(query));
      if (!result?.hits.length) return { notice: `No conversation mentions "${query}"` };
      const listed = searchResultsText(result);
      const [title = 'Search', ...rest] = listed.split('\n');
      host.panel('search', title, rest.join('\n'), listed);
    },
    rename: async () => {
      const name = args || (await host.ask('Conversation name'))?.trim();
      if (name) await aiSessionCommand(id, `/rename ${name}`);
    },
    // `/fork` with nothing after it, where a picker can be shown: which of
    // the user's messages to fork after, newest first.
    fork: async () => {
      const options = args || !host.canPick ? [] : forkPointOptions(sessionTranscriptMessages(session));
      const at = options.length > 1 ? await chooseOption(rl, 'Fork after which message?', options) : forkPoint(route.words[0]);
      if (options.length > 1 && at === undefined) return {};
      return viaHeadless(options.length > 1 ? `/fork @${at}` : text);
    },
    // `/changes <path>`: the turns, in any conversation, that edited it --
    // newest first; the chosen one opens at its prompt. `/changes [N]` and a
    // client that cannot pick get the headless panel.
    changes: async () => {
      if (!isChangesPath(args) || !host.canPick) return viaHeadless(text);
      const file = changesPath(args, workspace);
      const rows = await host.withBusy('looking through conversations…', () => fileTurnRows(state, file));
      if (!rows.length) return { notice: noFileTurns(file) };
      const at = await chooseOption(rl, `Turns that edited ${compactPath(file)}`, rows.map((row, index) => ({ label: row.label, detail: row.detail, value: index })));
      if (at === undefined) return {};
      return host.walkTurns ? host.walkTurns(rows, at) : { id: rows[at]!.sessionId };
    },
    // `/redo`: which prompt to go back to (newest first, arrows and Enter),
    // then whether its edits and later ones are put back; the prompt lands in
    // the message box to send again, as it was or edited.
    redo: async () => {
      const messages = sessionTranscriptMessages(session);
      let at = forkPoint(route.words[0]);
      if (at === undefined) {
        if (!host.canPick) throw new Error('usage: /redo @N [keep]');
        const options = forkPointOptions(messages);
        if (!options.length) return { notice: 'No prompts to redo yet' };
        at = await chooseOption(rl, 'Redo from which prompt?', options);
        if (at === undefined) return {};
      }
      // Asked unless the line says (VS Code's redo icon sends only @N).
      let keep = route.words.includes('keep');
      if (!keep && !route.words.includes('restore') && host.canPick) {
        const files = await chooseOption(rl, 'Its edits and later ones', [
          { label: 'Put files back as they were', value: false }, { label: 'Keep files as they are', value: true },
        ]);
        if (files === undefined) return {};
        keep = files;
      }
      const outcome = await viaHeadless(`/redo @${at}${keep ? ' keep' : ''}`);
      const users = userMessageIndexes(messages);
      const prompt = messages[users[at - 1] ?? -1]?.content;
      return prompt === undefined ? outcome : { ...outcome, draft: prompt };
    },
    // No "[y/N]": archiving is undone by resuming it. A confirmation earns
    // its keypress only for what cannot be taken back -- /delete keeps its own.
    archive: async () => { await aiSessionCommand(id, '/archive'); return { exit: true }; },
    delete: async () => {
      // The same confirmation every delete uses: Cancel first.
      const confirmed = await chooseOption(rl, 'Delete this conversation?', [
        { label: 'Cancel', value: false }, { label: 'Delete this conversation', value: true },
      ]);
      if (!confirmed) return {};
      await aiSessionCommand(id, '/delete confirm');
      return { exit: true };
    },
    mention: async () => {
      const path = args || (await host.ask('File to attach'))?.trim();
      return path ? viaHeadless(`/mention ${path}`) : {};
    },
    review: async () => ({ prompt: isClikCodeAgent(session) ? reviewPrompt(args) : `/review${args ? ` ${args}` : ''}`, echo: false }),
    init: async () => ({ prompt: isClikCodeAgent(session) ? initPrompt(session) : '/init', echo: false }),
    compact: async () => {
      // A compaction turn says itself ("Compacting…", then "Compacted"); a threshold or nothing to do is one line.
      const said = await compactConversation(id, session, args, (targetId, promptText) => host.runTurn(targetId, promptText));
      return said ? { notice: said } : {};
    },
    export: async () => {
      // Esc on the overwrite question cancels the export, quietly.
      let cancelled = false;
      const path = await exportTranscript(session, args, async (existing) => {
        const answer = await host.ask(`${compactPath(existing)} exists. Overwrite? [y/N]`);
        cancelled = answer === undefined;
        return ['y', 'yes'].includes(answer?.trim().toLowerCase() ?? '');
      }).catch((error: unknown) => { if (cancelled) return undefined; throw error; });
      if (path === undefined) return {};
      host.exported?.(path);
      return { notice: `Transcript written to ${compactPath(path)}` };
    },
    memory: async () => {
      if (route.words[0]?.toLowerCase() !== 'edit') return viaHeadless(text);
      const memory = await readMemoryFile(session);
      await host.editFile(memory.path, session.workspace ?? process.cwd());
      return {};
    },
    // The chat's machine, like its provider: choosing another moves the chat there.
    machine: async () => {
      if (!host.moveToMachine) throw new Error('Choose the machine with the machine chip under the message box: the chat moves there.');
      return host.moveToMachine(id);
    },
    // This machine's ClikCode -- the machine that owns this chat, which is
    // where this runs (remote/self-update.ts). Busy work, not a turn.
    update: async () => {
      // `/update codex`, `/update claude code`, `/update all`: that vendor's own update command (harness/transport/native/update-command.ts).
      const named = harnessNamed(args);
      if (named) return { notice: await host.withBusy(`updating ${named === 'all' ? 'the harnesses' : named.displayName}`, () => updateHarnessCommand(named, progressLine('update'))) };
      const commit = parseCommitArgument(args);
      const result = await host.withBusy(`updating ClikCode on ${localMachineName()}`, () => updateThisMachine({ ...(commit ? { commit } : {}), line: progressLine('update') }));
      return { notice: result.text };
    },
    doctor: async () => {
      const report = await host.withBusy('checking harnesses…', () => doctorSummary(state));
      host.panel('doctor', 'ClikCode doctor', report, report);
    },
    login: async () => {
      if (!harness) throw new Error('Choose a provider before signing in.');
      // Sign the current account in again only when it needs it; otherwise
      // /login means another account, which becomes this chat's.
      const current = sessionAccount(state, session);
      if (current?.authKind === 'vendor-cli' && (current.status !== 'ready' || current.verification)) {
        await manageAccountAction(rl, current.id, 'reauthenticate');
        return {};
      }
      const added = await addAccountForHarness(rl, harness);
      if (added) await useAddedAccount(id, harness, added);
      return {};
    },
    logout: async () => {
      if (!session.accountId) throw new Error('This conversation has no account to sign out.');
      await host.withBusy('signing out…', () => manageAccountAction(rl, session.accountId!, 'disconnect'));
      return {};
    },
  };
  const handler = (handlers as Partial<Record<SlashHandlerKey, () => Promise<InteractiveSlashOutcome | void>>>)[route.entry.handlerKey];
  return (handler ? await handler() : await viaHeadless(text)) ?? {};
}
