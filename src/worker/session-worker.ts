/** The worker process itself: one per active conversation, owning turn
 * execution and exiting on its own once genuinely idle and unwatched.
 *
 * Spawned detached (`spawnSessionWorker` in client.ts), with no TTY of its
 * own -- everything here operates on HarnessSession/HarnessState, never a
 * terminal, which is what makes "a client disconnects" an ordinary event
 * instead of something to survive with signal-ignoring tricks the way the
 * single-process design this replaces needed (see the SIGHUP/SIGINT block
 * this is meant to eventually make deletable, commands/ai/interactive.ts).
 *
 * This file builds the worker and wires its parts, which share one
 * WorkerContext (worker-context.ts): worker-io (reading the conversation),
 * worker-idle (idle exit, vendor idle close, retirement), worker-queue
 * (queued turns and `submit`), worker-turn (one turn), worker-commands and
 * worker-live-commands (what windows send), worker-server (the socket) and
 * worker-shutdown.
 */
import type { BackgroundCommand } from '../harness/protocol/background-agents.js';
import { createKeepWarm } from './cache-keepwarm.js';
import { dropRetiredVendorMcp, homeForOwnState } from '../harness/retired-mcp.js';
import { checkSync, lifecycle, quiet, type Check } from '../runtime/lifecycle-log.js';
import { LEGACY_INTERRUPTED_TURN_REQUEST } from '../turn/failover-prompt.js';
import { statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import Conf from 'conf';
import { randomUUID } from 'node:crypto';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { enqueueSessionTurn } from '../turn/checkpoint.js';
import { setOutOfTurnHandler, setRetiredWorkListener, setVendorBackgroundTurnHandler, setWorkEndedHandler } from '../turn/vendor-process.js';
import { createWorkEndedHandler } from './handed-off-work.js';
import { BroadcastObserver } from './broadcast-observer.js';
import { createVendorBackgroundRunner } from './vendor-background.js';
import { createResumeWaiter } from './resume-wait.js';
import { installSystemdRunShim, separateFromForeground } from './own-scope.js';
import { startCpuGuard } from './cpu-guard.js';
import { startResourceGuard } from './resource-guard.js';
import { cgroupProbe, processProbe } from './resource-probes.js';
import { createCommandSweep } from './command-groups.js';
import { useConversationTmp } from './conversation-tmp.js';
import { startDiskWatch } from './disk-watch.js';
import { startIoGuard } from './io-guard.js';
import { startIdleServices } from './idle-services.js';
import { startStateSweep } from './state-sweep.js';
import { sendResourceNote, startGuardian } from './guardian.js';
import { startStuckWatchdog } from './stuck-watchdog.js';
import { LiveSettings } from '../turn/live-settings.js';
import { sessionState } from '../agent/session-state.js';
import { stateDirectory } from '../session/store/paths.js';
import { CONVERSATION_HANDOFF_REASON, announceWorkerReady, conversationHandoffRequested, takeWorkerReadyFd, watchHandoffRequest, generateWorkerToken, socketPathFor, takeConversation, workerIsReachable, writeWorkerRecord, runningBuild, type ConversationHold, type WorkerRuntimeRecord } from './registry.js';
import { persistentWorkRunning } from '../turn/vendor-process.js';
import type { ConnectionState, WorkerContext } from './worker-context.js';
import { createWorkerIo } from './worker-io.js';
import { BUILD_WATCH_MS, createIdleControl } from './worker-idle.js';
import { createWorkerQueue } from './worker-queue.js';
import { createTurnRunner } from './worker-turn.js';
import { createCommandHandler } from './worker-commands.js';
import { createWorkerServer } from './worker-server.js';
import { reconcileAgents } from '../agent/agent-registry.js';
import { createShutdown } from './worker-shutdown.js';
import { createOutOfTurnRelay } from './out-of-turn.js';
import { createResourceNoteDelivery } from './resource-note-delivery.js';
import { sleep } from '../runtime/sleep.js';

/** This conversation for this worker, or undefined when another worker has
 * it. A scripted turn running in-process (worker/scripted-send.ts) is waited
 * out: its conversation comes to a worker the moment it ends. */
/** A command is in a group of its own within this long of starting. */
const COMMAND_SWEEP_MS = 1_000;
/** A handoff request the file watch did not report is seen within this long. */
const HANDOFF_CHECK_MS = 10_000;

/** How long a starting worker waits for a scripted turn or command that holds
 * its conversation before it gives up (such a turn can run for minutes). */
const OWN_CONVERSATION_MAX_WAIT_MS = 30 * 60 * 1000;

export async function ownConversation(
  sessionId: string, maxWaitMs = OWN_CONVERSATION_MAX_WAIT_MS, take: typeof takeConversation = takeConversation,
): Promise<ConversationHold | undefined> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const taken = await take(sessionId, 'worker');
    if ('hold' in taken) return taken.hold;
    // A worker on this machine already serves it. One on another machine is asked to hand the lease over
    // (conversationHandoffRequested below, in its own worker), so this one waits for it.
    if (taken.holder.kind === 'worker' && taken.holder.host === hostname()) return undefined;
    if (Date.now() >= deadline) {
      throw new Error(`the conversation ${sessionId} is still held by a ${taken.holder.kind} (pid ${taken.holder.pid}) after ${Math.round(maxWaitMs / 1000)}s; the worker did not start`);
    }
    await sleep(250);
  }
}

/** When the worker record's background work is rewritten: when what runs
 * changes -- the counts, which commands (by pid), and whether one went stale.
 * Not their cpu or last output, which change on every report: each rewrite is
 * a write and every open list reading the directory again. A list shows those
 * as of the last rewrite. */
export function backgroundSignature(value: { agents?: number; terminals?: number; workflows?: number; commands?: BackgroundCommand[] } | undefined): string {
  return `${value?.agents ?? 0}/${value?.terminals ?? 0}/${value?.workflows ?? 0}/${(value?.commands ?? []).map((item) => `${item.pid}:${item.stale ?? ''}`).join(',')}`;
}

/** `warm`: started for a chat that just moved here (worker/client.ts
 * warmSessionWorker): it gets the conversation ready for its first turn. */
export async function runSessionWorker(sessionId: string, options: { warm?: boolean } = {}): Promise<void> {
  // Before anything this worker starts could inherit it (client.ts launchWorker).
  const readyFd = takeWorkerReadyFd();
  const config = new Conf({ projectName: 'clikcode', configFileMode: 0o600 });
  const state = await readState({ transcripts: [sessionId] });
  const session = state.sessions.find((item) => item.id === sessionId);
  // Deleted (or never stored) before this worker got here: nothing to run,
  // which is not a crash.
  if (!session) { lifecycle('worker.no-session'); return; }
  // Profiles still naming removed ClikCode commands (conversations-mcp and
  // the rest) are rewritten once. It does not wait on the turn.
  void dropRetiredVendorMcp(stateDirectory(), homeForOwnState(stateDirectory())).catch((error: unknown) => lifecycle('mcp.retired', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) }));

  // Two windows that both found no worker each spawn one: the second to get
  // here exits, and the spawning window finds the first by its record.
  const hold = await ownConversation(sessionId);
  if (!hold) return;
  // Before any vendor process exists, so all of the agent's work is born
  // outside the window that spawned this worker (own-scope.ts).
  const placement = await separateFromForeground(sessionId);
  // Names this worker's owner on every tab it holds in the shared Chrome (agent/computer/tab-registry.ts).
  process.env.CLIKCODE_SESSION_ID = sessionId;
  if (process.platform === 'linux' && process.env.CLIKCODE_OWN_SCOPE !== '0') installSystemdRunShim();
  // Temp files on disk, not in RAM-backed /tmp, for everything the agent runs.
  useConversationTmp(sessionId);
  const socketPath = socketPathFor(sessionId);
  // A worker that still answers at the path keeps the conversation, even
  // without a hold (its owner file lost or judged stale). Anything else at
  // the path is left over from a worker that is gone, and binding over it is safe.
  if (await workerIsReachable(socketPath)) { await hold.release(); return; }
  await unlink(socketPath).catch(quiet('worker/session-worker'));
  const observer = new BroadcastObserver();
  observer.sessionId = sessionId;
  const token = generateWorkerToken();
  /** The state directory this worker started in, by identity. A path that
   * exists again is not the same home: the worker's own writes (a log, a
   * record) recreate a deleted one, which made a path check pass for the
   * whole idle time while the sandbox that owned it was long gone. */
  const homeIdentity = (): Check<string | undefined> => checkSync('worker/session-worker', () => {
    const stat = statSync(stateDirectory());
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
  }, { absentAs: undefined });
  const started = homeIdentity();
  const startedHome = started.known ? started.value : undefined;

  const ctx = {
    sessionId, config, observer, token, hold, socketPath,
    agentSession: sessionState(stateDirectory(), sessionId),
    liveSettings: new LiveSettings(session),
    connections: new Map<ConnectionState['socket'], ConnectionState>(),
    // Gone only when known gone or replaced: a home that cannot be stat'd now (EACCES, EIO) does not end the worker.
    homeGone: () => { const now = homeIdentity(); return started.known && now.known && now.value !== startedHome; },
    spawnedBuild: runningBuild(),
    turnRunning: false, activeQueuedTurnId: undefined, draining: false, queuedUserTurn: false, stalledQueuedTurnId: undefined, usageWait: undefined, modelHold: undefined, queueHandover: false,
    idleTimer: undefined, activeController: undefined, activeLiveInput: undefined, activeSubmissions: undefined,
    activeRestoreDraft: undefined, submitsInFlight: 0, shuttingDown: false, pendingCancel: undefined, stopAnnounced: false, resumingTurn: false, retireWhenIdle: false, recordWrite: Promise.resolve(),
    warming: undefined,
  } as Omit<WorkerContext, 'vendorBackground' | 'outOfTurn' | 'resumeWaiter' | 'keepWarm' | 'io' | 'idle' | 'queue' | 'runTurn' | 'shutdown' | 'server'> as WorkerContext;
  ctx.io = createWorkerIo(ctx);

  // --- Vendor background turns (persistent transports) -------------------
  // Work a Codex app-server or ACP agent does between turns: broadcast,
  // persisted, and keeping this worker alive while it runs. See
  // worker/vendor-background.ts. Kept to this block, settled() before a
  // turn, saveSuperseded() and userTurnEnded() in the turn's end, and
  // `vendorBackground.busy` in scheduleIdleExit.
  ctx.vendorBackground = createVendorBackgroundRunner({
    sessionId, observer, userTurnRunning: () => ctx.turnRunning, runningChanged: (since) => ctx.onVendorRunChange?.(since), resumeParked: () => { void ctx.resumeWaiter.check(); }, changed: () => { ctx.idle.vendorUsed(); ctx.idle.scheduleIdleExit(); },
  });
  ctx.outOfTurn = createOutOfTurnRelay(ctx);
  // What the vendor was saying on its own is saved, and its live view ended, before its own turn takes the windows.
  setVendorBackgroundTurnHandler(sessionId, (turn) => { void ctx.outOfTurn.settle().then(() => ctx.vendorBackground.handle(turn)); });
  setOutOfTurnHandler(sessionId, ctx.outOfTurn.relay);
  // Work a process the conversation left runs on, and agents the usage limit cut off: each end is told
  // to the account the conversation is on now (worker/handed-off-work.ts).
  setWorkEndedHandler(sessionId, createWorkEndedHandler(ctx));
  // -------------------------------------------------------------------------
  ctx.idle = createIdleControl(ctx);

  /** A wait an older build parked holds its continuation line, which is
   * never sent: the turn's own request is. */
  const parkedText = async (prompt: string): Promise<string> => prompt === LEGACY_INTERRUPTED_TURN_REQUEST
    ? (await readState({ transcripts: [sessionId] })).sessions.find((item) => item.id === sessionId)?.pendingTurn?.prompt ?? prompt
    : prompt;

  /** A turn parked until the quota resets (worker/resume-wait.ts): sent from
   * here once it has, once. `resumingTurn` marks that turn for the turn runner. */
  ctx.resumeWaiter = createResumeWaiter({
    sessionId, turnRunning: () => ctx.turnRunning || ctx.draining, notice: ctx.io.note, changed: () => ctx.idle.scheduleIdleExit(),
    restore: async (prompt) => {
      const text = await parkedText(prompt);
      if (ctx.observer.attachedCount > 0) { ctx.observer.broadcast({ type: 'restore-draft', text }); return; }
      // Nobody has it open: it waits in the queue, where the next window finds it.
      const latest = await readState({ transcripts: [sessionId] });
      const found = latest.sessions.find((item) => item.id === sessionId);
      if (!found) return;
      const submittedAt = new Date().toISOString();
      enqueueSessionTurn(found, { id: randomUUID(), text: text.trim(), submittedAt }, submittedAt);
      await writeState(latest);
      ctx.io.broadcastQueueChanged();
    },
    send: async (prompt) => {
      const text = await parkedText(prompt);
      ctx.resumingTurn = true;
      if (!ctx.queue.startTurn({ type: 'submit', text, echo: true })) ctx.resumingTurn = false;
    },
  });
  ctx.keepWarm = createKeepWarm({ sessionId, busy: () => ctx.turnRunning || ctx.draining, changed: () => ctx.idle.scheduleIdleExit() });
  ctx.queue = createWorkerQueue(ctx);
  ctx.runTurn = createTurnRunner(ctx);
  ctx.agentSession.onNotification = () => { void ctx.queue.deliverNotifications(); };
  const handleCommand = createCommandHandler(ctx);
  ctx.server = createWorkerServer(ctx, handleCommand);
  ctx.shutdown = createShutdown(ctx);
  // A client on another machine cannot attach to this worker's Unix socket.
  // It requests the shared conversation lease; finish work already running,
  // then release it so that machine's waiting worker can take over. Attached
  // windows do not pin the chat to this host.
  // The request is a file: watched, so an idle worker lets go at once where the filesystem says it
  // changed, and looked at every HANDOFF_CHECK_MS where it does not (a home shared over the network).
  let checkingHandoff = false;
  const checkHandoff = (): void => {
    if (checkingHandoff) return;
    checkingHandoff = true;
    void (async () => {
      if (!await conversationHandoffRequested(sessionId)) return;
      if (ctx.idle.retireBlocker() || await persistentWorkRunning(sessionId)) return;
      await ctx.shutdown(CONVERSATION_HANDOFF_REASON);
    })().catch(quiet('worker/session-worker')).finally(() => { checkingHandoff = false; });
  };
  setInterval(checkHandoff, HANDOFF_CHECK_MS).unref();
  watchHandoffRequest(sessionId, checkHandoff);
  // A loop of its own that never yields would keep this worker -- and what it
  // holds -- forever: a thread ends it (worker/stuck-watchdog.ts).
  startStuckWatchdog(sessionId);
  // Memory and CPU: a nudge near the machine's limit, the command most to
  // blame stopped past it, and its conversation's agent told either way -- into the turn
  // running now, or with the next one (worker/resource-guard.ts, worker/cpu-guard.ts). The same
  // channel tells it when the disk is getting full (worker/disk-watch.ts).
  {
    const deliverNote = createResourceNoteDelivery(ctx);
    // One cgroup per command the agent runs, so the guard reads and stops
    // exactly a command (worker/command-groups.ts).
    const commands = placement?.divided ? createCommandSweep(placement.scopeDir) : undefined;
    if (commands) setInterval(() => { try { commands.sweep(); } catch { /* fail-open-ok: next sweep */ } }, COMMAND_SWEEP_MS).unref();
    // The machine-wide guards run in one worker on the machine (worker/guardian.ts): the memory
    // and CPU guards, which tell each conversation its own note, and the state sweep.
    startGuardian({
      guard: () => {
        // Without a divided scope (macOS, Windows, no systemd user manager) the process table is read instead.
        const probe = placement?.divided ? cgroupProbe(placement.sliceDir, { scopeDir: placement.scopeDir, labels: commands!.labels }) : processProbe();
        const deliver = (note: string, conversation: string): void => {
          if (conversation === sessionId) deliverNote(note);
          else void sendResourceNote(conversation, note).catch(quiet('worker/session-worker'));
        };
        const stopMemory = startResourceGuard({ sessionId, probe, deliver });
        const stopCpu = startCpuGuard({ sessionId, probe, deliver });
        // What ClikCode leaves under its own state directory is removed when old (worker/state-sweep.ts).
        const stopSweep = startStateSweep();
        return () => { stopMemory(); stopCpu(); stopSweep(); };
      },
    });
    if (commands && placement?.scopeDir) startIoGuard({ sessionId, scopeDir: placement.scopeDir, labels: commands.labels, deliver: deliverNote });
    startDiskWatch({ sessionId, paths: [stateDirectory(), session.workspace], deliver: deliverNote });
    if (placement?.divided) startIdleServices({ sessionId, sliceDir: placement.sliceDir, deliver: deliverNote });
  }

  try {
    await new Promise<void>((resolveListening, rejectListening) => {
      ctx.server.once('error', rejectListening);
      ctx.server.listen(socketPath, resolveListening);
    });
  } catch (error) {
    await hold.release();
    throw error;
  }
  const record = {
    pid: process.pid, sessionId, socketPath, installationId: state.installationId, startedAt: new Date().toISOString(), token,
    ...(runningBuild() ? { build: runningBuild() } : {}),
  };
  await writeWorkerRecord(record);
  // Listening, and findable: the window that started this worker stops waiting now.
  announceWorkerReady(readyFd);
  // Agents a worker that died left running: their work is committed to their branches, and the model hears of it.
  void reconcileAgents(stateDirectory(), sessionId).then(async (reports) => {
    if (!reports.length) return;
    await ctx.io.recordNotifications(reports.map((entry) => ({ kind: 'agent' as const, shellId: entry.id, command: entry.label, tail: entry.report, reason: 'interrupted', at: Date.now() })));
    await ctx.queue.deliverNotifications();
  }).catch(quiet('worker/session-worker'));
  // The record carries what a list needs to say about this conversation: an approval it waits on,
  // and background work still running. Each change rewrites the whole of it.
  let awaiting: { title: string; since: string } | undefined;
  let background: WorkerRuntimeRecord['background'];
  let runningTurn: WorkerRuntimeRecord['runningTurn'];
  /** The vendor's own background run: background work like the rest, even when it names none of what runs. */
  let vendorRun: WorkerRuntimeRecord['background'];
  const rewriteRecord = (): Promise<void> => {
    ctx.recordWrite = ctx.recordWrite
      .then(() => writeWorkerRecord({ ...record, ...(awaiting ? { awaitingApproval: awaiting } : {}), ...((background ?? vendorRun) ? { background: background ?? vendorRun } : {}), ...(runningTurn ? { runningTurn } : {}) }, { existing: true }))
      .catch(quiet('worker/session-worker'));
    return ctx.recordWrite;
  };
  ctx.onTurnRunningChange = async (since) => {
    runningTurn = since ? { since } : undefined;
    await rewriteRecord();
  };
  ctx.onVendorRunChange = async (since) => {
    vendorRun = since ? { since } : undefined;
    await rewriteRecord();
  };
  observer.onAwaitingApproval = (awaitingApproval) => { awaiting = awaitingApproval; return rewriteRecord(); };
  // What the vendor process in use says runs, and what processes the conversation left still run
  // (turn/vendor-process.ts retired): both are this conversation's work, and a list shows it working.
  let liveWork: { agents?: number; terminals?: number; workflows?: number; commands?: BackgroundCommand[] } | undefined;
  let leftWork: { agents: number; terminals: number } | undefined;
  const backgroundChanged = (): Promise<void> | undefined => {
    const sum = { agents: (liveWork?.agents ?? 0) + (leftWork?.agents ?? 0), terminals: (liveWork?.terminals ?? 0) + (leftWork?.terminals ?? 0), workflows: liveWork?.workflows ?? 0 };
    const counts = Object.fromEntries(Object.entries(sum).filter(([, count]) => count > 0));
    const commands = sum.terminals && liveWork?.commands?.length ? liveWork.commands : undefined;
    const work = Object.keys(counts).length ? { ...counts, ...(commands ? { commands } : {}) } : undefined;
    if (backgroundSignature(work) === backgroundSignature(background)) return undefined;
    background = work ? { ...work, since: background?.since ?? new Date().toISOString() } as NonNullable<WorkerRuntimeRecord['background']> : undefined;
    return rewriteRecord();
  };
  observer.onBackgroundWork = (work) => { liveWork = work; return backgroundChanged(); };
  ctx.clearLiveWork = () => {
    const dropped = liveWork && (liveWork.agents || liveWork.terminals || liveWork.workflows) ? { agents: liveWork.agents, terminals: liveWork.terminals, workflows: liveWork.workflows } : undefined;
    if (!dropped) return undefined;
    liveWork = undefined;
    void backgroundChanged();
    return dropped;
  };
  setRetiredWorkListener(sessionId, (work) => { leftWork = work; void backgroundChanged(); ctx.idle.scheduleIdleExit(); });
  process.on('SIGTERM', () => { void ctx.shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void ctx.shutdown('SIGINT'); });
  ctx.idle.scheduleIdleExit();
  // A rebuild while this worker sits idle with nobody attached: scheduleIdleExit
  // only runs on attach/detach/turn edges otherwise, so without this a stale
  // worker would wait out the full idle timeout before noticing. This checks
  // the build only: re-arming the idle timer here would restart it every
  // tick, and it would never fire.
  const buildWatch = setInterval(() => {
    // A home that is gone (a test run's, cleaned up) has no conversation to
    // serve or save: whatever this worker was waiting on, it leaves. Two
    // workers lived for days this way, each holding its MCP servers.
    if (ctx.homeGone()) { void ctx.shutdown('its ClikCode home was removed'); return; }
    ctx.idle.leaveIfStaleBuild();
    // Too many workers on the machine: the least recently used idle one goes (worker-idle.ts).
    void ctx.idle.leaveIfOverCap();
  }, BUILD_WATCH_MS);
  buildWatch.unref();
  if (options.warm) handleCommand.warm();
  // A notification a previous worker recorded but never ran.
  void ctx.queue.drainQueue().catch(ctx.queue.reportDrainFailure);
  // A turn parked for the reset by a window, or left by a worker before this.
  void ctx.resumeWaiter.check();
}
