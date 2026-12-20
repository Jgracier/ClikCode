/** Where the agent's computer is: the one choice behind every tab, the desktop and the tools' messages.
 *
 * One question, one answer: "which computer is this agent working on?" It is a machine the person already has
 * (`local`, a machine connected to ClikCode Remote, or one ClikDeploy's compute gives the run), and the answer is
 * kept for the chat in `<stateDir>/computer/target.json`. Everything that opens a tab, reaches a desktop or names a
 * machine in a message reads it here, so they can never disagree about where the agent is working.
 *
 *   local      this computer, as ClikCode always ran: its own Chrome, its own desktop.
 *   connected  another machine the person has, reached the way ClikCode Remote reaches it (ssh, no prompt). Its own
 *              ClikCode runs the browser host there; this chat talks to that host over one ssh stream, and the
 *              desktop is ClikDeploy's remote desktop, shown in the canvas.
 *   rented     a computer ClikDeploy's compute started for the run (a sandbox with a desktop and a browser). It is
 *              reached as an ordinary ssh target, given by the run as its address; nothing here starts it.
 *
 * The machine is chosen per chat (CLIKCODE_COMPUTER_TARGET or `clikcode computer machine <id|name|local>`), so one
 * agent can work on a laptop while another works in the cloud, and a run that moved keeps its browser, its cookies
 * and its sign-ins with it. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readMachines, type RemoteMachine } from '../../remote/machines.js';
import { readComputerSettings } from './settings.js';
import { quiet, swallowed } from '../../runtime/lifecycle-log.js';

/** The environment that names a machine for this process (a run's own choice beats the chat setting). */
export const TARGET_ENV = 'CLIKCODE_COMPUTER_TARGET';

/** A machine as the selector answers with it: enough to reach it and to say where the agent is. */
export interface ComputerTarget {
  kind: 'local' | 'connected' | 'rented';
  /** The machine's name as the person knows it ("imac", "macbook", "sandbox-3"); absent for local. */
  name?: string;
  /** ClikCode Remote's id for a connected machine. */
  machineId?: string;
  /** What ssh connects to: user@host, host, or an ~/.ssh/config alias. */
  sshTarget?: string;
  /** Its OS, when known ("linux", "macOS", "windows"): what decides how a command is run there. */
  os?: string;
}

export const LOCAL_TARGET: ComputerTarget = { kind: 'local' };

const targetPath = (stateDir: string): string => path.join(stateDir, 'computer', 'target.json');

const validTarget = (value: unknown): ComputerTarget | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (v.kind === 'local') return LOCAL_TARGET;
  if (v.kind !== 'connected' && v.kind !== 'rented') return undefined;
  if (typeof v.sshTarget !== 'string' || !v.sshTarget.trim()) return undefined;
  return {
    kind: v.kind,
    ...(typeof v.name === 'string' && v.name ? { name: v.name } : {}),
    ...(typeof v.machineId === 'string' && v.machineId ? { machineId: v.machineId } : {}),
    sshTarget: v.sshTarget,
    ...(typeof v.os === 'string' && v.os ? { os: v.os } : {}),
  };
};

/** The chat's saved machine choice, or local when none was made (or the file cannot be read: local is what runs). */
export async function savedTarget(stateDir: string): Promise<ComputerTarget> {
  try {
    return validTarget(JSON.parse(await fs.readFile(targetPath(stateDir), 'utf8'))) ?? LOCAL_TARGET;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return LOCAL_TARGET;
    return swallowed('agent/computer/computer-target', error) ?? LOCAL_TARGET;
  }
}

/** The machine this process works on: the environment's choice (a run's), else the chat's saved one. */
export async function computerTarget(stateDir: string): Promise<ComputerTarget> {
  const fromEnv = process.env[TARGET_ENV]?.trim();
  if (fromEnv) {
    if (fromEnv === 'local') return LOCAL_TARGET;
    const saved = await savedTarget(stateDir);
    // The environment names a machine by id or name; the saved choice carries how to reach it.
    if (saved.kind !== 'local' && (saved.machineId === fromEnv || saved.name === fromEnv)) return saved;
    // A run may name a machine directly (a rented one: its ssh address), or an ssh target it was handed.
    return fromEnv.includes('@') || fromEnv.includes('.') || fromEnv.includes(':') ? { kind: 'rented', name: fromEnv, sshTarget: fromEnv } : saved;
  }
  return savedTarget(stateDir);
}

/** Saves the chat's machine choice. A connected machine is resolved from ClikCode Remote (id, name or ssh target);
 * `local` goes back to this computer. */
export async function setComputerTarget(stateDir: string, choice: string): Promise<ComputerTarget> {
  const wanted = choice.trim();
  if (!wanted || wanted === 'local') return save(stateDir, LOCAL_TARGET);
  const machines = await readMachines();
  const machine = machines.find((m) => m.id === wanted || m.name === wanted || m.sshTarget === wanted);
  if (!machine) throw new Error(`"${wanted}" is not a machine ClikCode knows. Add it in ClikCode Remote first, or say local.`);
  const target: ComputerTarget = { kind: 'connected', name: machine.name, machineId: machine.id, sshTarget: machine.sshTarget, ...(machine.os ? { os: machine.os } : {}) };
  return save(stateDir, target);
}

/** A run's own machine (a rented computer ClikDeploy started) saved for it, not for the person's chat. */
export async function targetForRun(stateDir: string, run: { name: string; sshTarget: string; os?: string }): Promise<ComputerTarget> {
  return { kind: 'rented', name: run.name, sshTarget: run.sshTarget, ...(run.os ? { os: run.os } : {}) };
}

async function save(stateDir: string, target: ComputerTarget): Promise<ComputerTarget> {
  const file = targetPath(stateDir);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, JSON.stringify(target), { mode: 0o600 });
  return target;
}

/** Where ClikCode's own state for this machine lives, from this chat's state dir: local is the dir itself, a connected
 * machine gets an overlay of its own under `computer/machines/<id>/`, so its browser profile, tabs, settings and
 * sign-ins are that machine's and never mixed with this one's. The vault, notes and recipes stay in the chat's own
 * dir (they belong to the person, not to the machine). */
export function targetStateDir(stateDir: string, target: ComputerTarget): string {
  if (target.kind === 'local') return stateDir;
  const key = (target.machineId ?? target.name ?? target.sshTarget ?? 'machine').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 64);
  return path.join(stateDir, 'computer', 'machines', key);
}

/** One line naming the machine, for a tool's answer or a status line. */
export function describeTarget(target: ComputerTarget): string {
  if (target.kind === 'local') return 'this computer';
  return `${target.name ?? target.sshTarget} (${target.kind === 'rented' ? 'rented computer' : 'connected machine'})`;
}

/** Whether the person turned the browser provider to the cloud: read here so every caller asks one place. */
export async function cloudProviderChosen(stateDir: string): Promise<boolean> {
  const settings = await readComputerSettings(stateDir);
  return settings.known && settings.value.browserProvider === 'browser-use';
}

export type { RemoteMachine };
export { quiet };
