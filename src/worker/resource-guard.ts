/** React to measured memory pressure. A probe owns the platform-specific
 * accounting and stop operation; this controller only chooses and informs. */
import { mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkSync, lifecycle, swallowed, type Check } from '../runtime/lifecycle-log.js';
import { stateDirectory } from '../session/store/paths.js';
import { cgroupProbe, processProbe, type Inventory, type MemorySample, type Probe, type Unit } from './resource-probes.js';

const GIB = 2 ** 30;
const TICK_MS = 2_000;
const NUDGE_AT = 0.85;
const NUDGE_REARM_BELOW = 0.75;
const SETTLE_MS = 15_000;
const STOP_INTERVAL_MS = 20_000;
const EFFECTIVE_SHARE = 0.25;
const SLICE_CEILING_SHARE = 0.97;

interface AgentBudget {
  used: number; limit: number; ratio: number;
  /** Measured as the whole machine's use and the machine has not said it is critical: a guess, which may nudge
   * but never stops a command. */
  guess?: boolean;
}
export function desktopReserve(total: number): number { return Math.max(4 * GIB, total * 0.08); }
export function agentBudget(sample: MemorySample): AgentBudget {
  const byMachine = sample.used + sample.available - desktopReserve(sample.total);
  const bySlice = sample.ceiling ? sample.ceiling * SLICE_CEILING_SHARE : Infinity;
  const limit = Math.max(0, Math.min(byMachine, bySlice));
  const ratio = limit > 0 ? sample.used / limit : Infinity;
  return { used: sample.used, limit, ratio: sample.critical ? Math.max(ratio, 1) : ratio, ...(sample.machineWide && !sample.critical ? { guess: true } : {}) };
}

function worthStopping(unit: Unit, budget: AgentBudget): boolean {
  return unit.freeable >= Math.max(GIB, budget.limit * 0.03);
}
type GuardAction = { kind: 'none' } | { kind: 'nudge'; worker: number; unit: Unit } | { kind: 'stop'; worker: number; unit: Unit };
/** Only a measured unit large enough to relieve pressure is stopped, and only on evidence: agents' own memory
 * (a cgroup) or the machine saying it is critical. An agent is told only of a command of its own large
 * enough to matter: one with none has nothing to act on (the disk-stall note of that kind was noise). */
export function decideAction(budget: AgentBudget, inventory: Inventory): GuardAction {
  if (budget.ratio < NUDGE_AT || !inventory.workers.length) return { kind: 'none' };
  const bySize = [...inventory.units].sort((a, b) => b.freeable - a.freeable);
  const commands = bySize.filter((unit) => unit.kind === 'command');
  const owned = commands.filter((unit) => unit.owner !== undefined);
  if (budget.ratio >= 1 && !budget.guess) {
    const command = commands.find((unit) => worthStopping(unit, budget));
    if (command) return { kind: 'stop', worker: command.owner ?? Math.min(...inventory.workers), unit: command };
  }
  const largest = owned[0];
  // A command too small to stop is not named. Naming an 8 MB sleep sent the
  // agent after the wrong thing (2026-10-13).
  return largest && worthStopping(largest, budget) ? { kind: 'nudge', worker: largest.owner!, unit: largest } : { kind: 'none' };
}
const gb = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GB`;
export function nudgeNote(budget: AgentBudget, conversations: number, unit: Unit): string {
  return `Memory is getting tight: agents are using ${gb(budget.used)} of ${gb(budget.limit)} available to them across ${conversations} conversation${conversations === 1 ? '' : 's'}. Your \`${unit.label}\` holds about ${gb(unit.freeable)}. Continue the task with less memory: run targeted tests, use fewer parallel workers, or finish and close this command before starting another large one. Choose the smallest change that fits your work.`;
}
export function stopNote(budget: AgentBudget, conversations: number, unit: Unit, platform: NodeJS.Platform = process.platform): string {
  const how = platform === 'win32' ? 'terminated by ClikCode (taskkill)' : 'killed by ClikCode (SIGKILL)';
  return `ClikCode stopped \`${unit.label}\` and its child processes because it held about ${gb(unit.freeable)} while agents used ${gb(budget.used)} of ${gb(budget.limit)} across ${conversations} conversations. It was ${how} for resource pressure, not a test failure. Continue the task with targeted tests, fewer workers, or smaller runs; do not rerun the same command unchanged.`;
}
function marker(): string { return join(stateDirectory(), 'resource-guard.last-stop'); }
function ineffectiveMarker(): string { return join(stateDirectory(), 'resource-guard.ineffective'); }
/** When this guard last stopped a command: 0 when never (no marker); unknown when the marker cannot be read. */
function lastStopAt(): Check<number> { return checkSync('worker/resource-guard', () => Number(readFileSync(marker(), 'utf8')) || 0, { absentAs: 0 }); }
/** Whether stopping did not help last time; a marker that cannot be read counts as yes (nothing is stopped on it). */
function ineffective(): boolean {
  const read = checkSync('worker/resource-guard', () => readFileSync(ineffectiveMarker(), 'utf8').length > 0, { absentAs: false });
  return !read.known || read.value;
}
/** Set when /tmp is a RAM disk holding enough to matter. Stopping a command does not free it. */
function ramTmpNote(): string {
  try {
    if (!/^tmpfs \/tmp /m.test(readFileSync('/proc/mounts', 'utf8'))) return '';
    const stat = statfsSync('/tmp');
    const used = Number(stat.bsize) * (Number(stat.blocks) - Number(stat.bavail));
    if (!(used >= 4 * GIB)) return '';
    return ` /tmp is RAM here and holds about ${gb(used)}; remove only temporary files you created and no longer need. Stopping a command does not free those files.`;
  } catch { /* fallback-ok: display: no /tmp note */ return ''; }
}

interface ResourceGuardOptions {
  sessionId: string;
  sliceDir?: string;
  /** This worker's command names, kept after the shell process exits. */
  remembered?: { scopeDir: string; labels: ReadonlyMap<string, string> };
  /** To the conversation of the worker with this pid (one guard acts for every worker: guardian.ts). */
  deliver: (note: string, worker: number) => void;
  probe?: Probe;
}
/** When a Linux scope isn't delegated, or on macOS/Windows, use the process
 * probe. It is approximate and has no orphan cleanup; its stop implementation
 * revalidates the root before signalling. */
export function startResourceGuard(options: ResourceGuardOptions): () => void {
  const { sessionId, deliver } = options;
  const probe = options.probe ?? (options.sliceDir ? cgroupProbe(options.sliceDir, options.remembered) : processProbe());
  let nudged = false;
  let pending: { unit: Unit; before: number; at: number } | undefined;
  const tick = async (): Promise<void> => {
    const sample = await probe.sample();
    if (!sample) return;
    const budget = agentBudget(sample);
    if (pending && Date.now() - pending.at >= SETTLE_MS) {
      const freed = pending.before - budget.used;
      const effective = freed >= pending.unit.freeable * EFFECTIVE_SHARE;
      lifecycle('resource.effect', { session: sessionId, label: pending.unit.label, held: pending.unit.freeable, freed, effective });
      // If stopping something did not help, the cause is outside measured
      // commands (e.g. /tmp, an orphan, agent machinery). No more kills this
      // pressure episode; resume only after memory has recovered.
      if (!effective) writeFileSync(ineffectiveMarker(), String(Date.now()));
      pending = undefined;
    }
    if (budget.ratio < NUDGE_REARM_BELOW) {
      nudged = false;
      try { rmSync(ineffectiveMarker(), { force: true }); } catch (error) { swallowed('worker/resource-guard', error); }
    }
    const lastStop = lastStopAt();
    if (budget.ratio < NUDGE_AT || (lastStop.known && Date.now() - lastStop.value < STOP_INTERVAL_MS) || pending) return;
    const inventory = await probe.inventory();
    const action = decideAction(budget, inventory);
    if (action.kind === 'none') return;
    const conversations = inventory.workers.length;
    // Not knowing when the last stop was (an unreadable marker) is not "long ago": a nudge, not a kill.
    if (action.kind === 'stop' && lastStop.known && !ineffective()) {
      if (!await probe.stop(action.unit.target)) return;
      try { mkdirSync(stateDirectory(), { recursive: true }); writeFileSync(marker(), String(Date.now())); } catch (error) { swallowed('worker/resource-guard', error); }
      pending = { unit: action.unit, before: budget.used, at: Date.now() };
      lifecycle('resource.stop', { session: sessionId, kind: action.unit.kind, label: action.unit.label, held: action.unit.freeable, used: budget.used, limit: budget.limit });
      if (action.unit.owner !== undefined) deliver(stopNote(budget, conversations, action.unit) + ramTmpNote(), action.unit.owner);
    } else if (!nudged) {
      nudged = true;
      lifecycle('resource.nudge', { session: sessionId, label: action.unit.label, held: action.unit.freeable, used: budget.used, limit: budget.limit });
      deliver(nudgeNote(budget, conversations, action.unit) + ramTmpNote(), action.worker);
    }
  };
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void tick().catch((error) => lifecycle('resource.error', { session: sessionId, message: error instanceof Error ? error.message : String(error) }))
      .finally(() => { running = false; });
  }, TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
