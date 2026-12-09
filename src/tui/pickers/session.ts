/** Choosing a session to resume, including sessions a vendor CLI started
 * outside ClikCode and that can be adopted. */

import { screenRows, uncoveredRows } from '../probe.js';
import { lifecycle, quiet } from '../../runtime/lifecycle-log.js';
import { slowWaitGate } from '../../harness/protocol/slow-wait-gate.js';
import { newConversation } from '../../commands/ai/conversations.js';
import { randomUUID } from 'node:crypto';
import { inspectNativeHarnessForPicker } from '../../harness/transport/native/inspect.js';
import { discoverNativeSessions, lastSeenNativeSessions } from '../../session/discovery/cli-listing.js';
import { nativeTranscriptReader, FS_SESSION_DISCOVERY } from '../../session/discovery/registry.js';
import { saveDiscoveryCache } from '../../session/discovery/cache.js';
import { acpDiscoveryDirectory } from '../../harness/accounts/acp-query.js';
import { type DiscoveredNativeSession } from '../../session/discovery/discovered-session.js';
import { adoptableNativeSessions } from '../../session/discovery/owned.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../../harness/definition.js';
import type { HarnessPrompter, PickerOption } from '../../harness/prompter.js';
import type { HarnessSession, HarnessState } from '../../session/model.js';
import { nativeProfileEnvironment } from '../../harness/transport/profile-environment.js';
import { localHarnessForCommand } from '../../runtime/lazy-bridge.js';
import { cliThreadTransport } from '../../harness/transport/select.js';

import { readState } from '../../session/state/read.js';
import { resolveDefaultSettings } from '../../session/state/settings.js';
import { writeState } from '../../session/state/write.js';
import { allLocalHarnesses } from '../../runtime/lazy-bridge.js';
import { livePendingTurns, liveWorkers } from '../../session/liveness.js';
import { coalescedListRefresh, watchConversationList } from '../../session/list-watch.js';
import { conversationRows, type ConversationRow } from '../../session/conversation-rows.js';
import { SECTION_TITLES } from '../../session/conversation-state.js';
import { relativeTime } from '../../harness/protocol/format.js';
import { conversationLabel } from './conversation-activity.js';
import { conversationOption, isBlankConversation } from '../../session/options.js';
import { conversationIdFor } from '../../session/conversation-rows.js';
import { aiSessionCommand } from '../slash/handlers.js';
import { chooseOption } from './choose.js';
import { holdWindowMachines, type MachinesHold } from '../../remote/connection.js';
import { readMachines } from '../../remote/machines.js';
import { discoverMachines, notYetAdded, readTailscaleStatus, type DiscoveredMachine } from '../../remote/tailscale.js';
import { addDiscoveredMachine, remoteHostOf } from './remote.js';
import { isRemoteRowValue, localMachineName, mergeMachineRows, otherMachineRows, remoteConversationOption, parseRemoteRowValue, updateText } from '../../remote/board-rows.js';

type AdoptableNativeSession = {
  harness: AiLocalHarnessDefinition;
  item: DiscoveredNativeSession;
  accountId?: string;
};

/** Conversations that exist only inside a vendor's own history -- never
 * opened through ClikCode -- are otherwise invisible in /resume, which only
 * ever looked at ClikCode's own tracked sessions. Two mechanisms feed this,
 * because vendors expose their history in different ways: the vendor CLI's
 * own listing, for each harness whose catalog entry declares `discoverArgv`
 * (OpenCode, Kilo, Qwen Code, Goose, Kiro, Hermes, OpenClaw today), or its
 * on-disk session files read directly, for each harness in
 * FS_SESSION_DISCOVERY (Claude Code, Codex, Cursor, Pi). Neither list is
 * repeated here so it cannot go stale: a harness is wired by adding it there.
 *
 * Every one of those spawns a real vendor CLI (once per signed-in account
 * profile, each ended at LISTING_DEADLINE_MS, cli-listing.ts) or walks a
 * vendor's on-disk store, so this is slower than the rest of /resume by
 * orders of magnitude and must never be awaited before the picker is on
 * screen. */
async function discoverAdoptableSessions(
  state: HarnessState, workspace: string,
  /** Called once, early, with the vendor files plus what each CLI listed LAST
   * time -- so the list shows them at once instead of after the slowest CLI
   * (kilo takes 1.5-1.8s here). The real listings then replace them. */
  early?: (found: AdoptableNativeSession[]) => void,
): Promise<AdoptableNativeSession[]> {
  const discoveryProfiles = (harness: AiLocalHarnessDefinition): Array<AiHarnessAccount | undefined> => {
    const accounts = state.accounts.filter((item) => item.provider === harness.provider && item.status === 'ready');
    if (!accounts.length) return [undefined];
    const unique = new Map<string, AiHarnessAccount>();
    for (const account of accounts) unique.set(account.nativeProfile?.path ?? 'default', account);
    return [...unique.values()];
  };
  const discoverable = allLocalHarnesses().filter((harness) => harness.session?.discoverArgv);
  // The session ClikCode reads a model list from is its own, not the user's.
  const discovery = acpDiscoveryDirectory();
  // Not ClikCode's own threads (session/discovery/owned.ts).
  const profileOf = new Map(state.accounts.map((account) => [account.id, account.nativeProfile]));
  const notAdopted = (found: AdoptableNativeSession[]): Promise<AdoptableNativeSession[]> => adoptableNativeSessions(
    state, found.filter(({ item }) => item.workspace !== discovery),
    (accountId) => nativeProfileEnvironment(accountId ? profileOf.get(accountId) : undefined),
  );
  const seen = (async () => (await Promise.all(discoverable.map(async (harness) => {
    const profiles = discoveryProfiles(harness);
    if (profiles[0] === undefined) return [];
    return (await Promise.all(profiles.map(async (account) => (await lastSeenNativeSessions(harness, workspace, account?.nativeProfile?.path))
      .map((item) => ({ harness, item, accountId: account?.id }))))).flat();
  }))).flat())().catch(discoveryFailed('adoptable', [] as AdoptableNativeSession[]));
  const shell = (async () => (await Promise.all(discoverable.map(async (harness) => {
    // Only a vendor the user has signed in to through ClikCode. The listing
    // is a real run of the vendor's CLI, and a signed-out one does not just
    // fail: Kiro CLI's `chat --list-sessions` starts its own login, so every
    // /resume popped a Kiro sign-in for someone who never used Kiro. The
    // file-based discovery below only reads, so it keeps its default profile.
    const profiles = discoveryProfiles(harness);
    if (profiles[0] === undefined) return [];
    return (await Promise.all(profiles.map(async (account) => {
      const environment = nativeProfileEnvironment(account?.nativeProfile);
      const found = await discoverNativeSessions(harness, environment, workspace, account?.nativeProfile?.path, account);
      return found.map((item) => ({ harness, item, accountId: account?.id }));
    }))).flat();
  }))).flat())();
  const files = (async () => (await Promise.all(Object.entries(FS_SESSION_DISCOVERY).map(async ([command, discover]) => {
    const harness = localHarnessForCommand(command);
    if (!harness) return [];
    const inspection = await inspectNativeHarnessForPicker(harness);
    if (!inspection.installed) return [];
    return (await Promise.all(discoveryProfiles(harness).map(async (account) => {
      // Every folder, not just this one: a chat started in the vendor's own
      // CLI elsewhere was invisible unless ClikCode opened in that folder.
      // Its folder is on the row, and adopting it opens it there.
      const found = await discover('', nativeProfileEnvironment(account?.nativeProfile)).catch(discoveryFailed('discover', []));
      return found.map((item) => ({ harness, item, accountId: account?.id }));
    }))).flat();
  }))).flat())();
  // The two halves are independent and were awaited one after the other, so
  // the filesystem walk waited on six subprocesses that had nothing to do
  // with it. They run together now, and the cache is flushed once when both
  // are done rather than relying on whichever vendor discoverer happened to
  // save it on the way past.
  if (early) void Promise.all([seen, files]).then(async ([seenShell, fsDiscovered]) => early(await notAdopted([...seenShell, ...fsDiscovered])), () => undefined);
  const [shellDiscovered, fsDiscovered] = await Promise.all([shell, files]);
  await saveDiscoveryCache().catch(quiet('tui/pickers/session'));
  return notAdopted([...shellDiscovered, ...fsDiscovered]);
}

/** Indirection so tests can hold discovery open and observe the picker while
 * it is still pending. */
const NATIVE_SESSION_DISCOVERY = { run: discoverAdoptableSessions };

let nativeDiscoveryCache: { key: string; result: Promise<AdoptableNativeSession[]> } | undefined;

/** Passive discovery of vendor chats failing is not fatal to the list, but it is never silent: logged with where and why (the error's
 * kind and message, never chat text) and counted, then the empty answer. */
let discoveryFailures = 0;
function discoveryFailed<T>(where: string, empty: T): (error: unknown) => T {
  return (error) => {
    discoveryFailures++;
    lifecycle('picker.discovery.failed', { where, failures: discoveryFailures, error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : String(error).slice(0, 200) });
    return empty;
  };
}

/** One discovery at a time for the same inputs -- a picker that reopens while
 * the last one is still running shares it rather than starting another.
 *
 * No longer held for a minute afterwards. File facts follow the directory's
 * mtime. A vendor CLI's own list is reused for two minutes (see
 * SEEN_LISTING_TTL_MS), then asked again. */
function cachedAdoptableSessions(
  state: HarnessState, workspace: string, early?: (found: AdoptableNativeSession[]) => void,
): Promise<AdoptableNativeSession[]> {
  const key = [workspace, ...state.accounts.map((item) => `${item.id}:${item.nativeProfile?.path ?? ''}`).sort()].join('\u0000');
  const cached = nativeDiscoveryCache;
  if (cached && cached.key === key) return cached.result;
  const result = NATIVE_SESSION_DISCOVERY.run(state, workspace, early).catch(
    // fail-open-ok: discovery is passive enrichment of a list that is already
    // complete for ClikCode's own conversations. A vendor CLI that fails must
    // not take /resume down with it, and must not be cached as an answer. Logged and counted.
    discoveryFailed('cached', [] as AdoptableNativeSession[]),
  ).finally(() => {
    if (nativeDiscoveryCache?.result === result) nativeDiscoveryCache = undefined;
  });
  nativeDiscoveryCache = { key, result };
  return result;
}

function nativeValue(command: string, nativeId: string, accountId: string | undefined): string {
  return `native:${command}\u0000${nativeId}\u0000${accountId ?? ''}`;
}

/** The section chats from other CLIs are listed in, last. */
const OTHER_CLIS = 'From other CLIs';

/** Selected while discovery is still running: wait for it, then reopen. */
const PENDING_DISCOVERY_VALUE = '__discovering__';
const NEW_CONVERSATION_VALUE = '__new__';
const MANAGE_ACTIONS = [
  { label: 'Rename', value: 'rename' },
  { label: 'Fork', value: 'fork' },
  { label: 'Archive', value: 'archive' },
] as const;

/** One list for finding a conversation and managing it.
 *
 * One list opens, creates, and manages conversations. Row actions also expose
 * a conversation's branches (forks), so finding one and managing a chat share
 * one screen. */
export async function interactiveSessionPicker(rl: HarnessPrompter, currentId: string): Promise<{ id: string } | { new: true } | undefined>;
export async function interactiveSessionPicker(
  rl: HarnessPrompter, currentId: string, boardCommands: readonly PickerOption<string>[] | undefined,
  hooks?: { onSessionsSettled?: () => boolean; initial?: string },
): Promise<{ id: string; draft?: string } | { new: true } | { compose: string } | { command: string } | { notice: string } | { remote: { machineId: string; chatId: string }; draft?: string } | undefined>;
export async function interactiveSessionPicker(
  rl: HarnessPrompter, currentId: string,
  /** The commands a board's `/` offers. Given, and the terminal can draw it,
   * the list is the full-page board (tui/conversation-board.ts) instead. */
  boardCommands?: readonly PickerOption<string>[],
  /** The board calls `onSessionsSettled` when running chats finish and the
   * list is idle. A true return leaves the board up until the process exits.
   * `machine`: the machine of the chat it is opened from (a chat on another
   * machine), whose chats it opens on; else the one last browsed. */
  hooks?: { onSessionsSettled?: () => boolean; initial?: string },
): Promise<{ id: string; draft?: string } | { new: true } | { compose: string } | { command: string } | { notice: string } | { remote: { machineId: string; chatId: string }; draft?: string } | undefined> {
  const onBoard = Boolean(boardCommands && rl.board);
  // Titles, previews and dates live on the index. The transcript is read
  // when the chat is opened, not to draw this list.
  const state = await readState({ transcripts: [] });
  const current = state.sessions.find((item) => item.id === currentId);
  // A session with no turns yet has nothing to resume into — showing it here is
  // indistinguishable from a real conversation until you're already inside it,
  // and older empty sessions (from before aiSessionClose started dropping them)
  // otherwise bury every real, titled conversation under identical
  // "Untitled chat" entries. Always keep the current session visible even if
  // it's still empty, so picking "current" back out of the list still works.
  // A set nativeSessionId counts as real content too, even with zero
  // ClikCode-tracked messages: a session adopted from a vendor's own history,
  // or linked to one directly, has a real vendor-side conversation behind it
  // that ClikCode simply never routed a turn through yet.
  // A conversation another terminal is driving right now used to be dropped
  // from this list outright, on the theory that both terminals would then
  // render and steer the same chat. In practice a presence record's refresh only
  // proves its process is still running, not that anyone is still watching
  // it -- ai.ts ignores SIGHUP for the whole session lifetime so a flaky SSH
  // connection survives it, which means a dropped connection (closing the
  // laptop, a network blip, never sending /exit) leaves an orphaned process
  // heartbeating forever. That silently hid the conversation from every
  // future /resume, indistinguishable from data loss. It is listed and
  // annotated instead below; selecting it takes it over the same way opening
  // any session already does (claimConversation is unconditional).
  const sessions = state.sessions
    // On the board the composer is how a chat starts, so the empty one this
    // window just opened is not listed: on a phone that has just connected it
    // sat above the conversation being switched to, under the same name.
    .filter((session) => (session.id === currentId && !onBoard) || !isBlankConversation(session))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const workspace = current?.workspace ?? process.cwd();
  // Whether a worker is behind each chat. Re-checked while the board stays
  // open, so a turn that finishes mid-list drops out of Working.
  let workers = await liveWorkers();
  let workerIsLive = workers.isLive;
  // The turn each live-worker chat is generating, from its transcript -- the
  // one record of a turn in flight. Its `updatedAt` is the spinner's pace.
  let pendingById = await livePendingTurns(sessions, workerIsLive, workers.background, workers.runningTurn);
  // One row per conversation, in its section (session/conversation-rows.ts,
  // the same rows the editor's history menu draws).
  let rows: ConversationRow[] = [];
  const fillActivity = (): void => {
    rows = conversationRows(sessions, { workerIsLive, isOpen: workers.isOpen, runningTurn: workers.runningTurn, background: workers.background, awaitingYou: workers.awaitingYou, pending: pendingById, currentId });
  };
  fillActivity();

  // ClikCode's own conversations are already in hand and are what /resume is
  // almost always for, so the picker opens on them immediately. Vendor
  // discovery folds in when it lands, through the same refresh mechanism the
  // account picker uses for usage. Awaiting it first left the composer cleared
  // and the screen blank for as long as the slowest vendor CLI took to answer.
  let discovered: AdoptableNativeSession[] = [];
  let discovering = true;
  // Two moments the rows change: what is already known (vendor files, and each
  // CLI's last list) within milliseconds, then the CLIs' fresh answers.
  let earlyLanded!: () => void;
  const early = new Promise<void>((resolveEarly) => { earlyLanded = resolveEarly; });
  const discovery = cachedAdoptableSessions(state, workspace, (found) => {
    if (discovering) discovered = found;
    earlyLanded();
  })
    .then((found) => { discovered = found; })
    .finally(() => { discovering = false; earlyLanded(); });
  // The "Looking for chats from other CLIs…" row is for a search worth
  // waiting on. Most finish in milliseconds, and the row flashed in and out:
  // it shows by the slow-wait gate, after SLOW_WAIT_MS and then for long
  // enough to read.
  let slowDiscovery = false;
  const looking = slowWaitGate(() => { slowDiscovery = true; }, () => { slowDiscovery = false; });
  const lookingGone = discovery.catch(quiet('tui/pickers/session')).then(() => looking.end());
  const refreshes = [early, discovery, looking.shown, lookingGone];
  let listRevision = 0;
  let built: { machine: string; discovering: boolean; slow: boolean; discovered: AdoptableNativeSession[]; revision: number; second: number; options: PickerOption<string>[] } | undefined;
  /** Re-check workers and the turns they are generating, and have the board
   * draw what changed: a spinner starts, or stops when the turn is over. */
  /** The board's redraw: it draws a changed list without ticking for it. */
  let listChanged: (() => void) | undefined;
  /** The other machines' chats, over the window's one SSH connection to each
   * -- held while the board is up, and kept for the next list after it
   * (remote/connection.ts holdWindowMachines). */
  let remote: MachinesHold | undefined;
  const refreshActivity = coalescedListRefresh(async () => {
    workers = await liveWorkers();
    workerIsLive = workers.isLive;
    pendingById = await livePendingTurns(sessions, workerIsLive, workers.background, workers.runningTurn);
    fillActivity();
    listRevision += 1;
    built = undefined;
    listChanged?.();
  });

  const histories = new Map<string, PickerOption<string>[]>();
  const buildFresh = (machine = 'local'): PickerOption<string>[] => {
    if (onBoard && machine !== 'local') {
      const view = remote?.views().find((item) => item.machine.id === machine);
      if (!view) return [];
      return view.chats.map((chat) => remoteConversationOption(view, chat, Date.now()));
    }
    histories.clear();
    // Built when the list changes, so a row's `working 3m` is as of then.
    const now = Date.now();
    // ClikCode's own conversations, in conversationRows' sections and order:
    // Working, Recent, Older; one that needs the user first in each.
    const own: PickerOption<string>[] = rows.map((row) => {
      // Right on a row goes into the conversation, running agents or not:
      // they are shown there, live. An inner "Agents" list of static rows,
      // each only opening that same conversation, stood between the user and
      // the chat they came back to.
      const option = conversationOption(row, undefined, now);
      option.group = SECTION_TITLES[row.section];
      return option;
    });
    for (const option of own) {
      const historyAction = option.alternates?.length ? [{ label: 'Branches', value: 'history' }] : [];
      if (option.alternates?.length) histories.set(option.value, [...option.alternates]);
      delete option.alternates;
      option.actions = [...historyAction, ...MANAGE_ACTIONS];
      option.deleteAction = { label: 'Delete', value: 'delete' };
    }
    // Other machines' chats among these, by when each last changed, in that machine's colour with its name on the row: a chat moved
    // to another machine is still in the list, told apart from the ones that were always here.
    const options = mergeMachineRows(
      own.map((option, index) => ({ option, section: rows[index]!.section, needsYou: rows[index]!.needsYou, updatedAtMs: rows[index]!.updatedAtMs })),
      otherMachineRows(remote?.views() ?? [], now),
    );
    // Chats another CLI started, in a section of their own at the bottom,
    // newest first: they are something to adopt, not what this list is
    // mostly for, and interleaved by recency they buried ClikCode's own. One
    // whose vendor gave no real time sorts last rather than claiming a place.
    const others = [...discovered].sort((left, right) => (right.item.updatedAtMs ?? -Infinity) - (left.item.updatedAtMs ?? -Infinity));
    for (const { harness, item, accountId } of others) {
      const when = item.updatedAtMs === undefined ? '' : relativeTime(new Date(item.updatedAtMs).toISOString(), now);
      options.push({
        label: `${harness.displayName} · ${item.title ?? 'Untitled chat'}`,
        ...(when ? { detail: `· ${when}` } : {}),
        // By identity, not position: the list is replaced when the CLIs
        // answer, and a row chosen from the earlier one must still resolve.
        value: nativeValue(harness.command, item.nativeId, accountId),
        group: OTHER_CLIS,
      });
    }
    if (slowDiscovery) {
      options.push({
        label: discovered.length ? 'Refreshing chats from other CLIs…' : 'Looking for chats from other CLIs…',
        detail: discovered.length ? '· showing what they listed last time' : '· your ClikCode conversations are listed above',
        value: PENDING_DISCOVERY_VALUE,
        group: OTHER_CLIS,
      });
    }
    // The glyph column: the board draws it, the spinner animated; this list
    // draws it still.
    if (!onBoard) for (const option of options) option.label = conversationLabel(option, 0);
    // On the board its composer is how a conversation starts.
    if (!onBoard) options.unshift({ label: '+ New conversation', detail: '· same provider and model', value: NEW_CONVERSATION_VALUE });
    return options;
  };
  // Asked for on every keypress (the list redraws, and a picker re-reads its
  // rows each time). Nothing it reads changes between keys except discovery
  // landing or the watch below, so the rows are rebuilt only then -- not all
  // five hundred of them per arrow press. And once a second while a turn
  // runs: its `working 3m` counts up, and it can turn `stalled`.
  const buildOptions = (machine = 'local'): PickerOption<string>[] => {
    const counting = rows.some((row) => row.pending) || Boolean(remote?.views().some((view) => view.state !== 'offline' && view.chats.some((chat) => chat.activity === 'working')));
    const second = counting ? Math.floor(Date.now() / 1000) : 0;
    if (built && built.machine === machine && built.discovering === discovering && built.slow === slowDiscovery && built.discovered === discovered && built.revision === listRevision && built.second === second) {
      return built.options;
    }
    built = { machine, discovering, slow: slowDiscovery, discovered, revision: listRevision, second, options: buildFresh(machine) };
    return built.options;
  };
  // A turn starting or ending, or a worker exiting, writes the state or
  // worker directories: re-check then, instead of polling while a row spins,
  // so the spinner stops when the turn is over (session/list-watch.ts; a
  // slow poll where the directories cannot be watched).
  const listWatch = watchConversationList(() => { void refreshActivity().catch(quiet('tui/pickers/session')); });
  // Cover a finish between the initial snapshot and attaching the watcher.
  void refreshActivity().catch(quiet('tui/pickers/session'));
  // The user's machines Tailscale knows and that are not added: listed under
  // the added ones, and choosing one adds it . They land
  // when Tailscale answers, in milliseconds, or not at all without it.
  let tailnet: DiscoveredMachine[] = [];
  if (onBoard) {
    void readTailscaleStatus().then(async ({ status }) => {
      if (!status) return;
      const added = (await readMachines()).filter((machine) => machine.ready);
      tailnet = notYetAdded(discoverMachines(status), added);
      if (tailnet.length) listChanged?.();
    }).catch(quiet('tui/pickers/session'));
    const machines = await holdWindowMachines({ autoUpdate: true }).catch(quiet('tui/pickers/session'));
    if (machines?.views().length) {
      remote = machines;
      remote.onChange(() => { listRevision += 1; built = undefined; listChanged?.(); });
    } else machines?.release();
  }

  /** What a row action did to the chat that is open, so the loop can move off
   * one that no longer exists (deleted) or is put away (archived). */
  let replacement: string | undefined;
  /** After delete/archive, reopen the list instead of landing in a chat. */
  let returnToList = false;
  let actedOn = false;
  const manage = async (targetId: string, action: string): Promise<void> => {
    actedOn = true;
    if (action === 'history') {
      const selectedHistory = await chooseOption(rl, 'Branches', histories.get(targetId) ?? []);
      if (selectedHistory) replacement = selectedHistory;
      return;
    }
    // Putting away the chat that is open lands on a fresh one with the same
    // setup -- staying in ClikCode, not leaving it. Made BEFORE the action,
    // because a deleted chat has no setup left to copy. The list reopens on
    // that draft so Delete does not drop the user into an empty chat.
    if (targetId === currentId && (action === 'archive' || action === 'delete')) {
      replacement = await newConversation(currentId);
    }
    if (action === 'rename') {
      const name = (await rl.question('Conversation name › ')).trim();
      if (name) await aiSessionCommand(targetId, `/rename ${name}`);
    } else if (action === 'fork') await aiSessionCommand(targetId, '/fork');
    // Archive needs no confirmation -- resuming undoes it. Delete is confirmed
    // by the picker itself before this runs.
    else if (action === 'archive') {
      await aiSessionCommand(targetId, '/archive');
      returnToList = true;
    } else if (action === 'delete') {
      await aiSessionCommand(targetId, '/delete confirm');
      returnToList = true;
    }
  };
  let selected: string | undefined;
  /** A machine from the tailnet chosen on the board's Machines, to add. */
  let addingMachine: DiscoveredMachine | undefined;
  /** Typed on the board before the row was chosen: the chat opens with it. */
  let draft: string | undefined;
  try {
    if (onBoard) {
      // The row for the conversation this window is in: its root, since the row
      // stands for the whole conversation and names its latest chat.
      const currentRoot = current ? conversationIdFor(current) : undefined;
      // A chat on another machine that the window is in names its own row (hooks.initial), not this machine's chat it was started from.
      const options = buildOptions();
      const initial = hooks?.initial && options.some((option) => option.value === hooks.initial) ? hooks.initial : options.find((option) => {
        const listed = sessions.find((session) => session.id === option.value);
        return listed !== undefined && conversationIdFor(listed) === currentRoot;
      })?.value;
      const result = await rl.board!({
        conversations: buildOptions, commands: boardCommands!, refresh: refreshes, onAction: manage,
        machines: () => [
          { label: localMachineName(), detail: '· this machine', value: 'local' },
          ...(remote?.views().map((view) => ({
            label: view.machine.name,
            detail: `· ${view.state}${view.chats.length ? ` · ${view.chats.length} chats` : ''}${view.state === 'offline' ? '' : updateText(view)}`,
            value: view.machine.id,
          })) ?? []),
          ...tailnet.map((machine) => ({
            label: machine.name,
            detail: `· ${machine.os} · ${machine.online ? 'add: install ClikCode' : 'offline'}`,
            value: `tailscale:${machine.nodeId}`, group: 'On your tailnet',
          })),
        ],
        addable: (machineId) => machineId.startsWith('tailscale:'),
        initialMachine: 'local',
        listChanged: (redraw) => { listChanged = redraw; },
        ...(initial ? { initial } : {}),
        ...(hooks?.onSessionsSettled ? { onSessionsSettled: hooks.onSessionsSettled } : {}),
      });
      if (result && 'addMachine' in result) {
        const found = tailnet.find((machine) => `tailscale:${machine.nodeId}` === result.addMachine);
        if (!found) return undefined;
        if (!found.online) return { notice: `${found.name} is offline: turn it on, then choose it again.` };
        addingMachine = found;
      }
      if (result && 'compose' in result) return { compose: result.compose };
      if (result && 'command' in result) return { command: result.command };
      if (result && 'open' in result) {
        selected = result.open;
        if (result.draft) draft = result.draft;
      }
    } else {
      selected = await chooseOption(rl, 'Conversations', buildOptions(),
        (value, action) => manage(value, action),
        { refreshedOptions: buildOptions, refresh: refreshes,
          // Taller than a settings list -- it is the place to look over
          // everything running -- but never more than a small terminal can hold.
          rows: Math.max(8, Math.min(14, uncoveredRows(screenRows()) - 16)) });
    }
  } finally {
    listWatch.stop();
    // The connections stay, for the next list or a move.
    remote?.release();
  }
  // Added, the board opens again on its chats; else back to the chat, with
  // what went wrong on it.
  if (addingMachine) {
    // The install goes on in the background (tui/pickers/remote.ts): back
    // to the chat, which says so, and the user goes on meanwhile.
    const added = await addDiscoveredMachine(remoteHostOf(rl), addingMachine);
    return added.notice ? { notice: added.notice } : undefined;
  }
  // Delete and archive always return to the list. If the open chat was the
  // one removed, the list's "current" is the fresh draft made above -- and
  // closing the list lands there: the chat it was opened from is gone.
  if (returnToList) {
    const next = await interactiveSessionPicker(rl, replacement ?? currentId, boardCommands, hooks);
    return next ?? (replacement ? { id: replacement } : undefined);
  }
  if (replacement) return { id: replacement };
  // Any other action closes the list on purpose (the picker rebuilds from
  // state rather than show a stale row), so it opens again on what changed.
  if (!selected && actedOn) return interactiveSessionPicker(rl, currentId, boardCommands, hooks);
  if (!selected) return undefined;
  if (isRemoteRowValue(selected)) {
    const remote = parseRemoteRowValue(selected);
    return remote?.chatId ? { remote, ...(draft ? { draft } : {}) } : undefined;
  }
  if (selected === NEW_CONVERSATION_VALUE) return { new: true };
  if (selected === PENDING_DISCOVERY_VALUE) {
    await discovery;
    return interactiveSessionPicker(rl, currentId, boardCommands, hooks);
  }
  if (!selected.startsWith('native:')) return { id: selected, ...(draft ? { draft } : {}) };
  const match = discovered.find(({ harness, item, accountId }) => nativeValue(harness.command, item.nativeId, accountId) === selected);
  if (!match) return undefined;
  const nativeId = match.item.nativeId;
  const account = match.accountId
    ? state.accounts.find((item) => item.id === match.accountId)
    : state.accounts.find((item) => item.provider === match.harness.provider && item.status === 'ready');
  const defaults = resolveDefaultSettings(state, match.harness.provider);
  const now = new Date().toISOString();
  // The vendor's own thread already has full context regardless — adopting
  // its identity alone is enough for continuation to work correctly the
  // moment a turn is sent. Populating ClikCode's own transcript view too is a
  // separate, best-effort read: only wired for the harnesses with a confirmed
  // way to read a whole conversation back out (see ADOPTED_TRANSCRIPT_READERS
  // above), and never something continuation itself depends on.
  const chatWorkspace = match.item.workspace ?? workspace;
  const transcriptReader = nativeTranscriptReader(match.harness);
  const messages = transcriptReader
    ? await transcriptReader(match.harness, nativeId, chatWorkspace, nativeProfileEnvironment(account?.nativeProfile)).catch(discoveryFailed('transcript', []))
    : [];
  const id = randomUUID();
  // The vendor's own list is its CLI's: the chat stays on that CLI.
  const pinned = cliThreadTransport(match.harness);
  const adopted: HarnessSession = {
    id, conversationId: id, route: 'local', accountId: account?.id ?? null, provider: match.harness.provider,
    model: null, effort: defaults.effort, permissionMode: defaults.permissionMode, createdAt: now, updatedAt: now, status: 'active',
    nativeHarness: match.harness.command, nativeSessionId: nativeId, nativeStartedAt: now,
    ...(pinned ? { nativeTransport: pinned } : {}),
    // Named only from a title the harness itself wrote. The resume list also
    // shows the opening of the first message when there is no real title, and
    // writing THAT into `name` is what used to leave every adopted chat called
    // "we need to have scrolling but we need to not have terminal / co…" --
    // a preview that looks like a name forever, because nameSession returns
    // early on any name at all and can never replace it.
    workspace: chatWorkspace, ...(match.item.titleIsGenerated && match.item.title ? { name: match.item.title, nameSource: 'provider' as const } : {}),
    ...(messages.length ? { messages } : {}),
  };
  state.sessions.push(adopted);
  await writeState(state);
  // Picking a specific vendor's own chat by name is an explicit choice to open
  // it as that vendor — forcing it onto whatever provider was already active
  // (the same-conversation /resume behavior below) would immediately discard
  // the native session id just adopted, undoing the entire point of listing it.
  return { id: adopted.id, ...(draft ? { draft } : {}) };
}
