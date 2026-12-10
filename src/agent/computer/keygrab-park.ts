/** Two small pieces of per-vendor state a keygrab run leaves for the next command:
 *  - the parked record: the hidden tab is kept open on the last page when keygrab could not finish, and this file says where it is, what
 *    was tried and what recorder journal to carry on with, so `clikcode computer keygrab-resume <name>` reattaches and goes on;
 *  - the back-off: after a captcha shows on a site a caller does not try that vendor again for an hour (the solver answers most checks;
 *    one it could not answer is worth another try once the site has cooled, not a quarter of a day later).
 * Nothing here holds a secret: addresses without queries, control names, short trails. */
import { fallback, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { JournalData } from './recipe-recorder.js';
import type { KeygrabDelivery } from './keygrab-types.js';

export const BACKOFF_HOURS = 1;
export const MAX_PARKED = 6;

export interface ParkedRecord {
  id: string; marker: string; parkedAt: string;
  /** The page the tab was left on (address without query). */ url: string;
  /** Where the run began, for the resumed run's start page and key-page paths. */ vendorUrl: string; alternates?: string[];
  trail: string[]; controls: string[]; visited: string[]; menus: string[]; why: string;
  signedIn?: boolean;
  journal?: JournalData;
  /** The chat tab the run used; the resumed run reattaches it, not a default one. */ tab?: string;
  /** Where the caller asked the key to go (secret name, destinations, key name): a resumed run delivers it there. Names only. */ delivery?: KeygrabDelivery;
}

const dir = (stateDir: string): string => path.join(stateDir, 'computer', 'parked');
const file = (stateDir: string, id: string): string => path.join(dir(stateDir), `${id.replace(/[^a-z0-9-]/gi, '_')}.json`);
export const markerFor = (id: string): string => `clikcode-keygrab:${id}`;

export async function saveParked(stateDir: string, record: ParkedRecord): Promise<void> {
  await fs.mkdir(dir(stateDir), { recursive: true, mode: 0o700 });
  await fs.writeFile(file(stateDir, record.id), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}
export async function loadParked(stateDir: string, id: string): Promise<ParkedRecord | undefined> {
  // None parked: undefined. One that cannot be read is not "nothing parked" (a resume would be refused, a finished desk item forgotten).
  const text = await readOrAbsent(file(stateDir, id));
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as ParkedRecord; } catch { return undefined; } // fallback-ok: a damaged record parks nothing
}
export async function clearParked(stateDir: string, id: string): Promise<void> { await fs.unlink(file(stateDir, id)).catch(quiet('agent/computer/keygrab-park')); }
export async function listParked(stateDir: string): Promise<ParkedRecord[]> {
  const names = await fs.readdir(dir(stateDir)).catch(fallback('agent/computer/keygrab-park', [] as string[])); // listed to evict the oldest: none evicted
  const out: ParkedRecord[] = [];
  for (const name of names) {
    try { out.push(JSON.parse(await fs.readFile(path.join(dir(stateDir), name), 'utf8')) as ParkedRecord); } catch (error) { /* skip a damaged record */ swallowed('agent/computer/keygrab-park', error); }
  }
  return out.sort((a, b) => a.parkedAt.localeCompare(b.parkedAt));
}

const backoffFile = (stateDir: string): string => path.join(stateDir, 'computer', 'backoff.json');
async function readBackoff(stateDir: string): Promise<Record<string, string>> {
  // None yet (or damaged): none. One that cannot be read is not "no back-off": the vendor would be tried again, and a write would
  // drop every other vendor's.
  const text = await readOrAbsent(backoffFile(stateDir));
  if (text === undefined) return {};
  try { return JSON.parse(text) as Record<string, string>; } catch { return {}; } // fallback-ok: damaged: starts over
}
async function readOrAbsent(file: string): Promise<string | undefined> {
  return fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
}
/** Starts (or restarts) the vendor's back-off from `now`; returns when it ends. */
export async function recordBackoff(stateDir: string, id: string, now = new Date(), hours = BACKOFF_HOURS): Promise<Date> {
  const until = new Date(now.getTime() + hours * 3_600_000);
  const all = await readBackoff(stateDir);
  for (const [key, value] of Object.entries(all)) if (new Date(value).getTime() <= now.getTime()) delete all[key];
  all[id] = until.toISOString();
  await fs.mkdir(path.dirname(backoffFile(stateDir)), { recursive: true, mode: 0o700 });
  await fs.writeFile(backoffFile(stateDir), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  return until;
}
/** The user got the vendor past its check themselves: nothing to wait out. */
export async function clearBackoff(stateDir: string, id: string): Promise<void> {
  const all = await readBackoff(stateDir);
  if (!(id in all)) return;
  delete all[id];
  await fs.writeFile(backoffFile(stateDir), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
}
/** When the vendor may be tried again, or undefined when no back-off is running. */
export async function backoffUntil(stateDir: string, id: string, now = new Date()): Promise<Date | undefined> {
  const value = (await readBackoff(stateDir))[id];
  const until = value ? new Date(value) : undefined;
  return until && until.getTime() > now.getTime() ? until : undefined;
}
