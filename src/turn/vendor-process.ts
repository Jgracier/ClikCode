/** Reusable vendor processes. */
import { platformsAtOpen } from '../platform/leases.js';
import { check, lifecycle, quiet, fallback } from '../runtime/lifecycle-log.js';
import { createCodexSession } from '../harness/transport/codex-app-server.js';
import { createAcpSession } from '../harness/transport/acp-client.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../harness/definition.js';
import type { HarnessAvailableCommand } from '../harness/events/turn-observer.js';
import type { HarnessTurnTransport } from '../harness/transport/select.js';
import type { CodexSession } from '../harness/transport/codex-app-server.js';
import type { AcpSession } from '../harness/transport/acp-client.js';
import type { VendorBackgroundTurn, VendorBackgroundTurnHandler } from '../harness/transport/background-turn.js';
import { outOfTurnRecorder } from './out-of-turn-record.js';
import type { OutOfTurnRelay } from '../harness/transport/background-turn.js';
import { retiredHeldAgentCount } from '../harness/transport/native/held-vendor.js';
import type { EndedFrom, EndedWork, RunningWork } from '../harness/transport/handoff-work.js';
import { observeAccountHealth, type AccountMoveEffects } from './account-evidence.js';
import type { AccountFailureKind } from './failover.js';
import type { ReapedCommand } from '../harness/transport/persistent-session.js';

/** ACP `available_commands_update`, per ClikCode session, for the slash registry. */
export const nativeAvailableCommands = new Map<string, readonly HarnessAvailableCommand[]>();
export function sessionNativeCommands(sessionId: string): readonly HarnessAvailableCommand[] {
  return nativeAvailableCommands.get(sessionId) ?? [];
}

interface PersistentTransport { key: string; transport: HarnessTurnTransport; session: CodexSession | AcpSession }
export const persistentTransports = new Map<string, PersistentTransport>();
/** Test seam: the transport session factories. */
export const TRANSPORT_SESSIONS = { codex: createCodexSession, acp: createAcpSession };

/** Who receives the work a persistent vendor does between ClikCode turns
 * (harness/transport/background-turn.ts), per ClikCode session. The session
 * worker registers here; without a registration that work is not surfaced. */
/** Who handles what a vendor says out of turn, per conversation: the session worker (records it and
 * tells every window). Without one the text is only recorded. */
const outOfTurnHandlers = new Map<string, OutOfTurnRelay>();
export function setOutOfTurnHandler(sessionId: string, handler: OutOfTurnRelay | undefined): void {
  if (handler) outOfTurnHandlers.set(sessionId, handler);
  else outOfTurnHandlers.delete(sessionId);
}
const outOfTurnFor = (sessionId: string): OutOfTurnRelay => {
  const record = outOfTurnRecorder(sessionId);
  return (said) => { const handler = outOfTurnHandlers.get(sessionId); if (handler) handler(said); else void record(said); };
};

/** Who answers for work a vendor process ran, per conversation: the session worker, which turns each
 * end the conversation must hear of into a notification on the account the conversation is on now.
 * `from` is the process's harness and account, and whether the conversation had left it. */
export type WorkEndedHandler = (ended: readonly EndedWork[], from: EndedFrom) => void;
const workEndedHandlers = new Map<string, WorkEndedHandler>();
export function setWorkEndedHandler(sessionId: string, handler: WorkEndedHandler | undefined): void {
  if (handler) workEndedHandlers.set(sessionId, handler);
  else {
    // The conversation's worker is going: what it was told of goes with it.
    workEndedHandlers.delete(sessionId);
    ledgers.delete(sessionId);
    ledgerQueue.delete(sessionId);
  }
}

/** What taking a conversation off a spent account touches here: its vendor processes. */
const accountMoveEffects: AccountMoveEffects = {
  leave: (sessionId, accountId) => leavePersistentTransport(sessionId, { accountId }),
  refuseTurn: (sessionId, accountId, error) => {
    const live = persistentTransports.get(sessionId);
    return live !== undefined && keyOwner(live.key).accountId === accountId && live.session.failTurn(error);
  },
};

/** Evidence from outside a turn about the conversation's account (turn/account-evidence.ts
 * observeAccountHealth), with the vendor processes this module owns. */
export function observeSessionAccount(input: Parameters<typeof observeAccountHealth>[0]): Promise<AccountFailureKind> {
  return observeAccountHealth(input, accountMoveEffects);
}

/** What the ledger has of a piece of work that ended: the evidence it was last reported with, and
 * whether the conversation has been told. */
interface LedgerEntry { failure: string; told: boolean }
const LEDGER_LIMIT = 500;
const ledgers = new Map<string, Map<string, LedgerEntry>>();
/** Reports of one conversation are taken one at a time, in order. */
const ledgerQueue = new Map<string, Promise<void>>();

/** THE ONE LEDGER OF FINISHED WORK. Every transport reports what ended in its processes here -- a
 * live ACP or Codex child, a process the conversation left (retired), a held stream-json CLI, an
 * Amp stream -- as an EndedWork whose `failure` is the structured evidence of why it stopped
 * (harness/transport/handoff-work.ts). Here, once and the same for all of them:
 *  1. the evidence goes to the account-health observer: a quota refusal marks the account spent
 *     (once, however often it is reported) and moves the conversation off it now;
 *  2. the worker is told, so it hands the cut-off work to the account the conversation is on now:
 *     always for a process the conversation has left; for one it is still in, only an agent the
 *     account's usage cut off -- the vendor answers its other ends itself.
 * A second report of work already in the ledger changes nothing, unless it brings evidence the
 * first did not. */
export function reportEndedWork(sessionId: string, ended: readonly EndedWork[], from: EndedFrom = {}): void {
  if (!ended.length) return;
  const run = (ledgerQueue.get(sessionId) ?? Promise.resolve()).then(async () => {
    const ledger = ledgers.get(sessionId) ?? new Map<string, LedgerEntry>();
    ledgers.set(sessionId, ledger);
    const toTell: EndedWork[] = [];
    for (const work of ended) {
      const key = `${from.accountId ?? ''}:${work.kind}:${work.id}`;
      const previous = ledger.get(key);
      const failure = JSON.stringify(work.failure ?? null);
      if (previous && previous.failure === failure) continue;
      const entry: LedgerEntry = { failure, told: previous?.told ?? false };
      ledger.set(key, entry);
      if (ledger.size > LEDGER_LIMIT) ledger.delete(ledger.keys().next().value!);
      const kind = work.failure && from.accountId
        ? await observeSessionAccount({ sessionId, accountId: from.accountId, evidence: work.failure, source: work.kind, ...(from.harness ? { harness: from.harness } : {}) })
        : undefined;
      if (entry.told) continue;
      if (from.retired || kind === 'quota-exhausted') { entry.told = true; toTell.push(work); }
    }
    if (toTell.length) workEndedHandlers.get(sessionId)?.(toTell, from);
  }).catch(quiet('turn/vendor-process'));
  ledgerQueue.set(sessionId, run);
}
/** The harness and account a child key (vendorChildKey) was made for. */
function keyOwner(key: string): { harness?: string; accountId?: string } {
  try {
    const [harness, accountId] = JSON.parse(key) as unknown[];
    return { ...(typeof harness === 'string' ? { harness } : {}), ...(typeof accountId === 'string' ? { accountId } : {}) };
  } catch { return {}; }
}

/** The options every vendor child of `sessionId` is made with. */
function childOptions(sessionId: string, key: string) {
  return {
    backgroundTurns: (turn: VendorBackgroundTurn) => vendorBackgroundTurnHandlers.get(sessionId)?.(turn),
    outOfTurn: outOfTurnFor(sessionId),
    workEnded: (ended: readonly EndedWork[], via: { retired: boolean }) => {
      reportEndedWork(sessionId, ended, { ...keyOwner(key), retired: via.retired });
      retiredWorkChanged(sessionId);
    },
  };
}

const vendorBackgroundTurnHandlers = new Map<string, VendorBackgroundTurnHandler>();
export function setVendorBackgroundTurnHandler(sessionId: string, handler: VendorBackgroundTurnHandler | undefined): void {
  if (handler) vendorBackgroundTurnHandlers.set(sessionId, handler);
  else vendorBackgroundTurnHandlers.delete(sessionId);
}
/** The registered receiver, if any: a transport that can only hand work over
 * when someone will show it (native/held-vendor.ts) asks first. */
export function vendorBackgroundTurnHandlerFor(sessionId: string): VendorBackgroundTurnHandler | undefined {
  return vendorBackgroundTurnHandlers.get(sessionId);
}

/** Everything a vendor child was started with that a later turn must match
 * to reuse it: its harness, the account and the sign-in it holds, the
 * profile environment, and the working directory. */
export function vendorChildKey(
  harness: AiLocalHarnessDefinition, account: AiHarnessAccount, environment: Readonly<Record<string, string>>, workspace: string | undefined,
): string {
  return JSON.stringify([harness.command, account.id, account.signedInAt, environment, workspace, platformsAtOpen()]);
}

/** One live child per open ClikCode session, keyed by everything that makes a
 * child reusable (harness, account, profile env, cwd). A different key closes
 * the old child first, which is what covers account/harness/cwd changes. */
export function persistentTransportFor(sessionId: string, transport: HarnessTurnTransport, key: string): PersistentTransport {
  const existing = persistentTransports.get(sessionId);
  if (existing && existing.key === key && existing.transport === transport) return existing;
  if (existing) void leaveTransport(sessionId, existing);
  // A standby opened for exactly this launch (prepareAcpStandby) becomes the
  // live child: its agent is started and its thread loaded already.
  const standby = standbyTransports.get(sessionId);
  if (standby && standby.transport.key === key && standby.transport.transport === transport) {
    standbyTransports.delete(sessionId);
    persistentTransports.set(sessionId, standby.transport);
    return standby.transport;
  }
  const background = childOptions(sessionId, key);
  const created: PersistentTransport = {
    key, transport, session: transport === 'codex-app-server' ? TRANSPORT_SESSIONS.codex(background) : TRANSPORT_SESSIONS.acp(background),
  };
  persistentTransports.set(sessionId, created);
  return created;
}

/** How many background agents the conversation's live process runs now: each is about to spend
 * what a turn does on the same account, which the next turn's choice of account weighs
 * (account-burn.ts). */
export async function runningAgentCount(sessionId: string): Promise<number> {
  const work = await persistentTransports.get(sessionId)?.session.runningWork().catch(fallback('turn/vendor-process', []));
  return (work ?? []).filter((item) => item.kind === 'agent').length;
}

/** End the conversation's background commands by pid (the stale ones, or all); what was ended is returned and logged. */
export async function reapPersistentCommands(sessionId: string, which: 'stale' | 'all', reason: string): Promise<ReapedCommand[]> {
  const sessions = [persistentTransports.get(sessionId), ...retiredTransports.get(sessionId) ?? []];
  const reaped: ReapedCommand[] = [];
  for (const transport of sessions) reaped.push(...await transport?.session.reapCommands?.(which, reason).catch(fallback('turn/vendor-process', [] as ReapedCommand[])) ?? []);
  return reaped;
}

export function hasPersistentTransport(sessionId: string): boolean {
  return persistentTransports.has(sessionId);
}

/** Processes a conversation left with work still running in them (leavePersistentTransport). */
const retiredTransports = new Map<string, Set<PersistentTransport>>();

/** A vendor process whose work status cannot be read (backgroundWorkRunning failed) is kept for that work --
 * closing it might cut off a running command -- but not forever: after UNREADABLE_STRIKES unreadable checks in
 * a row, or UNREADABLE_MAX_MS since the first of them, it is stopped (its commands reaped, the process closed)
 * and logged `stopped: status unreadable`. A check that reads resets the count. */
export const UNREADABLE_STRIKES = 3;
export const UNREADABLE_MAX_MS = 10 * 60_000;
const unreadable = new WeakMap<PersistentTransport, { count: number; since: number }>();

/** Stops a process whose status stayed unreadable past the bound, through the reap path, and forgets it. */
async function stopUnreadable(sessionId: string, transport: PersistentTransport, reason: string): Promise<void> {
  const why = 'stopped: status unreadable';
  lifecycle('vendor.stopped', { session: sessionId, reason: why, detail: reason.slice(0, 200) });
  if (persistentTransports.get(sessionId) === transport) persistentTransports.delete(sessionId);
  const retired = retiredTransports.get(sessionId);
  if (retired?.delete(transport)) {
    if (!retired.size) retiredTransports.delete(sessionId);
    retiredWorkChanged(sessionId);
  }
  await transport.session.reapCommands?.('all', why).catch(quiet('turn/vendor-process'));
  await transport.session.close().catch(quiet('turn/vendor-process'));
}

/** Whether `transport` still runs work its vendor started. Unreadable counts as running, within the bound
 * above; past it the process is stopped and this answers false (runtime/lifecycle-log.ts Check). */
export async function transportWorkRunning(sessionId: string, transport: PersistentTransport): Promise<boolean> {
  if (!transport.session.backgroundWorkRunning) return false;
  const status = await check('turn/vendor-process', transport.session.backgroundWorkRunning());
  if (status.known) { unreadable.delete(transport); return status.value; }
  const now = Date.now();
  const strikes = unreadable.get(transport) ?? { count: 0, since: now };
  strikes.count += 1;
  unreadable.set(transport, strikes);
  if (strikes.count < UNREADABLE_STRIKES && now - strikes.since < UNREADABLE_MAX_MS) return true;
  unreadable.delete(transport);
  await stopUnreadable(sessionId, transport, status.reason);
  return false;
}

/** The retired processes of `sessionId` still running work; the rest are forgotten (each closes itself once its
 * work is done -- persistent-session.ts retire). */
async function retiredRunning(sessionId: string): Promise<PersistentTransport[]> {
  const set = retiredTransports.get(sessionId);
  if (!set) return [];
  const running: PersistentTransport[] = [];
  for (const retired of [...set]) {
    if (await transportWorkRunning(sessionId, retired)) running.push(retired);
    else set.delete(retired);
  }
  if (!set.size) retiredTransports.delete(sessionId);
  return running;
}

/** Whether work this session's vendors started is still running -- in the process the conversation
 * uses, or one it left: its worker stays up for it rather than ending it. */
export async function persistentWorkRunning(sessionId: string): Promise<boolean> {
  const live = persistentTransports.get(sessionId);
  if (live && await transportWorkRunning(sessionId, live)) return true;
  if (retiredHeldAgentCount(sessionId) > 0) return true;
  return (await retiredRunning(sessionId)).length > 0;
}

/** Whether the vendor processes of `sessionId` are known to run nothing: none open, or the open one reads its own work and says
 * none (and none left behind). False when the open one cannot say. For a worker whose record still claims background work. */
export async function vendorKnownIdle(sessionId: string): Promise<boolean> {
  const live = persistentTransports.get(sessionId);
  if (live && !live.session.backgroundWorkRunning) return false;
  return !(await persistentWorkRunning(sessionId));
}

/** Who is told what the processes a conversation left still run (the session worker: a list shows
 * the conversation working while they do). */
type RetiredWorkListener = (work: { agents: number; terminals: number }) => void;
const retiredWorkListeners = new Map<string, RetiredWorkListener>();
export function setRetiredWorkListener(sessionId: string, listener: RetiredWorkListener | undefined): void {
  if (listener) retiredWorkListeners.set(sessionId, listener);
  else retiredWorkListeners.delete(sessionId);
}
/** Tell the listener what `sessionId`'s retired processes run now. */
export function retiredWorkChanged(sessionId: string): void {
  const listener = retiredWorkListeners.get(sessionId);
  if (!listener) return;
  const work = { agents: 0, terminals: 0 };
  for (const retired of retiredTransports.get(sessionId) ?? []) {
    work.agents += retired.session.retiredWork.agents;
    work.terminals += retired.session.retiredWork.terminals;
  }
  work.agents += retiredHeldAgentCount(sessionId);
  try { listener(work); } catch { /* fail-open-ok: the owner's bookkeeping */ }
}

/** The agents this conversation's vendor process is running now (not its commands), for a worker that is about to close it. */
export async function runningVendorAgents(sessionId: string): Promise<RunningWork[]> {
  const live = persistentTransports.get(sessionId);
  if (!live) return [];
  return (await live.session.runningWork().catch(fallback('turn/vendor-process', [] as RunningWork[]))).filter((work) => work.kind === 'agent');
}

/** Retire `live` (persistent-session.ts retire) when it still runs work, else close it. */
async function leaveTransport(sessionId: string, live: PersistentTransport): Promise<void> {
  // Whether it still runs work could not be read: kept with the retired ones, whose unreadable status is
  // bounded (transportWorkRunning), rather than closed under what may be running.
  const retired = await check('turn/vendor-process', live.session.retire());
  if (!retired.known || retired.value) {
    const set = retiredTransports.get(sessionId) ?? new Set<PersistentTransport>();
    set.add(live);
    retiredTransports.set(sessionId, set);
    retiredWorkChanged(sessionId);
    return;
  }
  await live.session.close().catch(quiet('turn/vendor-process'));
}

/** The conversation is moving off its vendor process -- another account, provider, workspace or
 * sign-in. Nothing that process runs is waited on, and nothing is killed: work still running stays
 * with it, and its end is told to the conversation's account of the moment (setWorkEndedHandler). */
export async function leavePersistentTransport(sessionId: string, only?: { accountId: string }): Promise<void> {
  const live = persistentTransports.get(sessionId);
  if (!live) return;
  // Only the process on that account: by now the conversation may run on another's.
  if (only && keyOwner(live.key).accountId !== only.accountId) return;
  persistentTransports.delete(sessionId);
  await leaveTransport(sessionId, live);
}

/** End this session's vendor processes and their work (a stop, a closing worker); every session's
 * when `sessionId` is undefined. */
export async function closePersistentTransport(sessionId?: string): Promise<void> {
  // Everything at once (the worker going away): standbys too.
  if (sessionId === undefined) await Promise.all([...standbyTransports.keys()].map((id) => closeStandby(id)));
  const ids = sessionId === undefined ? [...new Set([...persistentTransports.keys(), ...retiredTransports.keys()])] : [sessionId];
  await Promise.all(ids.map(async (id) => {
    const live = persistentTransports.get(id);
    const retired = [...retiredTransports.get(id) ?? []];
    retiredTransports.delete(id);
    if (live) persistentTransports.delete(id);
    await Promise.all([live, ...retired].map((item) => item?.session.close().catch(quiet('turn/vendor-process'))));
    if (retired.length) retiredWorkChanged(id);
  }));
}

/** A second vendor child per ClikCode session, opened for the account a
 * failover would move to while the current account's turn runs: its agent
 * started and initialized. Threads are carried and loaded only on failover. */
interface StandbyTransport { accountId: string; transport: PersistentTransport; ready: Promise<boolean> }
const standbyTransports = new Map<string, StandbyTransport>();

/** The standby for `sessionId`, if one was opened for `accountId`. */
export function standbyFor(sessionId: string, accountId: string): StandbyTransport | undefined {
  const standby = standbyTransports.get(sessionId);
  return standby?.accountId === accountId ? standby : undefined;
}

/** Open a standby: `prepare` runs the session up to the prompt on it. */
export function openStandby(sessionId: string, accountId: string, transport: HarnessTurnTransport, key: string,
  prepare: (session: CodexSession | AcpSession) => Promise<void>): StandbyTransport {
  void closeStandby(sessionId);
  const background = childOptions(sessionId, key);
  const created: PersistentTransport = {
    key, transport, session: transport === 'codex-app-server' ? TRANSPORT_SESSIONS.codex(background) : TRANSPORT_SESSIONS.acp(background),
  };
  const standby: StandbyTransport = {
    accountId, transport: created,
    ready: prepare(created.session).then(() => true, () => {
      // A standby that could not be prepared is no standby: the failover
      // takes the ordinary path.
      if (standbyTransports.get(sessionId) === standby) void closeStandby(sessionId);
      return false;
    }),
  };
  standbyTransports.set(sessionId, standby);
  return standby;
}

/** Close the standby for `sessionId`, if one is open and was not taken up. */
export async function closeStandby(sessionId: string): Promise<void> {
  const standby = standbyTransports.get(sessionId);
  if (!standby) return;
  standbyTransports.delete(sessionId);
  await standby.transport.session.close().catch(quiet('turn/vendor-process'));
}
