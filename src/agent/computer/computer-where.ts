/** This agent's computer as its tools see it: the browser, the desktop and the words each answers with.
 *
 * The machine is chosen once (computer-target.ts) and remembered in this process's lane (machine-lane.ts), so a tool never asks
 * "where am I?" twice or gets two answers. Here that one answer is put into words and, for the desktop, into the environment the
 * desktop driver runs with: on a connected or rented machine the driver reaches THAT machine's desktop, over the same plain ssh
 * as every remote call, and never falls back to this computer's screen silently.
 *
 * Renting is the platform's: ClikDeploy's compute starts the computer when a run asks for one, and the run's address arrives as
 * CLIKCODE_COMPUTER_TARGET. ClikCode never starts or pays for a machine. */
import { lifecycle } from '../../runtime/lifecycle-log.js';
import { computerTarget, describeTarget, type ComputerTarget } from './computer-target.js';

/** The desktop display a machine's screen is on when ClikCode's host draws there (browser.ts starts it): the Xvfb screen
 * `xvfb-run` gives, `:99`-like and known only to the started process. A machine's address is what the driver is given instead. */
export interface DesktopPlace {
  /** ssh address of the machine whose desktop the driver acts on; absent for this computer. */
  sshTarget?: string;
  /** What to say instead of "the local desktop": the machine's name. */
  name?: string;
}

export async function desktopPlace(stateDir: string): Promise<DesktopPlace> {
  const target = await computerTarget(stateDir);
  if (target.kind === 'local') return {};
  return { ...(target.sshTarget ? { sshTarget: target.sshTarget } : {}), ...(target.name ? { name: target.name } : {}) };
}

/** The environment the desktop driver (cua-driver) is started with: on a machine, where to run it and which display.
 * `DISPLAY` is the machine's own, found by the remote command when it is not given (a Mac has none; a Linux desktop does). */
export function desktopEnvironment(place: DesktopPlace, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!place.sshTarget) return env;
  return { ...env, CLIKCODE_COMPUTER_SSH: place.sshTarget };
}

/** One line for a tool's answer, so the agent (and the person reading it) always knows which computer acted. */
export async function computerWords(stateDir: string): Promise<string> {
  const target = await computerTarget(stateDir);
  lifecycle('computer.target', { kind: target.kind, ...(target.name ? { name: target.name } : {}) });
  return describeTarget(target);
}

export type { ComputerTarget };
