/** Browser lanes: independent browser hosts side by side, each with its own Chrome profile, host.json, start lease, systemd unit,
 * tab records, janitor and recycle file, so a recycle in one lane never touches another.
 *
 * MEASURED 2026-12-08: the connector loop (4-6 agents, many tabs) pushed the one shared Chrome past the janitor's ceiling every few
 * minutes (4 recycles in an hour), and each recycle closed interactive chats' tabs mid-task. A lane is chosen per process by
 * CLIKCODE_BROWSER_LANE, read at call time. Unset, empty or `main` is the original layout and unit; any other lane lives under
 * `<stateDir>/computer/lanes/<lane>/`. Only the browser host's own files move: the vault, notes, recipes, settings and card rule stay.
 *
 * A lane is also where a CHOSEN MACHINE's browser lives (computer-target.ts): the machine selector names the lane
 * `machine-<key>`, so every caller keeps reading one thing -- this process's lane -- and the host files of a connected machine
 * sit under its own lane, beside this computer's, never mixed with them. */
import { fallback } from '../../runtime/lifecycle-log.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';

export const LANE_ENV = 'CLIKCODE_BROWSER_LANE';
export const MAIN_LANE = 'main';
const LANE_NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;
const MAIN_UNIT = 'clikcode-browser-host';

/** The lane named by `name`, `main` when it is empty; throws on a name that is not a lane (a typo must not land in another lane's files). */
export function checkedLane(name: string | undefined): string {
  const lane = name?.trim() ?? '';
  if (lane === '') return MAIN_LANE;
  if (!LANE_NAME.test(lane)) throw new Error(`${LANE_ENV} "${lane}" is not a browser lane name: use 1 to 24 lowercase letters, digits or dashes, starting with a letter or digit.`);
  return lane;
}

const scoped = new AsyncLocalStorage<string>();

/** This process's lane: the one `withLane` set for the running call, else `env` (default the process environment, read now). */
export function browserLane(env?: NodeJS.ProcessEnv): string { return env ? checkedLane(env[LANE_ENV]) : scoped.getStore() ?? checkedLane(process.env[LANE_ENV]); }

/** Runs `work` with `lane` as the lane of everything it calls (a command that acts on a tab in another lane's browser). */
export function withLane<T>(lane: string, work: () => Promise<T>): Promise<T> { return scoped.run(checkedLane(lane), work); }

/** Where a lane's host files live (the Chrome profile, host.json, tabs, recycle file, status, lease). `main` is `<stateDir>/computer` itself. */
export function laneDir(stateDir: string, lane: string = browserLane()): string {
  const name = checkedLane(lane);
  return name === MAIN_LANE ? path.join(stateDir, 'computer') : path.join(stateDir, 'computer', 'lanes', name);
}

/** The systemd unit a lane's host runs in. */
export function laneUnit(lane: string = browserLane()): string {
  const name = checkedLane(lane);
  return name === MAIN_LANE ? MAIN_UNIT : `${MAIN_UNIT}-${name}`;
}

/** A lane's host files for a CHOSEN MACHINE (computer-target.ts): `machine-<key>`, so a connected machine's browser never shares this
 * computer's profile, tabs or host. The key is the machine's id or name, cut to what a lane name may hold. */
export function machineLane(machine: { machineId?: string; name?: string; sshTarget?: string }): string {
  const key = (machine.machineId ?? machine.name ?? machine.sshTarget ?? 'machine').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'machine';
  return `machine-${key}`;
}

/** `main` first, then every lane that has a directory, by name. */
export async function allLanes(stateDir: string): Promise<string[]> {
  const names = await fs.readdir(path.join(stateDir, 'computer', 'lanes')).catch(fallback('agent/computer/browser-lane', [] as string[]));
  return [MAIN_LANE, ...names.filter(name => name !== MAIN_LANE && LANE_NAME.test(name)).sort()];
}
