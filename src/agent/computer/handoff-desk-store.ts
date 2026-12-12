/** The handoff desk's records: what waits on the user in the browser, and where the desk is served.
 *
 * MEASURED 2026-11: phone links made per call died with the process that made them (a turn ending, a worker restart) or after
 * ten idle minutes, and each was one use, so a CAPTCHA the user was slow to reach needed a new link every time. The desk is
 * served by the browser host, which outlives every worker: one address that never changes, a list of the tabs waiting, and a
 * tab that stays open until the user says it is done.
 *
 * Files only, so the tab sweep, a worker and the host all read the same truth without holding the browser. */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { atomicWriteFile } from '../../session/store/files.js';
import { pidIsAlive } from '../../session/store/locks.js';
import { laneDir } from './browser-lane.js';

export type DeskKind = 'captcha' | 'code' | 'sign-in' | 'other';
export interface DeskItem {
  id: string;
  /** What the user sees in the list: a vendor or a short task name. */
  label: string;
  kind: DeskKind;
  /** One line on what to do. Never a secret. */
  note?: string;
  /** The browser's own id for the tab. */
  targetId: string;
  /** The page's host when it was parked, for the list. */
  host?: string;
  createdAt: number;
  status: 'waiting' | 'done' | 'closed';
  doneAt?: number;
  /** A name the caller resumes once this is done (a keygrab's name). */
  resume?: string;
  /** The caller has been told this one is done (`computer desk-finished --take`). */
  resumeSent?: boolean;
}
/** `host` is the address to share (the tailnet one when there is one); `hosts` every address it listens on, all on `port`. */
export interface DeskInfo {
  pid: number; host: string; port: number; token: string; hosts?: string[];
  /** This desk's lane (browser-lane.ts): a link made here opens on this host only, and the other lanes' hosts send it back here. */
  lane?: string;
  /** Where the desk is published on the internet (`https://name[:port]`, Tailscale Funnel; funnel.ts), when it is. */
  public?: string;
  /** Why it is not published, when it is not: said with the link, so a link that opens only on the tailnet never claims more. */
  publicWhy?: string;
}

/** A waiting item keeps its tab open this long; then the desk closes the item and the tab sweep may take the tab. Two hours: an
 * unanswered page costs a renderer (hundreds of MB) the whole time, and the automated loop leaves many; the vendor is retried later. */
export const DESK_WAIT_MS = 2 * 3_600_000;
/** A finished item is kept this long for whoever is waiting on it to notice. */
const DESK_DONE_MS = 24 * 3_600_000;

const deskDir = (stateDir: string, lane?: string): string => path.join(laneDir(stateDir, lane), 'desk');
const itemsDir = (stateDir: string, lane?: string): string => path.join(deskDir(stateDir, lane), 'items');
const itemFile = (stateDir: string, id: string): string => path.join(itemsDir(stateDir), `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
const infoFile = (stateDir: string, lane?: string): string => path.join(deskDir(stateDir, lane), 'desk.json');
const tokenFile = (stateDir: string): string => path.join(deskDir(stateDir), 'token');

/** How long one desk address lives. Long enough that a saved link survives restarts for a working week; short enough that a
 * link that leaked (a screenshot, a shared phone, browser history) stops opening this computer's tabs on its own. */
export const DESK_TOKEN_MAX_AGE_MS = 7 * 24 * 3_600_000;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{24,}$/;

/** How many replaced desk addresses are remembered, so that a saved old link can be told it was replaced instead of answering as if it never existed. */
const RETIRED_KEPT = 8;
type SavedToken = { token?: unknown; createdAt?: unknown; retired?: unknown };
async function readSavedToken(stateDir: string): Promise<SavedToken | undefined> {
  try {
    const text = (await fs.readFile(tokenFile(stateDir), 'utf8')).trim();
    try { return JSON.parse(text) as SavedToken; } catch { return { token: text, createdAt: (await fs.stat(tokenFile(stateDir))).mtimeMs }; }
  } catch { return undefined; /* fail-open-ok: first run */ }
}
/** Desk addresses that were replaced (too old, or rotated on request). Only for telling the person their saved link was replaced. */
export async function retiredDeskTokens(stateDir: string): Promise<string[]> {
  const saved = await readSavedToken(stateDir);
  return Array.isArray(saved?.retired) ? saved.retired.filter((t): t is string => typeof t === 'string' && TOKEN_SHAPE.test(t)) : [];
}

/** The desk's secret path. Kept across restarts so the address the user saved keeps working, and replaced with a new one
 * once it is older than DESK_TOKEN_MAX_AGE_MS (or `rotate` is asked for). A token file from before ages from its write time.
 * `keep` leaves a valid token in place however old it is (used while a person is still waiting on a link under it).
 * The replaced address is remembered (retiredDeskTokens) so the desk can say "replaced" rather than 404. */
export async function deskToken(stateDir: string, options: { now?: number; rotate?: boolean; keep?: boolean } = {}): Promise<string> {
  const now = options.now ?? Date.now();
  const saved = await readSavedToken(stateDir);
  if (!options.rotate && saved && typeof saved.token === 'string' && TOKEN_SHAPE.test(saved.token) && typeof saved.createdAt === 'number' && (options.keep || (now - saved.createdAt < DESK_TOKEN_MAX_AGE_MS && saved.createdAt <= now + 60_000))) return saved.token;
  const token = randomBytes(24).toString('base64url');
  const before = await retiredDeskTokens(stateDir);
  const retired = (typeof saved?.token === 'string' && TOKEN_SHAPE.test(saved.token) ? [saved.token, ...before] : before).slice(0, RETIRED_KEPT);
  await fs.mkdir(deskDir(stateDir), { recursive: true, mode: 0o700 });
  await atomicWriteFile(tokenFile(stateDir), JSON.stringify({ token, createdAt: now, retired }), { mode: 0o600 });
  return token;
}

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
    if (typeof info.pid !== 'number' || typeof info.host !== 'string' || typeof info.port !== 'number' || typeof info.token !== 'string') return undefined;
    return alive(info.pid) ? info : undefined;
  } catch (error) { return swallowed('agent/computer/handoff-desk-store', error); }
}
export const deskAddress = (info: DeskInfo): string => (info.public ? `${info.public}/${info.token}/` : `http://${info.host}:${info.port}/${info.token}/`);
/** Where a link made from this desk opens, in words, for whoever hands it to the user. */
export const deskReach = (info: DeskInfo): string => info.public
  ? 'from any device, over HTTPS through your Tailscale Funnel; the link is the only key to it'
  : `only on devices on your Tailscale network${info.publicWhy ? ` (not public: ${info.publicWhy})` : ''}`;
export const deskItemAddress = (info: DeskInfo, id: string): string => `${deskAddress(info)}t/${id}/`;
/** The desk as this computer's own browser reaches it: loopback when the desk listens there, else the shared address. */
export const deskLocalAddress = (info: DeskInfo): string => (info.hosts?.includes('127.0.0.1') ? `http://127.0.0.1:${info.port}/${info.token}/` : deskAddress(info));
/** The desk as the person in this session reaches it. In ClikDeploy's remote terminal that is this computer's loopback: ClikDeploy Mobile
 * forwards a loopback link through this computer's agent, so no tailnet is needed. Anywhere else, the shared (tailnet) address. */
export const deskSharedAddress = (info: DeskInfo, env: NodeJS.ProcessEnv = process.env): string =>
  (env.CLIKDEPLOY_REMOTE_TERMINAL === '1' && !info.public ? deskLocalAddress(info) : deskAddress(info));
/** One agent tab's live view on the desk (watching: the tab keeps its size, there is no Done). */
export const deskTabAddress = (base: string, targetId: string): string => `${base}b/${encodeURIComponent(targetId)}/`;

export async function listDeskItems(stateDir: string, lane?: string): Promise<DeskItem[]> {
  // None yet: []. A folder that cannot be listed is not 'nothing held' (closing a chat's tabs would close one a person is using).
  const names = await fs.readdir(itemsDir(stateDir, lane)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
  const items: DeskItem[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const item = JSON.parse(await fs.readFile(path.join(itemsDir(stateDir, lane), name), 'utf8')) as DeskItem;
      if (typeof item.id === 'string' && typeof item.targetId === 'string' && Number.isFinite(item.createdAt)) items.push(item);
    } catch (error) { /* being rewritten: the next read sees it whole */ swallowed('agent/computer/handoff-desk-store', error); }
  }
  return items.sort((a, b) => a.createdAt - b.createdAt);
}
export async function readDeskItem(stateDir: string, id: string): Promise<DeskItem | undefined> {
  return (await listDeskItems(stateDir)).find(item => item.id === id);
}
async function writeDeskItem(stateDir: string, item: DeskItem): Promise<void> {
  await fs.mkdir(itemsDir(stateDir), { recursive: true, mode: 0o700 });
  await atomicWriteFile(itemFile(stateDir, item.id), JSON.stringify(item), { durable: false });
}
export async function removeDeskItem(stateDir: string, id: string): Promise<void> {
  await fs.unlink(itemFile(stateDir, id)).catch(quiet('agent/computer/handoff-desk-store'));
}

const clean = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

/** Put a tab on the desk. One waiting item per tab: asking again for the same tab returns the item it already has. */
export async function addDeskItem(stateDir: string, input: { targetId: string; label: string; kind?: DeskKind; note?: string; url?: string; resume?: string }, now: number = Date.now()): Promise<DeskItem> {
  const before = (await listDeskItems(stateDir)).find(item => item.targetId === input.targetId && item.status === 'waiting');
  if (before) return before;
  let host: string | undefined;
  try { host = input.url ? new URL(input.url).host : undefined; } catch { host = undefined; } // fallback-ok: display: no host shown
  const item: DeskItem = {
    id: randomBytes(9).toString('base64url'), label: clean(input.label, 60) || 'Browser step', kind: input.kind ?? 'other',
    ...(input.note ? { note: clean(input.note, 200) } : {}), targetId: input.targetId, ...(host ? { host } : {}), createdAt: now, status: 'waiting',
    ...(input.resume ? { resume: input.resume } : {}),
  };
  await writeDeskItem(stateDir, item);
  return item;
}

export async function finishDeskItem(stateDir: string, id: string, status: 'done' | 'closed', now: number = Date.now()): Promise<DeskItem | undefined> {
  const item = await readDeskItem(stateDir, id);
  if (!item || item.status !== 'waiting') return item;
  const next: DeskItem = { ...item, status, doneAt: now };
  await writeDeskItem(stateDir, next);
  return next;
}

/** The finished items whose caller has not been told yet; each is marked as told. */
export async function takeFinishedResumes(stateDir: string): Promise<DeskItem[]> {
  const taken: DeskItem[] = [];
  for (const item of await listDeskItems(stateDir)) {
    if (item.status !== 'done' || !item.resume || item.resumeSent) continue;
    await writeDeskItem(stateDir, { ...item, resumeSent: true });
    taken.push(item);
  }
  return taken;
}

/** Close what waited too long, forget what finished long ago or whose tab is gone. Returns the items it changed. */
export async function tidyDesk(stateDir: string, liveTargets: ReadonlySet<string> | undefined, now: number = Date.now()): Promise<DeskItem[]> {
  const changed: DeskItem[] = [];
  for (const item of await listDeskItems(stateDir)) {
    if (item.status === 'waiting') {
      if (now - item.createdAt >= DESK_WAIT_MS || (liveTargets && !liveTargets.has(item.targetId))) {
        const closed = await finishDeskItem(stateDir, item.id, 'closed', now);
        if (closed) changed.push(closed);
      }
    } else if (now - (item.doneAt ?? item.createdAt) >= DESK_DONE_MS) { await removeDeskItem(stateDir, item.id); changed.push(item); }
  }
  return changed;
}

/** The tabs the desk is holding for the user: no sweep, worker exit or tab cap may close them. */
export async function deskHeldTargets(stateDir: string, now: number = Date.now(), lane?: string): Promise<Set<string>> {
  const held = new Set<string>();
  for (const item of await listDeskItems(stateDir, lane)) if (item.status === 'waiting' && now - item.createdAt < DESK_WAIT_MS) held.add(item.targetId);
  return held;
}
