/** What the resource guards read, per platform. Both probes answer the same
 * questions -- how much memory agents may still use, what each command holds,
 * what CPU each asks for, and what could be stopped -- so the guards' decisions and its notes to agents are the same
 * everywhere; only how exactly they are measured differs.
 *
 * Linux in a divided scope (own-scope.ts): command cgroups and each
 * process's proportional anonymous memory, including pages allocated before
 * a command was moved. A sweep can miss a short-lived or exec'd shell, so
 * unidentified work is never a stop candidate. Commands left running in the
 * scope of a worker that ended are read like any other. Everywhere else -- macOS,
 * Windows, Linux without a systemd user manager -- the process table:
 * each live worker's shell descendants, sized by resident memory
 * (approximate: shared pages can count twice). */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { isKept, killCgroup } from './cgroup-inspect.js';
import { AGENT_GROUP, bestLabel, COMMAND_GROUP, commandLabel, findCommands, groupPids, readProc, readProcessEnv, type ProcInfo, type ProcReader } from './command-groups.js';
import { WORKER_PID_ENV } from './own-scope.js';
import { parseScopeName } from './scope-report.js';

/** How a unit is stopped: its cgroup, or its process tree. */
type StopTarget = { cgroup: string } | { pids: number[]; root: number; command: string; startedAt?: string };

/** Something that can be stopped, as its probe accounts it. */
export interface Unit {
  target: StopTarget;
  /** The conversation whose agent ran it, when known; `open`: its worker is alive to be told now. */
  conversation?: { id: string; open: boolean };
  label: string;
  /** Still running after the command that started it ended, or its worker did: no one is waiting for it. */
  outlived: boolean;
  /** Marked by whoever started it to be left alone (cgroup-inspect.ts). */
  keep: boolean;
}

export interface MemoryUnit extends Unit {
  /** What stopping it frees: its anonymous memory and swap (Linux), its
   * resident memory (elsewhere). Never its files in /tmp. */
  freeable: number;
}

export interface Inventory {
  units: MemoryUnit[];
  /** Conversations with a live worker. */
  conversations: number;
}

export interface CpuUnit extends Unit {
  /** CPU time it has had since it started, ns. */
  used: number;
  /** Per thread (Linux) or process: ns it ran, plus ns it was ready to run and waited for a core (0 where not measured).
   * On a full machine what a command GOT says little: 16 busy loops got 3.4 cores on a machine where 98 tasks
   * wanted 16 (MEASURED 2026-12-10). What it asked for is what overloads the machine. */
  asked: ReadonlyMap<number, number>;
}

export interface MemorySample {
  total: number;
  /** Memory the machine can still hand out, bytes. */
  available: number;
  /** What agents hold that cannot simply be dropped; the whole machine's use where agents are not accounted apart. */
  used: number;
  /** A ceiling of agents' own, below what the machine allows (Linux: the slice's MemoryHigh / MemoryMax). */
  ceiling?: number;
  /** The machine says memory is critical now: Linux, agents stalled on memory
   * 10%+ of the last 10 s; macOS, the kernel's critical pressure level. */
  critical: boolean;
  /** `used` is the whole machine's, not agents' own (no cgroup): a browser or an IDE counts as much as an
   * agent's command, so it is no evidence against any one command. */
  machineWide?: boolean;
}

export interface Probe {
  sample(): MemorySample | undefined | Promise<MemorySample | undefined>;
  inventory(): Inventory | Promise<Inventory>;
  cpu(): CpuUnit[] | Promise<CpuUnit[]>;
  stop(target: StopTarget): boolean | Promise<boolean>;
}

const execFileAsync = promisify(execFile);

/** The conversation a session worker's command line names; undefined for any other process. */
const workerSession = (command: string | undefined): string | undefined => /\ssession-worker\s+(\S+)/.exec(` ${command ?? ''}`)?.[1];

// --- Linux: cgroups ------------------------------------------------------------

/** Every agent in the slice stalled on memory this much of the last 10 s: critical. */
const STALL_CRITICAL_PERCENT = 10;

function readNumber(path: string): number | undefined {
  try {
    const text = readFileSync(path, 'utf8').trim();
    return text === 'max' ? undefined : Number(text);
  } catch { /* fallback-ok: a process or group gone mid-read reads as absent; the guard stops nothing it cannot read */ return undefined; }
}

function statField(dir: string, name: string): number {
  try { return Number(new RegExp(`^${name} (\\d+)`, 'm').exec(readFileSync(join(dir, 'memory.stat'), 'utf8'))?.[1] ?? 0); } catch { /* fallback-ok: a process or group gone mid-read reads as absent; the guard stops nothing it cannot read */ return 0; }
}

/** Memory allocated before a process was moved to its command group remains
 * charged to its old cgroup until freed. smaps_rollup follows the process,
 * so it includes that memory; PSS avoids double-counting shared pages. */
function processFreeable(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const kb = (name: string): number => Number(new RegExp(`^${name}:\\s*(\\d+)`, 'm').exec(stat)?.[1] ?? 0);
    return (kb('Pss_Anon') + kb('SwapPss')) * 1024;
  } catch { /* fallback-ok: a process or group gone mid-read reads as absent; the guard stops nothing it cannot read */ return 0; }
}

/** What killing a group frees: its anonymous memory and its swap. */
export function cgroupFreeable(dir: string): number {
  const chargedHere = statField(dir, 'anon') + (readNumber(join(dir, 'memory.swap.current')) ?? 0);
  const residentProcesses = groupPids(dir).reduce((sum, pid) => sum + processFreeable(pid), 0);
  return Math.max(chargedHere, residentProcesses);
}

function sampleSlice(sliceDir: string): MemorySample | undefined {
  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const field = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1] ?? 0) * 1024;
    // Past MemoryHigh the kernel throttles every agent, so the lower of the two
    // is the ceiling. MEASURED 2026-10-13: with only memory.max (38G) counted,
    // agents sat throttled at 34-37G for a morning until the user killed commands.
    const ceilings = [readNumber(join(sliceDir, 'memory.high')), readNumber(join(sliceDir, 'memory.max'))].filter((value): value is number => !!value);
    let stalled = 0;
    try { stalled = Number(/^full avg10=([\d.]+)/m.exec(readFileSync(join(sliceDir, 'memory.pressure'), 'utf8'))?.[1]) || 0; } catch { /* fail-open-ok: no pressure file, judged by the numbers alone */ }
    return {
      total: field('MemTotal'), available: field('MemAvailable'),
      used: statField(sliceDir, 'anon') + statField(sliceDir, 'shmem') + statField(sliceDir, 'kernel'),
      ...(ceilings.length ? { ceiling: Math.min(...ceilings) } : {}),
      critical: stalled >= STALL_CRITICAL_PERCENT,
    };
  } catch { /* fallback-ok: no sample this pass: nothing is stopped on it */ return undefined; }
}

/** The worker pid our systemd-run shim stamped on a scope, if it did. */
export function workerPidFromEnv(envText: string): number | undefined {
  const value = envText.split('\0').find((entry) => entry.startsWith(`${WORKER_PID_ENV}=`))?.slice(WORKER_PID_ENV.length + 1);
  return value && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** Every command a worker's agent started, whether that worker still lives or not. A systemd scope is included only
 * when this process's own shim tagged it with a worker pid. Anything else
 * in the slice is left alone. */
export function sliceUnits(sliceDir: string, read: ProcReader = readProc, remembered?: { scopeDir: string; labels: ReadonlyMap<string, string> }, readEnv: (pid: number) => string | undefined = readProcessEnv): { units: (Unit & { target: { cgroup: string } })[]; conversations: number } {
  let names: string[] = [];
  try { names = readdirSync(sliceDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { /* fallback-ok: no inventory: nothing is stopped */ return { units: [], conversations: 0 }; }
  const units: (Unit & { target: { cgroup: string } })[] = [];
  /** Live workers' conversations, by worker pid. */
  const open = new Map<number, string>();
  for (const name of names) {
    const dir = join(sliceDir, name);
    const session = parseScopeName(name).sessionId;
    if (session === undefined) continue;
    const divided = (() => { try { return statSync(join(dir, AGENT_GROUP)).isDirectory(); } catch { /* fallback-ok: a process or group gone mid-read reads as absent; the guard stops nothing it cannot read */ return false; } })();
    const agentPids = groupPids(divided ? join(dir, AGENT_GROUP) : dir);
    const worker = agentPids.find((pid) => workerSession(read(pid)?.command) !== undefined);
    if (worker !== undefined) open.set(worker, session);
    if (!divided) continue;
    for (const group of readdirSync(dir).filter((child) => COMMAND_GROUP.test(child))) {
      const groupDir = join(dir, group);
      const infos = groupPids(groupDir).map(read).filter((entry): entry is ProcInfo => !!entry);
      const rootPid = Number(group.slice(4));
      const root = infos.find((entry) => entry.pid === rootPid) ?? read(rootPid);
      const saved = remembered && dir === remembered.scopeDir ? remembered.labels.get(group) : undefined;
      if (!infos.length) continue;
      units.push({
        target: { cgroup: groupDir }, conversation: { id: session, open: worker !== undefined },
        label: bestLabel(root, infos.filter((entry) => entry.pid !== rootPid), saved) || group,
        // Its shell is still the agent's child: someone waits for it.
        outlived: worker === undefined || !infos.some((entry) => entry.pid === rootPid && agentPids.includes(entry.ppid)),
        keep: infos.some((entry) => isKept(entry.command)),
      });
    }
  }
  for (const name of names) {
    if (!/^run-.*\.(scope|service)$/.test(name)) continue;
    const dir = join(sliceDir, name);
    const pids = groupPids(dir);
    const tagged = pids.map(readEnv).map((text) => text ? workerPidFromEnv(text) : undefined).find((pid): pid is number => pid !== undefined);
    if (tagged === undefined) continue;
    const infos = pids.map(read).filter((entry): entry is ProcInfo => !!entry);
    const session = open.get(tagged);
    // Started as a service: meant to outlive its command (idle-services.ts speaks of the forgotten ones).
    units.push({
      target: { cgroup: dir }, ...(session !== undefined ? { conversation: { id: session, open: true } } : {}),
      label: bestLabel(undefined, infos) || name, outlived: false, keep: infos.some((entry) => isKept(entry.command)),
    });
  }
  return { units, conversations: open.size };
}

/** What each thread of a group ran and waited for a core, ns. */
function groupAsked(dir: string): Map<number, number> {
  const asked = new Map<number, number>();
  let threads: string[] = [];
  try { threads = readFileSync(join(dir, 'cgroup.threads'), 'utf8').split('\n').filter(Boolean); } catch { /* fallback-ok: the group is gone: nothing asked */ return asked; }
  for (const thread of threads) {
    try {
      const [ran, waited] = readFileSync(`/proc/${thread}/schedstat`, 'utf8').split(' ').map(Number);
      asked.set(Number(thread), ran! + waited!);
    } catch { /* fail-open-ok: the thread ended between listing and reading */ }
  }
  return asked;
}

function cgroupCpu(dir: string): number {
  try { return Number(/^usage_usec (\d+)/m.exec(readFileSync(join(dir, 'cpu.stat'), 'utf8'))?.[1] ?? 0) * 1_000; } catch { /* fallback-ok: the group is gone: nothing used */ return 0; }
}

export function cgroupProbe(sliceDir: string, remembered?: { scopeDir: string; labels: ReadonlyMap<string, string> }): Probe {
  return {
    sample: () => sampleSlice(sliceDir),
    inventory: () => {
      const { units, conversations } = sliceUnits(sliceDir, readProc, remembered);
      return { units: units.map((unit) => ({ ...unit, freeable: cgroupFreeable(unit.target.cgroup) })), conversations };
    },
    cpu: () => sliceUnits(sliceDir, readProc, remembered).units.map((unit) => ({ ...unit, used: cgroupCpu(unit.target.cgroup), asked: groupAsked(unit.target.cgroup) })),
    stop: (target) => 'cgroup' in target && killCgroup(target.cgroup),
  };
}

// --- Everywhere else: the process table ----------------------------------------

export interface TableEntry extends ProcInfo { bytes: number; /** CPU time so far, ns. */ cpu: number; startedAt?: string }

/** `ps`'s cumulative CPU time, `[[days-]hours:]minutes:seconds[.hundredths]`, ns. */
function cpuTime(text: string): number {
  const [clock, days = '0'] = text.split('-').reverse() as [string, string?];
  return (Number(days) * 86_400 + clock.split(':').reduce((total, part) => total * 60 + Number(part), 0)) * 1e9;
}

/** `ps -axo pid=,ppid=,rss=,time=,ucomm=,args=` (macOS, Linux): rss in KiB. */
export function parsePs(output: string): TableEntry[] {
  const entries: TableEntry[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.-]+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!match) continue;
    entries.push({ pid: Number(match[1]), ppid: Number(match[2]), bytes: Number(match[3]) * 1024, cpu: cpuTime(match[4]!), exe: match[5]!.split('/').pop()!.toLowerCase(), command: match[6] ?? '' });
  }
  return entries;
}

/** Win32_Process as JSON: command lines can contain tabs and newlines. */
export function parseWindowsProcesses(output: string): TableEntry[] {
  try {
    const parsed: unknown = JSON.parse(output);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.flatMap((row: unknown) => {
      if (!row || typeof row !== 'object') return [];
      const item = row as Record<string, unknown>;
      if (!Number.isInteger(item.ProcessId) || !Number.isInteger(item.ParentProcessId) || typeof item.Name !== 'string') return [];
      const startedAt = windowsStartedAt(item.CreationDate);
      return [{
        pid: Number(item.ProcessId), ppid: Number(item.ParentProcessId), bytes: Number(item.WorkingSetSize) || 0,
        cpu: (Number(item.CpuTime) || 0) * 100,
        exe: item.Name.toLowerCase().replace(/\.exe$/, ''), command: typeof item.CommandLine === 'string' ? item.CommandLine : '',
        ...(startedAt ? { startedAt } : {}),
      }];
    });
  } catch { /* fallback-ok: no table: nothing is stopped */ return []; }
}

/** CIM dates are not JSON dates. Emit UTC ISO-8601, which Date.parse accepts. */
const WINDOWS_TABLE = '$ErrorActionPreference="SilentlyContinue"; Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ ProcessId=$_.ProcessId; ParentProcessId=$_.ParentProcessId; WorkingSetSize=[int64]$_.WorkingSetSize; CpuTime=[int64]($_.KernelModeTime+$_.UserModeTime); Name=$_.Name; CommandLine=$_.CommandLine; CreationDate=$(if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString("o")}) } } | ConvertTo-Json -Compress -Depth 3';

/** PowerShell 5 emits `\/Date(ms)\/` unless the query formats the date itself. */
function windowsStartedAt(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const wrapped = /^\/Date\((-?\d+)\)\/$/.exec(value);
  if (wrapped) {
    const parsed = new Date(Number(wrapped[1]));
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
  }
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

async function readProcessTable(platform: NodeJS.Platform = process.platform): Promise<TableEntry[]> {
  try {
    const command = platform === 'win32' ? 'powershell.exe' : 'ps';
    const args = platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TABLE]
      : ['-axo', 'pid=,ppid=,rss=,time=,ucomm=,args='];
    const { stdout } = await execFileAsync(command, args, { encoding: 'utf8', timeout: platform === 'win32' ? 15_000 : 10_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return platform === 'win32' ? parseWindowsProcesses(stdout) : parsePs(stdout);
  } catch { /* fallback-ok: no table: nothing is stopped */ return []; }
}

/** Each live worker's commands, with their resident memory and CPU time: a command is a shell
 * the worker's agent started, with every process below it. One that left its shell's tree cannot be told apart here. */
export function tableInventory(entries: readonly TableEntry[]): { units: (MemoryUnit & CpuUnit)[]; conversations: number } {
  const children = new Map<number, TableEntry[]>();
  const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
  for (const entry of entries) {
    const parent = byPid.get(entry.ppid);
    // Windows can reuse a PID while a child still points at the old parent.
    // CreationDate makes that ambiguous relationship safe to exclude.
    if (parent?.startedAt && entry.startedAt && Date.parse(entry.startedAt) < Date.parse(parent.startedAt)) continue;
    children.set(entry.ppid, [...(children.get(entry.ppid) ?? []), entry]);
  }
  const units: (MemoryUnit & CpuUnit)[] = [];
  let conversations = 0;
  for (const worker of entries) {
    const session = workerSession(worker.command);
    if (session === undefined) continue;
    conversations += 1;
    const tree: TableEntry[] = [];
    const stack = [...(children.get(worker.pid) ?? [])];
    while (stack.length) { const next = stack.pop()!; tree.push(next); stack.push(...(children.get(next.pid) ?? [])); }
    for (const command of findCommands(tree)) {
      const members = command.pids.map((pid) => byPid.get(pid)!);
      const startedAt = byPid.get(command.root.pid)!.startedAt;
      units.push({
        target: { pids: command.pids, root: command.root.pid, command: command.root.command, ...(startedAt ? { startedAt } : {}) },
        conversation: { id: session, open: true }, label: commandLabel(command.root.command),
        outlived: false, keep: members.some((entry) => isKept(entry.command)),
        freeable: members.reduce((sum, entry) => sum + entry.bytes, 0),
        used: members.reduce((sum, entry) => sum + entry.cpu, 0),
        asked: new Map(members.map((entry) => [entry.pid, entry.cpu])),
      });
    }
  }
  return { units, conversations };
}

/** macOS: percent of memory still available, and whether the kernel calls pressure critical (4). */
export function parseVmStat(output: string): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/i.exec(output)?.[1]);
  if (!pageSize) return undefined;
  const pages = (name: string): number => Number(new RegExp(`^Pages ${name}:\\s*([\\d.]+)`, 'm').exec(output)?.[1]?.replace(/\./g, '') ?? 0);
  return (pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * pageSize;
}

async function macPressure(): Promise<{ availableBytes?: number; critical: boolean }> {
  let level = NaN, pressure = NaN;
  try {
    const { stdout } = await execFileAsync('sysctl', ['-n', 'kern.memorystatus_level', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8', timeout: 5_000 });
    [level, pressure] = stdout.trim().split(/\s+/).map(Number);
  } catch { /* fail-open-ok: older macOS: use vm_stat below */ }
  if (Number.isFinite(level) && level >= 0 && level <= 100) return { availableBytes: totalmem() * level / 100, critical: pressure === 4 };
  try {
    const { stdout } = await execFileAsync('vm_stat', [], { encoding: 'utf8', timeout: 5_000 });
    const availableBytes = parseVmStat(stdout);
    return { ...(availableBytes === undefined ? {} : { availableBytes }), critical: pressure === 4 };
  } catch { /* fallback-ok: no vm_stat: pressure by the level alone */ return { critical: pressure === 4 }; }
}

export function processProbe(platform: NodeJS.Platform = process.platform, options: {
  readTable?: () => TableEntry[] | Promise<TableEntry[]>;
  readMemory?: () => MemorySample | undefined | Promise<MemorySample | undefined>;
  stopTree?: (target: Extract<StopTarget, { pids: number[] }>) => boolean | Promise<boolean>;
} = {}): Probe {
  const readTable = options.readTable ?? (() => readProcessTable(platform));
  const readMemory = options.readMemory ?? (async () => {
    const total = totalmem();
    // macOS's free pages omit reclaimable inactive and purgeable pages.
    const mac = platform === 'darwin' ? await macPressure() : undefined;
    if (platform === 'darwin' && mac?.availableBytes === undefined) return undefined;
    const available = mac?.availableBytes ?? freemem();
    return { total, available, used: total - available, critical: mac?.critical ?? false };
  });
  return {
    sample: async () => {
      const sample = await readMemory();
      return sample && { ...sample, machineWide: true };
    },
    inventory: async () => tableInventory(await readTable()),
    cpu: async () => tableInventory(await readTable()).units,
    stop: async (target) => {
      if (!('pids' in target)) return false;
      // The table is a snapshot. Recheck the root and its child IDs before
      // signalling, so a reused PID or a finished command is never stopped.
      const current = tableInventory(await readTable());
      const stillThere = current.units.find((unit) => 'pids' in unit.target
        && unit.target.root === target.root
        && unit.target.command === target.command
        && unit.target.startedAt === target.startedAt
        && unit.target.pids.length === target.pids.length
        && unit.target.pids.every((pid) => target.pids.includes(pid)));
      if (!stillThere) return false;
      if (options.stopTree) return options.stopTree(target);
      if (platform === 'win32') {
        try { await execFileAsync('taskkill', ['/PID', String(target.root), '/T', '/F'], { timeout: 10_000, windowsHide: true }); return true; } catch { /* fallback-ok: a kill that was not accepted is reported as not done */ return false; }
      }
      let stopped = false;
      for (const pid of target.pids) { try { process.kill(pid, 'SIGKILL'); stopped = true; } catch { /* fail-open-ok: it already exited */ } }
      return stopped;
    },
  };
}
