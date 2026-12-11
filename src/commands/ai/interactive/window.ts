/** Opening a window: the terminal, the attached and claimed conversation, its first frame, the usage tick and the newer-build watch. */
import { registerBuildReplacer, shouldTellStale } from './build-replace.js';
import { quiet } from '../../../runtime/lifecycle-log.js';
import { currentWorkerBuild } from '../../../worker/registry.js';
import { isClikCodeAgent, isGatewayService } from '../../../session/route.js';
import { gatewayConversationUsageLabel, gatewayCreditLabel } from '../../../gateway/credit-label.js';
import { conversationCost } from '../../../tui/slash/usage-report.js';
import { followModelDownloads, reconcileLocalModelLeases } from '../local-model.js';
import { onOwnModelStart } from '../../../gateway/own-model-starts.js';
import chalk from 'chalk';
import { resumeWaitLabel } from '../../../turn/usage-exhausted.js';
import Conf from 'conf';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type { HarnessPrompter, PickerOption } from '../../../harness/prompter.js';
import type { HarnessSession, HarnessState } from '../../../session/model.js';
import { readState } from '../../../session/state/read.js';
import { adoptHandedOverTyped, ephemeralSession } from '../../../session/ephemeral.js';
import { writeState } from '../../../session/state/write.js';
import { nativeUsageReading, recheckRecoveredAccounts } from '../../../harness/accounts/account-usage.js';
import { warmNativeModelCatalog } from '../../../harness/accounts/model-catalog.js';
import { usageResetLabel } from '../../../harness/accounts/usage-reading.js';
import { closePersistentTransport } from '../../../turn/vendor-process.js';
import { TERMINAL } from '../../../tui/active-terminal.js';
import { emitHarnessOutput } from '../../../harness/output.js';
import { TerminalHarnessPrompter } from '../../../tui/prompter.js';
import { terminalUiSupported } from '../../../tui/capabilities.js';
import { activateSession, claimConversation, releaseConversationClaim, resolveSessionModel } from '../../../session/attach.js';
import { sessionOrProviderHarness } from '../../../tui/slash/context.js';
import { autoSelectSessionHarness, interactiveEnginePicker } from '../../../tui/pickers/engine.js';
import { closeAllWorkerClients } from '../../../worker/turn-bridge.js';
import { probeVendorCommands } from '../../../turn/vendor-commands-probe.js';
import { retireStaleWorkers } from '../../../worker/client.js';
import { replaceCliWithNewBuild } from '../build-replace.js';
import { conversationCommands } from './board.js';

/** What the loop reads and writes of the window while it runs, shared with
 * the setup's own timers: the conversation this window is on, and the
 * state its slash palette completes arguments from. */
interface WindowRef { id: string; paletteState: Pick<HarnessState, 'accounts' | 'sessions'> }

/** Everything the window's setup built, handed to the loop. */
export interface ChatWindow {
  config: Conf;
  /** The terminal UI; undefined on the plain readline path. */
  terminal: TerminalHarnessPrompter | undefined;
  rl: HarnessPrompter;
  ref: WindowRef;
  /** The conversation as it was when the window opened. */
  session: HarnessSession;
  slashCommandsFor: (target: HarnessSession) => PickerOption<string>[];
  warmCatalogFor: (target: HarnessSession, targetState: HarnessState) => void;
  refreshUsage: (target: HarnessSession, targetState: HarnessState, afterTurn?: boolean) => void;
  beginBuildReplace: (force?: boolean) => Promise<void> | undefined;
  releaseWindow: () => Promise<void>;
}

/** The window's setup: the terminal, the conversation attached and claimed,
 * its first frame, the usage tick and the newer-build watch -- everything
 * that happens before the first line is read. Undefined when the
 * conversation vanished while it opened. */
export async function openWindow(config: Conf, startId: string): Promise<ChatWindow | undefined> {
  let id = startId;
  // Reassigned whenever a nested flow writes its own state: `session` must stay
  // a member of whichever snapshot we later hand to writeState, or that write
  // both reverts the nested flow's work and drops our own edits.
  let state = await readState({ transcripts: [id] });
  let session = state.sessions.find((item) => item.id === id);
  if (!session) throw new Error(`AI session "${id}" was not found`);
  // Palette rows come from the ONE slash registry (with argHint/group).
  // slashPalette itself leaves out everything the vendor harness owns -- its
  // manager commands, whatever an ACP agent advertised, and the `/<harness>`
  // switch rows -- so what the palette shows is ClikCode's own commands plus
  // the user's custom templates, never the terminal CLI's list mixed in.
  const ref: WindowRef = { id, paletteState: state };
  const slashCommandsFor = (target: HarnessSession): PickerOption<string>[] => {
    return conversationCommands(target, ref.paletteState);
  };
  // Created before auto-select so a first-ever install/sign-in — the most
  // common time either is actually needed — has somewhere to show its
  // "installing…" spinner and a real terminal to suspend into for a vendor
  // login prompt, instead of running headless before the UI exists.
  //
  // `terminal` is the one test for "this is the terminal UI": the plain
  // readline below (no alternate screen) has no render, panel or notice.
  const terminal = terminalUiSupported() ? new TerminalHarnessPrompter() : undefined;
  // What the window this replaced had typed and not sent comes back into the composer.
  const handedTyped = adoptHandedOverTyped();
  if (terminal && handedTyped) terminal.restoreDraft(handedTyped);
  const rl: HarnessPrompter = terminal
    ?? createInterface({
      input, output, terminal: false, historySize: 1_000, removeHistoryDuplicates: true,
      completer: (value: string) => {
        const fallbackCommands = slashCommandsFor(session!).map((item) => item.value);
        const matches = fallbackCommands.filter((command) => command.startsWith(value));
        return [matches.length ? matches : fallbackCommands, value] as [string[], string];
      },
    });
  if (terminal) TERMINAL.active = terminal;
  terminal?.render(session);
  let selectionNotice: string | undefined;
  if (!session.nativeHarness && !isClikCodeAgent(session)) {
    // Nothing here ends ClikCode: Esc on the picker leaves the chat with no
    // provider (the first message or command that needs one asks again), and
    // a harness that cannot be installed from here says how, on screen.
    try {
      const auto = await autoSelectSessionHarness(id);
      if (!auto) {
        const selected = await interactiveEnginePicker(config, rl, id);
        if (selected && selected !== id) { id = selected; ref.id = id; }
      }
    } catch (error) {
      selectionNotice = error instanceof Error ? error.message : String(error);
    }
    // The picker and auto-select each ran their own read/write cycle, so the
    // snapshot above is stale. Adopt the current one wholesale.
    state = await readState({ transcripts: [id] });
    const next = state.sessions.find((item) => item.id === id);
    if (!next) return undefined;
    session = next;
  }
  // Any number of shells can have this same chat open; the shared worker
  // (worker/turn-bridge.ts) is what actually serializes turns, steering into
  // one already running rather than racing it. The presence record below is informational
  // bookkeeping only -- which shell most recently opened this chat -- never a
  // lock that keeps another shell from typing.
  if (activateSession(session)) await writeState(state);
  await resolveSessionModel(id);
  await claimConversation(id);
  state = await readState({ transcripts: [id] });
  const opened = state.sessions.find((item) => item.id === id);
  if (!opened) return undefined;
  session = opened;
  const initialAccount = session.accountId ? state.accounts.find((account) => account.id === session.accountId)?.label : undefined;
  // The harness's own commands, learnt while the prompt is open, reach that prompt's menu.
  const warmCatalogFor = createCatalogWarmer((target) => terminal?.refreshPaletteCommands(slashCommandsFor(target)));
  warmCatalogFor(session, state);
  if (terminal) { terminal.render(session, initialAccount); if (selectionNotice) terminal.activity(selectionNotice); }
  else emitHarnessOutput({ status: 'ready', session, account: initialAccount });
  const refreshUsage = createUsageRefresher(config, terminal);
  const stopLockNotices = terminal ? stopsAll(followModelDownloads(terminal), followOwnModelStarts(terminal)) : undefined;
  refreshUsage(session, state);
  const { beginBuildReplace, releaseWindow } = startBuildWatch(terminal, ref, refreshUsage, stopLockNotices);
  // The connection to each other machine is made while the composer is up, so the first chat or list on one finds it open:
  // no ssh and no process started there at that moment (remote/connection.ts). Nothing is updated by this; it only connects.
  if (terminal) void import('../../../remote/connection.js').then((remote) => remote.holdWindowMachines()).then((held) => held.release()).catch(quiet('commands/ai/interactive/window'));
  return { config, terminal, rl, ref, session, slashCommandsFor, warmCatalogFor, refreshUsage, beginBuildReplace, releaseWindow };
}


/** One stop for several followers. */
function stopsAll(...stops: Array<() => void>): () => void {
  return () => { for (const stop of stops) stop(); };
}

/** The user's own model starting in a chat, in that chat's status row (as a download is): what its machine reports, until it is up
 *  or its start ends, which is said in that chat. A message waiting on it says it is ready itself, so the chat with a turn running
 *  is not told twice. */
function followOwnModelStarts(terminal: TerminalHarnessPrompter): () => void {
  return onOwnModelStart((event) => {
    if ('text' in event) { terminal.setTransfer(event.sessionId, event.text); return; }
    terminal.setTransfer(event.sessionId);
    if (!event.ended.text || (terminal.currentSession?.id === event.sessionId && terminal.turn)) return;
    terminal.noteFor(event.sessionId, event.ended.ok ? chalk.green(event.ended.text) : chalk.red(event.ended.text));
  });
}

/** Warm `/model` while the composer is up, so the first open is not a wait.
 * Re-warmed when the chat's provider or account changes (see the loop). */
function createCatalogWarmer(onCommands?: (target: HarnessSession) => void): ChatWindow['warmCatalogFor'] {
  let warmedCatalogKey = '';
  return (target: HarnessSession, targetState: HarnessState): void => {
    const key = `${target.nativeHarness ?? ''}\0${target.provider ?? ''}\0${target.accountId ?? ''}`;
    if (key === warmedCatalogKey) return;
    warmedCatalogKey = key;
    const harness = sessionOrProviderHarness(target);
    const account = target.accountId ? targetState.accounts.find((item) => item.id === target.accountId) : undefined;
    warmNativeModelCatalog(harness, account);
    // The harness's own commands for the / menu, before this chat's first turn.
    void probeVendorCommands(harness, account).then((learnt) => { if (learnt) onCommands?.(target); });
  };
}

/** The status line's usage: the Gateway's credit, or the account's reading. */
export function createUsageRefresher(config: Conf, terminal: TerminalHarnessPrompter | undefined): ChatWindow['refreshUsage'] {
  // Only for the chat on screen, and only one that is here. A chat on another machine (remote/terminal-chat.ts) is on screen
  // in this same window -- after a /machine move, under the same id, its record here marked moved -- and its usage is that
  // machine's, sent by it: this window's 15 s tick, still reading the record here, drew this machine's account over it, and the
  // other machine's reading took it away again. A chat on the PC showed this machine's Claude usage, on and off.
  const onScreen = (target: HarnessSession): boolean => {
    if (!terminal || TERMINAL.active !== terminal || target.movedTo) return false;
    const shown = terminal.currentSession;
    return !shown || (shown.id === target.id && !shown.movedTo);
  };
  return (target: HarnessSession, targetState: HarnessState, afterTurn = false): void => {
    if (!terminal || !onScreen(target)) return;
    // A Gateway conversation's allowance is its credit.
    if (isGatewayService(target)) {
      void gatewayCreditLabel(config, { fresh: afterTurn }).then((label) => {
        const status = gatewayConversationUsageLabel(conversationCost(targetState, target.id), label);
        if (onScreen(target)) terminal.usage(status);
      }).catch(quiet('commands/ai/interactive/window'));
      return;
    }
    void nativeUsageReading(target, targetState).then((reading) => {
      // A turn parked for the reset says so instead of when it comes back.
      if (onScreen(target)) terminal.usage(reading?.label, target.resumeAt ? resumeWaitLabel(target.resumeAt) : usageResetLabel(reading?.windows));
    }).catch(quiet('commands/ai/interactive/window'));
  };
}

/** Watch for a newer build on disk and keep the usage fresh: the 15 s tick and the two ways out of the window. */
/** The installed build's fingerprint, read again for a moment while there is none: the install swaps its directory with two
 * renames (install-local.mjs), and a window that started between them -- as one reloading onto that very install does -- read
 * nothing. With no fingerprint to compare, it never saw a newer build again: no automatic reload, and `/restart` said it was
 * already on the newest (a window ran the build of 06:38 all day, every sign-in fix missing). */
function settledBuild(): string | undefined {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const build = currentWorkerBuild();
    if (build !== undefined) return build;
    Atomics.wait(pause, 0, 0, 20);
  }
  return undefined;
}

function startBuildWatch(
  terminal: TerminalHarnessPrompter | undefined, ref: WindowRef, refreshUsage: ChatWindow['refreshUsage'], stopLockNotices: (() => void) | undefined,
): Pick<ChatWindow, 'beginBuildReplace' | 'releaseWindow'> {
  // This process's runtime fingerprint, including its build and shared MCP
  // config (registry.ts). The terminal cannot hot-swap either after startup.
  // When either changes, this process re-execs onto the same chat at a quiet
  // moment: an idle composer, or the board after running chats finish.
  const startupBuild = settledBuild();
  let updateSeen = false;
  let usageInterval: ReturnType<typeof setInterval> | undefined;
  /** Let go on both ways out: leaving, and handing over to a newer build. */
  const releaseWindow = async (): Promise<void> => {
    registerBuildReplacer(undefined);
    if (usageInterval) clearInterval(usageInterval);
    stopLockNotices?.();
    await closeAllWorkerClients().catch(quiet('commands/ai/interactive/window'));
    await closePersistentTransport().catch(quiet('commands/ai/interactive/window'));
    // The one SSH connection per other machine the window kept for its
    // lists and moves: the bridges there exit as their stdin closes.
    await import('../../../remote/connection.js').then((remote) => remote.closeWindowMachines()).catch(quiet('commands/ai/interactive/window'));
    // Nothing it showed keeps a local model up, even if this process lives
    // on (the exit hook covers a hard exit).
    await reconcileLocalModelLeases(undefined).catch(quiet('commands/ai/interactive/window'));
  };
  const newerBuild = (): boolean => Boolean(startupBuild && currentWorkerBuild() !== startupBuild);
  const beginBuildReplace = (force = false): Promise<void> | undefined => {
    if (!terminal || (!force && !newerBuild())) return undefined;
    const sessionId = ref.id;
    const draft = ephemeralSession(sessionId);
    return replaceCliWithNewBuild({
      sessionId,
      ...(draft ? { draft } : {}),
      closeUi: () => terminal.close(),
      typed: () => terminal.composer.text,
      release: async () => {
        await releaseWindow();
        // The chat stays. Discarding a blank one here would make the new
        // process's `sessions resume` miss it.
        await releaseConversationClaim(sessionId).catch(quiet('commands/ai/interactive/window'));
      },
    });
  };
  // `/restart` is the user's word: with no reading of the build this window started on, it cannot be compared, so it reloads.
  registerBuildReplacer(() => beginBuildReplace(startupBuild === undefined));
  /** When a newer build was first seen and this window could not take it: said once if it stays that way. */
  let waitingSince: number | undefined;
  let toldWaiting = false;
  const noteNewerBuild = (): void => {
    if (!newerBuild()) return;
    if (!updateSeen) {
      updateSeen = true;
      waitingSince = Date.now();
      // Unattached workers notice the rebuild themselves. A worker a window
      // keeps attached -- one never idle enough to re-exec (a draft, a
      // picker) -- is reached only by this ask.
      void retireStaleWorkers().catch(quiet('commands/ai/interactive/window'));
    }
    if (terminal?.idleForBuildReplace()) { void beginBuildReplace(); return; }
    // A window that is never idle -- a turn or agents running for hours -- never swaps by itself, and said nothing of it: it ran an old
    // build all day. Said once, after a while, with the way out.
    if (terminal && shouldTellStale(waitingSince, toldWaiting, Date.now())) {
      toldWaiting = true;
      terminal.activity('ClikCode or its shared tool configuration changed while this window was busy. /restart reloads it; the chat stays and what is running keeps running.');
    }
  };
  // Without this tick, usage only ever refreshed at session-open and right after
  // each submitted message -- fine for a quick back-and-forth, but a long
  // turn or an idle stretch between messages left the number sitting there
  // stale for however long that gap was. nativeUsageReading decides whether
  // asking costs anything: it reuses a reading until a window it describes
  // resets or a turn starts on the account (in any terminal), and holds a
  // balance or a failed probe briefly. This is what asks. It also notices a
  // newer build.
  usageInterval = terminal ? setInterval(() => {
    noteNewerBuild();
    // Only a terminal being looked at asks: every open window asking every
    // 15 s was a vendor process and an index write per account, per window.
    // The first tick after focus comes back catches up.
    if (terminal.lookedAway()) return;
    void readState({ transcripts: [] }).then((latestState) => {
      const latest = latestState.sessions.find((item) => item.id === ref.id);
      if (latest) refreshUsage(latest, latestState);
      // The other accounts too, but only one whose quota may have come back:
      // otherwise an account that ran out showed its last "0% left" until
      // someone happened to open the picker, and read as spent for hours.
      return recheckRecoveredAccounts(latestState);
    }).catch(quiet('commands/ai/interactive/window'));
    // How soon the status line shows a turn another terminal ran on this
    // account, or a window that reset.
  }, 15_000) : undefined;
  return { releaseWindow, beginBuildReplace };
}
