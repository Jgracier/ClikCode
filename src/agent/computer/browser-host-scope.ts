/** Starts the browser host in a systemd unit of its own, under the agent slice, with memory, task and cpu limits.
 *
 * MEASURED 2026-10-31: the host was started by whichever worker first needed a browser and so lived inside that worker's
 * scope (cmd-1903026 of an old worker generation): 2d11h later that one scope held 16.6 GB and 3,217 tasks with no limit, and
 * stopping or accounting for that worker meant stopping Chrome. In a unit of its own the host belongs to no worker: it
 * outlives the one that started it, the next worker adopts it through the profile's DevToolsActivePort as before, and a
 * runaway Chrome is throttled at MemoryHigh and killed at MemoryMax inside its own unit instead of eating the slice.
 *
 * Linux under a systemd user manager only; anywhere else (or CLIKCODE_OWN_SCOPE=0) the host starts as it always did. */
import { totalmem } from 'node:os';
import { laneUnit, browserLane } from './browser-lane.js';
import { AGENT_SLICE, userManagerOwns } from '../../worker/own-scope.js';


const SIZE = /^(?:\d+(?:\.\d+)?[KMGT]?|infinity)$/i;
const setting = (value: string | undefined, fallback: string): string => (value && SIZE.test(value.trim()) ? value.trim() : fallback);

interface BrowserHostLimits { memoryHigh: string; memoryMax: string; tasksMax: string; cpuQuota: string }

/** Soft limit a fifth of the machine's memory, 8 to 16 GB, hard limit 4 GB above it; 16384 tasks (threads count), 4 cores.
 * MEASURED 2026-12-06: at a flat 8 GB the connector loop's browser (14 tabs, 60 renderers) sat on the soft limit for hours, 10.8 million
 * throttle events, memory pressure above 40%, `open` calls that never returned and the loop pausing itself on its own browser.
 * CLIKCODE_BROWSER_MEMORY_HIGH / _MEMORY_MAX / _TASKS_MAX / _CPU_PERCENT change them. */
export function browserHostLimits(env: NodeJS.ProcessEnv = process.env, totalBytes: number = totalmem()): BrowserHostLimits {
  const percent = Number(env.CLIKCODE_BROWSER_CPU_PERCENT);
  const highGb = Math.min(16, Math.max(8, Math.floor(totalBytes / 2 ** 30 / 5)));
  return {
    memoryHigh: setting(env.CLIKCODE_BROWSER_MEMORY_HIGH, `${highGb}G`),
    memoryMax: setting(env.CLIKCODE_BROWSER_MEMORY_MAX, `${highGb + 4}G`),
    tasksMax: setting(env.CLIKCODE_BROWSER_TASKS_MAX, '16384'),
    cpuQuota: `${Number.isFinite(percent) && percent > 0 ? Math.floor(percent) : 400}%`,
  };
}

interface HostLaunchContext {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** /proc/self/cgroup of the process that starts the host. */
  cgroup: string;
  uid: number;
  cwd: string;
  busExists: (path: string) => boolean;
}

interface HostLaunch { argv: string[]; env: NodeJS.ProcessEnv; /** systemd-run exits as soon as the unit is started (a service), not when the host ends (a scope). */ detachesAtOnce: boolean }

/** The command that starts `hostArgv` in its own unit, or undefined where it should start plainly. */
export function browserHostLaunch(hostArgv: readonly string[], context: HostLaunchContext, limits: BrowserHostLimits = browserHostLimits(context.env)): HostLaunch | undefined {
  if (context.platform !== 'linux' || context.env.CLIKCODE_OWN_SCOPE === '0' || !context.cgroup) return undefined;
  const runtime = context.env.XDG_RUNTIME_DIR || `/run/user/${context.uid}`;
  if (!context.busExists(`${runtime}/bus`)) return undefined;
  // A process the user manager owns can start a scope. One outside it (ssh, Remote-SSH) cannot be moved, so the manager starts a service.
  const scope = userManagerOwns(context.cgroup);
  const limitArgs = ['-p', `MemoryHigh=${limits.memoryHigh}`, '-p', `MemoryMax=${limits.memoryMax}`, '-p', `TasksMax=${limits.tasksMax}`, '-p', `CPUQuota=${limits.cpuQuota}`, '-p', 'OOMPolicy=continue'];
  const setenv = scope ? [] : Object.entries(context.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !entry[1].includes('\0')).map(([key, value]) => `--setenv=${key}=${value}`);
  return {
    argv: ['systemd-run', '--user', '--quiet', '--collect', ...(scope ? ['--scope'] : [`--working-directory=${context.cwd}`, '-p', 'StandardOutput=null', '-p', 'StandardError=null']),
      `--unit=${laneUnit(browserLane(context.env))}`, `--slice=${AGENT_SLICE}`, ...limitArgs, ...setenv, '--', ...hostArgv],
    env: { ...context.env, XDG_RUNTIME_DIR: runtime },
    detachesAtOnce: !scope,
  };
}

/** The pids other than `self` still in the host's own unit, read from its cgroup (`/proc/self/cgroup` text, `cgroup.procs` reader).
 * Empty when the host is not in a unit of its own: then nothing here is the host's alone to end. */
export function scopeLeftovers(cgroup: string, readProcs: (dir: string) => string | undefined, self: number, unit: string = laneUnit()): number[] {
  const dir = cgroup.split('\n').find(line => line.startsWith('0::'))?.slice(3).trim();
  if (!dir || !new RegExp(`/${unit}\\.(?:scope|service)$`).test(dir)) return [];
  return (readProcs(dir) ?? '').split('\n').map(Number).filter(pid => Number.isInteger(pid) && pid > 1 && pid !== self);
}
