/** The machine this agent's computer is on, as the process's lane: local is `main` (or the lane the service named),
 * a connected or rented machine is its own lane (`machine-<key>`). Every caller that reads `browserLane()` therefore
 * already reads the chosen machine, and nothing has to pass it around. */
import { LANE_ENV, MAIN_LANE, browserLane, checkedLane, machineLane } from './browser-lane.js';
import { computerTarget, savedTarget, type ComputerTarget } from './computer-target.js';

/** The machine of this process's lane, when it is one: the saved choice whose lane is `machine-<key>` (computer-target.ts). */
export async function machineOfLane(stateDir: string): Promise<ComputerTarget | undefined> {
  if (!laneIsMachine()) return undefined;
  const target = await savedTarget(stateDir);
  return target.kind === 'local' ? undefined : target;
}

/** Puts the chosen machine in this process's lane before any browser state is read (once, at start). */
export async function placeMachineLane(stateDir: string): Promise<ComputerTarget> {
  const target = await computerTarget(stateDir);
  if (target.kind === 'local') return target;
  process.env[LANE_ENV] = machineLane(target);
  return target;
}

/** The machine of this process's lane: `main` (or the service's own lane) is local; `machine-<key>` is a machine. */
export function laneIsMachine(lane: string = browserLane()): boolean {
  return checkedLane(lane) !== MAIN_LANE && checkedLane(lane).startsWith('machine-');
}
