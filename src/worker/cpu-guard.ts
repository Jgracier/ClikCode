/** React to a CPU-overloaded machine: tell the agents whose commands overload it, and stop what still asks too much.
 *
 * Judged by the CPU a command ASKS for (the time its threads ran or stood ready for a core), not by what it got: on a
 * full machine everyone gets little. Nothing is stopped for its age or its size alone; a stop needs a machine that has
 * been overloaded for a minute, a command measured over that minute, and an earlier warning it did not act on.
 *
 * Work left running after its command ended is spoken of even on a calm machine, and is the first to go on a busy one:
 * no one is waiting for it. MEASURED 2026-12-10: twenty such groups of one finished test run had used 64 CPU hours. */
import { readFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { checkSync, lifecycle } from '../runtime/lifecycle-log.js';
import { atomicWriteFile } from '../session/store/files.js';
import { stateDirectory } from '../session/store/paths.js';
import type { CpuUnit, Probe } from './resource-probes.js';

const TICK_MS = 10_000;
/** Overload must last this long, and a command is judged over this long. */
const WINDOW_MS = 60_000;
/** How often leftovers are looked for while the machine is not overloaded. */
const CALM_LOOK_MS = 10 * 60_000;
const IDLE_BELOW = 0.1;
const LOAD_PER_CORE = 1.5;
/** Shares of the machine's cores one command asks for: told from the first, stopped from the second. */
const WARN_SHARE = 1 / 8;
const STOP_SHARE = 1 / 2;
const STOP_AFTER_WARNING_MS = 3 * 60_000;
/** A warning this old no longer stands: the command is warned again before it can be stopped. */
const WARNING_STANDS_MS = 60 * 60_000;
/** What one conversation's leftovers must ask for together, and each have used, to be spoken of. */
const LEFTOVER_CORES = 0.25;
const LEFTOVER_USED_NS = 10 * 60 * 1e9;
const LEFTOVER_STOP_AFTER_MS = 10 * 60_000;

export interface Machine { cores: number; /** Share of CPU time unused since the last reading, 0-1. */ idle: number; /** 1-minute load average; undefined on Windows, which has none. */ load?: number }

/** Every core busy, and half as many tasks again ready to run: work is waiting, not merely using the machine. */
export function isOverloaded(machine: Machine): boolean {
  return machine.idle < IDLE_BELOW && (machine.load === undefined || machine.load >= machine.cores * LOAD_PER_CORE);
}

/** One command over the judged minute. */
export interface Asking { unit: CpuUnit; key: string; /** Cores it asked for, on average. */ cores: number }
interface Told { warned: Record<string, number>; leftover: Record<string, number> }

export type CpuAction =
  | { kind: 'none' }
  | { kind: 'warn'; units: Asking[] }
  | { kind: 'leftover'; units: Asking[] }
  | { kind: 'stop'; units: Asking[]; why: 'leftover' | 'demand' };

const totalCores = (units: readonly Asking[]): number => units.reduce((sum, item) => sum + item.cores, 0);

/** Each conversation's leftovers that together still take a share worth speaking of, the largest first. */
function leftovers(asking: readonly Asking[]): Asking[][] {
  const byConversation = new Map<string, Asking[]>();
  for (const item of asking) {
    if (!item.unit.outlived || item.unit.keep || item.unit.used < LEFTOVER_USED_NS || !item.unit.conversation) continue;
    const { id } = item.unit.conversation;
    byConversation.set(id, [...(byConversation.get(id) ?? []), item]);
  }
  return [...byConversation.values()].filter((units) => totalCores(units) >= LEFTOVER_CORES).sort((a, b) => totalCores(b) - totalCores(a));
}

/** `told`: when each was spoken of; undefined when that cannot be read, and then nothing is stopped. */
export function decideCpu(asking: readonly Asking[], told: Told | undefined, machine: { cores: number; overloaded: boolean }, now: number): CpuAction {
  const left = leftovers(asking);
  if (machine.overloaded && told) {
    for (const units of left) {
      const due = units.filter((item) => now - (told.leftover[item.key] ?? now) >= LEFTOVER_STOP_AFTER_MS);
      if (totalCores(due) >= LEFTOVER_CORES) return { kind: 'stop', units: due, why: 'leftover' };
    }
    const heaviest = [...asking].sort((a, b) => b.cores - a.cores).find((item) => {
      const age = now - (told.warned[item.key] ?? now);
      return !item.unit.keep && item.cores >= machine.cores * STOP_SHARE && age >= STOP_AFTER_WARNING_MS && age < WARNING_STANDS_MS;
    });
    if (heaviest) return { kind: 'stop', units: [heaviest], why: 'demand' };
  }
  const untold = left.find((units) => units.some((item) => told?.leftover[item.key] === undefined));
  if (untold) return { kind: 'leftover', units: untold };
  if (!machine.overloaded) return { kind: 'none' };
  const heavy = asking.filter((item) => item.cores >= machine.cores * WARN_SHARE && !(now - (told?.warned[item.key] ?? -Infinity) < WARNING_STANDS_MS));
  return heavy.length ? { kind: 'warn', units: heavy } : { kind: 'none' };
}

const cores = (value: number): string => value >= 10 ? value.toFixed(0) : value.toFixed(1);
const cpuHours = (ns: number): string => { const hours = ns / 3.6e12; return hours >= 1 ? `${hours.toFixed(1)} CPU hours` : `${(hours * 60).toFixed(0)} CPU minutes`; };
const state = (machine: Machine): string => `${machine.load === undefined ? 'every core is busy' : `load ${machine.load.toFixed(0)}`} on ${machine.cores} cores`;

export function cpuWarning(item: Asking, machine: Machine): string {
  const end = item.cores >= machine.cores * STOP_SHARE && !item.unit.keep ? ` ClikCode stops it if it still asks for half the machine in ${STOP_AFTER_WARNING_MS / 60_000} minutes.` : '';
  return `The CPU is overloaded: ${state(machine)} for over a minute, so everything on this machine runs slowly, your own commands included. Your \`${item.unit.label}\` asks for about ${cores(item.cores)} cores. Continue the task with less at once: run only the targets this change reaches, use fewer parallel workers, and let one heavy command finish before starting another.${end}`;
}
export function cpuStopNote(item: Asking, machine: Machine): string {
  return `ClikCode stopped \`${item.unit.label}\` and its child processes because it asked for about ${cores(item.cores)} of ${machine.cores} cores while the machine was overloaded (${state(machine)}), ${STOP_AFTER_WARNING_MS / 60_000} minutes or more after a warning. This is not a test failure. Continue the task with targeted runs or fewer parallel workers; do not rerun the same command unchanged.`;
}

const names = (units: readonly Asking[]): string => {
  const counted = new Map<string, number>();
  for (const { unit } of units) counted.set(unit.label, (counted.get(unit.label) ?? 0) + 1);
  const shown = [...counted].slice(0, 3).map(([label, count]) => `\`${label}\`${count > 1 ? ` (${count} times)` : ''}`);
  return `${shown.join(', ')}${counted.size > 3 ? ` and ${counted.size - 3} more` : ''}`;
};
/** A shell line that ends exactly these groups. Leftovers are only known by group (resource-probes.ts). */
function endingCommand(units: readonly Asking[]): string {
  const byScope = new Map<string, string[]>();
  for (const { unit } of units) if ('cgroup' in unit.target) byScope.set(dirname(unit.target.cgroup), [...(byScope.get(dirname(unit.target.cgroup)) ?? []), basename(unit.target.cgroup)]);
  return [...byScope].map(([scope, groups]) => `for g in ${groups.join(' ')}; do echo 1 > ${scope}/$g/cgroup.kill; done`).join('; ');
}
const usedBy = (units: readonly Asking[]): string => cpuHours(units.reduce((sum, item) => sum + item.unit.used, 0));

export function leftoverNote(units: readonly Asking[]): string {
  return `Left running after the command that started ${units.length === 1 ? 'it' : 'them'} ended: ${names(units)}, from this conversation. Still using CPU, ${usedBy(units)} so far, and nothing waits for the result. If ${units.length === 1 ? 'it is' : 'they are'} not needed, stop ${units.length === 1 ? 'it' : 'them'} now: \`${endingCommand(units)}\`. Otherwise ClikCode does when the machine is overloaded; work that must go on regardless carries the text \`clikcode:keep\` in its command line.`;
}
export function leftoverStopNote(units: readonly Asking[], machine: Machine): string {
  return `ClikCode stopped ${names(units)}: left running after the command that started ${units.length === 1 ? 'it' : 'them'} ended, ${usedBy(units)} used, and the machine is overloaded (${state(machine)}). Start it again only if the task still needs it.`;
}

function toldPath(): string { return join(stateDirectory(), 'cpu-guard.told.json'); }
/** On disk: the guard moves between workers (guardian.ts), and an agent is told once. */
function readTold(): Told | undefined {
  const read = checkSync('worker/cpu-guard', () => JSON.parse(readFileSync(toldPath(), 'utf8')) as Told, { absentAs: { warned: {}, leftover: {} } });
  return read.known ? read.value : undefined;
}

const keyOf = (unit: CpuUnit): string => 'cgroup' in unit.target ? unit.target.cgroup : `${unit.target.root} ${unit.target.startedAt ?? ''} ${unit.target.command}`;

/** Follows what each command asks for across readings. */
export function createCpuLedger(): { read(units: readonly CpuUnit[], at: number): void; asking(): Asking[]; clear(): void } {
  interface Track { unit: CpuUnit; samples: { at: number; asked: number }[] }
  let tracks = new Map<string, Track>();
  return {
    read(units, at) {
      const next = new Map<string, Track>();
      for (const unit of units) {
        const key = keyOf(unit);
        const before = tracks.get(key);
        if (!before) { next.set(key, { unit, samples: [{ at, asked: 0 }] }); continue; }
        const last = before.samples.at(-1)!;
        const elapsed = (at - last.at) * 1e6;
        // A thread asks for one core at most; one not seen before started since, so its whole count is new.
        let asked = 0;
        for (const [id, total] of unit.asked) asked += Math.min(elapsed, Math.max(0, total - (before.unit.asked.get(id) ?? 0)));
        // Threads that came and went between readings are only in the command's total.
        asked = Math.max(asked, unit.used - before.unit.used);
        const samples = [...before.samples, { at, asked: last.asked + asked }];
        // One sample from before the window is kept: the window is measured from it.
        while (samples.length > 2 && at - samples[1]!.at >= WINDOW_MS) samples.shift();
        next.set(key, { unit, samples });
      }
      tracks = next;
    },
    asking() {
      return [...tracks].flatMap(([key, { unit, samples }]) => {
        const first = samples[0]!, last = samples.at(-1)!;
        return last.at - first.at >= WINDOW_MS ? [{ unit, key, cores: (last.asked - first.asked) / ((last.at - first.at) * 1e6) }] : [];
      });
    },
    clear() { tracks = new Map(); },
  };
}

/** What the machine did since the previous call; undefined the first time. */
function createMachineReader(): () => Machine | undefined {
  let before: { idle: number; total: number } | undefined;
  return () => {
    const list = cpus();
    const now = { idle: 0, total: 0 };
    for (const { times } of list) { now.idle += times.idle; now.total += times.idle + times.user + times.nice + times.sys + times.irq; }
    const last = before;
    before = now;
    if (!last || now.total <= last.total) return undefined;
    return { cores: list.length, idle: (now.idle - last.idle) / (now.total - last.total), ...(process.platform === 'win32' ? {} : { load: loadavg()[0]! }) };
  };
}

interface CpuGuardOptions {
  sessionId: string;
  probe: Pick<Probe, 'cpu' | 'stop'>;
  /** To a conversation, open or not (guardian.ts). */
  deliver: (note: string, conversation: string) => void;
  machine?: () => Machine | undefined;
}

export function startCpuGuard({ sessionId, probe, deliver, machine: readMachine = createMachineReader() }: CpuGuardOptions): () => void {
  const ledger = createCpuLedger();
  let overloadedSince: number | undefined;
  let looked = -Infinity;
  const tell = (units: readonly Asking[], note: (units: readonly Asking[]) => string): void => {
    const conversation = units[0]!.unit.conversation;
    if (conversation) deliver(note(units), conversation.id);
  };
  const tick = async (): Promise<void> => {
    const machine = readMachine();
    if (!machine) return;
    const now = Date.now();
    overloadedSince = isOverloaded(machine) ? overloadedSince ?? now : undefined;
    if (overloadedSince === undefined && now - looked < CALM_LOOK_MS) return;
    looked = now;
    ledger.read(await probe.cpu(), now);
    const asking = ledger.asking();
    const told = readTold();
    const action = decideCpu(asking, told, { cores: machine.cores, overloaded: overloadedSince !== undefined && now - overloadedSince >= WINDOW_MS }, now);
    if (action.kind === 'none') return;
    const facts = { session: sessionId, of: action.units[0]!.unit.conversation?.id, labels: action.units.map((item) => item.unit.label).slice(0, 5), count: action.units.length, cores: Number(totalCores(action.units).toFixed(2)), load: machine.load, machineCores: machine.cores };
    if (action.kind === 'stop') {
      const stopped: Asking[] = [];
      for (const item of action.units) if (await probe.stop(item.unit.target)) stopped.push(item);
      if (!stopped.length) return;
      lifecycle('cpu.stop', { ...facts, why: action.why });
      tell(stopped, (units) => action.why === 'leftover' ? leftoverStopNote(units, machine) : cpuStopNote(units[0]!, machine));
      // The rest is judged afresh, over a minute without what was just stopped.
      ledger.clear();
      return;
    }
    // Unreadable is not "never told": it would be told again every tick.
    if (!told) return;
    lifecycle(action.kind === 'warn' ? 'cpu.warn' : 'cpu.leftover', facts);
    if (action.kind === 'warn') for (const item of action.units) told.warned[item.key] = now;
    // One told of already keeps its time: a new one beside it does not put off its stop.
    else for (const item of action.units) told.leftover[item.key] ??= now;
    const live = new Set(asking.map((item) => item.key));
    const kept = (times: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(times).filter(([key]) => live.has(key)));
    await atomicWriteFile(toldPath(), JSON.stringify({ warned: kept(told.warned), leftover: kept(told.leftover) } satisfies Told), { durable: false });
    if (action.kind === 'leftover') tell(action.units, leftoverNote);
    else for (const item of action.units) tell([item], () => cpuWarning(item, machine));
  };
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void tick().catch((error) => lifecycle('cpu.error', { session: sessionId, message: error instanceof Error ? error.message : String(error) }))
      .finally(() => { running = false; });
  }, TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
