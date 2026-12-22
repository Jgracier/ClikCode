/** Where the live-view server (the desk) is served, written by the browser host so every other process can find it.
 *
 * The desk is served by the browser host, which outlives every worker. A link to a tab is a ticket (view-tickets.ts) on this address;
 * who has a tab is tab-control.ts. This file only says where the desk is, and how a ticket becomes a link.
 *
 * Files only, so a worker, the tab sweep and the host all read the same truth without holding the browser. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { pidIsAlive } from '../../session/store/locks.js';
import { laneDir } from './browser-lane.js';

/** `host` is the address to share (the tailnet one when there is one); `hosts` every address it listens on, all on `port`. */
export interface DeskInfo {
  pid: number; host: string; port: number; hosts?: string[];
  /** This desk's lane (browser-lane.ts): a link made here opens on this host only, and the other lanes' hosts send it back here. */
  lane?: string;
  /** Where the desk is published on the internet (`https://name[:port]`, Tailscale Funnel; funnel.ts), when it is. */
  public?: string;
  /** Why it is not published, when it is not: said with the link, so a link that opens only on the tailnet never claims more. */
  publicWhy?: string;
}

const deskDir = (stateDir: string, lane?: string): string => path.join(laneDir(stateDir, lane), 'desk');
const infoFile = (stateDir: string, lane?: string): string => path.join(deskDir(stateDir, lane), 'desk.json');

export async function writeDeskInfo(stateDir: string, info: DeskInfo): Promise<void> {
  await fs.mkdir(deskDir(stateDir), { recursive: true, mode: 0o700 });
  await fs.writeFile(infoFile(stateDir), JSON.stringify(info), { mode: 0o600 });
}
export async function clearDeskInfo(stateDir: string, pid: number): Promise<void> {
  const info = await readDeskInfo(stateDir, () => true);
  if (info?.pid === pid) await fs.unlink(infoFile(stateDir)).catch(quiet('agent/computer/handoff-desk-store'));
}
/** Where the desk is served, when its host process is running. */
export async function readDeskInfo(stateDir: string, alive: (pid: number) => boolean = pidIsAlive, lane?: string): Promise<DeskInfo | undefined> {
  try {
    const info = JSON.parse(await fs.readFile(infoFile(stateDir, lane), 'utf8')) as DeskInfo;
    if (typeof info.pid !== 'number' || typeof info.host !== 'string' || typeof info.port !== 'number') return undefined;
    return alive(info.pid) ? info : undefined;
  } catch (error) { return swallowed('agent/computer/handoff-desk-store', error); }
}

/** The address the desk is shared at (Funnel's when there is one, else the tailnet's). No ticket in it: nothing opens without one. */
export const deskBase = (info: DeskInfo): string => (info.public ?? `http://${info.host}:${info.port}`);
/** Where a link made from this desk at deskSharedBase opens, in words, for whoever hands it to the user. */
export const deskReach = (info: DeskInfo, env: NodeJS.ProcessEnv = process.env): string => {
  if (info.public) return 'from any device, over HTTPS through your Tailscale Funnel; the link is the only key to it';
  const why = info.publicWhy ? ` (not public: ${info.publicWhy})` : '';
  if (env.CLIKDEPLOY_REMOTE_TERMINAL === '1') return `in the ClikDeploy app this terminal is open in, which carries this computer's own address to it${why}`;
  if (info.host === '127.0.0.1') return `only on this computer: it has no Tailscale address${why}`;
  return `only on devices on your Tailscale network${why}`;
};
/** The desk as this computer's own browser reaches it: loopback when the desk listens there, else the shared address. */
export const deskLocalBase = (info: DeskInfo): string => (info.hosts?.includes('127.0.0.1') ? `http://127.0.0.1:${info.port}` : deskBase(info));
/** The desk as the person in this session reaches it. In ClikDeploy's remote terminal that is this computer's loopback: ClikDeploy Mobile
 * forwards a loopback link through this computer's agent, so no tailnet is needed. Anywhere else, the shared address. */
export const deskSharedBase = (info: DeskInfo, env: NodeJS.ProcessEnv = process.env): string =>
  (env.CLIKDEPLOY_REMOTE_TERMINAL === '1' && !info.public ? deskLocalBase(info) : deskBase(info));
/** A ticket as a link. */
export const ticketLink = (base: string, ticket: string): string => `${base}/${ticket}/`;
